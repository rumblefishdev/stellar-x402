---
id: "0183"
title: "The TypeScript SDK's buyer signs only the transfer it chose to pay"
type: FEATURE
status: completed
milestone: 3
owner: karolkow
related_adr: []
related_tasks: ["0044", "0043", "0102", "0140", "0163"]
tags: [sdk, mcp, security, priority-high, effort-small, dev-tools]
links:
  - ../../../docs/threat-model.md
  - "https://github.com/rumblefishdev/stellar-x402/pull/386"
history:
  - date: "2026-12-14"
    status: active
    who: karolkow
    note: >
      Spawned from 0044's planning: the check protects testnet buyers too, so it doesn't wait for
      mainnet (0171), as 0044 does.
  - date: "2026-12-21"
    status: completed
    who: karolkow
    note: >
      PR #386 merged. The buyer compares the RPC's authorization with the chosen offer before
      signing and refuses anything else (`unexpected_authorization`). SDK 136 tests, testnet MCP
      e2e 31 of 31. A buyer on mainnet names its RPC, as upstream and other Stellar buyers do.
---

# The TypeScript SDK's buyer signs only the transfer it chose to pay

## Summary

A buyer gets the authorization entry it signs from an RPC's simulation. The SDK compares that entry
with the offer it chose and refuses to sign anything else, for every caller, with no way to leave
the check out.

## Context

- `docs/threat-model.md`, "Blind signing by the client", asks this of every client. The `upto` e2e
  client does it (`signSimulatedEntry` in `contracts/upto-proxy/e2e/src/upto.ts`), and the Rust
  crate's buyer does it in 0140 (#353).
- Today the caller builds the scheme that signs and passes it in (`schemes` in
  `packages/sdk/src/buyer/call.ts`), so the SDK never sees what is signed before it is signed.
- The callers of `createPayingFetch` are the MCP server (`apps/mcp-local/src/config.ts`),
  `examples/pay-per-request` and one live test of the facilitator. The SDK isn't on npm before
  0163, so the change of its options reaches nobody outside this repository.

## Implementation

- `createPayingFetch` takes the buyer's signer instead of `schemes` and `payer`, and builds the
  `exact` Stellar scheme itself, with the check around the signer.
- The rule is the Rust crate's: one entry, for `transfer(payer, payTo, amount)` on the offer's
  asset and network, with nothing under it.
- A refusal signs and sends nothing, and the counted amount goes back to the budget.
- The callers, the SDK's README and the threat model follow.

## Design Decisions

### From Plan

1. **The SDK builds the scheme from the buyer's signer**, so the check always stands between the
   RPC's answer and the key.

### Emerged

2. **A buyer names the one network it pays on** (`network`), and the RPC (`rpcUrl`) where there is
   no default, as on mainnet. A seller's offer on another network is never paid: the buyer decides
   where it pays, not the seller. A program that pays on both networks makes a buyer for each.
3. **A refusal has its own code, `unexpected_authorization`.** It asks for another RPC, not another
   try, which `payment_failed` would suggest.
4. **The check rebuilds what should be signed and compares the bytes.** Only the nonce and the
   expiry come from what the RPC answered. Any other kind of authorization is refused.
5. **With two entries the first may be signed before the second is refused.** The library asks for
   signatures one at a time. The signed entry stays in the process: nothing is sent to the RPC or
   the seller. A second entry the library asks no signature for (the source account's, or one that
   came already signed) is refused after the library has simulated the signed payment, as it
   simulates every payment, and before anything is sent to the seller.
6. **An answer that asks the payer for no signature, or another account for one, is
   `payment_failed`.** The library refuses it before it asks the signer.
7. **The 66-ledger limit is checked before signing.** It ran on the signed payment, after the RPC
   had seen it. An RPC that names a false latest ledger from the start still passes.
8. **The SDK compares the RPC's entry and does not make its own.** An entry made in the SDK was built
   and taken back: the RPC would never see the signed payment, but the SDK would need its own copy of
   what the upstream client does. A lying RPC that submits the signed payment can only pay the same
   seller the same amount. The Rust crate's buyer compares too.

## Acceptance Criteria

- [x] A simulation that returns another recipient, amount, asset, function or payer, a call under
      the transfer, or a second entry is refused, and nothing is sent to the seller. Except for a
      second entry, the signer is never called
- [x] The refusal's `paid` is `none`, and the day's budget is as before the call
- [x] No option of `createPayingFetch` leaves the check out
- [x] A real payment on testnet through the MCP server still settles
- [x] The threat model names this check
