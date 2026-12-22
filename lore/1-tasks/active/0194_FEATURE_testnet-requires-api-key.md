---
id: "0194"
title: "Require an API key on testnet, once both of our sellers send one"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0007"]
related_tasks: ["0191", "0171", "0196"]
tags: [facilitator, api-key, priority-high, effort-medium, platform]
links: []
history:
  - date: "2026-12-17"
    status: active
    who: karolkow
    note: >
      Split from 0191. The change here is #370; each seller's code changes in its own repository.
  - date: "2026-12-21"
    status: active
    who: karolkow
    note: >
      One key works on both networks (0196, 2026-12-21), so #370's text that each network has keys
      of its own changes with it.
---

# Require an API key on testnet, once both of our sellers send one

## Summary

Mainnet takes a payment only with an API key; testnet takes one without. Testnet gets the same rule
(#370), so a seller tries on testnet what mainnet will ask for. The Prices API and the explorer's API
sell on testnet and send no key, so they come first: otherwise their payments stop.

## Context

- A key sent early is harmless: testnet doesn't read it.
- Decided 2026-12-15: the free plan is the same on both networks, and there is no transition period.
  Decided 2026-12-21: one key is for both networks, once they share a registry (0196).
- Facilitator-delegated `upto` already needed a key on testnet. With this rule that is no case of its
  own, so #370 removes it from `admit`; only the payTo's owner still sets the amount.
- The explorer's API: rumblefishdev/soroban-block-explorer#812 lets it send a key, off until its
  config names the key's secret (that repository's task 0698).
- The Prices API: rumblefishdev/stellar-prices-api#461 does the same, off until the key's secret
  exists (that repository's task 0368).

## Implementation

1. Both APIs' changes merged, a testnet key issued for each, its secret created and the API deployed.
2. `E2E_API_KEY` set as a secret of the GitHub environment `testnet-payment`, which only
   `deploy/production` reaches, before testnet requires a key; #370 makes the e2e
   suite send it. Without it the `payment` jobs of the facilitator's and the router's deploys end in
   a 401, and no image gets the `paid on testnet` mark mainnet's deploy needs.
3. #370: its conflict with `develop`, review, merge and a promotion.

## Acceptance Criteria

- [ ] Both APIs send a key on testnet, and a payment through each settles once testnet requires the
      key: before that, a payment settles with a wrong key too. The explorer's is `mcp.e2e`; the
      Prices API's is one paid call by hand
- [ ] Testnet requires an API key, and ADR 0007 says so and that one key works on both networks (0196)
