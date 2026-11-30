---
id: "0042"
title: "Real sellers in the testnet catalog, found and paid from Claude Desktop any day"
type: FEATURE
status: active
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
---

# Real sellers in the testnet catalog, found and paid from Claude Desktop any day

## Summary

A reader who adds the `stellar-x402-mcp` CLI (0037) to Claude Desktop with the README's config can,
any day, search our testnet catalog, find a real seller and pay it. When that stops being true an
alarm fires, and the state comes back after a testnet reset (the next one is 2026-12-16).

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
  nobody settles on, the probe here is what notices, and paying a route once lists it again.

## Acceptance Criteria

- [x] The README's config (`apps/mcp-local/README.md`, "Claude Desktop") names our catalog, and
      says what a reader can buy there
- [x] A probe apart from the facilitator's healthcheck reads both sellers every 5 minutes: the
      402 offers `exact` testnet USDC to the expected `payTo`, the catalog lists that route to the
      same `payTo` at a price the 402 does not exceed, the `payTo` account holds a USDC
      trustline, and USDC's contract exists (built and run from a laptop against the real
      sellers; not deployed)
- [x] An alarm goes to Slack when the probe fails or is silent for 15 minutes, and
      `docs/monitoring.md` says what to do (built, its group off; not deployed)
- [x] After a testnet reset, one script per `payTo` brings the account and its trustline back;
      `docs/runbook.md` has the steps; run against a fresh testnet account
      (`GDO2COXD…T4IU`, `changeTrust` in `d3f1dc79…4947`, 2026-11-30)
- [ ] Deployed: the Uptime and Alarms stacks, and the alarm group turned on once the probe has
      published (akot, needs AWS)
- [ ] Given the README's config in Claude Desktop, when an agent searches the catalog, then it
      finds one of the sellers and pays it on testnet; the listing and the transaction hash are
      recorded here (akot, by hand, before 2026-12-16, with akot's e2e buyer `GDARC6Q2…`:
      `notes/claude-desktop-run.md`)
- [ ] After the reset of 2026-12-16 the recovery was run and the alarm is back to OK

## Implementation Notes

Local only, nothing pushed or deployed (branch `lore-0042-0041-sellers`).

- `apps/mcp-local/README.md`: the config names `https://x402-facilitator.sorobanscan.com`, with
  what is sold there and which routes the example limits can pay.
- `infra/lambdas/sellers-probe/` (`probe.mjs`, `index.mjs`): the probe; 44 tests in
  `infra/test/sellers-probe.test.ts`. Run from this machine against the real sellers, catalog and
  Horizon on 2026-11-30: both `payable` in 2 s; the dead tunnel and an unpaid twin route read 0.
- `infra/`: `uptime.sellers` in the config with its checks, the function
  `x402-production-sellers-probe` in the Uptime stack (every 5 minutes), the metric
  `sellers_ready`, the alarm `sellers` in a group of its own (off). 0027's alarm list and metric
  notes have the rows, since the tests read them.
- `deploy/scripts/restore-pay-to.mjs` with `pay-to.mjs`, `deploy/test/pay-to.test.ts` (17 tests)
  and `deploy/test/live/restore-pay-to.ts`.
- `docs/monitoring.md` (The sellers probe, `sellers`), `docs/runbook.md` (After a testnet reset).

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
- Who owns the reset step on 2026-12-16, and does the sellers' owners' side know the alarm lands
  in our channel?

## Notes

- [S-design.md](notes/S-design.md): what is built and what is not, with the approaches weighed
- [G-plan.md](notes/G-plan.md): steps, files, tests and the commit order
