---
id: "0208"
title: "Run the Express/TypeScript demo seller on mainnet"
type: FEATURE
status: active
owner: akot
milestone: 3
related_adr: []
related_tasks: ["0041", "0196", "0195", "0163", "0210"]
tags: [examples, mainnet, sdk, priority-medium, effort-small, dev-tools]
links:
  - ../../../examples/http-api/README.md
history:
  - date: "2026-12-22"
    status: backlog
    who: karolkow
    note: >
      Created from a check of Tranche #3's line items against the open tasks: the Prices API and the
      explorer have 0196, the Express demo had no task.
  - date: "2026-12-31"
    status: active
    who: akot
    note: >
      Started. The demo is run by hand on localhost for one recorded mainnet payment, not hosted.
---

# Run the Express/TypeScript demo seller on mainnet

## Summary

As a TypeScript developer, I want an Express example that takes a payment on mainnet, so that I can
copy it for a service of my own.

## Context

- Tranche #3's line item: "Example integrations: Prices API, Block Explorer, Express/TS demo (mainnet
  gating)". 0196 moves the first two to mainnet. This task is the third.
- [`examples/http-api`](../../../examples/http-api/README.md) is an Express seller on `@x402/express`
  and our SDK. Its network is written in the code as `stellar:testnet` (`src/app.ts`, `src/index.ts`),
  and its README still calls it "the seller half of a future Example 1".
- Mainnet's facilitator requires an API key, and no seller gets one before 0191, 0194 and 0195 are
  done.

## Implementation

- Make the network a setting, with testnet as the default, so nobody spends real money by accident.
- On mainnet, require an RPC URL and the facilitator's API key at start.
- Correct the README: what the example is today, and how to run it on each network.
- Decide whether the demo is hosted or run by hand for one recorded payment. What "mainnet gating"
  asks for is not written in this repository, so settle it first.

## Acceptance Criteria

- [x] The example runs on testnet and on mainnet from settings alone, and tests cover both
- [ ] One payment to it settled on mainnet through our facilitator, and its transaction hash is
      recorded for the Tranche #3 evidence (0210)
- [ ] Its README takes a developer from a clone to a paid request on either network

## Implementation Notes

- `STELLAR_NETWORK` picks the network, testnet by default. On `stellar:pubnet` the start stops
  without `STELLAR_RPC_URL` (`https`) and `X402_API_KEY`. `src/network.ts` holds what differs.
- `pnpm buy` (`src/buy.ts`) pays the route once, never above its price.
- Tests: the settings of both sides, the mainnet offer, and as processes a seller on mainnet and a
  testnet buyer that pays it nothing. Mainnet's RPC is `https` only, so no stand-in answers the
  trustline check there. Checked by hand on 2026-12-31 against a public mainnet RPC, with no
  payment: an account that doesn't exist stops the start, one with the trustline starts.
- Paid on testnet on 2026-12-31, seller and `pnpm buy` on one machine, through our facilitator:
  `c10242bb538dd90adab28b6aec33065c088c7210ec5488717346c2750380b29f`. Mainnet's payment is
  still to be made.

## Design Decisions

### From Plan

1. **Run by hand, not hosted** (akot, 2026-12-31). What "mainnet gating" asks for was found neither
   here nor in the submissions' repository. A hosted demo needs a server, a key and alarms, and its
   first payment would list a made-up temperature in mainnet's Bazaar. On `localhost` a payment
   settles and is never listed.

### Emerged

2. **The example has a buyer of its own.** Nothing else here pays a local seller on mainnet:
   `stellar-x402-mcp` refuses `http` to this machine there, and `pay-per-request` knows its own
   routes only.
3. **The README says that the hub's keys work on testnet only**, until 0196's common registry. The
   recorded payment needs a key issued on mainnet by hand.
4. **Built from `develop`, beside #442**, which renames the SDK. Whichever merges second changes the
   old name in `src/buy.ts` too: git shows no conflict in a new file.
