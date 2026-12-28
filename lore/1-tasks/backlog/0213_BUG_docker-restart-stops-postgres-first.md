---
id: "0213"
title: "A Docker restart stopped Postgres and OpenBao before the facilitator drained: find what restarted it and keep the order"
type: BUG
status: backlog
owner:
related_adr: ["0011"]
related_tasks: ["0026", "0139", "0166"]
tags: [facilitator, deploy, operations, priority-high, effort-small, platform]
links:
  - ../../../docs/runbook.md
history:
  - date: "2026-12-28"
    status: backlog
    who: karolkow
    note: >
      Raised from the review of the alarms of 2026-12-24 to 2026-12-28: every x402 container
      stopped at once on 2026-12-25 07:00:16 UTC, with no deploy, no reboot and no alarm.
---

# A Docker restart stopped Postgres and OpenBao before the facilitator drained

## Summary

On 2026-12-25 at 07:00:16 UTC the x402 containers on the server stopped and started again. The
databases got their stop signal before the facilitators did, so the drain ran without a store. No
payment was in flight. With one in flight, the facilitator could not have written its outcome.
Find what restarted the containers, and make the stop order hold.

## Context

What the runbook promises ("Reboots and Docker upgrades"): the facilitator stops first and drains
for up to 180 s while Postgres, the tunnel and OpenBao are still up.

What the logs in `/x402/production/app` show, all UTC:

| Time | What happened |
| --- | --- |
| 07:00:16.061 and .067 | both Postgres containers receive a fast shutdown request |
| 07:00:16.063 and .070 | both facilitators log `store_connection_error` |
| 07:00:16.105 | OpenBao is sealed |
| 07:00:16.177 | both facilitators log `shutdown_started`, about 0.1 s after the databases |
| 07:00:16.213 and .441 | `lease_release_failed` on mainnet and testnet: the store is gone |
| 07:00:21.007 and 24.465 | testnet, then mainnet, listens again |
| 07:00:44.470 | mainnet acquires its channel lease, 28 s after the stop |

- Not a reboot: `node_boot_time_seconds` did not change. Not a deploy: GitHub Actions ran only the
  board's workflow that day.
- The metrics agent, node_exporter and the router restarted too, which points at Docker itself.
- Hypothesis, not checked: the daily `unattended-upgrades` run installed a library and
  `needrestart` restarted `docker.service`. Docker's own package is not in the allowed origins
  (the explorer's `infra-hetzner/ansible/roles/security`). The host's journal does not ship to
  CloudWatch, so only the server can say.
- No alarm fired: the outage was shorter than their thresholds.
- `x402@.service` has `After=` on the database and OpenBao units and `PartOf=docker.service`, so
  systemd should stop it first. Why it did not is the question of step 2.

## Implementation Plan

### Step 1: Name the cause, on the server, read only

```sh
sudo journalctl -u docker -u containerd -u apt-daily-upgrade --since "2026-12-25 06:50 UTC" --until "2026-12-25 07:05 UTC"
sudo grep -A6 "2026-12-25" /var/log/apt/history.log
```

### Step 2: Find why the order did not hold

From the same window, read the stop order of `x402@*`, `x402-db-*` and `x402-openbao`. Reproduce
the restart away from production before changing a unit.

### Step 3: Fix

Decide between keeping the restart to a planned moment and making the order hold in any restart.
The server's base setup belongs to the explorer's repository; the units belong to this one.

## Acceptance Criteria

- [ ] What restarted the containers is named, with its journal lines.
- [ ] In a rehearsed Docker restart, each facilitator logs `shutdown_drained` before its Postgres
      logs the shutdown request, and no `lease_release_failed` appears.
- [ ] A restart of Docker by an automatic update either cannot happen or keeps that order.
- [ ] The runbook's "Reboots and Docker upgrades" says what really happens.

## Notes

- 0166 covers a pending reboot, not a restart of Docker.
