/**
 * The evidence run of 0041 on Stellar testnet: pays each of the six routes once, checks the
 * answer, the transaction on chain and the route's listing in the catalog, and checks that a
 * refused request costs nothing. Writes `results/<route>.json` with the transaction, never a
 * secret.
 *
 *   cd examples/pay-per-request && BUYER_SECRET=S… npx tsx test/live/pay-per-request.ts
 *
 * BUYER_SECRET             a testnet account holding at least 0.02 USDC
 * PRICES_API_URL           default https://prices-api.sorobanscan.com
 * SOROBANSCAN_API_URL      default https://api-testnet.sorobanscan.com
 * FACILITATOR_URL          the catalog to read, default https://x402-facilitator.sorobanscan.com
 * SOROBANSCAN_TRANSACTION  the transaction to buy; default: this run's first settlement
 * SOROBANSCAN_CONTRACT     the contract whose events and interface to buy; default: testnet
 *                          USDC for the events, UptoProxy for the interface
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { buy, ROUTES, SERVICES, type Bought, type RouteName } from "../../src/routes.js";

const HORIZON = "https://horizon-testnet.stellar.org";
const FACILITATOR = process.env.FACILITATOR_URL ?? "https://x402-facilitator.sorobanscan.com";
/** Circle's pubnet USDC, the classic asset Prices API prices (it has mainnet data only). */
const USDC = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
/** The issuer of the testnet USDC the routes are paid in (`USDC_TESTNET_ADDRESS` is its contract). */
const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** UptoProxy on testnet (docs/upto-proxy-testnet-report.md): a contract with an interface. */
const UPTO_PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const AQUA = "AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA";

const secret = process.env.BUYER_SECRET;
if (!secret) throw new Error("BUYER_SECRET is required: a testnet account holding USDC");
const buyer = createEd25519Signer(secret, "stellar:testnet").address;

type Json = Record<string, unknown>;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The buyer's testnet USDC (Circle's, not another issuer's asset of that code), in atomic units. */
async function usdc(): Promise<bigint> {
  const account = (await (await fetch(`${HORIZON}/accounts/${buyer}`)).json()) as {
    balances: { asset_code?: string; asset_issuer?: string; balance: string }[];
  };
  const balance =
    account.balances.find(
      (line) => line.asset_code === "USDC" && line.asset_issuer === TESTNET_USDC_ISSUER,
    )?.balance ?? "0";
  return BigInt(balance.replace(".", ""));
}

/** The route's listings in the catalog, once the facilitator has written one; 60 s at most. */
async function listed(resource: string): Promise<Json[]> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const url = `${FACILITATOR}/discovery/resources?network=stellar:testnet&limit=100`;
    const page = (await (await fetch(url)).json()) as { items: Json[] };
    const items = page.items.filter((entry) => entry.resource === resource);
    if (items.length > 0) return items;
    await sleep(5_000);
  }
  return [];
}

/** The `payTo` of the seller's own terms: its unpaid 402's first offer. */
async function payToOf(url: string, init?: RequestInit): Promise<unknown> {
  const header = (await fetch(url, init)).headers.get("PAYMENT-REQUIRED");
  const terms = header ? (JSON.parse(Buffer.from(header, "base64").toString()) as Json) : {};
  return (list(terms.accepts)[0] as Json | undefined)?.payTo;
}

const resultsDir = join(dirname(fileURLToPath(import.meta.url)), "results");
mkdirSync(resultsDir, { recursive: true });
const before = await usdc();
let spent = 0n;
let failed = false;

function report(name: string, checks: Record<string, boolean>, result: Json): void {
  const passed = Object.values(checks).every(Boolean);
  failed ||= !passed;
  writeFileSync(
    join(resultsDir, `${name}.json`),
    `${JSON.stringify({ ...result, checks, passed }, null, 2)}\n`,
  );
  console.log(`${passed ? "PASS" : "FAIL"} ${name}`);
  for (const [check, ok] of Object.entries(checks)) console.log(`  ${ok ? "✓" : "✗"} ${check}`);
}

/** Pays `route` once and checks the answer with `hasData`, the chain and the catalog. */
async function paid(
  route: RouteName,
  args: string[],
  hasData: (body: Json) => boolean,
  attempts = 1,
): Promise<string | undefined> {
  let bought: Bought = await buy(route, args, secret!);
  // A transaction the explorer has not indexed yet is refused and costs nothing: ask again.
  for (let attempt = 1; attempt < attempts && !bought.payment; attempt++) {
    await sleep(10_000);
    bought = await buy(route, args, secret!);
  }
  const transaction = bought.payment?.transaction ?? undefined;
  const onChain = transaction
    ? ((await (await fetch(`${HORIZON}/transactions/${transaction}`)).json()) as Json)
    : {};
  const { service, price, listing, request } = ROUTES[route];
  const resource = `${SERVICES[service]}${listing}`;
  const entries = transaction ? await listed(resource) : [];
  const accepts = list(entries[0]?.accepts)[0] as Json | undefined;
  const { init } = request(args) as { init?: RequestInit };
  const payTo = await payToOf(bought.url, init);
  let body: Json = {};
  try {
    body = JSON.parse(bought.body ?? "{}") as Json;
  } catch {
    // Left empty: `hasData` fails below.
  }
  if (bought.payment) spent += BigInt(bought.payment.amount);
  report(
    route,
    {
      "the seller answered 200 with data": bought.status === 200 && hasData(body),
      "the price paid is the route's price": bought.payment?.amount === price.toString(),
      "the transaction succeeded on testnet": onChain.successful === true,
      "the catalog lists the route once, by its template, at its price, to the 402's payTo":
        entries.length === 1 &&
        accepts?.amount === price.toString() &&
        typeof payTo === "string" &&
        accepts.payTo === payTo,
    },
    {
      route,
      ran_at: new Date().toISOString(),
      request: bought.url,
      status: bought.status,
      error: bought.error,
      paid: bought.payment && { asset: bought.payment.asset, amount: bought.payment.amount },
      transaction,
      ledger: onChain.ledger,
      ledger_closed_at: onChain.created_at,
      explorer: transaction && `https://stellar.expert/explorer/testnet/tx/${transaction}`,
      listing:
        entries.length > 0
          ? { catalog: FACILITATOR, resource, listings: entries.length, pay_to: accepts?.payTo }
          : undefined,
    },
  );
  return transaction;
}

/**
 * Sends a payment for a request the seller must refuse with `status`: nothing is settled. A
 * request that never got as far as a payment (a price above the limit, no funds, an answer
 * before the 402) has `paid: "none"` and is no refusal.
 */
async function refused(
  name: string,
  route: RouteName,
  args: string[],
  status: number,
): Promise<void> {
  const bought = await buy(route, args, secret!);
  report(
    name,
    {
      "a payment was sent and the answer carried no settlement":
        bought.payment === undefined && bought.error?.paid === "unknown",
      [`the seller answered ${status}`]:
        bought.error?.cause.startsWith(`status ${status} `) === true,
    },
    { route, ran_at: new Date().toISOString(), request: bought.url, error: bought.error },
  );
}

const first = await paid("prices.price", ["native"], (body) => typeof body.price_usd === "string");
await paid("prices.ohlcv", ["native", "24h"], (body) => list(body.data).length > 0);
await paid("prices.batch", ["native", USDC], (body) => list(body.prices).length > 0);
const contract = process.env.SOROBANSCAN_CONTRACT;
await paid(
  "sorobanscan.events",
  [contract ?? USDC_TESTNET_ADDRESS],
  (body) => list(body.data).length > 0,
);
await paid(
  "sorobanscan.interface",
  [contract ?? UPTO_PROXY],
  (body) => list((body.interface_metadata as Json | undefined)?.functions).length > 0,
);
const hash = process.env.SOROBANSCAN_TRANSACTION || first;
// Without a hash the path's segment is empty: it still answers 402, and each of the 12 tries
// would send a payment the seller refuses.
if (hash) await paid("sorobanscan.transaction", [hash], (body) => body.hash === hash, 12);
else
  report(
    "sorobanscan.transaction",
    { "there is a settled transaction to ask for": false },
    { route: "sorobanscan.transaction", ran_at: new Date().toISOString() },
  );

await refused("refused-prices-outside-the-sandbox", "prices.price", [AQUA], 403);
await refused(
  "refused-sorobanscan-unknown-transaction",
  "sorobanscan.transaction",
  ["0".repeat(64)],
  404,
);

// The ledger's own word that the refusals cost nothing: the balance fell by the settled prices.
const fell = before - (await usdc());
report(
  "balance",
  { "the buyer's USDC fell by exactly the settled prices": fell === spent },
  { buyer, usdc_before: before.toString(), fell_by: fell.toString(), settled: spent.toString() },
);

process.exitCode = failed ? 1 : 0;
