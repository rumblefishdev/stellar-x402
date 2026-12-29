---
id: "0213"
title: "Ubuntu's automatic updates restart our services and stop Postgres before the facilitator drains"
type: BUG
status: completed
owner: karolkow
related_adr: ["0011"]
related_tasks: ["0026", "0139", "0166", "0195"]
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
  - date: "2026-12-28"
    status: backlog
    who: karolkow
    note: >
      The server's journal names the daily apt upgrade as the start of it. Docker itself was not
      restarted. The same happened on 2026-12-09.
  - date: "2026-12-28"
    status: backlog
    who: karolkow
    note: >
      The update was libc6, from apt's history. The choice of the fix is left to this task.
  - date: "2026-12-28"
    status: active
    who: karolkow
    note: "Activated."
  - date: "2026-12-28"
    status: completed
    who: karolkow
    note: >
      #436 merged: needrestart leaves every x402 unit alone. The file reaches the server with the
      next promotion and a playbook run; that run and its check on the server moved to 0195.
---

# Automatic updates restart our services and stop Postgres before the facilitator drains

## Summary

On 2026-12-25 at 07:00:16 UTC the x402 containers on the server stopped and started again. The
databases got their stop signal before the facilitators did, so the drain ran without a store. No
payment was in flight. With one in flight, its seller could have gone without an answer; the outcome
itself is safe, since a hash is stored before its transaction is sent and the next process reads its
result from the chain (`settle.ts`, `reconcile.ts`). `/settle` was down for 28 s on mainnet. It came
from Ubuntu's daily security upgrade, and it had happened on 2026-11-13 and 2026-12-09 too. Keep
that upgrade from restarting our services, or make the stop order hold when it does.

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

**What started it.** The server's journal for 2026-12-25, UTC:

| Time | Line |
| --- | --- |
| 06:59:57 | `Starting apt-daily-upgrade.service` |
| 07:00:11 to 07:00:15 | apt's history: `libc6` 2.39-0ubuntu8.13 to 2.39-0ubuntu8.14 |
| 07:00:15 | `Stopping containerd.service`, then started again |
| 07:00:16 | containers begin to exit |
| 07:00:20 | `Finished apt-daily-upgrade.service` |

- `dockerd` kept its process id through the whole window, so Docker did not restart, and
  `PartOf=docker.service` played no part. Not a reboot (`node_boot_time_seconds` did not change)
  and not a deploy.
- A restart of containerd alone does not stop containers: ClickHouse's, started on 2026-12-07, ran
  through those of 2026-12-09 and 2026-12-25. Something restarted our units.
- Confirmed on the server on 2026-12-28 (Step 1): `needrestart`, which Ubuntu runs after an
  upgrade, restarts the services that still use an old library. Its default configuration leaves out
  `docker` and leaves in containerd and every `x402*` unit, which is what happened.

**Why the order did not hold** (derived from the sources of needrestart 3.6 and systemd 255).
needrestart sorts the units by name and passes them to one `systemctl restart`. `systemctl` asks
for each unit in its own call, and `x402-db-*` sorts before `x402@*`. A stop waits only for units
that already have a job, so the database's stop starts before the facilitator's job exists. The
order in `After=` holds at a reboot, where all the jobs are made together.

**It is not the first time.** On 2026-12-09 at 06:46:51 UTC testnet shows the same picture:
Postgres gets its shutdown request at .310, the facilitator logs `shutdown_started` at .318 and
then `lease_release_failed`. These are the only two days with `lease_release_failed` in the 45
days before 2026-12-28. needrestart's log names a third restart of our units, on 2026-11-13 at
06:35 UTC; in what order they stopped then was not checked.

No alarm fired on 2026-12-25: the outage was shorter than their thresholds.

## Implementation Plan

### Step 1: Confirm needrestart, on the server, read only

```sh
sudo journalctl --no-pager --since "2026-12-25 07:00:10 UTC" --until "2026-12-25 07:00:25 UTC" | grep -E "systemd\[1\].*x402"
dpkg -l needrestart | tail -1
sudo grep -A3 'Restarting services' /var/log/unattended-upgrades/unattended-upgrades-dpkg.log
```

needrestart prints its `systemctl restart …` line into that last file. A line that names
`containerd.service` and the `x402` units confirms it.

Result, 2026-12-28: needrestart 3.6-7ubuntu4.6, no file of ours in `conf.d`. After the libc6
upgrade of 2026-12-25 07:00:11 UTC its log holds one `systemctl restart` that names
`containerd.service`, both `x402-db-*`, `x402-metrics`, `x402-openbao`, `x402-portal@`,
`x402-router@`, `x402-tunnel@` and both `x402@`. The journal shows the databases and OpenBao
stopping first and the tunnel last, after both facilitators.

### Step 2: Choose the fix (decided 2026-12-28: the first)

The first option removes the restart itself and leaves ADR 0011's `Wants=` as it is.

- Tell needrestart to leave `x402*` units alone: one file in `/etc/needrestart/conf.d/`, installed
  by this repository's playbook. An update then waits for each unit's next restart:
  a deploy for the facilitator, the router and the portal, a reboot for the others.
  The file's one line: `$nrconf{override_rc}{qr(^x402)} = 0;`
- Or make a restart of the database also stop the facilitator first (`Requires=` in place of
  `Wants=`). ADR 0011 chose `Wants=` on purpose, and each update would still stop payments.

### Step 3: Correct the docs

The runbook's "Reboots and Docker upgrades" and ADR 0011 describe a reboot and a Docker upgrade,
and neither names this third case.

### Step 4: Put it on the server

Merging protects nothing yet: the file reaches the server with the playbook, which runs from
`deploy/production`. The owner promotes and runs it, then checks that needrestart reads the file
(runbook, "Reboots and Docker upgrades").

## Acceptance Criteria

- [x] What restarted the containers is named, with its journal lines.
- [x] needrestart's part is confirmed on the server.
- [ ] An automatic update that touches a library our units use leaves every `x402*` unit running.
      Checked on the server after the first such update that follows the playbook run: needrestart's
      log lists them as deferred. (deferred to 0195: it needs a promotion and a playbook run)
- [x] The runbook and ADR 0011 name this case.

## Implementation Notes

- #436: `deploy/needrestart/x402.conf`, its copy task in the playbook,
  `deploy/test/needrestart.test.ts` (2 tests), the runbook and ADR 0011.
- In an Ubuntu 24.04 container, needrestart with the file left stand-ins for our units running.
- Real payments on testnet, 2026-12-28, through a facilitator run locally and interrupted after the
  send. In every case the buyer paid once:

  | Interrupted by | First answer | The same `/settle` again |
  | --- | --- | --- |
  | SIGTERM, database up (a deploy) | success | `…_already_settled` |
  | database stopped first, then SIGTERM (this bug) | success | success a second time, then `…_already_settled` |
  | SIGKILL | none | success after 42 s, then `…_already_settled` |

  The second row is ADR 0006's known exception: the mark that the success was answered can't be
  stored, and the process that remembers it stops. This bug made both happen at once.

## Issues Encountered

- **A containerd restart, which needrestart still does:** Launchpad bug 2139422 reports containers
  losing their network after it. Not reproduced: containers kept port, names, internet and `exec`
  through 6 restarts of containerd 2.2.3.

## Design Decisions

### From Plan

1. **needrestart leaves `x402*` alone**, rather than `Requires=` on the database, which would only
   order the stop: each update would still stop payments.

### Emerged

2. **No second database and no change to the answers.** With this file, only a failure or an
   operator's mistake stops the database before the facilitator; ADR 0006 already covers that case.
3. **No alarm and no automatic restart for a waiting library.** Only the units' `docker compose`
   processes wait for it; the containers carry their own libraries.

## Notes

- 0166 covers a pending reboot, not a restart of services by an update.
- With `x402*` left alone, an updated library reaches our units' `docker compose` process only at
  their next restart. The containers carry their own libraries.
