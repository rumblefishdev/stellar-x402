# infra

The facilitator's AWS side, in CDK (task 0027): the logging role the server's CloudWatch agent
assumes, the alarms and their path to Slack, the uptime probe, and the off-server check.
Everything is in `eu-central-1` on the team's shared account, deployed by hand with SSO; no
workflow holds AWS credentials (0027 decision 3). The account's existing default bootstrap is used.

The alarms are listed, with the reasoning behind each shape, in
[the alarm list](../lore/1-tasks/archive/0027_FEATURE_alerts-and-metrics/notes/G-alarm-list.md);
the metrics they read in [`@stellar-x402/metrics-catalog`](../packages/metrics-catalog). Where
this code came from in the sibling projects is in
[R-infra-patterns](../lore/1-tasks/archive/0027_FEATURE_alerts-and-metrics/notes/R-infra-patterns.md).

## Stacks

No stack takes anything from another (decision 27): alarms find metrics, log groups and functions
by name, so each one deploys alone.

| Stack                       | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Changes                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `X402-production-Telemetry` | IAM Roles Anywhere trust anchor (the ClickHouse project's client CA), profile, the logging role, `/x402/production/app` and `/x402/production/metrics` (30 days, kept on a stack delete, not on a failed create's rollback)                                                                                                                                                                                                                                                                                                  | Rarely: IAM on a shared account            |
| `X402-production-Alarms`    | SNS topic `x402-production-alarms`, Amazon Q Developer (Chatbot) to `#stellar-x402-bot`, the alarms of the groups that are on                                                                                                                                                                                                                                                                                                                                                                                                | Thresholds, groups going on                |
| `X402-production-Uptime`    | The sellers probe, `x402-production-sellers-probe`, its own code, every 5 minutes: the testnet catalog's sellers as a paying agent needs them (`sellers_ready`, task 0042). And the uptime probes, one code, each every minute to `x402-watch`: `x402-production-uptime-probe-testnet` and `-pubnet` that network's state in the router's `/health` (`ready`), `-portal-uptime-probe` the portal backend's (`portal_ready`), `-hub-uptime-probe` the API hub's `/api/hub/me` through the explorer's CloudFront (`hub_ready`) | The probes' code, `uptime` in the config   |
| `X402-production-Watch`     | `x402-production-watch`: every 5 minutes reads each network's fee account through RPC with `checkFacilitatorBalance` and publishes `spendable_stroops`, and each network's protocol from Horizon (`protocol_version`, `protocol_supported_version`), to `x402-watch`; the theft and secret-read sections follow                                                                                                                                                                                                              | The check's code, the RPC and Horizon URLs |
| `X402-production-Heartbeat` | SNS topic `x402-production-monitoring-heartbeat`, which Alertmanager's `Watchdog` on the monitoring VM reaches every minute, the alarm `x402-production-monitoring-heartbeat` on it (group `heartbeat`, missing data breaching), and the VM's own Roles Anywhere anchor (same CA), profile and role                                                                                                                                                                                                                          | Rarely: IAM on a shared account            |

The logging role trusts only `CN=x402-cloudwatch-agent-production` from that CA, and only on
our trust anchor. It can only create streams in and write to the two log groups, and put metrics
in `x402-host`, all from the server's IP. It reads nothing and can't reach a secret.

The monitoring VM's role (ADR 0011, "The VM's AWS identity"; lore 0139) trusts only
`CN=x402-monitoring-vm-production` from the same CA, on the Heartbeat stack's own anchor, and can
only `sns:Publish` to the heartbeat topic and `x402-production-alarms`, from the VM's IP. Synth
refuses the same CN for both roles. Amazon Q drops a message on `x402-production-alarms` that isn't
in its custom-notification envelope (`version`, `source: "custom"`, `content`), so Alertmanager's
SNS receiver for that topic, the failed-notification route, has to send one; the VM's SNS client
keeps the default endpoint, IPv4 only, which the role's IP condition expects.

The `x402-host` condition binds `PutMetricData` only. An EMF line written with `PutLogEvents` to
`/x402/production/metrics` can name any namespace, `x402-watch` included, so the role doesn't
guard the off-server alarms. Their statistics do, since a forged point can't hide a real one from
`Minimum` (a balance, `ready`) or `Maximum` (a count). A forged point can quiet an alarm on a
metric's own silence (`watch-silent`, `upstream-silent`), so the `AWS/Lambda` alarms on the Lambdas'
silence and failed runs stay beside those (G-alarm-list, "Statistics"). A forged point can still hold an alarm in ALARM, so
#115's check also posts each theft finding to the topic itself (decision 64).

The same path reaches the shared account's other namespaces, such as `SorobanBlockExplorer/Indexer`,
which other projects alarm on, and EMF lines can create custom metrics there without limit. Their
owners are told before `host` goes on (decision 65). `log-volume` is the ceiling: it goes on with
`host`, and synth refuses `host` without it.

## Before the first deploy

1. `aws sso login --profile stellar && export AWS_PROFILE=stellar` (the account that profile points to).
2. Node 22 and `pnpm install --frozen-lockfile` at the repo root.
3. The SSM parameters the stacks read at deploy, plain `String`, set once by hand in
   `eu-central-1`. They stay out of this public repo:

   | Parameter                             | Value                                                                                              |
   | ------------------------------------- | -------------------------------------------------------------------------------------------------- |
   | `/x402/production/server-ip`          | The server's public IPv4, bare (no `/32`): the box `/soroban/production/ch-ip` points at           |
   | `/x402/production/monitoring-vm-ip`   | The monitoring VM's public IPv4, bare: `monitoring-hel1-01` (soroban-infrastructure `monitoring/`) |
   | `/x402/production/slack-workspace-id` | `T…`, the same workspace as the explorer's (`/soroban-explorer/production/slack-workspace-id`)     |
   | `/x402/production/slack-channel-id`   | `C…`, `#stellar-x402-bot`                                                                          |

   ```bash
   aws ssm put-parameter --region eu-central-1 --type String --name /x402/production/server-ip --value <IPv4>
   ```

4. In Slack, `/invite @aws` in `#stellar-x402-bot`. The workspace is already authorized in Amazon
   Q Developer on the account, so no console step. A channel configuration made by hand for the
   same channel should be removed first.

## Commands

From `infra/`:

```bash
make synth-production           # no AWS access needed
make diff-production            # all stacks, --strict
make deploy-production          # prints the full diff, then deploys all stacks
make deploy-production-alarms   # one stack: -telemetry, -uptime, -alarms, -watch, -heartbeat (diff first, --exclusively)
make fire-test                  # the delivery test, after every deploy of the alarms
make check-series GROUP=host    # before a group goes on
make check-emf-disabled         # once, when the alarms first go on
make telemetry-arns             # what the server's credential helper is started with
```

Every deploy is agreed separately: the account is shared. On a fresh account or a rebuild,
deploy Watch first, then `make check-series GROUP=watch`, `GROUP=protocol` and, after 08:00 UTC, `GROUP=upstream`, then Alarms: `--all` may create the
alarms before the check has run, and `watch-no-invocations` pages on missing data. Heartbeat
likewise: with `heartbeat` on, a rebuild makes the topic and the alarm together, and the alarm
fires about 20 minutes later unless the VM's Watchdog reaches the new topic first, so turn the
group off for a rebuild and on again once `NumberOfMessagesPublished` shows it.

After a deliberate delete of the Telemetry stack, its log groups stay, and a new deploy fails on
them until they are imported (`cdk import`) or deleted. Read the diff for removals too:
`--require-approval broadening` stops only on IAM widening.

**The delivery test** (decision 12, ADR 0011): a deploy of the alarms is done only when a person
sees `make fire-test`'s message in `#stellar-x402-bot`. It sets `x402-production-emf-validation`
(or `ALARM=<name>`) to ALARM and prints the alarm's action history: a publish that SNS refused
shows only there. If the history says the action succeeded and Slack shows nothing, Chatbot's log
is in `us-east-1`, `/aws/chatbot/x402-production-alarms`.

## Alarm groups

A group in `envs/production.json`'s `alarmGroups` is either absent or on with its actions; no alarm
exists with its actions off (decision 26).

| Group           | Alarms                                                                                                                                         | On when                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `uptime`        | `uptime`, `uptime-flapping`, one of each per network                                                                                           | The probe's `ready` has data, a few minutes after the Uptime stack's deploy (decision 37)                                                     |
| `portalUptime`  | `portal-uptime`                                                                                                                                | The portal's probe's `portal_ready` has data, as `uptime` (0106 decision 21)                                                                  |
| `sellers`       | `sellers`                                                                                                                                      | The sellers probe's `sellers_ready` has data, a few runs after the Uptime stack's deploy (0042)                                               |
| `hubUptime`     | `hub-uptime`                                                                                                                                   | The hub's backend is routed in the explorer's distribution, and its probe reads 1 (0106, 21)                                                  |
| `telemetry`     | `emf-validation`, `emf-parsing`                                                                                                                | On                                                                                                                                            |
| `facilitator`   | Availability and Settlement, `facilitator-silent`, `gauges-silent`                                                                             | The facilitator's metric lines reach CloudWatch (#113)                                                                                        |
| `channelHeld`   | `channel-held`                                                                                                                                 | 0089 emits its gauge                                                                                                                          |
| `host`          | `openbao-down`, `certificate`, `credentials-stale`, `watchdog-restart`, `facilitator-failed`, `probe-silent`, `telemetry-silent`, `audit-disk` | #113's probe and agent run, after its restart window                                                                                          |
| `backups`       | `wal-failing`, `wal-stale`, `backup-age`                                                                                                       | pgBackRest archives WAL and has made a backup; 0026 turns it on (decisions 40, 71)                                                            |
| `snapshots`     | `snapshot-age`                                                                                                                                 | OpenBao's daily snapshot has run; 0026 turns it on (decisions 40, 71)                                                                         |
| `disk`          | `disk` per mount                                                                                                                               | 80%, the warning before `audit-disk`'s 90% on the same mount (0027 decision 73)                                                               |
| `memory`        | `memory`                                                                                                                                       | 90%, set after 3 days of data (0027 decision 72)                                                                                              |
| `logVolume`     | `log-volume` per log group                                                                                                                     | With `host` (#113), at a coarse 200 MB an hour until measured (decision 65)                                                                   |
| `watch`         | `balance-low`, `balance-critical`, `watch-errors`, `watch-silent`, `watch-no-invocations`                                                      | The Watch stack's Lambda publishes `spendable_stroops` (#115)                                                                                 |
| `watchSecurity` | `account-state`, `account-effects`, `backup-secret-read`                                                                                       | The check's theft and secret-read sections publish: task 0127 (decisions 68, 71)                                                              |
| `protocol`      | `protocol-changed`, `protocol-upgrade-coming`                                                                                                  | The check's protocol section publishes both versions for each network in `watch.protocol` (decision 70)                                       |
| `upstream`      | `upstream-changed`, `upstream-silent`                                                                                                          | The check's 08:00 UTC run publishes `upstream_files_changed` (task 0029)                                                                      |
| `heartbeat`     | `monitoring-heartbeat`, in the Heartbeat stack: deploy it with `make deploy-production-heartbeat`                                              | The topic's `NumberOfMessagesPublished` shows Alertmanager's `Watchdog` every minute (docs/monitoring.md, monitoring-heartbeat, step 1; 0139) |

`heartbeat` is the exception to what follows: check-series builds only the Alarms stack, so it
says "no alarm to check" for it. Its check is the topic's `NumberOfMessagesPublished`
(docs/monitoring.md, monitoring-heartbeat, step 1), and its deploy `make deploy-production-heartbeat`.

Since 0139's switch a group's rows go one of two ways (`route` in `src/lib/rules.ts`): a row on
the server's metrics is a Prometheus rule on the monitoring VM, and a row that stays in CloudWatch
(the off-server check's, the uptime probe's, the log path's, and `audit-disk`, `certificate` and
`credentials-stale`) is an alarm. `host` has both. `make check-series GROUP=<group>` says which:
for a group of rules alone it lists them and stops.

To turn on a group of rules: set the flag (and any threshold it needs) in `envs/production.json`
and run `make rules`, in one pull request; the tests fail while the committed
`deploy/metrics/rules/x402-production.yml` differs from what `make rules` writes, and
`test/config.test.ts` pins the groups that are on. After the merge, soroban-infrastructure pins the
new commit (`x402_rules_commit`, `x402_rules_sha256`, its `monitoring/README.md`) and runs its
playbook. Then, on the VM: the group's rules are listed (`/api/v1/rules`), and each selector
returns a value on the healthy side of its threshold, not only a series that exists, since the host
probe writes a value past the threshold for a job that never ran (`snapshot_age_seconds` at 1e9).
Fire each new rule once on purpose and record it in
[docs/monitoring.md, As Prometheus rules](../docs/monitoring.md#as-prometheus-rules). No AWS
deploy. `snapshots` went on this way (#268, soroban-infrastructure#26).

To turn on a group of alarms: `make check-series GROUP=<group>` until it passes, then set the flag
(and any threshold it needs; synth refuses a group without one), `make deploy-production-alarms`,
and `make fire-test`. A series that exists can already be past its threshold, so a Level alarm
would fire on its first evaluation. Before the deploy, read the latest values of the group's
Level signals (`aws cloudwatch get-metric-statistics --statistics Maximum` over the last hour):
for `host`, `certificate_days_left` and `credentials_age_seconds` (`facilitator`'s
and the disk's are rules now). After `make fire-test`, list what is in
ALARM (`aws cloudwatch describe-alarms --state-value ALARM --alarm-name-prefix x402-production-
--query 'MetricAlarms[].[AlarmName,StateReason]'`) and say in `#stellar-x402-bot` that those are
the state before the deploy, not new incidents. The check lists every series the group reads, and fails on one that is written
all the time (a gauge, the sweeps' zero, a Lambda's own metrics) but has no data in the last 3
hours. A failure counter is written only when the failure happens, so it can't be checked
beforehand; it travels the same path, and the catalog checks its name and dimensions at synth.

## Tests

`pnpm --filter @stellar-x402/infra test` synthesizes the stacks from `envs/production.json`, and
with every group on, and checks:

- every alarm's namespace, metric and dimensions against the catalog (`seriesDims`), and the AWS
  metrics against a short list;
- each alarm's shape, statistic, periods and missing-data rule against its row in the alarm list,
  read from the note itself;
- no `Unit`, ASCII only, descriptions under 1,024 characters, every alarm with its actions, OK
  messages only on Level and Silence alarms, no CPU or `metric-issue` alarm;
- the role's trust policy and permissions, the log groups' retention, Chatbot's logging, no
  topic policy, no stack importing from another;
- the probe against a faked `fetch`, and the check's balance section against a faked RPC;
- the Watch stack's function, schedule and permissions.

`build` bundles the check (`scripts/bundle-watch.mjs`, esbuild) into `dist/lambdas/watch/`, with
signer-pool's `checkFacilitatorBalance` and stellar-sdk; `@aws-sdk/*` comes with the Lambda
runtime. Synth never bundles, so the tests run after `build` (`turbo.json`).

Roles Anywhere was checked live on 2026-11-06 (#113's server side, after the third deploy).
CloudWatch aggregating a gauge's `Values` array as samples, which `queue-waiting` and
`rpc-endpoint-down` (then `rpc-on-fallback`) rely on (`Minimum`), was checked on 2026-11-09 after the deploy that turned
`facilitator` on: each line carries 6 values of `pool_queued` and of `rpc_on_fallback`, and
`SampleCount` read 6 for every minute from 12:11 to 12:21 UTC
(`aws cloudwatch get-metric-statistics --statistics SampleCount Minimum`).

## Not checked before a deploy

- That Chatbot posts to the channel from this stack's configuration: the delivery test.
- That the agent's own series match the catalog: `mem_used_percent` with no dimension and
  `disk_used_percent` with `path` `/` only. #113's config gets there with `omit_hostname` and a
  rollup to `path` with the original dropped (decision 44), tested against the catalog and, in
  #113's spike, against the agent's real `PutMetricData`. `make check-series GROUP=host` shows
  it before the group goes on.
- The metric-math alarms, `store-outage` and `gauges-silent`, fired on purpose. A read-only check
  on 2026-11-04 showed two of their parts: `FILL` returns 0 for a series never written, so a
  Silence alarm fires on one, and `gauges-silent`'s expression returns 1 while one gauge is
  missing. Each alarm is still fired once on purpose (AC).
- That requests from AWS reach `/health` through Cloudflare: the probe's first runs. The same for
  the portal's backend and the hub's `/api/hub/me`: with the probes' headers
  (`User-Agent: x402-uptime-probe`, `Accept: application/json`) both gave the expected answers
  from a workstation on 2026-11-20 (the hub's a `302`, not routed yet), not from AWS. A
  Cloudflare 1010 (Browser Integrity Check, 0106 decision 32) would show in the portal probe's
  log as `status 403`.
