# Monitoring

The facilitator's metrics are Prometheus series on the monitoring VM `monitoring-hel1-01`, and
its rules send through Alertmanager; CloudWatch, in `eu-central-1` on the team's shared AWS
account, keeps the logs, the alarms that must work without the VM, and the heartbeat that says
when the VM goes quiet (ADR 0011, tasks 0027 and 0139). Both reach the Slack channel
`#stellar-x402-bot`, CloudWatch's through SNS and Amazon Q Developer. Every alarm's description ends with `Runbook: docs/monitoring.md,
<alarm>`, which points at a section below.

- The metrics, with their names, units and dimensions: [`@stellar-x402/metrics-catalog`](../packages/metrics-catalog/src/index.ts),
  explained in task 0027's [G-metrics](../lore/1-tasks/archive/0027_FEATURE_alerts-and-metrics/notes/G-metrics.md).
- Every alarm, with its shape and missing-data rule:
  [the alarm list](../lore/1-tasks/archive/0027_FEATURE_alerts-and-metrics/notes/G-alarm-list.md).
- The stacks and the alarm groups: [infra/README.md](../infra/README.md).
- The dashboard: https://monitoring.sorobanscan.com, folder x402, for every @rumblefish.pl
  address (Cloudflare Access, a one-time PIN), from
  [`deploy/metrics/dashboards/`](../deploy/metrics/dashboards/); edited there, never in Grafana.

This page has every alarm: a section for each one that is on, and the [alarms that are off](#the-alarms-that-are-off)
with the task that turns each on. [Every metric](#every-metric) lists the catalog's metrics and
the alarms that read them. The [uptime figure](#the-uptime-figure) is under Uptime.

## The alarms that are on

Since 0139's switch (2026-11-25 13:43 UTC) most checks are Prometheus rules on the monitoring VM, and CloudWatch keeps the alarms below.

### In CloudWatch

| Alarm                     | Group       | On since                              | Fired on purpose                                                                                                                                                                                                                                                                                                              |
| ------------------------- | ----------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emf-validation`          | `telemetry` | 2026-11-06                            | `make fire-test` after each Alarms deploy (delivery test, seen): 2026-11-06 08:39:50 and 11:18:30, 2026-11-09 12:22:01 and 15:13:28 UTC, 2026-11-25 13:56:05 UTC (after the switch, seen), 2026-12-14 15:41:46 UTC (seen), 2026-12-23 11:56:19 UTC                                                                            |
| `emf-parsing`             | `telemetry` | 2026-11-06                            | Not fired: `AWS/Logs` takes no hand-written point ([Drills](#drills))                                                                                                                                                                                                                                                         |
| `uptime`                  | `uptime`    | 2026-12-23 11:53 UTC, one per network | One alarm before lore 0171: 2026-11-09, the stop window ([Drills](#drills)): ALARM 13:34:24, OK 13:48:24 UTC; 2026-11-25, the stop window ([Drills](#2026-11-25-the-switchs-drill)): ALARM 14:36:48 UTC. Mainnet's: 2026-12-23, its stop window ([Drills](#2026-12-23-mainnets-stop-window)): ALARM 12:20:35, OK 12:24:35 UTC |
| `uptime-flapping`         | `uptime`    | 2026-12-23 11:53 UTC, one per network | One alarm before lore 0171: 2026-11-09, the stop window ([Drills](#drills)): ALARM 13:37:34, OK 14:08:34 UTC. Mainnet's: 2026-12-23, its stop window ([Drills](#2026-12-23-mainnets-stop-window)): ALARM 12:23:38, OK 12:44:38 UTC                                                                                            |
| `balance-low`             | `watch`     | 2026-11-06 11:16 UTC                  | 2026-11-06, a fake point ([Drills](#drills)): ALARM 11:20:10, OK 11:25:10 UTC, both seen in Slack. Mainnet's, on since 2026-12-23 11:53 UTC: that day by set-alarm-state ([Drills](#2026-12-23-mainnets-stop-window))                                                                                                         |
| `balance-critical`        | `watch`     | 2026-11-06 11:16 UTC                  | 2026-11-06, the same fake point: ALARM 11:20:35, OK 11:25:35 UTC, both seen in Slack. Mainnet's, on since 2026-12-23 11:53 UTC: that day by set-alarm-state ([Drills](#2026-12-23-mainnets-stop-window))                                                                                                                      |
| `watch-errors`            | `watch`     | 2026-11-06 11:16 UTC                  | Not fired: `AWS/Lambda` takes no hand-written point ([Drills](#drills))                                                                                                                                                                                                                                                       |
| `watch-silent`            | `watch`     | 2026-12-23 11:53 UTC, one per network | Mainnet's 2026-12-23 by set-alarm-state ([Drills](#2026-12-23-mainnets-stop-window)). Not fired for real: a drill has to stop the check itself, as the 2026-11-09 one did. One per network (lore 0171)                                                                                                                        |
| `watch-no-invocations`    | `watch`     | 2026-11-06 11:16 UTC                  | 2026-11-09, the stop window ([Drills](#drills)): ALARM 13:41:52, OK 13:51:52 UTC                                                                                                                                                                                                                                              |
| `protocol-changed`        | `protocol`  | 2026-11-09 12:19 UTC                  | 2026-11-09, fake points for both networks ([Drills](#drills)): ALARM 13:55:22, OK 13:59:22 UTC                                                                                                                                                                                                                                |
| `protocol-upgrade-coming` | `protocol`  | 2026-11-09 12:19 UTC                  | 2026-11-09, fake points for both networks ([Drills](#drills)): ALARM 13:55:15–13:55:52, OK 13:59:15–13:59:52 UTC                                                                                                                                                                                                              |
| `upstream-changed`        | `upstream`  | 2026-11-27 09:08 UTC                  | 2026-11-27, `make fire-test` ([Drills](#2026-11-27-the-upstream-alarms)): ALARM 09:14:57, OK 09:16:10 UTC, both seen in Slack                                                                                                                                                                                                 |
| `upstream-silent`         | `upstream`  | 2026-11-27 09:08 UTC                  | 2026-11-27, `make fire-test` ([Drills](#2026-11-27-the-upstream-alarms)): ALARM 09:18:02, OK 09:39:03 UTC, both seen in Slack                                                                                                                                                                                                 |
| `audit-disk`              | `host`      | 2026-11-09 12:19 UTC                  | 2026-11-09, fake points in the stop window ([Drills](#drills)): ALARM 13:39:32, OK 13:49:32 UTC                                                                                                                                                                                                                               |
| `telemetry-silent`        | `host`      | 2026-11-09 12:19 UTC                  | 2026-11-09, the stop window ([Drills](#drills)): ALARM 13:40:23, OK 13:48:23 UTC                                                                                                                                                                                                                                              |
| `credentials-stale`       | `host`      | 2026-11-09 12:19 UTC                  | 2026-11-09, fake points in the stop window ([Drills](#drills)): ALARM 13:31:13, OK 13:46:13 UTC                                                                                                                                                                                                                               |
| `certificate`             | `host`      | 2026-11-09 12:19 UTC                  | Not fired: every hour holds the real days left ([Drills](#drills))                                                                                                                                                                                                                                                            |
| `log-volume`              | `logVolume` | 2026-11-09 12:19 UTC                  | Not fired: `AWS/Logs` takes no hand-written point ([Drills](#drills))                                                                                                                                                                                                                                                         |
| `monitoring-heartbeat`    | `heartbeat` | 2026-11-24 12:48 UTC                  | 2026-11-25, Alertmanager stopped ([Drills](#2026-11-25-the-heartbeat-again)): ALARM 14:20:33, OK 14:22:33 UTC, both seen in Slack. 2026-11-24 fired but never reached Slack                                                                                                                                                   |

### As Prometheus rules

On since 2026-11-25 13:43 UTC ([The Prometheus rules](#the-prometheus-rules)). Their CloudWatch alarms, drilled on 2026-11-09, were deleted at 13:45 UTC.

| Rule                              | Group               | Fired on purpose                                                                                                                                                   |
| --------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `x402-event`                      | `facilitator, host` | 2026-11-25, the drill textfile ([Drills](#2026-11-25-the-switchs-drill)): all 19 checks, 14:22:00 to 14:41:15 UTC, seen in Slack; mainnet's 2026-12-28             |
| `x402-search-model-down`          | `facilitator`       | 2026-12-28, each network's model stopped ([Drills](#2026-12-28-each-network-on-its-own))                                                                           |
| `x402-rpc-stalled`                | `facilitator`       | 2026-11-25, the drill textfile: 14:25:15 to 14:42:00 UTC                                                                                                           |
| `x402-balance-stale`              | `facilitator`       | 2026-11-25, the drill textfile: 14:21:15 to 14:42:00 UTC                                                                                                           |
| `x402-pending`                    | `facilitator`       | 2026-11-25, the drill textfile: 14:23:15 to 14:42:00 UTC                                                                                                           |
| `x402-queue-waiting`              | `facilitator`       | 2026-11-25, the drill textfile: 14:23:15 to 14:42:00 UTC                                                                                                           |
| `x402-channel-quarantined`        | `facilitator`       | 2026-11-25, the drill textfile: 14:21:15 to 14:42:00 UTC                                                                                                           |
| `x402-rpc-endpoint-down`          | `facilitator`       | Not yet: it replaces `x402-rpc-on-fallback`, fired on 2026-11-25 (0049)                                                                                            |
| `x402-sweeps-stopped`             | `facilitator`       | 2026-11-25, a flat counter in the drill textfile: 14:21:30 to 14:45:45 UTC                                                                                         |
| `x402-openbao-down`               | `host`              | 2026-11-25, the drill textfile: 14:23:15 to 14:42:00 UTC                                                                                                           |
| `x402-snapshot-age`               | `snapshots`         | 2026-11-26, the stamp's mtime set 27 h back, then restored: firing 16:14, resolved 16:19 UTC, seen in Slack                                                        |
| `x402-wal-failing`                | `backups`           | 2026-12-03, the push stopped ([Drills](#2026-12-03-the-backups-alarms)): firing 10:20, resolved 10:25 UTC, seen in Slack; mainnet's 2026-12-28                     |
| `x402-wal-stale`                  | `backups`           | 2026-12-03, the push stopped: firing 10:20, resolved 10:25 UTC, seen in Slack; mainnet's 2026-12-28                                                                |
| `x402-backup-age`                 | `backups`           | 2026-12-03, the stamp set 27 h back ([Drills](#2026-12-03-the-backups-alarms)): firing 10:12, resolved 10:17 UTC, seen in Slack; mainnet's 2026-12-28              |
| `x402-facilitator-silent`         | `facilitator`       | 2026-11-25, the stop window: 14:39:15 to 14:39:45 UTC (10 minutes after the stop); mainnet's 2026-12-23 ([Drills](#2026-12-23-mainnets-stop-window)): 12:22:55 UTC |
| `x402-gauge-stale`                | `facilitator`       | 2026-11-25, a stale stamp in the drill textfile while the process ran: 14:46:45 to 14:54:30 UTC                                                                    |
| `x402-target-down`                | `server`            | 2026-11-25, the stop window (`job` facilitator): 14:34:15 to 14:39:45 UTC; mainnet's 2026-12-23 ([Drills](#2026-12-23-mainnets-stop-window)): 12:17:55 UTC         |
| `x402-textfile-stale`             | `server`            | 2026-11-25, the probe timer stopped: 14:33:45 to 14:39:45 UTC, each of its 3 files                                                                                 |
| `x402-server-silent`              | `server`            | 2026-11-25, the agent stopped: 15:24:00 to 15:24:30 UTC                                                                                                            |
| `x402-agent-behind`               | `server`            | Not fired live: its series reach the VM through the sends they measure; `agent-behind.test.yml`                                                                    |
| `x402-disk-root`                  | `disk`              | Not fired: no scenario or live fill of the root disk yet; CloudWatch's `disk` on the same node_exporter-side reading fired on 2026-11-09                           |
| `x402-memory`                     | `memory`            | Not fired live: a fake point can't hold a minimum over 5 minutes against the real ones                                                                             |
| `x402-agent-certificate`          | `server`            | Not fired: every probe run writes the real days left                                                                                                               |
| `Watchdog`, `NotificationsFailed` | the VM's own        | 2026-11-24: the heartbeat ([Drills](#2026-11-25-the-heartbeat-again)) and a broken credential (soroban-infrastructure#19)                                          |

`search-words-only` and `search-vector-failed` (task 0120) are two more checks of `x402-event`, on with the next rules deploy; neither has been fired on purpose yet.

`x402-upto-proxy-ttl` (task 0109), in `facilitator`, is on with the next rules deploy, and only for
a process with `UPTO_VERIFY` on. Not fired live: a proxy far from archival writes its real ledgers
left; `deploy/metrics/rules/upto-proxy-ttl.test.yml` fires it in `promtool`.

A network-scoped alarm has the network at the end of its name (`balance-low-testnet`), and
`breaker-opened` its kind after the network (`breaker-opened-testnet-payer`). `log-volume` ends in
its log group (`log-volume-app`, `log-volume-metrics`). A Prometheus rule's alert has the network
as its `network` label instead, and its text names that network's units; the server's own (disk,
memory, snapshot, certificates) and the router's restarts carry none. The steps below write
testnet's names: for mainnet put `pubnet` in their place (`x402@pubnet`, `/var/log/x402/pubnet`);
its stamps are in `/var/lib/x402/last-ok/pubnet/`.
AWS commands below use the `stellar` SSO profile (`aws sso login --profile stellar`)
and `--region eu-central-1`.

## The alarms that are off

Built in `infra/` and defined in the alarm list, but their group is off in
`infra/envs/production.json` until what they read exists. Each gets its section here, and is fired
once, by the task that turns it on.

| Alarm                | Group           | Turned on by                                                                           |
| -------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `account-effects`    | `watchSecurity` | 0127, the theft section                                                                |
| `account-state`      | `watchSecurity` | 0127, the theft section                                                                |
| `backup-secret-read` | `watchSecurity` | 0127, the secret-read section, once 0026 creates the backup secret                     |
| `channel-held`       | `channelHeld`   | 0089 builds `channel_longest_hold_seconds`; 0027 owns the alarm (alarm list, Deferred) |
| `hub-uptime`         | `hubUptime`     | 0106, once the hub's backend is in the explorer's distribution and its probe reads 1   |
| `portal-uptime`      | `portalUptime`  | 0106, `make check-series GROUP=portalUptime` once its probe has published              |

**The logs.** The facilitator, the tunnel, Postgres, OpenBao and the deploy write their output to
files under `/var/log/x402/` on the server, and the CloudWatch agent ships them ([runbook, The CloudWatch agent](runbook.md#the-cloudwatch-agent)):
the facilitator's lines are the stream `facilitator` in `/x402/production/app`, one JSON object
each, named by its `event`. `journalctl -u x402@testnet` keeps only the unit's start and stop.
The watchdog, the host probe, the credentials helper and the snapshot job still log to the
journal (`journalctl -u <unit>`).
To find an event in Logs Insights, on `/x402/production/app`:

```
fields @timestamp, @message | filter event = "rpc_failover" | sort @timestamp desc | limit 50
```

On the server, the same lines, the rotated files included (10, each a day or up to 100 MB, none
past 30 days, compressed after the first): `sudo zgrep -h '"event":"rpc_failover"' /var/log/x402/testnet/facilitator.log*`. The
file also holds the metric lines, which the agent ships apart; leave them out of a `tail` with
`sudo grep -v '^{"_aws":' /var/log/x402/testnet/facilitator.log | tail -n 50`.

## Telemetry

### emf-validation

CloudWatch rejected a metric line (Embedded Metric Format) in `/x402/production/metrics`, so the
metrics on it are missing. Event alarms on them read OK and Level alarms keep their last state, so
the other alarms can't be trusted until it's fixed.

1. In Logs Insights, on `/x402/production/metrics`, around the alarm's time:
   `fields @timestamp, @logStream, @message | sort @timestamp desc | limit 50`.
2. A writer or catalog change is the usual cause: compare with the last deploy (`/health` names
   its commit). The catalog in `packages/metrics-catalog` is the only source of names, units and
   dimensions.
3. Fix the writer and deploy. The alarm reads a metric written only when a line fails, so it
   returns to OK at its next evaluation and sends no OK message.

`make fire-test` (in `infra/`) sets this alarm to ALARM after every deploy of the alarms, to check
that messages reach Slack. That message says "Delivery test" and needs no action. A deploy that
adds alarms also sends one OK message from each new alarm when it first reads data; that is the
deploy, not a fault.

### emf-parsing

CloudWatch couldn't parse a line in `/x402/production/metrics` as JSON, so its metrics are
missing. The steps are those of [emf-validation](#emf-validation): find the line, find the writer
that changed, fix it.

## Uptime

The uptime probe, a Lambda in the Uptime stack for each network, reads
`https://x402-facilitator.sorobanscan.com/health` through Cloudflare every minute and publishes
that network's `ready` (1 or 0) to `x402-watch`. The router answers with each network's state under
`networks`, and the probe reads its own there, with a 200 or a 503: the status follows the default
network. Its log is `/aws/lambda/x402-production-uptime-probe-testnet`, or `-pubnet`, and each line
says what it read (`reason`).

The same code runs twice more, a function and a schedule each, so that one probe failing can't
silence another (0106 decision 21). Each publishes 1 only for a 200 whose JSON holds what its
target answers when it can serve (a network's own, also in the router's 503):

| Function                                          | Reads                                                                                         | Ready when                        | Metric                | Alarm, group                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------- | --------------------- | ------------------------------------- |
| `x402-production-uptime-probe-testnet`, `-pubnet` | `https://x402-facilitator.sorobanscan.com/health`                                             | `"ready": true` under its network | `ready`, by `network` | `uptime`, `uptime-flapping`           |
| `x402-production-portal-uptime-probe`             | `https://x402-portal.sorobanscan.com/health`, the portal's backend                            | `"ready": true`                   | `portal_ready`        | `portal-uptime`, `portalUptime` (off) |
| `x402-production-hub-uptime-probe`                | `https://sorobanscan.com/api/hub/me`, the API hub's backend through the explorer's CloudFront | `"authenticated": false`          | `hub_ready`           | `hub-uptime`, `hubUptime` (off)       |

The hub's probe reads the whole path a member's browser takes, the distribution included. A
status proves nothing there: the distribution answers a path it doesn't route with a redirect
(`/api/hub/me` gives a `302` to `/api/` until the hub's backend is routed, so the probe reads 0
today), or with the explorer's page as a 200 or a 403. Without a session the hub's `/me` answers
`{"authenticated": false}`, which nothing else on the distribution does. Each function's log is
`/aws/lambda/<function>`, and each line names the URL, the metric and the `reason`. The hub's own
alarms, on its Lambda's `Throttles` and `Url5xxCount`, are being added in its repo
(`rumblefishdev/sorobanscan-api-portal`), publishing to this repo's `x402-production-alarms`
topic, so they reach the same channel.

### The sellers probe

A further function of the Uptime stack, `x402-production-sellers-probe`, has its own code
(`infra/lambdas/sellers-probe`) and runs every 5 minutes (task 0042). The MCP CLI's README
([apps/mcp-local](../apps/mcp-local/README.md)) tells its reader that our testnet catalog lists
a seller an agent can pay, SorobanScan. The probe reads what such a payment
depends on, for each seller in `uptime.sellers` of `infra/envs/production.json`, in this order:

1. **seller:** an unpaid `GET` of one of its routes answers 402 with a `PAYMENT-REQUIRED` header
   that offers `exact` in testnet USDC to the seller's `payTo`;
2. **catalog:** `/discovery/resources`, filtered by that `payTo`, lists the route (a `:` segment of
   a listed template takes any value, as in the CLI) with the same `payTo`, at a price the 402
   does not exceed: the CLI refuses a 402 above its listing;
3. **horizon:** the `payTo` account exists and holds an authorized USDC trustline. A testnet reset
   removes it while the 402 and the listing stay as they were;
4. **contract:** RPC's `getLedgerEntries` finds the instance of USDC's contract (`asset.contract`).
   A reset removes it too, and restoring the issuer and the trustlines doesn't bring it back.

It publishes `sellers_ready` to `x402-watch`: 1 only when every seller passes all four, else 0.
Nothing is paid, so it does not prove a settlement: the facilitator's own alarms cover that. Its
log is `/aws/lambda/x402-production-sellers-probe`, one `sellers_probe` line per seller and run,
with `ok` and a `reason` that starts with the step that failed. A run by hand:

```sh
aws lambda invoke --function-name x402-production-sellers-probe --payload '{}' \
  --cli-binary-format raw-in-base64-out --profile stellar --region eu-central-1 /dev/stdout
aws logs tail /aws/lambda/x402-production-sellers-probe --since 30m --profile stellar --region eu-central-1
```

### The uptime figure

A minute counts as up only when the probe read `ready` (decision 5; a missing point counts as
down). From `uptime`'s start, 2026-11-06 11:16 UTC, to 2026-11-09 15:33 UTC: 4,557 of 4,577
minutes, **99.56%**. All 20 down minutes are the drill's planned stop (13:27 to 13:46 on
2026-11-09); without it, 100%: the 2026-11-06 13:09 deploy lost no minute. To read it again
(`Minimum` of `ready` per minute; count the minutes at 1 over all minutes in the window):

```sh
aws cloudwatch get-metric-statistics --region eu-central-1 --namespace x402-watch \
  --metric-name ready --period 60 --statistics Minimum \
  --start-time 2026-11-06T11:16:00Z --end-time 2026-11-07T11:16:00Z
```

One call returns at most 1,440 points, so read a day at a time. This reads testnet up to the deploy
of the probe per network (lore 0171), when `ready` got its network; from then on add
`--dimensions Name=network,Value=stellar:testnet`, or `stellar:pubnet`.

### uptime

One network's facilitator was not ready to settle for 7 minutes in a row; the alarm's name ends in
the network. Both at once point at what they share: the router, the tunnel or Cloudflare. A
deploy's usual downtime stays under that. Missing points count as down, so a probe that stops publishing fires it too.

1. Open the URL. A 502 or a Cloudflare error page points at the tunnel; a JSON body with
   `"ready": false` under the network points at its facilitator (down, shutting down, without its
   lease, or with no RPC giving a fresh ledger: [rpc-stalled](#rpc-stalled)), and a body without the network at a router that doesn't list it. A signer that fails
   doesn't show in `ready`: [signer-failures](#signer-failures) tells of it.
2. On the server, the [runbook's status commands](runbook.md#what-is-where):
   `systemctl list-units 'x402*'`, then the end of `/var/log/x402/testnet/facilitator.log`, or
   `pubnet`'s, without its metric lines (The logs, above) and `facilitator.err.log`.
3. A failed or looping `x402@testnet` or `x402@pubnet`: the [watchdog](runbook.md#the-watchdog) and
   [facilitator-failed](#facilitator-failed) say how it ended. The tunnel:
   `/var/log/x402/production/cloudflared.log`.
4. If the facilitator answers ready and the probe still reads 0, read the probe's log.

### uptime-flapping

One network's facilitator was not ready in 10 of the last 30 minutes without a 7-minute run of
downtime: it keeps going down and coming back. Usually a crash loop that restarts fast enough to pass the
probe now and then, a lease that moves, or a tunnel that drops.

1. The restarts and how each ended: the `facilitator_failures_total` and `watchdog_restarts_total`
   lines in `/var/log/x402/host/metrics.log`; the [watchdog](runbook.md#the-watchdog) section
   says where the reason is logged.
2. Then `/var/log/x402/production/cloudflared.log`.

### portal-uptime

The portal's backend (`apps/portal`, [runbook, The portal's backend](runbook.md#the-portals-backend))
was not ready for 7 minutes in a row. The hub's x402 tab can't show, issue or revoke a key
meanwhile; the facilitator doesn't need the backend, and pubnet's `/verify` and `/settle` read the
registry, not the backend. Missing points count as down.

1. Open `https://x402-portal.sorobanscan.com/health`. `{"ready":false}` with a 503 is the
   backend's own answer: its database didn't answer. A 502 or a Cloudflare error page is the
   tunnel or Cloudflare, and the backend never saw the request.
2. On the server: `systemctl status x402-portal@production`, then the end of
   `/var/log/x402/production/portal.log` (`startup_failed`, `not_ready`, `pool_error`) and
   `/var/log/x402/production/cloudflared.log`.
3. If the backend answers ready and the probe still reads 0, read the probe's log,
   `/aws/lambda/x402-production-portal-uptime-probe`.

### hub-uptime

The API hub's backend did not answer `https://sorobanscan.com/api/hub/me` with a 200 and
`{"authenticated": false}` for 7 minutes in a row, read through the explorer's CloudFront: no
member can sign in, and neither the x402 tab nor the Prices API tab works. Missing points count as
down.

1. Open the URL. A redirect or the explorer's HTML is the distribution: its route for
   `/api/hub/*` (`soroban-block-explorer`, `infra/`). A JSON error or a 5xx from the hub is its
   backend, a Lambda in `rumblefishdev/sorobanscan-api-portal`, whose own alarms (`Throttles`,
   `Url5xxCount`, being added there) post to this channel too.
2. If the hub answers and the probe still reads 0, read the probe's log,
   `/aws/lambda/x402-production-hub-uptime-probe`.

### sellers

The sellers probe read 0, or published nothing, for 15 minutes (3 runs): an agent set up from the
MCP CLI's README could not have paid the testnet catalog's seller. It doesn't run on
our server: SorobanScan's API is
`soroban-block-explorer`'s. Read the probe's log
([The sellers probe](#the-sellers-probe)) for the seller and the `reason`:

1. `horizon: the payTo account does not exist` or `has no USDC trustline`, or `contract: USDC's contract … does not exist`: testnet was reset. Bring the
   accounts and the contract back: [After a testnet reset](runbook.md#after-a-testnet-reset).
   `horizon: … trustline is not authorized` is not a reset: USDC's issuer revoked it, and only
   the issuer can authorize it again; tell the service's owners.
2. `horizon: status …` (5xx, or a 4xx such as 429), `TypeError: fetch failed`, `SyntaxError …` or
   a timeout: Horizon (`uptime.sellers.horizonUrl`) is failing, the sellers may be fine. It
   usually passes by itself; payments don't use Horizon. The same for `contract: status …`,
   `error …`, `no entries in the answer`, `TypeError: fetch failed`, `SyntaxError …` or a timeout
   and RPC (`uptime.sellers.rpcUrl`), which payments do use: the facilitator's
   [rpc-stalled](#rpc-stalled) says whether its own RPC is failing too.
3. `seller: status …` other than 402, `TypeError: fetch failed` or a timeout: the seller's API is
   down or no longer asks for a payment on that route. Its 402 is broken when the reason goes on
   `a 402 with no PAYMENT-REQUIRED header`, `PAYMENT-REQUIRED does not decode` or
   `the 402's amount is …, not atomic units`. Open the URL from the log line, then tell the
   service's owners; nothing here fixes it.
4. `seller: the 402 names payTo …` or `has no exact offer in USDC`: the seller changed its account
   or its terms. If that was meant, the old listing is now wrong: put the new `payTo` in
   `uptime.sellers`, deploy the Uptime stack, and pay the route once so the catalog lists it
   again (5).
5. `catalog: not listed for payTo …` or `lists no exact offer in USDC to …`: the catalog dropped
   the listing, never had it, or keeps it on other terms. A listing is written when a payment
   settles through our facilitator, so pay each of the seller's routes once, with the MCP CLI or
   with `examples/pay-per-request` (task 0041), and read
   `https://x402-facilitator.sorobanscan.com/discovery/resources?network=stellar:testnet&payTo=<payTo>`.
6. `catalog: lists N, the 402 asks M`: the seller raised its price above the listing, and the CLI
   refuses it (`price_raised`). A payment made without a listing, as in 5, has the catalog read
   the seller again (0063); check the listing's amount and `lastUpdated` afterwards.
7. `catalog: status …`, `TypeError: fetch failed`, `SyntaxError …`, `no items in the answer` or a
   timeout: the facilitator's catalog route is failing or answers in another shape;
   [uptime](#uptime) and [http-500](#http-500) say more.
8. No lines at all: the probe isn't running. Check its schedule (`aws scheduler get-schedule
--name x402-production-sellers-probe`: `ENABLED`, `cron(0/5 * * * ? *)`) and the function's
   errors; a bad `SELLERS` setting fails every run at start, with the field's name. Lines that
   say `"ok":true` while the alarm fires: the run read the sellers and then failed to publish; the
   function's error after the lines names why (for example `AccessDenied` on `PutMetricData`).

## The off-server check

The Watch stack's Lambda, `x402-production-watch`, runs every 5 minutes in AWS, so it works while
the server is down (ADR 0013). It has three sections, run at once:

- **balance:** each served network's fee account through RPC with `checkFacilitatorBalance`,
  published as `spendable_stroops`;
- **protocol:** Horizon's root for each network in `watch.protocol` (testnet and mainnet), served
  or not, published as `protocol_version` and `protocol_supported_version`;
- **upstream:** once a day, the run at 08:00 UTC: the conformance gate's pin from this repo's
  `develop`, and four upstream x402 files at that pin and on upstream `main` (the x402 spec, the
  Stellar `exact` scheme, the suite's Stellar routes and the discovery spec, task 0029),
  published as `upstream_files_changed`, the count that differ.

A network a section can't read publishes nothing, so its alarms keep their state, and
`watch-errors` and that network's `watch-silent` fire instead; the other sections still publish. The upstream section fails at most
once a day, which `watch-errors` can't count on its own: `upstream-silent` covers it.

Its log, and a run by hand:

```sh
aws logs tail /aws/lambda/x402-production-watch --since 30m --profile stellar --region eu-central-1
aws lambda invoke --function-name x402-production-watch --payload '{}' \
  --cli-binary-format raw-in-base64-out --profile stellar --region eu-central-1 /dev/stdout
```

A run by hand with `--payload '{"scheduledTime":"<today>T08:00:00Z"}'`, after 08:00 UTC, runs the
upstream section too. Use today's date: every point is stamped with that time, and CloudWatch
refuses a point more than 2 hours ahead, so a later date fails all three sections.

Each run logs `watch_balance` with the spendable balance in stroops and `watch_protocol` with
both versions, the 08:00 run `watch_upstream` with the pin and the files that differ, or
`watch_section_failed` with the section, the network and the error.

### balance-low

The fee account's spendable balance is below 25 XLM, about 5 days of settlements before 0024's
floor stops settlement at 5 XLM. The alarm names the network and the fee account, and its value is
the balance in stroops.

Top it up: [Topping up the fee account](runbook.md#topping-up-the-fee-account). The alarm returns
to OK at the check's next run after the top-up.

### balance-critical

The spendable balance is below 10 XLM, about a day before the floor stops settlement. Top it up
now, as for [balance-low](#balance-low).

If `balance-low` didn't fire first, the balance dropped at once: something other than fees moved
it. Read the fee account's recent transactions on Horizon before topping up, and treat a payment
no one on the team made as a theft of the facilitator key (ADR 0013).

### watch-errors

The check failed in 2 of its last 3 runs, so a section was not published: the balance (read
through the RPC) or the protocol (read from Horizon). That section's alarms keep their last state
meanwhile; the other section still published.

1. Read the log for `watch_section_failed`: it names the section, the network and the error.
   Endpoint URLs are left out and shown as `rpc(<network>)` or `horizon(<network>)`.
2. `no answer in 30000 ms` or a connection error: the RPC is down or slow. It was the first in
   that network's facilitator list (`deploy/<network>/rpc-urls.<network>`) at the Watch stack's
   last deploy, so the facilitator probably misses it too
   ([rpc-endpoint-down](#rpc-endpoint-down)).
3. `Account not found`: the fee account doesn't exist. On testnet that follows testnet's reset;
   Friendbot creates it again ([OpenBao](runbook.md#openbao), step 6). On mainnet it is either not
   funded yet (the runbook's Opening mainnet, step 7) or a theft of the facilitator key (ADR 0013).
4. `AccessDenied` on `PutMetricData`: the function's role changed; redeploy the Watch stack.
5. The protocol section: `status 5xx`, a timeout or `no protocol versions` means that network's
   Horizon (`watch.protocol` in the infra config) is down or answering something else; mainnet's
   counts too. Check it in a browser; it usually passes by itself.

While this alarm stays in ALARM, a failure of the other section sends no new message: both share
it, and so do both networks. [watch-silent](#watch-silent) fires for each network on its own, but
only after 15 minutes without a single good read. Read the log for every `watch_section_failed`
until this alarm is back to OK, not only the first one.

`Account not found` for over 15 minutes with that network's `watch-silent` quiet: root on the server
may be writing the balance itself to hide a theft of the facilitator key
([threat model](threat-model.md), Root on the server forges metric points).

### watch-silent

One network's balance (read through the RPC) or protocol (read from Horizon) was not published for
15 minutes. That section's alarms on that network keep their last state meanwhile. Each network has
its own alarm, so a failure on testnet doesn't hide one on mainnet. The balance and the protocol
share it: while one of them is missing, the other's failure on that network sends nothing new.

1. [watch-no-invocations](#watch-no-invocations) fires too: the check doesn't run at all. Start
   there.
2. Otherwise follow [watch-errors](#watch-errors), which usually fires beside it, and read the log
   for both sections. A read that fails in only some of the runs doesn't fire this alarm, only
   `watch-errors`.

### watch-no-invocations

The check hasn't run for 15 minutes, so the balance and protocol alarms see nothing.

1. The schedule: `aws scheduler get-schedule --name x402-production-watch` (state `ENABLED`,
   `cron(0/5 * * * ? *)`).
2. The function: it exists, and its `Throttles` metric is 0 (it is limited to one run at a time).
3. If the Watch stack was deleted or never deployed, deploy it (`make deploy-production-watch` in
   `infra/`). On a fresh account, deploy Watch before Alarms ([infra/README.md](../infra/README.md)).

### upstream-changed

Upstream x402 `main` changed, since the gate's pin, a file the gate's suite rests on or the
discovery spec. Nothing breaks for us: the gate still runs the pinned suite. It means a seller or
buyer on the newest x402 libraries may no longer match what we tested.

1. Read the 08:00 run's `watch_upstream` line: `changed` lists the files.
2. Read the change upstream: `https://github.com/x402-foundation/x402/commits/main/<file>`.
3. If it changes what a payment or a listing looks like, bump `UPSTREAM_COMMIT` in
   `conformance/src/upstream.ts` and rerun the gate (`conformance/README.md`); the next 08:00 run
   publishes 0 and the alarm goes back to OK. If not, say in the channel why the pin stays.

While it stays in ALARM, a later upstream change sends no new message: read the daily
`watch_upstream` line until the pin moves.

### upstream-silent

The upstream section published nothing for two days, so `upstream-changed` sees nothing.

1. Read the 08:00 runs for `watch_section_failed` with `section: upstream`: the error names the
   file.
2. `answered 404`: upstream moved or deleted a file, a change to read like `upstream-changed`;
   update `FILES` in `infra/src/watch/upstream.ts` and deploy the Watch stack.
3. `answered 429` or `5xx`, or a timeout: GitHub refused or was slow; it usually passes by itself.
4. `expected one commit`: `conformance/src/upstream.ts` no longer holds exactly one commit hash.

## The facilitator

Since 0139's switch the facilitator serves its metrics as Prometheus text on `/metrics`, on its
own port (`METRICS_PORT`, 9464 in production) on its network to the agent only
(`x402-metrics-testnet`, `x402-metrics-pubnet`), and the agent on the server scrapes it every 15 s
and sends it to the monitoring VM. Its alarms are rules there
([The Prometheus rules](#the-prometheus-rules)). Every counter is written from the start at 0, and a
gauge is read at each scrape. A stopped process is scraped as down, so
[facilitator-silent](#facilitator-silent) and `target-down` say so. The events named below are the
`event` field of its log lines (The logs, above). The pool's own events (`channel-quarantined`,
`sequence-resync`, `send-retry`) are counted in `pool_events_total`; of these only
`sequence-resync` is also logged with its channel, as `channel_sequence_refused` (the others: task
0125). The `type` label tells them apart, in Prometheus on the VM (`ssh -L 9090:localhost:9090 monitoring`):

```
sum by (type) (increase(pool_events_total{project="x402"}[1h]))
```

### facilitator-silent

The rule `x402-facilitator-silent`: the liveness series of one network's facilitator,
`facilitator_started_timestamp_seconds`, has been missing for 10 minutes, or never existed. It
expects one for each of `networks` in `infra/envs/production.json`, whatever the others do. The
process writes it once it has started, so this is a process that is down, a start that hangs or fails (a crash loop
included), a `/metrics` the agent can't scrape, or an agent whose samples don't reach the VM. It
names its network. [uptime](#uptime) reads the same process from outside, through the router.

1. On the server, `systemctl status x402@testnet`, or `x402@pubnet` for mainnet. If the process is
   down, follow [uptime](#uptime)'s steps for that unit.
2. If it runs, its series don't arrive: `target-down` for `job="facilitator"` names a scrape that
   fails (the facilitator on its `x402-metrics-testnet` or `x402-metrics-pubnet` network);
   `server-silent` or `agent-behind`, the agent.

### gauges-silent

The CloudWatch alarm on a gauge with no point while the sweeps arrived, until 0139's switch. Since
then a gauge whose read keeps throwing is [gauge-stale](#gauge-stale), which reads each gauge's
last successful read: the gauges are `settlement_oldest_open_seconds`, `pool_queued`,
`pool_quarantined`, `rpc_endpoints_down`, `rpc_stalled_seconds` and `balance_reading_age_seconds`, and
`channel_longest_hold_seconds` once the `channelHeld` group is on.

### http-500

The facilitator answered status 500 on some route: an error it doesn't classify, so it counts it
as ours. A burst sends one message. A 503 isn't counted: `verify-rpc-unavailable` covers
`/verify`'s, and a lease or drain 503 on `/settle` is routine.

1. In Logs Insights on `/x402/production/app`, the `level = "error"` lines around that time:
   `fields @timestamp, event, @message | filter level = "error" | sort @timestamp desc | limit 50`.
2. Fix the cause, or classify the error so it gets its own answer.

### verify-rpc-unavailable

`/verify` answered 503 `rpc_unavailable`: no RPC URL gave upstream's verify a verdict, each one
hung for 10 s or answered upstream's own `unexpected_verify_error`, or the facilitator's ledger read
failed on every URL. Sellers can't check payments, so buyers
are refused. A burst sends one message.

1. In Logs Insights on `/x402/production/app`, the `verify_rpc_unavailable` and `rpc_exhausted`
   lines around that time: `rpc_exhausted` names each `RPC_URLS[i]#fingerprint` and why it failed.
2. If every URL timed out and `rpc-stalled` stays quiet, the ledger still moves, and upstream's own
   calls hang: `simulateTransaction` or `getLatestLedger`, whose answer is up to 2.2 MB on mainnet.
   Time both on each URL.
3. If a URL's reason stays `error:StaleLedgerError` for over two minutes, find its last
   `rpc_endpoint_down` line. With one and no later `rpc_endpoint_up`, the URL is frozen: step 4.
   Otherwise it works and is taken for a frozen one: an RPC once named a ledger far above the
   network's, or testnet was reset, so every true answer now looks old. Only a restart ends it, while
   `/settle` is idle: `sudo systemctl restart x402@testnet`, or `x402@pubnet`.
4. Otherwise fix the endpoint, or reorder the RPC URL list ([runbook, The RPC URL list](runbook.md#the-rpc-url-list)).

### search-words-only

`/discovery/search` answered by words alone ([ADR 0014](adr/0014-bazaar-search.md)): the search
model did not give the query's vector within 2 s, answered an error, or is down. Such an answer
ranks worse, misses typos and lets a seller's repeated words rank first, and its
`partialResults` is `true`. Every fallback fires it. One quiet minute ends it, so an outage sends
one message and the next outage, a minute or more later, sends another.

A model container that restarts answers nothing until it has loaded the model, a few seconds. A
search in those seconds falls back and fires this once, as a deploy that restarts the container
can. That is expected; a fallback outside a restart is not.

1. On the server, the model container's state and its own log lines: `x402@`'s log file holds the
   facilitator's lines only.

   ```sh
   sudo /usr/local/libexec/x402/x402-compose testnet ps search-model
   sudo /usr/local/libexec/x402/x402-compose testnet logs --since 30m search-model
   ```

2. In Logs Insights on `/x402/production/app`, the `search_words_only` lines around that time:
   their `error` is the cause, a timeout or the model's answer.
3. A container that exits, out of memory too, comes back by itself (`restart: unless-stopped`).
   One that runs but doesn't answer, `unhealthy` in `ps`, stays so: nothing restarts it, since
   a restart of an overloaded model would drop its queue. Many long searches at once slow it as
   well; fallbacks that end with the burst were load, not a hang. A hung one: restart the model
   alone, which leaves the facilitator and `/settle` up.

   ```sh
   sudo /usr/local/libexec/x402/x402-compose testnet restart search-model
   ```

### search-model-down

The search model has not answered the facilitator's health check for 5 minutes. The facilitator
checks it every 30 s whether anyone searches or not ([ADR 0014](adr/0014-bazaar-search.md)), so
this fires with no traffic, when `search-words-only` and `search-vector-failed` can't. Search runs
on words alone meanwhile, and no listing gets a vector.

1. The model container's state: `sudo /usr/local/libexec/x402/x402-compose testnet ps
search-model`, then `logs search-model`: a restart loop, out of memory, or an image without the
   model.
2. Once it answers again, the next search ranks by meaning, and within 30 s the vectors' loop
   embeds the listings still without a vector.

### search-slow

A search by meaning took over 1 s in the database. The facilitator compares the query's vector
with every listing's ([ADR 0014](adr/0014-bazaar-search.md)), so the time grows with the catalog;
at the discovery pool's 2 s statement timeout searches fail with a 500 and `http-500` fires.
Searches still answer while this fires.

1. In Logs Insights on `/x402/production/app`, the `search_slow` lines: the time and the number
   of matches.
2. Measure the scan on the server, then add the index ADR 0014 keeps for this: HNSW, or a cap on
   the nearest vectors.

### search-vector-failed

The search model, while it answered its health check, gave no vector for a listing, or the
vectors' loop could not read the cards ([ADR 0014](adr/0014-bazaar-search.md)). Search by meaning
leaves such a listing out until it has a vector, and answers `partialResults: true` meanwhile. A
model that is down fires `search-model-down` instead: the loop resumes within 30 s of its return.
A listing that failed is not tried again until its text changes or the facilitator restarts. One
quiet minute ends it.

1. In Logs Insights on `/x402/production/app`, the `search_vector_failed` and
   `search_vectors_read_failed` lines: the listing and the cause.
2. The model container's state, as for `search-words-only`.
3. A listing that failed on its own text: once the cause is fixed, a restart of `x402@testnet`
   tries it again; it drains, so plan it like a deploy.

### rpc-stalled

The latest ledger read through the facilitator's RPC hasn't moved for over 120 s, for 5 minutes:
every endpoint in `RPC_URLS` is frozen or unreachable, or the network has stopped closing ledgers.
Calls leave a single frozen endpoint on their own (0049). Verify and settle answer
`rpc_unavailable`. `ready` is 0 meanwhile, so [uptime](#uptime) fires too.

1. The `rpc_endpoint_down` events name every endpoint that gave no fresh ledger, and why, also when
   nobody pays; the reason `error:StaleLedgerError` is a frozen one. The endpoints are named
   `RPC_URLS[i]#fingerprint`, never by URL.
2. Fix the endpoint, or reorder the RPC URL list ([runbook, The RPC URL list](runbook.md#the-rpc-url-list)).

### rpc-endpoint-down

At least one endpoint in `RPC_URLS` has given no fresh ledger for 15 minutes, every sample: it is
down, frozen or refusing us. Every endpoint is asked every 30 s, also the ones calls don't go to.
Payments go on through the others, with fewer left if one more fails. Its return to OK is the
recovery.

1. The `rpc_endpoint_down` event names the endpoint and says why; `rpc_endpoint_up` is its return.
2. If it doesn't come back, replace it in the RPC URL list
   ([runbook, The RPC URL list](runbook.md#the-rpc-url-list)). A restart needs every endpoint to
   answer, so a dead one also stops the next deploy.
3. The check reads only the ledger number. An endpoint that hangs on heavier calls alone doesn't
   fire this; `rpc_failover` with `reason: "slow"` shows it. One that fails only sends shows as
   `rpc_send_failed`.

### balance-stale

The fee account's last good balance reading is older than 300 s. The balance floor then fails
closed: settle refuses every payment with `facilitator_underfunded`, while `ready` can stay 1 and
the off-server check may read the balance as fine.

1. Check the RPC first: [rpc-stalled](#rpc-stalled) and [rpc-endpoint-down](#rpc-endpoint-down). When
   both are quiet, step 3 of [verify-rpc-unavailable](#verify-rpc-unavailable).
2. The floor's failed reads are in the app logs. A floor set to anything but 300 s logs
   `balance_stale_threshold_mismatch` at startup.

### pending

A settlement has been open for over 900 s, past the 750 s a record can last at the cap:
reconciliation isn't closing it.

1. The `settlement_reconcile_failed` and `reconcile_failed` events, and the record's rows in
   `settlement_hashes`.
2. Records left by [history-gone](#history-gone) aren't counted, but are counted again after a
   restart until a sweep reads their history.
3. A sweep that hangs after one that left nothing open reads 0 here: that is
   [sweeps-stopped](#sweeps-stopped)'s.

### sweeps-stopped

No reconciliation sweep listed the open records for 5 minutes: sweeps fail or hang, so a stuck
settlement stays stuck. A live process writes 0 here, so this isn't the process being down.

1. The `reconcile_failed` events.
2. If a sweep hangs, restart the facilitator while `/settle` is idle:
   `sudo systemctl restart x402@testnet` (it drains first).

### settlement-expired

A settlement expired: reconciliation found none of its transactions landed by its ledger bound,
so the payer's payment didn't settle and the payer has to sign a new one. One is rare; several
mean submissions don't land.

1. The `reconcile_finished` event and the record's `settlement_hashes` for its attempts.
2. The `send-retry` count around that time (a count only, task 0125), and the RPC
   ([rpc-stalled](#rpc-stalled)). About one healthy payment in three adds 1 to it, because an
   envelope that isn't in the next ledger is sent again after each ledger (0049). Many more than the
   payments of that time mean sends that don't land. In Prometheus on the VM
   (`ssh -L 9090:localhost:9090 monitoring`):

   ```
   sum by (type) (increase(pool_events_total{project="x402",type="send-retry"}[5m]))
   ```

### landed-after-expired

A transaction landed after its record was marked expired: the payer may have been told the
payment failed while it settled.

1. The `settlement_landed_after_expired` event names the record.
2. Reconcile it with the payer: the money moved once, on chain.

### history-gone

A settlement record has hashes the RPC's history no longer reaches, so it stays open until someone
closes it. Every restart or deploy reports each such record again, and this sends one message for
them, so read the log for each record.

1. The `settlement_history_gone` events: match each `settlementKey` against the records already
   being handled.
2. Check its hashes on Horizon, and close the record by hand (0019 decision 22).

### upto-proxy-ttl

The network's UptoProxy has under 28 days (483,840 ledgers) before its instance or its code is
archived, the RPC no longer finds it, or no read has reached it in the 3 tries (about 2 hours)
since the facilitator started (task 0109). Archived, it makes every `upto` settlement
pay for a restore first, over the fee ceiling, so `upto` stops on that network; `exact` goes on.
Settlements extend the proxy only below 30 days and by about an hour each, so a proxy with fewer
than one `upto` payment an hour falls, and one nobody uses reaches this about 150 days after its
last extension. Only a process that settles `upto` (`UPTO_VERIFY`) has the gauge. It reads the TTL
every hour and counts down between reads, so a failed read makes it fire early, never late
(`upto_proxy_ttl_read_failed` in the app logs). A start whose reads keep failing serves 0 after the
third, so a restart never ends an alarm that is firing.

1. Extend the instance and the code as [runbook, Extending the UptoProxy's TTL](runbook.md#extending-the-uptoproxys-ttl)
   says. Any funded account can.
2. If the RPC finds no proxy, as after a testnet reset, deploy it again
   ([runbook, After a testnet reset](runbook.md#after-a-testnet-reset)).
3. If `upto_proxy_ttl_read_failed` repeats since the last start, the reads fail, not the proxy:
   check the RPC ([rpc-stalled](#rpc-stalled)), then the proxy's TTL with the runbook's step.

### submit-failed

Settle failed with `unexpected_settle_error` before anything was sent: the payer got status 200
with `success: false`, which [http-500](#http-500) doesn't see.

1. The `settlement_submit_failed` event has the error. It is a bug or an outage we don't classify
   yet.

### refused-after-verify

Settle refused, at the pool, a payment that verify had accepted: the fee went over its cap, or the
ledger bound passed while it waited.

1. The `settlement_refused_after_verify` event has the reason.
2. A wait: check [queue-waiting](#queue-waiting). A fee: check the fee settings.

### failure-ours

A settlement failed for a reason put down to us, not to the payer, the seller or the asset.

1. The `spend_failure_ours` event has the reason.

### signer-failures

OpenBao didn't give a usable signature (sealed, denied, or a wrong key): settlement fails. The
check after start counts each retry, and this sends one message for them.

1. The `signer_failed` event has the reason and the step.
2. OpenBao's state: [openbao-down](#openbao-down), then its audit log
   ([runbook, OpenBao](runbook.md#openbao)).

### store-outage

A read or write to Postgres failed: a settlement record, or the spend store. Settle answers may be
missing from the records, and the spend policy may be blind. The spend store's reads are a
breaker's and an account's plan (`op` `plan`, 0107), in the same database through the
registry's pool; a failed one refuses that settlement with
`settle_exact_stellar_spend_store_unavailable`.

1. On the server, the alarm's network's database: `systemctl status x402-db-testnet@testnet`
   and `/var/log/x402/testnet/postgres-testnet.log` for testnet.
2. The `settlement_record_failed` and `spend_store_failed` events name the operation.

### hook-failures

A settlement hook threw: the spend policy's fee count, failure count or breaker may have missed a
final settlement. Breakers then count low and budgets high: a reservation it didn't commit or
release stays counted at the fee ceiling, for 24 h in the fee budgets and until the
month ends in its account's payments (0107).

1. The `settlement_hook_failed` event names the hook and the error.
2. If the store is the cause, `spend_store_failed` too ([store-outage](#store-outage)).

### queue-waiting

Settle has waited for a free channel for 3 minutes, every sample: every channel is busy, out of
the pool, or held back after a deploy (0090).

1. Check [channel-quarantined](#channel-quarantined) and the traffic.
2. If load holds them rather than faults, add channels ([runbook, OpenBao](runbook.md#openbao)).

### channel-quarantined

A channel was taken out of the pool since the facilitator started, so the pool settles with fewer
channels.

1. The pool takes a channel out only when the RPC still answers, at the end of the read's
   timeout, that the channel's account doesn't exist; a read that fails or times out keeps the
   channel. So the usual cause is a channel account that is gone, such as after a testnet reset,
   or an RPC behind on a new account. `pool_quarantined` in Prometheus on the VM says how many
   are out.
2. The `settlement_submit_failed` event names the channel: its error reads
   `Account not found: <channel>`, and [submit-failed](#submit-failed) fires beside this alarm.
   In Logs Insights on `/x402/production/app`:
   `filter event = "settlement_submit_failed" and @message like /Account not found/`.
3. Look the channel up on Horizon (`/accounts/<channel>`). If it is gone, make new channels with
   `create-channels.ts` ([runbook, OpenBao](runbook.md#openbao), step 6) and put their addresses
   in `CHANNELS_TESTNET`, changing only that line of the server's `.env`, so the key's name and
   version stay as they are:

   ```sh
   ssh SERVER 'sudo sed -i "s|^CHANNELS_TESTNET=.*|CHANNELS_TESTNET=NEW_CHANNELS|" /srv/x402/testnet/.env'
   ```

4. A restart puts the channels back, once the reason is fixed.

### pool-health

A transaction we have no record of used a channel account's sequence number: a payment of ours that
landed unseen, or something else sending from the channel accounts. The pool finds it when the
network refuses the number (`txBadSeq`), and signs the payment again with the account's next one,
once; or when a payment expired and its number is used all the same. One is enough to fire, as
`critical`: 0 were counted in the load runs, so each has a cause. A refusal from an RPC that is only
behind doesn't count here: the same payment is sent again after the next ledger.

1. `channel_sequence_refused` in the app logs names the `channel`, the refused `sequence`,
   `accountSequence`, the last one the account used, and the `rpc` that refused; no `rpc` when the
   payment expired, minutes after the number was used.
2. Look for `transaction`, our own hash, among the channel's transactions on Horizon. If it is there,
   the payment settled and the seller may have been told it didn't: reconcile it with the payer, as in
   [landed-after-expired](#landed-after-expired).
3. Otherwise those transactions show who used the number. Right after a start it can be the
   facilitator's own last transaction, when the first read came from an RPC that was behind.
4. Otherwise make sure no other process holds the facilitator key. A use no one on the team explains
   is a theft of the key (ADR 0013).

Only a use that meets a payment of the running process shows here. When every RPC stays busy until the
bound, or refuses the envelope as too late, the next payment on that channel shows it. One that a
sweep finishes as expired after a restart gets no such check. A check of every transaction on our
accounts is task 0127.

### breaker-opened

A spend breaker opened (0024): a payer's settlements (`-payer`), settlements to one seller
(`-pay-to`), or one wasm token's transfers (`-asset`) failed on chain past their limit, and their
payments are refused for the cool-down.

1. The `spend_breaker_opened` event names the scope.
2. Then the failures that tripped it.

### budget-nearing

A fee budget (asset, other, free or global) passed its nearing level: at its limit, settlement for
that scope stops until the window rolls (0024). `free` is every account on the free plan together
(0107): full, it refuses each of them, while accounts on a raised plan keep settling. An
account's own budgets raise nothing: a full one refuses only its holder.

1. The `spend_budget_nearing` event names the scope, with the used and maximum stroops.
2. Raise the budget only if the traffic is real. For `free`, the runbook's "Account plans" has a
   query for the accounts behind it, and `SPEND_FREE_STROOPS` stays within `global`.

### commit-unmatched

A settled fee counts against no budget: its reservation was never made, or was pruned meanwhile,
so the fee budgets count low.

1. The `spend_commit_unmatched` event has the key and the state; compare it with the settlement
   record.

## The server

The host probe (`x402-host-probe.timer`, every minute) writes each check twice: as textfiles in
`/var/lib/x402/textfile`, which node_exporter serves to the metrics agent and so to the Prometheus
rules on the monitoring VM, and as EMF lines in `/var/log/x402/host/metrics.log`, shipped as the
stream `host` of `/x402/production/metrics` for the alarms that stay in CloudWatch. Memory and
disk come from node_exporter for the rules, and from the CloudWatch agent for `audit-disk`. A
failed check, or a job that never ran, writes a value past its threshold, so a broken check alarms
rather than reading as healthy. What each network has of its own (its OpenBao socket, WAL folder,
backup, facilitator and watchdog) carries `network` in the textfiles, and as a log field in the EMF
lines; the snapshot, the certificates and the disk are the server's and carry none. The
facilitator's own series get `network` from the agent's scrape target (`deploy/metrics/prometheus.yml`).

With the probe stopped, node_exporter keeps serving the files it last wrote, so its rules
(`x402-openbao-down`, `x402-snapshot-age`, `x402-agent-certificate`, `x402-wal-failing`, `x402-wal-stale` and `x402-backup-age`)
read those last values and keep their state, rather than resolving, and
[textfile-stale](#textfile-stale) fires after 5 minutes. Seen in the 2026-11-25 drill: the file
aged to 630 s while `openbao_up` held its value. Its CloudWatch alarms (`certificate`,
`credentials-stale`) get no line and keep their state too: `probe-silent` became that rule at the
switch. `audit-disk` comes from the CloudWatch agent, covered by
[telemetry-silent](#telemetry-silent); `facilitator-failed` and `watchdog-restart` are written by
the units themselves.

### openbao-down

OpenBao has been down, sealed, or failing its check on the network's socket for 3 minutes: that
network's facilitator can't sign, so its settlement stops. One OpenBao serves every network, so
with it down each network sends its own alert. A signature that fails while OpenBao is up is
[signer-failures](#signer-failures)'.

1. `systemctl status x402-openbao` and `/var/log/x402/openbao/openbao.log`.
2. Unseal or restart it as the [runbook's OpenBao section](runbook.md#openbao) says.

### wal-failing

More than 10 WAL segments wait in `/var/lib/x402/wal/testnet` for 3 minutes, or the probe can't
list the folder: the push to the Storage Box is stuck or slower than Postgres. The probe's
`wal_failing` reads the folder. A segment that isn't pushed has no copy off the server, and the
folder grows by 16 MiB a minute on a disk ClickHouse shares ([disk](#disk) at 80%).

1. `systemctl status x402-wal-testnet@testnet.path` (inactive, or at its start limit, starts
   no push) and that the stanza marker `/var/lib/x402/pgbackrest-stanza.testnet` exists.
2. `journalctl -u x402-wal-testnet@testnet -n 50 --no-pager`, `sudo ls /var/lib/x402/wal/testnet`,
   and pgBackRest's `info` ([runbook, pgBackRest](runbook.md#pgbackrest)) for the box.
3. Once the cause is fixed, the path unit pushes what waits, oldest first; after a start limit,
   `sudo systemctl reset-failed x402-wal-testnet@testnet` first.

### wal-stale

No push has finished for 10 minutes: the stamp `/var/lib/x402/last-ok/wal-push`, the probe's
`wal_push_age_seconds`, is older or missing. Postgres closes a segment each minute while the
facilitator runs (the lease), so a push should end every minute or two. Either the push or
Postgres's copy into the folder is stuck, a backlog is still draining ([wal-failing](#wal-failing)
fires too), or the facilitator has been stopped that long and nothing was written.

1. [wal-failing](#wal-failing)'s steps, if it fires too.
2. Otherwise Postgres's copy: `wal_copy_failing` (from `pg_stat_archiver`) and
   `/var/log/x402/testnet/postgres-testnet.log` for `archive_command` errors.
3. A stopped facilitator: start it ([runbook, Deploy](runbook.md#deploy)); the alert resolves
   with the next push.

### backup-age

The last full pgBackRest backup is over 26 hours old, or there is none: the stamp
`/var/lib/x402/last-ok/pgbackrest-backup`, the probe's `backup_age_seconds`. The timer runs it at
02:30 UTC and the unit retries a failure twice, 20 minutes apart, so the rule fires about 2 hours
after the first night with no backup. The WAL still reaches the box, so recovery to the last
segment stays possible from the older backup, over more WAL.

1. `systemctl list-timers x402-backup-testnet@testnet.timer` and
   `journalctl -u x402-backup-testnet@testnet -n 50 --no-pager`; the stanza marker
   `/var/lib/x402/pgbackrest-stanza.testnet` must exist, or the unit skips.
2. Fix the cause, then `sudo systemctl reset-failed x402-backup-testnet@testnet` and
   `sudo systemctl start x402-backup-testnet@testnet`, which waits for the backup; `info`
   ([runbook, pgBackRest](runbook.md#pgbackrest)) lists it.

### snapshot-age

OpenBao's last good snapshot is over 26 hours old, or there is none: the night's run at 03:15 UTC
and its two retries failed, or the timer didn't start. The rule reads the probe's
`snapshot_age_seconds`, the age of `/var/lib/x402/last-ok/openbao-snapshot`, so it fires about 2
hours after the first night that failed. The older archives stay in the Borg repository; what
changed in OpenBao since the last one has no copy.

1. `journalctl -u x402-openbao-snapshot -n 50 --no-pager` and
   `systemctl list-timers x402-openbao-snapshot.timer`.
2. Fix the cause, then run it by hand as the
   [runbook's OpenBao snapshots](runbook.md#openbao-snapshots) says (`reset-failed` first).

### disk

The server's `/` is over 80% used for 15 minutes. It is shared with ClickHouse and Postgres, and
holds OpenBao's audit volume: at 90% [audit-disk](#audit-disk) fires, the last call before
signing stops. At 80% about 334 GB of 1.67 TB is left, days at any rate seen so far.

1. `df -h /`, then what is ours:
   `sudo du -sh /var/log/x402 /var/lib/docker/volumes/x402-* 2>/dev/null | sort -h`, and the
   images (`sudo docker system df`). The WAL archive and pgBackRest's repository come with 0026.
2. Free what is ours; tell the ClickHouse project's owners if their data is what grew (the Prices
   API watches it as `prices-production-ch-disk-free`).

### audit-disk

OpenBao's audit volume, on `/`, is 90% used or more: [disk](#disk) warned at 80%. The disk is shared with ClickHouse and
Postgres; when it fills, OpenBao refuses the requests it can't audit, and signing stops (ADR 0013).

1. Check that the audit log rotates ([runbook, OpenBao](runbook.md#openbao)): `audit.log.1`
   beside a fresh `audit.log`.
2. `df -h /`, then what is ours:
   `sudo du -sh "$(sudo docker volume inspect -f '{{.Mountpoint}}' x402-openbao-audit)" /var/log/x402`.
   Free what is ours, and tell the ClickHouse project's owners if their data is what grew.

### memory

The server's memory has stayed over 90% used for 15 minutes (`Minimum` of every sample, so a
lasting squeeze, not a merge's spike). ClickHouse shares the machine, held to its own limit.

1. `docker stats --no-stream` for our containers and ClickHouse's, and
   `sudo journalctl -k | grep -i oom` for the kernel's OOM kills.
2. If ClickHouse is what grew, tell its project's owners; if ours, restart what holds it after a
   deploy window is agreed.

### facilitator-failed

`x402@testnet` ended other than in success: a crash, a failed start, a drain cut short, a
dockerd crash, or the watchdog's kill of a hung process ([watchdog-restart](#watchdog-restart)
fires beside it). A crash after `ready` in cycles of a minute or more never reaches the unit's
start limit, so this is what shows it. A planned stop doesn't fire it: the unit takes Compose's
130 after a stop as a success.

1. Its line in `/var/log/x402/host/metrics.log` has `network`, `result` and `exit_status`.
2. Then the end of `/var/log/x402/testnet/facilitator.log` and `facilitator.err.log` before it
   ([runbook, The watchdog](runbook.md#the-watchdog)).

### watchdog-restart

The watchdog stopped an unhealthy facilitator, or the router, and restarted its unit. The alert's
`network` is the facilitator's; with none it is the router, which serves every network. A stopped
watchdog sends nothing here: a hung facilitator or router is then left to [uptime](#uptime).

1. `journalctl -u x402-watchdog@testnet` for the facilitator, `-u x402-router-watchdog@production`
   for the router, then that unit's log before the restart
   ([runbook, The watchdog](runbook.md#the-watchdog)).

### probe-silent

No heartbeat from the host probe for 15 minutes, so the probe's alarms are blind: OpenBao, WAL,
the backups, the snapshot, the certificate and the agent's credentials.

1. If [telemetry-silent](#telemetry-silent) fires too, the agent is the fault: follow it.
2. If not: `systemctl status x402-host-probe.timer x402-host-probe.service` and
   `journalctl -u x402-host-probe -n 30`.

### telemetry-silent

No memory or disk reading from the server's CloudWatch agent for 15 minutes: the agent, its
Roles Anywhere credentials or the server's way out is down, so no log or metric line arrives
either; or its config lost one of the two series.

1. On the server: `systemctl status amazon-cloudwatch-agent x402-cloudwatch-credentials.timer`,
   and the agent's log, `/opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log`.
2. Then [credentials-stale](#credentials-stale) and [certificate](#certificate).

### credentials-stale

The agent's credentials file is older than 125 minutes, or missing: the signing helper's hourly
run has failed twice. Its 12-hour keys still ship for now; when they expire, no log or metric line
reaches CloudWatch.

1. `sudo journalctl -u x402-cloudwatch-credentials -n 20`.
2. Then the certificate, the key and the ARNs in `/etc/x402/cloudwatch-credentials.env`
   ([runbook, The CloudWatch agent](runbook.md#the-cloudwatch-agent)).

### certificate

The Roles Anywhere certificate the agent ships logs with has under 30 days left, or its check
fails. When it expires, no log or metric line reaches CloudWatch.

1. Renew it as the [runbook's CloudWatch agent section](runbook.md#the-cloudwatch-agent) says:
   a new key and CSR on the server, signed by the ClickHouse project's CA holder, committed by pull
   request to `deploy/production`.

## The monitoring VM

### monitoring-heartbeat

Alertmanager's always-firing `Watchdog` stopped reaching the topic
`x402-production-monitoring-heartbeat`, which it publishes to every minute (ADR 0011,
"Heartbeat"): Prometheus, Alertmanager or the VM `monitoring-hel1-01` is down, or the VM's AWS
credential is broken. It fires about 20 minutes after the Watchdog stops (drill, 2026-11-24): the
Prometheus rules have paged no one since then. Its own stack, `X402-production-Heartbeat`.

1. Did the Watchdog reach SNS? Two hours, one-minute periods:

   ```sh
   S=$(date -u -d '-2 hour' +%FT%TZ 2>/dev/null || date -u -v-2H +%FT%TZ); E=$(date -u +%FT%TZ); aws cloudwatch get-metric-statistics --profile stellar --region eu-central-1 --namespace AWS/SNS --metric-name NumberOfMessagesPublished --dimensions Name=TopicName,Value=x402-production-monitoring-heartbeat --statistics Sum --period 60 --start-time $S --end-time $E --query 'sort_by(Datapoints,&Timestamp)[].[Timestamp,Sum]' --output text
   ```

   No points since it fired: nothing reached the topic, go to 2. Points every minute and the
   alarm still in ALARM: the alarm's own settings (`aws cloudwatch describe-alarms --profile stellar --region eu-central-1 --alarm-names x402-production-monitoring-heartbeat`).

2. Is the VM up, and does Alertmanager send?

   ```sh
   ssh monitoring 'uptime; sudo docker ps --format "{{.Names}} {{.Status}}"'
   ssh monitoring 'sudo docker logs --since 30m monitoring-alertmanager-1 2>&1 | grep -i -E "sns|error" | tail'
   ```

   No SSH: the VM or Hetzner, in the Hetzner Cloud console. No `Watchdog` firing in Alertmanager:
   Prometheus doesn't evaluate or doesn't reach Alertmanager. `Watchdog` firing: Alertmanager
   doesn't publish; its log names an SNS or credential error (the VM's certificate, its signing
   helper, or the role's IP condition after the VM's IP changed). A new IP takes the parameter
   and a deploy of the stack: CloudFormation reads the parameter only at deploy, so until then the
   role keeps the old IP and denies every publish, the heartbeat's and the alarm topic's.

   ```sh
   aws ssm put-parameter --profile stellar --region eu-central-1 --type String --overwrite --name /x402/production/monitoring-vm-ip --value <IPv4>
   cd infra && make deploy-production-heartbeat
   ```

3. Meanwhile, the server's agent keeps a few hours of samples in its write-ahead log, so the
   metrics come back with the VM. Until then no rule runs: the logs still reach CloudWatch, and
   the alarms that stay there (below) still fire, but nothing reads the facilitator's metrics.

## Log volume

### log-volume

`/x402/production/app` or `/x402/production/metrics` (the alarm's name ends in `-app` or
`-metrics`) took over 200 MB in an hour: a flood of lines, on the bill and on the server's disk.

1. In Logs Insights on that group, the line that repeats. The app group:
   `stats count() by @logStream, event | sort count() desc | limit 10` (only the facilitator's
   lines have an `event`; the other streams are its own Postgres, tunnel, OpenBao and deploy). The
   metrics group, whose lines have no `event`: `stats count() by @logStream`.
2. Then its cause. `x402-logrotate.timer` keeps the files on the server to 10 rotations of a day
   or 100 MB each.

## Protocol

The check reads each network's protocol from Horizon (`current_protocol_version`, and
`core_supported_protocol_version`, the highest version the Stellar Core behind that Horizon
supports: SDF's Horizon fleet, so an upgraded Core build there, not the validators' vote). The
alarms compare them with two numbers per network in `watch.protocol` in
`infra/envs/production.json`: `expected`, the protocol we have checked the facilitator against,
and `supported`, the highest Core version we have checked the SDK and the RPC against.
`supported` is never below `expected`. On 2026-11-09 testnet was 30/30 and mainnet 29/30: mainnet
ran 29, its Core supported 30, and testnet has run 30 since 2026-11-03, when an older SDK stopped
reading its ledgers, which no alarm saw (task 0111 moved the SDK to 16.4.1). Mainnet moved to 30
on 2026-11-23, `protocol-changed-pubnet` fired at 17:11 UTC, and since #242 both are 30/30.

### protocol-changed

The network now runs a protocol above the version we run against: it upgraded.

1. On a network we serve, check that the facilitator still works: `/health`, and
   a payment through `/verify` and `/settle`.
2. Check that `@stellar/stellar-sdk` and the RPC support the new version (their release notes);
   upgrade the SDK if they don't.
3. Raise `expected` for that network to the new version in a PR, and `supported` with it if it is
   lower (the config refuses `supported` below `expected`); merge it and deploy the alarms
   (`make deploy-production-alarms` in `infra/`). The alarm goes back to OK and re-arms for the
   next version.

### protocol-upgrade-coming

The Stellar Core behind the network's Horizon supports a protocol above `supported`, the highest
we have checked: SDF has upgraded its Core, and the validators can vote the upgrade once enough
of them run it. Mainnet was in this state on 2026-11-06 (29, Core supporting 30), before
`supported` was set to 30, the version testnet already runs.

1. Find the upgrade's date in Stellar's announcements (the network's upgrade schedule).
2. Plan a test of the SDK and the RPC against the new version on testnet, which usually upgrades
   weeks earlier, before it reaches a network we serve.
3. Raise `supported` for that network to the new version in a PR and deploy the alarms: this one
   goes back to OK. `protocol-changed` fires on the upgrade itself, with its own `expected`.

## The Prometheus rules

From 0139's switch, the alarms on the server's metrics run as Prometheus rules on the monitoring
VM (ADR 0011, "Monitoring stack"). The rule file is
[`deploy/metrics/rules/x402-production.yml`](../deploy/metrics/rules/x402-production.yml),
written by `make rules` in `infra/` from the same rows as the alarms
(`infra/src/lib/rules.ts`), so each rule keeps its alarm's name with an `x402-` prefix, its
threshold and this page's section. CloudWatch keeps only the rows that stay (below), and the
Alarms stack builds those alone, so no check is both a rule and an alarm (`route` in `rules.ts`).

- `network` is a label, not part of the name: pubnet adds alert instances, not rules. Each network
  is judged alone: its rules group by `network`, and a restart counts only for the counters of the
  network that restarted. Scraping pubnet takes its name in three lists at once: the host probe's
  `X402_NETWORKS`, the agent's scrape targets and infra's `networks` (`infra/test/rules.test.ts`
  holds them equal). `deploy/metrics/rules/two-networks.test.yml` shows one network's restart and
  faults beside the other, in `promtool`.
- Every Event alarm is one branch of the single rule `x402-event`; its `check` label is the
  alarm's name. A branch fires on any increase in its window, or for a threshold above 1, on that
  many in one period at any 15-second step. A branch with a threshold of 1 on one of the
  facilitator's own counters also fires on a count above 0 in a process of the same network
  started within the window: the process reports again at its start what the last one counted, as
  `history-gone` does, and `increase()` sees no step when the value is the same. `facilitator-failed` and
  `watchdog-restart` don't take this: they are the host probe's counters, which keep their totals
  across restarts.
  `deploy/metrics/rules/event-restart-and-pool-health.test.yml` shows when a branch fires, ends
  and stays quiet, in `promtool`.
- Every alert has `severity`: `critical` for what would page on mainnet (`pending`, the
  `breaker-opened-*` alarms, `budget-nearing`, `sweeps-stopped`, `landed-after-expired`, `pool-health`,
  `commit-unmatched`, `facilitator-silent`, `gauge-stale`), `warning` for the rest (lore 0139,
  decision 1). Until the phone route exists, both go to Slack.
- Without data a rule doesn't keep its state as a CloudWatch alarm does: it resolves once its
  series goes stale, so a resolved message can mean the series stopped. The silence rules say
  which: `facilitator-silent`, `gauge-stale`, `textfile-stale` (for `probe-silent`) and
  `server-silent` (for the agent, `telemetry-silent` in CloudWatch).
- What stays in CloudWatch, 27 alarms in production: the off-server check's (`balance-low` and
  `balance-critical` and `watch-silent`, one of each per network, `watch-errors`, `watch-no-invocations`,
  `upstream-changed`,
  `upstream-silent`, and `protocol-changed` and `protocol-upgrade-coming`, one of each for testnet
  and one for mainnet), the uptime probe's (`uptime`, `uptime-flapping`, one of each per network), the sellers probe's (`sellers`),
  the log path's
  (`telemetry-silent`, `log-volume-app`, `log-volume-metrics`, `emf-validation`, `emf-parsing`, for
  the host probe's EMF lines), and `audit-disk`, `certificate` and `credentials-stale`, which must
  page when the VM can't. Besides them, `monitoring-heartbeat`, its own stack.
- `facilitator-silent`, `gauges-silent` and `probe-silent` read a series' arrival, which
  Prometheus reads another way: `x402-facilitator-silent` (the liveness series),
  `x402-gauge-stale` and `x402-textfile-stale` below.

### gauge-stale

A facilitator gauge has had no successful read for 15 minutes, or none for a network since the
start, while the process runs: its `_last_read_timestamp_seconds` is over 10 minutes old, or
missing, for the rule's 5. Only a process of the same network counts as running, so a stopped
facilitator fires [facilitator-silent](#facilitator-silent) alone. The `gauge` label names the
gauge; find its read error in the app logs
(`metric_issue`, `read-failed`).

### textfile-stale

A host probe textfile in `/var/lib/x402/textfile` is over 5 minutes old, missing, or unreadable
(`node_textfile_scrape_error`). Check the `x402-host-probe` timer and its journal.

### server-silent

No sample from ch-prod-01's metrics agent for 5 minutes. Check `x402-metrics` and
`/var/log/x402/metrics/agent.log` ([runbook](runbook.md#the-metrics-agent)), then the agent's
certificate.

### target-down

The agent has failed to scrape one of its targets (`job`, and `network` for a facilitator) for 5
minutes.

### agent-behind

The metrics agent on ch-prod-01 is over 2 minutes behind in sending to the VM
(`prometheus_remote_storage_queue_highest_timestamp_seconds` against
`..._queue_highest_sent_timestamp_seconds`), or the VM refused samples the agent then dropped
(`prometheus_remote_storage_samples_failed_total`), for 5 minutes. The agent still looks up, so
`server-silent` stays quiet while the rules read old or missing data. These series reach the VM
through the queue they measure, so a sample saying "L seconds behind" arrives L seconds late:
past 5 minutes behind, the VM's lookback no longer reads them, and a lag that long shows as
`server-silent` instead. One refused batch fires this about 5 minutes later, and it holds for
about 10 more, until the batch leaves the 15-minute window. On the server,
`/var/log/x402/metrics/agent.log` names the `remote_write` error: a 4xx refused samples, a 5xx or a
timeout the VM or the way to it; then Caddy's log on the VM.

### agent-certificate

The metrics agent's client certificate has under 30 days left. Renew it as the
[runbook](runbook.md#the-metrics-agent) says.

## Every metric

Every metric in [`@stellar-x402/metrics-catalog`](../packages/metrics-catalog/src/index.ts), then
the AWS metrics the alarms read. What each one measures and where it comes from is in
[G-metrics](../lore/1-tasks/archive/0027_FEATURE_alerts-and-metrics/notes/G-metrics.md). A dimension
set marked "only" is written for those values alone; "none" is a series with no dimension. A metric with no alarm is read in Prometheus on the VM or in the weekly review. `infra/test/alarms.test.ts` fails when the catalog gains a metric this table
lacks. Since 0139's switch the `x402-facilitator` metrics are Prometheus series on the VM, where the
Dimensions column's names are labels, and each field the catalog closes in `fieldValues` is one
too, such as `settlement_outcomes_total`'s `replay`. The column doesn't show the `network` that
collection adds: the agent's scrape to every `x402-facilitator` series, and the host probe to what
each network has of its own (Host metrics). The `x402-host` ones also still reach
CloudWatch from the host probe's EMF lines, and `x402-watch` and `AWS/*` are CloudWatch's alone.

| Metric                                      | Namespace          | Kind, unit     | Dimensions                                               | Alarms                                                                                                        |
| ------------------------------------------- | ------------------ | -------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `settlement_outcomes_total`                 | `x402-facilitator` | counter, Count | `network`, `result`                                      | none                                                                                                          |
| `settlement_refused_after_verify_total`     | `x402-facilitator` | counter, Count | `network`, `stage` (stage pool only)                     | [refused-after-verify](#refused-after-verify)                                                                 |
| `settlement_record_failures_total`          | `x402-facilitator` | counter, Count | `network`                                                | [store-outage](#store-outage)                                                                                 |
| `settlement_history_gone_total`             | `x402-facilitator` | counter, Count | `network`                                                | [history-gone](#history-gone)                                                                                 |
| `settlement_landed_after_expired_total`     | `x402-facilitator` | counter, Count | `network`                                                | [landed-after-expired](#landed-after-expired)                                                                 |
| `settlement_rewrapped_total`                | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_nonce_consumed_elsewhere_total` | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `signer_failures_total`                     | `x402-facilitator` | counter, Count | `network`                                                | [signer-failures](#signer-failures)                                                                           |
| `pool_events_total`                         | `x402-facilitator` | counter, Count | `network`; `network`, `type` (type sequence-resync only) | [pool-health](#pool-health)                                                                                   |
| `settlement_uncertain_total`                | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_submit_failures_total`          | `x402-facilitator` | counter, Count | `network`                                                | [submit-failed](#submit-failed)                                                                               |
| `settlement_budget_exhausted_total`         | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_reconciled_total`               | `x402-facilitator` | counter, Count | `network`; `network`, `state` (state expired only)       | [settlement-expired](#settlement-expired)                                                                     |
| `settlement_reopened_total`                 | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_lease_fenced_total`             | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_hook_failures_total`            | `x402-facilitator` | counter, Count | `network`                                                | [hook-failures](#hook-failures)                                                                               |
| `settlement_already_settled_total`          | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `settlement_nonce_reuse_total`              | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `upto_receiver_entry_refused_total`         | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `lease_changes_total`                       | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `store_prune_failures_total`                | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `search_card_failures_total`                | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `search_vector_failures_total`              | `x402-facilitator` | counter, Count | none                                                     | [search-vector-failed](#search-vector-failed)                                                                 |
| `search_model_up`                           | `x402-facilitator` | gauge, None    | none                                                     | [search-model-down](#search-model-down)                                                                       |
| `search_words_only_total`                   | `x402-facilitator` | counter, Count | none                                                     | [search-words-only](#search-words-only)                                                                       |
| `search_slow_total`                         | `x402-facilitator` | counter, Count | none                                                     | [search-slow](#search-slow)                                                                                   |
| `catalog_internal_errors_total`             | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `catalog_attempts_total`                    | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `catalog_upsert_failures_total`             | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `catalog_attempt_write_failures_total`      | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `catalog_route_template_ignored_total`      | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `discovery_unknown_params_total`            | `x402-facilitator` | counter, Count | none                                                     | none                                                                                                          |
| `spend_breaker_opened_total`                | `x402-facilitator` | counter, Count | `network`, `breaker`                                     | [breaker-opened](#breaker-opened)                                                                             |
| `spend_budget_nearing_total`                | `x402-facilitator` | counter, Count | `network` (budget asset/other/free/global only)          | [budget-nearing](#budget-nearing)                                                                             |
| `spend_failure_attributed_total`            | `x402-facilitator` | counter, Count | `network`, `fault` (fault ours only)                     | [failure-ours](#failure-ours)                                                                                 |
| `spend_commit_unmatched_total`              | `x402-facilitator` | counter, Count | `network`                                                | [commit-unmatched](#commit-unmatched)                                                                         |
| `spend_store_failures_total`                | `x402-facilitator` | counter, Count | `network`                                                | [store-outage](#store-outage)                                                                                 |
| `spend_refused_total`                       | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `balance_read_failures_total`               | `x402-facilitator` | counter, Count | `network`                                                | none                                                                                                          |
| `http_requests_total`                       | `x402-facilitator` | counter, Count | `route`; `status` (status 500 only)                      | [http-500](#http-500)                                                                                         |
| `settlement_sweeps_total`                   | `x402-facilitator` | counter, Count | `network`, `outcome`                                     | [facilitator-silent](#facilitator-silent), [gauges-silent](#gauges-silent), [sweeps-stopped](#sweeps-stopped) |
| `settlement_oldest_open_seconds`            | `x402-facilitator` | gauge, Seconds | `network`                                                | [gauges-silent](#gauges-silent), [pending](#pending)                                                          |
| `pool_queued`                               | `x402-facilitator` | gauge, Count   | `network`                                                | [gauges-silent](#gauges-silent), [queue-waiting](#queue-waiting)                                              |
| `pool_quarantined`                          | `x402-facilitator` | gauge, Count   | `network`                                                | [channel-quarantined](#channel-quarantined), [gauges-silent](#gauges-silent)                                  |
| `pool_channels`                             | `x402-facilitator` | gauge, Count   | `network`                                                | none (registered at the 0139 switch)                                                                          |
| `pool_busy`                                 | `x402-facilitator` | gauge, Count   | `network`                                                | none (registered at the 0139 switch)                                                                          |
| `rpc_endpoints_down`                        | `x402-facilitator` | gauge, Count   | `network`                                                | [gauges-silent](#gauges-silent), [rpc-endpoint-down](#rpc-endpoint-down)                                      |
| `rpc_stalled_seconds`                       | `x402-facilitator` | gauge, Seconds | `network`                                                | [gauges-silent](#gauges-silent), [rpc-stalled](#rpc-stalled)                                                  |
| `balance_reading_age_seconds`               | `x402-facilitator` | gauge, Seconds | `network`                                                | [balance-stale](#balance-stale), [gauges-silent](#gauges-silent)                                              |
| `upto_proxy_ttl_ledgers`                    | `x402-facilitator` | gauge, None    | `network`                                                | [upto-proxy-ttl](#upto-proxy-ttl)                                                                             |
| `fee_charged_stroops`                       | `x402-facilitator` | counter, None  | `network`                                                | none                                                                                                          |
| `link_verifier_ttl_ledgers`                 | `x402-facilitator` | gauge, None    | `network`                                                | none yet (task 0202)                                                                                          |
| `channel_longest_hold_seconds`              | `x402-facilitator` | gauge, Seconds | `network`                                                | `channel-held` (off), [gauges-silent](#gauges-silent)                                                         |
| `openbao_up`                                | `x402-host`        | gauge, None    | none                                                     | [openbao-down](#openbao-down)                                                                                 |
| `wal_failing`                               | `x402-host`        | gauge, None    | none                                                     | [wal-failing](#wal-failing)                                                                                   |
| `wal_push_age_seconds`                      | `x402-host`        | gauge, Seconds | none                                                     | [wal-stale](#wal-stale)                                                                                       |
| `wal_copy_failing`                          | `x402-host`        | gauge, None    | none                                                     | none                                                                                                          |
| `backup_age_seconds`                        | `x402-host`        | gauge, Seconds | none                                                     | [backup-age](#backup-age)                                                                                     |
| `snapshot_age_seconds`                      | `x402-host`        | gauge, Seconds | none                                                     | [snapshot-age](#snapshot-age)                                                                                 |
| `certificate_days_left`                     | `x402-host`        | gauge, None    | none                                                     | [certificate](#certificate)                                                                                   |
| `host_probe_heartbeat`                      | `x402-host`        | gauge, None    | none                                                     | [probe-silent](#probe-silent)                                                                                 |
| `credentials_age_seconds`                   | `x402-host`        | gauge, Seconds | none                                                     | [credentials-stale](#credentials-stale)                                                                       |
| `watchdog_restarts_total`                   | `x402-host`        | counter, Count | none                                                     | [watchdog-restart](#watchdog-restart)                                                                         |
| `facilitator_failures_total`                | `x402-host`        | counter, Count | none                                                     | [facilitator-failed](#facilitator-failed)                                                                     |
| `mem_used_percent`                          | `x402-host`        | gauge, Percent | none                                                     | [memory](#memory), [telemetry-silent](#telemetry-silent)                                                      |
| `disk_used_percent`                         | `x402-host`        | gauge, Percent | `path`                                                   | [audit-disk](#audit-disk), [disk](#disk), [telemetry-silent](#telemetry-silent)                               |
| `ready`                                     | `x402-watch`       | gauge, None    | `network`                                                | [uptime](#uptime), [uptime-flapping](#uptime-flapping)                                                        |
| `portal_ready`                              | `x402-watch`       | gauge, None    | none                                                     | [portal-uptime](#portal-uptime) (off)                                                                         |
| `hub_ready`                                 | `x402-watch`       | gauge, None    | none                                                     | [hub-uptime](#hub-uptime) (off)                                                                               |
| `sellers_ready`                             | `x402-watch`       | gauge, None    | none                                                     | [sellers](#sellers)                                                                                           |
| `spendable_stroops`                         | `x402-watch`       | gauge, None    | `network`                                                | [balance-critical](#balance-critical), [balance-low](#balance-low), [watch-silent](#watch-silent)             |
| `protocol_version`                          | `x402-watch`       | gauge, None    | `network`                                                | [protocol-changed](#protocol-changed), [watch-silent](#watch-silent)                                          |
| `protocol_supported_version`                | `x402-watch`       | gauge, None    | `network`                                                | [protocol-upgrade-coming](#protocol-upgrade-coming)                                                           |
| `upstream_files_changed`                    | `x402-watch`       | gauge, Count   | none                                                     | [upstream-changed](#upstream-changed), [upstream-silent](#upstream-silent)                                    |
| `account_state_mismatches`                  | `x402-watch`       | gauge, Count   | `network`                                                | `account-state` (off)                                                                                         |
| `account_effects_unexpected`                | `x402-watch`       | counter, Count | `network`                                                | `account-effects` (off)                                                                                       |
| `backup_secret_reads`                       | `x402-watch`       | counter, Count | none                                                     | `backup-secret-read` (off)                                                                                    |
| `Errors`                                    | `AWS/Lambda`       | AWS's own      | `FunctionName` `x402-production-watch`                   | [watch-errors](#watch-errors)                                                                                 |
| `Invocations`                               | `AWS/Lambda`       | AWS's own      | `FunctionName` `x402-production-watch`                   | [watch-no-invocations](#watch-no-invocations)                                                                 |
| `NumberOfMessagesPublished`                 | `AWS/SNS`          | AWS's own      | `TopicName` `x402-production-monitoring-heartbeat`       | [monitoring-heartbeat](#monitoring-heartbeat)                                                                 |
| `EMFParsingErrors`                          | `AWS/Logs`         | AWS's own      | `LogGroupName` `/x402/production/metrics`                | [emf-parsing](#emf-parsing)                                                                                   |
| `EMFValidationErrors`                       | `AWS/Logs`         | AWS's own      | `LogGroupName` `/x402/production/metrics`                | [emf-validation](#emf-validation)                                                                             |
| `IncomingBytes`                             | `AWS/Logs`         | AWS's own      | `LogGroupName`, each of our log groups                   | [log-volume](#log-volume)                                                                                     |

## Drills

How an alarm was fired on purpose, so it can be done again. Times are UTC. The delivery test
(`make fire-test`) is under [emf-validation](#emf-validation).

### 2026-11-06: the balance alarms

- **Before:** say in `#stellar-x402-bot` that a drill is starting, so no one tops up or reads
  `balance-critical` as a theft. Check that the latest real `spendable_stroops` is above 25 XLM
  (250,000,000 stroops), or the next real point won't clear the alarms, and that `watch-errors`,
  testnet's `watch-silent` and `watch-no-invocations` are OK: without the check's next point both balance alarms stay in ALARM.
  Write the fake point for `stellar:testnet` only, never for a pubnet network.
- **How:** one fake `spendable_stroops` point of 50,000,000 stroops (5 XLM), below both
  thresholds (25 and 10 XLM), written by hand at 11:19:01 with the `stellar` SSO profile:

  ```sh
  aws cloudwatch put-metric-data --profile stellar --region eu-central-1 --namespace x402-watch \
    --metric-data \
    '[{"MetricName":"spendable_stroops","Dimensions":[{"Name":"network","Value":"stellar:testnet"}],"Value":50000000,"Unit":"None"}]'
  ```

- **What happened:** `Minimum` over the 11:15 period read 5 XLM. `balance-low-testnet` went to
  ALARM at 11:20:10 and `balance-critical-testnet` at 11:20:35; the check's next real point
  (99,988,728,192 stroops) put both back to OK at 11:25:10 and 11:25:35. Slack showed the four
  messages, each naming the fee account and the top-up step, in `#stellar-x402-bot`.
- **What it shows:** the alarms' thresholds, statistic and path to Slack. Not the check's own read
  of a low balance, which
  [infra/test/watch-balance.test.ts](../infra/test/watch-balance.test.ts) covers against a faked
  RPC.
- **In the metric's history:** CloudWatch can't delete the fake point, so `spendable_stroops` for
  `stellar:testnet` reads a 5 XLM minimum at 11:15 to 11:20 on 2026-11-06. It is the drill's, not a
  real balance.

### 2026-11-09: the stop window and fake points

- **Before:** posted in `#stellar-x402-bot` about 10 minutes ahead. All 47 alarms OK, no settlement
  open (`settlement_oldest_open_seconds` 0), no deploy running (`x402-deploy@production`
  inactive), the Watch function's reserved concurrency 1.
- **The stop window,** 13:26:45 to 13:45:43. On the server:

  ```sh
  sudo systemctl stop x402@production
  sudo systemctl stop x402-host-probe.timer x402-cloudwatch-credentials.timer amazon-cloudwatch-agent
  ```

  and the Watch function held at reserved concurrency 0, so the schedule's runs never started:

  ```sh
  aws lambda put-function-concurrency --region eu-central-1 \
    --function-name x402-production-watch --reserved-concurrent-executions 0
  ```

  The credentials timer stops too, so it can't start the agent mid-window. Back: `sudo systemctl
reset-failed x402@production`, the agent, the credentials timer and the probe timer started, then
  `x402@production`; the reserved concurrency back to 1, the stack's value. `/health` read
  `ready` at 13:46:44.

- **Fake points,** with `aws cloudwatch put-metric-data` and the admin SSO profile, testnet's
  dimensions (the protocol alarms both networks'):

  | When                         | Metric (namespace)                                                                                                                                                | Dimensions                    | Value                                            | For                                                                                                  |
  | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
  | Every minute, 13:28 to 13:43 | `pool_queued`, `rpc_on_fallback`, `rpc_stalled_seconds`, `settlement_oldest_open_seconds`, `balance_reading_age_seconds`, `pool_quarantined` (`x402-facilitator`) | `network`                     | 1, 1, 200, 1000, 600, 1                          | `queue-waiting`, `rpc-on-fallback`, `rpc-stalled`, `pending`, `balance-stale`, `channel-quarantined` |
  | The same minutes             | `credentials_age_seconds`, `openbao_up`, `disk_used_percent` (`x402-host`)                                                                                        | none; `path` `/`              | 8000, 0, 90                                      | `credentials-stale`, `openbao-down`, `audit-disk`                                                    |
  | Once, 13:48:19 to 13:48:26   | each Event alarm's counter, with its alarm's dimensions                                                                                                           | as the alarm                  | 1 (`pool_events_total` for `sequence-resync`: 5) | the 18 Event alarms                                                                                  |
  | 13:49 and 13:55              | `protocol_version`, `protocol_supported_version` (`x402-watch`)                                                                                                   | `network`, testnet and pubnet | testnet 31 and 31, pubnet 30 and 31              | the 4 protocol alarms                                                                                |

  The Level alarms' points went in while their producers were stopped: a `Minimum` alarm can't
  be moved while real samples arrive.

- **What happened:** 37 alarms went to ALARM between 13:29:22 and 13:55:52 and back to OK by
  14:19:31, each in the table above, all seen in Slack. `uptime` fired 7.5 minutes after the
  stop. With the agent stopped, `probe-silent` and `facilitator-silent` fired from its silence as
  much as from the probe's and the facilitator's.
- **What it shows:** the silence alarms against a real stop, and the other alarms' thresholds,
  statistics and path to Slack. Not that each producer writes the bad value; the unit tests cover
  that.
- **Found:** a planned stop of `x402@production` ended `failed` (Compose's 130 after systemd's
  stop signal) and counted `facilitator_failures_total`, so `facilitator-failed` fired at
  13:46:53 for the window's own stop. Fixed by #163 (`SuccessExitStatus=130`).
- **Not fired:** `gauges-silent` and `sweeps-stopped` need a partly broken process (gauges
  missing while sweeps run, sweeps that run but list nothing), which neither a stop nor a fake
  point can cause safely; `log-volume`, `emf-parsing` and `watch-errors` read `AWS/` namespaces,
  which take no hand-written point; `certificate` reads the hour's `Maximum`, and every hour holds
  the probe's real days left.
- **In the metrics' history:** CloudWatch can't delete a point. The values above, from 13:28 to
  13:55 on 2026-11-09, are the drill's, not real readings.

### 2026-11-09: the disk alarm

- **After the deploy** that turned `disk` (80%) and `memory` (90%) on and raised `audit-disk` to 90%
  (15:11:44 UTC, decision 73): `make fire-test` at 15:13:28, seen in Slack; each new alarm sent one
  OK when it first read data (15:13).
- **How:** one fake `disk_used_percent` point of 85% on `/` a minute, 15:15:46 to 15:30:03, with
  the admin SSO profile: above `disk`'s 80%, below `audit-disk`'s 90%.
- **What happened:** `disk-root` went to ALARM at 15:26:16, after 3 five-minute periods above 80%,
  and back to OK at 15:36:16 on the real 60%. `audit-disk` stayed OK: the warning comes first.
- **Not fired: `memory`.** It takes the `Minimum` of every sample, and the agent writes a real one
  (about 3%) every minute, so a fake point can't move it without stopping the agent again.
- **In the metrics' history:** `disk_used_percent` for `/` reads 85% from 15:15 to 15:30 on
  2026-11-09: the drill's, not a real reading.

### 2026-11-24: the heartbeat

- **After the deploy** that turned `heartbeat` on (12:48:08 UTC, with Alertmanager's `Watchdog`
  publishing every minute since 11:55 through soroban-infrastructure#19): the alarm read OK at
  12:49:12 on 5 messages a period; `make fire-test ALARM=x402-production-monitoring-heartbeat`
  at 12:49:29, both actions to `x402-production-alarms` executed.
- **How:** `ssh monitoring 'sudo docker stop monitoring-alertmanager-1'` at 12:50:54, and
  `docker start` once the alarm fired. Nothing else on the VM alerts on x402 before the switch,
  so the gap lost no alert.
- **What happened:** ALARM at 13:11:33, 20 minutes 39 seconds after the stop, not the 10 to 15
  that two empty 5-minute periods suggest: CloudWatch waits for late data before it reads a
  period as missing. Alertmanager started at 13:11:50; OK at 13:13:33.
- **Not seen in Slack.** SNS delivered the ALARM once to its one subscription, Amazon Q
  (`NumberOfNotificationsDelivered` 1, `NumberOfNotificationsFailed` 0 at 13:11), and the OK once
  at 13:13:33. Amazon Q's Slack token had been inactive since 2026-11-20 or before, so Slack
  refused both (`account_inactive` in `/aws/chatbot/x402-production-alarms`, us-east-1), as it
  did the fire-test at 12:49:29. Nothing in AWS showed it. Found on 2026-11-25 and the drill run
  again ([2026-11-25: the heartbeat, again](#2026-11-25-the-heartbeat-again)).
- **Why stopping Alertmanager covers the VM and Prometheus:** the alarm reads only the heartbeat
  topic's `NumberOfMessagesPublished`. Prometheus evaluates the `Watchdog` and Alertmanager
  publishes it, so a stopped Prometheus (no alert to send), a stopped Alertmanager (nobody to
  send it) and a stopped VM (neither) all end the same way: no publish. The drill stopped the
  last link in that chain.
- **What it shows:** the topic's count, the alarm's missing-data rule and its path to Slack. A
  broken credential, the other cause, was seen for real at 11:43–11:46 before the helper's
  `HOME` fix: `NotificationsFailed` posted it to Slack (soroban-infrastructure#19).

### 2026-11-25: the heartbeat, again

- **Why again:** the 2026-11-24 drill never reached Slack. Amazon Q's Slack token was inactive
  (`account_inactive` since 2026-11-20 or before, in `/aws/chatbot/<configuration>` in
  `us-east-1`), so no CloudWatch alarm of x402, prices-api or the explorer reached Slack in that
  time, while SNS reported every delivery. Fixed at 13:53 UTC by authorizing the Amazon Q app in
  Slack again, then inviting its bot to each channel; the fire-test at 13:56:05 was seen.
- **How:** `ssh monitoring 'sudo docker stop monitoring-alertmanager-1'` at 14:00:08 UTC, started
  again at 14:20:40.
- **What happened:** ALARM at 14:20:33, 20 minutes 25 seconds after the stop, and OK at 14:22:33,
  each delivered once by SNS and each seen once in `#stellar-x402-bot` (the OK as a reply in the
  ALARM's thread). No error in Amazon Q's log.

### 2026-11-25: the switch's drill

Every rule fired once the same day as the switch (0139, G-switch-plan), in Slack through
Alertmanager, with its `check`, `severity` and description, and resolved. The times are the
VM's `ALERTS{alertstate="firing"}`, UTC.

- **The drill textfile,** `/var/lib/x402/textfile/drill.prom` on ch-prod-01, rewritten every
  minute from 14:20:53 to 14:41, then removed. Every series carried `drill="1"` and, where a rule
  aggregates by network, `network="drill"`: the gauges past their thresholds, `openbao_up 0`, a
  flat `settlement_sweeps_total`, and each Event counter at 0, then 1 from 14:21:39
  (`pool_events_total{type="sequence-resync"}` 5). The Event rule sent 19 messages, one per
  check; `http-500`, `verify-rpc-unavailable`, `facilitator-failed` and `watchdog-restart` sum
  across networks, so they carry none. `store-outage`'s next step names
  `x402-db-drill@production`, the drill network's name.
- **`gauge-stale`:** a stamp 1000 s old (`settlement_oldest_open_seconds_last_read_timestamp_seconds`,
  `network="drill"`) in the drill textfile from 14:42 to 14:49, while the process ran. The rule
  is gated on the liveness series, so a stopped process never fires it (that is
  `facilitator-silent`'s); G-switch-plan had expected the stop window to.
- **The stop window,** 14:28:50 to 14:39:31, announced in the team's channel: `x402@production`
  and `x402-host-probe.timer` stopped, then started. `target-down` (`job` facilitator),
  `textfile-stale` for each of the probe's 3 files, `facilitator-silent` 10 minutes after the
  stop, and CloudWatch's `uptime` (14:36:48, seen) fired. `/health` read `ready` at 14:40.
- **The agent,** `x402-metrics` stopped 15:18:44 to 15:24:08: `server-silent` fired at 15:24:00.
  `facilitator-silent` went pending at 15:23:40 and resolved with the agent.
- **Found:**
  - Stopping the agent's node-exporter alone can't fire `target-down` for `job` node:
    `x402-metrics.service` runs Compose with `--abort-on-container-exit` and `Restart=on-failure`,
    so the whole agent came back in 5 seconds (14:49:29 to 14:49:34). `target-down` fired for the
    facilitator's target instead.
  - Removing a textfile fires `textfile-stale` once for it (`drill.prom`, 14:54:30): its last
    mtime is read for 5 more minutes and grows past 300 s. One message, resolved at once.
  - `breaker-opened-asset`'s text read "A asset spend breaker"; it reads "The … spend breaker" now.
- **Not fired live:** `agent-behind` (`agent-behind.test.yml`), `disk-root`, `memory` and
  `agent-certificate` (the on-table says why).
- **In the metrics' history:** every series with `drill="1"` between 14:20 and 14:55 on
  2026-11-25 is the drill's, and the facilitator's and the agent's gaps are the windows above.

### 2026-11-27: the upstream alarms

- **Before:** `make check-series GROUP=upstream` passed at 08:13 and again at 09:05, after the
  08:00 run's first point (`upstream_files_changed` 0, one sample). With 0, `upstream-changed`
  can't fire on its first evaluation, and with a point today `upstream-silent` can't either.
  The Alarms stack deployed both at 09:08:49 (`soroban-admin` SSO profile); `upstream-changed`
  read OK at 09:09:18 and `upstream-silent` at 09:15:52.
- **How:** `make fire-test ALARM=x402-production-upstream-changed`, then
  `ALARM=x402-production-upstream-silent`: set-alarm-state, not a fake point. A fake point can't
  fire `upstream-silent`, since a point is what keeps it OK, and a fake 1 for `upstream-changed`
  would stay in its one-day window and keep it in ALARM until the window passes.
- **What happened:** `upstream-changed` ALARM at 09:14:57 and OK at 09:16:10; `upstream-silent`
  ALARM at 09:18:02 and OK at 09:39:03, 21 minutes later: CloudWatch evaluates the two-day alarm
  less often, so wait for it. Each change was delivered by SNS and seen in `#stellar-x402-bot`.
- **What it shows:** both alarms' path to Slack and their return to OK on the real point. The
  OK message names the period as 09:00 to 09:00 UTC, not midnight, so the 08:00 run's point
  falls in the period that ends at 09:00 the same day.
- **In the metric's history:** nothing: no point was written by hand.

### 2026-12-03: the backups alarms

- **Before:** the rules from #301 reached the monitoring VM at about 13:53 UTC on 2026-12-02
  (pinned at `048a6779`, soroban-infrastructure#29); all three were inactive, and at 13:54
  `wal_failing` read 0, `wal_push_age_seconds` 39 and `backup_age_seconds` 2560. That is
  `make check-series GROUP=backups` for this group: it checks nothing in CloudWatch since 0139's
  switch and points to the rules' selectors on the VM. The timer's backup `20261203-023001F`
  ended at 02:31:25, so the backup stamp was fresh before the drill.
- **How:** `x402-wal-testnet@production.path` stopped at 10:06:25 (the last push's stamp
  10:05:50), so no push ran while Postgres went on copying a segment a minute into the WAL
  folder; it was started again at 10:22:14. The backup stamp
  `/var/lib/x402/last-ok/pgbackrest-backup` had its mtime set 27 hours back with
  `touch -c -d` at about 10:07:30 (from 02:31:25.761158596 to 2026-12-01 23:31:25.761158596;
  the probe read `backup_age_seconds` 124625 at 10:08:39) and the original mtime put back at
  10:12:49. No backup, segment or repository was touched.
- **What happened:** `x402-backup-age` firing at 10:12 and resolved at 10:17;
  `x402-wal-stale` and `x402-wal-failing` both firing at 10:20 and resolved at 10:25. 16
  segments waited at the restart; the push sent them all, the folder was empty by 10:23, and the
  wal-push stamp read 10:22:51. All six messages were seen in Slack.
- **What it shows:** each rule's path to Slack and its return to OK on the real values. Stop
  the push for at least 16 minutes: `wal-stale` needs the stamp 10 minutes old and
  `wal-failing` more than 10 waiting segments, each with the rule's `for: 2m` and its 1-minute
  window, so both fired 14 minutes after the stop, and Slack needs time to show them before the
  restart. A resolved message comes 2 to 5 minutes after
  the value is back, in Alertmanager's next round.
- **In the metric's history:** `backup_age_seconds` near 124600 from 10:08 to about 10:13,
  `wal_push_age_seconds` up to about 1000 and `wal_failing` 1 until 10:23.

### 2026-12-23: mainnet's stop window

- **Before:** the rules of soroban-infrastructure#31 reached the monitoring VM at 11:14; the
  playbook followed, and testnet's facilitator restarted at 11:28:47, mainnet's beside it. The Watch, Uptime and
  Alarms stacks were deployed from `d8486f38` by 11:53. Every x402 alarm but `upstream-changed`
  was quiet at 12:11:44.
- **How:** `x402@pubnet` stopped at 12:12:42 and started again at 12:23:13. No seller had a key
  for mainnet yet. The balance alarms and `watch-silent` got `make fire-test ALARM=<name>`
  instead: a fake point is never written for pubnet.
- **What happened:** `x402-target-down` fired at 12:17:55, `uptime-pubnet` at 12:20:35,
  `x402-facilitator-silent` at 12:22:55 and `uptime-flapping-pubnet` at 12:23:38. The two rules
  resolved by 12:23:31, `uptime-pubnet` at 12:24:35 and `uptime-flapping-pubnet` at 12:44:38.
  set-alarm-state put `balance-low-pubnet` in ALARM at 12:01:11, `balance-critical-pubnet` at
  12:01:42 and `watch-silent-pubnet` at 12:02:13; each read OK within a minute.
- **What it shows:** a stopped mainnet fires its own alarms and none of testnet's, and `/health` showed
  testnet ready throughout. `/supported` was a 503 for both networks, as the router means it.
- **Found:** both false alarms of the day came from a gap in what an alarm reads, not from a
  fault.
  - `x402-facilitator-silent` fired for pubnet at 11:24:55: the playbook takes longer than the
    10 minutes the rule waits. Start it right when the rules are loaded, or say in
    `#stellar-x402-bot` that this alarm will come.
  - `uptime-flapping` fired for both networks when it was created, at 11:54, and cleared at 12:11:
    its 30-minute window counts a minute without data as a failure, and the new probes were 4
    minutes old. After a change of the probes' names, deploy Alarms at once and say so in the
    channel: waiting would fire the old `uptime` instead.
- **Not fired live for mainnet:** the rules that read a gauge or a counter (`x402-pending`,
  `x402-balance-stale` and the like). They read both networks in one expression, fired on
  2026-11-25 with a drill network, and mainnet sends the same 61 series as testnet.

### 2026-12-28: each network on its own

Four drills on the server and one on another machine (tasks 0191 and 0195). Times are UTC, read from
Prometheus every 10 to 30 s; no message was checked in Slack. Both networks ran `d8486f38`, and no
settlement was open. Each drill fired only the alarms of the network it touched.

- **An image our workflow didn't sign,** 15:03: mainnet's `deploy.sh` with the digest of an image from
  before #381. The deploy failed with cosign's `no signatures found` and `refused`; mainnet's
  facilitator was not restarted.
- **Testnet stopped,** 15:10:47 to 15:22:54. `x402-target-down`, `uptime`, `x402-facilitator-silent`
  and `uptime-flapping` fired for testnet. Mainnet's facilitator stayed ready, but the explorer's API
  could not sell on mainnet: its new processes read the router's `/supported`, a 503 while one
  network is down. #437 changes that; the payment is repeated once the router with it is deployed (0195).
- **Testnet's search model and mainnet's backups,** 16:08:57 to 16:28:57: the model and
  `x402-wal-pubnet@pubnet.path` stopped, and mainnet's backup stamp set 27 h back.
  `x402-backup-age` fired for mainnet at 16:13:04, `x402-search-model-down` for testnet at 16:14:37,
  `x402-wal-stale` at 16:22:49 and `x402-wal-failing` at 16:23:20 for mainnet. All resolved by
  16:31:01.
- **Mainnet's search model,** stopped from 16:38:13 to about 16:48: `x402-search-model-down` fired for
  mainnet at 16:43:35 and resolved at 16:49:19. Neither model's stop touched a facilitator.
- **Mainnet hung,** its facilitator's process stopped with `SIGSTOP` at 23:55:11. A payment on testnet
  that started at 23:55:18 settled at 23:55:26
  (`c3a2e3a274ce267330657878f280f9170ff83ceecab9a52a713e65474dc0466e`). The watchdog restarted mainnet,
  ready again by 23:56:18, and `watchdog-restart` and `facilitator-failed` fired for it at 23:57:01.
- **No testnet at all,** on another machine: the tunnel and the router from their Compose files, on
  networks named as the playbook's, with no project of testnet's. Both started, and
  `http://router:4021` answered on the tunnel's networks (`/health` a 503: no facilitator ran). The tunnel's token was a made-up one, so no
  request came in through Cloudflare.
- **Not fired live for mainnet,** accepted by the owner on 2026-12-29: `x402-rpc-stalled`,
  `x402-balance-stale`, `x402-pending`, `x402-queue-waiting`, `x402-channel-quarantined`,
  `x402-sweeps-stopped`, `x402-rpc-on-fallback`, `x402-gauge-stale`, and the 20 other checks of
  `x402-event`. To fire most of them, mainnet's payments would have to break. One rule reads both networks, and
  mainnet sends every series these rules read. All but three fired on 2026-11-25 with a drill
  network; `search-words-only`, `search-vector-failed` and `search-slow` are newer and have no drill
  on record.
- **In the metrics' history:** mainnet's `backup_age_seconds` up to about 147,400 from 16:09 to 16:29.
