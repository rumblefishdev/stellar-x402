---
id: "0202"
title: "Alarm on the link verifier's TTL before it is archived"
type: FEATURE
status: backlog
related_adr: ["0018"]
related_tasks: ["0015", "0139"]
tags: ["alarms", "payments", "effort-small", "priority-low"]
links: []
history:
  - date: 2026-12-21
    status: backlog
    who: okarcz
    note: "Spawned from 0015 slice 5 PR 2 (decision 9): the gauge ships there, the alarm here."
---

# Alarm on the link verifier's TTL before it is archived

## Summary

The link verifier (`contracts/link-verifier`, 0015 slice 5 PR 2) lets a contract payTo link
itself. The facilitator only simulates it, so no sent transaction renews its TTL. The facilitator
reads it daily and sets the `link_verifier_ttl_ledgers` gauge. Nothing alarms on that gauge yet.

## Context

0015 slice 5 PR 2, decision 6, meant an alarm on the `link_verifier_ttl_low` log line. The
facilitator's alarms are rules on metrics, made from the alarm rows in `infra/src/lib/alarms/`, so
decision 9 put a gauge in PR 2 and the alarm here. A deploy extends the verifier to the network's
maximum, about 180 days, so the first alarm can't come sooner than that after the deploy.

**Lower stakes than first thought** (code review of PR 2, 2026-12-21): since Protocol 23 a
simulation restores archived entries itself, so an archived verifier still proves. It fails only
if the RPC falls back to asking for a restore by hand, which answers 503
`link_verifier_unavailable` until someone restores it, or once state archival moves old entries
out of the network's reach. Weigh that against the alarm's cost; folding the reading into 0109's
alarm may be enough.

## Implementation

- An alarm row (level shape) on `link_verifier_ttl_ledgers` below 518,400 ledgers (30 days), per
  network; no data for over a day means the reading stopped, not a recovery.
- Its section in `docs/monitoring.md`: what it means, and the renewal, the runbook's "The link
  verifier's TTL" (`stellar contract extend` by the verifier's ID, never `deploy-contract.sh`,
  whose ID follows the build: 0109, 0203).
- Weigh folding it into 0109's alarm, a Prometheus rule on the facilitator's
  `upto_proxy_ttl_ledgers` gauge, which reads the UptoProxy's TTL the same way.
- The generated rules (`make rules` in `infra/`) and the infra tests.
- A drill that fires it, as 0139 asks of every alarm.

## Acceptance Criteria

- [ ] The alarm fires when the gauge is under 30 days of ledgers
- [ ] `docs/monitoring.md` has its section, and the metrics table names it
- [ ] A drill fired it once
