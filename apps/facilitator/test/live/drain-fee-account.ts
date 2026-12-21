/**
 * Drains a testnet fee account down to its reserve, for the key move rehearsal's fallback mode
 * (task 0099 decisions 40-45). It stands in for a thief who empties the float: one payment of
 * everything above the reserve, less its own fee, to the outside wallet. `move-key`'s dry run then
 * shows that it picks fallback mode (decision 43).
 *
 * It never reaches OpenBao (decision 45). It runs on the admin's machine during the restore
 * drill, whose restored OpenBao holds the fee account's key (decision 41): with `--send` it prints
 * the payment's hash and the `bao` line that signs it; run that line in the drill's shell, with its
 * `bao()`, and paste the `vault:v1:…` it prints. The signature is checked against `--from` before
 * the payment is sent. The root token stays in the drill's shell.
 *
 * With `--signer`, it checks the old key's refusal instead (decisions 30, 51): a payment of one
 * stroop from a moved channel account, signed by the old key, must be refused (`txBadAuth`), and
 * that refusal is its success. The signature is checked against `--signer`, and the outside wallet
 * isn't read, since nothing is paid.
 *
 * Testnet only: the network passphrase is testnet's, so nothing it signs counts on pubnet.
 *
 *   --from  the fee account to drain (G…), the address of the key that signs
 *   --to    the outside wallet (G…), which must exist on chain
 *   --key   the Transit key named in the `bao` line (default stellar-testnet-2)
 *   --signer the old key's address (G…): check that it is refused for --from, not drain it
 *   --send  build, take the signature and send; without it, print the plan only
 *   RPC_URL default https://soroban-testnet.stellar.org
 *
 *   cd apps/facilitator && npx tsx test/live/drain-fee-account.ts --from G… --to G… [--send]
 *   … --from <moved channel account> --to G… --signer <old key's address> --key <old key> --send
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { readAccountEntry } from "@stellar-x402/signer-pool";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";
import { viewOf } from "../../src/move-key/plan.js";

/** The payment's fee: one operation at the base fee. */
const FEE_STROOPS = 100n;
/** How long the payment stays valid: time to run the `bao` line and paste its answer. */
const TIMEOUT_SECONDS = 120;
const STROOPS_PER_XLM = 10_000_000n;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function xlm(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  return `${sign}${abs / STROOPS_PER_XLM}.${String(abs % STROOPS_PER_XLM).padStart(7, "0")}`;
}

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    key: { type: "string", default: "stellar-testnet-2" },
    signer: { type: "string" },
    send: { type: "boolean", default: false },
  },
});
const { from, to, key, signer, send } = values;
if (!from || !StrKey.isValidEd25519PublicKey(from)) fail("--from must be the fee account (G…)");
if (!to || !StrKey.isValidEd25519PublicKey(to)) fail("--to must be the outside wallet (G…)");
if (from === to) fail("--to is the fee account itself");
if (signer !== undefined && !StrKey.isValidEd25519PublicKey(signer))
  fail("--signer must be the old key's address (G…)");
/** The refusal check (decision 51): the payment must be refused, not land. */
const refusal = signer !== undefined;

const server = new rpc.Server(process.env.RPC_URL ?? "https://soroban-testnet.stellar.org");

const sourceEntry = await readAccountEntry(server, from);
if (!sourceEntry) fail(`the account ${from} doesn't exist on chain`);
if (!refusal && !(await readAccountEntry(server, to)))
  fail(`the outside wallet ${to} doesn't exist on chain`);

const source = viewOf(sourceEntry);
// The chain checks the signatures before any operation applies, so a refused payment's amount
// never matters: one stroop, even from a channel account that holds only its reserve.
const amount = refusal
  ? 1n
  : source.balance - source.minBalance - source.sellingLiabilities - FEE_STROOPS;
if (amount <= 0n)
  fail(
    `nothing to drain: balance ${xlm(source.balance)} XLM, reserve ${xlm(source.minBalance)} XLM, ` +
      `selling liabilities ${xlm(source.sellingLiabilities)} XLM, fee ${xlm(FEE_STROOPS)} XLM`,
  );

if (refusal) console.log(`refusal check: ${signer} must be refused for ${from}`);
console.log(`from     ${from}`);
console.log(`to       ${to}`);
console.log(`balance  ${xlm(source.balance)} XLM`);
console.log(`amount   ${xlm(amount)} XLM`);
console.log(`fee      ${xlm(FEE_STROOPS)} XLM`);
if (!refusal)
  console.log(`left     ${xlm(source.balance - amount - FEE_STROOPS)} XLM (the reserve)`);
if (!send) {
  console.log(
    `dry run: nothing signed or sent; run again with --send to ${refusal ? "check" : "drain"}`,
  );
  process.exit(0);
}

const tx = new TransactionBuilder(new Account(from, source.sequence), {
  fee: String(FEE_STROOPS),
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount: xlm(amount) }))
  .setTimeout(TIMEOUT_SECONDS)
  .build();
const hash = tx.hash();

console.log(`hash     ${hash.toString("hex")}`);
console.log(`valid for ${TIMEOUT_SECONDS} s. In the drill's shell, run:`);
console.log(
  `  bao write -field=signature transit/sign/${key} key_version=1 ` +
    `input=${hash.toString("base64")} </dev/null`,
);

const prompt = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await prompt.question("paste the signature (vault:v1:…): ")).trim();
prompt.close();

const prefix = "vault:v1:";
if (!answer.startsWith(prefix)) fail(`the signature must start with ${prefix}`);
const signature = Buffer.from(answer.slice(prefix.length), "base64");
const signedBy = signer ?? from;
if (!Keypair.fromPublicKey(signedBy).verify(hash, signature))
  fail(`the signature isn't ${signedBy}'s for this payment: nothing sent`);
tx.addSignature(signedBy, signature.toString("base64"));

/** The codes of a refused signature: what the refusal check expects. */
const REFUSED = new Set(["txBadAuth", "txBadAuthExtra"]);
function refused(code: string): never {
  if (!refusal) fail(`the payment failed: ${code}`);
  if (!REFUSED.has(code)) fail(`refused, but for ${code}, not the signature: check it`);
  console.log(`refused as expected: ${code}`);
  process.exit(0);
}

const sent = await server.sendTransaction(tx);
if (sent.status === "ERROR" && sent.errorResult) refused(sent.errorResult.result().switch().name);
if (sent.status !== "PENDING" && sent.status !== "DUPLICATE")
  fail(
    `sendTransaction answered ${sent.status}: ${sent.errorResult?.result().switch().name ?? ""}`,
  );

const deadline = Date.now() + (TIMEOUT_SECONDS + 30) * 1000;
for (;;) {
  const got = await server.getTransaction(hash.toString("hex"));
  if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    if (refusal) fail(`NOT refused: the old key still signs for ${from} (${hash.toString("hex")})`);
    break;
  }
  if (got.status === rpc.Api.GetTransactionStatus.FAILED)
    refused(got.resultXdr.result().switch().name);
  if (Date.now() > deadline)
    fail(`no result for ${hash.toString("hex")} past its time bound: check it on chain`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

const after = await readAccountEntry(server, from);
console.log(`drained: ${hash.toString("hex")}`);
console.log(`left     ${after ? xlm(viewOf(after).balance) : "?"} XLM`);
console.log("next: move-key's dry run must say fallback");
