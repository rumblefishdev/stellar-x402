/**
 * 0075's measurement on Stellar testnet: does a payment from a seller's `payTo` to itself settle,
 * and does it get the route listed in the Bazaar? The seller guide (`docs/developer-guide/
 * seller.md`, step 4) states the answer from this run.
 *
 * Pays the route once from `payTo` itself, then reads the catalog for 90 s. When that payment
 * didn't get the route listed and `BUYER_SECRET` is set, it waits out the catalog's minute per
 * route and pays once more from that second account, so the run also shows the route can be listed
 * at all. Writes `results/self-payment-testnet.json`, with the transactions, never a secret.
 *
 * The route must not be listed yet: serve the example behind a new tunnel, whose URL no payment
 * has listed.
 *
 *   cd examples/http-api && SELLER_ADDRESS=G… X402_API_KEY=x402_… pnpm dev   # one terminal
 *   cloudflared tunnel --url http://localhost:4021               # another
 *   SELLER_URL='https://….trycloudflare.com/weather?city=Warsaw' \
 *     SELLER_SECRET=S… BUYER_SECRET=S… npx tsx test/live/self-payment.ts
 *
 * SELLER_URL       the route, as a buyer calls it: the public https URL with its example query
 * SELLER_SECRET    the secret of the seller's `payTo` (SELLER_ADDRESS); it must hold the price in
 *                  testnet USDC, since it pays itself
 * BUYER_SECRET     optional: a second testnet account holding USDC, paid from only when the
 *                  self-payment wasn't listed
 * FACILITATOR_URL  the catalog to read, default https://x402-facilitator.sorobanscan.com
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPayingFetch, PaymentError } from "@stellar-x402/sdk/buyer";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const HORIZON = "https://horizon-testnet.stellar.org";
const FACILITATOR = process.env.FACILITATOR_URL ?? "https://x402-facilitator.sorobanscan.com";
const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** How long the catalog is read after a payment: the check runs after the settlement answers. */
const LISTING_WAIT_MS = 90_000;
/** The catalog checks one route at most once a minute (`apps/facilitator/src/catalog/budget.ts`). */
const CHECK_WINDOW_MS = 60_000;
/** The catalog's largest page (`apps/facilitator/src/http/discovery.ts`). */
const PAGE = 100;

const sellerUrl = process.env.SELLER_URL;
const sellerSecret = process.env.SELLER_SECRET;
const buyerSecret = process.env.BUYER_SECRET || undefined;
if (!sellerUrl || !sellerSecret) {
  throw new Error("SELLER_URL and SELLER_SECRET are required; see the comment at the top");
}

type Json = Record<string, unknown>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The catalog keys a route by its URL without the query (`canonicalizeUrl`). */
const withoutQuery = (url: string) => {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
};

// 1. The seller's unpaid 402: the route's URL, price and payTo, as the facilitator will see them.
const unpaid = await fetch(sellerUrl);
if (unpaid.status !== 402) throw new Error(`${sellerUrl} answered ${unpaid.status}, not 402`);
const terms = decodePaymentRequiredHeader(unpaid.headers.get("PAYMENT-REQUIRED") ?? "");
const seller = createEd25519Signer(sellerSecret, "stellar:testnet").address;
const offer = terms.accepts.find(
  (entry) =>
    entry.network === "stellar:testnet" &&
    entry.asset === USDC_TESTNET_ADDRESS &&
    entry.payTo === seller,
);
if (!offer) {
  throw new Error(`the 402 has no testnet USDC offer to ${seller}: is SELLER_SECRET payTo's?`);
}
const resource = withoutQuery(terms.resource.url);
if (!resource.startsWith("https://")) {
  throw new Error(`the 402 names ${terms.resource.url}: the Bazaar lists https only`);
}

/**
 * The catalog's listings of this route to `payTo`, on testnet: without `network` the facilitator
 * reads its default network's catalog. Every page, oldest first, since a `payTo` keeps the listings
 * of every tunnel it was paid at.
 */
async function listings(): Promise<Json[]> {
  const found: Json[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const query = new URLSearchParams({
      network: "stellar:testnet",
      payTo: seller,
      limit: String(PAGE),
      offset: String(offset),
    });
    const page = (await (await fetch(`${FACILITATOR}/discovery/resources?${query}`)).json()) as {
      items?: Json[];
    };
    const items = page.items ?? [];
    found.push(
      ...items.filter(
        (entry) => typeof entry.resource === "string" && withoutQuery(entry.resource) === resource,
      ),
    );
    if (items.length < PAGE) return found;
  }
}

/**
 * Reads the catalog until the route is listed, `LISTING_WAIT_MS` at most. `after_ms` counts from
 * `paidAt`, the moment the payment was sent, so it is payment-to-listing.
 */
async function waitForListing(paidAt: number): Promise<{ listed: boolean; after_ms: number }> {
  while (Date.now() - paidAt < LISTING_WAIT_MS) {
    if ((await listings()).length > 0) return { listed: true, after_ms: Date.now() - paidAt };
    await sleep(5_000);
  }
  return { listed: false, after_ms: Date.now() - paidAt };
}

/** An account's testnet USDC (Circle's), in atomic units. */
async function usdc(account: string): Promise<bigint> {
  const body = (await (await fetch(`${HORIZON}/accounts/${account}`)).json()) as {
    balances?: { asset_code?: string; asset_issuer?: string; balance: string }[];
  };
  const line = body.balances?.find(
    (entry) => entry.asset_code === "USDC" && entry.asset_issuer === TESTNET_USDC_ISSUER,
  );
  return BigInt((line?.balance ?? "0").replace(".", ""));
}

/** The transaction as Horizon has it, once it has it: a few tries, as ingestion lags. */
async function onChain(hash: string): Promise<Json> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(`${HORIZON}/transactions/${hash}`);
    if (response.ok) return (await response.json()) as Json;
    await sleep(5_000);
  }
  return {};
}

/**
 * Pays the route once from `secret`'s account and reports what came back, never the secret.
 * `sentAt` is when the payment was sent, before Horizon is asked about it.
 */
async function payFrom(secret: string): Promise<Json & { sentAt: number }> {
  const signer = createEd25519Signer(secret, "stellar:testnet");
  const pay = createPayingFetch({
    schemes: [{ network: "stellar:testnet", client: new ExactStellarScheme(signer) }],
    payer: signer.address,
    assets: { [USDC_TESTNET_ADDRESS]: { maxPerCall: BigInt(offer!.amount) } },
  });
  const sentAt = Date.now();
  const at = new Date(sentAt).toISOString();
  try {
    const response = await pay(sellerUrl!);
    const transaction = response.payment?.transaction ?? undefined;
    const chain = transaction ? await onChain(transaction) : {};
    return {
      sentAt,
      payer: signer.address,
      at,
      status: response.status,
      transaction,
      successful: chain.successful === true,
      ledger: chain.ledger,
      explorer: transaction && `https://stellar.expert/explorer/testnet/tx/${transaction}`,
    };
  } catch (error) {
    if (!(error instanceof PaymentError)) throw error;
    return {
      sentAt,
      payer: signer.address,
      at,
      refused: { code: error.code, paid: error.paid, message: error.message },
      cause: String(error.cause),
    };
  }
}

if ((await listings()).length > 0) {
  throw new Error(`${resource} is already listed to ${seller}: serve it behind a new tunnel`);
}

// 2. The self-payment. Its amount goes back to payTo, so its USDC should not move.
const balanceBefore = await usdc(seller);
const { sentAt: selfPaidAt, ...selfPaid } = await payFrom(sellerSecret);
const selfListing = selfPaid.transaction
  ? await waitForListing(selfPaidAt)
  : { listed: false, after_ms: 0 };
const balanceAfter = await usdc(seller);

// 3. When it wasn't listed: one payment from a second account, past the route's check window.
let buyerPaid: Json | undefined;
let buyerListing: { listed: boolean; after_ms: number } | undefined;
if (!selfListing.listed && buyerSecret) {
  await sleep(Math.max(0, selfPaidAt + CHECK_WINDOW_MS + 5_000 - Date.now()));
  const { sentAt: buyerPaidAt, ...paid } = await payFrom(buyerSecret);
  buyerPaid = paid;
  buyerListing = paid.transaction
    ? await waitForListing(buyerPaidAt)
    : { listed: false, after_ms: 0 };
}

const result = {
  task: "0075",
  ran_at: new Date().toISOString(),
  facilitator: FACILITATOR,
  resource,
  pay_to: seller,
  price: { asset: offer.asset, amount: offer.amount },
  self_payment: {
    ...selfPaid,
    settled: selfPaid.successful === true,
    listed: selfListing.listed,
    listed_after_ms: selfListing.listed ? selfListing.after_ms : undefined,
    pay_to_usdc_before: balanceBefore.toString(),
    pay_to_usdc_after: balanceAfter.toString(),
  },
  second_account: buyerPaid && {
    ...buyerPaid,
    settled: buyerPaid.successful === true,
    listed: buyerListing?.listed,
    listed_after_ms: buyerListing?.listed ? buyerListing.after_ms : undefined,
  },
};

const resultsDir = join(dirname(fileURLToPath(import.meta.url)), "results");
mkdirSync(resultsDir, { recursive: true });
writeFileSync(
  join(resultsDir, "self-payment-testnet.json"),
  `${JSON.stringify(result, null, 2)}\n`,
);

console.log(`self-payment settled: ${result.self_payment.settled ? "yes" : "no"}`);
if (selfPaid.refused) console.log(`  refused: ${JSON.stringify(selfPaid.refused)}`);
console.log(`self-payment listed:  ${selfListing.listed ? "yes" : "no"}`);
console.log(`payTo's USDC moved:   ${balanceBefore === balanceAfter ? "no" : "yes"}`);
if (result.second_account) {
  console.log(`second account settled: ${result.second_account.settled ? "yes" : "no"}`);
  console.log(`second account listed:  ${result.second_account.listed ? "yes" : "no"}`);
} else if (!selfListing.listed) {
  console.log("no second payment: set BUYER_SECRET to check that the route can be listed at all");
}
console.log(`written: ${join(resultsDir, "self-payment-testnet.json")}`);
