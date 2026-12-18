---
id: "0186"
title: "Rust buyer: pay with upto, and sign the newer address credentials"
type: FEATURE
status: active
owner: akot
milestone: 3
related_adr: ["0001"]
related_tasks: ["0140", "0015", "0034", "0163"]
tags: [sdk, rust, buyer, upto, priority-low, effort-medium, platform]
links: []
history:
  - date: "2026-12-14"
    status: backlog
    who: akot
    note: >
      Spawned from 0140 future work. 0140 built the Rust buyer for `exact` only (akot's scope of
      2026-12-14): the buyer's `upto` waits for 0015, and the newer credentials for a reason to
      sign them.
  - date: "2026-12-15"
    status: backlog
    who: akot
    note: >
      Renumbered from 0182 before the merge: `develop` had given that number to the e2e suite's
      `upto` paths.
  - date: "2026-12-17"
    status: active
    who: akot
    note: "Started."
  - date: "2026-12-17"
    status: active
    who: akot
    note: >
      The second criterion's reference is our facilitator's own client entry, not an upstream or
      0163 client: `@x402/stellar` 2.34.0 has no `upto`, x402-foundation/x402#3781 is open and 0163
      is in the backlog. The comparison with those moves to Future Work.
---

# Rust buyer: pay with upto, and sign the newer address credentials

## Summary

As a Rust developer whose program buys from x402 sellers, I want the crate's `Buyer` to pay a
route priced with `upto`, so that a Rust client can use every scheme a Stellar seller offers.

## Context

- 0140 gave the crate `stellar-x402` a buyer behind the feature `signing`: `Buyer::pay` answers a
  402's `exact` terms with a signed payment. A 402 that offers only `upto` gets
  `BuyerError::NoTerms`.
- A buyer's `upto` payment is an authorization entry for the `UptoProxy`'s allowance, by the
  scheme spec (x402-foundation/x402#3781) and 0034. The seller's side of it is in the crate
  already (`PaymentGate::charge_up_to`, `charge_up_to_signed`), and
  `lore/1-tasks/archive/0140_FEATURE_rust-seller-crate-part-2/live/upto-self-managed.mjs` builds a
  buyer's entry with the JavaScript SDK.
- Nothing can check a Rust `upto` buyer end to end before our facilitator settles `upto` (0015),
  and there is no upstream `upto` client for Stellar to compare the signed entry with before the
  TypeScript helpers (0163) or upstream's own.
- 0140's decision 21: the buyer asks the RPC for the first kind of address credentials
  (`useUpgradedAuth: false`) and signs those, while `@x402/stellar` 2.34.0 signs the newer kind
  (`AddressV2`). Both are valid and our facilitator takes both. `stellar-xdr` 22.2, the newest
  the crate's Rust 1.81 allows, has no type for the newer kind, so signing it means its preimage
  built by hand or a newer `stellar-xdr`.

## Implementation Plan

- `Buyer::pay` chooses among a 402's terms: `exact` as today, `upto` when the buyer was given a
  limit it accepts. Decide the order when a seller offers both.
- Build and sign the allowance entry for the `UptoProxy` as the spec describes, with the same
  care as the `exact` buyer: sign only what the buyer itself built, never what an RPC returned.
- A fixture of the client entry our facilitator checks, on the same input:
  `clientInvocation` (`apps/facilitator/src/settlement/verify-upto.ts`) signed with
  `@stellar/stellar-sdk`'s `authorizeEntry`, as `apps/facilitator/test/live/upto-settle.ts` builds
  it on testnet. It is kept like `tests/fixtures/exact-client-upstream.json` is for `exact`. No
  upstream or 0163 client builds an `upto` entry yet (akot, 2026-12-17).
- The newer credentials: sign `AddressV2` if a facilitator or the network stops taking the first
  kind, or once `stellar-xdr` has the type at a Rust version the crate accepts. Otherwise write
  down that the first kind stays.

## Acceptance Criteria

- [ ] Given a 402 with `upto` terms, when the Rust buyer pays it, then our facilitator settles the
      amount the route used on testnet, and the transaction hash is recorded
- [ ] A test covers the buyer's signed `upto` entry against the one our facilitator's
      `clientInvocation`, signed with `@stellar/stellar-sdk`'s `authorizeEntry`, builds from the
      same input
- [ ] The buyer signs the newer address credentials, or the task says in writing why the first
      kind stays

## Future Work

- Compare the buyer's `upto` entry with an upstream or 0163 client's on the same input, once one
  exists: `@x402/stellar` 2.34.0 has no `upto`, the spec (x402-foundation/x402#3781) is open, and
  0163 is in the backlog.
