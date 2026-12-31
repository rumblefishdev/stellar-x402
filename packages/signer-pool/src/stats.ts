import type { SubmitResult, SubmitStatus } from "./types.js";

/**
 * Why a submission ended without a result. Usually nothing was sent; after a `txBadSeq` rebuild an
 * earlier envelope for the same call was (see `onSigned`).
 */
export type RefusalReason =
  | "simulation"
  | "check"
  | "fee-limit"
  | "ledger-bound"
  | "queue-timeout"
  | "no-channels"
  | "on-signed"
  | "signing"
  | "shutdown"
  | "other";

export type SubmitterEvent =
  /** The network accepted the transaction (`PENDING` or `DUPLICATE`). */
  | { type: "sent"; channel: string; hash: string; attempts: number }
  /**
   * A transaction the pool doesn't know of used the channel's `sequence`; `accountSequence` is the last one the account
   * used. Either `rpc` refused the envelope with `txBadSeq`, and it is rebuilt once with the next
   * number, or the envelope expired and there is no `rpc`. A refusal from an RPC that is behind sends
   * no event.
   */
  | {
      type: "sequence-resync";
      channel: string;
      hash: string;
      rpc?: string;
      sequence: bigint;
      accountSequence: bigint;
    }
  /**
   * The RPC still answered that a channel's account doesn't exist after `timeoutSeconds`, so the
   * channel was taken out of the pool. A read that fails keeps the channel.
   */
  | { type: "channel-quarantined"; channel: string; reason: string }
  /** The final outcome of a submission that was reported `pending`. */
  | { type: "resolved"; result: SubmitResult }
  /** Reading a channel's sequence number failed; it is retried on the next ledger. */
  | { type: "read-retry"; channel: string; message: string }
  /** A send is retried on the next ledger, or an accepted one repeated while it is not found. */
  | {
      type: "send-retry";
      channel: string;
      hash: string;
      reason: "try-again-later" | "send-error" | "not-found";
    }
  /**
   * An envelope prepared while the channel's previous transaction was pending was sent (`used`)
   * or rebuilt because that transaction did not use its sequence number or time ran short.
   */
  | { type: "prepared-ahead"; channel: string; used: boolean }
  /** A submission ended with a result; `queuedMs` is the wait for a free channel. */
  | { type: "final"; result: SubmitResult; queuedMs: number; totalMs: number }
  /**
   * A submission ended with an error instead of a result (see {@link RefusalReason}). `channel` is
   * missing when no channel was acquired.
   */
  | { type: "refused"; channel?: string; reason: RefusalReason; message: string };

export interface SubmitterStatsSnapshot {
  channels: number;
  busy: number;
  queued: number;
  byStatus: Record<SubmitStatus, number>;
  refused: Record<RefusalReason, number>;
  /** Result codes of `failed` and `rejected` submissions. */
  errorCodes: Record<string, number>;
  sendRetries: number;
  /** Failed reads of a channel's sequence number that were retried. */
  readRetries: number;
  /** Envelopes whose sequence number a transaction the pool doesn't know of used. */
  sequenceResyncs: number;
  /** Channels taken out of the pool. */
  quarantined: number;
  /** Final outcomes of submissions first reported `pending`. */
  resolved: Record<SubmitStatus, number>;
  /** Pipelined envelopes sent as prepared, and those rebuilt. */
  preparedAhead: { used: number; rebuilt: number };
  feesChargedStroops: bigint;
  /** Successful and failed landings per ledger, for the most recent ledgers. */
  landingsByLedger: Record<number, number>;
}

const LEDGERS_KEPT = 20;

/** Folds {@link SubmitterEvent}s into counters. */
export class SubmitterStats {
  private byStatus = emptyByStatus();
  private resolved = emptyByStatus();
  private refused: Record<RefusalReason, number> = {
    simulation: 0,
    check: 0,
    "fee-limit": 0,
    "ledger-bound": 0,
    "queue-timeout": 0,
    "no-channels": 0,
    "on-signed": 0,
    signing: 0,
    shutdown: 0,
    other: 0,
  };
  private sequenceResyncs = 0;
  private quarantined = 0;
  private errorCodes: Record<string, number> = {};
  private sendRetries = 0;
  private readRetries = 0;
  private preparedAhead = { used: 0, rebuilt: 0 };
  private fees = 0n;
  private landings = new Map<number, number>();

  record(event: SubmitterEvent): void {
    switch (event.type) {
      case "send-retry":
        this.sendRetries++;
        break;
      case "read-retry":
        this.readRetries++;
        break;
      case "sequence-resync":
        this.sequenceResyncs++;
        break;
      case "channel-quarantined":
        this.quarantined++;
        break;
      case "resolved":
        this.resolved[event.result.status]++;
        this.recordLanding(event.result);
        break;
      case "prepared-ahead":
        if (event.used) this.preparedAhead.used++;
        else this.preparedAhead.rebuilt++;
        break;
      case "refused":
        this.refused[event.reason]++;
        break;
      case "final": {
        const r = event.result;
        this.byStatus[r.status]++;
        this.recordLanding(r);
        break;
      }
      case "sent":
        break;
    }
  }

  private recordLanding(r: SubmitResult): void {
    if (r.errorCode) this.errorCodes[r.errorCode] = (this.errorCodes[r.errorCode] ?? 0) + 1;
    if (r.feeCharged) this.fees += r.feeCharged;
    if (r.ledger !== undefined) {
      this.landings.set(r.ledger, (this.landings.get(r.ledger) ?? 0) + 1);
      if (this.landings.size > LEDGERS_KEPT) {
        const oldest = Math.min(...this.landings.keys());
        this.landings.delete(oldest);
      }
    }
  }

  snapshot(pool: { channels: number; busy: number; queued: number }): SubmitterStatsSnapshot {
    return {
      ...pool,
      byStatus: { ...this.byStatus },
      refused: { ...this.refused },
      errorCodes: { ...this.errorCodes },
      sendRetries: this.sendRetries,
      readRetries: this.readRetries,
      sequenceResyncs: this.sequenceResyncs,
      quarantined: this.quarantined,
      resolved: { ...this.resolved },
      preparedAhead: { ...this.preparedAhead },
      feesChargedStroops: this.fees,
      landingsByLedger: Object.fromEntries(this.landings),
    };
  }
}

function emptyByStatus(): Record<SubmitStatus, number> {
  return { success: 0, failed: 0, rejected: 0, expired: 0, pending: 0 };
}
