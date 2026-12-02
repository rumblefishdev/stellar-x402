---
title: "Plan: README, sellers probe, alarm, reset recovery"
type: generation
status: mature
spawned_from: notes/S-design.md
spawns: []
tags: [mcp, monitoring, testnet-reset]
links: []
history:
  - date: 2026-11-30
    status: mature
    who: akot
    note: "Plan written from S-design.md"
---

# Plan: README, sellers probe, alarm, reset recovery

Commits are ordered by risk class (docs → refactor → logic), so the branch splits into three PRs
without reordering. Tests run per package: `corepack pnpm --filter <package> test`.

## Commits

| # | Commit | Files | Tests |
| --- | --- | --- | --- |
| 1 | `docs`: the task after the change of direction | `lore/1-tasks/active/0042_…/README.md`, `notes/S-design.md`, `notes/G-plan.md` | none |
| 2 | `docs`: the README names our catalog | `apps/mcp-local/README.md` | none (prettier) |
| 3 | `refactor`: the Uptime stack builds a function from a spec | `infra/src/lib/stacks/uptime-stack.ts` | `uptime-stack.test.ts` unchanged and green: same template |
| 4 | `feat`: the sellers probe's logic | `infra/lambdas/uptime-probe/sellers.mjs`, `sellers-index.mjs`, `infra/test/sellers-probe.test.ts` | new, written first |
| 5 | `feat`: the `sellers_ready` metric, the config and the function | `packages/metrics-catalog/src/index.ts`, `infra/src/lib/config.ts`, `names.ts`, `uptime-stack.ts`, `infra/envs/production.json`, `infra/test/fixtures.ts`, `config.test.ts`, `uptime-stack.test.ts` | config refusals, the function's environment and 5-minute schedule |
| 6 | `feat`: the `sellers` alarm and its page | `infra/src/lib/alarms/availability.ts`, `config.ts` (group), `infra/envs/production.json`, `infra/test/alarms.test.ts`, `docs/monitoring.md` | the alarm's metric, period, run and missing-data rule |
| 7 | `feat`: the reset recovery script | `deploy/scripts/restore-pay-to.mjs`, `deploy/scripts/pay-to.mjs` (logic), `deploy/test/pay-to.test.ts`, `deploy/package.json`, `pnpm-lock.yaml`, `deploy/README.md`, `docs/runbook.md` | unit tests on the plan of steps; one live run on a fresh testnet account |
| 8 | `docs`: the Claude Desktop run and the task's notes | `notes/claude-desktop-run.md`, task `README.md` | none |

PRs: **A** docs (1, 2, 8), **B** probe and alarm (3–6, where 3 is the only refactor), **C** reset
recovery (7). B and C do not touch each other.

## Step 4: the probe (`sellers.mjs`)

Per seller, in order, the first failure is the reading's reason:

1. `GET url` without payment, redirects not followed: status 402, a `PAYMENT-REQUIRED` header
   that decodes, an offer with `exact`, the network and the asset's contract, whose `payTo` is the
   expected one and whose amount is a whole number.
2. `GET {catalogUrl}/discovery/resources?type=http&network=…&payTo=…&limit=100`: an item whose
   resource is the URL (a `:` segment takes any one segment), with method GET and an offer on the
   same terms at an amount not below the 402's.
3. `GET {horizonUrl}/accounts/{payTo}`: 200 with a balance in the asset's code and issuer that is
   not deauthorized. A 404 reads "the payTo account does not exist".

Tests, with a fake `fetch` keyed by URL: the passing case; one test per refusal above (status 200,
no header, bad base64, another `payTo`, another asset, not listed, listed under another template,
listed below the 402's price, listed above it passes, account 404, no trustline, Horizon 503, a
thrown timeout); `runSellers` publishes 1 only when all pass, 0 otherwise, logs one line per seller,
and a failed publish rejects; `sellersFromEnv` refuses a missing or malformed `SELLERS`.

## Step 5: config and stack

- `uptime.sellers`: `network`, `catalogUrl`, `horizonUrl`, `asset` (`contract`, `code`, `issuer`),
  `targets` (`name`, `url`, `payTo`). Refused: a URL that is not https, an address that is not
  `G…`/`C…`, no target, two targets of one name.
- Production: Prices at `…/x402/v1/assets/native/price`, SorobanScan at
  `…/x402/v1/transactions/<64 zeros>` (the 402 comes before the lookup, so the hash survives a
  reset).
- The function: `x402-production-sellers-probe`, handler `sellers-index.handler`, the same code
  asset, timeout 60 s, schedule `cron(0/5 * * * ? *)`, `PutMetricData` on `x402-watch` only.

## Step 6: the alarm

`sellers`: `sellers_ready` Minimum < 1, period 5 minutes, 3 periods, missing point breaching;
group `sellers`, off in `production.json` until the probe has published (as `portalUptime`).
`docs/monitoring.md` gets `### sellers` under Uptime: each log reason and what to do, the reset
case pointing at the runbook.

## Step 7: reset recovery

`pay-to.mjs` exports `planRecovery(account, asset)` → the steps still needed (`fund`, `trust`) and
`secretFrom(text)` (a bare `S…` or a JSON value holding one). `restore-pay-to.mjs <G…>` reads the
secret on stdin, refuses another address, runs the steps against testnet (Friendbot, `changeTrust`)
and prints the account's state. Tests: the plan for a missing account, an account without the
trustline, a complete one; `secretFrom` on both forms and on garbage. Live: a keypair made in the
test, run twice (the second run does nothing).

Runbook: `## After a testnet reset`: what resets (fee and channel accounts, linking the
existing sections; the sellers' `payTo` accounts, this script), in which order, and how to see it
worked (the probe's log, then one paid request).

## As built

Two changes to the above, both recorded in the task's Design Decisions (Emerged): the probe lives
in `infra/lambdas/sellers-probe/` (`probe.mjs`, `index.mjs`) with its own code asset, and commits
5 and 6 are one commit, because a test requires `docs/monitoring.md` to list the metric with its
alarm. The alarm's row also went into 0027's `G-alarm-list.md` and `G-metrics.md`, which the tests
read.

## Checks before the report

`prettier --check` and `eslint` on the changed paths; `typecheck` and `test` of `infra`, `deploy`
and `metrics-catalog`; `pnpm --filter @stellar-x402/infra build` then `cdk synth` only if it runs
offline; one run of the probe's logic from this machine against the real catalog, sellers and
Horizon (unpaid GETs only).
