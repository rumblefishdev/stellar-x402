---
id: "0109"
title: "Alarm on the UptoProxy's TTL before it is archived"
type: FEATURE
status: backlog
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
      is to rerun deploy-contract.sh by hand, with a runbook step. No keeper for the proxy.
---

# Alarm on the UptoProxy's TTL before it is archived

## Summary

An archived UptoProxy instance or code stops `upto` settlement until someone restores it. Nothing
reads its TTL today. 0027 deferred the alarm, since `upto` doesn't reach `/settle` yet, so this
task keeps it from being lost when 0027 is archived.

## Context

- From 0035, carried in 0027: settlements hold a used proxy's TTL at or just under
  `TTL_EXTEND_TO` (518,400 ledgers), so an alarm at that value would stay on.
- 0027's off-server check is where it runs: it already reads the network every 5 minutes, off the
  server.
- **A quiet proxy pays no rent** (0176, 2026-12-08). `settle_upto` adds at most 720 ledgers
  (about 1 hour) per call, and only below 30 days, so it keeps pace only with about one `upto`
  settlement an hour. With fewer, the TTL falls toward archival.
- `deploy/scripts/deploy-contract.sh upto-proxy` extends the instance and code to the network's
  maximum TTL on every run, including on a proxy already deployed. Read on 2026-12-08 (protocol
  30): mainnet's maximum is 3,110,400 ledgers (about 180 days) and its minimum persistent TTL
  2,073,600 (120 days). The testnet proxy `CDPHI4JY…` had 155 days left. So a proxy nobody uses
  needs its rent paid by hand about twice a year.
- An archived proxy makes the next settlement pay for a restore first, far over the fee ceiling,
  so the facilitator refuses `upto` payments until someone restores or extends it.

## Implementation

- Start once `upto` reaches `/settle` and the deployed config names the proxy.
- In the off-server check, read the proxy's instance and code TTL in ledgers, and publish the
  lower one.
- Alarm well below `TTL_EXTEND_TO`, for example under 14 days of ledgers, with the message naming
  the fix: rerun `deploy/scripts/deploy-contract.sh upto-proxy` on that network, which tops the
  instance and code up to the maximum.
- Add that step to the runbook. Paying the rent by hand is the chosen way for a quiet proxy, not a
  keeper in the facilitator (0176): it is needed about twice a year, with a command we already
  have.

## Acceptance Criteria

- [ ] Given a proxy whose instance or code TTL falls below the threshold, when the off-server
      check runs, then an alarm fires with the extend step
- [ ] Given a proxy kept extended by settlements, when the check runs, then it doesn't fire
- [ ] The runbook has the extend step, and rerunning `deploy-contract.sh upto-proxy` on a deployed
      proxy raises both its instance's and its code's TTL to the maximum
