---
id: "0166"
title: "A pending reboot of ch-prod-01: reboot_required in the host probe, one message and a light on the dashboard"
type: FEATURE
status: active
owner: karolkow
related_adr: ["0011"]
related_tasks: ["0115", "0139", "0151"]
tags: [monitoring, operations, priority-medium, effort-small, platform]
links:
  - https://github.com/rumblefishdev/soroban-block-explorer/blob/develop/lore/1-tasks/backlog/0237_FEATURE_reboot-required-notification.md
  - https://github.com/rumblefishdev/soroban-block-explorer/blob/develop/lore/2-adrs/0062_two-alarm-engines-by-where-a-signal-starts.md
history:
  - date: "2026-11-30"
    status: backlog
    who: stkrolikiewicz
    note: >
      Spawned from soroban-block-explorer task 0237 under its ADR 0062 (both merged 2026-11-30,
      reviewed by Karol): a pending reboot is a fact about the shared host, which this
      repository's host probe and rules already cover. The explorer keeps what writes the flag.
  - date: "2026-12-29"
    status: active
    who: karolkow
    note: >
      Started: the owner of reboots, the procedure and 0115's reboot are done (explorer 0237).
---

# A pending reboot of ch-prod-01: `reboot_required` in the host probe, one message and a light on the dashboard

## Summary

`unattended-upgrades` on ch-prod-01 installs security updates but doesn't reboot (the explorer's
task 0227), so `/var/run/reboot-required` can sit for weeks unseen. The host probe reads it as
`reboot_required`, a light in Grafana is red until the reboot, and one rule sends one message when
the wait begins.

## Context

- **Where it was decided.** soroban-block-explorer ADR 0062: host facts go to Prometheus on the
  monitoring VM through x402's agent and host probe, and the explorer adds nothing of its own. Its
  task 0237 is the explorer side: it is to install `update-notifier-common` (a hook that writes the
  flag) and fail its play when the hook is missing. It is still open, so the probe checks for itself
  (Design Decisions, 6).
- **The gate is on the explorer side**, and this task waits for it: an owner for reboots and
  patching on ch-prod-01 (stkrolikiewicz, closing ADR 0011's "their owner is open") and a written
  planned-reboot procedure in the explorer's `infra-hetzner/README.md`. Its first use is the
  reboot 0115 needs, so the rule doesn't start on a host that already owes one (up 199 days on
  2026-11-30).
- **Why not alarm on the flag.** Noble shipped 6 security kernels in 3 months, so the flag
  returns about every 15 days; a `level` warning repeating every 24 hours would post 7–30 times a
  month. With a weekly slot as the policy, the page is for the slot missed.

## Implementation Plan

### Step 1: The metric

- `packages/metrics-catalog`: `reboot_required` in `x402-host`, unit `None`, 1 when
  `/var/run/reboot-required` exists, 0 otherwise. The package names stay on the box
  (`/var/run/reboot-required.pkgs`), not in a label.
- `deploy/libexec/x402-host-probe`: a `unit_of()` case (its `emit()` refuses an unknown name) and
  the check, written to the textfile and as an EMF line, so it is a CloudWatch metric as well.
  The probe's test covers both values.

### Step 2: The rule and the panel

- A row in `infra/src/lib/alarms/host.ts`; `deploy/metrics/rules/x402-production.yml` is
  generated from the rows by `make rules` ("Don't edit", checked in CI).
- The rule fires when the flag is set and the host hasn't rebooted for 10 days:
  `reboot_required == 1 and on() time() - node_boot_time_seconds > 10*86400`. If the alarm rows
  can't express two series, the probe emits the uptime itself (or a ready 0/1 for "flag set and
  up more than 10 days") and the row stays one signal. Decide which, and whether the CloudWatch
  side gets an alarm at all or only the metric.
- Labels `check="reboot-missed"`, `severity="warning"`, `shape="level"`; re-arm: the reboot clears
  it. The description says the box is shared with the explorer and ClickHouse, names
  `cat /var/run/reboot-required.pkgs` and the explorer's planned-reboot procedure.
- A Grafana panel: `reboot_required` and the days since boot.

### Step 3: Ship

- Re-pin in soroban-infrastructure (`x402_rules_commit`, `x402_rules_sha256`). The playbook
  restarts the whole VM stack: name who runs it and the order (this repository merged and
  deployed, the pin, the playbook).
- `docs/monitoring.md`: the rule's section.

## Acceptance Criteria

- [x] The explorer's 0237 gate is met: owner recorded, procedure written, 0115's reboot done.
- [ ] `reboot_required` in the catalog, the probe and its test (both values); the EMF line lands
      in CloudWatch.
- [ ] The rule is generated from `serverRules`, listed by the VM at the new pin
      (`/api/v1/rules`), and fired once into `#stellar-x402-bot` (ADR 0062, rule 5). It posts no
      resolved (Design Decisions, 2).
- [ ] The Grafana panel is green or red by the flag.
- [x] `docs/monitoring.md` updated.

## Design Decisions

### Emerged

1. **The alarm is for an update that waits, not for a missed slot**: the plan's rule read the
   server's uptime, not how long the update had waited, so after 10 days up it would fire the
   moment an update landed. It also read the monitoring VM's uptime, whose own node_exporter
   is in the same Prometheus. No weekly slot is agreed yet.
2. **One message, and a light until the reboot**: the rule fires for 15 minutes when the flag
   turns to 1, with `shape="event"`, which the VM's Alertmanager neither repeats within a day nor
   follows with a resolved. This replaces the 24-hour repeat the task planned around.
3. **A server rule, not a row in `host.ts`**: the change of a gauge from 0 to 1 is no shape the
   CloudWatch rows have.
4. **The VM gets the rule before the server gets the probe**, the reverse of Step 3: the rule fires
   on the metric's first 1, so an update already waiting then sends its message, which is also the
   live proof. The other way round it would never fire for that wait.
5. **No days since boot on the panel**: the light alone says whether a reboot is due.
6. **The probe reports 1 when nothing on the server can write the flag**: `unattended-upgrades` and
   `update-notifier-common` each bring a script to `/etc/kernel/postinst.d` that writes it after a
   kernel update (checked in Ubuntu 24.04), so only the two missing together would hide every
   kernel. Without `update-notifier-common`, a `libc6` or `dbus` update alone writes no flag.
7. **A break in the metric of under an hour sends no second message**: the rule compares with the
   last value of the hour before the 15 minutes, since one failed scrape ends the series at once.
8. **CloudWatch gets the metric and no alarm**: the server's alarms are the VM's since 0139.
9. **The dashboard has its own pins**: Step 3 also re-pins `x402_dashboard_commit` and
   `x402_dashboard_sha256`, or the message names a light that isn't there. The owner runs it.

## Notes

- `x402-textfile-stale` covers a stopped probe, so a stale 0 can't read as "no reboot needed".
- Karol's review of the explorer's #763 (2026-11-30) traced the edit target to `host.ts`, the
  catalog and `unit_of()`.
