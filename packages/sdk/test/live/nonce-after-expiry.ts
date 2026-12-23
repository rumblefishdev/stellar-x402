/**
 * Testnet run of 0043: what the chain says about a payer's nonce around its auth entry's expiry,
 * the reads a buyer's `payment_unknown` check rests on.
 *
 * Two `exact` payments are signed with upstream's client, for the same payer and the same terms:
 * A is sent, B never is. The script reads both nonce entries right after A lands, at B's expiry
 * ledger, one ledger after and thirteen after; sends B once its expiry ledger has closed, which
 * the chain must refuse; and finds A's transaction from its nonce entry alone
 * (`lastModifiedLedgerSeq`, then `getTransactions` for that ledger, 0141). It also records the
 * ledgers each payment signed against the seller's `maxTimeoutSeconds`, and the RPC's retention.
 * At each read it also asks `checkPayment` about both, as a buyer would after `payment_unknown`.
 *
 * A third party sends A here, as a facilitator would: a fresh account with the payer's operation
 * and signed auth entry. Every account is a fresh friendbot-funded one; the asset is testnet XLM.
 *
 *   cd packages/sdk && pnpm exec tsx test/live/nonce-after-expiry.ts
 *
 * The results, with every hash, go to `test/live/results/nonce-after-expiry-testnet.json`.
 * Testnet only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { createEd25519Signer, getAddressCredentials } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { checkPayment, type SentPayment } from "../../src/buyer/index.js";

const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const MAX_TIMEOUT_SECONDS = 60;
const server = new rpc.Server(RPC_URL);
const log = (message: string) => process.stderr.write(`[0043] ${message}\n`);

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  return keypair;
}

const payer = await funded();
const submitter = await funded();
const payTo = (await funded()).publicKey();

const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  asset: XLM_SAC_TESTNET,
  amount: "1000",
  payTo,
  maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
  extra: { areFeesSponsored: true },
};
const scheme = new ExactStellarScheme(createEd25519Signer(payer.secret(), network));

/** A signed payment: its transaction, and the nonce and expiry its auth entry carries. */
async function sign() {
  const signedAt = (await server.getLatestLedger()).sequence;
  const payload = await scheme.createPaymentPayload(2, requirements);
  const tx = TransactionBuilder.fromXDR(
    (payload.payload as { transaction: string }).transaction,
    Networks.TESTNET,
  ) as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const auth = op.auth ?? [];
  if (auth.length !== 1) throw new Error(`expected one auth entry, got ${auth.length}`);
  const credentials = getAddressCredentials(auth[0]!.credentials);
  if (!credentials) throw new Error(`no address credentials: ${auth[0]!.credentials.type}`);
  return {
    op,
    signedAt,
    nonce: credentials.nonce.toString(),
    expiration: credentials.signatureExpirationLedger,
  };
}
type Signed = Awaited<ReturnType<typeof sign>>;

/** The payer's operation and signed auth entry in a transaction of the submitter's. */
async function sendAsThirdParty(payment: Signed) {
  const built = new TransactionBuilder(await server.getAccount(submitter.publicKey()), {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeHostFunction({ func: payment.op.func, auth: payment.op.auth ?? [] }),
    )
    .setTimeout(120)
    .build();
  const tx = await server.prepareTransaction(built);
  tx.sign(submitter);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`send: ${sent.errorResult?.toXDR("base64")}`);
  const landed = await server.pollTransaction(sent.hash, { attempts: 40 });
  return {
    hash: sent.hash,
    status: landed.status,
    ledger: "ledger" in landed ? landed.ledger : null,
  };
}

/** The payer's nonce entry, as `createNonceLookup` builds its key (0141), with its ledgers. */
async function readNonce(nonce: string) {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(payer.publicKey()).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce) })),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
  const { entries, latestLedger } = await server.getLedgerEntries(key);
  const entry = entries[0];
  return {
    latestLedger,
    present: entry !== undefined,
    lastModifiedLedgerSeq: entry?.lastModifiedLedgerSeq ?? null,
    liveUntilLedgerSeq: entry?.liveUntilLedgerSeq ?? null,
  };
}

async function waitForLedger(sequence: number) {
  for (;;) {
    const latest = (await server.getLatestLedger()).sequence;
    if (latest >= sequence) return latest;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const reads: Record<string, unknown>[] = [];
/** The payment as `payment_unknown` carries it, for `checkPayment`. */
const sentOf = (payment: Signed): SentPayment => ({
  network,
  payer: payer.publicKey(),
  payTo,
  asset: XLM_SAC_TESTNET,
  amount: requirements.amount,
  nonce: payment.nonce,
  signedLedger: payment.signedAt,
  expirationLedger: payment.expiration,
});
const check = (payment: Signed) => checkPayment(sentOf(payment), { rpc: () => server });

async function readBoth(when: string, a: Signed, b: Signed) {
  const [ra, rb] = [await readNonce(a.nonce), await readNonce(b.nonce)];
  const [ca, cb] = [await check(a), await check(b)];
  reads.push({ when, a: ra, b: rb, checkA: ca, checkB: cb });
  log(
    `${when}: A ${ra.present ? "present" : "absent"} (${ca.status}), ` +
      `B ${rb.present ? "present" : "absent"} (${cb.status})`,
  );
}

const a = await sign();
const b = await sign();
log(`A nonce ${a.nonce} expires ${a.expiration}; B nonce ${b.nonce} expires ${b.expiration}`);

const sentA = await sendAsThirdParty(a);
log(`A ${sentA.status} ${sentA.hash} in ledger ${sentA.ledger}`);
await readBoth("after A landed", a, b);

const expiry = b.expiration;
await waitForLedger(expiry);
await readBoth("at B's expiry ledger", a, b);

await waitForLedger(expiry + 1);
await readBoth("one ledger after", a, b);

// B's expiry ledger has closed: whatever ledger B lands in, its signature has run out.
let sentB: Record<string, unknown>;
try {
  sentB = { ...(await sendAsThirdParty(b)) };
} catch (error) {
  sentB = { refused: String(error).slice(0, 400) };
}
log(`B after its expiry: ${JSON.stringify(sentB)}`);
await readBoth("after B was sent", a, b);

await waitForLedger(expiry + 13);
await readBoth("thirteen ledgers after", a, b);

// A's transaction from its nonce entry alone: the ledger that wrote it, then that ledger's list.
const written = (await readNonce(a.nonce)).lastModifiedLedgerSeq;
let found: Record<string, unknown> = { ledger: written };
if (written !== null) {
  const page = await server.getTransactions({ startLedger: written, pagination: { limit: 200 } });
  const inLedger = page.transactions.filter((tx) => tx.ledger === written);
  found = {
    ledger: written,
    transactionsInLedger: inLedger.length,
    matchesA: inLedger.some((tx) => tx.txHash === sentA.hash),
    oldestLedger: page.oldestLedger,
    latestLedger: page.latestLedger,
  };
}
log(`lookup by nonce: ${JSON.stringify(found)}`);

const health = await server.getHealth();
const results = {
  date: new Date().toISOString(),
  rpc: RPC_URL,
  maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
  payer: payer.publicKey(),
  submitter: submitter.publicKey(),
  payTo,
  a: {
    nonce: a.nonce,
    signedAt: a.signedAt,
    expiration: a.expiration,
    signedLedgers: a.expiration - a.signedAt,
    sent: sentA,
  },
  b: {
    nonce: b.nonce,
    signedAt: b.signedAt,
    expiration: b.expiration,
    signedLedgers: b.expiration - b.signedAt,
    sentAfterExpiry: sentB,
  },
  reads,
  lookupByNonce: found,
  health,
};
const out = new URL("./results/nonce-after-expiry-testnet.json", import.meta.url);
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
log(`results: ${out.pathname}`);
