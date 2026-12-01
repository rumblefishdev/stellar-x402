#!/usr/bin/env node
// @ts-check
// Brings a seller's payTo account back after a testnet reset (task 0042): the reset removes the
// account and its USDC trustline, the seller's 402 and its catalog listing keep naming it, and
// every payment then fails with `payto_trustline_missing`. Testnet only.
//
// Idempotent: Friendbot only when the account does not exist, `changeTrust` only when the
// trustline is missing. The account keeps its address, so nothing is redeployed or relisted. A
// trustline the issuer deauthorized is reported (exit 1), not fixed: only the issuer can.
//
// Usage: <the secret on stdin> | node deploy/scripts/restore-pay-to.mjs <G...>
//   <G...>  the payTo the key must belong to; another key is refused before any request.
//   stdin   the account's secret key, bare or inside JSON, e.g. straight from Secrets Manager:
//             aws secretsmanager get-secret-value --secret-id <id> --query SecretString \
//               --output text --profile stellar --region eu-central-1 \
//               | node deploy/scripts/restore-pay-to.mjs <G...>
//           Never as an argument or in a file: an argument shows in `ps` and the shell's history.
// Exit:  0 the account can be paid in USDC, 1 it can't yet (the reason on stderr), 2 usage.
import { text } from "node:stream/consumers";
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { USDC, planRecovery, secretFrom, trustlineRevoked } from "./pay-to.mjs";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";

const args = process.argv.slice(2);
const payTo = args[0] ?? "";
if (args.length !== 1 || !StrKey.isValidEd25519PublicKey(payTo)) {
  console.error("usage: <the secret on stdin> | node deploy/scripts/restore-pay-to.mjs <G...>");
  process.exit(2);
}

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`${payTo}: ${message}`);
  process.exit(1);
}

/** @type {Keypair} */
let keypair;
try {
  keypair = Keypair.fromSecret(secretFrom(await text(process.stdin)));
} catch (error) {
  fail(/** @type {Error} */ (error).message);
}
if (keypair.publicKey() !== payTo)
  fail(`the key on stdin is ${keypair.publicKey()}'s, not this account's: nothing was changed`);

const horizon = new Horizon.Server(HORIZON_URL);

/** The account as Horizon has it, or null when it does not exist. */
async function load() {
  try {
    return await horizon.loadAccount(payTo);
  } catch (error) {
    if (/** @type {{ response?: { status?: number } }} */ (error).response?.status === 404)
      return null;
    throw error;
  }
}

try {
  let account = await load();
  const steps = planRecovery(account ? account.balances : null);

  if (steps.includes("fund")) {
    console.log(`${payTo}: the account does not exist, asking Friendbot`);
    const res = await fetch(`${FRIENDBOT_URL}/?addr=${payTo}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) fail(`Friendbot answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    account = await load();
    if (!account) fail("Friendbot answered 200 but Horizon does not have the account yet: rerun");
  }

  if (steps.includes("trust") && account) {
    console.log(`${payTo}: no ${USDC.code} trustline, adding it`);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.changeTrust({ asset: new Asset(USDC.code, USDC.issuer) }))
      .setTimeout(120)
      .build();
    tx.sign(keypair);
    try {
      const sent = await horizon.submitTransaction(tx);
      console.log(`${payTo}: trustline added, transaction ${sent.hash}`);
    } catch (error) {
      const codes =
        /** @type {{ response?: { data?: { extras?: { result_codes?: unknown } } } }} */ (error)
          .response?.data?.extras?.result_codes;
      if (JSON.stringify(codes ?? "").includes("op_no_issuer"))
        fail(
          `${USDC.code}'s issuer ${USDC.issuer} does not exist on testnet yet: after a reset ` +
            "Circle brings it back; rerun then",
        );
      fail(`changeTrust failed: ${codes ? JSON.stringify(codes) : String(error)}`);
    }
    account = await load();
  }

  const balances = account?.balances ?? [];
  if (planRecovery(account ? balances : null).length > 0)
    fail("still not payable after the steps above: read Horizon and rerun");
  if (trustlineRevoked(balances))
    fail(
      `the ${USDC.code} trustline is there but its issuer deauthorized it: only ${USDC.issuer} ` +
        "can authorize it again, nothing here fixes it",
    );
  const amount = (/** @type {(b: (typeof balances)[number]) => boolean} */ is) =>
    balances.find(is)?.balance ?? "0";
  const xlm = amount((b) => b.asset_type === "native");
  const usdc = amount((b) => "asset_code" in b && b.asset_code === USDC.code);
  console.log(
    `${payTo}: ready, ${steps.length === 0 ? "nothing to do" : `done: ${steps.join(", ")}`} ` +
      `(${xlm} XLM, ${usdc} ${USDC.code})`,
  );
} catch (error) {
  // A Horizon or network error: its message holds no key (the key is never sent as text).
  fail(`${/** @type {Error} */ (error).name}: ${/** @type {Error} */ (error).message}`);
}
