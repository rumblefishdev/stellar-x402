// Typed catalog of every 0027 metric, across the three namespaces: what the facilitator writes as
// EMF (`x402-facilitator`), what the host probe and agent write (`x402-host`, #113) and what the
// off-server Lambdas publish (`x402-watch`, #115). Data and types only; identity, never alarm
// behaviour. Source of truth: lore 0027 notes/G-metrics.md and notes/S-pr112-spine.md (AD-1, AD-2).
// Below the data, the series rule (`effectiveSets`, `seriesDims`): the one home of which series a
// metric produces, shared by the facilitator's EMF builder, the alarms (#114) and the Lambdas (#115).
import { isStellarNetwork, type StellarNetwork } from "@stellar-x402/config";

/** A `network` dimension value: the CAIP-2 id from `STELLAR_NETWORKS`, never retyped. */
export type Network = StellarNetwork;

export type Namespace = "x402-facilitator" | "x402-host" | "x402-watch";
export type MetricKind = "counter" | "gauge";
/** Fixed for the metric's life: alarms omit `Unit`, and a mismatch leaves one without data. */
export type Unit = "Count" | "Seconds" | "None" | "Percent";
/**
 * `network` puts `network` in every set (added by the writer); `process` is written without it. In
 * Prometheus the agent's scrape and the host probe add it after the writer, which this can't show.
 */
export type Scope = "network" | "process";

/**
 * One CloudWatch dimension set. A line carries every set whose `when` matches its labels (each
 * key's label holds one of the listed values), and only if each of its dims has a valid value.
 * `network` is never listed here: a `network`-scoped metric gets it in every set, as
 * {@link effectiveSets} returns them.
 */
export interface DimSet {
  readonly dims: readonly string[];
  readonly when?: Readonly<Record<string, readonly string[]>>;
}

export interface MetricDef {
  readonly namespace: Namespace;
  readonly name: string;
  readonly kind: MetricKind;
  readonly unit: Unit;
  readonly scope: Scope;
  readonly sets: readonly DimSet[];
  /**
   * The closed values of each billed dim. A facilitator dim includes `other`, and a value outside
   * is written as `other`; a host dim lists what the agent writes (the mount `/`). A label in no
   * set is a log field: its closed values, if any, are in `fieldValues`.
   */
  readonly values?: Readonly<Record<string, readonly string[]>>;
  /**
   * The labels a writer may add as log fields only: in no set, so not billed. EMF writes any value;
   * a field in `fieldValues` is also a closed Prometheus label.
   * With the sets' dims, their `when` keys and `values`, they are every label key the facilitator's
   * port accepts for the metric, so a mistyped key doesn't compile (decision 57).
   */
  readonly fields?: readonly string[];
  /**
   * The closed values of the `fields` that are Prometheus labels (0139 step 4), `other` included.
   * EMF never reads it: they stay log fields there, so CloudWatch bills nothing new before the
   * switch. A field not listed here stays out of the Prometheus series (its home is the app line).
   */
  readonly fieldValues?: Readonly<Record<string, readonly string[]>>;
}

/** Every EMF line starts with this; #113's agent filter shares it. */
export const EMF_LINE_PREFIX = '{"_aws":';

const FAC = "x402-facilitator";
const HOST = "x402-host";
const WATCH = "x402-watch";

/** The default: one set, plus `network` for a network-scoped metric. */
const PLAIN = [{ dims: [] }] as const;

export const CATALOG = [
  // ---- x402-facilitator, on develop today ----
  {
    namespace: FAC,
    name: "settlement_outcomes_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: ["result"] }],
    values: { result: ["success", "error", "other"] },
    fields: ["reason", "replay"],
    fieldValues: { replay: ["true", "false", "other"] },
  },
  {
    namespace: FAC,
    name: "settlement_refused_after_verify_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: ["stage"], when: { stage: ["pool"] } }],
    values: { stage: ["check", "pool", "other"] },
    fields: ["reason"],
    fieldValues: {
      reason: [
        "settle_exact_stellar_fee_exceeds_maximum",
        "settle_exact_stellar_signature_expiration_too_soon",
        "invalid_exact_stellar_payload_fee_exceeds_maximum",
        "invalid_exact_stellar_pay_to_balance_missing",
        "invalid_upto_stellar_payload_fee_exceeds_maximum",
        "settle_upto_stellar_signature_expiration_too_soon",
        "other",
      ],
    },
  },
  {
    namespace: FAC,
    name: "settlement_record_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_history_gone_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_landed_after_expired_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["state"],
    fieldValues: { state: ["success", "failed", "other"] },
  },
  // 0087: our inner transaction landed under someone else's fee bump, or bare. Free for us, a
  // warning only: no alarm.
  {
    namespace: FAC,
    name: "settlement_rewrapped_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["state"],
    fieldValues: { state: ["success", "failed", "other"] },
  },
  // 0141: another transaction used the payer's nonce first. `window` says where it was seen:
  // `verify` for a refusal in `/verify` or in `/settle`'s re-check, `settle` for our transaction or
  // the pool's simulation failing on it, whose fee may be lost. A warning only, no alarm.
  {
    namespace: FAC,
    name: "settlement_nonce_consumed_elsewhere_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["window"],
    fieldValues: { window: ["verify", "settle", "other"] },
  },
  // The OpenBao signer holds one network's keys (openbao-signer.ts logs its `network`).
  {
    namespace: FAC,
    name: "signer_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["reason", "step"],
    fieldValues: {
      reason: [
        "sealed",
        "denied",
        "refused",
        "error",
        "timeout",
        "unreachable",
        "address_mismatch",
        "other",
      ],
      step: ["sign", "check", "other"],
    },
  },
  // From the submitter's `onEvent` in main.ts: one pool per network.
  {
    namespace: FAC,
    name: "pool_events_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: [] }, { dims: ["type"], when: { type: ["sequence-resync"] } }],
    // signer-pool's SubmitterEvent types.
    values: {
      type: [
        "sent",
        "sequence-resync",
        "channel-quarantined",
        "resolved",
        "read-retry",
        "send-retry",
        "prepared-ahead",
        "final",
        "refused",
        "other",
      ],
    },
    fields: ["status"],
  },
  {
    namespace: FAC,
    name: "settlement_uncertain_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_submit_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_budget_exhausted_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["signed"],
    fieldValues: { signed: ["true", "false", "other"] },
  },
  {
    namespace: FAC,
    name: "settlement_reconciled_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    // `state` only for `expired`: a payment that never landed, which `settlement-expired` reads.
    sets: [{ dims: [] }, { dims: ["state"], when: { state: ["expired"] } }],
    values: { state: ["rejected", "success", "failed", "expired", "other"] },
  },
  {
    namespace: FAC,
    name: "settlement_reopened_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["reason"],
    fieldValues: {
      reason: [
        "settle_exact_stellar_timeout",
        "settle_exact_stellar_rpc_unavailable",
        "settle_exact_stellar_interrupted",
        "settle_exact_stellar_shutting_down",
        "settle_exact_stellar_no_channel_in_time",
        "settle_exact_stellar_no_channels",
        "settle_exact_stellar_lease_lost",
        "settle_exact_stellar_transaction_signing_failed",
        "settle_exact_stellar_fee_bump_signing_failed",
        "settle_exact_stellar_facilitator_underfunded",
        "settle_exact_stellar_spend_store_unavailable",
        "settle_upto_stellar_signature_expiration_too_soon",
        // An `upto` record reopens after any ending that sent nothing, and after an envelope
        // that expired unlanded (0015, second review of #391 decision 5; slice 4 decision 11).
        "settle_exact_stellar_spend_limit_payer",
        "settle_exact_stellar_spend_limit_pay_to",
        "settle_exact_stellar_spend_limit_asset",
        "settle_exact_stellar_spend_limit_other",
        "settle_exact_stellar_spend_limit_global",
        "settle_exact_stellar_spend_limit_account",
        "settle_exact_stellar_spend_limit_free",
        "settle_exact_stellar_quota_exhausted",
        "settle_exact_stellar_breaker_open_payer",
        "settle_exact_stellar_breaker_open_pay_to",
        "settle_exact_stellar_breaker_open_asset",
        "settle_exact_stellar_refused",
        "settle_exact_stellar_record_write_failed",
        "settle_exact_stellar_payer_not_authorized",
        "unexpected_settle_error",
        "invalid_upto_stellar_payload_simulation_failed",
        "invalid_upto_stellar_payload_unexpected_balance_change",
        "invalid_upto_stellar_payload_fee_exceeds_maximum",
        "settle_exact_stellar_transaction_expired",
        "other",
      ],
    },
  },
  {
    namespace: FAC,
    name: "settlement_lease_fenced_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_hook_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["hook"],
    fieldValues: {
      hook: ["beforeSubmit", "onFinal", "extensionResponses", "listingOf", "onSuccess", "other"],
    },
  },
  {
    namespace: FAC,
    name: "settlement_already_settled_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_nonce_reuse_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  // The fee account's signer refused an `upto` entry's shape (0015, review of #393 decision 3): a
  // bug of ours or an attack, never OpenBao being down.
  {
    namespace: FAC,
    name: "upto_receiver_entry_refused_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  // The lease is one network's channel set (lease.ts, `leaseName(network)`).
  {
    namespace: FAC,
    name: "lease_changes_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["held"],
    fieldValues: { held: ["true", "false", "other"] },
  },
  // The pruner deletes from whole tables shared by every network (rate_limits, spend_*), not one
  // network's rows, so it is process-scoped.
  {
    namespace: FAC,
    name: "store_prune_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["table"],
    fieldValues: {
      table: [
        "spend_reservations",
        "spend_scopes",
        "rate_limits",
        "catalog_attempts",
        "settlements_refused",
        "other",
      ],
    },
  },
  // The search card rewrite (0120) fills one table shared by both networks, so process-scoped.
  {
    namespace: FAC,
    name: "search_card_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  // A card's vector the search model failed to give (0120): the same shared table.
  {
    namespace: FAC,
    name: "search_vector_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  // 1 while the search model answers its health check, checked every 30 s whether anyone searches
  // (0120); the model serves every network.
  {
    namespace: FAC,
    name: "search_model_up",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  // A fused search slower than 1 s (0120): the exact scan grows with the catalog, so this comes
  // before the 2 s statement timeout turns searches into 500s.
  {
    namespace: FAC,
    name: "search_slow_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  // A search answered by words alone because the model couldn't be used (0120); the route serves
  // every network.
  {
    namespace: FAC,
    name: "search_words_only_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "catalog_internal_errors_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["stage", "origin"],
    fieldValues: {
      stage: [
        "validate",
        "normalize",
        "compare",
        "budget",
        "ask",
        "seller",
        "upsert",
        "report",
        "not_success",
        "no_ledger",
        "header",
        "other",
      ],
      origin: ["settle", "resolved", "other"],
    },
  },
  {
    namespace: FAC,
    name: "catalog_attempts_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["origin", "stage", "outcome", "reason"],
    fieldValues: {
      origin: ["settle", "resolved", "other"],
      stage: ["payment", "seller", "other"],
      outcome: [
        "rejected",
        "unchanged",
        "over_budget",
        "not_askable",
        "other_pay_to",
        "other_key",
        "too_large",
        "refreshed",
        "stale",
        "upsert_failed",
        "internal_error",
        "other",
      ],
    },
  },
  {
    namespace: FAC,
    name: "catalog_upsert_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["origin"],
    fieldValues: { origin: ["settle", "resolved", "other"] },
  },
  {
    namespace: FAC,
    name: "catalog_attempt_write_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["origin"],
    fieldValues: { origin: ["settle", "resolved", "other"] },
  },
  {
    namespace: FAC,
    name: "catalog_route_template_ignored_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
    fields: ["origin"],
    fieldValues: { origin: ["settle", "resolved", "other"] },
  },
  // An HTTP route's query check; `discoveryResources` takes a network only for its answer.
  {
    namespace: FAC,
    name: "discovery_unknown_params_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },

  // ---- x402-facilitator, from 0024 (#105): the spend policy is per network ----
  {
    namespace: FAC,
    name: "spend_breaker_opened_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    // One series per kind, so payer breakers opened with fresh accounts don't hide a pay_to or
    // an asset one behind an alarm already in ALARM (Karol's review of #114, point 7).
    sets: [{ dims: ["breaker"] }],
    // policy.ts BreakerKind.
    values: { breaker: ["payer", "pay_to", "asset", "other"] },
  },
  // `payer` and `pay_to` write no metric: one buyer or seller near its budget is the budget
  // working (G-alarm-list), as is an account near its own (0107, which logs no nearing for it
  // either). `free`, the free plan's accounts together, does: filled, it refuses every one of them.
  // `budget` matches the set but is never a dimension.
  {
    namespace: FAC,
    name: "spend_budget_nearing_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: [], when: { budget: ["asset", "other", "free", "global"] } }],
  },
  {
    namespace: FAC,
    name: "spend_failure_attributed_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: ["fault"], when: { fault: ["ours"] } }],
    // policy.ts FAULT_LABELS: fault classes, never addresses.
    values: { fault: ["payer", "pay_to", "asset", "ours", "other"] },
  },
  {
    namespace: FAC,
    name: "spend_commit_unmatched_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["state"],
    fieldValues: { state: ["success", "failed", "other"] },
  },
  {
    namespace: FAC,
    name: "spend_store_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["op"],
    fieldValues: { op: ["breaker", "reserve", "release", "plan", "other"] },
  },
  {
    namespace: FAC,
    name: "spend_refused_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["reason"],
    fieldValues: {
      reason: [
        "settle_exact_stellar_facilitator_underfunded",
        "settle_exact_stellar_spend_store_unavailable",
        "settle_exact_stellar_breaker_open_payer",
        "settle_exact_stellar_breaker_open_pay_to",
        "settle_exact_stellar_breaker_open_asset",
        "settle_exact_stellar_refused",
        "settle_exact_stellar_spend_limit_payer",
        "settle_exact_stellar_spend_limit_pay_to",
        "settle_exact_stellar_spend_limit_asset",
        "settle_exact_stellar_spend_limit_other",
        "settle_exact_stellar_spend_limit_global",
        "settle_exact_stellar_quota_exhausted",
        "settle_exact_stellar_spend_limit_account",
        "settle_exact_stellar_spend_limit_free",
        "other",
      ],
    },
  },
  // The floor reads one network's fee account (balance-floor.ts).
  {
    namespace: FAC,
    name: "balance_read_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },

  // ---- x402-facilitator, new in #112 ----
  // Process-scoped: a route serves both networks once 0077 lands.
  {
    namespace: FAC,
    name: "http_requests_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    // `/verify`'s 503 is its RPC giving no answer, with an alarm of its own; a lease or drain 503
    // on `/settle` is routine on every deploy, so only `/verify`'s gets the set.
    sets: [
      { dims: ["route"] },
      { dims: ["status"], when: { status: ["500"] } },
      { dims: ["route", "status"], when: { route: ["/verify"], status: ["503"] } },
    ],
    values: {
      route: ["/verify", "/settle", "/supported", "/health", "/discovery", "/links", "other"],
      // What http/app.ts, admit.ts and rate-limit.ts answer (400, 413 and 415 from body-parser,
      // 401 for a request that needs an API key and has no active one, 403 for a link proof of
      // another owner's challenge, 409 for one whose payTo changed owner, 304 from Express's weak
      // ETag on a repeated GET), and `aborted` for a client that left before the answer.
      status: [
        "200",
        "304",
        "400",
        "401",
        "403",
        "404",
        "409",
        "413",
        "415",
        "429",
        "500",
        "503",
        "aborted",
        "other",
      ],
    },
  },
  {
    namespace: FAC,
    name: "settlement_sweeps_total",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: [{ dims: ["outcome"] }],
    values: { outcome: ["listed", "failed", "other"] },
  },
  // Ledgers left before the link verifier is archived (task 0015 slice 5 PR 2, decision 9): it is
  // only simulated, so nothing renews it by use. Read daily; 0 when it can't be found.
  {
    namespace: FAC,
    name: "link_verifier_ttl_ledgers",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "settlement_oldest_open_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "pool_queued",
    kind: "gauge",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
    fields: ["channels", "busy"],
  },
  {
    namespace: FAC,
    name: "pool_quarantined",
    kind: "gauge",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  // pool_queued's `channels` and `busy` as series of their own (0139 step 4): a number as a label
  // would make a new series per value. Registered in main.ts at the switch, so EMF bills nothing.
  {
    namespace: FAC,
    name: "pool_channels",
    kind: "gauge",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "pool_busy",
    kind: "gauge",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "rpc_on_fallback",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
    fields: ["rpc"],
    fieldValues: { rpc: ["0", "1", "2", "other"] },
  },
  {
    namespace: FAC,
    name: "rpc_stalled_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "balance_reading_age_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "network",
    sets: PLAIN,
  },
  // Ledgers left before the UptoProxy's instance or code, whichever goes first, is archived
  // (task 0109). Only a process that settles `upto` has it; ledgers, since CloudWatch has no day unit.
  {
    namespace: FAC,
    name: "upto_proxy_ttl_ledgers",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: FAC,
    name: "fee_charged_stroops",
    kind: "counter",
    unit: "None",
    scope: "network",
    sets: PLAIN,
    fields: ["state"],
    fieldValues: { state: ["success", "failed", "other"] },
  },
  // 0089: declared, emitter not yet on develop
  {
    namespace: FAC,
    name: "channel_longest_hold_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "network",
    sets: PLAIN,
  },

  // ---- x402-host: the host probe and the agent (#113), one host ----
  {
    namespace: HOST,
    name: "openbao_up",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "wal_failing",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "wal_push_age_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "wal_copy_failing",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "backup_age_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "snapshot_age_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "process",
    sets: PLAIN,
  },
  // Days, negative after expiry; CloudWatch has no day unit. Its EMF line is the CloudWatch
  // agent's certificate only; the probe's textfile has one sample per certificate (0139 step 3).
  {
    namespace: HOST,
    name: "certificate_days_left",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
    fields: ["certificate"],
    fieldValues: { certificate: ["cloudwatch-agent", "metrics-agent", "other"] },
  },
  {
    namespace: HOST,
    name: "host_probe_heartbeat",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  // 1 while an installed Ubuntu update waits for the server's reboot.
  {
    namespace: HOST,
    name: "reboot_required",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  // Since the signing helper last wrote the agent's credentials file; it runs hourly.
  {
    namespace: HOST,
    name: "credentials_age_seconds",
    kind: "gauge",
    unit: "Seconds",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "watchdog_restarts_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  // An end of x402@<env> other than `success`, written by its ExecStopPost: a crash, a failed
  // start, a drain cut short, a dockerd crash, the watchdog's kill of a hung process.
  {
    namespace: HOST,
    name: "facilitator_failures_total",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: HOST,
    name: "mem_used_percent",
    kind: "gauge",
    unit: "Percent",
    scope: "process",
    sets: PLAIN,
  },
  // `path` is the mount point, under the name the agent's disk plugin gives it: the agent can't
  // rename a dimension. One mount: `/` holds everything of ours, OpenBao's audit volume too.
  {
    namespace: HOST,
    name: "disk_used_percent",
    kind: "gauge",
    unit: "Percent",
    scope: "process",
    sets: [{ dims: ["path"] }],
    values: { path: ["/"] },
  },

  // ---- x402-watch: PutMetricData from the uptime probes and the off-server check (#115) ----
  {
    namespace: WATCH,
    name: "ready",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  // The same probe on the portal's backend (`/health`) and on the API hub's backend through the
  // explorer's CloudFront (`/api/hub/me`), one metric each (0106 decision 21).
  {
    namespace: WATCH,
    name: "portal_ready",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: WATCH,
    name: "hub_ready",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  // The sellers probe (task 0042): 1 when every seller the README promises in the testnet catalog
  // answers 402 as listed, its `payTo` account holds the asset's trustline and the asset's
  // contract exists.
  {
    namespace: WATCH,
    name: "sellers_ready",
    kind: "gauge",
    unit: "None",
    scope: "process",
    sets: PLAIN,
  },
  {
    namespace: WATCH,
    name: "spendable_stroops",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  // The network's ledger protocol and the highest one the Stellar Core behind its Horizon
  // supports, from Horizon's root, so a coming upgrade and a done one both show (0027 decision 70).
  {
    namespace: WATCH,
    name: "protocol_version",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: WATCH,
    name: "protocol_supported_version",
    kind: "gauge",
    unit: "None",
    scope: "network",
    sets: PLAIN,
  },
  {
    namespace: WATCH,
    name: "account_state_mismatches",
    kind: "gauge",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  // Effects seen since the cursor: a count per run.
  {
    namespace: WATCH,
    name: "account_effects_unexpected",
    kind: "counter",
    unit: "Count",
    scope: "network",
    sets: PLAIN,
  },
  // `GetSecretValue` events not counted before: one AWS account, no network.
  {
    namespace: WATCH,
    name: "backup_secret_reads",
    kind: "counter",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
  // Upstream x402 files the conformance gate's suite rests on that differ from its pin (task 0029).
  {
    namespace: WATCH,
    name: "upstream_files_changed",
    kind: "gauge",
    unit: "Count",
    scope: "process",
    sets: PLAIN,
  },
] as const satisfies readonly MetricDef[];

type Entry = (typeof CATALOG)[number];
type FacilitatorEntry = Extract<Entry, { namespace: typeof FAC }>;

export type MetricName = Entry["name"];
/** The facilitator's counter names: what the `Metrics` port's `increment` accepts. */
export type CounterName = Extract<FacilitatorEntry, { kind: "counter" }>["name"];
/** The facilitator's gauge names: what the `Metrics` port's `registerGauge` accepts. */
export type GaugeName = Extract<FacilitatorEntry, { kind: "gauge" }>["name"];

type SetKeys<S> =
  | (S extends { dims: readonly (infer D)[] } ? D : never)
  | (S extends { when: infer W } ? keyof W : never);
type EntryKeys<E> =
  | (E extends { sets: readonly (infer S)[] } ? SetKeys<S> : never)
  | (E extends { values: infer V } ? keyof V : never)
  | (E extends { fields: readonly (infer F)[] } ? F : never);
/**
 * The label keys a metric's writer may pass: its sets' dims and `when` keys, its `values` and its
 * `fields`. `network` is never one: the port's `for()` adds it (decision 57).
 */
export type LabelKey<N extends MetricName> = Exclude<
  EntryKeys<Extract<Entry, { name: N }>>,
  "network"
> &
  string;

type Scoped<K extends MetricKind, S extends Scope> = Extract<
  FacilitatorEntry,
  { kind: K; scope: S }
>["name"];
/** Counters a network's parts write, through the child `for({ network })` returns. */
export type NetworkCounterName = Scoped<"counter", "network">;
/** Counters the process-wide parts write, through the root. */
export type ProcessCounterName = Scoped<"counter", "process">;
/** Gauges a network's parts register, through the child. */
export type NetworkGaugeName = Scoped<"gauge", "network">;
/** Gauges the process-wide parts register, through the root: none yet. */
export type ProcessGaugeName = Scoped<"gauge", "process">;

// Names are unique across namespaces too (the catalog test checks it), so a name alone is a key.
const BY_NAME: ReadonlyMap<string, MetricDef> = new Map(CATALOG.map((m) => [m.name, m]));

/** The entry for `name`, or `undefined` for a name the catalog doesn't declare. */
export function byName(name: string): MetricDef | undefined {
  return BY_NAME.get(name);
}

/**
 * A set as it is written: `network` first in `dims` for a `network`-scoped metric, `when` as the
 * catalog declares it (absent for a set written whatever the labels).
 */
export interface EffectiveSet {
  readonly dims: readonly string[];
  readonly when?: Readonly<Record<string, readonly string[]>>;
}

/** The metric's sets as written, in catalog order: what every writer and every alarm reads. */
export function effectiveSets(def: MetricDef): EffectiveSet[] {
  const lead = def.scope === "network" ? ["network"] : [];
  return def.sets.map((set) => ({
    dims: [...lead, ...set.dims],
    ...(set.when && { when: set.when }),
  }));
}

/** CloudWatch's limit on a dimension value's length. */
const MAX_DIM_LENGTH = 1024;
/** Printable ASCII, with at least one non-space: what CloudWatch accepts as a dimension value. */
const PRINTABLE = /^[\x20-\x7e]*[\x21-\x7e][\x20-\x7e]*$/;

/** Whether CloudWatch takes `value` as a dimension value: printable, non-blank, 1024 at most. */
export function isDimValue(value: string): boolean {
  return value.length <= MAX_DIM_LENGTH && PRINTABLE.test(value);
}

/**
 * Whether a set's `when` holds: each of its labels has one of the listed values. `valueOf` gives
 * a label's value, `undefined` for a label that has none (which fails the condition).
 */
export function whenHolds(
  set: Pick<EffectiveSet, "when">,
  valueOf: (label: string) => string | undefined,
): boolean {
  return Object.entries(set.when ?? {}).every(([label, allowed]) => {
    const v = valueOf(label);
    return v !== undefined && allowed.includes(v);
  });
}

export type SeriesCheck = { ok: true; namespace: Namespace } | { ok: false; why: string };

/**
 * Whether `dims` name a series the metric writes: they are exactly one effective set's dims, each
 * value is one CloudWatch takes and one the dim allows (its closed `values`, any for an open dim,
 * a `STELLAR_NETWORKS` value for `network`), and the set's `when` holds on them. A `when` label
 * that is not a dim of the set (`spend_budget_nearing_total`'s `budget`) decides which lines
 * write the series, not which series it is, so it doesn't restrict `dims`. With the namespace an
 * alarm on the series names, and no unit, since alarms omit `Unit`; what an alarm calls per metric
 * and dimension map (#114).
 */
export function seriesDims(name: MetricName, dims: Readonly<Record<string, string>>): SeriesCheck {
  const def = byName(name);
  if (!def) return { ok: false, why: `${name} is not in the catalog` };
  const keys = Object.keys(dims);
  const set = effectiveSets(def).find(
    (s) => s.dims.length === keys.length && s.dims.every((d) => Object.hasOwn(dims, d)),
  );
  if (!set) {
    const sets = effectiveSets(def)
      .map((s) => `[${s.dims.join(", ")}]`)
      .join(", ");
    return { ok: false, why: `${name} writes no set [${keys.join(", ")}]; its sets: ${sets}` };
  }
  for (const [dim, value] of Object.entries(dims)) {
    if (!isDimValue(value))
      return { ok: false, why: `${name}: ${dim} "${value}" is no CloudWatch dimension value` };
    // Only a network-scoped set holds `network`, and its values are the configured networks.
    const closed = def.values?.[dim];
    const allowed =
      dim === "network" ? isStellarNetwork(value) : closed === undefined || closed.includes(value);
    if (!allowed) return { ok: false, why: `${name}: ${dim} "${value}" is not one of its values` };
  }
  const onDims = Object.fromEntries(
    Object.entries(set.when ?? {}).filter(([label]) => set.dims.includes(label)),
  );
  if (!whenHolds({ when: onDims }, (label) => dims[label]))
    return {
      ok: false,
      why: `${name}: the set [${set.dims.join(", ")}] is written only when ${JSON.stringify(set.when)}`,
    };
  return { ok: true, namespace: def.namespace };
}
