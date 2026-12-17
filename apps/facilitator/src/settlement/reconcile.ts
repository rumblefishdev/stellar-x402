import { Transaction, rpc } from "@stellar/stellar-sdk";
import type { StellarNetwork } from "@stellar-x402/config";
import {
  cannotLand,
  failureCause,
  rewrappedOutcome,
  type SorobanRpc,
  type SubmitResult,
} from "@stellar-x402/signer-pool";
import { getNetworkPassphrase } from "@x402/stellar";
import type { Logger } from "../logger.js";
import type { NetworkMetrics } from "../metrics.js";
import type {
  AttemptUpdate,
  SettlementAttempt,
  SettlementRecord,
  SettlementStore,
} from "../ports/index.js";
import { isFinalRecord, resultUpdate, type Records } from "./records.js";
import type { IsNonceUsed } from "./nonce-used.js";
import { SETTLE_REASONS, reasonAfterFailure } from "./reasons.js";
import { payerExpiration } from "./verify.js";

export interface ReconcilerDeps {
  network: StellarNetwork;
  store: SettlementStore;
  rpc: Pick<SorobanRpc, "getTransaction">;
  /** Shared with `/settle`, so both write through one module and see one `answeredHere`. */
  records: Records;
  logger: Logger;
  metrics: NetworkMetrics;
  /**
   * `SETTLE_BUDGET_MS`: past it plus `MARGIN_MS`, the call that claimed has stopped signing for its
   * claim. The time alone keeps no hash out: a write sent just before the budget can reach the
   * store after it. What does is `addHash`'s state check, which refuses a closed record.
   */
  budgetMs: number;
  /** Whether the payer's nonce is used on chain, read after our transaction failed (0141). */
  nonceUsed: IsNonceUsed;
  now?: () => number;
}

/** Added to the budget before a sweep closes a claim with no hash (decision 13). */
const MARGIN_MS = 5_000;
/** Records resolved at once, so a backlog after an outage doesn't flood the RPC. */
const CONCURRENCY = 4;
/** How often a record whose hash fell out of the RPC's history is checked again (decision 27). */
const HISTORY_GONE_RECHECK_MS = 5 * 60_000;

/** What one sweep did, by the state each record ended in; `open` stayed non-final. */
export type SweepReport = Record<
  "rejected" | "success" | "failed" | "expired" | "open" | "errors",
  number
>;

type Outcome = keyof SweepReport;

/**
 * Settlement reconciliation (AD-16, 0019): finishes records a crash, a restart or a store outage
 * left non-final, from the network's answer for each of their hashes. Writes go through
 * `records`, forward-only compare-and-sets, so a sweep can run beside `/settle` and the pool's
 * `resolved` events. A hash the network doesn't know stays open until its bound has passed
 * (decision 1), and a record expires only once every hash is dead (decision 5) and no hash was
 * stored since the sweep read them (decision 26).
 */
export function createReconciler(deps: ReconcilerDeps) {
  const { network, store, records, logger, metrics, now = Date.now } = deps;

  /**
   * Finishes a record as `success` or `failed` from the hash that landed. A success the process
   * answered while the store was down is marked answered (decision 9); one it didn't stays
   * unmarked, so a repeat gets it.
   */
  const land = async (
    record: SettlementRecord,
    attempt: SettlementAttempt,
    res: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse,
    others: AttemptUpdate[],
    byInnerHash = false,
  ): Promise<Outcome> => {
    const success = res.status === rpc.Api.GetTransactionStatus.SUCCESS;
    const state = success ? "success" : "failed";
    // Found by the inner hash: another envelope of ours may have landed (0087). Ours is then dead,
    // theirs is added as the hash that landed, and their fee account paid.
    const found = byInnerHash
      ? rewrappedOutcome(res, attempt.hash, getNetworkPassphrase(network))
      : undefined;
    const rewrap = found?.rewrap;
    const failure = success ? undefined : failureCause(res);
    const channel = attempt.channel !== undefined && { channel: attempt.channel };
    const { record: finished, won } = await records.finish(
      record.key,
      {
        state,
        ledger: res.ledger,
        feeCharged: found?.feeCharged ?? res.resultXdr.feeCharged().toBigInt(),
        ...channel,
        ...(failure && {
          errorReason: await reasonAfterFailure(
            SETTLE_REASONS.failed,
            record.payer,
            record.nonce,
            deps.nonceUsed,
          ),
          failure,
        }),
        attempts: rewrap
          ? [
              ...others,
              { hash: attempt.hash, state: "dead" },
              { hash: found.hash!, state: "landed", rewrapOf: attempt.hash, ...channel },
            ]
          : [...others, { hash: attempt.hash, state: "landed" }],
      },
      "resolved",
    );
    if (rewrap && won)
      records.rewrapped(record.key, {
        ours: attempt.hash,
        landed: found.hash!,
        feeSource: rewrap.feeSource,
        state,
      });
    if (!won) return "open";
    if (success && finished) await markIfAnswered(finished);
    return success ? "success" : "failed";
  };

  /** Marks a success this process answered without the store's mark; any other stays unmarked. */
  const markAnswered = async (key: SettlementRecord["key"]) => {
    if (!records.unmarked.has(key)) return;
    await store.markSuccessAnswered(key, now());
    // Marked now, or already by a repeat: either way the store holds it.
    records.unmarked.delete(key);
    records.answeredHere.delete(key);
  };

  /** The hook runs even when the mark fails: the record is final, so no sweep comes back to it. */
  const markIfAnswered = async (record: SettlementRecord) => {
    try {
      await markAnswered(record.key);
    } finally {
      records.onSuccess(record, "resolved");
    }
  };

  /** A key a pass below couldn't check: logged, and tried again by the next sweep. */
  const keyFailed = (key: SettlementRecord["key"], error: unknown) =>
    logger.warn("settlement_reconcile_failed", { network, settlementKey: key, error });

  /**
   * Successes already stored whose mark failed: their record is final, so no sweep reads it. One
   * key at a time, so one that keeps failing doesn't stop the sweep.
   */
  const retryMarks = async () => {
    for (const key of [...records.unmarked]) {
      try {
        const record = await store.get(key);
        if (record?.state === "success") await markAnswered(key);
      } catch (error) {
        keyFailed(key, error);
      }
    }
  };

  /**
   * Records whose final write threw (decision 29): one that is final committed after all, so its
   * hooks run here; one that isn't stays listed, and the writer that finishes it runs them.
   */
  const runLostHooks = async () => {
    for (const key of [...records.unconfirmed]) {
      try {
        const record = await store.get(key);
        if (!record) records.unconfirmed.delete(key);
        // Only while the key is still listed: a writer that took it out during the read either
        // won (and runs the hooks) or lost to this final record and puts it back for the next
        // sweep, so the hooks, and the fee, run once.
        else if (isFinalRecord(record) && records.unconfirmed.delete(key)) {
          records.onFinal(record, "resolved");
          if (record.state === "success") records.onSuccess(record, "resolved");
        }
      } catch (error) {
        keyFailed(key, error);
      }
    }
  };

  /**
   * The ledger bound of a hash stored without one: the payer's auth expiry, past which no envelope
   * of this payment can land, ours or someone else's fee bump of it (0087).
   */
  const fallbackLedger = (record: SettlementRecord) => payerLedgerBound(record, network);

  /**
   * Whether the RPC's history reaches back to the record's claim: only then does `NOT_FOUND` say a
   * hash never landed. RPC keeps a window of ledgers (testnet's reports 120960, about 7 days;
   * other providers differ), so after a longer outage a landed hash is `NOT_FOUND` too.
   */
  const historyCovers = (record: SettlementRecord, res: rpc.Api.GetMissingTransactionResponse) =>
    res.oldestLedgerCloseTime <= record.createdAt / 1000;

  /**
   * Keys reported by `settlement_history_gone`, each logged once per process, with when it was
   * last checked: an operator resolves it, so it is checked again only every few minutes.
   */
  const historyGone = new Map<SettlementRecord["key"], number>();

  /**
   * The `createdAt` of the oldest record the latest listing left open, `history_gone` ones left
   * out (an operator owns them): `null` with none, `undefined` before the first listing. Set
   * right after each listing, from what it listed, and again at the end of the sweep, from what
   * it left open; a sweep that couldn't list keeps it, so the age it feeds keeps rising (0027
   * AD-5, decision 56).
   */
  let oldestOpenCreatedAt: number | null | undefined;

  const oldestOf = (listed: readonly SettlementRecord[]): number | null => {
    let oldest: number | null = null;
    for (const record of listed) {
      if (historyGone.has(record.key)) continue;
      if (oldest === null || record.createdAt < oldest) oldest = record.createdAt;
    }
    return oldest;
  };

  const pastBound = (
    record: SettlementRecord,
    attempt: SettlementAttempt,
    res: rpc.Api.GetMissingTransactionResponse,
  ) =>
    cannotLand(res, {
      maxTime: attempt.maxTime,
      maxLedger: attempt.maxLedger ?? fallbackLedger(record),
    });

  const resolveRecord = async (record: SettlementRecord): Promise<Outcome> => {
    // `addHash` moves `claimed` to `signed`, so a `claimed` record has no hash of its own claim:
    // its hashes, if any, are an expired `upto` envelope's from before a reopen (ADR 0017 decision
    // 5), whose attempts are dead. It is judged as one with no hashes, so a sweep never ends it
    // while the reopening call still signs.
    if (record.hashes.length === 0 || record.state === "claimed") {
      if (record.state !== "claimed") return "open";
      // A call may still sign it, also another process's during a deploy (decisions 13, 27).
      if (now() <= record.createdAt + deps.budgetMs + MARGIN_MS) return "open";
      // Explicitly from `claimed`: atomic with `addHash`, so a hash stored meanwhile wins.
      // Against the version this sweep read: a claim reopened since is a new one (0073).
      const ended = await records.finalWrite(record.key, () =>
        store.transition(
          record.key,
          "claimed",
          { state: "rejected", errorReason: SETTLE_REASONS.interrupted, updatedAt: now() },
          record.version,
        ),
      );
      if (!ended) return "open";
      records.onFinal(ended, "resolved");
      return "rejected";
    }

    const attempts = await store.attempts(record.key);
    const dead: AttemptUpdate[] = [];
    let open = 0;
    for (const attempt of attempts) {
      if (attempt.state === "dead") continue;
      const res = await deps.rpc.getTransaction(attempt.hash);
      if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        if (!pastBound(record, attempt, res)) open++;
        else if (historyCovers(record, res)) {
          // Ours never landed, but someone else's fee bump of its inner transaction may have
          // (0087). A hash stored before the inner one was kept is resolved by itself alone.
          if (attempt.innerHash !== undefined) {
            const inner = await deps.rpc.getTransaction(attempt.innerHash);
            if (inner.status !== rpc.Api.GetTransactionStatus.NOT_FOUND)
              return land(record, attempt, inner, dead, true);
            // The same rule as for our own hash: a node behind the bound, or without the
            // history, may not have seen theirs land, so the attempt stays open.
            if (!pastBound(record, attempt, inner) || !historyCovers(record, inner)) {
              open++;
              continue;
            }
          }
          dead.push({ hash: attempt.hash, state: "dead" });
        } else {
          // It may have landed before the RPC's history: an operator checks it (decision 22). It
          // can't land again past its bound, so free its payer and asset's slot (0024): held, it
          // would answer every later payment of them `busy` for good.
          open++;
          await store.freeInFlight(record.key);
          if (!historyGone.has(record.key)) {
            logger.warn("settlement_history_gone", {
              network,
              settlementKey: record.key,
              transaction: attempt.hash,
              // Someone else's fee bump of it lands under another hash, found by this one (0087).
              ...(attempt.innerHash !== undefined && { innerHash: attempt.innerHash }),
              oldestLedger: res.oldestLedger,
            });
            metrics.increment("settlement_history_gone_total");
          }
          historyGone.set(record.key, now());
        }
        continue;
      }
      return land(record, attempt, res, dead);
    }
    // Every hash this read saw is dead. A `/settle` call may still store a rebuilt one, so the
    // write needs the version the record was listed with, which `attempts()` read after: a hash
    // stored since makes it fail, and the next sweep checks that hash too (decision 26).
    if (open === 0) {
      const { won } = await records.finish(
        record.key,
        { state: "expired", errorReason: SETTLE_REASONS.expired, attempts: dead },
        "resolved",
        { version: record.version },
      );
      return won ? "expired" : "open";
    }
    if (dead.length > 0) await store.markAttempts(record.key, dead, now());
    return "open";
  };

  /**
   * One pass over the network's non-final records, at most `CONCURRENCY` at a time. A store that
   * fails to list rejects the sweep; a record whose RPC or store call fails is counted in
   * `errors` and stays as it is, for the next sweep. `onListed` runs once the records are listed.
   */
  const sweep = async (onListed?: () => void): Promise<SweepReport> => {
    const report: SweepReport = {
      rejected: 0,
      success: 0,
      failed: 0,
      expired: 0,
      open: 0,
      errors: 0,
    };
    await runLostHooks();
    await retryMarks();
    const queue = await store.listNonFinal(network);
    // Before any record is read, so a first sweep stuck on the RPC already shows the backlog.
    oldestOpenCreatedAt = oldestOf(queue);
    onListed?.();
    /** Listed records this sweep left non-final; the history_gone ones are filtered out below. */
    const open: SettlementRecord[] = [];
    const worker = async () => {
      for (let record = queue.shift(); record; record = queue.shift()) {
        const checkedAt = historyGone.get(record.key);
        if (checkedAt !== undefined && now() - checkedAt < HISTORY_GONE_RECHECK_MS) {
          report.open++;
          continue;
        }
        let outcome: Outcome;
        try {
          outcome = await resolveRecord(record);
        } catch (error) {
          logger.warn("settlement_reconcile_failed", {
            network,
            settlementKey: record.key,
            error,
          });
          outcome = "errors";
        }
        report[outcome]++;
        if (outcome === "open" || outcome === "errors") open.push(record);
        else {
          historyGone.delete(record.key);
          metrics.increment("settlement_reconciled_total", { state: outcome });
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // At the end, so both the pass that found a record's history gone and the skip above leave it
    // out.
    oldestOpenCreatedAt = oldestOf(open);
    // Only a sweep that changed or failed something: one runs every few seconds.
    if (report.open < Object.values(report).reduce((sum, n) => sum + n, 0))
      logger.info("reconcile_finished", { network, ...report });
    return report;
  };

  /**
   * The pool's `resolved` event: a submission answered `pending` ended. The same writes as a
   * sweep, from the pool's result instead of an RPC call.
   */
  const resolved = async (result: SubmitResult): Promise<void> => {
    if (!result.hash || result.status === "pending") return;
    // A rewrap's hash is someone else's, not stored yet: the record has ours (0087).
    const ours = result.rewrap?.of ?? result.hash;
    const record = await store.findByHash(ours);
    if (!record) return;
    const fields = resultUpdate(result);
    // An envelope already `dead` that didn't land is an earlier claim's: the record may have
    // reopened since, and a new envelope may be on its way. Ending the record here would close
    // that claim, and the new envelope's success would be answered `expired` (review of #393,
    // decision 6). Only the attempt is written. A `success` or `failed` still ends the record:
    // the old envelope landed after all, and its nonce is spent.
    if (result.status !== "success" && result.status !== "failed") {
      const attempt = (await store.attempts(record.key)).find((a) => a.hash === ours);
      if (attempt?.state === "dead") {
        await store.markAttempts(record.key, fields.attempts, now());
        return;
      }
    }
    const { record: finished, won } = await records.finish(
      record.key,
      result.status === "success"
        ? { state: "success", ...fields }
        : {
            state: result.status,
            errorReason: await reasonAfterFailure(
              SETTLE_REASONS[result.status],
              record.payer,
              record.nonce,
              deps.nonceUsed,
            ),
            ...(result.failure && { failure: result.failure }),
            ...fields,
          },
      "resolved",
    );
    if (result.rewrap && won)
      records.rewrapped(record.key, {
        ours: result.rewrap.of,
        landed: result.hash,
        feeSource: result.rewrap.feeSource,
        state: result.status === "success" ? "success" : "failed",
      });
    if (result.status === "success" && won && finished) await markIfAnswered(finished);
  };

  /**
   * `settlement_oldest_open_seconds` (0027 AD-5): the age of the oldest record the latest listing
   * left open, at the time of the read, so a record a stuck or failing sweep leaves open shows as a
   * rising value; 0 with none. `undefined`, so no sample, until a sweep has listed: after a
   * restart a 0 would read as nothing open while a record is (decision 56). A sweep that hangs or
   * fails after one that left nothing open reads 0 meanwhile: `sweeps-stopped` covers it
   * (G-alarm-list). Memory only.
   */
  const oldestOpenSeconds = (): number | undefined => {
    if (oldestOpenCreatedAt === undefined) return undefined;
    if (oldestOpenCreatedAt === null) return 0;
    return Math.max(0, (now() - oldestOpenCreatedAt) / 1000);
  };

  return { sweep, resolved, oldestOpenSeconds };
}

export type Reconciler = ReturnType<typeof createReconciler>;

/** Reconciliation in a serving process. */
export interface Reconciliation {
  /** Settles once the first sweep has ended, whether or not it failed: for tests. */
  readonly reconciled: Promise<void>;
  /**
   * True once a sweep has listed the network's non-final records, and from then on. The deploy
   * waits for it beside `ready`: an image whose sweeps can't list never turns it true (decision
   * 36).
   */
  listed(): boolean;
  /** Starts the sweeps; the server already listens, and `/settle` serves beside them. */
  start(): void;
  /** Stops the sweeps, and settles once a sweep under way has ended: the drain waits for it. */
  close(): Promise<void>;
}

/**
 * The last ledger the payer's authorization allows: the bound of an attempt stored before attempts
 * kept their own. `undefined` when the payload can't be read.
 */
export function payerLedgerBound(
  record: SettlementRecord,
  network: StellarNetwork,
): number | undefined {
  try {
    const { transaction } = record.paymentPayload.payload as { transaction: string };
    return payerExpiration(
      new Transaction(transaction, getNetworkPassphrase(network)),
      record.payer,
    );
  } catch {
    return undefined;
  }
}

/** Between the end of one sweep and the start of the next (decision 27). */
export const SWEEP_INTERVAL_MS = 10_000;

/**
 * Sweeps at start and then `SWEEP_INTERVAL_MS` after each sweep ends, so they never overlap
 * (decision 27): a record a crash, a restart or a store outage left open is finished within one
 * interval of the network deciding it, and a sweep that fails is simply followed by the next.
 * The timer doesn't keep the process alive.
 */
export function scheduleReconciliation(opts: {
  reconciler: Reconciler;
  logger: Logger;
  /** The network's child: `settlement_sweeps_total` is network-scoped. */
  metrics: NetworkMetrics;
  network: StellarNetwork;
}): Reconciliation {
  const { reconciler, logger, metrics, network } = opts;
  let closed = false;
  let listed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sweeping: Promise<void> | undefined;
  let reconciled!: () => void;
  const done = new Promise<void>((resolve) => (reconciled = resolve));

  const tick = () => (sweeping = sweepOnce().finally(() => (sweeping = undefined)));
  // `listed` at the listing, not at the sweep's end: a long sweep doesn't read as stopped, and a
  // record that fails doesn't take it back (0027, `sweeps-stopped`). Once per sweep, not per record.
  const onListed = () => {
    listed = true;
    metrics.increment("settlement_sweeps_total", { outcome: "listed" });
  };
  const sweepOnce = async () => {
    try {
      await reconciler.sweep(onListed);
    } catch (error) {
      logger.warn("reconcile_failed", { network, error });
      metrics.increment("settlement_sweeps_total", { outcome: "failed" });
    }
    reconciled();
    if (closed) return;
    timer = setTimeout(() => void tick(), SWEEP_INTERVAL_MS);
    timer.unref();
  };

  return {
    reconciled: done,
    listed: () => listed,
    start: () => void tick(),
    async close() {
      closed = true;
      clearTimeout(timer);
      await sweeping;
    },
  };
}
