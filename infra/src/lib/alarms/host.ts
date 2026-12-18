// G-alarm-list, "Host": the host probe's lines and the agent's memory and disk (#113), in
// `x402-host`. A failed check, or a job that never ran, writes a value past its threshold, so a
// broken check alarms rather than reading as healthy (decision 10).
import type { StellarNetwork } from "@stellar-x402/config";
import type { EnvironmentConfig } from "../config.js";
import { networkSuffix } from "../names.js";
import type { Alarms } from "./factory.js";

const PROBE_SILENT = "Keeps its state; probe-silent covers a stopped host probe.";
/**
 * For the two rows kept in CloudWatch to page when the monitoring VM can't: a stopped probe is
 * seen only on the VM, a risk accepted in task 0139 (decision 6).
 */
const PROBE_SILENT_OFF_VM =
  "Keeps its state; a stopped host probe is seen only by x402-textfile-stale on the monitoring VM (task 0139, decision 6).";
const AGENT_SILENT = "Keeps its state; telemetry-silent covers a stopped agent.";

/** `/` -> `root`, `/var/lib/docker` -> `var-lib-docker`: a mount as part of an alarm name. */
export function mountSlug(mount: string): string {
  const slug = mount
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "root" : slug;
}

const hours = (s: number) => `${Math.round(s / 3600)} hours`;

function addDiskAndMemoryAlarms(f: Alarms, c: EnvironmentConfig): void {
  const t = c.thresholds;

  if (t.diskUsedPercent !== null)
    for (const mount of c.host.diskMounts)
      f.level("disk", {
        group: "disk",
        qualifier: mountSlug(mount),
        signal: { catalog: "disk_used_percent", dims: { path: mount } },
        statistic: "Maximum",
        periodMinutes: 5,
        periods: 3,
        comparison: ">",
        threshold: t.diskUsedPercent,
        description: {
          what: `The server's ${mount} is over ${t.diskUsedPercent}% used for 15 minutes. It is shared with ClickHouse; our WAL, backups and logs are what we add to it. The Prices API watches the same host's ClickHouse volume as prices-${c.envName}-ch-disk-free.`,
          next: "Check du on the WAL archive, the pgBackRest repo, /var/log/x402 and Docker images; tell the ClickHouse project's owners if their data is what grew.",
          noData: AGENT_SILENT,
        },
      });

  if (t.memoryUsedPercent !== null)
    f.level("memory", {
      group: "memory",
      signal: { catalog: "mem_used_percent" },
      // Every sample of 15 minutes over the threshold: a lasting squeeze, not a merge's spike.
      statistic: "Minimum",
      periodMinutes: 5,
      periods: 3,
      comparison: ">",
      threshold: t.memoryUsedPercent,
      description: {
        what: `The server's memory has stayed over ${t.memoryUsedPercent}% used for 15 minutes. ClickHouse shares the machine, held to its own limit.`,
        next: "Check docker stats for our containers and ClickHouse's, and the OOM lines in the kernel log.",
        noData: AGENT_SILENT,
      },
    });

  if (c.host.auditDiskMount !== null)
    f.level("audit-disk", {
      group: "host",
      signal: { catalog: "disk_used_percent", dims: { path: c.host.auditDiskMount } },
      statistic: "Maximum",
      periodMinutes: 5,
      periods: 3,
      // 90%, with `disk` at 80% on the same mount as the warning before it (ADR 0013, amended
      // 2026-11-09; 0027 decision 73).
      comparison: ">=",
      threshold: t.auditDiskUsedPercent,
      description: {
        what: `OpenBao's audit volume, on ${c.host.auditDiskMount}, is ${t.auditDiskUsedPercent}% used or more. The disk is shared with ClickHouse and Postgres; when it fills, OpenBao refuses requests it can't audit, and signing stops (ADR 0013).`,
        next: "Check the audit log's rotation on the server and free the volume (docs/runbook.md, OpenBao).",
        noData: AGENT_SILENT,
      },
    });
}

function addOpenbaoAndBackupAlarms(f: Alarms, c: EnvironmentConfig, network: StellarNetwork): void {
  const t = c.thresholds;
  const unit = networkSuffix(network);

  f.level("openbao-down", {
    group: "host",
    network,
    signal: { catalog: "openbao_up" },
    statistic: "Minimum",
    periodMinutes: 1,
    periods: 3,
    comparison: "<",
    threshold: 1,
    description: {
      what: `OpenBao has been down, sealed, or failing its check on ${network}'s socket for 3 minutes: that network's facilitator can't sign, so its settlement stops. A sign that fails while OpenBao is up is signer-failures'.`,
      next: "Check x402-openbao.service and bao status on the socket; unseal or restart as in docs/runbook.md, OpenBao.",
      noData: PROBE_SILENT,
    },
  });

  // Groups of their own: the probe writes a value past the threshold for a job that never ran, so
  // in `host` they'd keep it off until pgBackRest and the snapshots exist (decision 40).
  f.level("wal-failing", {
    group: "backups",
    network,
    signal: { catalog: "wal_failing" },
    statistic: "Maximum",
    periodMinutes: 1,
    periods: 3,
    comparison: ">=",
    threshold: 1,
    description: {
      what: `More than 10 of ${network}'s WAL segments wait in the WAL folder for the push to the Storage Box, so the push is stuck or slower than Postgres, or the probe can't list the folder. WAL that isn't pushed fills a disk ClickHouse shares, and never leaves the server.`,
      next: `Check systemctl status x402-wal-${unit}@${unit}.path (inactive, or at its start limit, starts no push) and that the stanza marker /var/lib/x402/pgbackrest-stanza.${unit} exists; then the push's journal (journalctl -u x402-wal-${unit}@${unit}), the files in /var/lib/x402/wal/${unit}, and that the repository's sub-account is reachable.`,
      noData: PROBE_SILENT,
    },
  });

  f.level("wal-stale", {
    group: "backups",
    network,
    signal: { catalog: "wal_push_age_seconds" },
    statistic: "Minimum",
    periodMinutes: 1,
    periods: 3,
    comparison: ">",
    threshold: t.walStaleSeconds,
    description: {
      what: `No push of ${network}'s WAL has finished for ${t.walStaleSeconds / 60} minutes (the wal-push stamp is that old, or missing); a push finishes once every segment waiting at its start is in the Storage Box. The push or Postgres's copy into the WAL folder is stuck, a backlog is still draining (wal-failing fires too), or the facilitator has been stopped that long and no WAL was written.`,
      next: `Check wal-failing, systemctl status x402-wal-${unit}@${unit}.path and the stanza marker /var/lib/x402/pgbackrest-stanza.${unit}, the push's journal, and wal_copy_failing (pg_stat_archiver, Postgres's copy into the folder).`,
      noData: PROBE_SILENT,
    },
  });

  f.level("backup-age", {
    group: "backups",
    network,
    signal: { catalog: "backup_age_seconds" },
    statistic: "Minimum",
    periodMinutes: 1,
    periods: 3,
    comparison: ">",
    threshold: t.backupAgeSeconds,
    description: {
      what: `The last pgbackrest backup of ${network} is older than ${hours(t.backupAgeSeconds)}, or there is none: the daily backup didn't run or failed.`,
      next: `Check x402-backup-${unit}@${unit}.timer and its journal, then run a backup by hand.`,
      noData: PROBE_SILENT,
    },
  });
}

function addServerJobAlarms(f: Alarms, c: EnvironmentConfig): void {
  const t = c.thresholds;

  f.level("snapshot-age", {
    group: "snapshots",
    signal: { catalog: "snapshot_age_seconds" },
    statistic: "Minimum",
    periodMinutes: 1,
    periods: 3,
    comparison: ">",
    threshold: t.snapshotAgeSeconds,
    description: {
      what: `The last OpenBao snapshot is older than ${hours(t.snapshotAgeSeconds)}, or there is none: the daily snapshot didn't run or failed.`,
      next: "Check the snapshot timer and its journal, then take one by hand.",
      noData: PROBE_SILENT,
    },
  });

  f.level("certificate", {
    group: "host",
    signal: { catalog: "certificate_days_left" },
    statistic: "Maximum",
    periodMinutes: 60,
    periods: 1,
    comparison: "<",
    threshold: t.certificateDaysLeft,
    description: {
      what: `The Roles Anywhere certificate the agent ships logs with has under ${t.certificateDaysLeft} days left, or its check fails. When it expires, no log or metric line reaches CloudWatch.`,
      next: `Renew it as docs/runbook.md, The CloudWatch agent, says: a new key and CSR on the server for CN=${c.logging.certificateCn}, signed by the ClickHouse project's CA holder.`,
      noData: PROBE_SILENT_OFF_VM,
    },
  });

  f.level("credentials-stale", {
    group: "host",
    signal: { catalog: "credentials_age_seconds" },
    statistic: "Minimum",
    periodMinutes: 1,
    periods: 3,
    comparison: ">",
    threshold: t.credentialsAgeSeconds,
    description: {
      what: `The CloudWatch agent's credentials file is older than ${Math.round(t.credentialsAgeSeconds / 60)} minutes, or missing: the signing helper's hourly run has failed twice. Its 12-hour keys still ship for now; when they expire, no log or metric line reaches CloudWatch.`,
      next: `On the server: journalctl -u x402-cloudwatch-credentials, then the certificate, the key and the ARNs in /etc/x402/cloudwatch-credentials.env (docs/runbook.md, The CloudWatch agent).`,
      noData: PROBE_SILENT_OFF_VM,
    },
  });
}

function addRestartAlarms(f: Alarms, c: EnvironmentConfig, network: StellarNetwork): void {
  const unit = networkSuffix(network);

  // x402@'s ExecStopPost writes it, not the probe: a stopped agent is telemetry-silent's.
  f.event("facilitator-failed", {
    group: "host",
    network,
    signal: { catalog: "facilitator_failures_total" },
    description: {
      what: `x402@${unit} ended other than in success: a crash, a failed start, a drain cut short, a dockerd crash, or the watchdog's kill of a hung process (watchdog-restart fires beside it). A crash after ready in cycles of a minute or more never reaches the unit's start limit, so this is what shows it.`,
      next: `Read result and exit_status in its line in /var/log/x402/host/metrics.log, then the end of /var/log/x402/${unit}/facilitator.log and facilitator.err.log before it (docs/runbook.md, The watchdog).`,
      noData: "Nothing ended in failure; a stopped agent is telemetry-silent's.",
    },
  });

  f.event("watchdog-restart", {
    group: "host",
    network,
    signal: { catalog: "watchdog_restarts_total" },
    description: {
      what: "The watchdog stopped an unhealthy facilitator, or the router when the alert names no network, and restarted its unit.",
      next: `Read journalctl -u x402-watchdog@${unit} for a facilitator, -u x402-router-watchdog@${c.envName} for the router, then that unit's log before the restart (docs/runbook.md, The watchdog).`,
      noData:
        "Nothing restarted; a stopped watchdog leaves a hung facilitator or router to uptime.",
    },
  });
}

export function addHostAlarms(f: Alarms, c: EnvironmentConfig): void {
  addDiskAndMemoryAlarms(f, c);
  for (const network of c.networks) addOpenbaoAndBackupAlarms(f, c, network);
  addServerJobAlarms(f, c);
  for (const network of c.networks) addRestartAlarms(f, c, network);
}
