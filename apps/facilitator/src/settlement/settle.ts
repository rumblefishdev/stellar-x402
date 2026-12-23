import { createHash } from "node:crypto";
import {
  Address,
  Transaction,
  scValToNative,
  xdr,
  type Operation,
  type rpc,
} from "@stellar/stellar-sdk";
import { monthEnd, utcInstant, type PayToOwnerStore } from "@stellar-x402/api-keys";
import type { StellarNetwork } from "@stellar-x402/config";
import {
  FeeLimitError,
  LedgerBoundError,
  NoChannelsError,
  QueueTimeoutError,
  RpcTimeoutError,
  RpcUnavailableError,
  ShutdownError,
  SignedHookError,
  SigningError,
  SimulationCheckError,
  SimulationError,
  SourceAccountAuthError,
  attemptsOf,
  type ContractCall,
  type SubmitOptions,
  type SubmitResult,
} from "@stellar-x402/signer-pool";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { getNetworkPassphrase } from "@x402/stellar";
import type { Logger } from "../logger.js";
import type { LabelsOf, NetworkMetrics } from "../metrics.js";
import {
  LeaseFencedError,
  type ClaimResult,
  type LeaseFence,
  type SettlementKey,
  type SettlementListing,
  type SettlementRecord,
  type SettlementStore,
} from "../ports/index.js";
import type { BeforeSubmitResult, Caller, SettlementHooks, SettlementOrigin } from "./hooks.js";
import type { IsNonceUsed } from "./nonce-used.js";
import {
  attemptUpdates,
  createRecords,
  isFinalRecord as isFinal,
  resultUpdate,
  type Records,
} from "./records.js";
import {
  ADVICE,
  SETTLE_REASONS,
  UNSENT,
  UNSENT_REASONS,
  UPTO_REOPEN,
  UPTO_SETTLE_REASONS,
  reasonAfterFailure,
  reopenReasonsFor,
} from "./reasons.js";
import { AuthEntryRefusedError, receiverEntry, type AuthEntrySigner } from "./receiver-entry.js";
import { UPTO_SIMULATION_REASONS, expectUptoSettlement, settleCall } from "./simulate-upto.js";
import {
  PAY_TO_BALANCE_MISSING,
  UpstreamTimeoutError,
  payerExpiration,
  payerNonce,
  type Check,
  type Verified,
  type VerifyTrace,
} from "./verify.js";
import { SETTLE_MIN_VALIDITY_LEDGERS } from "./validity.js";
import { countingOwner, uptoIdentityOf, type VerifiedUpto } from "./verify-upto.js";

export { SETTLE_MIN_VALIDITY_LEDGERS };

/**
 * Refusals that mean `/settle` disagreed with a `/verify` that accepted: the fee rose above the
 * ceiling (a new simulation, caught by the pool or by `/settle`'s own re-check), or the auth
 * expiry came too close while the call waited for a channel.
 */
export const REFUSED_AFTER_VERIFY = new Set<string>([
  SETTLE_REASONS.fee,
  SETTLE_REASONS.ledgerBound,
  // Upstream's code, from `/settle`'s re-check of the checks.
  "invalid_exact_stellar_payload_fee_exceeds_maximum",
  // The same refusal from the re-check, when the payment would create `payTo`'s balance (0107).
  PAY_TO_BALANCE_MISSING,
  // `upto`'s own fee ceiling, from `/settle`'s simulation before the claim or the pool's (task
  // 0015), and its bound coming too close while the call waited for a channel.
  UPTO_SIMULATION_REASONS.feeExceedsMaximum,
  UPTO_SETTLE_REASONS.ledgerBound,
]);

/** The pool as `/settle` uses it. */
export interface Submitter {
  submit(call: ContractCall, opts?: SubmitOptions): Promise<SubmitResult>;
}

export interface SettlerDeps {
  network: StellarNetwork;
  /** The `/verify` checks (AD-3). */
  check: Check;
  store: SettlementStore;
  submitter: Submitter;
  hooks: Pick<SettlementHooks, "beforeSubmit" | "onFinal" | "listingOf" | "onSuccess">;
  logger: Logger;
  metrics: NetworkMetrics;
  /** Passed to `beforeSubmit` as the most the facilitator can pay for this settlement. */
  maxFeeStroops: bigint;
  /**
   * `upto` at `/settle` (task 0015, slices 3 and 4), while `UPTO_VERIFY` is on: the canonical
   * proxy, the receiver authorizers that are the facilitator's own (a payment for one is
   * facilitator-delegated), `UPTO_MAX_FEE_STROOPS`, `upto`'s fee ceiling at the pool and at
   * `beforeSubmit`, and who owns each payTo, read before a facilitator-delegated payment's lookup
   * (ADR 0018). For a facilitator-delegated payment, the signer of the fee account's entry and
   * `MAX_VALIDITY_LEDGERS`, which bounds that entry and the transaction alike (ADR 0017 decision
   * 2). Without it `/settle` refuses every `upto` payment.
   */
  upto?: {
    proxy: string;
    receiverAuthorizers: readonly string[];
    maxFeeStroops: bigint;
    payToOwners: Pick<PayToOwnerStore, "linkOf">;
    signer: AuthEntrySigner;
    maxValidityLedgers: number;
  };
  /** How long a repeat call waits for a signed record to turn final (AD-6). */
  settleTimeoutMs: number;
  /** How long one `/settle` call may take, the wait for a channel included (ADR 0011). */
  budgetMs: number;
  /**
   * The channel lease this process holds now, with its token, or `undefined` (0025, 0071).
   * `addHash` stores a hash only under the lease's current token, so a call let in before the
   * lease was lost, or one whose process froze past its TTL, sends nothing on channels another
   * process may own. Read again once the hash is stored (0025 decision 22).
   */
  lease: () => LeaseFence | undefined;
  /**
   * The network's latest ledger, to tell whether a payment's auth entry can still land (0073
   * decision 15, 0082). Read only on an answer that ended a payment and before a reopen.
   */
  latestLedger: () => Promise<number>;
  /**
   * Whether the payer's nonce is used on chain, read after the pool's simulation failed or our
   * transaction failed (0141).
   */
  nonceUsed: IsNonceUsed;
  /** Estimated ledger close time, to turn the auth expiry into a deadline. */
  ledgerMs?: number;
  /** The record writes and hooks to share, e.g. with reconciliation; its own by default. */
  records?: Records;
  /** How often a repeat call re-reads a non-final record. */
  pollMs?: number;
  /** How long a store call may take once the budget is out, or while a repeat polls. */
  storeGraceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Settled {
  response: SettleResponse;
  /** The settlement key, once the payload has one: for the `settled` log. */
  key?: SettlementKey;
  /** Answered from an existing record, not by the call that claimed it. */
  replay?: boolean;
  /**
   * The checks' {@link VerifyTrace.upstreamMessage}, when they refused: for the `settled` log,
   * never sent.
   */
  upstreamMessage?: string;
  /**
   * Answered from a record claimed before 0073 (`reopened` -1), which never reopens: its answer
   * stays "sign a new payment", with no `extra.retryable` (0073 decision 25).
   */
  claimedBefore0073?: boolean;
  /** The checks refused a reopen, so the record stays as it was and a repeat may reopen it. */
  reopenRefused?: boolean;
  /**
   * Nothing was sent and the record stays open with no hash, so a repeat of the same payment
   * reopens it once the budget ends the claim: `upto` at 0 whose record wasn't written.
   */
  repeatable?: boolean;
  /** The record behind a `success` answer, for the `EXTENSION-RESPONSES` header (AD-8). */
  record?: SettlementRecord;
  /**
   * Set when this call turned the record `success`: runs `onSuccess(record, "settle")`. The
   * route calls it once the response is sent.
   */
  afterResponse?: () => void;
}

/**
 * `signal` aborts once the client has left: a repeat stops waiting, and no success is used up.
 * `caller` is who the request came from, on a network that requires an API key (0105); it reaches
 * `beforeSubmit` and changes nothing else.
 */
export type Settle = (
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  signal?: AbortSignal,
  caller?: Caller,
) => Promise<Settled>;

/**
 * `/settle`'s answer to an `upto` payment while it doesn't settle `upto` (`UPTO_VERIFY` off).
 * Given before any record, so the same payment can settle once it does.
 */
export const UPTO_NOT_SETTLED_REASON = "unsupported_scheme";

/**
 * What a scheme's checks hand the one settlement path (0015 slice 3, decision 1): the settlement
 * key's parts, the contract call and its checks. The claim, the record, the budget, the lease and
 * the hooks are the same for every scheme.
 */
interface Prepared {
  /** Which names the pool's refusals get ({@link reasonFor}). */
  scheme: "exact" | "upto";
  payer: string;
  /** The int64 nonce of the payer's entry, as a decimal string (AD-6). */
  nonce: string;
  /** The last ledger the settlement may land in (AD-22). */
  expirationLedger: number;
  /** The ledger the checks read. */
  currentLedger: number;
  /**
   * The latest time it may land, in Unix seconds, when the payload has one of its own: `upto`'s
   * deadline, past which the proxy refuses it on chain with the fee paid (review of #391).
   */
  maxTime?: number;
  call: ContractCall;
  /** The pool's check of its own simulation, before it signs. */
  checkSimulation: (sim: rpc.Api.SimulateTransactionSuccessResponse) => void;
  /** `beforeSubmit`'s amount: `exact`'s, or `upto`'s actual charge. */
  amount: bigint;
  /** The most the facilitator may pay for it, when not the pool's own ceiling (`upto`). */
  maxFeeStroops?: bigint;
  /** `upto` at 0: recorded as settled, nothing sent (decisions 4, 8). */
  sendsNothing: boolean;
  /** `upto`'s actual amount, which the success answer carries (spec, "Settlement"). */
  settledAmount?: string;
  /**
   * Facilitator-delegated `upto` (ADR 0017): run after the claim and `beforeSubmit`, just before
   * the pool. Reads the latest ledger, signs the fee account's entry and resolves the call to
   * send and its bound, which replace {@link call} and {@link expirationLedger}. Throws what
   * {@link reasonFor} names: nothing was sent, so the record ends with a reason that reopens.
   */
  authorize?: () => Promise<{ call: ContractCall; expirationLedger: number }>;
}

/**
 * `/settle` for `exact` (AD-2, AD-3, AD-6): rerun the `/verify` checks, claim
 * `network:payer:nonce`, run `beforeSubmit`, and submit the client's `{func, auth}` through the
 * pool, bounded by the auth expiry. A repeat call gets the stored outcome, but only with the same
 * fingerprint, and a success is answered once; a repeat of a payment nothing was sent for reopens
 * it while its auth entry is valid (0073). Every record write is a compare-and-set, forward-only
 * but for that reopen, so concurrent callers and a late completion can't both win. Every store and
 * hook call is bounded by the budget. Hooks never change the answer, and their errors are logged.
 */
export function createSettler(deps: SettlerDeps): Settle & {
  /**
   * Waits for every submission under way to end and write its record, including those that run
   * on after the budget answer (0025). Close the pool first, so nothing new is sent meanwhile.
   */
  drain(): Promise<void>;
} {
  const {
    network,
    store,
    logger,
    metrics,
    ledgerMs = 5_000,
    pollMs = 250,
    storeGraceMs = STORE_GRACE_MS,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;
  /** Every submission under way, with its record write, for `drain()`. */
  const submissions = new Set<Promise<unknown>>();

  const failure = (
    errorReason: string,
    payer: string | undefined,
    errorMessage?: string,
    transaction = "",
  ): SettleResponse => ({ success: false, errorReason, errorMessage, payer, transaction, network });

  const answer = (record: SettlementRecord): SettleResponse => {
    const transaction = record.hashes.at(-1) ?? "";
    if (record.state === "success") {
      // `upto`'s answer carries the amount charged, `"0"` for one that sent nothing.
      const { scheme, amount } = record.paymentRequirements;
      return {
        success: true,
        transaction,
        network,
        payer: record.payer,
        ...(scheme === "upto" && { amount }),
      };
    }
    if (isFinal(record)) {
      const response = failure(
        record.errorReason ?? SETTLE_REASONS.unexpected,
        record.payer,
        // A `refused` record's is the checks' message (0086), a `rejected` one's the
        // before-submit hook's (0107); no other record has one.
        record.errorMessage,
        transaction,
      );
      const extra = refusalExtra(record);
      return extra ? { ...response, extra } : response;
    }
    // Not final yet: sent or about to be, unless nothing was signed.
    return transaction
      ? failure(SETTLE_REASONS.pending, record.payer, undefined, transaction)
      : failure(SETTLE_REASONS.timeout, record.payer);
  };

  /** The pool's own result, for when the store failed to record it (`submit()`). */
  const answerResult = async (
    result: SubmitResult,
    payer: string,
    nonce: string,
    settledAmount?: string,
  ): Promise<SettleResponse> => {
    const transaction = result.hash ?? "";
    if (result.status === "success")
      return {
        success: true,
        transaction,
        network,
        payer,
        ...(settledAmount !== undefined && { amount: settledAmount }),
      };
    return failure(
      await reasonAfterFailure(SETTLE_REASONS[result.status], payer, nonce, deps.nonceUsed),
      payer,
      undefined,
      transaction,
    );
  };

  const records =
    deps.records ?? createRecords({ network, store, hooks: deps.hooks, logger, metrics, now });
  const {
    hookFailed,
    recordFailed,
    onFinal,
    onSuccess,
    advance,
    finalWrite,
    finish,
    answeredHere,
    unmarked,
  } = records;

  /**
   * A refusal that means the pool, or `/settle`'s own re-check, disagreed with a `/verify` that
   * accepted (0009 decision 10). The answer stays; it is logged and counted. `stage` tells them
   * apart: a `check` refusal may come from a payload `/verify` never saw, so anyone can raise it,
   * while a `pool` one comes after the checks passed. Alarms watch `pool`.
   */
  const flagDrift = (
    key: SettlementKey | undefined,
    errorReason: string | undefined,
    stage: "check" | "pool",
  ) => {
    if (errorReason === undefined || !REFUSED_AFTER_VERIFY.has(errorReason)) return;
    logger.warn("settlement_refused_after_verify", {
      network,
      settlementKey: key,
      errorReason,
      stage,
    });
    metrics.increment("settlement_refused_after_verify_total", { reason: errorReason, stage });
  };

  /**
   * How many ledgers the payer's auth entry has left, with its expiration ledger: `left` is unset
   * when the latest ledger couldn't be read in time. `undefined` for a payload without exactly one
   * readable payer entry. The payer's, not the earliest: a record stored before 0073 decision 21
   * may carry another address's entry that expires sooner.
   */
  const validity = async (
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<Validity | undefined> => {
    let expiration: number | undefined;
    let deadline: bigint | undefined;
    if (requirements.scheme === "upto") {
      // The client's entry: its expiry is the allowance's (`/verify`'s rule).
      const parts = uptoIdentityOf(payload);
      expiration = parts?.expiration;
      deadline = parts?.deadline;
    } else {
      try {
        const transaction = new Transaction(
          (payload.payload as { transaction: string }).transaction,
          getNetworkPassphrase(network),
        );
        const payer = transferFrom(transaction);
        expiration = payer === undefined ? undefined : payerExpiration(transaction, payer);
      } catch {
        return undefined;
      }
    }
    if (expiration === undefined) return undefined;
    const withDeadline = deadline !== undefined ? { deadline } : {};
    try {
      return {
        expiration,
        left: expiration - (await bounded(deps.latestLedger(), LEDGER_READ_MS)),
        ...withDeadline,
      };
    } catch (error) {
      logger.warn("latest_ledger_failed", { network, error });
      return { expiration, ...withDeadline };
    }
  };

  /**
   * An answer that nothing was sent (0073 decisions 15, 17, 18) with `extra.retryable`: `true`
   * while a repeat can still reopen it (the pool needs 2 ledgers left), or when the ledger couldn't
   * be read, since repeating the same payload is always safe. Then `false`, but "sign a new
   * payment" only once the expiration ledger has closed: the auth entry is valid in that ledger,
   * so until then whoever holds the payload may still land it. The checks' refusal of a reopen
   * answers the same, before their message, as the record stays closed with nothing sent (0082).
   * Any other answer that ended a payment, a "nothing sent" one with a hash among them, never
   * reopens: `retryable` is `false`, with the same wait before "sign a new payment".
   */
  const withRetry = async (
    settled: Settled,
    validOnce: () => Promise<Validity | undefined>,
    scheme: string,
    /** The payload carries the seller's own entry: self-managed `upto`. */
    sellerSigns = false,
  ): Promise<Settled> => {
    const { response } = settled;
    if (response.success || settled.claimedBefore0073) return settled;
    // An `upto` envelope that expired unlanded reopens like one never sent (`reopensSent`).
    const expiredUnlanded = reopensSent(scheme, response.errorReason);
    const advice = expiredUnlanded ? "repeat" : ADVICE.get(response.errorReason ?? "");
    if (advice === "none") return settled;
    // `upto` reopens after any ending that sent nothing (second review of #391, decision 5).
    const reopens =
      advice === "repeat" ||
      (scheme === "upto" &&
        settled.key !== undefined &&
        UPTO_REOPEN.has(response.errorReason ?? ""));
    // A hash means an envelope was sent, so an `exact` record doesn't reopen. An `upto` one does
    // once every attempt is dead: its hashes are a missed bound's from before a reopen.
    const unsent =
      (reopens || settled.reopenRefused || settled.repeatable) &&
      (!response.transaction || scheme === "upto");
    // An `upto` answer may name an earlier transaction that can no longer land, from before a reopen.
    const what = expiredUnlanded
      ? "the transaction expired without landing"
      : response.transaction
        ? "the earlier transaction can't land and nothing new was sent"
        : "nothing was sent";
    // Without a record (`key`), only an unsent answer advises anything.
    if (!unsent && settled.key === undefined) return settled;
    const valid = await validOnce();
    if (!valid) return settled;
    const { expiration, left, deadline } = valid;
    // First: a client reads the archived entries at the end of the checks' message (0066).
    const withExtra = (text: string, retryable: boolean): Settled => ({
      ...settled,
      response: {
        ...response,
        errorMessage: response.errorMessage ? `${text}; ${response.errorMessage}` : text,
        extra: { ...response.extra, retryable, expirationLedger: expiration },
      },
    });
    // `upto`'s proxy deadline (second review of #391): a repeat closer to it than the checks
    // allow is refused, and past it the payment can land nowhere, so "sign a new payment" at once.
    if (deadline !== undefined) {
      const nowSeconds = BigInt(Math.floor(now() / 1000));
      const minSeconds = BigInt(Math.ceil((SETTLE_MIN_VALIDITY_LEDGERS * ledgerMs) / 1000));
      if (nowSeconds > deadline)
        return withExtra(
          `the payment's deadline ${deadline} has passed: sign a new payment`,
          false,
        );
      if (unsent && deadline - nowSeconds < minSeconds)
        return withExtra(
          `${what}, and the payment's deadline ${deadline} is too close to settle by ` +
            `here, but it may still land until then: once it has passed, sign a new payment`,
          false,
        );
    }
    if (!unsent) {
      return withExtra(
        left === undefined || left > 0
          ? `the auth entry may still land in ledger ${expiration}: sign a new payment once that ` +
              `ledger has closed`
          : `the auth entry expired with ledger ${expiration}: sign a new payment`,
        false,
      );
    }
    const retryable = left === undefined || left >= SETTLE_MIN_VALIDITY_LEDGERS;
    const then = `once the network is past ledger ${expiration}, sign a new payment instead`;
    // A self-managed `upto` bound may be the seller's entry: the same one would be refused again
    // (review of #391), after a bound that came too close or an envelope that missed it (review of
    // #393). A new seller entry is the same payment (slice 3 decision 10), so signing it again is
    // always safe. Delegated, the fee account signs a new one itself.
    const repeat =
      (response.errorReason === UPTO_SETTLE_REASONS.ledgerBound || expiredUnlanded) && sellerSigns
        ? "sign the receiver authorization again with a later expiry and repeat the payment"
        : "repeat the same payment";
    return withExtra(
      left === undefined
        ? `${what}: ${repeat}; ${then}`
        : retryable
          ? `${what}: ${repeat} while the latest ledger is at most ` +
            `${expiration - SETTLE_MIN_VALIDITY_LEDGERS}; ${then}`
          : left > 0
            ? `${what}, and it is too late to settle here, but the auth entry may still ` +
              `land in ledger ${expiration}: once that ledger has closed, sign a new payment`
            : `${what}, and the auth entry expired with ledger ${expiration}: sign a new ` +
              `payment`,
      retryable,
    );
  };

  /**
   * Ends a record nothing was signed for: `claimed → rejected` with `…_timeout`, by
   * compare-and-set (ADR 0011, 0009 decision 11). `addHash` then refuses it, so nothing is signed
   * and sent after the answer; `onFinal` runs for the writer that ended it, once `after` (a
   * `beforeSubmit` still running) has settled, so a late reservation is released too. A record
   * with a hash stays open, and so does a claim made after `version` was read: a reopen changes
   * it (0073 decision 19). Never throws: the record as stored, or `undefined` if the store didn't
   * answer within `storeGraceMs`, when nothing is known about it.
   */
  const endUnsigned = async (key: SettlementKey, version: number, after?: Promise<unknown>) => {
    try {
      return await bounded(
        (async () => {
          const ended = await finalWrite(key, () =>
            store.transition(
              key,
              "claimed",
              { state: "rejected", errorReason: SETTLE_REASONS.timeout, updatedAt: now() },
              version,
            ),
          );
          if (ended && after) {
            const run = () => onFinal(ended, "settle");
            after.then(run, run);
          } else if (ended) onFinal(ended, "settle");
          return ended ?? (await store.get(key));
        })(),
        storeGraceMs,
      );
    } catch (error) {
      recordFailed(key, error);
      return undefined;
    }
  };

  /**
   * The answer for `record`. A `success` is answered once (AD-6): the caller that marks it gets
   * `success: true` and the record, for the `EXTENSION-RESPONSES` header; every later one gets
   * `…_already_settled` with the hash, so one payment unlocks one response. A caller whose client
   * already left marks nothing, so the client's retry still gets the success. When the store
   * can't mark, the payment still landed, so the caller gets the success (ADR 0006): after the
   * store recovers, or on another instance, a repeat may get a second one until 0019.
   * Whoever marks first gets the success, not necessarily the call that submitted: on PostgreSQL a
   * repeat's poll can read `success` between the submitter's `transition` and its mark. Still one
   * success and one `onSuccess`.
   */
  /** A success answered before, by this process or another (AD-6), with the hash that landed. */
  const alreadySettled = (payer: string, hash: string) => {
    metrics.increment("settlement_already_settled_total");
    return failure(
      SETTLE_REASONS.alreadySettled,
      payer,
      "this payment's success was already answered",
      hash,
    );
  };

  const respond = async (
    record: SettlementRecord,
    signal: AbortSignal | undefined,
    extra: Pick<Settled, "afterResponse" | "replay"> = {},
  ): Promise<Settled> => {
    const settled = { key: record.key, ...extra };
    if (record.state !== "success") return { ...settled, response: answer(record) };
    if (signal?.aborted) return { ...settled, response: answer(record) };
    // Answered already: a mark that fails now must not answer it again (0019 decision 33).
    if (record.successAnsweredAt !== undefined)
      return { ...settled, response: alreadySettled(record.payer, record.hashes.at(-1) ?? "") };
    const answeredAt = now();
    let first = !answeredHere.has(record.key);
    if (first) {
      answeredHere.add(record.key);
      try {
        first = await bounded(store.markSuccessAnswered(record.key, answeredAt), storeGraceMs);
        answeredHere.delete(record.key);
      } catch (error) {
        // The payment landed; a store that can't say whether it was answered gets the success.
        // The key stays here, so this process doesn't answer it again, until reconciliation marks
        // it once the store is back (0019 decision 9).
        recordFailed(record.key, error);
        unmarked.add(record.key);
        first = true;
      }
    }
    if (!first)
      return { ...settled, response: alreadySettled(record.payer, record.hashes.at(-1) ?? "") };
    return {
      ...settled,
      response: answer(record),
      record: { ...record, successAnsweredAt: answeredAt },
    };
  };

  /** One `/settle` call's own state, shared with its submission. */
  interface Call {
    /**
     * Set when the budget answer goes out: `onSigned` then signs nothing new, and sends a stored
     * hash only if the answer named it.
     */
    budgetOver: boolean;
    /** The hash `onSigned` was last given, stored or not. */
    signing?: string;
    /** Where a record this call finishes turns final: `resolved` once the budget answer is out. */
    origin: SettlementOrigin;
    /** The budget answer, set with `budgetOver`: the hash it names is the one the seller tracks. */
    answer?: Promise<Settled>;
  }

  /**
   * Submits a claimed settlement and records the result. Never rejects. When the store fails
   * after the pool answered, `fallback` is the answer from the pool's result: it says what
   * happened on chain.
   */
  const submit = async (
    claimed: SettlementRecord,
    prepared: Prepared,
    startedAt: number,
    call: Call,
  ): Promise<{
    record?: SettlementRecord;
    won: boolean;
    origin: SettlementOrigin;
    fallback?: Omit<Settled, "key">;
  }> => {
    const { key } = claimed;
    // Every write of this call lands only on its own claim: once the budget closed the record and
    // a repeat reopened it, a late result of this call is the earlier claim's (0073 decision 24).
    const own = { claim: claimed.reopened };
    let contractCall = prepared.call;
    let maxLedger = prepared.expirationLedger;
    // Stop waiting for a channel at the budget, once the auth has (about) expired, or at the
    // payload's own time bound.
    const deadlineBy = (bound: number) =>
      Math.min(
        startedAt + Math.min(deps.budgetMs, (bound - prepared.currentLedger) * ledgerMs),
        prepared.maxTime === undefined ? Infinity : prepared.maxTime * 1000,
      );
    let deadline = deadlineBy(prepared.expirationLedger);
    let result: SubmitResult | undefined;
    let uncertain: string | undefined;
    try {
      try {
        if (prepared.authorize) {
          ({ call: contractCall, expirationLedger: maxLedger } = await prepared.authorize());
          // The shared bound may come before the client's expiry: wait for a channel until it.
          deadline = deadlineBy(maxLedger);
          // The budget may run out while the fee account signs: then its entry goes nowhere, not
          // even to the RPC's simulation, and the budget's answer stands (it ended the claim).
          if (call.budgetOver)
            return { record: await store.get(key), won: false, origin: call.origin };
        }
        result = await deps.submitter.submit(contractCall, {
          checkSimulation: prepared.checkSimulation,
          ...(prepared.maxFeeStroops !== undefined && {
            maxFeeStroops: Number(prepared.maxFeeStroops),
          }),
          onSigned: async (hash, bounds, innerHash) => {
            // After the budget answer nothing new is signed: the answer named the last hash, and
            // a rebuild's would land under another.
            if (call.budgetOver) throw new Error("the settle budget ran out");
            // The lease may have gone since the request came in, after a long body upload or
            // wait for a channel (0025 decision 22): another process may send on this channel.
            const lease = deps.lease();
            if (!lease) throw new LeaseLostError();
            call.signing = hash;
            // Durable before the first send (AD-16); a final or missing record stops the send.
            // Only on this call's own claim: once reopened, the record is another call's (0073).
            // Only under the lease's current token: a takeover since refuses it (0071).
            let added: boolean;
            try {
              added = await store.addHash(
                key,
                hash,
                lease,
                now(),
                bounds,
                claimed.reopened,
                innerHash,
              );
            } catch (error) {
              if (error instanceof LeaseFencedError) {
                logger.warn("settlement_lease_fenced", {
                  network,
                  settlementKey: key,
                  lease: lease.name,
                  transaction: hash,
                });
                metrics.increment("settlement_lease_fenced_total");
              }
              throw error;
            }
            if (!added) throw new Error("the settlement record is final or missing");
            // The budget answer may have gone out while the store wrote. The hash it named is
            // sent, as the answer told the seller; any other isn't (0009 decision 35, amended).
            if (call.budgetOver && (await call.answer)?.response.transaction !== hash) {
              throw new Error("the settle budget ran out");
            }
            // The stored expiry may have passed while the store wrote or the budget answer read
            // it, or the lease lapsed and was acquired again: a new token fences this call too
            // (decision 1). Last before the send, so no wait follows it.
            if (deps.lease()?.token !== lease.token) throw new LeaseLostError();
          },
          // A hint for debugging, never awaited: the send has happened, so a failed write changes
          // nothing (0019 decision 7). Not a record failure: no outage alarm, no sweep.
          onSent: (hash) =>
            void store.markAttempts(key, [{ hash, state: "sent" }], now()).catch((error: unknown) =>
              logger.warn("settlement_attempt_mark_failed", {
                network,
                settlementKey: key,
                transaction: hash,
                error,
              }),
            ),
          deadline,
          maxLedger,
          ...(prepared.maxTime !== undefined && { maxTime: prepared.maxTime }),
        });
      } catch (error) {
        // A send that threw may have reached the network: keep the record open (0019 resolves it).
        // `sent: "yes"` is an accepted send or a refused one, so after an unexpected error it may
        // still land too; a classified error says the pool knows it won't.
        const errorReason = await reasonAfterFailure(
          reasonFor(error, prepared.scheme),
          prepared.payer,
          prepared.nonce,
          deps.nonceUsed,
        );
        const attempts = attemptUpdates(attemptsOf(error), { error });
        const unknown = attemptsOf(error).filter((attempt) =>
          errorReason === SETTLE_REASONS.unexpected
            ? attempt.sent !== "no"
            : attempt.sent === "unknown",
        );
        if (unknown.length > 0) {
          uncertain = unknown.at(-1)!.hash;
          logger.warn("settlement_uncertain", {
            network,
            settlementKey: key,
            transaction: uncertain,
            error,
          });
          metrics.increment("settlement_uncertain_total");
          return {
            record:
              (await advance(key, { state: "pending", attempts }, own)) ?? (await store.get(key)),
            won: false,
            origin: call.origin,
          };
        }
        if (errorReason === SETTLE_REASONS.unexpected) {
          logger.error("settlement_submit_failed", { network, settlementKey: key, error });
          metrics.increment("settlement_submit_failures_total");
        }
        // The answer is the same fixed reason: a new payment, once this one can't land (0082); a
        // nonce another transaction used gets no advice (0141, `withRetry`).
        flagDrift(key, errorReason, "pool");
        // Past the check above, a `sent` attempt is one the network refused: the pool throws only
        // before a new envelope is sent, and an accepted one goes on to its confirmation instead.
        // So after a classified error, `txBadSeq` and a rebuild that failed, it can't land: `dead`,
        // so the record may reopen. Left `sent`, the reopen (every attempt `dead`) refused it for
        // good while each answer said repeat (review of #393, decision 5).
        const ended = attempts.map((update) =>
          update.state === "sent"
            ? { ...update, state: "dead" as const, errorCode: update.errorCode ?? "txBadSeq" }
            : update,
        );
        return await finish(
          key,
          { state: "rejected", errorReason, attempts: ended },
          call.origin,
          own,
        );
      }
      const fields = resultUpdate(result);
      // Logged by the write that made the record final, as reconciliation does (0087).
      const noteRewrap = <T extends { won: boolean }>(settled: T): T => {
        if (
          settled.won &&
          result?.rewrap &&
          result.hash &&
          (result.status === "success" || result.status === "failed")
        )
          records.rewrapped(key, {
            ours: result.rewrap.of,
            landed: result.hash,
            feeSource: result.rewrap.feeSource,
            state: result.status,
          });
        return settled;
      };
      switch (result.status) {
        case "success":
          return noteRewrap(await finish(key, { state: "success", ...fields }, call.origin, own));
        case "pending":
          // The pool's `resolved` event or a sweep finishes the record (0019, 0088).
          return {
            record:
              (await advance(key, { state: "pending", ...fields }, own)) ?? (await store.get(key)),
            won: false,
            origin: call.origin,
          };
        default:
          return noteRewrap(
            await finish(
              key,
              {
                state: result.status,
                errorReason: await reasonAfterFailure(
                  SETTLE_REASONS[result.status],
                  prepared.payer,
                  prepared.nonce,
                  deps.nonceUsed,
                ),
                ...(result.failure && { failure: result.failure }),
                ...fields,
              },
              call.origin,
              own,
            ),
          );
      }
    } catch (error) {
      // A store failure while recording: the answer is the pool's result, or `pending` with the
      // hash of a send that may have reached the network. 0019 finishes the record.
      recordFailed(key, error);
      // Read back first: a success the store holds, written by this write after all or by a
      // sweep, is answered through `respond`, whose mark decides who gets it (0019 decision 32).
      const stored = await store.get(key).catch((readError: unknown) => {
        recordFailed(key, readError);
        return undefined;
      });
      if (result?.status === "success" && stored?.state === "success")
        return { record: stored, won: false, origin: call.origin };
      let fallback: Omit<Settled, "key"> | undefined;
      if (result?.status === "success" && answeredHere.has(key)) {
        // A repeat in this process is answering it from the store already.
        fallback = { response: alreadySettled(prepared.payer, result.hash ?? "") };
      } else if (result) {
        // A success still carries the header (0031): the record as it would have been stored.
        // Without a stored record there is no `markSuccessAnswered` and no `onSuccess`. The
        // caller puts the key into `answeredHere` only when it sends this answer.
        const record: SettlementRecord | undefined =
          result.status === "success"
            ? {
                ...claimed,
                state: "success",
                hashes: result.hash ? [result.hash] : [],
                channel: result.channel,
                ledger: result.ledger,
                feeCharged: result.feeCharged,
                updatedAt: now(),
              }
            : undefined;
        fallback = {
          response: await answerResult(
            result,
            prepared.payer,
            prepared.nonce,
            prepared.settledAmount,
          ),
          record,
        };
      } else if (uncertain) {
        fallback = {
          response: failure(SETTLE_REASONS.pending, prepared.payer, undefined, uncertain),
        };
      }
      return { record: stored, won: false, origin: call.origin, fallback };
    }
  };

  /** The settlement key's parts the payload claims, read from it alone, by scheme. */
  const identityFor = (
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): PayloadIdentity | undefined => {
    if (requirements.network !== network) return undefined;
    if (requirements.scheme !== "upto") return identityOf(payload, network);
    const parts = uptoIdentityOf(payload);
    return parts && { key: settlementKey(network, "upto", parts.payer, parts.nonce), ...parts };
  };

  /** `exact`'s part: the client's own `{func, auth}` and the one expected transfer (AD-3). */
  const prepareExact = (verified: Verified, requirements: PaymentRequirements): Prepared => {
    const operation = verified.transaction.operations[0] as Operation.InvokeHostFunction;
    const amount = BigInt(requirements.amount);
    return {
      scheme: "exact",
      payer: verified.payer,
      nonce: verified.nonce,
      expirationLedger: verified.expirationLedger,
      currentLedger: verified.currentLedger,
      call: { func: operation.func, auth: operation.auth ?? [] },
      checkSimulation: expectTransfer({
        asset: requirements.asset,
        from: verified.payer,
        to: requirements.payTo,
        amount,
        nonce: verified.nonce,
      }),
      amount,
      sendsNothing: false,
    };
  };

  /**
   * `upto`'s part, self-managed (slice 3): `settle_upto` with the actual amount, the client's entry
   * and the seller's, unchanged; the same writes as the checks' simulation; `upto`'s fee ceiling;
   * the earlier of the two entries' expiries as the bound.
   */
  const prepareUpto = (
    verified: VerifiedUpto,
    upto: NonNullable<SettlerDeps["upto"]>,
  ): Prepared => {
    const { actual, receiver, terms } = verified;
    if (actual === undefined || (!receiver && !verified.delegated))
      throw new Error("the upto checks passed without an actual amount or a receiver entry");
    const passphrase = getNetworkPassphrase(network);
    return {
      scheme: "upto",
      payer: verified.payer,
      nonce: verified.nonce,
      expirationLedger: verified.maxLedger,
      currentLedger: verified.currentLedger,
      // The proxy refuses it past the deadline (`Expired`), so the envelope ends there too.
      maxTime: Number(verified.terms.deadline),
      // Facilitator-delegated, the client's entry alone until `authorize` adds the fee account's.
      call: settleCall(
        upto.proxy,
        terms,
        actual,
        receiver ? [verified.entry, receiver] : [verified.entry],
      ),
      ...(!receiver && {
        authorize: async () => {
          // ADR 0017 decision 2: one bound for the entry and the transaction, from a fresh read.
          // A read that fails or hangs sent nothing: an unsent reason, so the payment reopens.
          let latest: number;
          try {
            latest = await bounded(deps.latestLedger(), LEDGER_READ_MS);
          } catch (error) {
            if (error instanceof RpcTimeoutError || error instanceof RpcUnavailableError)
              throw error;
            throw new RpcUnavailableError("the latest ledger couldn't be read", { cause: error });
          }
          const bound = Math.min(verified.maxLedger, latest + upto.maxValidityLedgers);
          if (bound - latest < SETTLE_MIN_VALIDITY_LEDGERS)
            throw new LedgerBoundError(
              `ledger ${latest} leaves too few ledgers before the client's expiry ${verified.maxLedger}`,
            );
          let signed: xdr.SorobanAuthorizationEntry;
          try {
            signed = await upto.signer.signAuthEntry(receiverEntry(upto.proxy, terms, actual), {
              clientEntry: verified.entry,
              expirationLedger: bound,
              networkPassphrase: passphrase,
            });
          } catch (error) {
            // A refused shape isn't the signer failing: it ends the payment with its own reason.
            if (error instanceof AuthEntryRefusedError) {
              logger.error("upto_receiver_entry_refused", {
                network,
                payer: verified.payer,
                nonce: verified.nonce,
                error,
              });
              metrics.increment("upto_receiver_entry_refused_total");
              throw error;
            }
            logger.error("upto_receiver_entry_unsigned", {
              network,
              payer: verified.payer,
              nonce: verified.nonce,
              error,
            });
            throw new SigningError("transaction", "the fee account's entry wasn't signed", {
              cause: error,
            });
          }
          return {
            call: settleCall(upto.proxy, terms, actual, [verified.entry, signed]),
            expirationLedger: bound,
          };
        },
      }),
      checkSimulation: expectUptoSettlement({ proxy: upto.proxy, passphrase }, terms, actual),
      amount: actual,
      maxFeeStroops: upto.maxFeeStroops,
      sendsNothing: actual === 0n,
      settledAmount: actual.toString(),
    };
  };

  const reads = new Map<SettlementKey, Promise<SettlementRecord | undefined>>();
  /**
   * The record after one poll interval. Repeats of one key share each read, so a thousand of
   * them cost one store read per interval. `undefined` if the read failed.
   */
  const nextRead = (key: SettlementKey) => {
    let read = reads.get(key);
    if (!read) {
      read = sleep(pollMs)
        .then(() => bounded(store.get(key), storeGraceMs))
        .catch((error: unknown) => {
          recordFailed(key, error);
          return undefined;
        })
        .finally(() => reads.delete(key));
      reads.set(key, read);
    }
    return read;
  };

  /**
   * A repeat call: the stored outcome, waiting a while for a record that isn't final. A record
   * with a hash waits up to `settleTimeoutMs`, counted from when this call first sees a hash, so
   * a repeat that waited for the signing still waits for the landing. One without can be signed
   * only until the first call's budget, counted from that call's start (before its checks): past
   * it the repeat ends the record itself ({@link endUnsigned}), so it answers `…_timeout` only for
   * what will never be sent. A repeat whose own budget ends before the first call's answers
   * `settlement_pending` with no hash and leaves the record open. If the store can't end it,
   * nothing is known, so the answer is `settlement_pending` with no hash: repeat the same payment.
   * Both waits end by this call's own budget (`startedAt`), and a repeat whose client left stops
   * waiting.
   */
  const replay = async (
    existing: SettlementRecord,
    fingerprint: string,
    scheme: string,
    signal: AbortSignal | undefined,
    startedAt: number,
  ): Promise<Settled> => {
    const { key } = existing;
    if (existing.fingerprint !== fingerprint) {
      // Counted before any check: a forged body can raise it.
      metrics.increment("settlement_nonce_reuse_total");
      // Never the outcome, but the hash, so a payment that landed can be reconciled on chain.
      return {
        key,
        replay: true,
        response: failure(
          // The request's scheme, not the record's: the answer is about this call (second
          // review of #391).
          scheme === "upto" ? UPTO_SETTLE_REASONS.nonceUsed : SETTLE_REASONS.nonceUsed,
          existing.payer,
          "this payer's nonce was already used for a different payment",
          existing.hashes.at(-1) ?? "",
        ),
      };
    }
    let record = existing;
    const ownEnd = startedAt + deps.budgetMs;
    // The first call may sign until its own budget ends. A repeat that lost the claim began
    // before it, so its own budget can end first: it stops waiting then, but leaves the record to
    // the first call, which may still reserve or sign.
    const firstEnd = existing.createdAt + deps.budgetMs;
    const unsignedUntil = Math.min(firstEnd, ownEnd);
    let hashSeenAt: number | undefined;
    const until = () => {
      if (unsignedClaim(record)) return unsignedUntil;
      hashSeenAt ??= now();
      return Math.min(hashSeenAt + deps.settleTimeoutMs, ownEnd);
    };
    while (!isFinal(record) && now() < until() && !signal?.aborted) {
      record = (await nextRead(key)) ?? record;
    }
    if (!isFinal(record) && unsignedClaim(record) && !signal?.aborted) {
      if (now() < firstEnd) {
        return {
          key,
          replay: true,
          response: failure(
            SETTLE_REASONS.pending,
            record.payer,
            "not signed yet: repeat the same payment",
          ),
        };
      }
      // Against the claim this repeat first read: one reopened since is another call's.
      const ended = await endUnsigned(key, existing.version);
      // The store didn't answer: the record may still be signed, so never "sign a new payment".
      // A claim reopened since is still being settled.
      if (!ended || (!isFinal(ended) && unsignedClaim(ended))) {
        return {
          key,
          replay: true,
          response: failure(
            SETTLE_REASONS.pending,
            record.payer,
            ended
              ? "not signed yet: repeat the same payment"
              : "the settlement record could not be read: repeat the same payment",
          ),
        };
      }
      record = ended;
    }
    const settled = await respond(record, signal, { replay: true });
    return record.reopened < 0 ? { ...settled, claimedBefore0073: true } : settled;
  };

  const settle = async (
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    signal: AbortSignal | undefined,
    caller: Caller | undefined,
    validOnce: () => Promise<Validity | undefined>,
  ): Promise<Settled> => {
    // The budget starts before the owner check, so a slow link read counts in it (review of #393,
    // decision 8).
    const startedAt = now();
    const left = () => deps.budgetMs - (now() - startedAt);
    const isUpto = requirements.scheme === "upto";
    if (isUpto) {
      // Refused before any record, so the same payment can settle once this facilitator does.
      if (!deps.upto) {
        return {
          response: failure(
            UPTO_NOT_SETTLED_REASON,
            undefined,
            "this facilitator doesn't settle upto payments",
          ),
        };
      }
      // Facilitator-delegated: the facilitator signs the receiver authorization itself, so only
      // the payTo's owner may set the amount (ADR 0018). Checked before the lookup, so a stranger
      // gets no stored answer and can't reopen a payment closed with nothing sent (slice 3
      // decision 2), and it records nothing, so the owner's own call settles after it (slice 4
      // decision 4).
      const { receiverAuthorizer } = (requirements.extra ?? {}) as Record<string, unknown>;
      if (
        typeof receiverAuthorizer === "string" &&
        deps.upto.receiverAuthorizers.includes(receiverAuthorizer)
      ) {
        // Bounded as the record's lookup below: a store that fails or doesn't answer within the
        // budget is a 500, and nothing is recorded (review of #393, decision 8).
        const link = await bounded(deps.upto.payToOwners.linkOf(requirements.payTo), left());
        // An operator's link nobody proved counts on testnet only (slice 4 decision 2).
        const owner = countingOwner(link, network);
        const unproved = link !== undefined && owner === undefined;
        if (caller === undefined || owner === undefined || owner !== caller.owner) {
          logger.info("settlement_refused_not_payto_owner", {
            network,
            caller: caller?.owner,
            payTo: requirements.payTo,
            linked: link !== undefined,
            ...(unproved && { unproved }),
          });
          return {
            response: failure(
              UPTO_SETTLE_REASONS.notPayToOwner,
              undefined,
              caller === undefined
                ? "a facilitator-delegated upto payment is settled only with its seller's API key"
                : unproved
                  ? `the offer's payTo has only an operator's link, which counts on testnet only`
                  : "this API key's owner isn't linked to the offer's payTo",
            ),
          };
        }
      }
    }
    const fingerprint = fingerprintOf(payload, requirements);
    // A known settlement gets its stored outcome without the checks: once it has landed, its
    // nonce is used on chain and upstream's simulation fails, so a retry after
    // `settlement_pending` could never be answered. The fingerprint must still match (AD-6).
    // Before the claim, a store that fails or doesn't answer within the budget is a 500.
    const identity = identityFor(payload, requirements);
    const known = identity?.key;
    const existing = known && (await bounded(store.get(known), left()));
    // The identical payment, closed with nothing sent: it reopens if its auth entry can still land
    // and it passes the checks again, as a first payment would (0073 decisions 5, 13). For `upto`
    // "identical" leaves out the seller's entry (`fingerprintOf`), and the validity is the client's
    // entry's: the seller's own expiry is the checks' (decision 10). The reopened record keeps the
    // first call's payload; what is sent is this call's.
    const reopening = existing && reopenable(existing, fingerprint) ? existing : undefined;
    if (existing && !reopening)
      return replay(existing, fingerprint, requirements.scheme, signal, startedAt);
    if (reopening) {
      const valid = await validOnce();
      if (valid?.left === undefined || valid.left < SETTLE_MIN_VALIDITY_LEDGERS)
        return respond(reopening, signal, { replay: true });
    }
    // A record this call would reopen is left as it is until the reopen.
    const untouched = reopening && { key: reopening.key, replay: true };

    // Nothing is claimed yet, so a budget that runs out here records nothing: the same payment
    // may be sent again as it is.
    const unclaimed = () => ({
      ...untouched,
      response: failure(SETTLE_REASONS.timeout, undefined),
    });
    let checked: Awaited<ReturnType<Check>>;
    const trace: VerifyTrace = {};
    try {
      checked = await bounded(deps.check(payload, requirements, trace, "settle"), left());
    } catch (error) {
      if (error instanceof OutOfTimeError) return unclaimed();
      // An RPC that gave no answer judged nothing, as `/verify`'s 503 says: nothing is claimed, so
      // the same payment may be sent again as it is.
      if (error instanceof UpstreamTimeoutError || error instanceof RpcUnavailableError) {
        return { ...untouched, response: failure(SETTLE_REASONS.rpcUnavailable, undefined) };
      }
      throw error;
    }
    const { response: verdict, verified, upto } = checked;
    const prepared = verified
      ? prepareExact(verified, requirements)
      : upto && deps.upto
        ? prepareUpto(upto, deps.upto)
        : undefined;
    if (!prepared) {
      flagDrift(undefined, verdict.invalidReason, "check");
      // An `upto` refusal writes no row (decision 7): the seller adds the amount and the receiver
      // authorization, so a row under the client's nonce would refuse the seller's corrected call.
      const recordsRefusal = !isUpto;
      // 0086: the refusal is recorded, so the same payment never settles here once it would pass,
      // after its payer may have signed another. A reopen the checks refuse turns `refused` too.
      // Before any claim, a store that fails or doesn't answer is a 500, as for the lookup.
      // 0156: past the horizon the refusal gets no row, so a sender can't keep rows for as long
      // as it likes; the key still gives the answer the "ended" advice to wait for that ledger.
      if (identity && !reopening && recordsRefusal) {
        const valid = await validOnce();
        if (valid?.left !== undefined && valid.left > REFUSAL_HORIZON_LEDGERS) {
          logger.info("settlement_refusal_unrecorded", {
            network,
            settlementKey: identity.key,
            expirationLedger: valid.expiration,
            ledgersLeft: valid.left,
          });
          return {
            key: identity.key,
            upstreamMessage: trace.upstreamMessage,
            response: failure(
              verdict.invalidReason ?? SETTLE_REASONS.unexpected,
              verdict.payer,
              verdict.invalidMessage,
            ),
          };
        }
      }
      if (identity && recordsRefusal) {
        const errorReason = verdict.invalidReason ?? SETTLE_REASONS.unexpected;
        const record = await bounded(
          store.refuse(
            {
              key: identity.key,
              network,
              payer: identity.payer,
              nonce: identity.nonce,
              fingerprint,
              paymentPayload: payload,
              paymentRequirements: requirements,
              createdAt: startedAt,
            },
            {
              errorReason,
              ...(verdict.invalidMessage !== undefined && { errorMessage: verdict.invalidMessage }),
              ...(typeof verdict.extra?.reason === "string" && {
                errorDetail: verdict.extra.reason,
              }),
              ...(identity.expiration !== undefined && { expirationLedger: identity.expiration }),
            },
            UNSENT_REASONS,
            now(),
          ),
          Math.max(left(), storeGraceMs),
        );
        if (record.state === "refused" && record.fingerprint === fingerprint) {
          // A new refusal has version 0; a record it moved from `rejected`, more.
          if (record.version > 0) {
            logger.info("settlement_refused_reopen", {
              network,
              settlementKey: record.key,
              errorReason,
            });
          }
          // With the key, the answer gets the "ended" advice (`withRetry`): never "sign a new
          // payment" while this one's auth entry can still land elsewhere.
          return {
            key: record.key,
            upstreamMessage: trace.upstreamMessage,
            response: failure(errorReason, verdict.payer, verdict.invalidMessage),
          };
        }
      }
      return {
        ...untouched,
        reopenRefused: reopening !== undefined,
        upstreamMessage: trace.upstreamMessage,
        response: failure(
          verdict.invalidReason ?? SETTLE_REASONS.unexpected,
          verdict.payer,
          verdict.invalidMessage,
        ),
      };
    }
    const { payer, nonce } = prepared;
    const key = settlementKey(network, prepared.scheme, payer, nonce);
    if (left() <= 0) return unclaimed();
    // The listing goes into the claim (0154), so no later write can miss it. Cataloging never
    // blocks settle (AD-8): a hook that throws only leaves the record without one.
    let listing: SettlementListing | undefined;
    try {
      listing = deps.hooks.listingOf(payload, requirements);
    } catch (error) {
      hookFailed("listingOf", key, error);
    }
    const settlement = {
      key,
      network,
      payer,
      nonce,
      fingerprint,
      paymentPayload: payload,
      paymentRequirements: requirements,
      createdAt: startedAt,
      listing,
    };
    // At least the store's grace: a claim cut off by a 0 ms bound may still land. A claim past
    // it is a 500, and the client's repeat finds the record.
    const claimOnce = async (): Promise<ClaimResult> => {
      const reopened =
        reopening &&
        (await bounded(
          store.reopen(
            key,
            fingerprint,
            reopenReasonsFor(requirements.scheme),
            startedAt,
            requirements.scheme === "upto",
          ),
          Math.max(left(), storeGraceMs),
        ));
      if (reopened && "busy" in reopened) return { claimed: false, busy: reopened.busy };
      if (reopened) {
        logger.info("settlement_reopened", {
          network,
          settlementKey: key,
          errorReason: reopening.errorReason,
          reopened: reopened.reopened,
        });
        metrics.increment("settlement_reopened_total", reopenedLabels(reopening.errorReason));
        return { claimed: true, record: reopened };
      }
      // A reopen that lost (another call reopened it first, or the record moved on) is a repeat.
      return bounded(store.claim(settlement), Math.max(left(), storeGraceMs));
    };
    let claim = await claimOnce();
    // Another payment of this payer and asset is settling (0024): wait for it to turn final, as
    // a repeat waits, then claim again, maybe behind a newer one. The pool's re-simulation then
    // sees its transfer, so a payment the balance no longer covers is refused before it is sent.
    // Past the budget nothing is recorded, so the same payment can be sent again.
    const busy = () => ({
      ...untouched,
      key,
      response: failure(SETTLE_REASONS.payerBusy, payer),
    });
    while ("busy" in claim) {
      const blocker = claim.busy;
      let record: SettlementRecord | undefined;
      do {
        // Read the blocker directly, not through `nextRead`: its failure path counts the read as
        // this record's store failure (`settlement_record_failed`, an outage alarm), and the
        // blocker is another payment's record. A failed read counts as missing: the next claim
        // decides.
        const read = await within(
          sleep(pollMs)
            .then(() => bounded(store.get(blocker), storeGraceMs))
            .then((value) => ({ value }))
            .catch(() => ({ value: undefined as SettlementRecord | undefined })),
          left(),
        );
        if (!read || signal?.aborted) return busy();
        record = read.value;
      } while (record && !isFinal(record));
      if (left() <= 0) return busy();
      claim = await claimOnce();
    }
    if (!claim.claimed)
      return replay(claim.existing, fingerprint, requirements.scheme, signal, startedAt);

    if (prepared.sendsNothing) {
      // `upto` at 0 (decisions 4, 8): recorded as settled before the answer, so the same entry
      // can't settle again here at a higher amount, and nothing is sent, so no `beforeSubmit`. On
      // chain the client's nonce stays unused until its entry expires.
      let finished: Awaited<ReturnType<typeof finish>> | undefined;
      try {
        finished = await bounded(
          finish(key, { state: "success" }, "settle", { claim: claim.record.reopened }),
          Math.max(left(), storeGraceMs),
        );
      } catch (error) {
        recordFailed(key, error);
      }
      // Not stored: no success, since the record is what stops a second settlement. The claim
      // has no hash, so a repeat after the budget ends it and the same payment reopens.
      if (!finished?.record)
        return { key, response: failure(SETTLE_REASONS.recordWrite, payer), repeatable: true };
      const { record, won, origin } = finished;
      return respond(record, signal, {
        afterResponse:
          record.state === "success" && won ? () => onSuccess(record, origin) : undefined,
      });
    }

    const call: Call = { budgetOver: false, origin: "settle" };
    /**
     * The budget ran out (ADR 0011). From here nothing new is signed. A record with no hash ends
     * `rejected`, a signed one is `settlement_pending` with its hash, and a submission that is
     * already signed goes on. If the store doesn't answer, the answer is what this call knows.
     */
    const outOfBudget = (hook?: Promise<unknown>): Promise<Settled> => {
      call.budgetOver = true;
      call.origin = "resolved";
      call.answer = budgetAnswer(hook);
      return call.answer;
    };
    const budgetAnswer = async (hook?: Promise<unknown>): Promise<Settled> => {
      const record = await endUnsigned(key, claim.record.version, hook);
      // This claim's hashes only: a reopened `upto` record keeps its earlier, dead ones (review of
      // #393, decision 7).
      const signed = record
        ? record.hashes.length > claim.record.hashes.length
        : call.signing !== undefined;
      metrics.increment("settlement_budget_exhausted_total", { signed: String(signed) });
      if (record) return respond(record, signal);
      return {
        key,
        response: call.signing
          ? failure(SETTLE_REASONS.pending, payer, undefined, call.signing)
          : failure(SETTLE_REASONS.timeout, payer),
      };
    };

    // AD-18: spend budgets may refuse. A refusal ends the record without `onFinal` (hooks.ts). A
    // hook that doesn't answer within the budget ends it as the budget does, with `onFinal` once
    // the hook has settled, so a reservation it makes late is released.
    let verdictOfHook: BeforeSubmitResult;
    let hook: Promise<BeforeSubmitResult> | undefined;
    try {
      hook = deps.hooks.beforeSubmit({
        key,
        network,
        payer,
        payTo: requirements.payTo,
        asset: requirements.asset,
        amount: prepared.amount,
        maxFeeStroops: prepared.maxFeeStroops ?? deps.maxFeeStroops,
        paymentPayload: payload,
        paymentRequirements: requirements,
        reopened: claim.record.reopened,
        // Present only on a network that requires an API key (0105).
        ...(caller && { caller }),
        now: now(),
        deadline: startedAt + deps.budgetMs,
      });
      verdictOfHook = await bounded(hook, left());
    } catch (error) {
      if (error instanceof OutOfTimeError) return outOfBudget(hook);
      hookFailed("beforeSubmit", key, error);
      verdictOfHook = { allow: false, errorReason: SETTLE_REASONS.refused };
    }
    if (!verdictOfHook.allow) {
      const { errorReason, errorMessage } = verdictOfHook;
      // The message is stored with the reason, so a repeat answers the same (0107).
      const refusal = {
        state: "rejected" as const,
        errorReason,
        ...(errorMessage !== undefined && { errorMessage }),
      };
      // Nothing was submitted, so the refusal stands even if it can't be stored. The record then
      // stays `claimed` with no hash, and a repeat after the budget ends it with `…_timeout`.
      try {
        await bounded(
          advance(key, refusal, { claim: claim.record.reopened }),
          Math.max(left(), storeGraceMs),
        );
      } catch (error) {
        recordFailed(key, error);
      }
      // Answered from the record this refusal stores, as a repeat of the payment is.
      return { key, response: answer({ ...claim.record, ...refusal }) };
    }

    // The checks and the hook used up the budget: nothing is submitted.
    if (left() <= 0) return outOfBudget();
    const submission = submit(claim.record, prepared, startedAt, call);
    submissions.add(submission);
    const forget = () => void submissions.delete(submission);
    submission.then(forget, forget);
    const inTime = await within(submission, left());
    if (inTime) {
      const { record, won, origin, fallback } = inTime;
      if (fallback) {
        // Only a success this call sends is answered: a client that left marks nothing, as in
        // `respond`, so a repeat still gets it. One that is sent keeps a repeat in this process
        // from answering it too, until reconciliation marks it.
        if (fallback.record && !signal?.aborted) {
          answeredHere.add(key);
          unmarked.add(key);
        }
        return { key, ...fallback };
      }
      if (!record) return { key, response: failure(SETTLE_REASONS.unexpected, payer) };
      return respond(record, signal, {
        afterResponse:
          record.state === "success" && won ? () => onSuccess(record, origin) : undefined,
      });
    }
    // A signed submission goes on; a late success is cataloged with the origin its record got.
    void submission.then(({ record, won, origin }) => {
      if (record?.state === "success" && won) onSuccess(record, origin);
    });
    return outOfBudget();
  };

  // Every answer by outcome (0027): `success`, or the `errorReason`. A thrown error is the
  // route's 500.
  const settler: Settle = async (payload, requirements, signal, caller) => {
    // One ledger read per call, shared by the reopen and the answer, so both decide alike.
    let valid: Promise<Validity | undefined> | undefined;
    const validOnce = () => (valid ??= validity(payload, requirements));
    const settled = await withRetry(
      await settle(payload, requirements, signal, caller, validOnce),
      validOnce,
      requirements.scheme,
      requirements.scheme === "upto" &&
        typeof (payload.payload as Record<string, unknown> | undefined)?.receiverAuthorization ===
          "string",
    );
    const { response } = settled;
    // `result` is the only dimension; `reason` and `replay` are log fields of the line.
    metrics.increment("settlement_outcomes_total", {
      result: response.success ? "success" : "error",
      reason: response.success ? "success" : (response.errorReason ?? SETTLE_REASONS.unexpected),
      replay: String(settled.replay ?? false),
    });
    return settled;
  };
  return Object.assign(settler, {
    drain: async () => void (await Promise.allSettled([...submissions])),
  });
}

/**
 * How long a store call may take once the budget is out, or while a repeat polls, by default.
 * The longest budget (80 s) plus this stays below the load balancer's 120 s (ADR 0011).
 */
const STORE_GRACE_MS = 1_000;

/**
 * The payload's auth expiration ledger, and how many ledgers it has left: unset when the latest
 * ledger couldn't be read in time.
 */
interface Validity {
  expiration: number;
  left?: number;
  /**
   * `upto`'s proxy `deadline`, in seconds (second review of #391): past it `settle_upto` answers
   * `Expired`, so the payment can land nowhere, whatever ledgers its entry has left.
   */
  deadline?: bigint;
}

/**
 * How long reading the latest ledger may take for an ended answer or a reopen. The longest
 * budget (80 s) plus the store's grace and this stays below the load balancer's 120 s.
 */
export const LEDGER_READ_MS = 1_000;

/**
 * How far ahead of the latest ledger a refused payload's auth entry may expire and still be
 * recorded `refused` (0156). The record is kept until that ledger has closed (0086 decision 15),
 * and the payload alone sets it, before any signature check, so without a bound anyone could keep
 * rows for good. A payment signed as a client signs is at most `MAX_VALIDITY_LEDGERS` (120 at
 * most) ahead; 720 ledgers is about the hour the pruner keeps a refusal anyway. Past it the
 * refusal gets no row, and its answer says to wait for that ledger before signing another
 * payment: whoever holds this one could land it until then anyway, here or elsewhere.
 */
export const REFUSAL_HORIZON_LEDGERS = 720;

/**
 * Whether a repeat with `fingerprint` may reopen `record` (0073 decision 13): the same payment,
 * closed `rejected` with one of {@link UNSENT_REASONS} and no hash, so nothing was ever sent.
 */
/** The `from` of the payload's `transfer` call; throws on a payload that isn't one. */
function transferFrom(transaction: Transaction): string | undefined {
  const operation = transaction.operations[0];
  if (operation?.type !== "invokeHostFunction") return undefined;
  const from: unknown = scValToNative(
    xdr.expectUnionVariant(operation.func, "hostFunctionTypeInvokeContract").invokeContract
      .args[0]!,
  );
  return typeof from === "string" ? from : undefined;
}

/**
 * What a final record's answer carries in `extra`, from the record alone, so the first answer and
 * a repeat's agree: for an account's used-up quota (0107), `resetsAt`, the start of the month
 * after the claim the policy refused. Its message names the next month's start after the policy's
 * own reading of the clock, taken after the checks: the two differ only when a month's first
 * instant falls between the claim's start and that reading.
 */
function refusalExtra(record: SettlementRecord): SettleResponse["extra"] {
  return record.errorReason === SETTLE_REASONS.quotaExhausted
    ? { resetsAt: utcInstant(monthEnd(record.createdAt)) }
    : undefined;
}

/** `settlement_reopened_total`'s labels: `reason`, a log field, only when it isn't empty (0027). */
export const reopenedLabels = (
  errorReason: string | undefined,
): LabelsOf<"settlement_reopened_total"> => (errorReason ? { reason: errorReason } : {});

/** A record claimed before 0073 (`reopened` -1) never reopens (0073 decision 25). */
/**
 * Whether the record's current claim has signed nothing: it has no hash, or it is `claimed`, as a
 * reopened `upto` record is while it keeps the dead hashes of its earlier claim (`addHash` moves
 * `claimed` to `signed`). Reconciliation reads a record the same way (0015 slice 4 decision 11;
 * review of #393, decision 7).
 */
const unsignedClaim = (record: SettlementRecord): boolean =>
  record.hashes.length === 0 || record.state === "claimed";

function reopenable(record: SettlementRecord, fingerprint: string): boolean {
  if (record.reopened < 0 || record.fingerprint !== fingerprint) return false;
  if (record.paymentRequirements.scheme === "upto") {
    // Hashes too: the store reopens only if every attempt is dead (`reopen`'s `sent`). Any
    // ending with nothing sent reopens (second review of #391, decision 5).
    return (
      (record.state === "rejected" && UPTO_REOPEN.has(record.errorReason ?? "")) ||
      record.state === "expired"
    );
  }
  return (
    record.state === "rejected" &&
    record.hashes.length === 0 &&
    UNSENT.has(record.errorReason ?? "")
  );
}

/**
 * Whether a failed answer of `scheme` with `errorReason` is an `upto` envelope that expired
 * without landing, past the bound the fee account's or the seller's entry shared with it, while
 * the client's entry may still be valid: it reopens like one never sent (ADR 0017 decision 5,
 * 0015 slice 4). The checks' strict read of the client's nonce runs before the reopen and refuses
 * it if the nonce was used. `exact`'s bound is the payer's own expiry, so its expired envelope
 * never has validity left.
 */
const reopensSent = (scheme: string, errorReason: string | undefined): boolean =>
  scheme === "upto" && errorReason === SETTLE_REASONS.expired;

export class OutOfTimeError extends Error {
  override readonly name = "OutOfTimeError";
}

/** The promise's value, or an {@link OutOfTimeError} if it doesn't settle within `ms`. */
export async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OutOfTimeError(`no answer within ${ms} ms`)),
      Math.max(0, ms),
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The promise's value, or `undefined` if it doesn't settle within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** `onSigned` found this process no longer holds the channel lease, so the hash isn't sent. */
export class LeaseLostError extends Error {
  override readonly name = "LeaseLostError";
  constructor() {
    super("the channel lease was lost");
  }
}

/**
 * The fixed `errorReason` for each error `submit()` throws (AD-6). The refusals about the payment
 * get `upto`'s own names for an `upto` settlement ({@link UPTO_SETTLE_REASONS}).
 */
export function reasonFor(error: unknown, scheme: "exact" | "upto" = "exact"): string {
  const named = scheme === "upto" ? UPTO_SETTLE_REASONS : SETTLE_REASONS;
  // The pool wraps whatever the check threw. `upto`'s check never throws the payer's.
  if (error instanceof SimulationCheckError && error.cause instanceof PayerNotAuthorizedError)
    return SETTLE_REASONS.payerNotAuthorized;
  if (error instanceof SimulationCheckError) return named.balanceChanges;
  if (error instanceof SimulationError) return named.simulation;
  if (error instanceof FeeLimitError) return named.fee;
  if (error instanceof LedgerBoundError) return named.ledgerBound;
  if (error instanceof SignedHookError)
    return error.cause instanceof LeaseLostError || error.cause instanceof LeaseFencedError
      ? SETTLE_REASONS.leaseLost
      : SETTLE_REASONS.recordWrite;
  if (error instanceof SigningError)
    return error.stage === "transaction"
      ? SETTLE_REASONS.transactionSigning
      : SETTLE_REASONS.feeBumpSigning;
  if (error instanceof QueueTimeoutError) return SETTLE_REASONS.noChannelInTime;
  if (error instanceof NoChannelsError) return SETTLE_REASONS.noChannels;
  if (error instanceof ShutdownError) return SETTLE_REASONS.shuttingDown;
  if (error instanceof RpcTimeoutError || error instanceof RpcUnavailableError)
    return SETTLE_REASONS.rpcUnavailable;
  if (error instanceof SourceAccountAuthError) return SETTLE_REASONS.unsupportedCredential;
  if (error instanceof AuthEntryRefusedError) return UPTO_SETTLE_REASONS.receiverEntryRefused;
  return SETTLE_REASONS.unexpected;
}

/** What a payload's transaction alone says about its settlement (AD-6). */
export interface PayloadIdentity {
  key: SettlementKey;
  payer: string;
  nonce: string;
  /** The payer's `signatureExpirationLedger`, if it has exactly one address-credential entry. */
  expiration?: number;
}

/**
 * The settlement key (AD-6): `network:payer:nonce`, and `network:upto:payer:nonce` for `upto`
 * (second review of #391, decision 2). The schemes keep apart, so a record one scheme writes, such
 * as an `exact` refusal of a payload nobody signed, can't answer for another scheme's payment
 * under the same nonce. The chain still keeps one nonce to one use, whatever the scheme.
 */
export function settlementKey(
  network: StellarNetwork,
  scheme: string,
  payer: string,
  nonce: string,
): SettlementKey {
  return scheme === "upto" ? `${network}:upto:${payer}:${nonce}` : `${network}:${payer}:${nonce}`;
}

/**
 * The settlement key a payload claims, read from its transaction alone: the `transfer`'s `from`
 * (what upstream names the payer) and that payer's nonce. `undefined` if it can't be read.
 */
export function identityOf(
  payload: PaymentPayload,
  network: StellarNetwork,
): PayloadIdentity | undefined {
  try {
    const transaction = new Transaction(
      (payload.payload as { transaction: string }).transaction,
      getNetworkPassphrase(network),
    );
    const payer = transferFrom(transaction);
    if (payer === undefined) return undefined;
    const nonce = payerNonce({ transaction, payer });
    if (nonce === undefined) return undefined;
    const expiration = payerExpiration(transaction, payer);
    return {
      key: settlementKey(network, "exact", payer, nonce),
      payer,
      nonce,
      ...(expiration !== undefined && { expiration }),
    };
  } catch {
    return undefined;
  }
}

/** {@link identityOf}'s key alone. */
export function keyOf(payload: PaymentPayload, network: StellarNetwork): SettlementKey | undefined {
  return identityOf(payload, network)?.key;
}

/**
 * SHA-256 of the payload and requirements as canonical JSON (sorted keys), hex (AD-6). For `upto`
 * without `payload.receiverAuthorization` (task 0015, decision 10): the payment is the client's
 * entry and the actual amount, and the seller may sign its own entry again, after one that expired
 * too soon, and still repeat or reopen the same payment. The amount is in the requirements, and
 * the seller's entry is checked against it each time.
 */
export function fingerprintOf(payload: PaymentPayload, requirements: PaymentRequirements): string {
  let paymentPayload = payload;
  if (requirements.scheme === "upto" && payload.payload && typeof payload.payload === "object") {
    const rest = Object.entries(payload.payload).filter(
      ([name]) => name !== "receiverAuthorization",
    );
    paymentPayload = { ...payload, payload: Object.fromEntries(rest) };
  }
  return createHash("sha256")
    .update(canonical({ paymentPayload, paymentRequirements: requirements }))
    .digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The settlement's simulation never wrote the payer's nonce: its auth entry was not used. */
export class PayerNotAuthorizedError extends Error {}

/**
 * Whether the simulation's read-write footprint holds the payer's nonce key. The host writes it
 * only when the payer's auth entry was used and authenticated, so a token whose `transfer` skips
 * `from.require_auth()` leaves it out, whatever its events say.
 */
export function hasPayerNonce(
  sim: rpc.Api.SimulateTransactionSuccessResponse,
  payer: string,
  nonce: string,
): boolean {
  const readWrite = sim.transactionData.build().resources.footprint.readWrite;
  return readWrite.some((key) => {
    if (key.type !== "contractData") return false;
    const data = key.contractData;
    return (
      data.key.type === "scvLedgerKeyNonce" &&
      data.durability.name === "temporary" &&
      Address.fromScAddress(data.contract).toString() === payer &&
      data.key.nonceKey.nonce.toString() === nonce
    );
  });
}

/**
 * The spec's balance-change check on the settlement's own simulation (AD-3): exactly one
 * `transfer` event, from the asset contract, of `amount` from the payer to `payTo`, and no other
 * contract event. It reads the events as upstream `verify()` reads its simulation's. It then
 * requires the payer's nonce in the footprint, which is what proves the payer authorized it.
 */
export function expectTransfer(expected: {
  asset: string;
  from: string;
  to: string;
  amount: bigint;
  /** The payer's auth-entry nonce, as a decimal string. */
  nonce: string;
}): (sim: rpc.Api.SimulateTransactionSuccessResponse) => void {
  return (sim) => {
    const transfers: { asset: string; from: unknown; to: unknown; amount: unknown }[] = [];
    for (const diagnostic of sim.events ?? []) {
      const event = diagnostic.event;
      if (event.type.name !== "contract") continue;
      const topics = event.body.v0.topics;
      const contractId = event.contractId;
      if (
        topics.length < 3 ||
        topics[0]!.type !== "scvSymbol" ||
        topics[0]!.sym.toString() !== "transfer" ||
        !contractId
      ) {
        throw new Error("the simulation emits a contract event other than a transfer");
      }
      transfers.push({
        asset: Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(contractId)).toString(),
        from: scValToNative(topics[1]!),
        to: scValToNative(topics[2]!),
        amount: scValToNative(event.body.v0.data),
      });
    }
    if (transfers.length !== 1) {
      throw new Error(`the simulation has ${transfers.length} transfers, not 1`);
    }
    const [transfer] = transfers;
    if (
      transfer!.asset !== expected.asset ||
      transfer!.from !== expected.from ||
      transfer!.to !== expected.to ||
      transfer!.amount !== expected.amount
    ) {
      throw new Error("the simulated transfer differs from the payment");
    }
    if (!hasPayerNonce(sim, expected.from, expected.nonce)) {
      throw new PayerNotAuthorizedError(
        "the simulation never used the payer's authorization: the token's transfer does not require it",
      );
    }
  };
}
