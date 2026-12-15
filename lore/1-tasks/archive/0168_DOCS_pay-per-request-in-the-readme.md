---
id: "0168"
title: "Say in the README what is live and who sells per request through it"
type: DOCS
status: completed
owner: akot
related_adr: []
related_tasks: ["0041", "0042"]
tags: [docs, platform, priority-medium, effort-small]
links:
  - "https://github.com/rumblefishdev/stellar-prices-api/pull/442"
  - "https://github.com/rumblefishdev/soroban-block-explorer/pull/772"
history:
  - date: 2026-12-01
    status: active
    who: akot
    note: >
      Created and started. Item 3 of the M1/M2 polish list (every doc says how pay per request
      works now), the part in this repository.
  - date: "2026-12-15"
    status: completed
    who: akot
    note: >
      Closed. #297 is merged: the README's status line and its "Pay per request" section, both
      criteria met. Documentation only, no follow-up tasks.
---

# Say in the README what is live and who sells per request through it

## Summary

The README still says "Status: skeleton, nothing implemented yet", and a reader who lands on it
learns nothing of the two services that sell data per request through our facilitator since 0041
(Prices API and SorobanScan), of the buyer example, of the MCP server an agent pays with (0042) or
of the agent skills that teach it. The README gets an honest status line and a short "Pay per
request" section that points at all of them.

## Context

- Facilitator `/supported` (2026-12-01): `exact` on `stellar:testnet` only, fees sponsored, the
  `bazaar` extension. No pubnet and no `upto` yet.
- Sellers (0041): `prices-api.sorobanscan.com/x402/v1/…` and `api-testnet.sorobanscan.com/x402/v1/…`,
  testnet USDC, listed in our catalog.
- Agent skills: Prices API (stellar-prices-api 0358, PR #442), SorobanScan (soroban-block-explorer
  0684, PR #772); both pay with `apps/mcp-local`'s tools or the upstream `@x402/fetch`.

## Acceptance Criteria

- [x] The README's status line says what runs and where, checked against production's `/supported`
- [x] A "Pay per request" section names both sellers and links the example, the MCP server and
      both skills
