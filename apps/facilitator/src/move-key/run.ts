import {
  buildMoveKeyTx,
  checkChannel,
  readAccountEntry,
  type SorobanRpc,
} from "@stellar-x402/signer-pool";
import { Account, type Transaction } from "@stellar/stellar-sdk";
import { getNetworkPassphrase } from "@x402/stellar";
import type { TransitKey } from "../adapters/openbao-transit.js";
import type { MoveKeyConfig } from "../config.js";
import {
  STROOPS_PER_XLM,
  checkAfter,
  planMove,
  viewOf,
  type AccountView,
  type MovePlan,
} from "./plan.js";

/**
 * The key move CLI's runner (task 0099 decision 27): it loads, prints, waits and sends through
 * its ports, and leaves every rule to {@link planMove} and {@link checkAfter}. A dry run by
 * default; only `--send` signs and submits (decision 17).
 */

/** A refusal the operator reads: printed alone on stderr, with exit code 1. */
export class MoveKeyError extends Error {
  override readonly name = "MoveKeyError";
}

export const USAGE =
  "usage: move-key --new-key <Transit key name> [--fee <stroops per operation>] [--send]\n" +
  "  The root token comes on stdin, never as an argument or in the environment.";

/** About one ledger: how often the fallback wait reads the new account (decision 29). */
export const POLL_MS = 5_000;
/** How often the fallback wait says it is still waiting. */
export const WAIT_NOTICE_MS = 30_000;
/** How long the transaction stays valid, in seconds. */
export const TX_TIMEOUT_SECONDS = 120;
/** How often the result of the sent transaction is read. */
export const RESULT_POLL_MS = 1_000;
/** The builder's inclusion fee per operation, unless `--fee` sets another. */
export const DEFAULT_FEE_PER_OP = 100n;

export interface MoveKeyPorts {
  rpc: Pick<SorobanRpc, "getLedgerEntries" | "sendTransaction" | "getTransaction">;
  transit: {
    /** The address of a Transit key's version 1, read with the root token. */
    publicKey(key: string, token: string): Promise<string>;
    /** A signature checked against `signer.address`. */
    sign(signer: TransitKey, hash: Buffer): Promise<Buffer>;
  };
  /** The root token, from stdin. */
  readToken(): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** One line for the operator, on stdout. */
  write(line: string): void;
}

interface Args {
  newKey: string;
  feePerOp: bigint;
  send: boolean;
}

export function parseArgs(argv: readonly string[]): Args {
  let newKey: string | undefined;
  let fee: string | undefined;
  let send = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--send") send = true;
    else if (arg === "--new-key") newKey = argv[++i];
    else if (arg === "--fee") fee = argv[++i];
    else throw new MoveKeyError(`unknown argument ${arg}\n${USAGE}`);
  }
  if (!newKey) throw new MoveKeyError(USAGE);
  if (fee !== undefined && !/^[1-9]\d{0,8}$/.test(fee))
    throw new MoveKeyError(`--fee must be a whole number of stroops, from 1\n${USAGE}`);
  return { newKey, feePerOp: fee === undefined ? DEFAULT_FEE_PER_OP : BigInt(fee), send };
}

/** Stroops as XLM, for the operator. */
export function xlm(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return `${sign}${abs / STROOPS_PER_XLM}${frac ? `.${frac}` : ""} XLM`;
}

export async function runMoveKey(
  argv: readonly string[],
  config: MoveKeyConfig,
  ports: MoveKeyPorts,
): Promise<void> {
  const args = parseArgs(argv);
  const { write } = ports;
  const oldKey = config.facilitatorAddress;
  if (args.newKey === config.openBao.key)
    throw new MoveKeyError(`--new-key names the old key (OPENBAO_KEY ${config.openBao.key})`);
  const token = (await ports.readToken()).trim();
  if (!token) throw new MoveKeyError("no root token on stdin");
  const newKey = await ports.transit.publicKey(args.newKey, token);
  if (newKey === oldKey) throw new MoveKeyError(`${args.newKey} is the old key's account`);
  write(`network ${config.network}`);
  write(`old key ${oldKey} (${config.openBao.key} v${config.openBao.keyVersion})`);
  write(`new key ${newKey} (${args.newKey} v1)`);

  const load = async () => {
    const read = async (address: string): Promise<AccountView | undefined> => {
      const entry = await readAccountEntry(ports.rpc, address);
      return entry && viewOf(entry);
    };
    const [oldFeeAccount, newAccount, ...channels] = await Promise.all([
      read(oldKey),
      read(newKey),
      ...config.channels.map(read),
    ]);
    return {
      oldFeeAccount,
      newAccount,
      channelAccounts: new Map(config.channels.map((ch, i) => [ch, channels[i]])),
    };
  };
  const planned = async () => {
    const loaded = await load();
    const plan = planMove({
      oldKey,
      newKey,
      channels: config.channels,
      feePerOp: args.feePerOp,
      ...loaded,
    });
    return { loaded, plan };
  };

  let { loaded, plan } = await planned();
  print(plan, write);
  if (plan.problems.length > 0) throw new MoveKeyError(`stopped:\n- ${plan.problems.join("\n- ")}`);

  if (plan.create) {
    write(
      `send ${plan.create.amountXlm} XLM to ${plan.create.address} from the outside wallet ` +
        `(a create if the account doesn't exist, else a payment)`,
    );
    if (!args.send) {
      write("dry run: nothing signed or sent; run again with --send to wait for it and move");
      return;
    }
    // Ctrl-C is safe here: nothing is signed yet (decision 29).
    let noticed = ports.now();
    while (plan.create) {
      await ports.sleep(POLL_MS);
      ({ loaded, plan } = await planned());
      if (plan.problems.length > 0)
        throw new MoveKeyError(`stopped:\n- ${plan.problems.join("\n- ")}`);
      if (plan.create && ports.now() - noticed >= WAIT_NOTICE_MS) {
        write(`waiting for ${plan.create.amountXlm} XLM on ${plan.create.address}`);
        noticed = ports.now();
      }
    }
    write("the new account holds the refill; the plan again:");
    print(plan, write);
  }

  const source = plan.mode === "intact" ? loaded.oldFeeAccount! : loaded.newAccount!;
  const networkPassphrase = getNetworkPassphrase(config.network);
  const { tx, signers } = buildMoveKeyTx({
    mode: plan.mode,
    source: new Account(source.address, source.sequence),
    oldKey,
    newKey,
    channels: plan.move,
    oldFeeAccountExists: plan.merge,
    networkPassphrase,
    fee: Number(args.feePerOp),
    timeoutSeconds: TX_TIMEOUT_SECONDS,
  });
  write(`transaction ${tx.hash().toString("hex")}: ${tx.operations.length} operations`);
  if (!args.send) {
    write("dry run: nothing signed or sent; run again with --send to move");
    return;
  }

  const keys: Record<string, TransitKey> = {
    [oldKey]: {
      key: config.openBao.key,
      keyVersion: config.openBao.keyVersion,
      address: oldKey,
      token,
    },
    [newKey]: { key: args.newKey, keyVersion: 1, address: newKey, token },
  };
  for (const signer of signers) {
    const signature = await ports.transit.sign(keys[signer]!, tx.hash());
    tx.addSignature(signer, signature.toString("base64"));
    write(`signed by ${signer}`);
  }
  await submit(tx, ports);

  const after = await load();
  const channelProblems = new Map<string, string | undefined>();
  for (const channel of plan.move)
    channelProblems.set(channel, await checkChannel(ports.rpc, channel, newKey));
  const problems = checkAfter({
    plan,
    oldKey,
    newKey,
    oldFeeAccount: after.oldFeeAccount,
    newAccount: after.newAccount,
    channelProblems,
  });
  if (problems.length > 0)
    throw new MoveKeyError(`sent, but the check after failed:\n- ${problems.join("\n- ")}`);
  write(
    `moved: ${plan.move.length} channels now sign with ${newKey} alone` +
      (plan.merge ? ", and the old fee account is merged into its account" : ""),
  );
  if (plan.lost.length > 0)
    write(`replace the ${plan.lost.length} lost channels with create-channels (decision 21)`);
}

function print(plan: MovePlan, write: (line: string) => void): void {
  write(`mode ${plan.mode}${plan.why ? `: ${plan.why}` : ""}`);
  write(`source ${plan.source}`);
  write(`move ${plan.move.length} channels${plan.move.length ? `: ${plan.move.join(", ")}` : ""}`);
  for (const { channel, reason, others } of plan.lost)
    write(`lost ${channel}: ${reason}${others ? ` (${others.join(", ")})` : ""}`);
  write(`merge the old fee account: ${plan.merge ? "yes" : "no"}`);
  write(`fee ${xlm(plan.feeStroops)}`);
  if (plan.create?.has !== undefined) write(`the new account holds ${xlm(plan.create.has)}`);
}

/** Sends `tx` and waits for its result until it can no longer land. */
async function submit(tx: Transaction, ports: MoveKeyPorts): Promise<void> {
  const hash = tx.hash().toString("hex");
  const sent = await ports.rpc.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER")
    throw new MoveKeyError(
      `the RPC refused the transaction (${sent.status}` +
        `${sent.errorResult ? `: ${sent.errorResult.result().switch().name}` : ""}); nothing moved`,
    );
  ports.write(`sent ${hash}`);
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0) * 1_000;
  for (;;) {
    const res = await ports.rpc.getTransaction(hash);
    if (res.status === "SUCCESS") {
      ports.write(`landed in ledger ${res.ledger}`);
      return;
    }
    if (res.status === "FAILED")
      throw new MoveKeyError(
        `the transaction failed in ledger ${res.ledger}: ` +
          `${res.resultXdr.result().switch().name}; read its result before running again`,
      );
    // Past its time bound, plus a few ledgers to be sure it can't land.
    if (maxTime > 0 && ports.now() > maxTime + 3 * POLL_MS)
      throw new MoveKeyError(
        `the transaction didn't land by ${new Date(maxTime).toISOString()}; nothing moved, run again`,
      );
    await ports.sleep(RESULT_POLL_MS);
  }
}
