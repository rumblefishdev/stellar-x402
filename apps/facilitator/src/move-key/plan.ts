import {
  MAX_MOVE_CHANNELS,
  NEW_KEY_STARTING_BALANCE,
  type MoveKeyMode,
} from "@stellar-x402/signer-pool";
import { StrKey, xdr } from "@stellar/stellar-sdk";

/**
 * The key move's plan (task 0099 decisions 27-30): what the CLI moves, from accounts it already
 * loaded. Nothing here calls the network, so every rule is tested with plain data.
 */

/** One stroop is 10^-7 XLM. */
export const STROOPS_PER_XLM = 10_000_000n;

/** The network's base reserve, 0.5 XLM, unchanged on testnet and mainnet since protocol 10. */
export const BASE_RESERVE_STROOPS = 5_000_000n;

/**
 * What the outside wallet sends the new key's account in fallback mode: the float's refill
 * (ADR 0013), so the facilitator can restart without a second top-up (decision 22).
 */
export const FALLBACK_REFILL_XLM = 100n;
export const FALLBACK_REFILL_STROOPS = FALLBACK_REFILL_XLM * STROOPS_PER_XLM;

/**
 * The largest sequence number, which `bump_sequence` can reach. An account there sources no
 * transaction: one takes the account's sequence plus one (decision 35, Stan's re-review of #395).
 */
export const MAX_SEQUENCE = 2n ** 63n - 1n;

/** An account as the plan reads it. */
export interface AccountView {
  address: string;
  /** The account's sequence number, for a transaction it is the source of. */
  sequence: string;
  balance: bigint;
  /** The reserve the account must keep: base reserves for itself, its entries and sponsorships. */
  minBalance: bigint;
  /** XLM locked by its offers, which it can't spend either. */
  sellingLiabilities: bigint;
  masterWeight: number;
  thresholds: { low: number; medium: number; high: number };
  /** Every other signer, by key (a `G…` address, or the strkey of another signer type). */
  signers: ReadonlyMap<string, number>;
  /** Its sub-entries: signers, trustlines, offers and data entries. */
  subEntries: number;
  /** The entries it sponsors for other accounts. */
  sponsoring: number;
  /** Its account flags (`AUTH_REQUIRED` 1, `AUTH_REVOCABLE` 2, `AUTH_IMMUTABLE` 4, ...). */
  flags: number;
}

/** Reads an account entry into the plan's terms. */
export function viewOf(entry: xdr.AccountEntry): AccountView {
  const [masterWeight = 0, low = 0, medium = 0, high = 0] = entry.thresholds();
  let numSponsoring = 0;
  let numSponsored = 0;
  let sellingLiabilities = 0n;
  const ext = entry.ext();
  if (ext.switch() === 1) {
    const v1 = ext.v1();
    sellingLiabilities = BigInt(v1.liabilities().selling().toString());
    const v1ext = v1.ext();
    if (v1ext.switch() === 2) {
      numSponsoring = v1ext.v2().numSponsoring();
      numSponsored = v1ext.v2().numSponsored();
    }
  }
  const signers = new Map<string, number>();
  for (const s of entry.signers()) signers.set(signerKey(s.key()), s.weight());
  const entries = 2 + entry.numSubEntries() + numSponsoring - numSponsored;
  return {
    address: StrKey.encodeEd25519PublicKey(entry.accountId().ed25519()),
    sequence: entry.seqNum().toString(),
    balance: BigInt(entry.balance().toString()),
    minBalance: BigInt(entries) * BASE_RESERVE_STROOPS,
    sellingLiabilities,
    masterWeight,
    thresholds: { low, medium, high },
    signers,
    subEntries: entry.numSubEntries(),
    sponsoring: numSponsoring,
    flags: entry.flags(),
  };
}

/** `AUTH_IMMUTABLE`: an account with it set can't be merged. */
const AUTH_IMMUTABLE_FLAG = 4;

/**
 * Why the chain would refuse to merge `account` in a transaction applied after `latestLedger`, or
 * `undefined` when it wouldn't: the four refusals of `accountMerge` the old key alone can cause
 * (0099 decision 31, Stan's review of #395). Its signers don't count: the merge removes them.
 */
export function mergeBlocker(account: AccountView, latestLedger: number): string | undefined {
  const entries = account.subEntries - account.signers.size;
  if (entries > 0) return `it holds ${entries} trustlines, offers or data entries`;
  if (account.sponsoring > 0) return `it sponsors ${account.sponsoring} entries`;
  if ((account.flags & AUTH_IMMUTABLE_FLAG) !== 0) return "it has AUTH_IMMUTABLE set";
  // The merge refuses a sequence at or past the next ledger's starting sequence; in intact mode
  // the transaction itself raises it by one first.
  if (BigInt(account.sequence) + 1n >= BigInt(latestLedger + 1) << 32n)
    return "its sequence number is too far ahead";
  return undefined;
}

function signerKey(key: xdr.SignerKey): string {
  switch (key.switch().name) {
    case "signerKeyTypeEd25519":
      return StrKey.encodeEd25519PublicKey(key.ed25519());
    case "signerKeyTypePreAuthTx":
      return StrKey.encodePreAuthTx(key.preAuthTx());
    case "signerKeyTypeHashX":
      return StrKey.encodeSha256Hash(key.hashX());
    default:
      return StrKey.encodeSignedPayload(key.ed25519SignedPayload().toXDR());
  }
}

/** What `key` alone weighs on `account`: its master weight if it is the account's own key. */
function weightOf(account: AccountView, key: string): number {
  return (account.address === key ? account.masterWeight : 0) + (account.signers.get(key) ?? 0);
}

/** Whether `key` alone can sign anything on `account`, a signer change and a merge included. */
function signsAlone(account: AccountView, key: string): boolean {
  const { low, medium, high } = account.thresholds;
  return weightOf(account, key) >= Math.max(1, low, medium, high);
}

/** Every key other than `key` that can still sign on `account`. */
function othersOn(account: AccountView, key: string): string[] {
  const others = [...account.signers].filter(([k, w]) => k !== key && w > 0).map(([k]) => k);
  if (account.address !== key && account.masterWeight > 0) others.unshift(account.address);
  return others;
}

/** What the account can spend above its reserve. */
function spendable(account: AccountView): bigint {
  return account.balance - account.minBalance - account.sellingLiabilities;
}

export type LostReason = "missing" | "old-key-cant-sign" | "other-signers";

export interface PlanInput {
  /** The stolen key: the old fee account's address. */
  oldKey: string;
  /** The new Transit key's address. */
  newKey: string;
  /** `CHANNELS`, in order. */
  channels: readonly string[];
  /** The loaded accounts; `undefined` for one the RPC says doesn't exist. */
  oldFeeAccount: AccountView | undefined;
  newAccount: AccountView | undefined;
  channelAccounts: ReadonlyMap<string, AccountView | undefined>;
  /** Inclusion fee per operation, in stroops. */
  feePerOp: bigint;
  /** The latest ledger the RPC knows, for the merge's sequence check. */
  latestLedger: number;
}

export interface MovePlan {
  mode: MoveKeyMode;
  /** The transaction's source: the old fee account (intact) or the new key's (fallback). */
  source: string;
  /** The channels still ours, in `CHANNELS` order. */
  move: string[];
  /** The channels the thief took, or that are gone: replaced later, not moved (decision 21). */
  lost: { channel: string; reason: LostReason; others?: string[] }[];
  /** Whether the old fee account is merged into the new one. */
  merge: boolean;
  /** Why the old fee account, which the old key still signs, can't be merged; absent otherwise. */
  noMerge?: string;
  /** Why the plan is fallback, in words for the operator; absent when intact. */
  why?: string;
  /** Fallback only, while the new account lacks the refill: what the outside wallet must send. */
  create?: { address: string; amountXlm: string; has?: bigint };
  /** The transaction's whole inclusion fee, in stroops. */
  feeStroops: bigint;
  /** What stops the move; empty when it may go on. */
  problems: string[];
}

/**
 * The move as decided: intact only if the old fee account exists, pays the create and the fee
 * above its reserve, and the old key alone can still sign it (decision 28); otherwise fallback,
 * from the new key's account. Either merges the old fee account only if the old key can still
 * sign it and the chain would accept the merge (decision 31). A channel is lost if it is gone or
 * the old key isn't its only signer with enough weight.
 */
export function planMove(input: PlanInput): MovePlan {
  const { oldKey, newKey, oldFeeAccount, newAccount, feePerOp } = input;
  const problems: string[] = [];
  if (oldKey === newKey) problems.push("the new key is the old one");
  if (input.channels.includes(newKey)) problems.push("the new key's account is listed in CHANNELS");
  if (input.channels.includes(oldKey)) problems.push("the old key's account is listed in CHANNELS");

  const move: string[] = [];
  const lost: MovePlan["lost"] = [];
  for (const channel of input.channels) {
    const account = input.channelAccounts.get(channel);
    if (!account) {
      lost.push({ channel, reason: "missing" });
      continue;
    }
    const others = othersOn(account, oldKey);
    if (others.length > 0) lost.push({ channel, reason: "other-signers", others });
    else if (!signsAlone(account, oldKey)) lost.push({ channel, reason: "old-key-cant-sign" });
    else move.push(channel);
  }
  if (move.length > MAX_MOVE_CHANNELS)
    problems.push(
      `${move.length} channels to move, over the ${MAX_MOVE_CHANNELS} one transaction holds`,
    );

  const oldKeySigns = oldFeeAccount !== undefined && signsAlone(oldFeeAccount, oldKey);
  // A merge the chain refuses fails the whole transaction, every swap with it, so it is left out
  // and the channels still move (decision 31).
  const noMerge = oldKeySigns ? mergeBlocker(oldFeeAccount, input.latestLedger) : undefined;
  const merge = oldKeySigns && noMerge === undefined;
  const startingBalance = BigInt(NEW_KEY_STARTING_BALANCE) * STROOPS_PER_XLM;
  const intactFee = BigInt(move.length * 2 + 1 + (merge ? 1 : 0)) * feePerOp;
  let why: string | undefined;
  if (!oldFeeAccount) why = "the old fee account is gone";
  else if (!oldKeySigns) why = "the old key alone can no longer sign the old fee account";
  // The old key alone can bump the sequence to its maximum; intact mode would then fail on every
  // rerun, while fallback sources the move from the new account (decision 35).
  else if (BigInt(oldFeeAccount.sequence) === MAX_SEQUENCE)
    why =
      "the old fee account's sequence number is at its maximum, so it can't source a transaction";
  else if (spendable(oldFeeAccount) < startingBalance + intactFee)
    why = "the old fee account can't pay the new account and the fee above its reserve";
  // An existing new account can't be created again: it was the outside wallet's, so go on from it.
  else if (newAccount) why = "the new key's account already exists";

  if (!why) {
    return {
      mode: "intact",
      source: oldKey,
      move,
      lost,
      merge,
      ...(noMerge !== undefined && { noMerge }),
      feeStroops: intactFee,
      problems,
    };
  }

  if (move.length === 0 && !merge)
    problems.push(
      "nothing to move: no channel the old key alone signs, and no old fee account to merge" +
        (newAccount ? `; if a move already landed, ${newKey} holds what it moved` : ""),
    );
  const plan: MovePlan = {
    mode: "fallback",
    source: newKey,
    move,
    lost,
    merge,
    ...(noMerge !== undefined && { noMerge }),
    why,
    feeStroops: BigInt(move.length * 2 + (merge ? 1 : 0)) * feePerOp,
    problems,
  };
  if (!newAccount || newAccount.balance < FALLBACK_REFILL_STROOPS)
    plan.create = {
      address: newKey,
      amountXlm: String(FALLBACK_REFILL_XLM),
      ...(newAccount && { has: newAccount.balance }),
    };
  else if (!signsAlone(newAccount, newKey) || othersOn(newAccount, newKey).length > 0)
    problems.push("the new key's account has other signers or thresholds the new key can't meet");
  return plan;
}

export interface AfterInput {
  plan: MovePlan;
  oldKey: string;
  newKey: string;
  oldFeeAccount: AccountView | undefined;
  newAccount: AccountView | undefined;
  /** `checkChannel`'s answer for each moved channel and the new key (`undefined`: it passes). */
  channelProblems: ReadonlyMap<string, string | undefined>;
}

/**
 * The check after the send, from the chain (decision 30): each moved channel passes
 * `checkChannel` for the new key, the old fee account is gone if it was merged, and the new
 * account has only the new key. The old key can then authorize nothing of ours.
 */
export function checkAfter(input: AfterInput): string[] {
  const { plan, newKey, newAccount } = input;
  const problems: string[] = [];
  for (const channel of plan.move) {
    const problem = input.channelProblems.get(channel);
    if (problem) problems.push(`channel ${channel}: ${problem}`);
  }
  if (plan.merge && input.oldFeeAccount) problems.push("the old fee account still exists");
  if (!newAccount) problems.push("the new key's account doesn't exist");
  else {
    if (!signsAlone(newAccount, newKey))
      problems.push("the new key alone can't sign the new account");
    const others = othersOn(newAccount, newKey);
    if (others.length > 0) problems.push(`the new account has other signers: ${others.join(", ")}`);
  }
  return problems;
}
