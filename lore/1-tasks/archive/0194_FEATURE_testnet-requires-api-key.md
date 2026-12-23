---
id: "0194"
title: "Require an API key on testnet, once both of our sellers send one"
type: FEATURE
status: completed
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
  - date: "2026-12-23"
    status: completed
    who: karolkow
    note: >
      #370 reached testnet with the promotion #426. A payment settled through each of our two APIs
      with testnet requiring the key, and `mcp.e2e` passed 8 of 8.
---

# Require an API key on testnet, once both of our sellers send one

## Summary

Both networks take a payment only with an API key. Until #370 testnet took one without, so a seller
met the key first on mainnet. The Prices API and the explorer's API sell on testnet, so they sent a
key before the rule was deployed: otherwise their payments would have stopped.

## Context

- A key sent before the rule was deployed was harmless: testnet didn't read it.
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

- [x] Both APIs send a key on testnet, and a payment through each settles once testnet requires the
      key: before that, a payment settles with a wrong key too. The explorer's is `mcp.e2e`; the
      Prices API's is one paid call by hand
- [x] Testnet requires an API key, and ADR 0007 says so and that one key works on both networks (0196)

## Implementation Notes

- #370 (merged 2026-12-22) was promoted by #426 on 2026-12-23. A `/verify` or `/settle` for
  `stellar:testnet` without a key answers 401 `missing_api_key`, as for `stellar:pubnet`.
- The payments on testnet, all after that promotion:

  | Seller         | Made by        | Transaction                                                        |
  | -------------- | -------------- | ------------------------------------------------------------------ |
  | Prices API     | a call by hand | `3c3f18e6b4c4f21c1b810a41e81db6003e490ec2d2ed7fd743ec010c409e0f59` |
  | Explorer's API | a call by hand | `5e980e7747d87c223bb50bde11e7208407d826208eaac6afb57ba77186aee4dc` |
  | Explorer's API | `mcp.e2e`      | `280a9b9ba6d2d6043a3652a5dac1e2e610a316aac542949731c9977285255566` |

- ADR 0007, amendment of 2026-12-15, says both: testnet requires a key, and one key works on both
  networks. The second holds in the code once 0196 gives the networks one registry.

## Design Decisions

### From Plan

1. **No transition period**: both sellers sent a key before the rule was deployed.

### Emerged

2. **`mcp.e2e` buys from the explorer's API on testnet** (#425), not from the Prices API, which moves
   its paid routes to mainnet.
3. **#370 also removed `keyWanted`**, the option that made facilitator-delegated `upto` require a key
   on testnet (#391). With the rule it changed nothing, but the goal didn't need the removal, and two
   open PRs built on it had to be rebased.
