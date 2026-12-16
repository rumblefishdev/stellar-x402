import {
  FREE_PLAN,
  monthEnd,
  monthStart,
  utcInstant,
  type AccountPlan,
  type AccountPlanStore,
} from "@stellar-x402/api-keys";
import type { Logger } from "../logger.js";
import type { NetworkMetrics } from "../metrics.js";
import type { BreakerBackoff, ScopeUsage, SpendScope, SpendStore } from "../ports/index.js";
import type { BeforeSubmitResult, SettlementHooks } from "../settlement/hooks.js";
import { SETTLE_REASONS } from "../settlement/reasons.js";
import type { Verify } from "../settlement/verify.js";
import type { AssetKinds } from "./asset-kinds.js";
import { attribute, type Fault } from "./attribution.js";
import {
  assetScope,
  budgetKind,
  payToScope,
  payerScope,
  spendLimitReason,
  spendLimits,
  type AccountBudget,
  type SpendBudgets,
} from "./limits.js";

/** Whether the facilitator's fee account is below its floor (S-design §8). */
export interface BalanceFloor {
  /** True below the floor, and while there is no reading yet (fail closed). */
  below(): boolean;
}

/** The spend lane's settlement hooks (AD-18), and the breaker check `/verify` shares. */
export interface SpendPolicy {
  beforeSubmit: SettlementHooks["beforeSubmit"];
  onFinal: SettlementHooks["onFinal"];
  /**
   * The refusal reason of the first open breaker, in the order payer, payTo, asset, or
   * `undefined` when none is. A SAC asset never has one: its code is the host's. Rejects when the
   * store doesn't answer.
   */
  breakerRefusal(
    ctx: { payer: string; payTo: string; asset: string },
    now: number,
  ): Promise<string | undefined>;
}

/**
 * When each breaker opens and for how long (S-design §7): `failures` attributed failures in a
 * tumbling `windowMs`; a reopening multiplies the time by `factor`, up to `maxMs`, until a day
 * without an opening clears the strikes. A SAC asset has none: its code is the host's.
 */
export const BREAKERS = {
  payer: {
    failures: 3,
    /** A failure in a C-account payer's own frame is its own contract's doing, so one is enough. */
    authFailures: 1,
    windowMs: 3_600_000,
    backoff: { baseMs: 3_600_000, factor: 4, maxMs: 86_400_000, strikeResetMs: 86_400_000 },
  },
  payTo: {
    failures: 3,
    windowMs: 3_600_000,
    backoff: { baseMs: 3_600_000, factor: 4, maxMs: 86_400_000, strikeResetMs: 86_400_000 },
  },
  wasmAsset: {
    failures: 5,
    windowMs: 600_000,
    backoff: { baseMs: 600_000, factor: 2, maxMs: 21_600_000, strikeResetMs: 86_400_000 },
  },
} as const;

/** A breaker's kind, as the `breaker` label: a closed set. */
type BreakerKind = "payer" | "pay_to" | "asset";

/** A fault as the `fault` label, spelled like the other labels. */
export const FAULT_LABELS: Record<Fault, string> = {
  payer: "payer",
  payTo: "pay_to",
  asset: "asset",
  ours: "ours",
};

/** How long to wait between two `reserve` attempts the store rejected. */
const RESERVE_RETRY_MS = 200;
/** A budget this full is reported as nearing its limit. */
const NEARING_PERCENT = 80n;
/** How long a scope that reported nearing stays quiet. */
const NEARING_COOLDOWN_MS = 15 * 60_000;
/** Scopes whose last report is remembered; past it the oldest is forgotten. */
const NEARING_SCOPES_MAX = 10_000;
/** How long an account whose row names a plan the config lacks stays quiet, for that plan. */
const PLAN_UNKNOWN_COOLDOWN_MS = 15 * 60_000;
/** Accounts and plan names whose last report is remembered; past it the oldest is forgotten. */
const PLAN_UNKNOWN_MAX = 10_000;

/**
 * Whether a report for `key` may go out at `at`, and if so records it: at most one per key in
 * `cooldownMs`, with the last report of at most `max` keys remembered, the oldest forgotten first.
 */
function cooldown(cooldownMs: number, max: number): (key: string, at: number) => boolean {
  /** When each key last reported, oldest first (a `Map` keeps insertion order). */
  const reportedAt = new Map<string, number>();
  return (key, at) => {
    const last = reportedAt.get(key);
    if (last !== undefined && at - last < cooldownMs) return false;
    // Delete first, so the key moves to the end: the first key is the oldest report.
    reportedAt.delete(key);
    reportedAt.set(key, at);
    if (reportedAt.size > max) {
      const oldest = reportedAt.keys().next().value;
      if (oldest !== undefined) reportedAt.delete(oldest);
    }
    return true;
  };
}

/**
 * Checks the balance floor and the breakers before a settlement is submitted, then reserves its
 * fee ceiling against every budget that applies, all or none (S-design §5-§8). A settlement with a
 * caller, an API key's owner, counts in that owner's account by the plan the registry names for it
 * (0107). Fails closed: a store that doesn't answer within the settle budget refuses the
 * settlement.
 */
export function createSpendPolicy(deps: {
  store: SpendStore;
  assets: AssetKinds;
  floor: BalanceFloor;
  budgets: SpendBudgets;
  /** Each account's plan in the registry, read with the caller of every settlement that has one. */
  plans: Pick<AccountPlanStore, "planOf">;
  /** The plans the config defines, by name; `free` among them. */
  accountPlans: ReadonlyMap<string, AccountPlan>;
  /** The network requires an API key, so a settlement without a caller is a bug, and refused. */
  keyed: boolean;
  logger: Logger;
  metrics: NetworkMetrics;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): SpendPolicy {
  const { store, assets, floor, budgets, plans, accountPlans, keyed, logger, metrics } = deps;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nearingDue = cooldown(NEARING_COOLDOWN_MS, NEARING_SCOPES_MAX);
  const planUnknownDue = cooldown(PLAN_UNKNOWN_COOLDOWN_MS, PLAN_UNKNOWN_MAX);
  const free = accountPlans.get(FREE_PLAN);
  if (free === undefined) throw new RangeError(`the account plans have no ${FREE_PLAN} plan`);

  const refuse = (errorReason: string, errorMessage?: string): BeforeSubmitResult => {
    metrics.increment("spend_refused_total", { reason: errorReason });
    return errorMessage === undefined
      ? { allow: false, errorReason }
      : { allow: false, errorReason, errorMessage };
  };

  /**
   * The plan an account's row names, or `free` without one. A name the config no longer has
   * counts as `free` too, and is logged: the operator removed a plan someone is still on. At most
   * once per account and name in the cooldown, not on each of its settlements.
   */
  const planNamed = (owner: string, name: string | undefined, at: number): AccountPlan => {
    if (name === undefined) return free;
    const plan = accountPlans.get(name);
    if (plan !== undefined) return plan;
    // JSON, so no owner and name can join into another pair's key.
    if (planUnknownDue(JSON.stringify([owner, name]), at))
      logger.error("account_plan_unknown", { owner, plan: name });
    return free;
  };

  async function breakerRefusal(
    ctx: { payer: string; payTo: string; asset: string },
    at: number,
  ): Promise<string | undefined> {
    const tier = assets.tier(ctx.asset);
    const payer = payerScope(ctx.payer, ctx.asset, tier);
    const payTo = payToScope(ctx.payTo, ctx.asset, tier);
    const asset = assetScope(ctx.asset);
    // A SAC never has an asset breaker: its code is the host's, so its scope isn't even checked.
    const wasm = (await assets.kind(ctx.asset)) === "wasm";
    const scopes = wasm ? [payer, payTo, asset] : [payer, payTo];
    // One read for every scope that applies, in the order payer, payTo, asset.
    const open = await store.breakersOpen(scopes, at);
    if (open.has(payer)) return SETTLE_REASONS.breakerOpenPayer;
    if (open.has(payTo)) return SETTLE_REASONS.breakerOpenPayTo;
    if (wasm && open.has(asset)) return SETTLE_REASONS.breakerOpenAsset;
    return undefined;
  }

  /**
   * Reports each budget at or past 80 %, at most once per scope in the cooldown. Not an account's:
   * a full one refuses only its own holder, so nothing for the operator to act on (S-design §9).
   */
  function nearing(usage: ScopeUsage[], at: number) {
    for (const { scope, usedStroops, maxStroops, windowMs } of usage) {
      if (budgetKind(scope) === "account") continue;
      if (usedStroops * 100n < maxStroops * NEARING_PERCENT) continue;
      if (!nearingDue(scope, at)) continue;
      // The address is in the line only: a label holds the budget's kind, a closed set.
      logger.warn("spend_budget_nearing", {
        scope,
        used: usedStroops,
        max: maxStroops,
        windowMs,
      });
      metrics.increment("spend_budget_nearing_total", { budget: budgetKind(scope) });
    }
  }

  /**
   * Counts one attributed failure in `scope` and opens its breaker when it reaches `threshold`,
   * or at once while strikes from an opening within `strikeResetMs` remain (half-open: the next
   * failure after it closed reopens it at the next step). A breaker already open only counts: an
   * opening on it would add nothing. `successes` caps a wasm asset: it opens only once its
   * failures reach its successes.
   */
  async function feed(
    scope: SpendScope,
    breaker: BreakerKind,
    rule: { windowMs: number; backoff: BreakerBackoff },
    threshold: number,
    at: number,
    ratio = false,
  ) {
    const counts = await store.recordFailure(scope, at, rule.windowMs);
    const striking =
      counts.strikes > 0 &&
      counts.lastOpenedAt !== undefined &&
      at - counts.lastOpenedAt <= rule.backoff.strikeResetMs;
    if (counts.failures < threshold && !striking) return;
    if (ratio && counts.failures < counts.successes) return;
    if ((await store.breakerOpenUntil(scope, at)) !== undefined) return;
    // Another instance may open it in between: the store then returns its end, with no strike.
    const until = await store.openBreaker(scope, at, rule.backoff);
    logger.warn("spend_breaker_opened", { scope, until });
    metrics.increment("spend_breaker_opened_total", { breaker });
  }

  return {
    breakerRefusal,

    async beforeSubmit(ctx) {
      const { key, payer, payTo, asset, caller } = ctx;
      // Every request on a network that requires a key has a caller: a settlement without one
      // would count in no account, so it is refused as the hook's bug it is (0107 decision 9).
      if (keyed && caller === undefined) {
        logger.error("spend_caller_missing", { key });
        return refuse(SETTLE_REASONS.refused);
      }
      if (floor.below()) return refuse(SETTLE_REASONS.facilitatorUnderfunded);

      let breaker: string | undefined;
      try {
        breaker = await breakerRefusal({ payer, payTo, asset }, ctx.now);
      } catch (error) {
        // Fail closed: a breaker that can't be read may be open.
        metrics.increment("spend_store_failures_total", { op: "breaker" });
        logger.warn("spend_store_failed", { op: "breaker", key, error });
        return refuse(SETTLE_REASONS.spendStoreUnavailable);
      }
      if (breaker !== undefined) return refuse(breaker);

      // The account of the request's own caller, on a reopen too: whoever's request sends the
      // payment pays for it (0107 decision 9).
      let account: AccountBudget | undefined;
      if (caller !== undefined) {
        let name: string | undefined;
        try {
          name = await plans.planOf(caller.owner);
        } catch (error) {
          // Fail closed, as for a breaker: nothing was reserved, and the payment reopens.
          metrics.increment("spend_store_failures_total", { op: "plan" });
          logger.warn("spend_store_failed", { op: "plan", key, error });
          return refuse(SETTLE_REASONS.spendStoreUnavailable);
        }
        account = {
          owner: caller.owner,
          plan: planNamed(caller.owner, name, ctx.now),
          monthStart: monthStart(ctx.now),
        };
      }

      // A reopened record's earlier claim ended with nothing sent, so its reservation can never be
      // charged. This claim gives it up before it reserves: that claim's `onFinal` may still be on
      // its way, or never come (0073 decision 26), and until it does the one payment would count
      // twice, in the account's month too. A reservation never made gets its `released` row, which
      // also keeps that claim's late `reserve` out.
      if (ctx.reopened > 0) {
        try {
          await store.release(reservationId(key, ctx.reopened - 1), ctx.now);
        } catch (error) {
          // Fail closed, as for a breaker: nothing was reserved, and the payment reopens.
          metrics.increment("spend_store_failures_total", { op: "release" });
          logger.warn("spend_store_failed", { op: "release", key, error });
          return refuse(SETTLE_REASONS.spendStoreUnavailable);
        }
      }

      const id = reservationId(key, ctx.reopened);
      const reservation = {
        id,
        amount: ctx.maxFeeStroops,
        limits: spendLimits({ payer, payTo, asset, account }, assets.tier(asset), budgets),
        now: ctx.now,
      };
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await store.reserve(reservation);
          if (result.reserved) {
            nearing(result.usage, ctx.now);
            return { allow: true };
          }
          // Released: the record turned final while this call waited, so nothing may be sent.
          if ("released" in result) return refuse(SETTLE_REASONS.refused);
          logger.info("spend_limit_reached", { key, scope: result.scope, limit: result.limit });
          const reason = spendLimitReason(budgetKind(result.scope), result.limit);
          // Only an account's limits have a count, so a quota refusal always has `account`.
          const message =
            reason === SETTLE_REASONS.quotaExhausted && account
              ? quotaMessage(account.plan, ctx.now)
              : LIMIT_MESSAGES[reason];
          return refuse(reason, message);
        } catch (error) {
          // Busy or unreachable: nothing new was reserved, or the answer to a reservation that
          // landed was lost. A retry with the same id is a no-op for the latter.
          metrics.increment("spend_store_failures_total", { op: "reserve" });
          logger.warn("spend_store_failed", { op: "reserve", key, attempt, error });
          if (now() + RESERVE_RETRY_MS >= ctx.deadline) break;
          await sleep(RESERVE_RETRY_MS);
        }
      }
      // A reservation whose answer was lost would count until it leaves its windows, the account's
      // month among them: release it. The refusal ends the record without `onFinal`, so only a
      // reopen of the payment would.
      try {
        await store.release(id, now());
      } catch (error) {
        metrics.increment("spend_store_failures_total", { op: "release" });
        logger.warn("spend_store_failed", { op: "release", key, error });
      }
      return refuse(SETTLE_REASONS.spendStoreUnavailable);
    },

    /**
     * Commits the fee charged, or releases the reservation in any final state without one, which
     * also stops a `reserve` still on its way (S-design §6). Then feeds the breakers: a failure
     * the network charged counts against whoever caused it, and a wasm asset's success counts
     * towards its ratio (§7). The accounting goes first, so a breaker write that fails can't skip
     * it; errors reach the settlement module, which logs and counts them.
     */
    async onFinal(record) {
      const at = now();
      const { key, state, feeCharged, payer, failure } = record;
      const { payTo, asset } = record.paymentRequirements;
      const id = reservationId(key, record.reopened);
      if (feeCharged === undefined) {
        await store.release(id, at);
      } else if (!(await store.commit(id, feeCharged))) {
        // The fee was paid but counts against no budget: reserved never, or pruned meanwhile.
        logger.error("spend_commit_unmatched", { key, state, feeCharged });
        metrics.increment("spend_commit_unmatched_total", { state });
      }

      if (state === "success") {
        if ((await assets.kind(asset)) === "wasm")
          await store.recordSuccess(assetScope(asset), at, BREAKERS.wasmAsset.windowMs);
        return;
      }
      // Rejected, expired and uncharged failures never reach a breaker: nobody paid for them.
      if (state !== "failed" || feeCharged === undefined) return;

      const kind = await assets.kind(asset);
      const tier = assets.tier(asset);
      // No fault (a front-run payload) feeds no breaker; the fee was committed above all the same.
      for (const fault of attribute(failure, { kind, tier, payer, payTo, asset })) {
        metrics.increment("spend_failure_attributed_total", { fault: FAULT_LABELS[fault] });
        if (fault === "ours") {
          logger.warn("spend_failure_ours", { key, failure });
        } else if (fault === "payTo") {
          const rule = BREAKERS.payTo;
          await feed(payToScope(payTo, asset, tier), "pay_to", rule, rule.failures, at);
        } else if (fault === "asset") {
          // `attribute` blames the asset only for a wasm token: a SAC's code is the host's. Open
          // its breaker only on a confirmed wasm kind: an RPC error defaults an unread asset to
          // `wasm`, and a SAC must never gain a breaker on that (0024).
          if (kind === "wasm" && assets.confirmed(asset)) {
            const rule = BREAKERS.wasmAsset;
            await feed(assetScope(asset), "asset", rule, rule.failures, at, true);
          } else if (kind === "wasm") {
            logger.warn("spend_asset_kind_unconfirmed", { key, asset });
          }
        } else {
          // A failure in a C-account payer's own frame is its contract's code failing, not bad
          // luck. Any other auth error may be the host's or a token's, so it takes the usual count.
          const own = payer.startsWith("C") && failure?.contract === payer;
          const rule = BREAKERS.payer;
          const threshold = own ? rule.authFailures : rule.failures;
          await feed(payerScope(payer, asset, tier), "payer", rule, threshold, at);
        }
      }
    },
  };
}

/**
 * One claim's reservation. A reopened record claims again while the earlier claim's `onFinal` may
 * still be on its way, so that call gives up only its own reservation, and a reserve is refused
 * after its own claim's release (0073 decisions 16, 26). The reopened claim gives up the one before
 * it, so a payment holds one reservation at a time (0107). A reservation that neither an `onFinal`
 * nor a reopen reaches counts until it leaves each window: 24 h of an account's fees and of the
 * shared budgets, and the rest of the calendar month of an account's payments.
 */
export function reservationId(key: string, reopened: number): string {
  return `${key}#${reopened}`;
}

/**
 * What `/settle` says when an account's day or the free plan's shared budget is full; no account,
 * address or amount (S-design §6). Every other budget's refusal has its reason alone, as before.
 */
const LIMIT_MESSAGES: Partial<Record<string, string>> = {
  [SETTLE_REASONS.spendLimitAccount]:
    "the account's fee allowance is used up for now: its payments cost more than usual; " +
    "try again later",
  [SETTLE_REASONS.spendLimitFree]:
    "the free plan's shared allowance is used up for now; try again later, or contact us for a " +
    "higher plan",
};

/** What `/settle` says when an account's month is used up: when the next one starts, after `now`. */
const quotaMessage = (plan: AccountPlan, now: number) =>
  `the account's monthly quota of ${plan.payments} payments is used up until ` +
  `${utcInstant(monthEnd(now))}; contact us for a higher plan`;

/** What `/verify` says for each open breaker; no address, amount or reset time (S-design §10). */
const BREAKER_MESSAGES: Record<string, string> = {
  [SETTLE_REASONS.breakerOpenPayer]:
    "the payer's settlements failed on chain too often, so its payments are refused for a while",
  [SETTLE_REASONS.breakerOpenPayTo]:
    "settlements to payTo failed on chain too often, so its payments are refused for a while",
  [SETTLE_REASONS.breakerOpenAsset]:
    "this token's settlements failed on chain too often, so its payments are refused for a while",
};

/**
 * `/verify` with the spend breakers (S-design §7): a payment every other check accepted is
 * refused while the payer's, the payTo's or (wasm) the asset's breaker is open, so a seller
 * doesn't serve what `/settle` will refuse. Budgets are not checked: `/verify` spends nothing. A
 * store that doesn't answer counts as no open breaker, logged and counted: `/settle` checks
 * again and fails closed there.
 */
export function verifyWithBreakers(
  verify: Verify,
  deps: {
    policy: Pick<SpendPolicy, "breakerRefusal">;
    logger: Logger;
    metrics: NetworkMetrics;
    now?: () => number;
  },
): Verify {
  const { policy, logger, metrics, now = Date.now } = deps;
  return async (payload, requirements, trace) => {
    const response = await verify(payload, requirements, trace);
    const { payer } = response;
    if (!response.isValid || payer === undefined) return response;
    let reason: string | undefined;
    try {
      reason = await policy.breakerRefusal(
        { payer, payTo: requirements.payTo, asset: requirements.asset },
        now(),
      );
    } catch (error) {
      metrics.increment("spend_store_failures_total", { op: "breaker" });
      logger.warn("spend_store_failed", { op: "breaker", route: "verify", payer, error });
      return response;
    }
    if (reason === undefined) return response;
    return {
      isValid: false,
      invalidReason: reason,
      invalidMessage: BREAKER_MESSAGES[reason] ?? "a breaker is open",
      payer,
    };
  };
}
