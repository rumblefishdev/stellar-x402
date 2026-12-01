---
id: "0042"
title: "Real sellers in the testnet catalog, found and paid from Claude Desktop any day"
type: FEATURE
status: completed
owner: akot
milestone: 2
related_adr: []
related_tasks: ["0037", "0032", "0041", "0063", "0137", "0026", "0044", "0069"]
tags: [mcp, dev-tools, e2e, priority-medium, effort-medium]
links: []
history:
  - date: "2026-10-13"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0037: its acceptance criterion on Claude Desktop needs a catalog a README reader
      can point at, and none exists until 0032 serves /discovery/resources.
  - date: "2026-11-25"
    status: active
    who: bstruzyk
    note: >
      Started: first put examples/http-api on a public URL and get it listed in the testnet
      catalog, then run the CLI in Claude Desktop against it.
  - date: "2026-11-25"
    status: active
    who: karolkow
    note: >
      Replanned: the run must work for any README reader on any day, so the seller stays up on our
      server instead of a tunnel; the agent searches (0137) instead of listing.
  - date: "2026-11-25"
    status: active
    who: karolkow
    note: >
      Review of the plan: the 402 must name https, the seller's check stays out of the
      facilitator's watchdog, its own network, and reset recovery is part of the task.
  - date: "2026-11-26"
    status: active
    who: akot
    note: >
      Handoff from bstruzyk: Adam takes the task over. The seller's code is in PR #254
      (lore-0042-mcp-claude-desktop-e2e), still under review; the deploy files, the hostname, the
      probe and the Claude Desktop run remain.
  - date: "2026-11-30"
    status: active
    who: akot
    note: >
      Change of direction: no example seller on our server. The task rests on the sellers 0041
      listed in the testnet catalog today, Prices API and SorobanScan; PR #254 is closed unmerged.
      Summary and criteria rewritten, task converted to a directory; design in notes/S-design.md,
      plan in notes/G-plan.md.
  - date: "2026-12-01"
    status: active
    who: akot
    note: >
      Review of #283 to #285 with 0041's #282: no blocker; the fixes are in each pull request, the
      rest is under Future Work.
  - date: "2026-12-01"
    status: completed
    who: akot
    note: >
      Closed after #283, #284, #285 and #295, at akot's word, without waiting for a testnet reset.
      The README names our catalog; the sellers probe runs in the Uptime stack and its alarm is
      live (both stacks deployed 2026-12-01, the fire-test reached Slack); the recovery script ran
      against a fresh testnet account; Claude Desktop found a seller and paid it (`4375e25e…`).
      infra 493 tests (+71), deploy 186 (+25). The one criterion left open, the recovery after a
      real reset, has no date: Stellar lists no more resets for 2026. It is under Future Work, and
      the sellers alarm is what calls for it.
---

# Real sellers in the testnet catalog, found and paid from Claude Desktop any day

## Summary

A reader who adds the `stellar-x402-mcp` CLI (0037) to Claude Desktop with the README's config can,
any day, search our testnet catalog, find a real seller and pay it. When that stops being true an
alarm fires, and the state comes back after a testnet reset.

## Context

- The sellers are the ones 0041 listed on 2026-11-30, both with real data and both run by other
  repos: Prices API (`https://prices-api.sorobanscan.com/x402/v1/…`, `payTo` `GCH5WHIR…5WEN`) and
  SorobanScan (`https://api-testnet.sorobanscan.com/x402/v1/…`, `payTo` `GAE63ENK…ZFVC`), three
  routes each. Nothing of this task runs on our server.
- The catalog is `https://x402-facilitator.sorobanscan.com` (0032). The CLI matches a listed
  route template's `:` segment (ADR 0008), so `call_paid_http` pays a listing such as
  `…/assets/:/price` for `…/assets/native/price`.
- Measured 2026-11-30: each route answers an unpaid request with a 402 before it looks at the
  path's value (an unknown transaction hash too), so a probe needs no on-chain data.
- A testnet reset removes both `payTo` accounts and their USDC trustlines, and USDC's contract,
  which the issuer's return doesn't bring back. The sellers' 402s and
  the catalog's listings stay as they are, so only the payment fails
  (`payto_trustline_missing`): a check of the 402 alone would stay green.
- The `payTo` keys are in AWS Secrets Manager (profile `stellar`, eu-central-1):
  `prices/production/x402/testnet-pay-to` and `soroban/testnet/x402/pay-to`.
- The dead `trycloudflare.com/weather` listing is 0069's, not this task's. If 0069 drops listings
  nobody settles on, the probe here notices it for the one route it reads per seller, and paying a
  route once lists it again.

## Acceptance Criteria

- [x] The README's config (`apps/mcp-local/README.md`, "Claude Desktop") names our catalog, and
      says what a reader can buy there
- [x] A probe apart from the facilitator's healthcheck reads both sellers every 5 minutes: the
      402 offers `exact` testnet USDC to the expected `payTo`, the catalog lists that route to the
      same `payTo` at a price the 402 does not exceed, the `payTo` account holds a USDC
      trustline, and USDC's contract exists (deployed on 2026-12-01: from AWS it reads both
      sellers `payable`)
- [x] An alarm goes to Slack when the probe fails or is silent for 15 minutes, and
      `docs/monitoring.md` says what to do (built; its group is on in the config since
      2026-12-01, and the Alarms stack's deploy with its fire-test is the next criterion)
- [x] After a testnet reset, one script per `payTo` brings the account and its trustline back;
      `docs/runbook.md` has the steps; run against a fresh testnet account on this pull
      request's code after its review (`GAKZSPCV…3RRM`, `changeTrust` in `edafb337…b123`, ledger
      6021044, 2026-12-01 12:41 UTC; the second run sent nothing). Earlier runs, before the
      review's fixes: `GANAIRNH…RYYY` (`40f804ef…87bd`) and `GDO2COXD…T4IU` (`d3f1dc79…4947`),
      both 2026-11-30
- [x] Deployed: the Uptime and Alarms stacks, and the alarm group turned on once the probe has
      published (akot, 2026-12-01: Uptime at 13:27 UTC, the group on in #295, Alarms at 13:45 UTC;
      the fire-test of `x402-production-sellers` at 13:46 UTC reached #stellar-x402-bot)
- [x] Given the README's config in Claude Desktop, when an agent searches the catalog, then it
      finds one of the sellers and pays it on testnet; the listing and the transaction hash are
      recorded here (akot, 2026-11-30: `4375e25e…db71d`, Claude Desktop run below)
- [ ] After the next testnet reset the recovery was run and the alarm is back to OK (deferred:
      the reset first named, 2026-12-16, is not on Stellar's schedule; Future Work)

## Implementation Notes

In PRs #283 (docs), #284 (probe and alarm) and #285 (reset), merged on 2026-12-01.

The Uptime stack was deployed on 2026-12-01, 13:27 UTC, from `develop` `1ee3304d`. The sellers
probe read both sellers `payable` from AWS at 13:28 (Cloudflare lets its requests through), and
`make check-series GROUP=sellers` passed, so the group `sellers` is on in the config. The same
deploy brought the portal's and the hub's probes (0159; their groups stay off) and the
facilitator's probe's code from one spec: all four publish 1.

The Alarms stack was deployed at 13:45 UTC, after #295; its diff was the one alarm,
`x402-production-sellers`. The alarm read OK, the fire-test (`make fire-test
ALARM=x402-production-sellers`, 13:46 UTC) put it in ALARM and it returned to OK by itself at
13:48; SNS took all three messages and akot saw them in #stellar-x402-bot, so the Slack delivery
that failed in November (`account_inactive`, 0159) works again.

- `apps/mcp-local/README.md`: the config names `https://x402-facilitator.sorobanscan.com`, with
  what is sold there, which routes the example limits can pay, the Prices API's testnet sandbox
  and what the Linux beta of Claude Desktop needs.
- `infra/lambdas/sellers-probe/` (`probe.mjs`, `index.mjs`): the probe; 51 tests in
  `infra/test/sellers-probe.test.ts`. Run from this machine against the real sellers, catalog and
  Horizon on 2026-11-30: both `payable` in 2 s; the dead tunnel and an unpaid twin route read 0.
- `infra/`: `uptime.sellers` in the config with its checks, the function
  `x402-production-sellers-probe` in the Uptime stack (every 5 minutes), the metric
  `sellers_ready`, the alarm `sellers` in a group of its own (off). 0027's alarm list and metric
  notes have the rows, since the tests read them.
- `deploy/scripts/restore-pay-to.mjs` with `pay-to.mjs`, `deploy/test/pay-to.test.ts` (25 tests)
  and `deploy/test/live/restore-pay-to.ts`. A trustline the issuer deauthorized is reported and
  exits 1: only the issuer can fix it, and the probe reads it as not payable.
- `docs/monitoring.md` (The sellers probe, `sellers`), `docs/runbook.md` (After a testnet reset).

### Claude Desktop run (2026-11-30)

akot, on this machine (Ubuntu, Wayland), Claude Desktop 6.28899.6 (the official Linux beta from
its apt repository), in the app's Code tab on "This computer", Opus 5.5. The server was the CLI
built from this branch, with the README's config plus `node` by its full path; buyer
`GDARC6Q2SB2O6BQ4M3OXD75363YRU5QXDRRC53IHDMMDREL6TNO457VZ`. The prompt was the one in
`notes/claude-desktop-run.md`, step 4.

- The agent searched the catalog and chose `https://prices-api.sorobanscan.com/x402/v1/assets/:/price`
  (10000 = 0.001 USDC, `exact`, `payTo` `GCH5WHIR…5WEN`), then called
  `…/x402/v1/assets/native/price` with that listing. It reported that the seller's terms matched
  the listing, HTTP 200, and XLM at 0.12204633916741 USD.
- Transaction `4375e25ee051e616c6080638da450f0e3d0311d8511b8dae5ae6cc8315ddb71d`, ledger 6006450,
  2026-11-30 16:24:55 UTC. On Horizon: `successful`, one `invoke_host_function` that transfers
  0.0010000 USDC (`GBBD47IF…FLA5`) from the buyer to `GCH5WHIR…5WEN`, fee paid by our fee
  account `GDV2PC2U…SBWP`.
- What differed from the README: this Linux build has no Settings → Developer. The config lives in
  `~/.config/Claude/claude_desktop_config.json`, beside the app's own `preferences`; the server
  shows under + → Connectors once the app is fully quit and started again. Closing the window
  leaves the process running, and the config is read only at start.
- The listing's `lastUpdated` stayed at 12:43: the catalog doesn't rewrite a listing whose copy is
  unchanged (`apps/facilitator/src/catalog/cataloger.ts`, outcome `unchanged`).

## Design Decisions

### From Plan

1. **The probe is a function of the Uptime stack, not a section of the Watch Lambda.** A missing
   point must fire, a flaky seller must not raise `watch-errors`, and the fee account's security
   check stays apart (S-design, Part 2).
2. **One metric for all sellers.** The log names the seller; a metric per seller would put the
   sellers' names in the metric catalog.
3. **The probe pays nothing.** Settlement has its own alarms; a funded key in AWS is a question
   left to the owner.
4. **Recovery is a script run by hand, the key on stdin.** No key on disk, in argv or in a Lambda.

### Emerged

5. **The probe has its own directory and asset**, not two more files beside the uptime probe: a
   test there holds that each function ships only its own code.
6. **The Uptime stack's `probe()` was refactored first** to take a function's spec. The template
   before and after is byte-identical (compared from a synth).
7. **The function and the alarm are one commit**, not two as planned: a test requires
   `docs/monitoring.md` to list every catalog metric with its alarm, so the metric alone could not
   be green.
8. **The config checks that the asset's contract is the code and issuer's** (`Asset.contractId`),
   so a typo cannot read as a seller's fault.
9. **SorobanScan is probed at a transaction hash of 64 zeros.** Its 402 comes before the lookup,
   and no reset can remove a hash that never existed.
10. **`deploy/` now depends on `@stellar/stellar-sdk`** and type-checks `scripts/*.mjs`; ESLint
    knows the Node globals of `infra/lambdas` and `deploy/scripts`.
11. **The alarm's run of 3 is a constant in the alarm's row**, not a threshold in the config:
    nothing tunes it per environment yet.
12. **The probe also reads USDC's contract through RPC** (`getLedgerEntries` of its instance,
    `uptime.sellers.rpcUrl`), added after the comparison of 2026-11-30: with the accounts and
    trustlines restored but the contract not yet deployed again, the first three checks pass and
    every payment fails, a variant of Karol's #254 review point 4. The ledger key is written out in
    `probe.mjs`, which ships without the SDK; a test compares it with the SDK's. The runbook says
    how to deploy the contract when Circle hasn't.

## Issues Encountered

- **`stellar-cli` is not on this machine**, so a bash script in `deploy-contract.sh`'s style could
  not be run here. One more reason for Node, which could be run against testnet.
- **The alarm list is a lore note the tests read** (0027's `G-alarm-list.md`): a new alarm needs
  its row there, its entry in `LEVEL` of `alarms.test.ts` and the count (95 → 96).

## Open Questions

- A daily paid run (a canary buyer) would prove a settlement and keep the listings fresh once
  0069 drops unpaid ones. It needs a funded key somewhere and USDC after each reset. Worth it?
- The secrets' format in Secrets Manager was not seen: the script takes a bare `S…` or JSON
  holding exactly one.
- Who owns the sellers' part of the reset step, and does the sellers' owners' side know the alarm
  lands in our channel?

## Future Work

Kept here, not as tasks, at akot's word.

- **The recovery after a real reset.** The task first named 2026-12-16 (from 0029); on 2026-12-01
  developers.stellar.org (Networks) says no more resets are scheduled for 2026 and none is
  announced for 2027. When one comes, `sellers` fires within 15 minutes and its step 1 leads to
  the runbook's "After a testnet reset": run it, see the alarm back to OK, and record it there.
  The facilitator's own drill after a reset is 0026's.

From the review of 2026-12-01:

- The probe's tests pass with a wrong timeout, a run stamped at its end, another metric name,
  namespace or unit; `uptime-probe.test.ts` has the patterns (a hanging fake with a small
  `timeoutMs`, the published series against the catalog).
- The probe reads `payable` for a 402 the CLI would refuse: `maxTimeoutSeconds` above 300, an
  amount of 0, no `extra.areFeesSponsored`. Today's sellers send 300, 10000 and `true`.
- `uptime.sellers.catalogUrl` and `horizonUrl` with a path pass the config, and the probe drops
  the path where the CLI keeps it. Today's values have none.
- The `sellers` alarm's description holds the sellers' names; enough sellers pass CloudWatch's
  1024 characters, which the config doesn't check (the synth fails).
- The probe reads one route per seller, so a dropped listing of another route goes unseen.
- `deploy/test/pay-to.test.ts` reads `infra/envs/production.json`, which turbo doesn't count in
  `deploy`'s test inputs: a local cached run can replay green after the asset changed (CI has no
  cache).
- `restore-pay-to.mjs`'s Horizon reads have no time limit (300 s, Node's default); Friendbot and
  the submission have 60 s.
- `pay-to.test.ts` covers the script's logic and its exits before the network, not its network
  paths; that takes Horizon's and Friendbot's URLs given to the script.

## Notes

- [S-design.md](notes/S-design.md): what is built and what is not, with the approaches weighed
- [G-plan.md](notes/G-plan.md): steps, files, tests and the commit order
- [claude-desktop-run.md](notes/claude-desktop-run.md): the run in Claude Desktop, step by step
