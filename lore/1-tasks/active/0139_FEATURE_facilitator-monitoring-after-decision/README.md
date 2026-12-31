---
id: "0139"
title: "Carry out the monitoring decision for the facilitator, with every alarm fired again"
type: FEATURE
status: active
owner: stkrolikiewicz
milestone: 2
related_adr: ["0011"]
related_tasks: ["0138", "0027", "0089", "0109", "0118", "0125", "0127", "0010", "0184"]
tags: [monitoring, alarms, cost, priority-medium, effort-large, platform]
links:
  - ../../../../docs/monitoring.md
  - ../../../../docs/adr/0011-facilitator-hosting.md
history:
  - date: "2026-11-12"
    status: backlog
    who: claude
    note: >
      Created with okarcz from the Milestone 2 plan. Waits on 0138's decision.
  - date: "2026-11-17"
    status: active
    who: stkrolikiewicz
    note: >
      Started with the monitoring VM, bought on 2026-11-17 (CPX12 in Helsinki). The decision is
      the ADR 0011 amendment in PR #186.
  - date: "2026-11-19"
    status: active
    who: stkrolikiewicz
    note: >
      Step 4: the log-only fields of 21 metrics become labels through the catalog's
      `fieldValues`, the rest stay in app lines, and Adam's three points from #200 are recorded
      ([S-log-only-fields](notes/S-log-only-fields.md)).
  - date: "2026-11-19"
    status: active
    who: stkrolikiewicz
    note: >
      Step 6, the rules: `make rules` in `infra/` writes `deploy/metrics/rules/x402-production.yml`
      from the alarm rows, `network` a label and the Event rows one rule, with the server rules
      for liveness, stamps, textfiles and the agent. Alertmanager's routes and the heartbeat come
      next.
  - date: "2026-11-20"
    status: active
    who: stkrolikiewicz
    note: >
      Severity and repeat intervals decided for Alertmanager's routes (Design Decisions 1 and 2),
      after Karol's review of #211. His points for the switch are under "For the switch".
  - date: "2026-11-24"
    status: active
    who: stkrolikiewicz
    note: >
      Heartbeat on: the VM's Watchdog reaches the topic every minute through IAM Roles Anywhere
      (soroban-infrastructure#19), the alarm on since 12:48 UTC, drilled by stopping
      Alertmanager (ALARM 20 minutes later, docs/monitoring.md, Drills). The switch's plan and
      drill are in [G-switch-plan](notes/G-switch-plan.md).
  - date: "2026-11-25"
    status: active
    who: claude
    note: >
      The switch: promotions 7 (#251) and 8 (#253, #241 alone), the rules on the VM at
      b7f08ac0 (soroban-infrastructure#20, #21), #242's alarms deploy deleting 31. Every rule
      drilled the same day; the heartbeat drilled again after Amazon Q's Slack token, inactive
      since 2026-11-20, was authorized again. AC 2 to 4 met; the cost check starts 2026-11-26.
  - date: "2026-12-03"
    status: active
    who: stkrolikiewicz
    note: >
      AC 1 measured by inventory, as in 0138: ~$8.30 a month (20 metrics, 22 alarms) against
      $8, the invoice flat from 26.11 to 30.11
      ([R-cost-check-2026-12-03](notes/R-cost-check-2026-12-03.md)). Not met yet.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Criterion handed over from 0010: an alarm for settlements the network refuses or drops, before
      mainnet.
---

# Carry out the monitoring decision for the facilitator, with every alarm fired again

## Summary

As the team running the facilitator, we want its monitoring to cost the amount 0138 set, without
losing an alarm that protects money or a payment.

## Context

- 0138 decided (ADR 0011 amendment, PR #186): Prometheus and Alertmanager on a separate Hetzner
  Cloud VM (CPX12 in Helsinki, bought 2026-11-17), an agent on ch-prod-01 sending to it over
  `remote_write`, and CloudWatch keeping the logs, `x402-watch` and a heartbeat. The target is
  x402's CloudWatch at or under $8 a month. This task does the work for the facilitator only.
- `docs/monitoring.md` lists every metric and alarm (0027). Several alarms guard money: low
  balance, budgets, breakers, quarantined channels, pending settlements.
- The AWS account is shared with the explorer team; changes to it are agreed with them first.
- Alarm tasks still open build on whatever this leaves: 0089, 0109, 0118, 0125, 0127.

## Implementation Plan

- Change the metrics, logs and alarms as 0138 decided, behind the typed metric catalog
  ([order](../../archive/0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/S-decision-draft.md#order-0139)).
- Switch in one change: the rules go on, and the EMF adapter and the old CloudWatch alarms go
  off. No period runs both (decided 2026-11-17 in 0138). Every rule is drilled right after the
  switch, and one that fails its drill is fixed forward.
- A heartbeat in CloudWatch that fires when the monitoring VM or its Alertmanager goes silent.
- Update `docs/monitoring.md` and the runbook.

## Acceptance Criteria

- [ ] Given a full month (or a measured week scaled to one), when x402's CloudWatch bill is read,
      then it is at or under $8 a month, with the monitoring VM on CPX12 (0138's target)
- [x] Given every alarm in `docs/monitoring.md`, when the drill runs, then each has fired once in
      the new setup, and the drill is recorded (2026-11-25; `agent-behind`, `disk-root`, `memory`
      and `agent-certificate` not fired live, each with its reason in docs/monitoring.md)
- [x] The switch is one change, with no period running both the old alarms and the new rules,
      and every rule's drill follows it the same day (2026-11-25: rules on 13:43, 31 alarms gone
      13:45 UTC, drill 14:00 to 15:24)
- [x] Given the monitoring VM or its Alertmanager stops, then a CloudWatch alarm fires from
      outside it, shown once (2026-11-25; on 2026-11-24 it fired but never reached Slack)
- [x] `docs/monitoring.md` and the runbook describe the new setup, and ADR 0011 matches it
      (2026-11-25, amended for the three deploys and Grafana behind Access)
- [ ] Given the network refuses or drops several settlements in a short time, also when the pool
      itself ends them, then an alarm fires, shown once (from 0010, before mainnet;
      [below](#settlements-the-network-refuses-or-drops))

## Design Decisions

1. **`severity` on every rule (2026-11-20).** `critical` for what would page on mainnet,
   `warning` for Slack only, `none` for the Watchdog (kube-prometheus' values, Karol's point 7 on
   #211). `critical`: `pending`, the three `breaker-opened-*`, `budget-nearing` (ADR 0011's money
   alerts), `sweeps-stopped`, `landed-after-expired`, `commit-unmatched` (0138's D1 default),
   `facilitator-silent`, `gauge-stale` (D2's default), and since 0049 `pool-health` (a transaction
   on our accounts that we have no record of). It is a field of the alarm row, next to
   its threshold, default `warning`, which CloudWatch ignores; on the Event rule each branch sets
   it, as `check`. The phone route (D11) then matches `severity="critical"`, not a list of checks.
2. **Repeat intervals (2026-11-20).** `warning` 24 h, `critical` 1 h; the Watchdog's route keeps
   1 min (ADR 0011). CloudWatch never repeats, so a day is the nearest to what the team has, and a
   standing alert still comes back once a day. An Event alert resolves after its 15-minute window
   with no resolved message, so it never repeats. All routes: `group_wait` 30 s,
   `group_interval` 5 min, `group_by` `[alertname, check, network, project]`.
3. **The last counts before an exit are lost to the alerts (2026-11-24).** The agent scrapes
   `/metrics` every 15 s, so a count made after the last scrape and before the process exits (the
   end of a drain, a crash) never reaches the VM: an Event check (`breaker-opened-*`,
   `landed-after-expired`, `commit-unmatched`) for it sends no alert. EMF wrote those at once and
   flushed at the exit. Accepted, at most 15 s of counts: the app line still reaches the logs, so
   the record is kept and only the alert is lost (Adam's review of #241).
4. **The switch leaves a window ADR 0011 rules out (2026-11-24).** ADR 0011 has the EMF adapter
   and the `x402-facilitator` alarms go in the same change that turns the rules on. On the day
   they are three deploys (G-switch-plan): the facilitator stops writing EMF at step 1, and the
   rules go on at step 3, so between them nothing watches its metrics. Accepted with only testnet
   in production (Adam's and Oskar's reviews of #240), and kept to one playbook run by having
   soroban-infrastructure#20 merged before the day. CloudWatch's `facilitator-silent` posts to
   Slack after 15 minutes of it: expected, not an outage. The other half of the ADR holds: no
   period runs both the old alarms and the rules.
5. **No combined `watch-findings` alarm (2026-11-27).** 0138's
   [G-alarm-signals](../../archive/0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/G-alarm-signals-and-triage-runbooks.md)
   proposed folding `x402-watch`'s findings (`protocol-changed-*`, `protocol-upgrade-coming-*`,
   `log-volume-*`, `upstream-changed`, `upstream-silent`) into one CloudWatch alarm, CW3. Not
   built: `route()` keeps every `x402-watch` row as its own CloudWatch alarm. One alarm in ALARM
   sends nothing for a second finding, so the fold needs the Lambda to hold findings in SSM and
   post each new one itself, with broader IAM: our own alerting in a Lambda, to save about
   $0.50 a month. Each alarm also keeps its own history, runbook text and silencing. Revisit if
   `x402-watch` grows to dozens of findings or moves to Prometheus, where Alertmanager groups
   them. Asked by Oskar before turning the `upstream` group on (0026).
6. **`certificate` and `credentials-stale` keep no CloudWatch witness of their own (2026-12-01).**
   Both stay in CloudWatch to page when the monitoring VM can't (ADR 0011), and both read the
   host probe's EMF lines. With the probe stopped they keep their last state, and only
   `x402-textfile-stale` on the VM sees it. Risk accepted: it takes the probe stopped and the VM
   down while the certificate runs out (30 days of warning) or the hourly credentials fail. A
   `probe-silent` alarm back in CloudWatch would page twice for one stopped probe while the VM
   runs. Their descriptions name `x402-textfile-stale` instead of `probe-silent`, which left
   CloudWatch with the switch (#277). Revisit if the probe or the VM is found stopped for a day.

## Settlements the network refuses or drops

From 0010. The fee bid is now a fixed 1,000 stroops per operation and no longer follows the market. If
ledger prices stay above it, most settlements fail, and no alarm says so:

- `settlement-expired` reads `settlement_reconciled_total`, so it sees only what reconciliation ends.
  A settlement the pool ends itself, refused by the network (`…_transaction_submission_failed`) or
  past its bound (`…_transaction_expired`), reaches only `settlement_outcomes_total`.
- No rule reads `settlement_outcomes_total`; it is on the dashboard only.
- Its `result="error"` can't be the signal alone: it also counts refusals that are the payer's
  fault. The `reason` that tells them apart is a log field, not a label
  ([S-log-only-fields](notes/S-log-only-fields.md)). These two reasons need a label or a counter.

Mainnet's worst day so far, 2025-04-16, had about 30% of its sampled ledgers above 1,000 stroops. 0184 sends
such a settlement again; the alarm is still needed when the price stays high.

## For the switch

From Karol's review of #211:
- The split of what moves and what stays lives only in `rules.ts` (`STAYS`, `REPLACED`); the
  switch must turn off exactly the CloudWatch alarms that moved.
- No rule reads `prometheus_remote_storage_*`, which `deploy/metrics/prometheus.yml` names "for
  the VM's rules".
- `docs/monitoring.md`'s `facilitator-silent` and `gauges-silent` sections describe the CloudWatch
  alarms, while the Prometheus rules of those names point at them.
