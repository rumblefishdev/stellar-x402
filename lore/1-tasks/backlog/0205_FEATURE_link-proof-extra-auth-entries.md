---
id: "0205"
title: "Let a contract payTo whose wallet needs a co-signer's entry prove its link"
type: FEATURE
status: backlog
related_adr: ["0018"]
related_tasks: ["0015", "0146"]
tags: ["upto", "payments", "smart-wallet", "effort-medium", "priority-low"]
links: []
history:
  - date: 2026-12-22
    status: backlog
    who: okarcz
    note: "Spawned from 0015, the reviews of #416 (Adam's D1, Karol's point 1): PR 2 narrows ADR 0018's claim instead."
---

# Let a contract payTo whose wallet needs a co-signer's entry prove its link

## Summary

A contract payTo proves its link with one signed authorization entry, which the facilitator
simulates alone (`apps/facilitator/src/links/c-proof.ts`, `auth: [entry]`). A wallet whose
`__check_auth` calls `require_auth` on another address needs that address's own entry in the same
simulation, so it can never link: every proof answers `link_signature_invalid`. An OpenZeppelin
smart account with a delegated signer is one such wallet.

## Context

Both reviews of #416 found it (2026-12-22). okarcz decided to narrow ADR 0018's sentence ("a
passkey, a multisig or a policy wallet proves the same way") and the README in PR 2, and to build
the rest here: no such wallet was at hand to test with, and mainnet has no link verifier yet
(0038). A wallet that needs only signatures inside its own entry already proves.

## Implementation

- `/links/proof` takes the co-signers' signed entries beside `authEntry`, and simulates them all.
- Decide the limits first: how many entries, how large, and what each may authorize. An extra
  entry is only simulated, never sent, but it is a signed authorization held in a request body:
  it must not reach the logs, and its root must be the wallet's own `__check_auth` context for
  this `prove` call, nothing else.
- Decide whether the challenge answer lists the entries a wallet needs (a recording simulation
  can find them), or the seller builds them.
- Test with a real wallet of that kind, not only `contracts/test-wallet`; 0146 needs one too.
- `openapi.json`, the README's "A contract payTo" and ADR 0018 follow.

## Acceptance Criteria

- [ ] A contract payTo whose `__check_auth` needs another address's entry links, on testnet, with
      a real wallet of that kind
- [ ] An extra entry for anything but this proof is refused before the simulation
- [ ] No extra entry reaches the logs
- [ ] ADR 0018 and the README say which wallets prove
