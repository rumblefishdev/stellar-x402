import type { rpc } from "@stellar/stellar-sdk";
import type { FailureCause } from "./failure-cause.js";

/**
 * The RPC calls the pool needs. `rpc.Server` satisfies it; tests pass a fake. Accounts are read
 * with `getLedgerEntries` through `readAccountEntry`.
 */
export type SorobanRpc = Pick<
  rpc.Server,
  "getLedgerEntries" | "simulateTransaction" | "getTransaction"
> & {
  /**
   * Over several endpoints, the answer names the one that gave it, and is `uncertain` when another
   * one failed or is still silent, so it may have taken the envelope. The send starts with the
   * endpoint that follows `after`.
   */
  sendTransaction(
    tx: Parameters<rpc.Server["sendTransaction"]>[0],
    after?: string,
  ): Promise<rpc.Api.SendTransactionResponse & { endpoint?: string; uncertain?: boolean }>;
  /** The latest closed ledger, and when it closed in Unix seconds. */
  getLatestLedger(): Promise<Pick<rpc.Api.GetLatestLedgerResponse, "sequence" | "closeTime">>;
};

/**
 * Signs whole transactions as the facilitator (SEP-43 `signTransaction` shape, the same as
 * `@x402/stellar`'s `FacilitatorStellarSigner`). The key may live in memory, a KMS or an HSM.
 */
export interface TransactionSigner {
  readonly address: string;
  signTransaction(
    xdr: string,
    opts: { networkPassphrase: string },
  ): Promise<{ signedTxXdr: string; signerAddress?: string }>;
}

/** Final outcome of one submission. */
export type SubmitStatus =
  /** Applied successfully. */
  | "success"
  /** Included in a ledger but failed; the sequence number was consumed. */
  | "failed"
  /**
   * Rejected before inclusion (e.g. `sendTransaction` returned `ERROR` with `txBadSeq` or
   * `txInsufficientFee`; `txTooLate` is `expired`). Nothing was applied, so the payment is safe to
   * submit again.
   */
  | "rejected"
  /**
   * Never included before its time bound or ledger bound (`maxLedger`) passed, including a send
   * the network refused with `txTooLate` and a bound that passed while `onSigned` ran. Nothing was
   * applied; the sequence number was not consumed.
   */
  | "expired"
  /**
   * No final answer by the time bound plus `confirmGraceSeconds` (the RPC did not answer): the
   * transaction may still land. The channel stays out of the pool until it is final, and a
   * `resolved` event reports the outcome. Also the outcome of a `NOT_FOUND` past the bound from a
   * node whose history starts later: it may have landed, only the hash can tell, and the channel
   * is free again. That `pending` ends nothing, so it emits no `resolved`, also after a `pending`
   * at `dueAt`: reconciliation finishes the record. `pending` minus `resolved` therefore doesn't
   * count the settlements still being confirmed (0088).
   */
  | "pending";

/**
 * One signed envelope of a submission: each one given to `onSigned`, or sent. A `txBadSeq`
 * rebuild adds a second. Prepared-ahead envelopes that were dropped unsent are not attempts.
 */
export interface Attempt {
  hash: string;
  /**
   * - `yes`: the network answered a send (accepted it, or refused it with an error);
   * - `no`: never sent, or only answered `TRY_AGAIN_LATER` (not taken);
   * - `unknown`: an RPC failed a send or never answered it, so the network may have taken it.
   */
  sent: "yes" | "no" | "unknown";
}

export interface SubmitResult {
  status: SubmitStatus;
  /** Hash of the submitted envelope (the fee bump's hash). */
  hash?: string;
  /** Channel account that provided the sequence number. */
  channel: string;
  ledger?: number;
  feeCharged?: bigint;
  /**
   * Result code name for `failed` and `rejected`, e.g. `txFeeBumpInnerFailed`, and `txTooLate`
   * for an `expired` send the network refused.
   */
  errorCode?: string;
  /** Why an included transaction failed; set only with `failed`, and empty when unreadable. */
  failure?: FailureCause;
  /**
   * Set when another envelope of our inner transaction landed (0087): someone else's fee bump of
   * it, or the inner transaction sent bare. `hash` is then that envelope's, and `feeCharged` 0
   * under their fee bump, since their fee account paid.
   */
  rewrap?: Rewrap;
  /** Every attempt of this submission, in order; the last one is `hash`, or `rewrap.of`. */
  attempts: Attempt[];
}

/** The envelope of our inner transaction that landed under another hash than ours. */
export interface Rewrap {
  /** Our fee bump's hash, the last attempt; it never landed. */
  of: string;
  /** The account that paid the fee: the other fee bump's fee source, or the channel when bare. */
  feeSource: string;
}
