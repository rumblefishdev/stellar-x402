---
id: "0182"
title: "Add the upto area to the e2e suite, once the deployed facilitator settles upto"
type: FEATURE
status: backlog
related_adr: []
related_tasks: ["0116", "0015", "0058"]
tags: [tests, e2e, upto, priority-medium, effort-medium, dev-tools]
links: []
history:
  - date: "2026-12-14"
    status: backlog
    who: bstruzyk
    note: "Spawned from 0116 future work: its upto area waits on 0015."
---

# Add the upto area to the e2e suite, once the deployed facilitator settles upto

## Summary

The project's e2e suite (`e2e/`, 0116) has a positive and a negative path for every area but
`upto`. The deployed facilitator can't settle `upto` until 0015 wires it into `/settle` and lists
it in `/supported`. Once it does, add the `upto` area against the deployed testnet facilitator.

## Context

- **Starts after 0015** (okarcz), which itself waits on 0034 (the Stellar `upto` spec upstream).
  Until `/supported` on `https://x402-facilitator.sorobanscan.com` lists `upto` on
  `stellar:testnet`, there is nothing deployed to test.
- 0116 left this as its one open acceptance criterion: every area of the project has a positive
  and a negative path against the deployed facilitator.
- `contracts/upto-proxy/e2e` (0058) tests the contract directly and stays apart (0116, "Scripts and
  the suite"). Its `world.ts` and `upto.ts` show how a client and the receiver authorizer sign;
  read them before writing the client side here.
- Two of the suite's checks assume `upto` isn't settled, and change with 0015:
  `e2e/test/catalog.e2e.test.ts` expects `scheme=upto` to list nothing, on `/discovery/resources`
  and on `/discovery/search`.

## Implementation

- `e2e/test/upto.e2e.test.ts`, in the suite's shape: friendbot accounts where the asset allows,
  every refusal also sent to `/settle` and checked to move nothing.
- Positive: an `upto` payment verifies and settles for an actual amount below its maximum, and
  only the actual amount moves; `/supported` lists `upto` on testnet.
- Negative, from 0015's acceptance criteria: an allowance that outlives the payment window or
  ends before it, a settlement above the allowance, a caller that doesn't own the offer in
  facilitator-delegated mode, a repeated settlement.
- A zero-amount settlement submits nothing (0015): check no transaction is sent.
- Change the catalog checks above to what the catalog holds for `upto` once it is settled.
- The suite's `README.md` and 0116's area table: `upto`'s row.

## Acceptance Criteria

- [ ] `upto` has a positive and a negative path against the deployed testnet facilitator, in `pnpm e2e`
- [ ] The catalog checks on `scheme=upto` match the deployed catalog
- [ ] `pnpm e2e` passes in full on testnet
