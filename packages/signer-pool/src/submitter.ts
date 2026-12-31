import {
  Account,
  FeeBumpTransaction,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { readAccountEntry } from "./account.js";
import {
  ChannelPool,
  NoChannelsError,
  QueueTimeoutError,
  ShutdownError,
  type Channel,
} from "./channel-pool.js";
import { failureCause } from "./failure-cause.js";
import { LedgerClock } from "./ledger-clock.js";
import {
  SubmitterStats,
  type RefusalReason,
  type SubmitterEvent,
  type SubmitterStatsSnapshot,
} from "./stats.js";
import type { Attempt, SorobanRpc, SubmitResult, TransactionSigner } from "./types.js";

export interface SubmitterOptions {
  rpc: SorobanRpc;
  networkPassphrase: string;
  /**
   * The facilitator. It is a signer on every channel and the fee-bump payer. It never authorizes a
   * call: one with a source-account auth entry, which would authorize as the channel, is refused
   * ({@link SourceAccountAuthError}).
   */
  signer: TransactionSigner;
  /** Channel account addresses. Each must list `signer.address` as a signer. */
  channels: readonly string[];
  /**
   * Inclusion fee bid per operation, in stroops: the most a settlement pays for its place in a
   * ledger. The network charges the ledger's own price, however much higher the bid is.
   */
  inclusionFee: number;
  /**
   * Upper bound on the total fee in stroops (resource fee plus inclusion fees). Simulations
   * above it are refused before signing. 0006 measured ~41,000 per settlement and 151,550 for
   * one that also paid a TTL extension.
   */
  maxFeeStroops?: number;
  /**
   * Time bound of a transaction submitted without `maxLedger`, in seconds from build. One with
   * `maxLedger` has no time bound of its own (0073), only a caller's `maxTime`.
   */
  timeoutSeconds?: number;
  /**
   * How long past the time bound to wait for a final answer, in seconds, before reporting
   * `pending` (default 30). For a ledger-bounded transaction the wait runs past the ledger bound's
   * estimated time instead, at 6 s a ledger: about 66 × 6 + 30 = 426 s at 66 ledgers. Only an RPC
   * that stops answering, or a transaction that never shows up, gets this far.
   */
  confirmGraceSeconds?: number;
  /**
   * Longest wait for a caller's `onSigned`, in milliseconds (default 5,000). The wait also ends at
   * the envelope's time bound, or at its ledger bound if that closes before the bound's estimated
   * time. A store that hangs rather than fails then holds a channel for this long, not for the
   * whole bound.
   */
  onSignedTimeoutMs?: number;
  /**
   * Prepare the next queued call on a channel while its transaction is pending (default true).
   * The prepared envelope is sent as soon as the pending one is final, so the simulation is off
   * the critical path. It is rebuilt if the pending one did not use its sequence number.
   */
  pipeline?: boolean;
  /** How often the shared ledger clock polls `getLatestLedger`. */
  pollIntervalMs?: number;
  /** Receives every submitter event, for metrics and logs. Must not throw (errors are ignored). */
  onEvent?: (event: SubmitterEvent) => void;
  /** Injected for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The contract call to submit. It has no operation source, so the channel is its caller. */
export interface ContractCall {
  func: xdr.HostFunction;
  auth: xdr.SorobanAuthorizationEntry[];
}

/** The bounds of a signed envelope: past either one it can no longer land. */
export interface SignedBounds {
  /**
   * The time bound, in Unix seconds: the envelope's `maxTime`. Unset when the call set
   * `maxLedger` without `maxTime`: the envelope then lives until its ledger bound, its
   * authorization's expiry, so it can no longer land exactly when the payload can't.
   */
  maxTime?: number;
  /** The last ledger it may land in (inclusive), when the call set `maxLedger`. */
  maxLedger?: number;
  /**
   * The channel account whose sequence number it uses, so a caller that stores the hash knows
   * which channel it may still occupy (0090).
   */
  channel?: string;
}

export interface SubmitOptions {
  /**
   * Inspects the simulation before anything is signed; throw to abort. Schemes put their
   * balance-change checks here (architecture doc §3.2). Runs again if a pipelined build is
   * rebuilt.
   */
  checkSimulation?: (sim: rpc.Api.SimulateTransactionSuccessResponse) => void | Promise<void>;
  /**
   * Called with each signed envelope's hash before it is first sent, so the caller can store
   * it durably before anything can land (crash recovery, AD-16). The submitter awaits it before
   * every send, a rebuild included: a rebuild produces a new hash and a new call. If it throws or
   * rejects, or has not settled within `onSignedTimeoutMs` or by the transaction's time bound or
   * ledger bound, that envelope is
   * not sent, the channel is freed, and `submit()` rejects with {@link SignedHookError}. If a bound
   * passed while it ran, the result is `expired` and that envelope is not sent.
   *
   * A hash passed here is an attempt: it may or may not have been sent, whatever `submit()` ends
   * with. After a `txBadSeq` the first envelope was sent before the rebuild's hook runs; a hook that
   * timed out may still finish its write after the channel has reused the sequence. An attempt
   * cannot land once its time bound or ledger bound has passed, so the caller can resolve each
   * stored hash with `getTransaction` and the bounds, which `bounds` carries.
   *
   * `innerHash` is the inner transaction's hash. Anyone can wrap that transaction in a fee bump of
   * their own at ten times the fee, and it then lands under another hash; `getTransaction` finds
   * it by the inner hash too, so the caller stores it to check one before calling it dead (0087).
   * This submitter always passes it; optional so a caller's stand-in may leave it out.
   */
  onSigned?: (hash: string, bounds: SignedBounds, innerHash?: string) => void | Promise<void>;
  /**
   * Called once the network accepts the transaction (`PENDING`), before it is final. Must not
   * throw (errors are ignored).
   */
  onSent?: (hash: string) => void;
  /**
   * Latest time, in milliseconds on the submitter's clock, to start sending: a call still waiting
   * for a channel then is refused with {@link QueueTimeoutError}, and a channel's sequence read
   * that keeps failing stops then with its own error (a channel with no entry is still read for
   * `timeoutSeconds`, so it can be retired). Set it from the client's signature expiry, so a
   * payment is not held until it can no longer settle.
   */
  deadline?: number;
  /**
   * Last ledger the transaction may land in (inclusive). Set it from the client's
   * `signatureExpirationLedger`, so the transaction never outlives its authorization (AD-22).
   * The envelope carries it as a ledger bound, and a call with fewer than two ledgers left to
   * land in is refused with {@link LedgerBoundError} before anything is signed. A value that is not a
   * ledger sequence (a positive integer below 2^32 - 1) throws a `RangeError`. It does not bound
   * the wait for a channel: set `deadline` too, or a call can queue past its bound and only then
   * be refused, after a simulation.
   */
  maxLedger?: number;
  /**
   * Latest time it may land, in Unix seconds, carried as the envelope's `maxTime`: for a payload
   * that can't land anywhere after a time of its own (`upto`'s deadline, task 0015), so an
   * envelope that would arrive late is dropped by the network without a fee. With `maxLedger` it
   * is the envelope's only time bound; without, the earlier of it and `timeoutSeconds`. A value
   * that is not a positive integer throws a `RangeError`.
   */
  maxTime?: number;
  /**
   * The most this call's fee may be, in stroops, in place of the pool's own `maxFeeStroops`: for a
   * scheme whose settlement may pay more rent than the pool's default allows (`upto`, task 0015).
   * A simulation above it is refused with {@link FeeLimitError} before anything is signed.
   */
  maxFeeStroops?: number;
}

/** Simulation failed or needs a restore; nothing was signed or sent. */
export class SimulationError extends Error {
  override readonly name = "SimulationError";
}

/**
 * The call carries an auth entry with source-account credentials. It would authorize as the
 * channel, which is the call's source, so the call is refused before a channel is taken.
 */
export class SourceAccountAuthError extends Error {
  override readonly name = "SourceAccountAuthError";
}

/** The caller's `checkSimulation` refused the simulation; nothing was signed or sent. */
export class SimulationCheckError extends Error {
  override readonly name = "SimulationCheckError";
}

/** The simulated fee is above `maxFeeStroops`; nothing was signed or sent. */
export class FeeLimitError extends Error {
  override readonly name = "FeeLimitError";
}

/**
 * Fewer than two ledgers are left before the call's `maxLedger`, so no new envelope was signed.
 * An earlier one for the same call may exist: one prepared ahead and dropped (never sent), or one
 * sent and refused with `txBadSeq` before the rebuild ({@link attemptsOf} lists the sent ones).
 */
export class LedgerBoundError extends Error {
  override readonly name = "LedgerBoundError";
}

/**
 * The caller's `onSigned` threw, rejected, or did not finish within `onSignedTimeoutMs` or by the
 * time bound or ledger bound; the envelope it was given was not sent. After a `txBadSeq` rebuild an
 * earlier envelope for the same call was sent ({@link attemptsOf} lists them).
 */
export class SignedHookError extends Error {
  override readonly name = "SignedHookError";
}

/**
 * The signer failed on the transaction or on the fee bump; that envelope was not sent. After a
 * `txBadSeq` rebuild an earlier envelope for the same call was sent ({@link attemptsOf} lists them).
 */
export class SigningError extends Error {
  override readonly name = "SigningError";
  constructor(
    readonly stage: "transaction" | "fee-bump",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A submission's outcome before its attempts are attached. */
type Outcome = Omit<SubmitResult, "attempts">;

/**
 * The attempts of a submission that `submit()` rejected with `error`, so the caller can tell
 * whether anything may have reached the network (see `onSigned`). `submit()` puts them on the
 * error it rejects with, its own or one it rethrows, as `attempts`; this reads that property.
 * Empty when nothing was signed for it, or when the error has no `attempts`.
 */
export function attemptsOf(error: unknown): Attempt[] {
  return (error as { attempts?: Attempt[] } | null)?.attempts ?? [];
}

const BAD_SEQ = new Set(["txBadSeq"]);

/**
 * Ledgers kept in hand beyond the earliest one a call can land in. Signing, `onSigned` and the
 * send take time; a call down to its last ledger is refused rather than sent to miss it.
 */
const SPARE_LEDGERS = 1;

/** A ledger's close time, rounded up from the 5.0–5.8 s measured on testnet and mainnet (0043). */
const LEDGER_SECONDS_ESTIMATE = 6;

/**
 * How many ledgers past `maxLedger` a `NOT_FOUND` must be read to decide. stellar-rpc reads the
 * transaction and then the ledger range with no snapshot, so an answer can name ledgers that closed
 * after its read of the transaction. Three ledgers take about 15 s and an answer at most 10 s:
 * `FallbackRpc`'s timeout, the facilitator's `UPSTREAM_TIMEOUT_MS`. Keep this above that timeout.
 * A node catching up closes ledgers faster, so there the race stays (0088).
 */
export const NOT_FOUND_MARGIN_LEDGERS = 3;

/** The same margin past `maxTime`, at 5 s a ledger: the stall it needs is what the timeout rules out. */
export const NOT_FOUND_MARGIN_SECONDS = NOT_FOUND_MARGIN_LEDGERS * 5;

/** A signed envelope, ready to send. */
interface Prepared {
  bump: Transaction | FeeBumpTransaction;
  hash: string;
  /** The inner transaction's hash: a fee bump someone else wraps it in carries the same (0087). */
  innerHash: string;
  txSequence: bigint;
  /** The time bound; unset when `maxLedger` alone bounds the envelope. */
  maxTime?: number;
  /** The latest ledger the simulation saw: fresh, unlike the clock after an idle stretch. */
  simLedger: number;
  /** The caller's `maxLedger`: the last ledger the envelope may land in. */
  maxLedger?: number;
}

/** One submission's hold on its channel. */
interface Hold {
  /** The channel went to the next holder early; this submission must not release it. */
  handedOver: boolean;
  /** The previous holder's transaction is final (or there was none). */
  previousSettled: boolean;
  /** The channel was taken out of the pool; it must not be released. */
  retired: boolean;
  /** Settles the next holder's wait once this submission's transaction is final. */
  finish?: () => void;
  /** The confirmation still running after a `pending` result. */
  late?: Promise<unknown>;
  /** Every envelope given to `onSigned` or sent, in order. */
  attempts: Attempt[];
}

/**
 * Submits Soroban contract calls through a pool of channel accounts, one transaction in flight
 * per channel, in the "delegated-bump" shape:
 *
 * - tx source: a channel, also the call's caller, since the operation has no source of its own;
 * - the facilitator signs for the channel, because it is a signer on it;
 * - wrapped in a fee bump the facilitator pays, so channels hold only their reserve, and the fee
 *   account needs only the low threshold.
 *
 * Sequence rule: a channel's cached sequence number is advanced only when its transaction is
 * final, and dropped (re-read before next use) only when the network says it is wrong. It is
 * never re-read while a transaction may still be pending, even if status checks fail.
 *
 * Pipelining: once a channel's transaction is accepted and calls are queued, the channel goes to
 * the next one, which prepares its envelope for the following sequence number but sends only
 * after the pending transaction is final and used that number. A channel returns to the pool
 * only when every transaction on it is final.
 *
 * Every wait is bounded: `submit()` returns by the time bound plus `confirmGraceSeconds` even
 * when the RPC stops answering, with `pending` if the outcome is still unknown. An envelope
 * bounded by `maxLedger` alone has no time bound; its waits end at about when that ledger closes
 * (ledgers left × 6 s) instead.
 */
export class SettlementSubmitter {
  readonly pool: ChannelPool;
  private readonly clock: LedgerClock;
  private readonly rpc: SorobanRpc;
  private readonly signer: TransactionSigner;
  private readonly passphrase: string;
  private readonly inclusionFee: number;
  private readonly maxFee: bigint;
  private readonly timeoutSeconds: number;
  private readonly confirmGraceSeconds: number;
  private readonly onSignedTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pipeline: boolean;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onEvent?: (event: SubmitterEvent) => void;
  private readonly statsCollector = new SubmitterStats();
  /** Set by `close()`: no new envelope is signed for the hook or sent from then on. */
  private closing = false;
  private stopWaiting!: () => void;
  /** Settles when `close()` starts, ending every wait for a channel, a ledger or a read retry. */
  private readonly closed = new Promise<void>((resolve) => (this.stopWaiting = resolve));
  /** Every `submit()` under way, so `close()` can wait for them. */
  private readonly inFlight = new Set<Promise<SubmitResult>>();

  constructor(opts: SubmitterOptions) {
    this.rpc = opts.rpc;
    this.signer = opts.signer;
    this.passphrase = opts.networkPassphrase;
    for (const c of opts.channels)
      if (!StrKey.isValidEd25519PublicKey(c)) throw new Error(`invalid channel address ${c}`);
    this.pool = new ChannelPool(opts.channels);
    if (opts.channels.includes(opts.signer.address))
      throw new Error("the facilitator account cannot also be a channel");
    this.inclusionFee = opts.inclusionFee;
    this.maxFee = BigInt(opts.maxFeeStroops ?? 250_000);
    this.timeoutSeconds = opts.timeoutSeconds ?? 60;
    this.confirmGraceSeconds = opts.confirmGraceSeconds ?? 30;
    this.onSignedTimeoutMs = opts.onSignedTimeoutMs ?? 5_000;
    if (!(this.onSignedTimeoutMs > 0)) throw new Error("onSignedTimeoutMs must be above 0");
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.pipeline = opts.pipeline ?? true;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clock = new LedgerClock(this.rpc, this.pollIntervalMs, this.sleep, this.now);
    this.onEvent = opts.onEvent;
  }

  /** Waits for a free channel, then builds, simulates, signs, sends and confirms `call`. */
  submit(call: ContractCall, opts: SubmitOptions = {}): Promise<SubmitResult> {
    if (this.closing) {
      const error = new ShutdownError("the submitter is closed");
      this.refused(undefined, error);
      return Promise.reject(error);
    }
    const submission = this.submitNow(call, opts);
    this.inFlight.add(submission);
    const forget = () => void this.inFlight.delete(submission);
    submission.then(forget, forget);
    return submission;
  }

  /**
   * Keeps the channel at `address` from every call until `until` settles (0090): while a
   * transaction another process sent on it may still land, a send here would only get `txBadSeq`.
   * A free channel leaves the pool at once, one in use when its call lets it go. Calls queue for
   * the other channels meanwhile, as when all are busy, and the channel's sequence number is read
   * again before its next use.
   */
  hold(address: string, until: Promise<unknown>): void {
    this.pool.hold(address, until);
  }

  /**
   * Stops the submitter for a shutdown (0025): every call that has given nothing to `onSigned`
   * and sent nothing fails with {@link ShutdownError}, whether it waits for a channel, waits
   * behind the channel's pending transaction, retries a sequence read or is about to sign, and so
   * does every later `submit()`. Calls past `onSigned` run on. Resolves once every `submit()` under
   * way has returned: by its time bound, or its ledger bound's estimated time at 6 s a ledger, plus
   * `confirmGraceSeconds` at the latest (about 426 s at 66 ledgers, 750 s at 120). A confirmation
   * still running after a `pending` result is not waited for.
   */
  async close(): Promise<void> {
    this.closing = true;
    this.stopWaiting();
    this.pool.close();
    await Promise.allSettled([...this.inFlight]);
  }

  private async submitNow(call: ContractCall, opts: SubmitOptions): Promise<SubmitResult> {
    const { maxLedger } = opts;
    // A NaN would silently turn the guard off; the envelope's bound (maxLedger + 1) is a uint32.
    if (
      maxLedger !== undefined &&
      !(Number.isInteger(maxLedger) && maxLedger > 0 && maxLedger < 2 ** 32 - 1)
    )
      throw new RangeError(`maxLedger must be a ledger sequence, got ${maxLedger}`);
    if (opts.maxTime !== undefined && !(Number.isSafeInteger(opts.maxTime) && opts.maxTime > 0))
      throw new RangeError(`maxTime must be Unix seconds, got ${opts.maxTime}`);
    if (call.auth.some((entry) => entry.credentials.type === "sorobanCredentialsSourceAccount")) {
      const error = new SourceAccountAuthError(
        "an auth entry has source-account credentials, which would authorize as the channel",
      );
      this.refused(undefined, error);
      throw error;
    }
    const start = this.now();
    let channel: Channel;
    try {
      channel = await this.acquire(opts.deadline);
    } catch (error) {
      this.refused(undefined, error);
      throw error;
    }
    const acquired = this.now();
    const previous = channel.pending;
    channel.pending = undefined;
    const hold: Hold = {
      handedOver: false,
      previousSettled: !previous,
      retired: false,
      attempts: [],
    };
    try {
      const outcome = await this.submitOn(channel, call, opts, previous, hold);
      const result = { ...outcome, attempts: [...hold.attempts] };
      this.emit({
        type: "final",
        result,
        queuedMs: acquired - start,
        totalMs: this.now() - start,
      });
      return result;
    } catch (error) {
      if (typeof error === "object" && error !== null)
        (error as { attempts?: Attempt[] }).attempts = [...hold.attempts];
      this.refused(channel.address, error);
      throw error;
    } finally {
      this.letGo(channel, previous, hold);
    }
  }

  /** Counters since construction, plus the pool's current load. */
  stats(): SubmitterStatsSnapshot {
    return this.statsCollector.snapshot({
      channels: this.pool.size,
      busy: this.pool.busy,
      queued: this.pool.queued,
    });
  }

  private emit(event: SubmitterEvent): void {
    this.statsCollector.record(event);
    try {
      this.onEvent?.(event);
    } catch {
      // A broken listener must not break settlement.
    }
  }

  private refused(channel: string | undefined, error: unknown): void {
    this.emit({
      type: "refused",
      channel,
      reason: refusalReason(error),
      message: error instanceof Error ? error.message : String(error),
    });
  }

  /** A free channel, or the next one released; refused once `deadline` passes. */
  private acquire(deadline: number | undefined): Promise<Channel> {
    if (deadline === undefined) return this.pool.acquire();
    let waiting = true;
    return this.pool
      .acquire(async () => {
        while (waiting && this.now() < deadline)
          await this.clock.next(this.clock.current, deadline);
      })
      .finally(() => (waiting = false));
  }

  /**
   * Returns the channel to the pool once nothing on it can still land: after the previous
   * holder's transaction and this one's (if it was reported `pending`) are final. Until then the
   * channel stays out of the pool, so its sequence number cannot be reused.
   */
  private letGo(channel: Channel, previous: Channel["pending"], hold: Hold): void {
    const outstanding = [hold.previousSettled ? undefined : previous?.final, hold.late].filter(
      (p) => p !== undefined,
    );
    const done = () => {
      hold.finish?.();
      if (!hold.handedOver && !hold.retired) this.pool.release(channel);
    };
    if (outstanding.length === 0) done();
    else void Promise.all(outstanding).then(done);
  }

  private async submitOn(
    channel: Channel,
    call: ContractCall,
    opts: SubmitOptions,
    previous: Channel["pending"],
    hold: Hold,
  ): Promise<Outcome> {
    let prepared: Prepared | undefined;
    if (previous) {
      // Prepare against the sequence the pending transaction uses, then wait for it: until it is
      // final, or until its holder reports it `pending` (or the caller's deadline) at the latest.
      prepared = await this.prepare(channel.address, previous.sequence, call, opts);
      const waitUntil = Math.min(previous.dueAt, opts.deadline ?? Infinity);
      const settled = await this.settlesBy(previous.final, waitUntil, true);
      // The envelope prepared ahead was never given to `onSigned`.
      if (this.closing) throw new ShutdownError("the submitter closed while the call waited");
      if (!settled)
        throw new QueueTimeoutError("the channel's previous transaction is not final yet");
      hold.previousSettled = true;
      const used = channel.sequence === previous.sequence && !this.expiresSoon(prepared);
      this.emit({ type: "prepared-ahead", channel: channel.address, used });
      // A rebuild's simulation can only see a later ledger, so it would be refused too.
      if (this.tooCloseToBound(prepared.maxLedger, this.clock.current))
        throw new LedgerBoundError(
          `ledger ${this.clock.current + 1} leaves too few ledgers before the call's maxLedger ${prepared.maxLedger}`,
        );
      if (!used) prepared = undefined;
    }
    for (let resynced = false; ; resynced = true) {
      if (!prepared) {
        channel.sequence ??= await this.readSequence(channel, hold, opts.deadline);
        prepared = await this.prepare(channel.address, channel.sequence, call, opts);
      }
      const result = await this.sendAndConfirm(channel, prepared, opts, hold);
      // The channel's number was used already: nothing was applied, so rebuild once with the next.
      const badSeq = result.status === "rejected" && BAD_SEQ.has(result.errorCode ?? "");
      if (!badSeq || resynced) return result;
      prepared = undefined;
    }
  }

  /**
   * Whether `p` settles before `deadlineMs`, waiting on the ledger clock so the wait is bounded.
   * With `untilClose`, `close()` ends the wait too: only a call that sent nothing waits that way,
   * never a confirmation, which runs on through a shutdown.
   */
  private async settlesBy(
    p: Promise<unknown>,
    deadlineMs: number,
    untilClose = false,
  ): Promise<boolean> {
    let settled = false;
    const tracked = p.then(() => (settled = true));
    const stopped = () => untilClose && this.closing;
    await Promise.race([
      tracked,
      ...(untilClose ? [this.closed] : []),
      (async () => {
        while (!settled && !stopped() && this.now() < deadlineMs)
          await this.clock.next(this.clock.current, deadlineMs);
      })(),
    ]);
    return settled;
  }

  /**
   * Reads a channel's sequence number, retrying once per new ledger for up to `timeoutSeconds`.
   * Nothing that may land has been sent, so retrying is safe. Under load the public RPC fails some reads
   * of existing channels with 502 or a JSON-RPC error (0007 step 7, measured in 0051). Only a
   * channel the RPC still has no entry for after that is taken out of the pool, so later calls
   * don't draw it; a failed read keeps the channel.
   *
   * Failed reads stop at the caller's `deadline` too, with the last read's error, and the channel
   * goes back to the pool (0056): past it the caller refuses the send, so retrying only holds the
   * channel. The check runs again after each wait, so no read starts past the window; the wait's
   * own ledger poll can still overrun it by one RPC call. Once the RPC has answered "no entry", the
   * read keeps its whole window instead, so a missing channel is still retired: the facilitator's
   * deadline is shorter than `timeoutSeconds`, and nobody can use a missing channel meanwhile.
   */
  private async readSequence(
    channel: Channel,
    hold: Hold,
    deadline: number | undefined,
  ): Promise<bigint> {
    const giveUpAt = this.now() + this.timeoutSeconds * 1000;
    // A NaN deadline would never be reached and failed reads would retry forever: ignore it.
    const callerStop = deadline !== undefined && Number.isFinite(deadline) ? deadline : Infinity;
    let noEntry = false;
    for (;;) {
      let account: xdr.AccountEntry | undefined;
      let failure: unknown;
      try {
        account = await readAccountEntry(this.rpc, channel.address);
      } catch (error) {
        failure = error;
      }
      if (account) return account.seqNum;
      // No entry and no failure: the RPC answered that the channel does not exist.
      const missing = failure === undefined;
      noEntry ||= missing;
      const error = missing ? new Error(`Account not found: ${channel.address}`) : failure;
      const message = error instanceof Error ? error.message : String(error);
      const stopAt = noEntry ? giveUpAt : Math.min(giveUpAt, callerStop);
      const giveUp = () => {
        if (missing) {
          this.pool.retire(channel);
          hold.retired = true;
          this.emit({ type: "channel-quarantined", channel: channel.address, reason: message });
        }
        return error;
      };
      if (this.now() >= stopAt) throw giveUp();
      if (this.closing) throw new ShutdownError("the submitter closed while a read was retried");
      this.emit({ type: "read-retry", channel: channel.address, message });
      await Promise.race([this.clock.following(stopAt), this.closed]);
      // The wait can end on its deadline: give up with this read's error rather than read again.
      if (this.now() >= stopAt) throw giveUp();
    }
  }

  /**
   * Less than half the time bound left, or too few ledgers left before its ledger bound: too
   * close to expiry to send a prepared envelope.
   */
  private expiresSoon(prepared: Prepared): boolean {
    // `current` is fresh here: the previous holder's confirmation was polling the clock until its
    // transaction was final. A ledger closed since then can still slip through; its send gets
    // txTooLate and is reported `expired`.
    if (this.tooCloseToBound(prepared.maxLedger, this.clock.current)) return true;
    if (prepared.maxTime === undefined) return false;
    return Math.floor(this.now() / 1000) + this.timeoutSeconds / 2 > prepared.maxTime;
  }

  /**
   * The envelope's time bound in Unix seconds, or, for one bounded by `maxLedger` alone, about
   * when that ledger closes. Never a reason to call it expired: it bounds the waits, how long
   * `submit()` waits before it answers `pending`, a resend's wait and a queued call's wait on the
   * channel. Ledgers slower than the estimate end those waits before the envelope's real bound.
   * Counted from the newer of the clock and the simulation's ledger: the clock polls only while
   * someone waits, so on a fresh or idle submitter it reads 0 or an old ledger.
   */
  private timeBound({ maxTime, maxLedger, simLedger }: Prepared): number {
    if (maxLedger === undefined) return maxTime!;
    const left = Math.max(0, maxLedger - Math.max(this.clock.current, simLedger));
    const ledgerAt = Math.floor(this.now() / 1000) + left * LEDGER_SECONDS_ESTIMATE;
    return maxTime === undefined ? ledgerAt : Math.min(maxTime, ledgerAt);
  }

  /** Whether a call bounded by `maxLedger` has too few ledgers left after `latest` to start. */
  private tooCloseToBound(maxLedger: number | undefined, latest: number): boolean {
    return maxLedger !== undefined && latest + SPARE_LEDGERS >= maxLedger;
  }

  /** Whether a transaction bounded by `maxLedger` can no longer land after `latest` closed. */
  private pastLedgerBound(maxLedger: number | undefined, latest: number): boolean {
    return maxLedger !== undefined && latest >= maxLedger;
  }

  /** Builds, simulates, checks and signs `call` for the sequence after `sequence`. */
  private async prepare(
    source: string,
    sequence: bigint,
    call: ContractCall,
    opts: SubmitOptions,
  ): Promise<Prepared> {
    const fee = this.inclusionFee;
    const { maxLedger } = opts;
    // A ledger bound is the authorization's expiry: no time bound of ours may end the envelope
    // before it, or a payload that can still land elsewhere would be reported `expired` (0073
    // decision 1). A caller's `maxTime` may: past it the payload can't land anywhere.
    const timeout = Math.floor(this.now() / 1000) + this.timeoutSeconds;
    const maxTime =
      maxLedger !== undefined
        ? opts.maxTime
        : opts.maxTime === undefined
          ? timeout
          : Math.min(opts.maxTime, timeout);
    const build = (bid: number) =>
      new TransactionBuilder(new Account(source, sequence.toString()), {
        fee: String(bid),
        networkPassphrase: this.passphrase,
        // A maxTime of 0 is no time bound.
        timebounds: { minTime: 0, maxTime: maxTime ?? 0 },
        // A ledger bound's maxLedger is exclusive; ours is the last ledger it may land in.
        ...(maxLedger !== undefined && {
          ledgerbounds: { minLedger: 0, maxLedger: maxLedger + 1 },
        }),
      })
        .addOperation(Operation.invokeHostFunction(call))
        .build();
    const draft = build(fee);
    const txSequence = BigInt(draft.sequence);

    // Enforce auth, so a call missing a signed entry fails here, not on chain with the fee paid.
    const sim = await this.rpc.simulateTransaction(draft, undefined, "enforce");
    if (rpc.Api.isSimulationError(sim)) {
      // Past the bound an entry signed to it has expired, and the host refuses it: that is the
      // bound, not the call. Checked on the ledger the simulation saw, so no read is added
      // (0015, review of #391).
      if (this.tooCloseToBound(maxLedger, sim.latestLedger))
        throw new LedgerBoundError(
          `ledger ${sim.latestLedger + 1} leaves too few ledgers before the call's maxLedger ${maxLedger}; the simulation failed: ${sim.error}`,
        );
      throw new SimulationError(sim.error);
    }
    if (rpc.Api.isSimulationRestore(sim))
      throw new SimulationError("archived entries need a restore before this call");
    if (!rpc.Api.isSimulationSuccess(sim))
      throw new SimulationError("unexpected simulation response");
    // The earliest it can land is the ledger after the one the simulation saw.
    if (this.tooCloseToBound(maxLedger, sim.latestLedger))
      throw new LedgerBoundError(
        `ledger ${sim.latestLedger + 1} leaves too few ledgers before the call's maxLedger ${maxLedger}`,
      );
    try {
      await opts.checkSimulation?.(sim);
    } catch (error) {
      throw new SimulationCheckError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    // Under a fee bump only the bump's fee is charged (CAP-15): the resource fee plus the bid
    // for the inner operation and for the bump itself.
    const resource = BigInt(sim.minResourceFee);
    const total = resource + 2n * BigInt(fee);
    const limit = opts.maxFeeStroops === undefined ? this.maxFee : BigInt(opts.maxFeeStroops);
    if (total > limit)
      throw new FeeLimitError(`fee ${total} stroops is above the limit of ${limit}`);

    const inner = await this.sign(rpc.assembleTransaction(draft, sim).build(), "transaction");
    if (!(inner instanceof Transaction)) throw new Error("signer returned a fee bump");
    const bump = await this.sign(
      TransactionBuilder.buildFeeBumpTransaction(
        this.signer.address,
        String(fee),
        inner,
        this.passphrase,
      ),
      "fee-bump",
    );
    return {
      bump,
      hash: Buffer.from(bump.hash()).toString("hex"),
      innerHash: Buffer.from(inner.hash()).toString("hex"),
      txSequence,
      maxTime,
      maxLedger,
      simLedger: sim.latestLedger,
    };
  }

  private async sendAndConfirm(
    channel: Channel,
    prepared: Prepared,
    opts: SubmitOptions,
    hold: Hold,
  ): Promise<Outcome> {
    // The last point where nothing of this envelope is stored or sent; a `txBadSeq` rebuild comes
    // here too, so a closing submitter sends no new envelope.
    if (this.closing)
      throw new ShutdownError("the submitter closed before the envelope was signed");
    const { bump, hash, innerHash, txSequence, maxTime, maxLedger } = prepared;
    // Fixed once: a clock stalled by an RPC outage must not push the waits on.
    const boundAt = this.timeBound(prepared);
    const base = { channel: channel.address };
    const tried: Attempt = { hash, sent: "no" };
    hold.attempts.push(tried);
    // `current` may lag the network; a send it lets through past the ledger bound gets txTooLate,
    // which is reported as `expired` below.
    const pastBounds = () =>
      (maxTime !== undefined && Math.floor(this.now() / 1000) > maxTime) ||
      this.pastLedgerBound(maxLedger, this.clock.current);
    // Nothing is sent until the caller has the hash: a store write that fails must stop the send.
    if (opts.onSigned) {
      await this.awaitSigned(
        opts.onSigned,
        hash,
        innerHash,
        maxTime,
        maxLedger,
        boundAt,
        channel.address,
      );
      // The write took time: an envelope already past a bound can only get txTooLate.
      if (pastBounds()) return { ...base, status: "expired", hash };
    }

    // Send. Resending the same signed envelope is always safe: it has the same hash, so the
    // network answers DUPLICATE or applies it once. TRY_AGAIN_LATER means that RPC did not take
    // it now. A send that some RPC failed, or hasn't answered yet, is uncertain: the network may
    // have taken it without our seeing the reply. From then on another RPC's answer proves nothing:
    // a refusal may follow an applied attempt, and a node answers TRY_AGAIN_LATER for ten ledgers
    // to an envelope that already landed. Only the hash can tell.
    let uncertain = false;
    let accepted = false;
    let answeredBy: string | undefined;
    for (let attempt = 1; ; attempt++) {
      let sent: Awaited<ReturnType<SorobanRpc["sendTransaction"]>> | undefined;
      try {
        sent = await this.rpc.sendTransaction(bump, answeredBy);
        answeredBy = sent.endpoint;
      } catch {
        // No RPC answered: uncertain, below.
      }
      if (!sent || sent.uncertain) {
        uncertain = true;
        if (tried.sent === "no") tried.sent = "unknown";
      }
      if (sent && sent.status !== "TRY_AGAIN_LATER") tried.sent = "yes";
      if (sent?.status === "PENDING" || sent?.status === "DUPLICATE") {
        accepted = true;
        this.emit({ type: "sent", channel: channel.address, hash, attempts: attempt });
        break;
      }
      if (sent && uncertain) break; // it may have landed; confirm by hash
      if (sent?.status === "ERROR") {
        const errorCode = resultCode(sent.errorResult);
        // A bound passed before the send (signing and onSigned take time); nothing was applied.
        if (errorCode === "txTooLate") return { ...base, status: "expired", hash, errorCode };
        if (errorCode === undefined || !BAD_SEQ.has(errorCode))
          return { ...base, status: "rejected", hash, errorCode };
        // The envelope's number follows the last one the channel is known to have used, so it is
        // never too high: either the number was used already, or the RPC hasn't seen the channel's
        // last transaction yet. The account tells which. In the second case the envelope is good,
        // and it is sent again below.
        const accountSequence = await this.readSequence(channel, hold, opts.deadline);
        if (accountSequence >= txSequence) {
          channel.sequence = accountSequence;
          this.emit({
            type: "sequence-resync",
            channel: channel.address,
            hash,
            rpc: answeredBy,
            sequence: txSequence,
            accountSequence,
          });
          return { ...base, status: "rejected", hash, errorCode };
        }
      }
      if (pastBounds()) {
        if (uncertain) break;
        return { ...base, status: "expired", hash };
      }
      this.emit({
        type: "send-retry",
        channel: channel.address,
        hash,
        reason: sent?.status === "TRY_AGAIN_LATER" ? "try-again-later" : "send-error",
      });
      await this.clock.following((boundAt + 1) * 1000);
      if (pastBounds()) {
        // A bound passed during the wait: a resend can only be txTooLate.
        if (uncertain) break;
        return { ...base, status: "expired", hash };
      }
      // A ledger bound, its estimated time (6 s a ledger) gone with no ledger seen past it:
      // the RPC isn't answering, or ledgers run slower than the estimate. Stop resending either
      // way, so a down RPC can't keep the loop going, with ledgers left (0073 decision 11); an
      // envelope the network never took then ends `expired` past its bound's margin (0088).
      // Confirm by hash; `submit()` answers `pending` at `dueAt`.
      if (maxLedger !== undefined && Math.floor(this.now() / 1000) > boundAt) break;
    }
    if (accepted) callSafely(opts.onSent, hash);
    const dueAt = (boundAt + this.confirmGraceSeconds) * 1000;
    // A channel under a hold (0090) goes back through release(), which keeps it until the hold ends.
    if (accepted && this.pipeline && this.pool.queued > 0 && !this.pool.isHeld(channel)) {
      const final = new Promise<void>((resolve) => (hold.finish = resolve));
      channel.pending = { sequence: txSequence, final, dueAt };
      this.pool.handOver(channel);
      hold.handedOver = true;
    }

    // Confirm by hash, but report `pending` if there is no answer by the time bound plus grace.
    // The confirmation keeps running, and the channel is let go only when it is final.
    const confirmation = this.confirm(channel, prepared, tried, answeredBy);
    if (await this.settlesBy(confirmation, dueAt)) return confirmation;
    hold.late = confirmation.then((result) => {
      // A `pending` from `confirm()` ended nothing: a sweep finishes that record (0088).
      if (result.status === "pending") return;
      this.emit({ type: "resolved", result: { ...result, attempts: [...hold.attempts] } });
    });
    return { ...base, status: "pending", hash };
  }

  /**
   * Awaits the caller's `onSigned`, but not past `onSignedTimeoutMs` or the envelope's time bound
   * or ledger bound: a store write that never settles must not hold the channel. Timers, not the
   * ledger clock, until the write has run for a poll interval, so a quick write costs no
   * `getLatestLedger` poll.
   */
  private async awaitSigned(
    onSigned: NonNullable<SubmitOptions["onSigned"]>,
    hash: string,
    innerHash: string,
    maxTime: number | undefined,
    maxLedger: number | undefined,
    boundAt: number,
    channel: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const toTimeBound = maxTime === undefined ? Infinity : Math.max(0, maxTime * 1000 - this.now());
    const timedOut = new Promise<"timeout" | "time-bound">((resolve) => {
      timer =
        this.onSignedTimeoutMs < toTimeBound
          ? setTimeout(() => resolve("timeout"), this.onSignedTimeoutMs)
          : setTimeout(() => resolve("time-bound"), toTimeBound);
    });
    // The ledger bound can come long before the time bound (a few ledgers against 60 s), and is
    // the only bound when the call set `maxLedger`.
    const pastLedger = new Promise<"ledger-bound">((resolve) => {
      if (maxLedger === undefined) return;
      watchTimer = setTimeout(async () => {
        const deadlineMs = boundAt * 1000;
        let seen = await this.clock.following(deadlineMs);
        while (!settled && !this.pastLedgerBound(maxLedger, seen) && this.now() < deadlineMs)
          seen = await this.clock.next(seen, deadlineMs);
        if (this.pastLedgerBound(maxLedger, seen)) resolve("ledger-bound");
      }, this.pollIntervalMs);
    });
    try {
      const bounds: SignedBounds = {
        ...(maxTime !== undefined && { maxTime }),
        ...(maxLedger !== undefined && { maxLedger }),
        channel,
      };
      const written = Promise.resolve().then(() => onSigned(hash, bounds, innerHash)); // a synchronous throw too
      const outcome = await Promise.race([written, timedOut, pastLedger]).catch(
        (error: unknown) => {
          throw new SignedHookError(
            `onSigned failed, so ${hash} was not sent: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        },
      );
      if (outcome === "timeout")
        throw new SignedHookError(
          `onSigned did not finish in ${this.onSignedTimeoutMs} ms, so ${hash} was not sent`,
        );
      if (outcome === "time-bound")
        throw new SignedHookError(
          `onSigned did not finish by the time bound, so ${hash} was not sent`,
        );
      if (outcome === "ledger-bound")
        throw new SignedHookError(
          `onSigned did not finish by the ledger bound ${maxLedger}, so ${hash} was not sent`,
        );
    } finally {
      settled = true;
      clearTimeout(timer);
      clearTimeout(watchTimer);
    }
  }

  /**
   * Sends the same envelope again, starting with the RPC that follows `answeredBy`, and returns the
   * one that answered. It applies at most once. The answer decides nothing: a `txBadSeq` can mean
   * that an earlier send landed, so only the hash tells.
   */
  private async resend(
    channel: Channel,
    { bump, hash }: Prepared,
    answeredBy: string | undefined,
  ): Promise<string | undefined> {
    this.emit({ type: "send-retry", channel: channel.address, hash, reason: "not-found" });
    try {
      const { endpoint } = await this.rpc.sendTransaction(bump, answeredBy);
      return endpoint;
    } catch {
      // As uncertain as any failed send; the next status check asks by hash.
      return answeredBy;
    }
  }

  /**
   * One status check per new ledger until the transaction is final or provably never will be. A
   * ledger without it may mean that the RPC lost it, so it is sent again through the next one.
   */
  private async confirm(
    channel: Channel,
    prepared: Prepared,
    tried: Attempt,
    answeredBy: string | undefined,
  ): Promise<Outcome> {
    const { hash, innerHash, txSequence, maxTime, maxLedger, simLedger } = prepared;
    const base = { channel: channel.address };
    // The clock's ledger is old when nobody waited lately; the simulation's was read just now.
    const sentAtLedger = Math.max(this.clock.current, simLedger);
    let seen = this.clock.current;
    for (;;) {
      seen = await this.clock.next(seen);
      let res: rpc.Api.GetTransactionResponse;
      try {
        res = await this.rpc.getTransaction(hash);
      } catch {
        continue; // The transaction may still land; keep the sequence number and retry.
      }
      if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        if (!cannotLand(res, { maxTime, maxLedger })) {
          const pastBound =
            (maxTime !== undefined && res.latestLedgerCloseTime > maxTime) ||
            this.pastLedgerBound(maxLedger, res.latestLedger);
          // The caller records an envelope no RPC took as dead, so that one must not go out again.
          if (tried.sent !== "no" && res.latestLedger > sentAtLedger && !pastBound)
            answeredBy = await this.resend(channel, prepared, answeredBy);
          continue;
        }
        // It can no longer be applied, but a node whose history starts after the envelope was
        // built can't tell whether it did. Reconciliation finishes the record (0088).
        if (res.oldestLedger > simLedger) {
          channel.sequence = undefined;
          return { ...base, status: "pending", hash };
        }
        // Our envelope never landed, but someone else's fee bump of the same inner transaction
        // may have (0087): one more read, by the inner hash, before calling it expired.
        let rewrapped: rpc.Api.GetTransactionResponse;
        try {
          rewrapped = await this.rpc.getTransaction(innerHash);
        } catch {
          continue; // Unread, so not yet expired: both reads again on the next ledger.
        }
        if (rewrapped.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
          channel.sequence = txSequence;
          return { ...base, ...rewrappedOutcome(rewrapped, hash, this.passphrase) };
        }
        // The same rules as for ours: a node behind the bound may not have seen theirs land, and
        // one whose history starts after the envelope was built can't tell (0088). `FallbackRpc`
        // may send this read to another node than the first.
        if (rewrapped.oldestLedger > simLedger) {
          channel.sequence = undefined;
          return { ...base, status: "pending", hash };
        }
        if (!cannotLand(rewrapped, { maxTime, maxLedger })) continue;
        // Neither is found. If the channel's number is used all the same, a transaction we don't know
        // of used it.
        let account: xdr.AccountEntry | undefined;
        try {
          account = await readAccountEntry(this.rpc, channel.address);
        } catch {
          continue; // Unread: all three reads again on the next ledger.
        }
        channel.sequence = account?.seqNum;
        if (account && account.seqNum >= txSequence)
          this.emit({
            type: "sequence-resync",
            channel: channel.address,
            hash,
            sequence: txSequence,
            accountSequence: account.seqNum,
          });
        return { ...base, status: "expired", hash };
      }
      channel.sequence = txSequence;
      return { ...base, ...landedOutcome(res, hash) };
    }
  }

  private async sign(
    tx: Transaction | FeeBumpTransaction,
    stage: SigningError["stage"],
  ): Promise<Transaction | FeeBumpTransaction> {
    let signedTxXdr: string;
    try {
      ({ signedTxXdr } = await this.signer.signTransaction(tx.toXDR(), {
        networkPassphrase: this.passphrase,
      }));
    } catch (error) {
      throw new SigningError(stage, error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    return TransactionBuilder.fromXDR(signedTxXdr, this.passphrase);
  }
}

/**
 * Whether a `NOT_FOUND` answer is past the last ledger the transaction could land in, by a margin
 * past either bound: {@link NOT_FOUND_MARGIN_LEDGERS} past `maxLedger`, or
 * {@link NOT_FOUND_MARGIN_SECONDS} of close time past `maxTime`, since a read closer to it may miss
 * one that landed in the bound's last ledger. Says nothing of a node without the history.
 */
export function cannotLand(
  res: Pick<rpc.Api.GetMissingTransactionResponse, "latestLedger" | "latestLedgerCloseTime">,
  { maxTime, maxLedger }: SignedBounds,
): boolean {
  return (
    (maxTime !== undefined && res.latestLedgerCloseTime > maxTime + NOT_FOUND_MARGIN_SECONDS) ||
    (maxLedger !== undefined && res.latestLedger >= maxLedger + NOT_FOUND_MARGIN_LEDGERS)
  );
}

/** The outcome of our fee bump `hash` in a ledger. */
export function landedOutcome(
  res: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse,
  hash: string,
): Omit<Outcome, "channel"> {
  const found = { hash, ledger: res.ledger, feeCharged: res.resultXdr.feeCharged };
  if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: "success", ...found };
  return {
    status: "failed",
    ...found,
    errorCode: resultCode(res.resultXdr),
    failure: failureCause(res),
  };
}

/**
 * The outcome of a transaction found by our inner hash after our fee bump `hash` was not (0087).
 * The envelope that landed is someone else's fee bump of our inner transaction, whose fee account
 * paid, so ours was charged nothing, or the inner transaction sent bare, whose fee the channel
 * paid. Its hash is the one that landed. One with our own hash (a read that raced the landing)
 * is our own landing.
 */
export function rewrappedOutcome(
  res: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse,
  hash: string,
  passphrase: string,
): Omit<Outcome, "channel"> {
  const ours = landedOutcome(res, hash);
  const envelope = res.envelopeXdr;
  const tx =
    envelope.type === "envelopeTypeTxFeeBump"
      ? new FeeBumpTransaction(envelope, passphrase)
      : new Transaction(envelope, passphrase);
  const landed = Buffer.from(tx.hash()).toString("hex");
  if (landed === hash) return ours;
  const bumped = tx instanceof FeeBumpTransaction;
  return {
    ...ours,
    hash: landed,
    feeCharged: bumped ? 0n : ours.feeCharged,
    rewrap: { of: hash, feeSource: bumped ? tx.feeSource : tx.source },
  };
}

/** Calls a caller's hook; a hook that throws must not break settlement. */
function callSafely(hook: ((hash: string) => void) | undefined, hash: string): void {
  try {
    hook?.(hash);
  } catch {
    // Ignored, as documented on the hook.
  }
}

function refusalReason(error: unknown): RefusalReason {
  if (error instanceof SimulationError) return "simulation";
  if (error instanceof FeeLimitError) return "fee-limit";
  if (error instanceof SimulationCheckError || error instanceof SourceAccountAuthError)
    return "check";
  if (error instanceof QueueTimeoutError) return "queue-timeout";
  if (error instanceof LedgerBoundError) return "ledger-bound";
  if (error instanceof SignedHookError) return "on-signed";
  if (error instanceof SigningError) return "signing";
  if (error instanceof NoChannelsError) return "no-channels";
  if (error instanceof ShutdownError) return "shutdown";
  return "other";
}

/** The result code name, looking inside a failed fee bump's inner result. */
function resultCode(result: xdr.TransactionResult | undefined): string | undefined {
  if (!result) return undefined;
  const outer = result.result;
  const name = outer.type;
  if (name === "txFeeBumpInnerFailed" || name === "txFeeBumpInnerSuccess") {
    const innerName = outer.innerResultPair.result.result.type;
    return name === "txFeeBumpInnerFailed" ? innerName : name;
  }
  return name;
}
