---
id: "0182"
title: "Add the upto area to the e2e suite, once the deployed facilitator settles upto"
type: FEATURE
status: backlog
related_adr: []
related_tasks: ["0116", "0015", "0058", "0178", "0109"]
tags: [tests, e2e, upto, priority-medium, effort-medium, dev-tools]
links: []
history:
  - date: "2026-12-14"
    status: backlog
    who: bstruzyk
    note: "Spawned from 0116 future work: its upto area waits on 0015."
  - date: "2026-12-14"
    status: backlog
    who: bstruzyk
    note: "karczuRF's review of PR #357: 0015's missing criteria, the fee ceiling, delegated mode's key, the zero amount's signal, and 0178 and 0109 as dependencies."
---

# Add the upto area to the e2e suite, once the deployed facilitator settles upto

## Summary

The project's e2e suite (`e2e/`, 0116) has a positive and a negative path for every area but
`upto`. The deployed facilitator can't settle `upto` until 0015 wires it into `/settle` and lists
it in `/supported`. Once it does, add the `upto` area against the deployed testnet facilitator.

## Context

- **Starts after 0015** (okarcz) is deployed, which itself waits on 0034 (the Stellar `upto` spec
  upstream). Until `/supported` on `https://x402-facilitator.sorobanscan.com` lists `upto` on
  `stellar:testnet`, there is nothing deployed to test. That listing waits on 0178 (the catalog's
  schemes column) and 0109 (the proxy's TTL alarm) as well as 0015. `upto` settlements reach the
  catalog with 0200; since 0178, `scheme=upto` finds the `upto` offers a listing already holds.
- 0116 left this as its one open acceptance criterion: every area of the project has a positive
  and a negative path against the deployed facilitator.
- `contracts/upto-proxy/e2e` (0058) tests the contract directly and stays apart (0116, "Scripts and
  the suite"). Its `world.ts` and `upto.ts` show how a client and the receiver authorizer sign;
  read them before writing the client side here.
- The catalog checks in `e2e/test/catalog.e2e.test.ts` hold whatever schemes the deployed
  catalog has (0178, after karolko9's review of PR #410): the default page asks only for testnet
  offers, since a seeded listing may already offer `upto`, and the two `scheme=upto` checks only
  that a hit offers `upto`. None of them changes with 0015.

## Implementation

- `e2e/test/upto.e2e.test.ts`, in the suite's shape: friendbot accounts where the asset allows,
  every refusal also sent to `/settle` and checked to move nothing.
- Positive: an `upto` payment verifies and settles for an actual amount below its maximum, and
  only the actual amount moves; `/supported` lists `upto` on testnet.
- Negative, from 0015's acceptance criteria, at `/verify`: an allowance that outlives the payment
  window or ends before the deadline, a signature expiry that differs from the allowance expiry,
  `from` equal to the facilitator, a token other than the requirements' asset.
- The fee ceiling (0015): a settlement whose simulated fee is between 250,000 and 500,000
  stroops is accepted.
- Facilitator-delegated mode (0015): the client's own zero-amount `/settle` and a stranger's
  `/settle` at the ceiling are both refused before anything is recorded. That needs an API key
  linked to the offer's `payTo` (ADR 0018) on testnet, so the env file gains one.
- A zero-amount settlement submits nothing (0015): the answer's `transaction` is `""`, and no
  balance or nonce changes on chain.
- Beyond 0015's criteria: a settlement above the allowance, a repeated settlement.
- Change the catalog checks above to what the catalog holds for `upto` once it is settled.
- The suite's `README.md` and 0116's area table: `upto`'s row.

## Acceptance Criteria

- [ ] `upto` has a positive and a negative path against the deployed testnet facilitator, in `pnpm e2e`
- [ ] The catalog checks on `scheme=upto` match the deployed catalog
- [ ] `pnpm e2e` passes in full on testnet
