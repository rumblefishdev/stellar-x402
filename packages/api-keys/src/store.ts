/** A registry row: one key an owner was issued, active or revoked. */
export interface ApiKeyRecord {
  /** The key's SHA-256 as 64 lower-case hex digits. The key itself is stored nowhere. */
  hash: string;
  /** Who the key was issued to, see {@link ApiKeyStore}. */
  owner: string;
  state: "active" | "revoked";
  createdAt: number;
  /** Set once the key is revoked. */
  revokedAt?: number;
}

/**
 * The API key registry (0105, ADR 0007's amendment of 2026-11-03): which callers may use
 * `/verify` and `/settle` on a network that requires a key. It holds a key's hash, never the key.
 *
 * An owner is `<kind>:<id>`: `operator:<name>` for a key the operator issues by hand, and
 * `discord:<snowflake>` for one the portal issues (0106). It has at most one active key. The rate
 * limiter counts a caller by its owner and the spend policy budgets by it (0107), so a new key
 * carries its owner's counts on. A revoked key keeps its row as the record of the revocation.
 */
export interface ApiKeyStore {
  /**
   * The owner of the active key with this hash. Resolves `undefined` for a hash it doesn't know
   * and for a revoked key alike. Reads the registry on every call, so a revocation holds from the
   * next request on, on every instance.
   */
  ownerOf(hash: string): Promise<string | undefined>;
  /**
   * Stores a new active key for `owner`. Resolves `false`, storing nothing, when the owner has an
   * active key: revoke it first. Throws a `RangeError` for a hash that isn't 64 lower-case hex
   * digits or an owner that isn't `<kind>:<id>`, and rejects a hash the registry already holds in
   * any state.
   */
  issue(key: { hash: string; owner: string; now: number }): Promise<boolean>;
  /** Revokes the owner's active key. Resolves `false` when it has none. */
  revoke(owner: string, now: number): Promise<boolean>;
  /** Every key ever issued, oldest first: for the operator's script. */
  list(): Promise<ApiKeyRecord[]>;
}

/** The key an owner holds now, as its issuer sees it. */
export interface OwnedKey {
  hash: string;
  createdAt: number;
  /**
   * The key's sealed copy. Absent for a key issued without one, the operator's script's, which
   * nobody can show again.
   */
  sealed?: Buffer;
}

/** An owner's keys: the active one, when it has one, and when its last one was revoked. */
export interface OwnerKeys {
  active?: OwnedKey;
  /** When the owner's most recently revoked key was revoked. */
  lastRevokedAt?: number;
}

/**
 * The registry for an issuer that shows a key to its owner again (0106 decision 3). The registry
 * holds a key's hash only, so each key issued here is stored with a copy the issuer sealed, and
 * the copy lives as long as the key is active. The store sees neither the key nor what seals it.
 */
export interface SealedKeyStore {
  /**
   * Stores a new active key for `owner` and its sealed copy, both or neither. Resolves `false`,
   * storing nothing, when the owner has an active key. Throws a `RangeError` for what
   * {@link ApiKeyStore.issue} refuses and for a copy that is empty or over
   * {@link SEALED_KEY_MAX_BYTES}.
   */
  issue(key: { hash: string; owner: string; sealed: Buffer; now: number }): Promise<boolean>;
  /**
   * Revokes the owner's active key and deletes the copy of each of the owner's revoked keys, both
   * or neither. Never deletes an active key's copy, not even one an issue stored while the revoke
   * ran. Resolves `false` when it has no active key.
   */
  revoke(owner: string, now: number): Promise<boolean>;
  /** The owner's active key and its last revocation; `{}` for an owner the registry never saw. */
  keysOf(owner: string): Promise<OwnerKeys>;
}

/**
 * How a payTo's link to its owner was proved (ADR 0018): `operator` by hand (testnet only), `sep53`
 * by the payTo's own SEP-53 signature of a challenge (task 0015 slice 5), `c_verifier` by a
 * contract payTo's authorization of the challenge through the link verifier (slice 5 PR 2).
 */
export type PayToProof = "operator" | "sep53" | "c_verifier";

/** One payTo and the owner whose key may set a facilitator-delegated `upto` amount for it. */
export interface PayToLink {
  payTo: string;
  owner: string;
  proof: PayToProof;
  linkedAt: number;
}

/**
 * Who may settle a facilitator-delegated `upto` payment to a payTo (ADR 0018, task 0015 slice 4).
 * There, the facilitator signs the receiver authorization itself, so only the seller may set the
 * amount: `/settle` takes the call only from a key whose owner is the payTo's. A payTo has at
 * most one owner; an owner may hold several payTos. The link belongs to the owner, not its key,
 * so it survives a revoked and reissued key.
 *
 * The operator links by hand, on testnet only (`proof` is `operator`); a seller links its payTo by
 * a proof ({@link PayToChallengeStore}).
 */
export interface PayToOwnerStore {
  /**
   * The payTo's link, or `undefined` for a payTo nobody linked. Its `proof` says where it counts:
   * an `operator` link only on testnet (slice 4 decision 2).
   */
  linkOf(payTo: string): Promise<PayToLink | undefined>;
  /**
   * Links `payTo` to `owner`. Resolves `linked` when it did, or when that owner already had it,
   * and the other owner, storing nothing, when someone else holds it: unlink it first. Throws a
   * `RangeError` for a payTo that isn't a `G…` or `C…` address or an owner that isn't
   * `<kind>:<id>`.
   */
  link(link: {
    payTo: string;
    owner: string;
    proof: PayToProof;
    now: number;
  }): Promise<{ linked: true } | { linked: false; owner: string }>;
  /** Removes the payTo's link. Resolves the owner it had, or `undefined` when it had none. */
  unlink(payTo: string): Promise<string | undefined>;
  /** Every link, by payTo: for the operator's script. */
  list(): Promise<PayToLink[]>;
}

/**
 * A challenge the facilitator issued to link `payTo` to `owner` (ADR 0018 decision 4, task 0015
 * slice 5 decisions 5 and 6). `text` is what the payTo signs, exactly as issued.
 */
export interface PayToChallenge {
  /** 32 random bytes in lower-case hex; also in `text`. */
  nonce: string;
  owner: string;
  payTo: string;
  text: string;
  /** Milliseconds since the epoch; the challenge counts only before it. */
  expiresAt: number;
  /**
   * The payTo's owner when the challenge was issued, `undefined` for none: what `text` told the
   * signer it replaces. A proof links only while the payTo still has this owner.
   */
  seenOwner: string | undefined;
}

/**
 * The open link challenges (task 0015 slice 5). An owner has at most one open challenge per payTo,
 * and a challenge is used once: {@link prove} deletes it in the transaction that writes the link,
 * so a captured proof can't link again.
 */
export interface PayToChallengeStore {
  /**
   * Deletes every challenge expired at `now`, then stores `challenge` in place of any open
   * challenge of the same owner and payTo. Throws a `RangeError` for a challenge the table would
   * refuse.
   */
  issue(challenge: PayToChallenge, now: number): Promise<void>;
  /**
   * The challenge with this nonce, expired or not; `undefined` when there is none: never issued,
   * used, replaced, or deleted after it expired.
   */
  challengeOf(nonce: string): Promise<PayToChallenge | undefined>;
  /**
   * In one transaction: deletes the challenge, if it is still there and not expired at `now`, and
   * links its payTo to its owner with `proof`, in place of any other owner (ADR 0018 decision 5),
   * but only while the payTo's owner is still the challenge's `seenOwner`: a link that changed
   * since would move without the warning the signed text should carry (review of slice 5 PR 1,
   * D1). Resolves the owner the payTo had before, `undefined` when it had none; or `proved:
   * false` and why: `gone` when the challenge wasn't there (writing nothing), `owner_changed`
   * when the payTo's owner changed (the challenge is used up, the link stays).
   */
  prove(proof: {
    nonce: string;
    proof: PayToProof;
    now: number;
  }): Promise<
    | { proved: true; previous: string | undefined }
    | { proved: false; reason: "gone" | "owner_changed" }
  >;
}
