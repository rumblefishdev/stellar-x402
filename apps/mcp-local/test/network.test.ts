import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import type { SchemeNetworkClient } from "@x402/core/types";
import { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { startFakeCatalog, type FakeCatalog } from "./fake-catalog.js";
import {
  BUYER,
  fakeRpc,
  fakeScheme,
  fakeSigner,
  LATEST,
  PAY_TO,
  startFakeSeller,
  type FakeSeller,
} from "./fake-seller.js";

/** The RPC URLs upstream was given: to sign a payment, and to read the chain. */
const rpcUrls = vi.hoisted(() => ({
  signing: [] as (string | undefined)[],
  reading: [] as { network: string; url: string | undefined }[],
}));

// Its own fakes, not fake-stellar.ts: these also record the RPC URL.
vi.mock("@x402/stellar/exact/client", () => ({
  ExactStellarScheme: class {
    scheme = "exact";
    fake = fakeScheme();
    constructor(
      _signer: unknown,
      private rpcConfig?: { url?: string },
    ) {}
    createPaymentPayload: SchemeNetworkClient["createPaymentPayload"] = (...args) => {
      rpcUrls.signing.push(this.rpcConfig?.url);
      return this.fake.createPaymentPayload(...args);
    };
  },
}));
vi.mock("@x402/stellar", async (importOriginal) => {
  const upstream = await importOriginal<typeof import("@x402/stellar")>();
  const getRpcClient: typeof upstream.getRpcClient = (network, rpcConfig) => {
    // Upstream still refuses mainnet without a URL.
    upstream.getRpcClient(network, rpcConfig);
    rpcUrls.reading.push({ network, url: rpcConfig?.url });
    return fakeRpc(network) as ReturnType<typeof upstream.getRpcClient>;
  };
  return { ...upstream, getRpcClient };
});

const RPC_URL = "https://rpc.example.com/api-key-123";
const TESTNET = {
  network: "stellar:testnet",
  other: "stellar:pubnet",
  usdc: USDC_TESTNET_ADDRESS,
  otherUsdc: USDC_PUBNET_ADDRESS,
  xlm: Asset.native().contractId(Networks.TESTNET),
};
const PUBNET = {
  network: "stellar:pubnet",
  other: "stellar:testnet",
  usdc: USDC_PUBNET_ADDRESS,
  otherUsdc: USDC_TESTNET_ADDRESS,
  xlm: Asset.native().contractId(Networks.PUBLIC),
};

const BROWSING = { STELLAR_X402_DISCOVERY_URL: "https://catalog.example.com" };
// Mainnet takes the key from a file only its owner can read; testnet takes it too.
const KEY_FILE = join(mkdtempSync(join(tmpdir(), "key-")), "buyer.key");
writeFileSync(KEY_FILE, `${Keypair.random().secret()}\n`, { mode: 0o600 });
const PAYING = {
  ...BROWSING,
  STELLAR_X402_SECRET_KEY_FILE: KEY_FILE,
  STELLAR_X402_MAX_PER_CALL: "10000",
  STELLAR_X402_DAILY_BUDGET: "200000",
};

describe("the network setting", () => {
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["a bare name", "pubnet"],
    ["the passphrase's word", "stellar:mainnet"],
    ["in capitals", "STELLAR:PUBNET"],
    ["every Stellar network", "stellar:*"],
    ["both networks", "stellar:testnet,stellar:pubnet"],
    ["another chain", "eip155:8453"],
  ])("refuses to start with the network %s, with or without a key", (_, network) => {
    const setting = { STELLAR_X402_NETWORK: network, STELLAR_X402_RPC_URL: RPC_URL };
    expect(() => loadConfig({ ...BROWSING, ...setting })).toThrow("STELLAR_X402_NETWORK");
    expect(() => loadConfig({ ...PAYING, ...setting })).toThrow("STELLAR_X402_NETWORK");
  });

  it.each([TESTNET, PUBNET])("browses $network without a key or an RPC URL", ({ network }) => {
    const config = loadConfig({ ...BROWSING, STELLAR_X402_NETWORK: network });
    expect(config.network).toBe(network);
    expect(config.payment).toBeUndefined();
  });

  it.each([TESTNET, PUBNET])("pays in $network's USDC only", ({ network, usdc }) => {
    const config = loadConfig({
      ...PAYING,
      STELLAR_X402_NETWORK: network,
      STELLAR_X402_RPC_URL: RPC_URL,
    });
    expect(config.network).toBe(network);
    expect(config.payment?.assets).toEqual({ [usdc]: { maxPerCall: 10_000n, daily: 200_000n } });
    expect(config.payment?.rpcUrl).toBe(RPC_URL);
  });
});

describe("the setting for a seller on this machine", () => {
  it("is refused on mainnet", () => {
    const env = {
      ...BROWSING,
      STELLAR_X402_NETWORK: "stellar:pubnet",
      STELLAR_X402_ALLOW_INSECURE_LOCAL: "1",
    };
    expect(() => loadConfig(env)).toThrow(
      "STELLAR_X402_ALLOW_INSECURE_LOCAL must be 0 on stellar:pubnet",
    );
  });

  it("is taken on testnet", () => {
    const env = {
      ...BROWSING,
      STELLAR_X402_NETWORK: "stellar:testnet",
      STELLAR_X402_ALLOW_INSECURE_LOCAL: "1",
    };
    expect(loadConfig(env).allowInsecureLocal).toBe(true);
  });
});

describe("the RPC URL setting", () => {
  it.each([undefined, ""])("is required to pay on mainnet: %j", (url) => {
    const env = { ...PAYING, STELLAR_X402_NETWORK: "stellar:pubnet", STELLAR_X402_RPC_URL: url };
    expect(() => loadConfig(env)).toThrow("STELLAR_X402_RPC_URL");
  });

  it.each([undefined, ""])("is optional to pay on testnet: %j", (url) => {
    const env = { ...PAYING, STELLAR_X402_NETWORK: "stellar:testnet", STELLAR_X402_RPC_URL: url };
    const { payment } = loadConfig(env);
    expect(payment).toBeDefined();
    expect(payment?.rpcUrl).toBeUndefined();
  });

  it.each(["http://localhost:8000/soroban/rpc", "http://rpc.example.com/"])(
    "takes http on testnet, as the payment library does: %s",
    (url) => {
      const env = { ...PAYING, STELLAR_X402_NETWORK: "stellar:testnet", STELLAR_X402_RPC_URL: url };
      expect(loadConfig(env).payment?.rpcUrl).toBe(url);
    },
  );

  it("is checked but not used without a key", () => {
    const env = {
      ...BROWSING,
      STELLAR_X402_NETWORK: "stellar:pubnet",
      STELLAR_X402_RPC_URL: RPC_URL,
    };
    expect(loadConfig(env).payment).toBeUndefined();
    const bad = { ...env, STELLAR_X402_RPC_URL: "http://rpc.example.com/api-key-123" };
    expect(() => loadConfig(bad)).toThrow("STELLAR_X402_RPC_URL");
  });

  it.each([
    ["stellar:pubnet", "http://rpc.example.com/api-key-123"],
    ["stellar:pubnet", "http://localhost:8000/api-key-123"],
    ["stellar:testnet", "ftp://rpc.example.com/api-key-123"],
    ["stellar:pubnet", "HTTP://rpc.example.com/api-key-123"],
    ["stellar:pubnet", "https://user:api-key-123@rpc.example.com/"],
    ["stellar:pubnet", "https://api-key-123@rpc.example.com/"],
    ["stellar:pubnet", "api-key-123"],
  ])("on %s refuses %s without repeating it", (network, url) => {
    const env = { ...PAYING, STELLAR_X402_NETWORK: network, STELLAR_X402_RPC_URL: url };
    let message = "";
    try {
      loadConfig(env);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("STELLAR_X402_RPC_URL");
    expect(message).not.toContain("api-key-123");
    expect(message).not.toContain("rpc.example.com");
  });
});

describe.each([TESTNET, PUBNET])(
  "a server set to $network",
  ({ network, other, usdc, otherUsdc, xlm }) => {
    let catalog: FakeCatalog;
    let seller: FakeSeller;
    let stateDir: string;
    let client: Client;

    /** Starts the server from its settings, as a person would; only the signer is a fake. */
    async function connect(rpcUrl?: string) {
      const { payment, ...config } = loadConfig({
        ...PAYING,
        STELLAR_X402_NETWORK: network,
        STELLAR_X402_RPC_URL: rpcUrl,
        STELLAR_X402_STATE_DIR: stateDir,
      });
      const server = createServer({
        ...config,
        // The fake seller and catalog run on this machine, over http.
        allowInsecureLocal: true,
        discoveryUrl: catalog.url,
        log: () => {},
        payment: { ...payment!, signer: fakeSigner(BUYER) },
      });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      client = new Client({ name: "test", version: "0.0.0" });
      await client.connect(clientSide);
      // A real MCP client lists the tools first, and then checks results against their output schemas.
      await client.listTools();
    }

    beforeEach(async () => {
      rpcUrls.signing.length = 0;
      rpcUrls.reading.length = 0;
      catalog = await startFakeCatalog();
      seller = await startFakeSeller();
      seller.network = network;
      seller.asset = usdc;
      stateDir = await mkdtemp(join(tmpdir(), "network-test-"));
      await connect(RPC_URL);
    });

    afterEach(async () => {
      await client.close();
      await seller.close();
      await catalog.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as { type: string; text: string }[];
      return { isError: result.isError, text: first!.text };
    }

    /** Pays the seller's forecast. */
    const pay = (extra: Record<string, unknown> = {}) =>
      call("call_paid_http", { url: `${seller.url}/forecast`, method: "GET", ...extra });

    /** What `check_payment` takes: a payment this server sent. */
    const sent = {
      network,
      payer: BUYER,
      payTo: PAY_TO,
      asset: usdc,
      amount: "10000",
      nonce: "1",
      signedLedger: LATEST,
      expirationLedger: LATEST + 12,
    };

    it("pays a seller in USDC, through the RPC URL of the settings", async () => {
      const { text } = await pay();
      expect(JSON.parse(text).payment).toEqual({
        transaction: "a".repeat(64),
        network,
        asset: usdc,
        amount: "10000",
      });
      expect(seller.payments).toHaveLength(1);
      expect(rpcUrls.signing).toEqual([RPC_URL]);
      for (const read of rpcUrls.reading) expect(read).toEqual({ network, url: RPC_URL });
    });

    it.each([
      ["XLM", xlm],
      ["the other network's USDC", otherUsdc],
    ])("refuses a seller asking for %s, and sends nothing", async (_, asset) => {
      seller.asset = asset;
      const { text } = await pay();
      expect(JSON.parse(text).error.code).toBe("asset_not_allowed");
      expect(seller.payments).toHaveLength(0);
      expect(rpcUrls.signing).toHaveLength(0);
    });

    it("refuses a seller offering only the other network, and sends nothing", async () => {
      seller.network = other;
      seller.asset = otherUsdc;
      const { text } = await pay();
      expect(JSON.parse(text).error.code).toBe("unsupported_payment");
      expect(seller.payments).toHaveLength(0);
      expect(rpcUrls.signing).toHaveLength(0);
    });

    it("gives the agent no argument that changes the network it pays on", async () => {
      seller.network = other;
      seller.asset = otherUsdc;
      const { isError, text } = await pay({ network: other });
      expect(isError).toBe(true);
      expect(text).toContain("network");
      expect(seller.bodies).toHaveLength(0);
    });

    it("takes a listing on its network, and refuses one only on the other as invalid_input", async () => {
      const offer = { scheme: "exact", amount: "10000", payTo: PAY_TO };
      const listing = {
        resource: `${seller.url}/forecast`,
        type: "http",
        input: { type: "http", method: "GET" },
      };

      const refused = await pay({
        listing: { ...listing, accepts: [{ ...offer, network: other, asset: otherUsdc }] },
      });
      expect(JSON.parse(refused.text).error.code).toBe("invalid_input");
      expect(seller.bodies).toHaveLength(0);

      const paid = await pay({
        listing: { ...listing, accepts: [{ ...offer, network, asset: usdc }] },
      });
      expect(JSON.parse(paid.text)).toMatchObject({ payment: { network } });
    });

    it("checks a payment through the same RPC URL", async () => {
      const { text } = await call("check_payment", { payment: sent });
      expect(JSON.parse(text).status).toBe("pending");
      expect(rpcUrls.reading).toEqual([{ network, url: RPC_URL }]);
    });

    it("refuses to check a payment on the other network, without reading a chain", async () => {
      const { isError, text } = await call("check_payment", {
        payment: { ...sent, network: other, asset: otherUsdc },
      });
      expect(isError).toBe(true);
      expect(JSON.parse(text).error.code).toBe("invalid_input");
      expect(rpcUrls.reading).toHaveLength(0);
    });

    it("lists and searches its own network unless the agent names one", async () => {
      await call("list_resources", {});
      await call("search_resources", { query: "weather" });
      expect(catalog.queries[0]!.get("network")).toBe(network);
      expect(catalog.searchQueries[0]!.get("network")).toBe(network);

      await call("list_resources", { network: other });
      await call("search_resources", { query: "weather", network: other });
      expect(catalog.queries[1]!.get("network")).toBe(other);
      expect(catalog.searchQueries[1]!.get("network")).toBe(other);
    });

    it("names the network it pays on in the tools' descriptions", async () => {
      const { tools } = await client.listTools();
      const description = (name: string) => tools.find((tool) => tool.name === name)!.description;
      expect(description("list_resources")).toContain(network);
      expect(description("search_resources")).toContain(network);
      expect(description("get_resource")).toContain(network);
      expect(description("call_paid_http")).toContain(network);
      expect(description("call_paid_http")).not.toContain(other);
    });

    it.runIf(network === "stellar:testnet")(
      "pays and checks without an RPC URL, on upstream's default",
      async () => {
        await client.close();
        await connect();
        expect(JSON.parse((await pay()).text).payment.network).toBe(network);
        const { text } = await call("check_payment", { payment: sent });
        expect(JSON.parse(text).status).toBe("pending");
        expect(rpcUrls.signing).toEqual([undefined]);
      },
    );
  },
);
