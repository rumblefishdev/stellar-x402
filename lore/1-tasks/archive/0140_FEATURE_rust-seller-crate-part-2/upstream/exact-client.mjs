/* global Buffer, Response, URL, console, process */
// What @x402/stellar's client signs for an `exact` payment: `x402Client` with
// `ExactStellarScheme`, run on canned answers of the RPC and of Horizon, with the clock fixed.
// Prints the fixture: the answers, the transactions the client sent to be simulated, and the
// payment it made, once for each way Horizon can answer.
//   node exact-client.mjs <payment-required-upstream.json>
import { readFileSync } from "node:fs";
import { x402Client } from "@x402/core/client";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { Address, Keypair, SorobanDataBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const required = JSON.parse(readFileSync(process.argv[2], "utf8"));
const terms = required.accepts[0];
// A key for this fixture only: the seed is 32 bytes of 0x01.
const SEED = Buffer.alloc(32, 1);
const buyer = Keypair.fromRawEd25519Seed(SEED);
const LATEST_LEDGER = 1_000_000;
const AUTH_NONCE = "-1234567890123456789"; // negative: the nonce is an int64
const NOW_MS = 1_800_000_000_000;
// The two simulations answer different fees, and a minimum that is not the data's own fee, so
// the fixture shows which of them the client's envelope carries.
const SIMULATIONS = [
  { minResourceFee: "54321", dataFee: "50001" },
  { minResourceFee: "65432", dataFee: "60002" },
];

const recorded = new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: new Address(buyer.publicKey()).toScAddress(),
      nonce: xdr.Int64.fromString(AUTH_NONCE),
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    }),
  ),
  rootInvocation: new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(terms.asset).toScAddress(),
        functionName: "transfer",
        args: [
          nativeToScVal(buyer.publicKey(), { type: "address" }),
          nativeToScVal(terms.payTo, { type: "address" }),
          nativeToScVal(terms.amount, { type: "i128" }),
        ],
      }),
    ),
    subInvocations: [],
  }),
});
const simulation = ({ minResourceFee, dataFee }) => ({
  latestLedger: LATEST_LEDGER,
  minResourceFee,
  transactionData: new SorobanDataBuilder().setResourceFee(dataFee).build().toXDR("base64"),
  results: [{ auth: [recorded.toXDR("base64")], xdr: xdr.ScVal.scvVoid().toXDR("base64") }],
  events: [],
});
// The smallest ledger header and metadata the SDK's parser takes; the client reads `sequence`.
const zero32 = Buffer.alloc(32);
const header = new xdr.LedgerHeader({
  ledgerVersion: 25,
  previousLedgerHash: zero32,
  scpValue: new xdr.StellarValue({
    txSetHash: zero32,
    closeTime: xdr.Uint64.fromString("1800000000"),
    upgrades: [],
    ext: xdr.StellarValueExt.stellarValueBasic(),
  }),
  txSetResultHash: zero32,
  bucketListHash: zero32,
  ledgerSeq: LATEST_LEDGER,
  totalCoins: xdr.Int64.fromString("0"),
  feePool: xdr.Int64.fromString("0"),
  inflationSeq: 0,
  idPool: xdr.Uint64.fromString("0"),
  baseFee: 100,
  baseReserve: 5000000,
  maxTxSetSize: 100,
  skipList: [zero32, zero32, zero32, zero32],
  ext: xdr.LedgerHeaderExt.v0(),
});
const meta = xdr.LedgerCloseMeta.v0(
  new xdr.LedgerCloseMetaV0({
    ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
      hash: zero32,
      header,
      ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
    }),
    txSet: new xdr.TransactionSet({ previousLedgerHash: zero32, txs: [] }),
    txProcessing: [],
    upgradesProcessing: [],
    scpInfo: [],
  }),
);
const rpc = {
  getLatestLedger: {
    id: "00".repeat(32),
    protocolVersion: 25,
    sequence: LATEST_LEDGER,
    closeTime: "1800000000",
    headerXdr: header.toXDR("base64"),
    metadataXdr: meta.toXDR("base64"),
  },
  simulateTransaction: SIMULATIONS.map(simulation),
};
// 20 ledgers, newest first, `step` seconds apart: upstream rounds their mean up.
const ledgers = (step) => ({
  _links: {},
  _embedded: {
    records: Array.from({ length: 20 }, (_, i) => ({
      closed_at: new Date(NOW_MS - i * step * 1000).toISOString(),
    })),
  },
});
const horizon = { "5s": ledgers(5), "6s": ledgers(5.05), "one-ledger": { _embedded: { records: [ledgers(5)._embedded.records[0]] } } };

Date.now = () => NOW_MS;
const cases = [];
for (const mode of ["fails", ...Object.keys(horizon)]) {
  const simulated = [];
  const asked = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : (input.url ?? String(input));
    if (url.startsWith("https://rpc.fake")) {
      const raw = init?.body ?? (await input.clone().text());
      const body = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString());
      asked.push(body.method);
      let result = rpc[body.method];
      if (body.method === "simulateTransaction") {
        result = result[simulated.length];
        simulated.push(body.params);
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    asked.push(`GET ${new URL(url).pathname}${new URL(url).search}`);
    if (mode === "fails") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(horizon[mode]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const signer = createEd25519Signer(buyer.secret(), "stellar:testnet");
  const client = new x402Client().register(
    "stellar:*",
    new ExactStellarScheme(signer, { url: "https://rpc.fake" }),
  );
  const payment = await client.createPaymentPayload(required);
  cases.push({ horizon: mode, asked, simulated, payment });
}
console.log(
  JSON.stringify(
    {
      seed: SEED.toString("hex"),
      buyer: buyer.publicKey(),
      nowSeconds: NOW_MS / 1000,
      required,
      rpc,
      horizon,
      cases,
    },
    null,
    2,
  ),
);
