import type { StellarNetwork } from "@stellar-x402/config";
import type { DiscoveryResource } from "@x402/extensions/bazaar";

/** `network + payTo + method + normalized resource URL` (AD-19). */
export interface CatalogKey {
  network: StellarNetwork;
  payTo: string;
  /** HTTP method, or the tool name for `mcp` resources. */
  method: string;
  /** Normalized by `packages/bazaar`, with `routeTemplate` applied. */
  resourceUrl: string;
}

export interface CatalogEntry {
  key: CatalogKey;
  /** `CATALOG_KEY_VERSION` of the rules that built `key`; stored so a rule change can be migrated. */
  keyVersion: number;
  /** Ledger of the settlement whose check wrote the entry; `null` when the seed wrote it (0155). */
  ledger: number | null;
  /**
   * When the check that read the entry from the seller started, app clock in ms: it orders writes,
   * so of two checks of one key the one that started later is kept (0063).
   */
  checkedAt: number;
  /**
   * The upstream discovery shape, as returned by `GET /discovery/resources`, with the seller's
   * offers to the key's network and `payTo` in `accepts`. The caller stamps `lastUpdated`.
   */
  resource: DiscoveryResource;
}

/** The `GET /discovery/resources` filters (AD-20); the route resolves `limit` before the call. */
export interface CatalogQuery {
  type?: string;
  payTo?: string;
  /** A CAIP-2 id; one that isn't Stellar's matches nothing. */
  network?: string;
  /** An extension key the resource must carry, e.g. `bazaar`. */
  extensions?: string;
  /** A scheme one of the entry's offers accepts, e.g. `upto`; the entry comes with every offer. */
  scheme?: string;
  limit: number;
  offset: number;
}

/**
 * A listing as `list` and `search` return it: the upstream shape and `curated`, whether its host's
 * `stellar.toml` proof of its account passed (0070). Upstream has no such field.
 */
export type ListedResource = DiscoveryResource & { curated: boolean };

export interface CatalogPage {
  items: ListedResource[];
  /** Matches before `limit` and `offset`. */
  total: number;
}

/** `GET /discovery/search`'s words and filters (0120); the route resolves `limit` and the cursor. */
export interface CatalogSearch {
  /** The query as the agent wrote it. */
  text: string;
  type?: string;
  payTo?: string;
  /** A CAIP-2 id; the catalog holds one network's listings (ADR 0012), so another's matches none. */
  network?: string;
  /** A scheme one of the entry's offers accepts, e.g. `upto`; the entry comes with every offer. */
  scheme?: string;
  limit: number;
  /** The last result of the page before; this page starts after it. */
  after?: CatalogSearchPosition;
  /** The query's vector, of the store's model; without it, search ranks by words alone. */
  meaning?: number[];
}

/**
 * Where a result sits: its rank (by words, or the fused score), as PostgreSQL writes it, and its
 * key for ties.
 */
export interface CatalogSearchPosition {
  rank: string;
  key: CatalogKey;
}

export interface CatalogSearchHit extends CatalogSearchPosition {
  resource: ListedResource;
}

/** `stale`: the stored entry came from a check that started later; nothing was written. */
export type UpsertOutcome = "inserted" | "updated" | "stale";

/** Bazaar catalog (AD-7, AD-19, AD-20). */
export interface CatalogStore {
  /** The model the cards' vectors and the query's are of (ADR 0014); a cursor names it. */
  readonly searchModel: string;
  /** The stored entry of `key`, as `list` returns it without `curated`. */
  get(key: CatalogKey): Promise<DiscoveryResource | undefined>;
  /**
   * Idempotent by key. Replaces the stored entry, `accepts` included, unless the stored one came
   * from a check that started later (`checkedAt`). Rejects an offer the upstream
   * `PaymentRequirements` schema refuses, and a `ledger` (unless `null`) or `checkedAt` that isn't a
   * non-negative integer.
   */
  upsert(entry: CatalogEntry): Promise<UpsertOutcome>;
  /**
   * Matching entries in insertion order, with no ranking. An upsert of an existing key keeps its
   * place, so offset paging doesn't shift each time a resource settles again. An entry is
   * `curated` when its proof was checked in the 30 days before `now`, the app's clock, in ms.
   */
  list(query: CatalogQuery, now: number): Promise<CatalogPage>;
  /**
   * With `meaning`, entries whose vector of that model is close to it (cosine similarity 0.60 or
   * more), ranked by meaning and by words fused (ADR 0014); words never add an entry. Without it,
   * entries that hold a word of `text`, ranked by words: a word in the name counts most, then
   * tags, description and parameters, and each repeat counts again (threat model, "Ranking by
   * repeated words"). Either rank is then multiplied by the listing's quality factor q: its paying
   * wallets from 30 days before `now` on, read from the settlements, a proof checked in the same
   * 30 days, a tunnel host and an empty description (ADR 0014); `now` is the app's clock, in ms. Equal ranks go by key, so a page that
   * starts `after` a result goes on where the page before stopped, unless a write between the
   * pages moved the ranks.
   */
  search(query: CatalogSearch, now: number): Promise<CatalogSearchHit[]>;
  /**
   * Whether a listing that passes `query`'s filters has no vector of the store's model yet, or no
   * card at all (ADR 0014): search by meaning can't find it, so an answer by meaning is partial.
   */
  waitingForVector(query: CatalogSearch): Promise<boolean>;
}

/** Where a listing attempt ended: the payment's copy, or the check of the seller's 402. */
export type CatalogAttemptStage = "payment" | "seller";

/**
 * How a listing attempt ended. On the payment's copy: `rejected` (it broke a rule), `unchanged`
 * (it matches the stored listing, so the seller isn't asked) or `over_budget`. On the seller's
 * 402: `not_askable` (no usable answer), `other_pay_to`, `other_key` (it describes another listing
 * than the one asked about), `too_large`, `rejected` (the seller's own
 * listing broke a rule), `refreshed`, `stale` (a later check had written) or `upsert_failed`. At
 * either stage, `internal_error`: the facilitator itself failed, its reason the step it failed at.
 */
export type CatalogAttemptOutcome =
  | "rejected"
  | "unchanged"
  | "over_budget"
  | "not_askable"
  | "other_pay_to"
  | "other_key"
  | "too_large"
  | "refreshed"
  | "stale"
  | "upsert_failed"
  | "internal_error";

/**
 * One listing attempt, accepted or not (0063), kept for later analysis: who paid, what was tried,
 * how it ended. No listing content, only its hash.
 */
export interface CatalogAttempt {
  /** App clock, ms. */
  at: number;
  network: string;
  payTo: string;
  /** Who paid; absent on a seed's check (0155). */
  payer?: string;
  /** The settlement's last transaction hash. */
  transaction?: string;
  /**
   * The payment's `resource.url` without its query; the row keeps it only while the attempt has no
   * listing key (0112).
   */
  url?: string;
  /** Set once the payment's copy passed validation. */
  key?: CatalogKey;
  stage: CatalogAttemptStage;
  outcome: CatalogAttemptOutcome;
  reason?: string;
  detail?: string;
  /** The size of the field over a byte limit. */
  fieldBytes?: number;
  /** SHA-256 of the listing content tried, hex. */
  contentHash?: string;
  /** The payment's copy of the listing, kept once it differs from the stored one. */
  copy?: unknown;
  /** The seller's 402 terms as it answered the check. */
  answer?: unknown;
}

/** The record of listing attempts (0063). */
export interface CatalogAttemptStore {
  record(attempt: CatalogAttempt): Promise<void>;
  /** Deletes up to `limit` attempts from before `before`; resolves how many it deleted. */
  prune(before: number, limit: number): Promise<number>;
}
