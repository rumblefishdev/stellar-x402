---
id: "0211"
title: "Test that a muxed contract address is refused at /verify and /settle, never a 500"
type: BUG
status: backlog
related_adr: []
related_tasks: ["0015", "0192", "0201"]
tags: ["payments", "upto", "effort-small", "priority-low"]
links: ["https://github.com/rumblefishdev/stellar-x402/pull/416"]
history:
  - date: 2026-12-23
    status: backlog
    who: okarcz
    note: "Spawned from Adam's review of 0015 slice 5 PR 2 (#416): the crash fixed there in /links/proof is in the payment checks too."
  - date: 2026-12-23
    status: backlog
    who: okarcz
    note: "Reduced to tests, priority low: stellar-sdk 17 (0192), which reached develop just before this task, no longer throws; the same offline run on 17.5.0 is refused normally."
---

# Test that a muxed contract address is refused at /verify and /settle, never a 500

## Summary

On stellar-sdk 16.4.1, `Address.fromScAddress` threw on an `scAddressTypeMuxedContract` address, so
a crafted payment made our checks throw, which `/verify` answers 500, and one 500 fires the
`http-500` alarm. stellar-sdk 17 (0192) returns a `W…` address instead, and the checks refuse the
payment. No test covers this, so another SDK change could bring it back. No payment was ever
accepted wrongly.

## Context

#416 fixed the same crash in `/links/proof` (`links/c-proof.ts`) by comparing the addresses as XDR,
and its test covers that route. The payment checks were run offline on 2026-12-23, as functions
with a stubbed upstream (no HTTP route, no RPC), on both SDK versions:

| Case                                                                 | 16.4.1 | 17.5.0                           |
| -------------------------------------------------------------------- | ------ | -------------------------------- |
| `upto`: a muxed contract as the client's credential                  | throws | refused, `…_auth_mismatch`       |
| `upto`: a muxed contract as the entry's root contract                | throws | refused, `…_wrong_contract`      |
| `exact`: an extra auth entry with one, upstream `simulation_failed`  | throws | refused, `…_simulation_failed`   |

Not run on either version:

- an `upto` entry that is `settle_upto`'s in full with the muxed contract as `from` too: the
  entry above had no arguments, so its refusal says nothing about the later checks;
- a seller's `receiverAuthorization` with one, at `/settle`;
- `exact` when the simulation passes, where upstream's own `validateAuthEntries` reads the address.

A deployment built before 0192 keeps the crash until its next release.

## Implementation

- Unit tests for the three cases in the table and the three not run, in `verify-upto.test.ts`,
  `verify.test.ts` and `/settle`'s tests.
- Change the checks only where a test shows a throw, or a refusal that isn't one.

## Acceptance Criteria

- [ ] Tests show an `exact` and an `upto` payment with a muxed contract address in an auth entry
      refused, never a throw
- [ ] A test shows the same for a seller's `receiverAuthorization` at `/settle`
