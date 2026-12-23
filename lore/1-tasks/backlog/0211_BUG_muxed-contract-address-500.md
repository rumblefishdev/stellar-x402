---
id: "0211"
title: "Refuse a muxed contract address at /verify and /settle instead of answering 500"
type: BUG
status: backlog
related_adr: []
related_tasks: ["0015", "0192", "0201"]
tags: ["payments", "upto", "effort-small", "priority-medium"]
links: ["https://github.com/rumblefishdev/stellar-x402/pull/416"]
history:
  - date: 2026-12-23
    status: backlog
    who: okarcz
    note: "Spawned from Adam's review of 0015 slice 5 PR 2 (#416): the crash fixed there in /links/proof is in the payment checks too."
---

# Refuse a muxed contract address at /verify and /settle instead of answering 500

## Summary

`Address.fromScAddress` throws on an `scAddressTypeMuxedContract` address, which SDK 16.4.1
decodes without an error. The payment checks call it on addresses the client chose, outside any
`try`, so a crafted payment throws instead of being refused. `/verify` turns such an error into a
500, and one 500 fires the `http-500` alarm. No payment is accepted wrongly.

## Context

#416 fixed this in `/links/proof` (`links/c-proof.ts`) by comparing the addresses as XDR. A check
of the other calls on 2026-12-23, run offline against the functions (no HTTP route, no RPC), found:

- **`upto`, `checkUpto` (`settlement/verify-upto.ts`):** throws on a muxed contract as the client's
  credential (l.285) or as the entry's root contract (l.289). The seller's
  `receiverAuthorization` (l.467) has the same call; read, not run. It matters only with
  `UPTO_VERIFY` on, which is off by default.
- **`exact`, `createChecker` (`settlement/verify.ts`), which is live:** an extra auth entry with
  such a credential throws in `payerNonce` (through `addressOf`, l.713) once upstream answers
  `simulation_failed`. Run with a stubbed upstream; the same payload with a plain contract address
  is refused normally. `payerExpiration`, `hasOtherAddressAuth` and `channelProblem` use the same
  `addressOf`.
- **Upstream's `exact`, read, not run:** `validateAuthEntries` makes the same call after a
  simulation that passes, and catches it as `unexpected_verify_error`, which we answer 503
  `rpc_unavailable`: the client is told to repeat a payment that can never pass.

`uptoIdentityOf` and `identityOf` already catch it. 0192 raises the SDK to 17: check there whether
`fromScAddress` still throws on this type.

## Implementation

- Confirm the `exact` case through `/verify` on testnet first: what the simulation answers for
  such an entry decides between the 500 and the 503.
- `upto`: refuse with the reason the check already has for a wrong value (`malformed` for the
  client's credential, `wrongContract` for the root, `receiverAuthorization` for the seller's).
- `exact`: refuse the payload before upstream's verify, so neither the 500 nor the 503 happens.
- One helper that reads an address or answers `undefined`, used by these checks. Look at the other
  `fromScAddress` calls in `settlement/` (`simulate-upto.ts`, `receiver-entry.ts`) while there.

## Acceptance Criteria

- [ ] `/verify` answers 200 with a refusal, never 500 or 503, for an `exact` and an `upto` payment
      with a muxed contract address in an auth entry; tests cover both
- [ ] `/settle` refuses the same payloads, and a seller's `receiverAuthorization` with one
- [ ] Fixed before `UPTO_VERIFY` is on in any deployment
