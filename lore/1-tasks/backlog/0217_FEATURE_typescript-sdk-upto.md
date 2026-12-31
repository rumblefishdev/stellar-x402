---
id: "0217"
title: "TypeScript SDK: sell and pay with upto on Stellar, marked experimental"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0001", "0010", "0017", "0018"]
related_tasks: ["0163", "0015", "0034", "0099", "0186", "0187", "0207", "0210"]
tags: [sdk, typescript, upto, priority-medium, effort-medium, dev-tools]
links:
  - ../active/0163_FEATURE_typescript-sdk-part-2.md
  - ../../../packages/sdk/README.md
history:
  - date: "2026-12-31"
    status: backlog
    who: akot
    note: >
      Split from 0163, as its decision 4 allows while 0015 is late: 0163 now ends at the npm release.
---

# TypeScript SDK: sell and pay with upto on Stellar, marked experimental

## Summary

As a TypeScript developer, I want the SDK to charge for a route with `upto` and to pay one, so that
a service billed by use, such as tokens, takes what was used and not a fixed price.

## Context

- **Waits for two things** (0163's decision 4):
  - our facilitator lists `upto` in testnet's `/supported`. On 2026-12-31 it lists `exact` alone.
    0015's last slice (#433) puts it behind `UPTO_VERIFY`, and the switch goes on after a promotion
    and 0099's rehearsal;
  - the first npm release of `@rumblefishdev/stellar-x402` (0163).
- **It doesn't wait for upstream** (0034). `@x402/stellar` 2.35.0 has `exact` only, and the
  specification (x402-foundation/x402#3781) is open and may still change. So the helpers are our own
  and marked experimental, and go away once upstream has its own.
- The Rust crate has both sides: the seller's `PaymentGate::charge_up_to` and `charge_up_to_signed`
  (0140) and the buyer (0186). They are the pattern, and a client to check ours against.
- The facilitator's side is `apps/facilitator/src/settlement/verify-upto.ts`; its `clientInvocation`
  is the entry a buyer signs. `apps/facilitator/test/live/upto-settle.ts` builds one on testnet.
- For the Tranche #3 evidence (0210): M2's evidence moved the `upto` helpers to this tranche.

## Implementation

- **Seller:** a server scheme for upstream's `x402ResourceServer`, and a way for the route to name the
  amount it used. Decide who authorizes that amount: the facilitator, which needs the `payTo` linked
  to the API key's owner (ADR 0018), or the seller's own key, or both, as in the crate.
- **Buyer:** `createPayingFetch` and `createPayingToolCall` pay an `upto` offer within the limits they
  already have. Decide what a daily budget counts: the maximum signed, or the amount settled. Decide
  which offer is paid when a seller has both schemes.
- Sign only an entry the buyer built itself, never one an RPC returned, as for `exact`.
- Export both under a name that says experimental, and release as 0.2.0.
- Document both in the SDK's README, with what changes if the specification does.

## Acceptance Criteria

- [ ] Given a route priced with `upto`, when the SDK's buyer pays it, then our testnet facilitator
      settles the amount the route used, not the maximum, and the transaction hash is recorded
- [ ] Given the same input, the buyer's signed entry equals the one built from the facilitator's
      `clientInvocation`, and a test covers it
- [ ] Given an `upto` offer whose maximum is over the buyer's limit, then nothing is signed, and a
      test covers it
- [ ] The Rust crate's buyer pays the SDK's seller, or the SDK's buyer pays the crate's, on testnet
- [ ] The helpers are on npm in 0.2.0, marked experimental in the types and the README
