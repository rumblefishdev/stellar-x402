import type {
  AccountPlanStore,
  ApiKeyStore,
  PayToChallengeStore,
  PayToOwnerStore,
} from "@stellar-x402/api-keys";
import type { CatalogAttemptStore, CatalogStore } from "./catalog-store.js";
import type { CurationStore } from "./curation-store.js";
import type { RateLimitStore } from "./rate-limit-store.js";
import type { SearchCardStore } from "./search-card-store.js";
import type { SettlementStore } from "./settlement-store.js";
import type { SpendStore } from "./spend-store.js";

export type { ApiKeyRecord, ApiKeyStore } from "@stellar-x402/api-keys";
export type {
  CatalogAttempt,
  CatalogAttemptOutcome,
  CatalogAttemptStage,
  CatalogAttemptStore,
  CatalogEntry,
  CatalogKey,
  CatalogPage,
  CatalogQuery,
  CatalogSearch,
  CatalogSearchHit,
  CatalogSearchPosition,
  CatalogStore,
  ListedResource,
  UpsertOutcome,
} from "./catalog-store.js";
export type { CurationStore } from "./curation-store.js";
export type { Embedder } from "./embedder.js";
export type { RateLimitHit, RateLimitStore } from "./rate-limit-store.js";
export type { CardListing, SearchCard, SearchCardStore } from "./search-card-store.js";
export {
  FINAL_SETTLEMENT_STATES,
  HashConflictError,
  LEASE_SKEW_MARGIN_MS,
  LeaseFencedError,
  type AttemptBounds,
  type AttemptState,
  type AttemptUpdate,
  type ChannelLease,
  type ClaimResult,
  type LeaseFence,
  type NewSettlement,
  type Refusal,
  type ReopenResult,
  type SettlementAttempt,
  type SettlementKey,
  type SettlementListing,
  type SettlementRecord,
  type SettlementState,
  type SettlementStore,
  type SettlementUpdate,
} from "./settlement-store.js";
export type {
  BreakerBackoff,
  ReserveResult,
  ScopeUsage,
  SpendLimit,
  SpendReservation,
  SpendScope,
  SpendStore,
} from "./spend-store.js";

/** All state the facilitator keeps (AD-7), in PostgreSQL through the adapters in `adapters/`. */
export interface Stores {
  settlements: SettlementStore;
  catalog: CatalogStore;
  catalogAttempts: CatalogAttemptStore;
  /** Each host's `stellar.toml` proof of its account (0070). */
  curation: CurationStore;
  /** One table: the card rewrite writes its fields, the vectors its vector. */
  searchCards: SearchCardStore;
  rateLimits: RateLimitStore;
  spend: SpendStore;
  apiKeys: ApiKeyStore;
  /** Each API key holder's plan (0107), beside the registry. */
  accountPlans: AccountPlanStore;
  /** Who may settle a facilitator-delegated `upto` payment to each payTo (ADR 0018). */
  payToOwners: PayToOwnerStore;
  /** A seller's open challenges to link a payTo by its proof (task 0015 slice 5). */
  payToChallenges: PayToChallengeStore;
}
