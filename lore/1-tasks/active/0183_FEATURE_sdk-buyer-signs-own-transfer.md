---
id: "0183"
title: "The TypeScript SDK's buyer signs only the transfer it chose to pay"
type: FEATURE
status: active
milestone: 3
owner: karolkow
related_adr: []
related_tasks: ["0044", "0043", "0102", "0140", "0163"]
tags: [sdk, mcp, security, priority-high, effort-small, dev-tools]
links:
  - ../../../docs/threat-model.md
history:
  - date: "2026-12-14"
    status: active
    who: karolkow
    note: >
      Spawned from 0044's planning: the check protects testnet buyers too, so it doesn't wait for
      mainnet (0171), as 0044 does.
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

## Open Questions

- How a caller names the network and its RPC URL, now that the SDK builds the scheme.
- The error code a refusal carries.

## Acceptance Criteria

- [ ] A simulation that returns another recipient, amount, asset, function or payer, a call under
      the transfer, or a second entry is refused, and the signer is never called
- [ ] The refusal's `paid` is `none`, and the day's budget is as before the call
- [ ] No option of `createPayingFetch` leaves the check out
- [ ] A real payment on testnet through the MCP server still settles
- [ ] The threat model names this check
