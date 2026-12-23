---
id: "0109"
title: "Alarm on the UptoProxy's TTL before it is archived"
type: FEATURE
status: completed
owner: akot
milestone: 1
related_adr: ["0011"]
related_tasks: ["0027", "0035", "0176"]
tags: [facilitator, monitoring, upto, priority-low, effort-small, platform]
links:
  - ../archive/0027_FEATURE_alerts-and-metrics/notes/G-alarm-list.md
history:
  - date: "2026-11-03"
    status: backlog
    who: akot
    note: "Spawned from 0027's deferred list (Oskar's review of PR #111), first added to 0027 from 0035's future work."
  - date: "2026-12-08"
    status: backlog
    who: okarcz
    note: >
      Widened from 0176: during a quiet stretch nothing pays the proxy's rent, so the alarm's fix
      is a stellar contract extend by hand, with a runbook step. No keeper for the proxy.
  - date: "2026-12-21"
    status: active
    who: akot
    note: "Started: upto reaches /settle (#391, #393) and UPTO_PROXY names the testnet proxy."
  - date: "2026-12-23"
    status: completed
    who: akot
    note: >
      PR #415 merged on 2026-12-23. All three criteria met: the promtool scenario fires under 28
      days and stays quiet just under 30, and the runbook's extend step ran on testnet. The rule
      reaches the server with the next deploy after the fourteenth.
---

# Alarm on the UptoProxy's TTL before it is archived

## Summary

An archived UptoProxy instance or code stops `upto` settlement until someone restores it. Nothing
reads its TTL today. 0027 deferred the alarm, since `upto` doesn't reach `/settle` yet, so this
task keeps it from being lost when 0027 is archived.

## Context

- From 0035, carried in 0027: settlements hold a used proxy's TTL at or just under
  `TTL_EXTEND_TO` (518,400 ledgers), so an alarm at that value would stay on.
- The task first named 0027's off-server check, which reads the network every 5 minutes off the
  server and publishes to CloudWatch. Since 0139's switch, CloudWatch keeps only what must fire
  with the server down, so the alarm is a facilitator gauge and a Prometheus rule instead
  (Implementation, decision 1).
- **A quiet proxy pays no rent** (0176, 2026-12-08). `settle_upto` adds at most 720 ledgers
  (about 1 hour) per call, and only below 30 days, so it keeps pace only with about one `upto`
  settlement an hour. With fewer, the TTL falls toward archival.
- A deployment extends the instance and code to the network's maximum TTL. Read on 2026-12-08
  (protocol 30): mainnet's maximum is 3,110,400 ledgers (about 180 days) and its minimum
  persistent TTL 2,073,600 (120 days). The testnet proxy `CDPHI4JY…` had 155 days left. So a proxy
  nobody uses needs its rent paid by hand about twice a year.
- `deploy/scripts/deploy-contract.sh` is not the way to pay it: it runs on testnet only, and the
  contract ID it extends comes from the local deployer key and a fresh build, so another key or
  stellar-cli version deploys and extends a second proxy (Stan, #337).
- An archived proxy makes the next settlement pay for a restore first, far over the fee ceiling,
  so the facilitator refuses `upto` payments until someone restores it.

## Implementation

Trimmed with the team on 2026-12-21 (too many alarms across our projects): one alarm, quiet until
a month before archival, as a Prometheus rule on the monitoring VM rather than a CloudWatch alarm
from the off-server check, so it costs nothing.

- The facilitator reads the proxy's instance and code TTL every hour and serves the lower one as
  the gauge `upto_proxy_ttl_ledgers`, only in a process with `UPTO_VERIFY` on.
- One alarm row, `upto-proxy-ttl`: `Minimum` below 483,840 ledgers (28 days) over an hour. It
  becomes the rule `x402-upto-proxy-ttl`; its message points to the runbook step.
- The runbook step: `stellar contract extend` of the instance (`--id`) and the code (`--wasm` of
  the fetched contract), from any funded account, up to the maximum TTL. Paying the rent by hand
  is the chosen way for a quiet proxy, not a keeper in the facilitator (0176).

## Acceptance Criteria

- [x] Given a proxy whose instance or code TTL falls below 28 days, then `x402-upto-proxy-ttl`
      fires with the extend step (`deploy/metrics/rules/upto-proxy-ttl.test.yml`)
- [x] Given a proxy kept extended by settlements, just under 30 days, then it doesn't fire (same
      scenario)
- [x] The runbook has the extend step, and running it from an account other than the deployer's
      raises both the deployed proxy's instance TTL and its code TTL to the maximum (2026-12-21,
      below)

## Implementation Notes

- `apps/facilitator/src/settlement/proxy-ttl.ts`: `createProxyTtl` reads the instance entry, then
  the code entry by the instance's wasm hash, and keeps `min(liveUntil) - latestLedger`. Between
  reads, and after a failed one (`upto_proxy_ttl_read_failed`), the value counts down from the
  last good read at 5 s a ledger. No sample before the first read; 0 when either entry is gone.
- `main.ts`: built in `compose()` when `checks.upto` exists, started with `rpcStall`, stopped on
  close and on a failed start.
- Catalog: `upto_proxy_ttl_ledgers` (facilitator, gauge, None, network). Alarm row in
  `infra/src/lib/alarms/settlement.ts`, group `facilitator`; `route` sends it to Prometheus.
- Docs: `docs/monitoring.md` (section, metric row, on with the next rules deploy),
  `docs/runbook.md` (Extending the UptoProxy's TTL), and 0027's G-alarm-list and G-metrics.
- Testnet, 2026-12-21: `test/live/upto-proxy-ttl.ts` on a facilitator built by `main()` read
  2,454,096 ledgers (142 days), equal to the RPC's own read. The runbook's step, run with
  stellar-cli 30.1.0 from a fresh Friendbot account (`GAMVOQHM…5JTJ`), extended the instance from
  ledger 8,820,871 to 9,477,906 and the code to 9,477,907 (`max_entry_ttl` 3,110,400); the same
  run then read 3,110,389 ledgers, 180 days.
- Tests: `proxy-ttl.test.ts` (7), the gauge registration in `metrics-gauges.test.ts`, the promtool
  scenario (2 tests; fails with a 30-day threshold), and the infra and catalog lists.

## Design Decisions

### From Plan

1. **One alarm, as a Prometheus rule fed by a facilitator gauge**, not the off-server check in
   CloudWatch: since 0139, CloudWatch keeps only what must fire with the server down, and an alarm
   four weeks ahead doesn't. No Lambda section, no infra config, no CloudWatch cost.
2. **28 days, not 30 or 14.** Settlements hold a used proxy just under 30 days (`TTL_EXTEND_TO`),
   so 30 would stay on; 28 is still "a month before" and quiet while traffic holds it.
3. **No silence alarm of its own.** The value counts down between reads, so a failing read makes
   the alarm fire early, never late; a stopped process is `facilitator-silent`'s.

### Emerged

4. **Not in `gauges-silent`/`gauge-stale`.** Those expect every watched gauge on every network,
   and only testnet has a proxy, so mainnet would fire for ever. The countdown covers a failed
   read instead (decision 3). A start whose reads keep failing serves 0 after 3 tries (about 2
   hours), not nothing: otherwise the rule would resolve an alarm already firing (Oskar's review of
   #415; akot chose this over a failed-read alarm, keeping one alarm).
5. **The extend step fetches the deployed wasm** (`stellar contract fetch`) and extends it with
   `--wasm`, as `deploy-contract.sh` does, instead of `--wasm-hash`: it needs no hash from
   elsewhere, and it is the code the proxy runs.
6. **A proxy the RPC doesn't find reads 0**, so a testnet reset fires the alarm too; its section
   points to the reset runbook.
