---
id: "0169"
title: "Verify testnet Postgres's pgBackRest repository weekly, reading its output, with its own stamp and alarm"
type: FEATURE
status: backlog
related_adr: ["0011"]
related_tasks: ["0026", "0027", "0118"]
tags: [deploy, operations, backups, priority-medium, effort-small, platform]
links:
  - ../../../docs/runbook.md
  - https://github.com/rumblefishdev/stellar-x402/pull/292
history:
  - date: "2026-12-02"
    status: backlog
    who: okarcz
    note: "Spawned from 0026: Karol's point 10 in the review of #292 (nothing re-checks the archive after First run; verify exits 0 on errors). okarcz agreed there to a scheduled verify as a backlog task, next to 0118."
---

# Verify testnet Postgres's pgBackRest repository weekly, reading its output, with its own stamp and alarm

## Summary

As the admin of the facilitator, I want pgBackRest's repository on the Storage Box read back and
checked once a week, so that a missing or damaged WAL segment or backup file shows within a week
instead of at the quarterly restore drill or a real restore.

## Context

- 0026 (#292) runs `pgbackrest verify` once, by hand, in the runbook's "pgBackRest / First run"
  step 6. After that only the restore drill runs it.
- The alarms in the `backups` group (`wal-failing`, `wal-stale`, `backup-age`) see that new WAL
  leaves the folder and that a daily backup was made. None reads the stored files back, so a
  damaged segment or a gap in the archive stays silent until a restore needs it, and
  point-in-time recovery across it is lost.
- Karol's review of #292 (point 10): reading `cmdVerify` in pgBackRest 2.60.1
  (`verify.c:1885-1905`), `verify` logs `status: error` and still exits 0. A timer that trusts
  the exit code would always pass, so the job has to read the output.
- `verify` doesn't report a WAL segment that is gone: on 2.60.1, with one taken out of the middle of
  the archive, it printed nothing, and `--verbose` said `status: ok, missing: 0` (2026-12-17, on the
  local rig). So the job also needs the check for gaps from the runbook's "The database's restore
  drill", step 5.
- 0118 does the same for the Borg repository of OpenBao's snapshots (weekly check, own stamp,
  0027 alarm); this task follows its pattern.

## Implementation

- A weekly timer and oneshot service, `x402-verify-testnet@.service` (name to confirm against
  the units 0026 added: `x402-backup-testnet@`, `x402-wal-testnet@`), running
  `pgbackrest --stanza=testnet verify` in the same one-off pgBackRest Compose service and with
  the same credentials as the daily backup.
- A wrapper that fails unless the output shows the check passed: any `status: error`, and an
  output it doesn't recognise, count as a failure. Confirm the exact lines on 2.60.1
  (`--output` options, log levels) on the local rig first.
- Its own stamp in `/var/lib/x402/last-ok/`, touched only on a pass, read by the host probe
  (`x402-host-probe`) and published as a new catalog signal.
- A 0027 alarm on the stamp's age in the `backups` group (or a group of its own, decided here),
  turned on as `infra/README.md` describes, with `make check-series` and `make fire-test`.
- Runbook: what a failed verify means (which backup or WAL range is affected), what to do (a new
  full backup; when the gap is in WAL, recovery only up to it), and the check in the weekly
  review.
- Tests: the wrapper against recorded passing and failing `verify` output, like the push's tests
  in `deploy/test/pgbackrest.test.ts`.

### To decide in this task

- **When it runs.** Away from the daily backup at 02:30 UTC and its retries, and from OpenBao's
  snapshot at 03:15. Whether pgBackRest's own lock keeps `verify` and `backup` apart, or
  `verify` may read a backup that is still being written, is to check on 2.60.1.
- **How long it may take.** `verify` reads the whole repository (14 days of WAL and backups)
  over SFTP from the Storage Box: measure it, and set `TimeoutStartSec` from that.
- **The alarm's age.** As in 0118, about a week and a day's margin (8 days).

## Acceptance Criteria

- [ ] The weekly verify runs on the server and touches its stamp only when the output shows a
      pass; an exit code of 0 with `status: error` in the output counts as a failure (shown by
      the wrapper's tests).
- [ ] A verify that fails leaves the stamp alone, and the alarm fires once it is older than the
      chosen age (`make fire-test` seen in Slack).
- [ ] The run's time, timeout and the alarm's age are decided and recorded here, with the
      measured run time on the server.
- [ ] The runbook covers the verify, the alarm and the response, and the weekly review checks it.
