/* global console, fetch, process, setTimeout */
// An `upto` settlement on testnet whose amount the Rust crate signed, in the scheme's
// self-managed mode. Our facilitator does not settle `upto` yet (task 0015), so this script is
// the facilitator's stand-in on chain: it submits `settle_upto` on the canonical UptoProxy with
// the buyer's entry and the seller's receiver authorization, and the contract checks both.
//
// 1. Four new friendbot accounts: the buyer, the seller (payTo), the seller's receiver authorizer
//    and the account that submits and pays the fee.
// 2. The buyer signs the scheme's authorization entry for at most MAX stroops of XLM (the SDK's
//    `authorizeEntry`; the Rust crate has no `upto` buyer yet).
// 3. The crate signs the receiver authorization for USED: `cargo test --test testnet` runs a
//    seller's gate on the payment and prints what it sends to `/settle`.
// 4. `settle_upto` with both entries is simulated, signed by the submitter and sent.
//
// Run where @stellar/stellar-sdk is installed (see ../upstream/README.md), with CRATE the path of
// packages/sdk/rust and cargo on PATH:
//   CRATE=<repo>/packages/sdk/rust node upto-self-managed.mjs
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

const PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
// The buyer's credentials: `sorobanCredentialsAddress`, or `sorobanCredentialsAddressV2`.
const CREDENTIALS = process.env.CREDENTIALS ?? "sorobanCredentialsAddress";
const MAX = process.env.MAX ?? "1000";
const USED = process.env.USED ?? "250";
const TIMEOUT = 300;
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const log = (line) => console.error(line);

async function funded(name) {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  log(`${name} ${keypair.publicKey()}`);
  return keypair;
}
const [buyer, seller, authorizer, submitter] = [
  await funded("buyer"),
  await funded("payTo"),
  await funded("receiver authorizer"),
  await funded("submitter"),
];

const address = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const u64 = (v) => nativeToScVal(v, { type: "u64" });
const u32 = (v) => nativeToScVal(v, { type: "u32" });
const call = (contract, name, args, subInvocations = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName: name,
        args,
      }),
    ),
    subInvocations,
  });

const latest = (await server.getLatestLedger()).sequence;
const now = Math.floor(Date.now() / 1000);
const allowance = latest + Math.ceil(TIMEOUT / 5);
const paymentId = randomBytes(32);
const [validAfter, deadline] = [now - 60, now + TIMEOUT];
const authorization = await authorizeEntry(
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials[CREDENTIALS](
      new xdr.SorobanAddressCredentials({
        address: new Address(buyer.publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString(randomBytes(8).readBigInt64BE(0).toString()),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: call(
      PROXY,
      "settle_upto",
      [address(XLM), address(seller.publicKey()), address(authorizer.publicKey()), i128(MAX), xdr.ScVal.scvBytes(paymentId), u64(validAfter), u64(deadline)],
      [call(XLM, "approve", [address(buyer.publicKey()), address(PROXY), i128(MAX), u32(allowance)])],
    ),
  }),
  buyer,
  allowance,
  Networks.TESTNET,
);

log("the crate signs the amount…");
const printed = execFileSync(
  "cargo",
  ["test", "--locked", "--features", "signing", "--test", "testnet", "a_seller_signs_the_amount", "--", "--ignored", "--nocapture"],
  {
    cwd: process.env.CRATE,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      UPTO_AUTHORIZATION: authorization.toXDR("base64"),
      UPTO_AUTHORIZER_SECRET: authorizer.secret(),
      UPTO_PAY_TO: seller.publicKey(),
      UPTO_MAX: MAX,
      UPTO_USED: USED,
    },
  },
);
const line = (key) => printed.split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
const terms = JSON.parse(line("terms"));
const receiverAuthorization = xdr.SorobanAuthorizationEntry.fromXDR(line("receiverAuthorization"), "base64");
log(`terms ${JSON.stringify(terms)}`);

const balance = async (who) => {
  const account = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${who}`)).json();
  return account.balances.find((b) => b.asset_type === "native").balance;
};
const before = { buyer: await balance(buyer.publicKey()), payTo: await balance(seller.publicKey()) };

// The operation with both signed entries: the RPC then simulates in enforcing mode.
const operation = Operation.invokeHostFunction({
  func: xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(PROXY).toScAddress(),
      functionName: "settle_upto",
      args: [
        address(XLM),
        address(buyer.publicKey()),
        address(seller.publicKey()),
        address(authorizer.publicKey()),
        i128(MAX),
        i128(USED),
        xdr.ScVal.scvBytes(paymentId),
        u64(validAfter),
        u64(deadline),
        u32(allowance),
      ],
    }),
  ),
  auth: [authorization, receiverAuthorization],
});
const draft = new TransactionBuilder(await server.getAccount(submitter.publicKey()), {
  fee: "10000",
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(operation)
  .setTimeout(TIMEOUT)
  .build();
const simulation = await server.simulateTransaction(draft);
if (rpc.Api.isSimulationError(simulation)) throw new Error(`simulation: ${simulation.error}`);
const transaction = rpc.assembleTransaction(draft, simulation).build();
transaction.sign(submitter);
const sent = await server.sendTransaction(transaction);
if (sent.status === "ERROR") throw new Error(`send: ${JSON.stringify(sent.errorResult)}`);
let result;
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  result = await server.getTransaction(sent.hash);
  if (result.status !== "NOT_FOUND") break;
}
const after = { buyer: await balance(buyer.publicKey()), payTo: await balance(seller.publicKey()) };
console.log(
  JSON.stringify(
    {
      network: "stellar:testnet",
      proxy: PROXY,
      token: XLM,
      buyer: buyer.publicKey(),
      payTo: seller.publicKey(),
      receiverAuthorizer: authorizer.publicKey(),
      buyerCredentials: authorization.credentials.type,
      max: MAX,
      settled: USED,
      status: result.status,
      ledger: result.ledger,
      transaction: sent.hash,
      balances: { before, after },
    },
    null,
    2,
  ),
);
if (result.status !== "SUCCESS") process.exit(1);
