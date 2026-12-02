/**
 * `scripts/restore-pay-to.mjs` against Stellar testnet, as after a reset: an account that does not
 * exist gets funded and a USDC trustline, and a second run changes nothing. Run by hand:
 *
 *   pnpm exec tsx test/live/restore-pay-to.ts
 *
 * The run makes one fresh account with Friendbot and one `changeTrust`; its key is thrown away.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { USDC, planRecovery } from "../../scripts/pay-to.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/restore-pay-to.mjs", import.meta.url));
const key = Keypair.random();
const address = key.publicKey();

function run(): string {
  const r = spawnSync(process.execPath, [SCRIPT, address], {
    input: key.secret(),
    encoding: "utf8",
    timeout: 120_000,
  });
  process.stdout.write(r.stdout + r.stderr);
  if (r.status !== 0) throw new Error(`restore-pay-to.mjs exited ${r.status}`);
  if ((r.stdout + r.stderr).includes(key.secret())) throw new Error("the secret was printed");
  return r.stdout;
}

const expect = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok: ${what}`);
};

const first = run();
expect(/does not exist, asking Friendbot/.test(first), "the first run funds the account");
expect(/trustline added, transaction [0-9a-f]{64}/.test(first), "and adds the trustline");
expect(first.includes("ready, done: fund, trust"), "and reports both steps");

const account = await new Horizon.Server("https://horizon-testnet.stellar.org").loadAccount(
  address,
);
expect(planRecovery(account.balances).length === 0, `Horizon shows the ${USDC.code} trustline`);

const second = run();
expect(second.includes("ready, nothing to do"), "the second run does nothing");
expect(!/Friendbot|trustline added/.test(second), "and sends nothing");
console.log(`account: https://horizon-testnet.stellar.org/accounts/${address}`);
