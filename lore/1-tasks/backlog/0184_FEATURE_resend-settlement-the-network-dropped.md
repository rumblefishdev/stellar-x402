---
id: "0184"
title: "Send a settlement again when the network dropped it or refused its fee"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0003", "0007"]
related_tasks: ["0010", "0167", "0171"]
tags: [facilitator, signer-pool, settlement, payments, priority-medium, effort-medium]
links: []
history:
  - date: "2026-12-15"
    status: backlog
    who: karolkow
    note: "Spawned from 0010: the review of its fee bid found that a payment whose bid loses is never sent again."
---

# Send a settlement again when the network dropped it or refused its fee

## Summary

When ledgers are dear for more than a few seconds, a settlement can lose its place in the network's
queue. The pool sends it once and never again, so the payment ends without settling and the buyer
signs a new one, although the first authorization is still valid. Build the envelope again and send
it once the price falls. To finish before mainnet opens to payments (0171).

## Context

- **Dropped after 4 ledgers.** stellar-core drops a queued transaction that missed 4 ledgers and
  refuses the same envelope for 10 more (`HerderImpl.cpp:64-65`, v30.0.0). After `PENDING` the pool
  only asks for the hash (`confirm` in `packages/signer-pool/src/submitter.ts`). The channel stays
  taken until the envelope's bound: about 60 ledgers for a 300 s authorization.
- **Refused at once.** A full queue answers `txINSUFFICIENT_FEE`. `sendAndConfirm` ends that
  settlement `rejected` without another try, though the threshold is reset every ledger.
- **How often.** Modelled on two months of mainnet ledgers (0010): at a bid of 1,000 stroops, 3 of
  2,000 random starts needed a fifth ledger or later. Not measured on payments of ours. Dear ledgers
  come in groups, so when it happens it can take several channels at once.
- **A higher bid doesn't replace this.** In most dear ledgers the price is above any bid we allow
  (0010). Raising the bid with the queue, which 0010 removed, didn't cover it either: it changed only
  envelopes built later.

## Implementation

- Send again by ledgers waited, not by queue length: once the network has dropped the envelope, or in
  the next ledger after `txINSUFFICIENT_FEE`.
- Build the new envelope on the same channel sequence number. Then at most one of the two can land,
  also when the first one was still held by some node. A new hash avoids the 10-ledger refusal.
- Record every envelope's hash before it is sent, as `onSigned` does today, and confirm all of them.
- Stop at the authorization's last ledger (AD-22).

To decide before coding, since it changes when a payment is sent again:

- whether the bid stays 1,000 on the second send
- how many times to send
- what `/settle` answers past its 30 s budget while a second send is out (0167 owns the answers)

## Acceptance Criteria

- [ ] Given an envelope the network dropped after 4 ledgers, when a later ledger has room and the
      authorization is still valid, then the same payment settles without a new signature
- [ ] Given `txINSUFFICIENT_FEE` on the first send, when the next ledger has room, then the payment
      settles
- [ ] Given two envelopes of one payment, when both reach the network, then exactly one lands and the
      record holds its hash
- [ ] Given no room until the authorization's last ledger, then the payment ends `expired` and the
      channel is free again
- [ ] The spend budgets count one payment once, however many times it was sent
- [ ] ADR 0003 says when a settlement is sent again
