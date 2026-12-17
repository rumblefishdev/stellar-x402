import type { StellarNetwork } from "@stellar-x402/config";
import type { Logger } from "./logger.js";
import type { ProcessMetrics } from "./metrics.js";
import type {
  CatalogAttemptStore,
  RateLimitStore,
  SettlementStore,
  SpendStore,
} from "./ports/index.js";

const DAY_MS = 86_400_000;
const INTERVAL_MS = 60_000;
const BATCH = 1_000;
/** Per table and tick. A count cap fell behind a flood of 20 000 new keys a minute (0050, E11). */
const BUDGET_MS = 1_000;

/**
 * How long spend reservations are kept: twice the window, and at least 7 days. A pruned
 * reservation counts against nothing, so the margin covers a window raised later (a 1-day window
 * raised to 3 days counted 36% of the new window's spend with a 25-hour horizon, 0050 E10a), a
 * late commit after an outage, and the clocks of other processes. Only disk pays for it: the sum
 * reads the window's index entries alone.
 */
export const spendHorizonMs = (windowMs: number) => Math.max(2 * windowMs, 7 * DAY_MS);

/**
 * How long a `refused` record is kept at least (0086). One with an expiration ledger is kept
 * until that ledger has closed too: the checks can refuse a payload for its fee before any expiry
 * check, so one signed for thousands of ledgers can pass later. One without never passes the
 * payer-auth check, so the hour is margin for clock skew between processes.
 */
export const REFUSED_HORIZON_MS = 60 * 60_000;

/**
 * How long listing attempts are kept (0063, shortened by 0112): a week covers a seller's question
 * about a listing that didn't appear, and a row can still hold an untemplated URL's path.
 */
export const CATALOG_ATTEMPTS_HORIZON_MS = 7 * DAY_MS;

/**
 * How long a final record keeps the client's payload (0112): far past the sweep that reads it back
 * after a failed write, and past any reopen of `exact`, which the payment's expiry ends within
 * minutes. An `upto` authorization lasts up to about a day: one reopened after the clearing settles
 * from its own request, and nothing reads the record's payload.
 */
export const PAYLOAD_HORIZON_MS = DAY_MS;
/** The search counts a listing's payers over 30 days (ADR 0014); a day more for clocks. */
export const LISTING_HORIZON_MS = 31 * DAY_MS;

export interface PrunerDeps {
  settlements: Pick<SettlementStore, "pruneRefusals" | "clearPayloads" | "clearListings">;
  /**
   * The network this process settles on and its latest closed ledger, read once a tick: a
   * `refused` record of it is pruned once its expiration ledger is at most that. A failed read
   * prunes only records without one, that tick.
   */
  ledger: { network: StellarNetwork; latest: () => Promise<number> };
  spend: Pick<SpendStore, "prune" | "pruneScopes">;
  rateLimits: Pick<RateLimitStore, "prune">;
  catalogAttempts: Pick<CatalogAttemptStore, "prune">;
  /** The longest window any limit sums. */
  spendWindowMs: number;
  rateLimitWindowMs: number;
  logger: Logger;
  metrics: ProcessMetrics;
  /** The app clock the cutoffs come from, as for every stored time. */
  now?: () => number;
  /** Elapsed time for the budget. */
  clock?: () => number;
  /** Spreads the ticks of several processes. */
  random?: () => number;
}

export interface Pruner {
  /** Ticks every minute, ±10%, until `close()`; the timer keeps no process alive. */
  start(): void;
  /** One tick: each table in batches until one comes back short or its budget runs out. */
  runOnce(): Promise<void>;
  /** Stops the timer and waits for a tick under way, so the pools can end after it. */
  close(): Promise<void>;
}

/**
 * Deletes spend reservations and rate-limit windows no budget or limit counts any more (0050),
 * listing attempts past their 7 days (0063, 0112), and `refused` settlements once their expiration
 * ledger has closed, an hour after the refusal at the earliest (0086, 0156).
 * Every process runs one: the deletes skip rows another holds, so pruners never wait on each
 * other or on a request, and a pruner that stops costs disk, not latency. A failure is logged
 * and counted, and the next tick tries again.
 */
export function createPruner(deps: PrunerDeps): Pruner {
  const {
    logger,
    metrics,
    now = Date.now,
    clock = () => performance.now(),
    random = Math.random,
  } = deps;
  // The tick's latest closed ledger, for `settlements_refused`.
  let tickLedger: { network: StellarNetwork; latest: number } | undefined;
  const latestClosed = async () => {
    try {
      return { network: deps.ledger.network, latest: await deps.ledger.latest() };
    } catch (error) {
      logger.warn("store_prune_ledger_failed", { table: "settlements_refused", error });
      metrics.increment("store_prune_failures_total", { table: "settlements_refused" });
      return undefined;
    }
  };
  const tables = [
    {
      table: "spend_reservations",
      store: deps.spend,
      horizonMs: spendHorizonMs(deps.spendWindowMs),
    },
    // Scope lock and counter rows a reserve or a breaker left behind, quiescent past the same
    // horizon (it covers the window and the longest strike reset): one per payer, recipient and
    // asset ever seen, so without this the table grows for good (0024).
    {
      table: "spend_scopes",
      store: { prune: (before: number, limit: number) => deps.spend.pruneScopes(before, limit) },
      horizonMs: spendHorizonMs(deps.spendWindowMs),
    },
    // A window that ended a window ago: a hit from a clock that lags by less still finds it.
    { table: "rate_limits", store: deps.rateLimits, horizonMs: deps.rateLimitWindowMs },
    {
      table: "catalog_attempts",
      store: deps.catalogAttempts,
      horizonMs: CATALOG_ATTEMPTS_HORIZON_MS,
    },
    // Check refusals past their auth entry's expiry (0086); every other settlement stays.
    {
      table: "settlements_refused",
      store: {
        prune: (before: number, limit: number) =>
          deps.settlements.pruneRefusals(before, tickLedger, limit),
      },
      horizonMs: REFUSED_HORIZON_MS,
    },
    {
      table: "settlements_payload",
      store: {
        prune: (before: number, limit: number) => deps.settlements.clearPayloads(before, limit),
      },
      horizonMs: PAYLOAD_HORIZON_MS,
    },
    {
      table: "settlements_listing",
      store: {
        prune: (before: number, limit: number) => deps.settlements.clearListings(before, limit),
      },
      horizonMs: LISTING_HORIZON_MS,
    },
  ];

  const pruneTable = async ({ table, store, horizonMs }: (typeof tables)[number]) => {
    const before = now() - horizonMs;
    const started = clock();
    let rows = 0;
    let complete = false;
    try {
      for (;;) {
        const pruned = await store.prune(before, BATCH);
        rows += pruned;
        if (pruned < BATCH) {
          complete = true;
          break;
        }
        if (clock() - started >= BUDGET_MS) break;
      }
    } catch (error) {
      // `rows` counts what earlier batches of this tick deleted before the failure.
      logger.warn("store_prune_failed", { table, rows, error });
      metrics.increment("store_prune_failures_total", { table });
      return;
    }
    // `complete: false` on every tick means the table grows faster than one budget deletes.
    if (rows > 0) logger.info("store_pruned", { table, rows, complete });
  };

  const runOnce = async () => {
    tickLedger = await latestClosed();
    for (const table of tables) await pruneTable(table);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  const schedule = () => {
    if (closed) return;
    timer = setTimeout(
      () => {
        running = runOnce().finally(() => {
          running = undefined;
          schedule();
        });
      },
      INTERVAL_MS * (0.9 + 0.2 * random()),
    );
    timer.unref();
  };

  return {
    start: schedule,
    runOnce,
    async close() {
      closed = true;
      clearTimeout(timer);
      await running;
    },
  };
}
