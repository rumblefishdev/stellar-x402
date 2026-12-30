---
id: "0166"
title: "A pending reboot of ch-prod-01: reboot_required in the host probe, a panel and a missed-slot rule"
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

# A pending reboot of ch-prod-01: `reboot_required` in the host probe, a panel and a missed-slot rule

## Summary

`unattended-upgrades` on ch-prod-01 installs security updates but doesn't reboot (the explorer's
task 0227), so `/var/run/reboot-required` can sit for weeks unseen. The host probe reads it as
`reboot_required`, Grafana shows it, and one rule pages only when a planned reboot slot was
missed, not every time a kernel lands.

## Context

- **Where it was decided.** soroban-block-explorer ADR 0062: host facts go to Prometheus on the
  monitoring VM through x402's agent and host probe, and the explorer adds nothing of its own. Its
  task 0237 is the explorer side: it installs `update-notifier-common` (the hook that writes the
  flag) and fails its play when the hook is missing, so a missing hook can't read as a fresh 0.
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

- [ ] The explorer's 0237 gate is met: owner recorded, procedure written, 0115's reboot done.
- [ ] `reboot_required` in the catalog, the probe and its test (both values); the EMF line lands
      in CloudWatch.
- [ ] The rule is generated from a row in `host.ts`, listed by the VM at the new pin
      (`/api/v1/rules`), and fired once into `#stellar-x402-bot` from a drill series, then
      resolved (ADR 0062, rule 5).
- [ ] The Grafana panel shows the flag and the days since boot.
- [ ] `docs/monitoring.md` updated.

## Notes

- `x402-textfile-stale` covers a stopped probe, so a stale 0 can't read as "no reboot needed".
- Karol's review of the explorer's #763 (2026-11-30) traced the edit target to `host.ts`, the
  catalog and `unit_of()`.
