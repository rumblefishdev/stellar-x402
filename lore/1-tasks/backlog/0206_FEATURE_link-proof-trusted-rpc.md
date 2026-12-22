---
id: "0206"
title: "Decide which RPC endpoint may prove a contract payTo's link, before mainnet's verifier"
type: FEATURE
status: backlog
related_adr: ["0011", "0018"]
related_tasks: ["0015", "0038", "0049", "0117"]
tags: ["upto", "payments", "security", "effort-small", "priority-medium"]
links: []
history:
  - date: 2026-12-22
    status: backlog
    who: okarcz
    note: "Spawned from 0015, the reviews of #416 (Adam's D3, Karol's point 2): PR 2 logs the endpoint and adds the threat-model entry."
---

# Decide which RPC endpoint may prove a contract payTo's link, before mainnet's verifier

## Summary

A `G…` payTo's SEP-53 signature is checked in the facilitator's own process. A `C…` payTo's is
checked by an RPC's enforcing simulation, and nothing lands on chain afterwards, so whichever
endpoint of `RPC_URLS` answers decides the link. An endpoint that lies (compromised, or a
dishonest fallback provider) can answer a full "success" for an unsigned entry, and any API key
then links, or moves, any contract payTo. **This must be decided before a link verifier is
deployed on mainnet (0038).**

## Context

Both reviews of #416 raised it (2026-12-22). PR 2 does what can be done without choosing an
endpoint: a "success" must carry a result and the entry's nonce written under the payTo, which
stops a broken endpoint but not a lying one; the `link_proof` log names the endpoint that
answered; and the threat model has the entry "A link from the RPC's word". The threat model's
"RPC steering" entry says a client can keep traffic on a fallback.

## Implementation

Options to weigh, with mainnet's `RPC_URLS` in hand (0117):

- Simulate a contract payTo's proof on `RPC_URLS[0]` only, and answer 503 while it is down.
  Linking is rare and can wait; payments don't change.
- Ask two endpoints and link only when both agree.
- Keep any endpoint, and add an operator's check of `link_proof` lines whose `endpoint` isn't
  the first.

Also decide whether the simulation's `latestLedger` must be close to the ledger read at the
challenge (a stale endpoint), and whether `FallbackRpc` should say which endpoint answered a call
exactly, where today the log reads the active one just after (0049).

## Acceptance Criteria

- [ ] The choice is recorded (ADR 0018 or 0011) before mainnet's `LINK_VERIFIER` constant exists
- [ ] The code follows it, with a test of a fallback's "success" that links nothing, if that is
      the choice
- [ ] The threat model's entry says what is left open
