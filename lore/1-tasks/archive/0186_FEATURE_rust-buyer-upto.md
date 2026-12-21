---
id: "0186"
title: "Rust buyer: pay with upto, and sign the newer address credentials"
type: FEATURE
status: completed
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
  - date: "2026-12-18"
    status: completed
    who: akot
    note: >
      PR #403 merged. All three criteria met: settled on testnet, the entry held byte for byte to
      the facilitator's, and the first kind of credentials kept with the reason written down.
      After karczuRF's review the shortest window counts a facilitator two ledgers ahead (31 s at
      5 s ledgers). The comparison with an upstream or 0163 client stays in Future Work, for 0163
      or upstream once either builds an `upto` entry.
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

- [x] Given a 402 with `upto` terms, when the Rust buyer pays it, then our facilitator settles the
      amount the route used on testnet, and the transaction hash is recorded
- [x] A test covers the buyer's signed `upto` entry against the one our facilitator's
      `clientInvocation`, signed with `@stellar/stellar-sdk`'s `authorizeEntry`, builds from the
      same input
- [x] The buyer signs the newer address credentials, or the task says in writing why the first
      kind stays

## Implementation Notes

- `Buyer::accept_up_to(Price)` gives the buyer a limit per token; `upto` terms in a token with no
  limit are passed over as before, terms above it are `BuyerError::AboveLimit { asset, maximum,
  limit }` and a later entry is paid if one can be. `Buyer::offer` reads a header with the
  buyer's limits; `Offer::from_header` stays the choice of a buyer with none, `exact` only.
  `Offer` gains `scheme: Scheme` (`Exact`, `Upto`; for `upto` the amount is the maximum).
- The entry is built from the terms and signed, never simulated (the spec allows it): `settle_upto`
  on the network's canonical UptoProxy (pubnet has none, so `upto` there is refused), one
  `approve` of the maximum under it, `signatureExpirationLedger` equal to the allowance's expiry.
- The window is ledger time: `getLatestLedger`'s sequence and `closeTime`, and the close time read
  from CAP-0070's SCP timing setting with `getLedgerEntries` (key written by hand, `stellar-xdr`
  22.2 predates it), no fallback. `valid_after` is the close time less 10 s, `deadline` that plus
  `maxTimeoutSeconds`, the expiry `ceil(maxTimeoutSeconds / closeSeconds)` ledgers on: a
  facilitator whose RPC is two ledgers off either way still takes it. A window over 17,280 ledgers,
  or one a facilitator could find too short, is refused with `Terms`: the 10 s, two ledgers for a
  facilitator ahead of the buyer and its two-ledger minimum, so 30 s or less at 5 s ledgers
  (karczuRF's review of #403; the first guard left out the facilitator ahead, and signed 21-30 s).
- Nonce and payment ID from `getrandom` 0.2 (already in `Cargo.lock` through ring), optional under
  `signing`; a failure is `BuyerError::Random`. Hidden test hook `Buyer::drawn`, as `Buyer::at`.
- Criterion 2: `apps/facilitator/test/rust-upto-fixture.ts` builds three cases with the
  facilitator's own `clientInvocation` and `createCloseTimeReader`, signed with `authorizeEntry`,
  into `packages/sdk/rust/tests/fixtures/upto-client-facilitator.json`; `tests/buyer_upto.rs`
  compares the buyer's entry byte for byte. `rust-upto-fixture.test.ts` (in `pnpm test`) fails
  when the fixture goes stale, and runs `checkUpto` on each entry with the facilitator 2 ledgers
  either way; the third case is the shortest window the buyer signs (31 s), so that check runs on
  the boundary.
- Criterion 3, the first kind stays (README "Signing"): both kinds are valid and our facilitator
  takes both, so neither trigger has happened; `AddressV2` puts the address in the signed data,
  which the buyer's trees already do (`approve`'s and `transfer`'s `from`); `stellar-xdr` has the
  type from 27.0, which needs Rust 1.84 against the crate's 1.81.
- Criterion 1, on testnet through a local facilitator (`UPTO_VERIFY=true`, from `develop` with
  #391 and #393) behind a stand-in that lists `upto` at `/supported` (0140 decision 10), a Rust
  seller self-managed: at most 1000 stroops of XLM, 250 used, settled for `"250"` in
  [`a18d3bb5ed967214d69e8e51b0cdd9b04b547b7c3bb2861b04cecc3eea7f8011`](https://stellar.expert/explorer/testnet/tx/a18d3bb5ed967214d69e8e51b0cdd9b04b547b7c3bb2861b04cecc3eea7f8011);
  the buyer's balance fell by 250 and the payTo's rose by 250 (2026-12-17). The first run got
  `rpc_unavailable` from the facilitator (SDF's RPC did not answer its SCP timing read in 10 s);
  the second settled.
- The 0140 test `a_local_facilitator_verifies_the_upto_payment_a_gate_sends` asserted `/settle`
  refused `upto`; it now judges `/verify` only.
- Checks: `cargo fmt`, clippy and tests for all seven CI feature sets (all features: 240 passed,
  10 ignored), Rust 1.81 `check` for five; the facilitator's fixture test 7/7, eslint, prettier.

## Design Decisions

1. **Two independent implementations, one merged** (akot's request): GSD (`gsd-quick`) and BMAD
   (`bmad-build`), each in its own worktree from the same base. They agreed on the tree without
   simulation, ledger time with a 10 s lag, CAP-0070's close time without a fallback, `getrandom`
   0.2, the seller's order between schemes, `Offer::from_header` unchanged, the first kind of
   credentials, and a stand-in for `/supported`. BMAD's is the base: `accept_up_to(Price)` as the
   seller's `charge_up_to(Price)` (a bare number means nothing across tokens' decimals), a public
   `Scheme` enum over a string, the refusal of a window the facilitator's two-ledger minimum
   refuses (GSD's would have signed 11–20 s windows), and the facilitator-side `checkUpto` test.
   From GSD: `upto` in a token without a limit is passed over, not `AboveLimit` (which now names
   the limit), and the chosen terms carry the receiver authorizer and proxy typed, so signing has
   no `expect`.
2. **The seller's order decides between `exact` and `upto`**, as x402 orders `accepts` and
   upstream's `x402Client` picks; prices in different tokens can't be compared.
3. **Ledger time, not the clock**: the facilitator's and the contract's "now" is a ledger's close
   time; 10 s back covers its RPC two 5 s ledgers behind the buyer's.

## Future Work

- Compare the buyer's `upto` entry with an upstream or 0163 client's on the same input, once one
  exists: `@x402/stellar` 2.34.0 has no `upto`, the spec (x402-foundation/x402#3781) is open, and
  0163 is in the backlog.
