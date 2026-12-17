import type { StellarNetwork } from "@stellar-x402/config";
import type { FailureCause } from "@stellar-x402/signer-pool";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";

/**
 * Lifecycle of a settlement record (AD-16). States only move forward:
 * `claimed → signed → pending → success | failed | rejected | expired`.
 * A record can skip a state, e.g. `signed → success`. Two written exceptions:
 * {@link SettlementStore.reopen} moves a `rejected` record that never had a hash back to `claimed`
 * (0073 decision 5), and {@link SettlementStore.refuse} moves such a record to `refused` (0086).
 *
 * `refused` is a second start (0086): the checks refused the payment before any claim, and it
 * never settles here. It is final, so nothing follows it, and it holds no payer and asset slot.
 */
export type SettlementState =
  "claimed" | "signed" | "pending" | "success" | "failed" | "rejected" | "expired" | "refused";

export const FINAL_SETTLEMENT_STATES: readonly SettlementState[] = [
  "success",
  "failed",
  "rejected",
  "expired",
  "refused",
];

/**
 * `network:payer:nonce`, or `network:upto:payer:nonce` for `upto` (`settlementKey`); the nonce is
 * the payer auth entry's int64 nonce as a decimal string (AD-6).
 */
export type SettlementKey = `${StellarNetwork}:${string}:${string}`;

export interface SettlementRecord {
  key: SettlementKey;
  network: StellarNetwork;
  payer: string;
  nonce: string;
  /** Hash of the canonical payload plus `paymentRequirements` (AD-6). */
  fingerprint: string;
  state: SettlementState;
  /** Every hash the transaction was signed with, oldest first; a rebuild adds one (AD-16). */
  hashes: string[];
  /** Kept so a late `success` can still catalog the resource (AD-8). */
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
  channel?: string;
  ledger?: number;
  /** Fee actually paid, in stroops. */
  feeCharged?: bigint;
  /** x402 `errorReason` for a final state other than `success`. */
  errorReason?: string;
  /**
   * The checks' message for a `refused` record (0086), or the before-submit hook's for a
   * `rejected` one (0107), so a repeat gets the same answer.
   */
  errorMessage?: string;
  /** Our own code next to upstream's reason (`extra.reason`) for a `refused` record (0086). */
  errorDetail?: string;
  /** Why an included transaction failed, as far as the RPC said (`failed` only). */
  failure?: FailureCause;
  /** When a `/settle` call first answered this record's `success` (AD-6: once per record). */
  successAnsweredAt?: number;
  /**
   * Starts at 0 and goes up by one with every hash `addHash` appends and with every reopen, so a
   * write that passes the version it read fails once a hash was stored, or the record reopened,
   * after that read (0019 decision 26, 0073 decision 19).
   */
  version: number;
  /**
   * How many times {@link SettlementStore.reopen} moved the record back to `claimed` (0073
   * decision 14); 0 for a record claimed once. -1 for a record claimed before 0073, which never
   * reopens: its release answered "sign a new payment" (0073 decision 25).
   */
  reopened: number;
  /** Milliseconds since the epoch; a reopen sets it to the reopening call's start. */
  createdAt: number;
  updatedAt: number;
}

/** The checks' refusal that {@link SettlementStore.refuse} records (0086). */
export interface Refusal {
  errorReason: string;
  errorMessage?: string;
  errorDetail?: string;
  /**
   * The payer's `signatureExpirationLedger`: the record is kept until that ledger has closed, as
   * the payment can land until then. Unset when the payload has no single payer auth entry.
   */
  expirationLedger?: number;
}

export type NewSettlement = Omit<
  SettlementRecord,
  | "state"
  | "hashes"
  | "channel"
  | "ledger"
  | "feeCharged"
  | "errorReason"
  | "errorMessage"
  | "errorDetail"
  | "failure"
  | "successAnsweredAt"
  | "version"
  | "reopened"
  | "updatedAt"
> & {
  /** The Bazaar listing the payment pays for, stored with the claim (0154). */
  listing?: SettlementListing;
};

/** A Bazaar listing's method and normalized URL; the record has its network and `payTo`. */
export interface SettlementListing {
  method: string;
  resourceUrl: string;
}

export type ClaimResult =
  | { claimed: true; record: SettlementRecord }
  /** The key already exists; the caller compares fingerprints (AD-6). */
  | { claimed: false; existing: SettlementRecord }
  /**
   * Another key of the same payer and asset on the network is not final yet (0024): its key. No
   * record was written, so the same payment can be claimed once the blocker is final.
   */
  | { claimed: false; busy: SettlementKey };

/** The reopened record; `undefined` if a condition failed; or who holds the payer's slot (0024). */
export type ReopenResult = SettlementRecord | { busy: SettlementKey } | undefined;

/** Fields a state change may set. */
export type SettlementUpdate = Partial<
  Pick<
    SettlementRecord,
    "channel" | "ledger" | "feeCharged" | "errorReason" | "errorMessage" | "failure"
  >
> & {
  state: SettlementState;
  updatedAt: number;
  /** Attempt states written in the same transaction, whether or not the state moves. */
  attempts?: AttemptUpdate[];
};

/**
 * Lifecycle of one signed transaction of a settlement (0019 decision 7). States only move forward:
 * `stored → sent | unknown → landed | dead`. `stored` and `sent`/`unknown` are hints that can lag
 * the network (a crash, a write that failed); `landed` and `dead` are the network's answers.
 */
export type AttemptState = "stored" | "sent" | "unknown" | "landed" | "dead";

/** The bounds of a signed transaction: past either one it can no longer land. */
export interface AttemptBounds {
  /** The time bound, in Unix seconds; unset for an envelope bounded by `maxLedger` alone (0073). */
  maxTime?: number;
  /** The last ledger it may land in (inclusive). */
  maxLedger?: number;
  /** The channel account whose sequence number it uses (0090); absent on older hashes. */
  channel?: string;
}

/** One signed transaction of a settlement: a row of its hashes. */
export interface SettlementAttempt extends Partial<AttemptBounds> {
  hash: string;
  /** `stored` too for a hash written before the attempt states existed. */
  state: AttemptState;
  /** Channel account whose sequence number it used. */
  channel?: string;
  /** Why it died, e.g. `txBadSeq`. */
  errorCode?: string;
  /**
   * The inner transaction's hash (0087): reconciliation reads it before calling the attempt dead,
   * since someone else's fee bump of it lands under another hash. Absent for a hash stored
   * before it was kept.
   */
  innerHash?: string;
  /** Milliseconds since the epoch; absent until it is first written with a state. */
  updatedAt?: number;
}

/** A state an attempt moves to, with what is known about it. */
export interface AttemptUpdate {
  hash: string;
  state: AttemptState;
  channel?: string;
  errorCode?: string;
  /**
   * A hash the record doesn't have, which landed in place of this attempt of the record (0087):
   * another envelope of its inner transaction. It is added as a new attempt, last, with the inner
   * hash of `rewrapOf`, so the record's last hash is the one that landed. Dropped when the record
   * has no such attempt.
   */
  rewrapOf?: string;
}

/** `addHash` was given a hash another settlement already has; neither record changed. */
export class HashConflictError extends Error {
  override readonly name = "HashConflictError";
  constructor(readonly hash: string) {
    super("transaction hash already belongs to another settlement");
  }
}

/**
 * `addHash` was given a lease token that is no longer the lease's current one (0071): another
 * process took the lease since this one acquired it, or nobody holds it. Nothing changed, and
 * the hash must not be sent.
 */
export class LeaseFencedError extends Error {
  override readonly name = "LeaseFencedError";
  constructor(readonly lease: string) {
    super(`the lease ${lease} has a newer holder or none, so this process may not send`);
  }
}

/**
 * How long past a lease's `expiresAt` another holder must wait to take it (0025 decision 16).
 * `expiresAt` comes from the holder's clock and is compared with the acquirer's, so a holder whose
 * clock lags by less than this still renews before anyone takes over. One value for every process
 * on a store, so it is not a setting.
 */
export const LEASE_SKEW_MARGIN_MS = 5_000;

/** An exclusive, renewable lease on one network's channel set (AD-17). */
export interface ChannelLease {
  /** What is leased, e.g. `stellar:testnet:channels`. */
  name: string;
  /** Unique per process. */
  holder: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  /** New on every acquire, kept by a renewal (0071 decisions 1, 2). */
  token: string;
}

/** The lease a call claims to send under: its name and the token of the acquire that took it. */
export type LeaseFence = Pick<ChannelLease, "name" | "token">;

/**
 * Settlement records and the channel lease (AD-6, AD-7, AD-16, AD-17). Only the settlement
 * module writes to it.
 */
export interface SettlementStore {
  /**
   * Atomic insert-if-absent: exactly one of several concurrent claims for a key wins, and the
   * others get the record as `existing`. A new key is claimed only while no other record of its
   * network, payer and `paymentRequirements.asset` is non-final, so one balance is spent by one
   * settlement at a time (0024); otherwise it answers `busy` and writes nothing. Of several
   * concurrent claims for different keys of one payer and asset, exactly one wins.
   */
  claim(settlement: NewSettlement): Promise<ClaimResult>;
  get(key: SettlementKey): Promise<SettlementRecord | undefined>;
  /** Finds a record by any of its hashes. */
  findByHash(hash: string): Promise<SettlementRecord | undefined>;
  /**
   * Appends a signed hash, durably, before it is first sent, moves `claimed` to `signed` and adds
   * one to the record's `version`.
   * In order of precedence:
   * 0. a `lease` whose token is no longer the lease's current one, or a lease nobody holds,
   *    rejects with `LeaseFencedError`, and nothing changes (0071). The lease row is locked in
   *    the same statement, so a takeover either waits for the hash to be stored or is seen;
   * 1. a missing or final record, or with `claim` one reopened since that claim (its `reopened`
   *    differs, 0073 decision 19), resolves `false`;
   * 2. a hash already on this record resolves `true`, a no-op;
   * 3. a hash on another record rejects with `HashConflictError`, and neither record changes;
   * 4. otherwise the hash is appended and it resolves `true`.
   * Atomic with {@link transition}: against a concurrent `transition(key, "claimed", …)` to a
   * final state, exactly one wins. A check-then-write would let `/settle` answer `…_timeout` for a
   * hash that is then sent. An appended hash is a `stored` attempt with `bounds`, which
   * reconciliation needs to tell when a hash the network doesn't know can no longer land, and
   * `innerHash`, to look for the transaction under another fee bump (0087).
   */
  addHash(
    key: SettlementKey,
    hash: string,
    lease: LeaseFence,
    updatedAt: number,
    bounds?: AttemptBounds,
    claim?: number,
    innerHash?: string,
  ): Promise<boolean>;
  /** The record's attempts, oldest first, in the order of `hashes`. */
  attempts(key: SettlementKey): Promise<SettlementAttempt[]>;
  /**
   * Moves the record's attempts forward, each on its own: an update that isn't ahead of the
   * attempt's state, or names a hash of another record, is dropped. One with `rewrapOf` adds its
   * hash instead. Resolves how many moved or were added.
   */
  markAttempts(key: SettlementKey, updates: AttemptUpdate[], updatedAt: number): Promise<number>;
  /**
   * Compare-and-set on `successAnsweredAt`: sets it while the record is `success` and has none.
   * Resolves `true` for exactly one of several concurrent callers, the one whose answer may be
   * `success` (AD-6). It leaves `updatedAt` as it is: the mark records an answer, not a step of
   * the lifecycle.
   */
  markSuccessAnswered(key: SettlementKey, at: number): Promise<boolean>;
  /**
   * Compare-and-set: applies `update` only while the record is in state `expected`. Resolves
   * the updated record, or `undefined` if the state had already moved on. An `update.state`
   * that isn't ahead of `expected` in the lifecycle order, the same state included, is dropped
   * the same way, so exactly one of several concurrent callers wins. A record in a final state
   * never moves on (AD-16), and a move to a final state frees its payer and asset for the next
   * `claim`. Rejects a `feeCharged` that isn't a non-negative int64.
   * `update.attempts` are applied as {@link markAttempts} would, in the same transaction, also
   * when the state doesn't move. With `expectedVersion`, the record must also still have that
   * `version`: no hash was appended since the caller read it. With `claim`, it must still have
   * that `reopened` count: a write of an earlier claim never lands on a reopened one (0073
   * decision 24).
   */
  transition(
    key: SettlementKey,
    expected: SettlementState,
    update: SettlementUpdate,
    expectedVersion?: number,
    claim?: number,
  ): Promise<SettlementRecord | undefined>;
  /**
   * Compare-and-set, the one backward move (0073 decision 5): moves the record from `rejected`
   * back to `claimed` while it has the same `fingerprint`, one of `reasons` as its `errorReason`,
   * no hash, so nothing was ever sent for it, and was claimed since 0073 (`reopened` not -1).
   * Clears `errorReason` and its `errorMessage`, adds one to `reopened` and to `version`, and sets
   * `createdAt` and `updatedAt` to `now`, so a repeat counts the new claim's budget from it, and a
   * writer that read the earlier claim and passes its version or `reopened` count fails (0073
   * decision 19).
   * Resolves the reopened record, or `undefined` if any condition fails: exactly one of several
   * concurrent callers wins. A reopened record takes its payer and asset's slot, as `claim` does,
   * so one balance is spent by one settlement at a time (0024): while another key of them is not
   * final it answers `busy`, and the record stays as it is.
   *
   * With `sent` (`upto` only, ADR 0017 decision 5, 0015 slice 4) it also moves an `expired`
   * record, and one with hashes, as long as every attempt is `dead`: nothing sent can land any
   * more, while the client's entry may still be valid. The hashes stay, and the new claim's are
   * appended after them.
   */
  reopen(
    key: SettlementKey,
    fingerprint: string,
    reasons: readonly string[],
    now: number,
    sent?: boolean,
  ): Promise<ReopenResult>;
  /**
   * Records the checks' refusal of a payment (0086), so the same payment never settles here once
   * it would pass: insert-if-absent of a `refused` record with `errorReason`, `errorMessage`,
   * `errorDetail`, the payer's `expirationLedger`, no hash and `reopened` 0 (-1 marks a record
   * claimed before 0073, whose answer has no advice). It takes no payer and asset slot (0024): a
   * final record holds none.
   * A record of the same `fingerprint` that is `rejected` with one of `unsent` as its reason, no
   * hash and claimed since 0073 (`reopened` not -1), which a repeat could reopen, moves to
   * `refused` instead, adding one to its `version`, so a concurrent reopen of it fails. Any other
   * record stays as it is: it already answers for its key (AD-6). Resolves the record the key now
   * has.
   */
  refuse(
    settlement: NewSettlement,
    refusal: Refusal,
    unsent: readonly string[],
    now: number,
  ): Promise<SettlementRecord>;
  /**
   * Deletes up to `limit` `refused` records created before `before` whose payment can't land any
   * more (0086): one with no expiration ledger, whose payload never passes the payer-auth check,
   * or one of `ledger.network` whose expiration ledger is at most `ledger.latest`, the latest
   * closed ledger. Without `ledger`, only the first kind. Resolves how many it deleted.
   */
  pruneRefusals(
    before: number,
    ledger: { network: StellarNetwork; latest: number } | undefined,
    limit: number,
  ): Promise<number>;
  /**
   * Clears the client's data of up to `limit` records final since before `before` (0112): the
   * payload becomes `{}` and the requirements keep the payment's five fields. Resolves how many.
   */
  clearPayloads(before: number, limit: number): Promise<number>;
  /** Clears the listing of up to `limit` records created before `before` (0112, 0154). */
  clearListings(before: number, limit: number): Promise<number>;
  /** Records not yet final, for the startup re-check (AD-16). */
  listNonFinal(network: StellarNetwork): Promise<SettlementRecord[]>;

  /**
   * Frees the in-flight slot `key` holds, if it still holds one (0024). A move to a final state
   * frees the slot in the same statement, but a record left non-final whose payment can no longer
   * land — its history is gone past the bound (reconciliation, decision 22) — would hold the slot
   * for good and answer every later payment of that payer and asset `busy`. This releases it
   * without ending the record, so an operator can still examine it. Keyed by `key`, so it never
   * frees a slot a later claim of another key took over.
   */
  freeInFlight(key: SettlementKey): Promise<void>;

  /**
   * Takes the lease if it is free, already held by `holder`, or another holder's that expired more
   * than {@link LEASE_SKEW_MARGIN_MS} before `now`, and sets its expiry to `now + ttlMs`. Every
   * acquire gives the lease a new `token`, also one by its own holder (0071 decision 1), so a call
   * that carries an earlier token is refused by `addHash`. Resolves the lease, or `undefined` if
   * another holder has it.
   */
  acquireLease(
    name: string,
    holder: string,
    ttlMs: number,
    now: number,
  ): Promise<ChannelLease | undefined>;
  /**
   * Extends a lease `holder` still holds, keeping its token. Resolves `false` if it was lost,
   * including once `now > expiresAt`: an expired lease must be acquired again.
   */
  renewLease(name: string, holder: string, ttlMs: number, now: number): Promise<boolean>;
  /** Releases the lease if `holder` holds it. */
  releaseLease(name: string, holder: string): Promise<void>;
}
