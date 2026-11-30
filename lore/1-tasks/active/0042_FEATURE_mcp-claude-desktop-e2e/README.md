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
- A testnet reset removes both `payTo` accounts and their USDC trustlines. The sellers' 402s and
  the catalog's listings stay as they are, so only the payment fails
  (`payto_trustline_missing`): a check of the 402 alone would stay green.
- The `payTo` keys are in AWS Secrets Manager (profile `stellar`, eu-central-1):
  `prices/production/x402/testnet-pay-to` and `soroban/testnet/x402/pay-to`.
- The dead `trycloudflare.com/weather` listing is 0069's, not this task's. If 0069 drops listings
  nobody settles on, the probe here is what notices, and paying a route once lists it again.

## Acceptance Criteria

- [ ] The README's config (`apps/mcp-local/README.md`, "Claude Desktop") names our catalog, and
      says what a reader can buy there
- [ ] A probe apart from the facilitator's healthcheck reads both sellers every 5 minutes: the
      402 offers `exact` testnet USDC to the expected `payTo`, the catalog lists that route to the
      same `payTo` at a price the 402 does not exceed, and the `payTo` account holds a USDC
      trustline
- [ ] An alarm goes to Slack when the probe fails or is silent for 15 minutes, and
      `docs/monitoring.md` says what to do
- [ ] After a testnet reset, one script per `payTo` brings the account and its trustline back;
      `docs/runbook.md` has the steps; run against a fresh testnet account
- [ ] Deployed: the Uptime and Alarms stacks, and the alarm group turned on once the probe has
      published (akot, needs AWS)
- [ ] Given the README's config in Claude Desktop, when an agent searches the catalog, then it
      finds one of the sellers and pays it on testnet; the listing and the transaction hash are
      recorded here (akot, by hand: `notes/claude-desktop-run.md`)
- [ ] After the reset of 2026-12-16 the recovery was run and the alarm is back to OK

## Notes

- [S-design.md](notes/S-design.md): what is built and what is not, with the approaches weighed
- [G-plan.md](notes/G-plan.md): steps, files, tests and the commit order
- [claude-desktop-run.md](notes/claude-desktop-run.md): the run in Claude Desktop, step by step
