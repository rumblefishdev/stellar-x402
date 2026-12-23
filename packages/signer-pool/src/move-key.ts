import {
  Operation,
  TransactionBuilder,
  type Account,
  type Transaction,
} from "@stellar/stellar-sdk";

/**
 * The new key's account in intact mode: the base reserve (0.5 XLM x 2). The merge at the end of
 * the same transaction moves the old fee account's whole balance into it (0099), when it can.
 */
export const NEW_KEY_STARTING_BALANCE = "1";

/**
 * Most channels one {@link buildMoveKeyTx} transaction moves: two operations each, next to the
 * create and the merge, in a transaction of at most 100 operations (0099 decision 7).
 */
export const MAX_MOVE_CHANNELS = 49;

/**
 * - `intact`: the old fee account can pay. It is the source, and the transaction creates the new
 *   key's account, swaps each channel's signer and merges the old fee account into the new one,
 *   unless the merge can't apply (0099 decision 31).
 * - `fallback`: the old fee account was drained or merged away. An outside wallet has already
 *   created the new key's account, which is the source; the transaction swaps each channel's
 *   signer and merges the old fee account only if it still exists and can be merged (0099
 *   decisions 12 and 31).
 */
export type MoveKeyMode = "intact" | "fallback";

export interface MoveKeyOptions {
  mode: MoveKeyMode;
  /** The transaction's source, as loaded: the old fee account (intact) or the new one (fallback). */
  source: Account;
  /** The stolen key's address, which is also the old fee account's. */
  oldKey: string;
  /** The new key's address, which becomes the fee account and each channel's only signer. */
  newKey: string;
  /** The channels still ours: the old key is their only signer. Lost ones are left out (decision 13). */
  channels: readonly string[];
  /**
   * Whether the old fee account is merged into the new one: `true` by default in intact mode,
   * `false` in fallback mode. Leave it out when the merge can't apply (a sub-entry, a
   * sponsorship, `AUTH_IMMUTABLE`, a sequence too far): one failed operation fails the whole
   * transaction, every channel's swap with it (0099 decision 31).
   */
  merge?: boolean;
  networkPassphrase: string;
  /** Inclusion fee per operation, in stroops. */
  fee?: number;
  /** Seconds the transaction stays valid. */
  timeoutSeconds?: number;
}

export interface MoveKeyTx {
  tx: Transaction;
  /** The keys that must sign, in this order: the old key, and in fallback mode the new one too. */
  signers: string[];
}

/**
 * Builds the transaction of ADR 0013's break-in runbook, calling no network (0099 decision 11).
 * A channel's swap removes the old key and then adds the new one: a channel holds exactly its
 * reserve, so adding first fails with `LOW_RESERVE`, and signatures are checked before any
 * operation applies (decision 10, confirmed on testnet). The merge comes last, since it deletes the
 * account (decision 9).
 */
export function buildMoveKeyTx(opts: MoveKeyOptions): MoveKeyTx {
  const { mode, source, oldKey, newKey, channels } = opts;
  if (oldKey === newKey) throw new Error("the new key must differ from the old one");
  const expected = mode === "intact" ? oldKey : newKey;
  if (source.accountId() !== expected)
    throw new Error(`in ${mode} mode the source must be ${expected}, not ${source.accountId()}`);
  if (new Set(channels).size !== channels.length) throw new Error("a channel is listed twice");
  if (channels.some((ch) => ch === oldKey || ch === newKey))
    throw new Error("a channel can't be the old or the new key's account");
  if (channels.length > MAX_MOVE_CHANNELS)
    throw new Error(`one transaction moves at most ${MAX_MOVE_CHANNELS} channels`);
  const merge = opts.merge ?? mode === "intact";
  if (channels.length === 0 && !merge) throw new Error("nothing to move");

  const builder = new TransactionBuilder(source, {
    fee: String(opts.fee ?? 100),
    networkPassphrase: opts.networkPassphrase,
  }).setTimeout(opts.timeoutSeconds ?? 120);
  if (mode === "intact")
    builder.addOperation(
      Operation.createAccount({ destination: newKey, startingBalance: NEW_KEY_STARTING_BALANCE }),
    );
  for (const ch of channels) {
    builder.addOperation(
      Operation.setOptions({ source: ch, signer: { ed25519PublicKey: oldKey, weight: 0 } }),
    );
    // The thresholds go back to setup's 0 with the new key, so a thief who raised them can't
    // leave the channel with a signer below them; the old key's signature, checked before any
    // operation applies (decision 10), already covers the change (decision 32).
    builder.addOperation(
      Operation.setOptions({
        source: ch,
        signer: { ed25519PublicKey: newKey, weight: 1 },
        lowThreshold: 0,
        medThreshold: 0,
        highThreshold: 0,
      }),
    );
  }
  if (merge)
    builder.addOperation(
      // Intact: the old fee account is the source, so the operation needs no source of its own.
      Operation.accountMerge({
        destination: newKey,
        ...(mode === "fallback" && { source: oldKey }),
      }),
    );
  return { tx: builder.build(), signers: mode === "intact" ? [oldKey] : [oldKey, newKey] };
}
