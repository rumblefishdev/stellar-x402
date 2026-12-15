/* global console, fetch, process */
// A seller on the Rust crate asks a local facilitator's `/verify` about a real `upto` payment
// (task 0140's scope, point 2). The facilitator is the one `local-facilitator.mjs` starts, with
// `UPTO_VERIFY=true`; it verifies `upto` and does not settle it yet (task 0015).
//
// 1. Three new friendbot accounts: the buyer, the seller (payTo) and the seller's receiver
//    authorizer.
// 2. For each mode, the buyer signs the scheme's authorization entry for at most MAX stroops of
//    XLM, naming the mode's receiver authorizer: the seller's own key (self-managed), then the
//    facilitator's account (facilitator-delegated).
// 3. `cargo test --test testnet` runs a seller's gate on the payment. The gate sends `/verify`
//    and, after the route, `/settle` to the facilitator, and the test prints both answers.
//
// Expected: `/verify` answers `isValid: true` in both modes, `/settle` refuses with
// `unsupported_scheme`, and so the seller answers 402 after its route ran.
//
// Run where @stellar/stellar-sdk is installed (see ../upstream/README.md), with CRATE the path of
// packages/sdk/rust, cargo on PATH and the two lines `local-facilitator.mjs` printed:
//   FACILITATOR_URL=http://127.0.0.1:4022 FACILITATOR_ADDRESS=G... \
//     CRATE=<repo>/packages/sdk/rust node upto-verify-local.mjs
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Address, Keypair, Networks, authorizeEntry, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";

const PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
// The buyer's credentials: `sorobanCredentialsAddress`, or `sorobanCredentialsAddressV2`.
const CREDENTIALS = process.env.CREDENTIALS ?? "sorobanCredentialsAddress";
const MAX = process.env.MAX ?? "1000";
const USED = process.env.USED ?? "250";
const TIMEOUT = 300;
const need = (name) => process.env[name] ?? (() => { throw new Error(`set ${name}`); })();
const [facilitatorUrl, facilitatorAddress] = [need("FACILITATOR_URL"), need("FACILITATOR_ADDRESS")];
need("CRATE");
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const log = (line) => console.error(line);

async function funded(name) {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  log(`${name} ${keypair.publicKey()}`);
  return keypair;
}
const [buyer, seller, authorizer] = [
  await funded("buyer"),
  await funded("payTo"),
  await funded("receiver authorizer"),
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

/** The buyer's entry for a payment of at most MAX whose amount `receiverAuthorizer` signs. */
async function payment(receiverAuthorizer) {
  const latest = await server.getLatestLedger();
  // The window in the ledger's own time, as the facilitator reads it.
  const now = Number(latest.closeTime ?? Math.floor(Date.now() / 1000));
  const allowance = latest.sequence + Math.ceil(TIMEOUT / 5);
  return authorizeEntry(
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
        [address(XLM), address(seller.publicKey()), address(receiverAuthorizer), i128(MAX), xdr.ScVal.scvBytes(randomBytes(32)), u64(now - 10), u64(now + TIMEOUT)],
        [call(XLM, "approve", [address(buyer.publicKey()), address(PROXY), i128(MAX), u32(allowance)])],
      ),
    }),
    buyer,
    allowance,
    Networks.TESTNET,
  );
}

const results = [];
for (const mode of ["self-managed", "facilitator-delegated"]) {
  const selfManaged = mode === "self-managed";
  const authorization = await payment(selfManaged ? authorizer.publicKey() : facilitatorAddress);
  log(`${mode}: the seller's gate asks the facilitator…`);
  const env = {
    ...process.env,
    FACILITATOR_URL: facilitatorUrl,
    FACILITATOR_ADDRESS: facilitatorAddress,
    UPTO_AUTHORIZATION: authorization.toXDR("base64"),
    UPTO_PAY_TO: seller.publicKey(),
    UPTO_MAX: MAX,
    UPTO_USED: USED,
  };
  delete env.UPTO_AUTHORIZER_SECRET;
  if (selfManaged) env.UPTO_AUTHORIZER_SECRET = authorizer.secret();
  let printed;
  let passed = true;
  try {
    printed = execFileSync(
      "cargo",
      ["test", "--locked", "--features", "signing", "--test", "testnet", "a_local_facilitator_verifies", "--", "--ignored", "--nocapture"],
      { cwd: process.env.CRATE, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env },
    );
  } catch (error) {
    passed = false;
    printed = String(error.stdout ?? "");
  }
  const line = (key) => printed.split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
  const json = (key) => (line(key) ? JSON.parse(line(key)) : undefined);
  results.push({
    mode,
    credentials: CREDENTIALS,
    passed,
    terms: json("terms"),
    verify: json("verify"),
    settle: json("settle"),
    sellerStatus: Number(line("status")),
  });
}
console.log(
  JSON.stringify(
    { network: "stellar:testnet", facilitator: facilitatorAddress, buyer: buyer.publicKey(), payTo: seller.publicKey(), max: MAX, used: USED, results },
    null,
    2,
  ),
);
if (results.some((result) => !result.passed)) process.exitCode = 1;
