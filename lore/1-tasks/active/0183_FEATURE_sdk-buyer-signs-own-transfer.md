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

A buyer gets the authorization entry it signs from an RPC's simulation, so an RPC that lies can have
it sign any transfer. The SDK makes that entry itself, from the offer it chose, for every caller and
with no way to leave this out. The RPC never gets the signed payment.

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

- `createPayingFetch` takes the buyer's signer instead of `schemes` and `payer`, and makes the `exact`
  payment itself (`packages/sdk/src/buyer/transfer.ts`).
- The entry is one `transfer(payer, payTo, amount)` on the offer's asset and network, with nothing
  under it. The RPC simulates the transfer before it is signed, to name a missing trustline or a
  balance too low.
- When signing fails nothing is sent, and the counted amount goes back to the budget.
- The callers, the SDK's README and the threat model follow.

## Design Decisions

### From Plan

1. **The SDK makes the payment from the buyer's signer**, so no caller can have it sign an entry that
   came from an RPC.

### Emerged

2. **A buyer names the one network it pays on** (`network`), and the RPC (`rpcUrl`) where there is
   no default, as on mainnet. A seller's offer on another network is never paid: the buyer decides
   where it pays, not the seller. A program that pays on both networks makes a buyer for each.
3. **The entry is built, not compared.** The first version compared the RPC's entry with the offer and
   refused any other. It still showed the RPC the signed payment, which `@x402/stellar` simulates
   again, and it needed rules for a second entry and for the expiry. `authorizeInvocation` in
   `@stellar/stellar-sdk` makes the entry without an RPC, and the facilitator simulates the signed
   payment itself. Nothing is left to refuse, so there is no error code for it.
4. **The payment is simulated once, unsigned.** A signature the network would refuse, such as one of
   a multisig account below its threshold, is found by the facilitator and not by the buyer.
5. **The expiry is at most 66 ledgers past the latest one**, the facilitator's limit. The seller's
   seconds are counted in ledgers with `@x402/stellar`'s own estimate. An RPC that names a false
   latest ledger can still make the payment valid for longer; only the seller gets it.
6. **A token whose transfer needs a second contract's authorization can't be paid.** The facilitator
   refuses the payment. No such token is known here.

7. **The payment carries the Soroban data of the unsigned simulation**, as `@x402/stellar`'s does:
   our facilitator names the archived entries to restore from it (0066). The signature doesn't cover
   it, and a facilitator settles with its own.

## Acceptance Criteria

- [x] Whatever the simulation returns (another recipient, amount, asset, function or payer, a call
      under the transfer, a second entry), the buyer signs the chosen offer's transfer and nothing
      else, and the RPC never gets a signed entry
- [x] When signing fails, `paid` is `none` and the day's budget is as before the call
- [x] No option of `createPayingFetch` has it sign an entry of the caller's or the RPC's
- [x] A real payment on testnet through the MCP server still settles
- [x] The threat model names it
