import {
  NONCE_CONSUMED_REASON,
  NONCE_CONSUMED_SETTLE_REASON,
  type IsNonceUsed,
} from "./nonce-used.js";
import { UPTO_SIMULATION_REASONS } from "./simulate-upto.js";
import { PAYER_AUTH_REASON, UNSUPPORTED_CREDENTIAL_REASON } from "./verify.js";

/**
 * Every `errorReason` `/settle` sends besides the reasons of the `/verify` checks (AD-6). Three are
 * upstream's own settle codes for the same outcome (`failed`, `rejected`, `unexpected`), and
 * `pending` is `@x402/core`'s. `payerAuth` and `unsupportedCredential` are `/verify` reasons too:
 * `/settle` sends them from its own re-check, and the pool's guard gives the second.
 */
export const SETTLE_REASONS = {
  /** Sent, not final by its bound (the RPC stopped answering) or the settle budget. */
  pending: "settlement_pending",
  /** Included in a ledger but failed (upstream's code). */
  failed: "settle_exact_stellar_transaction_failed",
  /** Refused by the network before inclusion, e.g. `txBadSeq` twice (upstream's code). */
  rejected: "settle_exact_stellar_transaction_submission_failed",
  /** Not included before its ledger bound, the payer's auth expiry: it can no longer land. */
  expired: "settle_exact_stellar_transaction_expired",
  /** The settlement's own simulation failed. */
  simulation: "settle_exact_stellar_simulation_failed",
  /** The settlement's simulation moves something other than the one expected transfer. */
  balanceChanges: "settle_exact_stellar_unexpected_balance_changes",
  /**
   * The settlement's simulation never used the payer's auth entry: the token's `transfer` doesn't
   * require the payer's signature, so the event's `from` proves nothing.
   */
  payerNotAuthorized: "settle_exact_stellar_payer_not_authorized",
  /** The settlement's simulated fee is above `MAX_FEE_STROOPS`. */
  fee: "settle_exact_stellar_fee_exceeds_maximum",
  /** Fewer than two ledgers were left before the auth expiry by the time a channel was free. */
  ledgerBound: "settle_exact_stellar_signature_expiration_too_soon",
  /** The signed hash could not be stored, so nothing was sent. */
  recordWrite: "settle_exact_stellar_record_write_failed",
  /**
   * The facilitator key's signer (OpenBao, 0036) failed on the transaction (upstream's code).
   * This envelope wasn't sent ({@link UNSENT_REASONS}).
   */
  transactionSigning: "settle_exact_stellar_transaction_signing_failed",
  /** The signer failed on the fee bump (upstream's code). This envelope wasn't sent ({@link UNSENT_REASONS}). */
  feeBumpSigning: "settle_exact_stellar_fee_bump_signing_failed",
  /** No channel was free before the deadline. Nothing was sent ({@link UNSENT_REASONS}). */
  noChannelInTime: "settle_exact_stellar_no_channel_in_time",
  /** Every channel is out of the pool. Nothing was sent ({@link UNSENT_REASONS}). */
  noChannels: "settle_exact_stellar_no_channels",
  /** The before-submit hook threw. A refusal carries the hook's own reason. */
  refused: "settle_exact_stellar_refused",
  /** The payload doesn't carry exactly one auth entry for the payer, so it has no settlement key. */
  payerAuth: PAYER_AUTH_REASON,
  /**
   * This payer's nonce was already used for a different payload or requirements. `transaction`
   * is the stored hash, if any, never the outcome.
   */
  nonceUsed: "settle_exact_stellar_nonce_already_used",
  /**
   * Another transaction used the payer's nonce first (0141): our transaction failed on chain, or
   * the pool's simulation did, so the payment may have settled there. Never answered `success`:
   * one signed entry raced through two facilitators would then be served twice.
   */
  nonceConsumedElsewhere: NONCE_CONSUMED_SETTLE_REASON,
  /**
   * This payment settled, and its `success` was already answered once (AD-6). `transaction` is
   * its hash. The resource was paid for once, so it is served once.
   */
  alreadySettled: "settle_exact_stellar_already_settled",
  /**
   * The settle budget ran out before anything was signed: nothing was or will be sent for this
   * payment ({@link UNSENT_REASONS}).
   */
  timeout: "settle_exact_stellar_timeout",
  /**
   * No RPC endpoint answered before anything was signed (every one refused, failed or timed
   * out). Not a bug: try again later ({@link UNSENT_REASONS}).
   */
  rpcUnavailable: "settle_exact_stellar_rpc_unavailable",
  /** An auth entry with source-account credentials would authorize as the channel (AD-5). */
  unsupportedCredential: UNSUPPORTED_CREDENTIAL_REASON,
  /**
   * The facilitator stopped before anything was signed (a crash or a restart), and reconciliation
   * closed the record: nothing was or will be sent for this payment ({@link UNSENT_REASONS}).
   */
  interrupted: "settle_exact_stellar_interrupted",
  /**
   * The facilitator was stopping (a deploy) before anything was signed: nothing was or will be
   * sent for this payment ({@link UNSENT_REASONS}); a retry reaches the next process (0025).
   */
  shuttingDown: "settle_exact_stellar_shutting_down",
  /**
   * This process lost the channel lease before it sent this envelope: another process took it,
   * or none holds it (0071). Nothing is on its way for this payment ({@link UNSENT_REASONS}); a
   * retry reaches the process that holds it. With a `transaction` the record has that hash, so it
   * doesn't reopen: an envelope never sent, or one a `txBadSeq` refused before the rebuild.
   */
  leaseLost: "settle_exact_stellar_lease_lost",
  /**
   * Another payment from this payer in this asset was still settling when the settle budget ran
   * out (0024): one balance is spent by one settlement at a time. Nothing was claimed, signed or
   * sent for this payment: send the same payment again.
   */
  payerBusy: "settle_exact_stellar_payer_busy",
  /**
   * The payer's fee budget for this window is spent (AD-18): for a known asset its budget, for
   * another token its budget in that token. Nothing was sent; the buyer waits for the window.
   */
  spendLimitPayer: "settle_exact_stellar_spend_limit_payer",
  /** The recipient's fee budget for this window is spent. The seller asks the operator. */
  spendLimitPayTo: "settle_exact_stellar_spend_limit_pay_to",
  /** The asset's fee budget for this window is spent. Pay in another asset. */
  spendLimitAsset: "settle_exact_stellar_spend_limit_asset",
  /** The budget all tokens but the known ones share is spent. Pay in a known asset. */
  spendLimitOther: "settle_exact_stellar_spend_limit_other",
  /** The facilitator's fee budget for this window is spent. Use another facilitator. */
  spendLimitGlobal: "settle_exact_stellar_spend_limit_global",
  /**
   * The API key holder's account used up its plan's payments this calendar month (0107). Nothing
   * was sent, and a repeat of this payment answers the same: the account settles a new payment
   * from `extra.resetsAt`, the next month's start, or once the operator raises its plan.
   */
  quotaExhausted: "settle_exact_stellar_quota_exhausted",
  /**
   * The account's fee budget for the last 24 hours is spent (0107): its payments cost more than
   * usual. Nothing was sent; it frees up as the day's settlements leave the window.
   */
  spendLimitAccount: "settle_exact_stellar_spend_limit_account",
  /**
   * The fee budget the accounts on the free plan share is spent (0107). Nothing was sent; an
   * account on a raised plan still settles.
   */
  spendLimitFree: "settle_exact_stellar_spend_limit_free",
  /** The payer's settlements failed on chain too often: its breaker is open for a while. */
  breakerOpenPayer: "settle_exact_stellar_breaker_open_payer",
  /** Settlements to this recipient failed on chain too often: its breaker is open for a while. */
  breakerOpenPayTo: "settle_exact_stellar_breaker_open_pay_to",
  /** This wasm token's transfers failed on chain too often: its breaker is open for a while. */
  breakerOpenAsset: "settle_exact_stellar_breaker_open_asset",
  /**
   * The spend store didn't answer within the settle budget, so no fee could be reserved and
   * nothing was sent (fail closed). Sign a new payment shortly.
   */
  spendStoreUnavailable: "settle_exact_stellar_spend_store_unavailable",
  /** The facilitator's fee account is below its floor. Nothing was sent; the operator acts. */
  facilitatorUnderfunded: "settle_exact_stellar_facilitator_underfunded",
  /** Anything else (upstream's code). */
  unexpected: "unexpected_settle_error",
} as const;

/**
 * `upto`'s names for what the pool refuses and for a replay (task 0015, slice 3): the spec's codes
 * where it has one, so a refusal after the claim reads as the same refusal before it. The reasons
 * about the facilitator itself (timeouts, channels, signing, the lease, the spend lane, the
 * transaction's own result on chain) stay in {@link SETTLE_REASONS}, shared by both schemes: they
 * say nothing about the payment.
 */
export const UPTO_SETTLE_REASONS = {
  /** The pool's simulation moves something other than the settlement's writes. */
  balanceChanges: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
  /** The pool's simulation failed. */
  simulation: UPTO_SIMULATION_REASONS.simulationFailed,
  /** The pool's simulated fee is above `UPTO_MAX_FEE_STROOPS`. */
  fee: UPTO_SIMULATION_REASONS.feeExceedsMaximum,
  /**
   * Fewer than two ledgers were left before the earlier of the two entries' expiries by the time a
   * channel was free. Nothing was sent, so it reopens ({@link UNSENT_REASONS}): for the seller's
   * entry, the seller signs it again with a later expiry and repeats the payment (decision 10).
   */
  ledgerBound: "settle_upto_stellar_signature_expiration_too_soon",
  /** The client's entry was already used here for another amount (the spec's settlement record). */
  nonceUsed: UPTO_SIMULATION_REASONS.nonceUsed,
  /**
   * A facilitator-delegated payment from a caller whose API key's owner isn't linked to the
   * offer's payTo, or with no key at all (ADR 0018, 0015 slice 4 decision 4). Given before any
   * record: only the seller may set the amount the facilitator signs for.
   */
  notPayToOwner: "settle_upto_stellar_caller_not_payto_owner",
  /**
   * The fee account's signer refused its entry's shape (ADR 0017 decision 1): a bug of ours or an
   * attack, never a passing failure, so it is final and doesn't reopen (review of #393, decision
   * 3).
   */
  receiverEntryRefused: "settle_upto_stellar_receiver_entry_refused",
} as const;

/**
 * Reasons a record ends with when nothing was sent for it (0073 decisions 3, 5, 15). The payer's
 * auth entry can still land until its expiration ledger, by whoever holds the payload, so the
 * answer never says "sign a new payment" while it is valid: it carries `extra.retryable` and
 * `extra.expirationLedger`, and the identical payload reopens the record and settles it once.
 * Past that ledger, `retryable` is `false`: sign a new payment. With a `transaction` an earlier
 * envelope was sent and a `txBadSeq` refused it before the rebuild: the record has its hash, so it
 * doesn't reopen and `retryable` is `false` at once.
 */
export const UNSENT_REASONS: readonly string[] = [
  SETTLE_REASONS.timeout,
  SETTLE_REASONS.rpcUnavailable,
  SETTLE_REASONS.interrupted,
  SETTLE_REASONS.shuttingDown,
  SETTLE_REASONS.noChannelInTime,
  SETTLE_REASONS.noChannels,
  SETTLE_REASONS.leaseLost,
  SETTLE_REASONS.transactionSigning,
  SETTLE_REASONS.feeBumpSigning,
  // Transient spend-lane refusals (0024): the floor was momentarily below, or the store timed
  // out. Nothing was sent and the payment is still valid, so the identical payload reopens and
  // settles once the floor or store recovers, as the infra failures above do. The budget and
  // breaker refusals are not here: those are a deliberate wait or cut-off, not a transient miss.
  SETTLE_REASONS.facilitatorUnderfunded,
  SETTLE_REASONS.spendStoreUnavailable,
  // `upto`'s bound is the seller's entry when it expires first, and the seller can sign it again,
  // so the payment can still settle (decision 10). `exact`'s bound is the payer's own expiry: it
  // never reopens, as the reopen needs 2 ledgers left of it.
  UPTO_SETTLE_REASONS.ledgerBound,
];
export const UNSENT = new Set(UNSENT_REASONS);

/**
 * The reasons an `upto` record reopens with, when it has no hash (second review of #391, decision
 * 5): every ending after the claim where nothing was sent, not only {@link UNSENT_REASONS}. The
 * seller has served by then, and the client's entry stays valid until its allowance ends, so a
 * refusal of the facilitator's own (a spend budget, a breaker, the fee ceiling, a record write) or
 * of the pool's simulation (a client's balance moved out, then back) must not close the payment
 * for good. A reopen runs the checks and the simulation again before anything is sent. A nonce
 * used elsewhere never reopens: nothing can settle it.
 */
export const UPTO_REOPEN_REASONS: readonly string[] = [
  ...UNSENT_REASONS,
  SETTLE_REASONS.spendLimitPayer,
  SETTLE_REASONS.spendLimitPayTo,
  SETTLE_REASONS.spendLimitAsset,
  SETTLE_REASONS.spendLimitOther,
  SETTLE_REASONS.spendLimitGlobal,
  SETTLE_REASONS.spendLimitAccount,
  SETTLE_REASONS.spendLimitFree,
  SETTLE_REASONS.quotaExhausted,
  SETTLE_REASONS.breakerOpenPayer,
  SETTLE_REASONS.breakerOpenPayTo,
  SETTLE_REASONS.breakerOpenAsset,
  SETTLE_REASONS.refused,
  SETTLE_REASONS.recordWrite,
  SETTLE_REASONS.payerNotAuthorized,
  SETTLE_REASONS.unexpected,
  UPTO_SETTLE_REASONS.simulation,
  UPTO_SETTLE_REASONS.balanceChanges,
  UPTO_SETTLE_REASONS.fee,
];
export const UPTO_REOPEN = new Set(UPTO_REOPEN_REASONS);

/** The reasons a record of `scheme` reopens with, when it has no hash. */
export const reopenReasonsFor = (scheme: string): readonly string[] =>
  scheme === "upto" ? UPTO_REOPEN_REASONS : UNSENT_REASONS;

/**
 * What a failed `/settle` answer about a record tells the client to do, by its reason. A reason not
 * in the table ended a payment whose auth entry can still land until its expiration ledger, in a
 * new envelope, as our failed or refused transaction spent no nonce: "sign a new payment" once that
 * ledger has closed.
 *
 * - `repeat`: nothing was sent (0073 decisions 3, 5, 15), or nothing was recorded because another
 *   payment of the payer and asset held the slot (0024): the same payment can be sent again.
 * - `none` (0082): it isn't over, it landed, the payload is another payment, or its auth entry has
 *   expired; or another transaction used the payer's nonce (0141), where no repeat can settle it
 *   and only the chain tells whether it paid.
 */
export const ADVICE = new Map<string, "repeat" | "none">([
  ...UNSENT_REASONS.map((reason) => [reason, "repeat"] as const),
  [SETTLE_REASONS.payerBusy, "repeat"],
  [SETTLE_REASONS.pending, "none"],
  [SETTLE_REASONS.alreadySettled, "none"],
  [SETTLE_REASONS.nonceUsed, "none"],
  [UPTO_SETTLE_REASONS.nonceUsed, "none"],
  [SETTLE_REASONS.expired, "none"],
  [NONCE_CONSUMED_REASON, "none"],
  [SETTLE_REASONS.nonceConsumedElsewhere, "none"],
  // A repeat is refused the same way: nothing can settle it here.
  [UPTO_SETTLE_REASONS.receiverEntryRefused, "none"],
]);

/**
 * The failures another transaction's use of the payer's nonce also causes: our transaction failed
 * on chain, or the pool's simulation did (0141 decision 12). A simulation that fails within 2
 * ledgers of the bound ends as the bound (review of #391, decision 1), so the bound's reasons are
 * here too: without them a nonce used elsewhere near the bound would tell the payer to pay again
 * (second review of #391).
 */
const MAYBE_USED_NONCE = new Set<string>([
  SETTLE_REASONS.failed,
  SETTLE_REASONS.simulation,
  SETTLE_REASONS.ledgerBound,
  UPTO_SETTLE_REASONS.simulation,
  UPTO_SETTLE_REASONS.ledgerBound,
]);

/**
 * The `errorReason` a failure ends with: its own, or 0141's when another transaction used the
 * payer's nonce first. The payer's nonce entry tells: ours failed and wrote no nonce, so an entry
 * means another transaction used it (0141 decisions 5 and 11). Every writer that ends a record
 * calls this (0141 decision 6).
 */
export async function reasonAfterFailure(
  reason: string,
  payer: string,
  nonce: string,
  nonceUsed: IsNonceUsed,
): Promise<string> {
  if (!MAYBE_USED_NONCE.has(reason)) return reason;
  if (await nonceUsed(payer, nonce)) return SETTLE_REASONS.nonceConsumedElsewhere;
  return reason;
}
