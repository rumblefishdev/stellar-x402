import { Address, xdr } from "@stellar/stellar-sdk";
import type { SorobanRpc } from "@stellar-x402/signer-pool";
import type { Logger } from "../logger.js";
import { unrefTimers, type Scheduler } from "../timers.js";

/** How often the reader reads the proxy's TTL: it falls by a day a day, and the alarm is weeks out. */
export const PROXY_TTL_POLL_MS = 60 * 60_000;

/** The ledger time the value counts down by between reads: Stellar's target, 5 s. */
const LEDGER_MS = 5_000;

/**
 * Failed reads in a row, with no good one since the start, after which the value is 0 (review of
 * #415): about 2 hours. Without it a restart whose reads keep failing would serve no sample, and
 * the rule would resolve an alarm already firing.
 */
export const PROXY_TTL_UNREAD_FAILURES = 3;

export interface ProxyTtlReader {
  /** Reads now, then every `PROXY_TTL_POLL_MS` until `stop()`. A second call does nothing. */
  start(): void;
  stop(): void;
  /** One read: for tests, and the first one `start()` makes. Never rejects. */
  runOnce(): Promise<void>;
  /**
   * Ledgers left before the instance or the code is archived; `undefined` before a good read, and 0
   * after `PROXY_TTL_UNREAD_FAILURES` failed reads with none good.
   */
  ledgersLeft(): number | undefined;
}

/**
 * `upto_proxy_ttl_ledgers` (task 0109): the ledgers left before the UptoProxy's instance or its
 * code, whichever goes first, is archived. An archived proxy makes every `upto` settlement pay for a
 * restore first, over the fee ceiling, so `upto` stops until someone extends it (docs/runbook.md,
 * Extending the UptoProxy's TTL). Read every hour; between reads, and after a failed one, the value
 * counts down from the last good read by the time since, at 5 s a ledger. An extend only raises the
 * TTL and ledgers are 5 s or slower, so a stale value is lower than the real one, never higher: the
 * alarm can fire early, never late. A proxy the RPC doesn't find, as after a testnet reset, is 0,
 * and so is one no read has reached since the start after `PROXY_TTL_UNREAD_FAILURES` tries.
 */
export function createProxyTtl(deps: {
  rpc: Pick<SorobanRpc, "getLedgerEntries">;
  proxy: string;
  logger: Pick<Logger, "warn">;
  now: () => number;
  schedule?: Scheduler;
}): ProxyTtlReader {
  const { rpc, proxy, logger, now } = deps;
  const schedule = deps.schedule ?? unrefTimers;
  const instanceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(proxy).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  /** The last good read: the ledgers left then, and when it landed. */
  let last: { left: number; at: number } | undefined;
  /** Failed reads since the last good one. */
  let failures = 0;
  let running = false;
  let timer: unknown;

  /** The ledgers left on the lower of the two entries; 0 when either is gone. */
  async function read(): Promise<number> {
    const instance = await rpc.getLedgerEntries(instanceKey);
    const entry = instance.entries[0];
    if (entry?.liveUntilLedgerSeq === undefined) return 0;
    const executable = xdr.expectUnionVariant(
      xdr.expectUnionVariant(entry.val, "contractData").contractData.val,
      "scvContractInstance",
    ).instance.executable;
    const code = await rpc.getLedgerEntries(
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({
          hash: xdr.expectUnionVariant(executable, "contractExecutableWasm").wasmHash,
        }),
      ),
    );
    const codeUntil = code.entries[0]?.liveUntilLedgerSeq;
    if (codeUntil === undefined) return 0;
    return Math.max(0, Math.min(entry.liveUntilLedgerSeq, codeUntil) - code.latestLedger);
  }

  async function runOnce() {
    try {
      const left = await read();
      last = { left, at: now() };
      failures = 0;
    } catch (error) {
      failures += 1;
      // The value keeps counting down from the last good read.
      logger.warn("upto_proxy_ttl_read_failed", { proxy, error });
    }
  }

  function tick() {
    if (!running) return;
    timer = schedule.setTimeout(tick, PROXY_TTL_POLL_MS);
    void runOnce();
  }

  return {
    start() {
      if (running) return;
      running = true;
      tick();
    },
    stop() {
      running = false;
      schedule.clearTimeout(timer);
    },
    runOnce,
    ledgersLeft() {
      if (last === undefined) return failures >= PROXY_TTL_UNREAD_FAILURES ? 0 : undefined;
      return Math.max(0, last.left - Math.floor((now() - last.at) / LEDGER_MS));
    },
  };
}
