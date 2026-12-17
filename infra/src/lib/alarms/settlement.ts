// G-alarm-list, "Settlement": the facilitator's EMF lines (#112), which reach CloudWatch with #113.
import type { StellarNetwork } from "@stellar-x402/config";
import type { EnvironmentConfig } from "../config.js";
import { networkSuffix } from "../names.js";
import type { Alarms } from "./factory.js";

const SILENT_LEVEL = "Keeps its state; facilitator-silent covers a stopped process.";
const SILENT_EVENT = "Nothing happened; facilitator-silent covers a stopped process.";

/** policy.ts BreakerKind, with what each one's opening means. */
const BREAKERS = [
  ["payer", "one payer's settlements"],
  ["pay_to", "settlements to one seller"],
  ["asset", "one wasm token's transfers"],
] as const;

/** What one network's facilitator answers, and its search. */
function addAnswerAlarms(f: Alarms, c: EnvironmentConfig, network: StellarNetwork): void {
  // On the first one (Karol's review of #114, point 3): `onError` takes anything unknown as ours,
  // and an Event alarm still sends one message per burst, not one per error.
  f.event("http-500", {
    group: "facilitator",
    network,
    signal: { catalog: "http_requests_total", dims: { status: "500" } },
    description: {
      what: `The facilitator on ${network} answered with status 500, on any route: an error it doesn't classify, so it treats it as ours. A burst sends one message. A 503 isn't counted: verify-rpc-unavailable covers /verify's, and a lease or drain 503 on /settle is routine.`,
      next: `Read the error lines around that time in /x402/${c.envName}/app with Logs Insights.`,
      noData: SILENT_EVENT,
    },
  });

  f.event("verify-rpc-unavailable", {
    group: "facilitator",
    network,
    signal: { catalog: "http_requests_total", dims: { route: "/verify", status: "503" } },
    description: {
      what: `/verify on ${network} answered 503 rpc_unavailable: no RPC URL gave upstream's verify a verdict (each hung for 10 s or answered unexpected_verify_error), or the facilitator's ledger read failed on every URL. Sellers can't check payments, so buyers are refused. A burst sends one message.`,
      next: `Read verify_rpc_unavailable and rpc_exhausted in /x402/${c.envName}/app with Logs Insights: rpc_exhausted names each URL and why it failed.`,
      noData: SILENT_EVENT,
    },
  });

  // From the first fallback: search by words alone ranks worse and lets repeated words win
  // (ADR 0014), and nothing else shows that the model can't be used. One quiet minute ends the
  // alarm, so each outage of the model sends its own message.
  f.event("search-words-only", {
    group: "facilitator",
    network,
    signal: { catalog: "search_words_only_total" },
    periods: 1,
    description: {
      what: `A Bazaar search on ${network} was answered by words alone: the search model did not give the query's vector within the timeout, failed, or is down. A model container that restarts fires it for the searches of those seconds. An outage sends one message; one after a quiet minute sends another.`,
      next: `Check the search-model container's health and logs on the server (x402-compose ${networkSuffix(network)} ps search-model, then logs search-model), then search_words_only in /x402/${c.envName}/app with Logs Insights for its cause.`,
      noData: SILENT_EVENT,
    },
  });

  // The model's health from the facilitator's own check every 30 s (ADR 0014): with no searches and
  // no catalog writes, the two alarms beside this one never fire, so a model in a restart loop
  // would go unseen. Five minutes, as rpc-stalled waits, so a restart's few seconds don't fire it.
  f.level("search-model-down", {
    group: "facilitator",
    network,
    signal: { catalog: "search_model_up" },
    statistic: "Maximum",
    periodMinutes: 1,
    periods: 5,
    comparison: "<",
    threshold: 1,
    description: {
      what: `The search model on ${network} has not answered the facilitator's health check for 5 minutes, whether anyone searched or not: search runs on words alone and no listing gets a vector.`,
      next: `Check the search-model container on the server (x402-compose ${networkSuffix(network)} ps search-model, then logs search-model): a restart loop, out of memory, or an image without the model.`,
      noData: "Keeps its state; facilitator-silent covers a stopped process.",
    },
  });

  // A fused query over 1 s (ADR 0014): the exact scan grows with the catalog, and at the 2 s
  // statement timeout searches turn into 500s. Each slow one is worth a message, as the sign to
  // measure the scan on the server and index it.
  f.event("search-slow", {
    group: "facilitator",
    network,
    signal: { catalog: "search_slow_total" },
    periods: 1,
    description: {
      what: `A Bazaar search by meaning on ${network} took over 1 s in the database: the exact scan of every listing's vector grows with the catalog, and at 2 s searches fail with a 500. Searches still answer.`,
      next: `Read search_slow in /x402/${c.envName}/app with Logs Insights for its time and hits, then measure the scan on the server and choose an index (ADR 0014, HNSW, or a cap on the nearest vectors).`,
      noData: SILENT_EVENT,
    },
  });

  // A listing the model fails on while it answers stays out of search by meaning until its text
  // changes or the facilitator restarts (ADR 0014), so each failure is worth a message.
  f.event("search-vector-failed", {
    group: "facilitator",
    network,
    signal: { catalog: "search_vector_failures_total" },
    periods: 1,
    description: {
      what: `The search model on ${network}, while it answered its health check, gave no vector for a listing, or the vectors' loop could not read the cards: search by meaning leaves the listing out and answers partial. A model that is down fires search-model-down instead, and the loop resumes within 30 s of its return.`,
      next: `Read search_vector_failed and search_vectors_read_failed in /x402/${c.envName}/app with Logs Insights for the listing and the cause, then the search-model container's health (x402-compose ${networkSuffix(network)} ps search-model). A listing that failed on its own text is tried again when its text changes or after a restart of x402@${networkSuffix(network)}.`,
      noData: SILENT_EVENT,
    },
  });
}

export function addSettlementAlarms(f: Alarms, c: EnvironmentConfig): void {
  const t = c.thresholds;

  for (const network of c.networks) addAnswerAlarms(f, c, network);

  for (const network of c.networks) {
    const on = { network };

    f.level("pending", {
      group: "facilitator",
      network,
      severity: "critical",
      signal: { catalog: "settlement_oldest_open_seconds", dims: on },
      statistic: "Maximum",
      periodMinutes: 1,
      periods: 3,
      comparison: ">",
      threshold: t.pendingSeconds,
      description: {
        what: `A settlement on ${network} has been open for over ${t.pendingSeconds} s, past the 750 s a record can last at the cap: reconciliation is not closing it. A sweep that hangs after one that left nothing open reads 0 here; sweeps-stopped catches that.`,
        next: "Read settlement_reconcile_failed and reconcile_failed in the app logs, and the record's settlement_hashes. history-gone records are left out, but count again after a restart until a sweep reads their history.",
        noData: SILENT_LEVEL,
      },
    });

    f.level("channel-held", {
      group: "channelHeld",
      network,
      signal: { catalog: "channel_longest_hold_seconds", dims: on },
      statistic: "Maximum",
      periodMinutes: 1,
      periods: 1,
      comparison: ">",
      threshold: t.channelHeldSeconds,
      description: {
        what: `A channel on ${network} has been held by one settlement for over ${t.channelHeldSeconds} s; a default hold lasts up to about 426 s.`,
        next: "Find the settlement held open (settlement_oldest_open_seconds, the open records) and check the RPC; the log doesn't name the channel yet (task 0125). A channel that never frees shrinks the pool.",
        noData: SILENT_LEVEL,
      },
    });

    f.level("queue-waiting", {
      group: "facilitator",
      network,
      signal: { catalog: "pool_queued", dims: on },
      statistic: "Minimum",
      periodMinutes: 1,
      periods: 3,
      comparison: ">",
      threshold: 0,
      description: {
        what: `Settle on ${network} has waited for a free channel for 3 minutes, every sample of each minute: every channel is busy, out of the pool, or held back after a deploy (0090).`,
        next: "Check channel-quarantined and the traffic; add channels (docs/runbook.md, OpenBao) when it is load rather than faults that holds them.",
        noData: SILENT_LEVEL,
      },
    });

    f.level("channel-quarantined", {
      group: "facilitator",
      network,
      signal: { catalog: "pool_quarantined", dims: on },
      statistic: "Maximum",
      periodMinutes: 1,
      periods: 1,
      comparison: ">=",
      threshold: 1,
      description: {
        what: `A channel on ${network} was taken out of the pool since the facilitator started; the pool settles with fewer channels.`,
        next: "The RPC answered that the channel's account doesn't exist (a failed read keeps the channel): settlement_submit_failed names it (Account not found: <channel>). Check it on Horizon and re-create the channels if it is gone; a restart puts the channels back.",
        noData: SILENT_LEVEL,
      },
    });

    // One alarm per kind: an Event alarm stays in ALARM for its window, so one series for all
    // three let payer breakers opened with fresh accounts hide a pay_to or asset one.
    for (const [breaker, scope] of BREAKERS)
      f.event("breaker-opened", {
        group: "facilitator",
        network,
        severity: "critical",
        qualifier: breaker.replace("_", "-"),
        signal: { catalog: "spend_breaker_opened_total", dims: { network, breaker } },
        description: {
          what: `The ${breaker} spend breaker opened on ${network}: ${scope} failed on chain past its limit, and its payments are refused for the cool-down (0024).`,
          next: "Read spend_breaker_opened in the app logs for the scope, then the failures that tripped it.",
          noData: SILENT_EVENT,
        },
      });

    f.event("budget-nearing", {
      group: "facilitator",
      network,
      severity: "critical",
      signal: { catalog: "spend_budget_nearing_total", dims: on },
      periodMinutes: 5,
      periods: 4,
      description: {
        what: `A fee budget on ${network} (asset, other, free or global) passed its nearing level: at its limit, settlement for that scope stops until the window rolls (0024; free, every account on the free plan, 0107). The 4 five-minute periods match its 15-minute repeat.`,
        next: "Read spend_budget_nearing in the app logs for the scope, the used and max stroops; raise the budget only if the traffic is real.",
        noData: SILENT_EVENT,
      },
    });

    f.event("store-outage", {
      group: "facilitator",
      network,
      // The one Event alarm on metric math: two counters, one condition (G-alarm-list). FILL,
      // since a sum with a missing term has no value.
      signal: {
        expression: "FILL(records, 0) + FILL(spend, 0)",
        using: {
          records: { catalog: "settlement_record_failures_total", dims: on },
          spend: { catalog: "spend_store_failures_total", dims: on },
        },
      },
      description: {
        what: `A read or write to Postgres failed on ${network}: a settlement record or the spend store, an account's plan among its reads. Settle answers may be lost from the records, and the spend policy may be blind.`,
        next: `Check x402-db-${networkSuffix(network)}@${networkSuffix(network)} and its log, then settlement_record_failed and spend_store_failed in the app logs for the operation.`,
        noData: SILENT_EVENT,
      },
    });

    f.event("refused-after-verify", {
      group: "facilitator",
      network,
      signal: {
        catalog: "settlement_refused_after_verify_total",
        dims: { network, stage: "pool" },
      },
      description: {
        what: `Settle on ${network} refused, at the pool, a payment that verify had accepted: the fee went over its cap or the ledger bound passed while it waited.`,
        next: "Read settlement_refused_after_verify in the app logs for the reason; check queue-waiting and the fee settings.",
        noData: SILENT_EVENT,
      },
    });

    f.event("history-gone", {
      group: "facilitator",
      network,
      signal: { catalog: "settlement_history_gone_total", dims: on },
      description: {
        what: `A settlement record on ${network} has hashes the RPC's history no longer reaches; it stays open until an operator closes it. Every restart or deploy reports each such record again; this sends one message for them, so read the log for each record.`,
        next: "Match the settlementKey in settlement_history_gone against the records already being handled, check the hashes on Horizon, and close the record by hand (0019 decision 22).",
        noData: SILENT_EVENT,
      },
    });

    f.event("landed-after-expired", {
      group: "facilitator",
      network,
      severity: "critical",
      signal: { catalog: "settlement_landed_after_expired_total", dims: on },
      description: {
        what: `A transaction on ${network} landed after its record was marked expired: the payer may have been told the payment failed while it settled.`,
        next: "Read settlement_landed_after_expired in the app logs for the record, and reconcile it with the payer.",
        noData: SILENT_EVENT,
      },
    });

    f.level("sweeps-stopped", {
      group: "facilitator",
      network,
      severity: "critical",
      signal: { catalog: "settlement_sweeps_total", dims: { network, outcome: "listed" } },
      statistic: "Sum",
      periodMinutes: 1,
      periods: 5,
      comparison: "<",
      threshold: 1,
      description: {
        what: `No reconciliation sweep on ${network} listed the open records for 5 minutes: sweeps fail or hang, so a stuck settlement stays stuck. A live process writes 0 here.`,
        next: `Read reconcile_failed in the app logs; restart x402@${networkSuffix(network)} if a sweep hangs.`,
        noData: SILENT_LEVEL,
      },
    });

    // A payment that failed with nothing of ours to blame by the other alarms (Karol's review of
    // #114, point 1): `failure-ours` needs a fee, `pending` a record past 750 s, `http-500` a 500.
    f.event("settlement-expired", {
      group: "facilitator",
      network,
      signal: { catalog: "settlement_reconciled_total", dims: { network, state: "expired" } },
      description: {
        what: `A settlement on ${network} expired: reconciliation found no transaction of it landed by its ledger bound, so the payer's payment did not settle and the payer has to sign a new one. One is rare; several mean submissions don't land.`,
        next: "Read reconcile_finished and the record's settlement_hashes for its attempts, then the send-retry count (pool_events_total by type, in Prometheus on the monitoring VM; a count only, task 0125) and the RPC around that time.",
        noData: SILENT_EVENT,
      },
    });

    f.event("submit-failed", {
      group: "facilitator",
      network,
      signal: { catalog: "settlement_submit_failures_total", dims: on },
      description: {
        what: `Settle on ${network} failed with unexpected_settle_error before anything was sent: the payer got status 200 with success false, which http-500 doesn't see.`,
        next: "Read settlement_submit_failed in the app logs for the error; it is a bug or an outage we don't classify yet.",
        noData: SILENT_EVENT,
      },
    });

    f.event("hook-failures", {
      group: "facilitator",
      network,
      signal: { catalog: "settlement_hook_failures_total", dims: on },
      description: {
        what: `A settlement hook threw on ${network}: the spend policy's fee count, failure count or breaker may have missed a final settlement, so budgets and breakers undercount.`,
        next: "Read settlement_hook_failed in the app logs for the hook and the error, and spend_store_failed if the store is the cause.",
        noData: SILENT_EVENT,
      },
    });

    // The pruner also clears a client's data from settlement records (0112): a failure that lasts
    // keeps it past the time the privacy policy promises, with nothing else to show it.
    f.event("prune-failed", {
      group: "facilitator",
      network,
      signal: { catalog: "store_prune_failures_total" },
      description: {
        what: `The pruner on ${network} failed to delete or clear old rows: spend reservations, rate-limit windows, listing attempts, refused settlements, or a client's data in settlement records (0112). Those rows stay until a tick succeeds, so a failure that repeats keeps a client's data past its 24 hours or 31 days.`,
        next: `Read store_prune_failed in /x402/${c.envName}/app with Logs Insights for the table and the error, then the database (store-outage).`,
        noData: SILENT_EVENT,
      },
    });

    f.event("signer-failures", {
      group: "facilitator",
      network,
      signal: { catalog: "signer_failures_total", dims: on },
      description: {
        what: `OpenBao did not give a usable signature on ${network} (sealed, denied or a wrong key): settlement fails. The check after start counts each retry; this sends one message for them.`,
        next: "Read signer_failed in the app logs for the reason and step, then OpenBao's status and audit log (docs/runbook.md, OpenBao).",
        noData: SILENT_EVENT,
      },
    });

    f.level("rpc-on-fallback", {
      group: "facilitator",
      network,
      signal: { catalog: "rpc_on_fallback", dims: on },
      statistic: "Minimum",
      periodMinutes: 1,
      periods: 15,
      comparison: ">=",
      threshold: 1,
      description: {
        what: `The facilitator's RPC on ${network} has run on a fallback endpoint for 15 minutes, every sample: a lagging fallback answers valid payments with rejections. Its OK is the recovery.`,
        next: "Read rpc_failover in the app logs for why endpoint 0 failed, then fix it or reorder RPC_URLS.",
        noData: SILENT_LEVEL,
      },
    });

    f.event("pool-health", {
      group: "facilitator",
      network,
      signal: { catalog: "pool_events_total", dims: { network, type: "sequence-resync" } },
      periodMinutes: 5,
      periods: 3,
      threshold: t.sequenceResyncCount,
      description: {
        what: `Channels on ${network} resynced their sequence numbers ${t.sequenceResyncCount} or more times in 5 minutes: something else uses the channel accounts, or submissions keep failing.`,
        next: "pool_events_total with type sequence-resync shows when; the log doesn't name the channels yet (task 0125), so read the channel accounts' transactions on Horizon. Make sure no other process holds the facilitator key.",
        noData: SILENT_EVENT,
      },
    });

    f.event("failure-ours", {
      group: "facilitator",
      network,
      signal: { catalog: "spend_failure_attributed_total", dims: { network, fault: "ours" } },
      description: {
        what: `A settlement on ${network} failed for a reason attributed to us, not to the payer, the seller or the asset.`,
        next: "Read spend_failure_ours in the app logs for the reason.",
        noData: SILENT_EVENT,
      },
    });

    f.event("commit-unmatched", {
      group: "facilitator",
      network,
      severity: "critical",
      signal: { catalog: "spend_commit_unmatched_total", dims: on },
      description: {
        what: `A settled fee on ${network} counts against no budget: its reservation was never made or was pruned meanwhile, so the fee budgets undercount.`,
        next: "Read spend_commit_unmatched in the app logs for the key and state, and compare with the settlement record.",
        noData: SILENT_EVENT,
      },
    });

    // Task 0109: settlements hold a used proxy's TTL just under 30 days (the contract's
    // TTL_EXTEND_TO), so the alarm is below that, and stays quiet while traffic keeps it there.
    f.level("upto-proxy-ttl", {
      group: "facilitator",
      network,
      signal: { catalog: "upto_proxy_ttl_ledgers", dims: on },
      statistic: "Minimum",
      periodMinutes: 60,
      periods: 1,
      comparison: "<",
      threshold: UPTO_PROXY_TTL_ALARM_LEDGERS,
      description: {
        what: `The UptoProxy on ${network} has under 28 days (${UPTO_PROXY_TTL_ALARM_LEDGERS} ledgers) before its instance or code is archived, the RPC no longer finds it, or no read has reached it in the 3 tries (about 2 hours) since the facilitator started. Settlements extend it only while about one upto payment an hour comes in. Once archived, every upto settlement would pay for a restore first, over the fee ceiling, so upto stops on ${network}; exact goes on.`,
        next: "Extend the proxy's instance and code as docs/runbook.md, Extending the UptoProxy's TTL, says: any funded account can. The alarm's value is the ledgers left, at 5 s a ledger.",
        noData:
          "Keeps its state; facilitator-silent covers a stopped process. Only a process that settles upto has it.",
      },
    });
  }
}

/** 28 days at 5 s a ledger: under the 30 days (518,400 ledgers) settlements extend the proxy to. */
export const UPTO_PROXY_TTL_ALARM_LEDGERS = 483_840;
