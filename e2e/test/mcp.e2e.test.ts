import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupportedResponse } from "@x402/core/types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, DEPLOYED_FACILITATOR_URL, FACILITATOR_URL } from "../src/facilitator.js";
import { usdcBuyer } from "../src/buyer.js";
import { type McpServer, startMcp } from "../src/mcp.js";
import {
  credits,
  feeAccount,
  horizonCaughtUp,
  transactionSucceeded,
  USDC_ASSET,
  usdcBalance,
} from "../src/testnet.js";

/**
 * A deployed seller: SorobanScan's testnet API, which sells any contract's interface for 0.001
 * testnet USDC. The catalog holds that offer once, with `:` in place of the contract's id; a buyer
 * calls the URL with a real id, here UptoProxy's (docs/upto-proxy-testnet-report.md).
 */
const CONTRACTS = "https://api-testnet.sorobanscan.com/x402/v1/contracts";
const UPTO_PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const OFFER_IN_CATALOG = `${CONTRACTS}/:/interface`;
const URL_TO_BUY = `${CONTRACTS}/${UPTO_PROXY}/interface`;
const PRICE = "10000";

interface Listing {
  resource: string;
  accepts: { amount: string; payTo: string; asset: string; network: string; scheme: string }[];
}

interface Paid {
  status: number;
  listingCheck: "passed" | "none";
  body: string;
  payment: { network: string; amount: string; asset: string; transaction: string | null };
}

/**
 * The MCP server (`apps/mcp-local`, built) reading the deployed catalog and paying a deployed
 * seller, which settles through the deployed facilitator. The buyer is the e2e run's USDC holder
 * (`usdcBuyer`); one run pays 0.001 USDC. A refusal must leave its USDC where it was.
 *
 * Only against the deployed facilitator: the deployed seller settles through it whatever
 * `E2E_FACILITATOR_URL` says, so against another one the area is skipped, not failed.
 */
describe.skipIf(FACILITATOR_URL !== DEPLOYED_FACILITATOR_URL)(
  "mcp: the MCP server against the deployed catalog and a deployed seller",
  () => {
    let buyer: { publicKey: string; secret: string };
    const base = {
      STELLAR_X402_NETWORK: "stellar:testnet",
      STELLAR_X402_DISCOVERY_URL: FACILITATOR_URL,
    };
    // A key needs both limits. Each server gets its own state directory, so the run's spending never
    // counts against the daily budget of a real `~/.stellar-x402-mcp`; `afterAll` removes them.
    const stateDirs: string[] = [];
    const paying = (extra: Record<string, string> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), "stellar-x402-e2e-"));
      stateDirs.push(dir);
      return {
        ...base,
        STELLAR_X402_SECRET_KEY: buyer.secret,
        STELLAR_X402_MAX_PER_CALL: PRICE,
        STELLAR_X402_DAILY_BUDGET: String(Number(PRICE) * 2),
        STELLAR_X402_STATE_DIR: dir,
        ...extra,
      };
    };
    const servers: McpServer[] = [];
    const start = async (env: Record<string, string>) => {
      const server = await startMcp(env);
      servers.push(server);
      return server;
    };
    let reader: McpServer;
    let listing: Listing;

    beforeAll(async () => {
      buyer = usdcBuyer();
      expect(await usdcBalance(buyer.publicKey), "the buyer needs testnet USDC").toBeGreaterThan(
        BigInt(PRICE) * 10n,
      );
      reader = await start(base);
      // The listing the paying tests hold the seller to, as an agent passes it: the tool's own item
      // (it adds the method the check needs), from `list_resources`, so it doesn't hang on search's
      // ranking. Read here, so each test stands alone and a missing route fails here, by name.
      const { value } = await reader.call<{ items: Listing[] }>("list_resources", { limit: 100 });
      const found = value.items.find((i) => i.resource === OFFER_IN_CATALOG);
      expect(found, `the deployed catalog doesn't list ${OFFER_IN_CATALOG}`).toBeDefined();
      listing = found!;
      expect(listing.accepts[0]).toMatchObject({ amount: PRICE, network: "stellar:testnet" });
    });
    afterAll(async () => {
      await Promise.all(servers.map((server) => server.close()));
      for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    /** Runs `act` and checks that the buyer's USDC didn't move, read once Horizon caught up. */
    async function costsNothing(act: () => Promise<void>) {
      await horizonCaughtUp();
      const before = await usdcBalance(buyer.publicKey);
      await act();
      await horizonCaughtUp();
      expect(await usdcBalance(buyer.publicKey)).toBe(before);
    }

    it("offers the catalog tools without a key, and the paying ones with it", async () => {
      expect((await reader.tools()).sort()).toEqual([
        "get_resource",
        "list_resources",
        "search_resources",
      ]);
      const payer = await start(paying());
      expect((await payer.tools()).sort()).toEqual([
        "call_paid_http",
        "call_paid_mcp_tool",
        "check_payment",
        "get_resource",
        "list_resources",
        "search_resources",
      ]);
    });

    it("lists the deployed catalog, as the facilitator serves it", async () => {
      // A seller listed between the two reads changes one of them, so a pair that disagrees is
      // read again.
      let lists: string[][] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const [tool, served] = await Promise.all([
          reader.call<{ items: Listing[] }>("list_resources", { limit: 100 }),
          call<{ items: Listing[] }>("/discovery/resources?network=stellar:testnet&limit=100"),
        ]);
        expect(tool.isError).toBe(false);
        const names = (items: Listing[]) => items.map((i) => i.resource).sort();
        lists = [names(tool.value.items), names(served.body.items)];
        if (lists[0]!.join() === lists[1]!.join()) break;
      }
      expect(lists[0]).toEqual(lists[1]);
    });

    it("finds the deployed interface route by what it does", async () => {
      const { isError, value } = await reader.call<{ items: Listing[] }>("search_resources", {
        query: "functions of a Soroban contract",
      });
      expect(isError).toBe(false);
      const found = value.items.find((i) => i.resource === OFFER_IN_CATALOG);
      expect(found, "search_resources didn't find the interface route").toBeDefined();
      // The tool may summarize the item: the terms it holds a seller to are what must match.
      const terms = (l: Listing) =>
        l.accepts.map(({ amount, payTo, asset }) => ({ amount, payTo, asset }));
      expect(terms(found!)).toEqual(terms(listing));
    });

    it("reads the seller's terms without paying: get_resource", async () => {
      await costsNothing(async () => {
        const { isError, value } = await reader.call<{
          status: number;
          paymentRequired: { accepts: Listing["accepts"] };
        }>("get_resource", { url: URL_TO_BUY, method: "GET" });
        expect(isError).toBe(false);
        expect(value.status).toBe(402);
        expect(value.paymentRequired.accepts).toContainEqual(
          expect.objectContaining({ amount: PRICE, payTo: listing.accepts[0]!.payTo }),
        );
      });
    });

    it("refuses a price over the per-call limit before signing: over_price_limit", async () => {
      const server = await start(paying({ STELLAR_X402_MAX_PER_CALL: String(Number(PRICE) - 1) }));
      await costsNothing(async () => {
        const { isError, value } = await server.call("call_paid_http", {
          url: URL_TO_BUY,
          method: "GET",
          listing,
        });
        expect(isError).toBe(true);
        expect(value.error?.code).toBe("over_price_limit");
      });
    });

    it("refuses a seller asking more than the listing the agent chose: price_raised", async () => {
      const server = await start(paying());
      const cheaper = {
        ...listing,
        accepts: listing.accepts.map((offer) => ({ ...offer, amount: "1" })),
      };
      await costsNothing(async () => {
        const { isError, value } = await server.call("call_paid_http", {
          url: URL_TO_BUY,
          method: "GET",
          listing: cheaper,
        });
        expect(isError).toBe(true);
        expect(value.error?.code).toBe("price_raised");
      });
    });

    it("refuses a plain-HTTP seller before any request: unsafe_url", async () => {
      const server = await start(paying());
      await costsNothing(async () => {
        const { isError, value } = await server.call("call_paid_http", {
          url: URL_TO_BUY.replace("https://", "http://"),
          method: "GET",
        });
        expect(isError).toBe(true);
        expect(value.error?.code).toBe("unsafe_url");
      });
    });

    it("pays the listed price, through the deployed facilitator, and gets the answer", async () => {
      const supported = await call<SupportedResponse>("/supported");
      const facilitatorKey = supported.body.signers["stellar:testnet"]![0];
      const server = await start(paying());
      await horizonCaughtUp();
      const before = await usdcBalance(buyer.publicKey);

      const { isError, value } = await server.call<Paid>("call_paid_http", {
        url: URL_TO_BUY,
        method: "GET",
        listing,
      });
      expect(isError, JSON.stringify(value)).toBe(false);
      expect(value.status).toBe(200);
      expect(value.listingCheck).toBe("passed");
      expect(JSON.parse(value.body).interface_metadata.functions).not.toHaveLength(0);
      expect(value.payment).toMatchObject({ network: "stellar:testnet", amount: PRICE });

      const hash = value.payment.transaction!;
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(await transactionSucceeded(hash)).toBe(true);
      // The deployed facilitator sponsored the fee: the seller settles through it.
      expect(await feeAccount(hash)).toBe(facilitatorKey);
      expect(await usdcBalance(buyer.publicKey)).toBe(before - BigInt(PRICE));
      // Others pay the deployed seller too, so its balance can't show this payment: the
      // transaction's own credits can.
      expect(await credits(hash)).toEqual([
        { account: listing.accepts[0]!.payTo, asset: USDC_ASSET, amount: BigInt(PRICE) },
      ]);
    });
  },
);
