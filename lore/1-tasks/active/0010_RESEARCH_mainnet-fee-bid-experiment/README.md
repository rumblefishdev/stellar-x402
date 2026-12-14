---
id: "0010"
title: "Measure inclusion-fee bids against inclusion delay on mainnet"
type: RESEARCH
status: active
owner: karolkow
milestone: 3
related_adr: []
related_tasks: ["0007", "0006"]
tags: [fees, mainnet, throughput, priority-medium, effort-small, payments]
links:
  - ../../archive/0007_FEATURE_facilitator-settlement-submitter.md
  - ../../../../docs/x402-settlement-scaling-en.md
history:
  - date: "2026-10-06"
    status: backlog
    who: claude
    note: "Spawned from 0007 future work and the PR #4 review (S3 in the scaling analysis)."
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Tagged Payments lane by 0012 (outside T1)."
  - date: "2026-11-02"
    status: backlog
    who: okarcz
    note: "Moved to M2: it needs real settlements on mainnet, and mainnet is outside T1's scope."
  - date: "2026-12-03"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 3 in the Payments-lane cleanup: it needs real mainnet settlements, and
      mainnet launches in M3; its defaults feed the launch.
  - date: "2026-12-14"
    status: active
    who: karolkow
    note: >
      Started, from public data instead of our own payments: every closed ledger holds the bids
      that got in and what they used.
---

# Measure inclusion-fee bids against inclusion delay on mainnet

## Summary

Find the bid that gets a settlement into the next mainnet ledger (S3 in the
[settlement scaling analysis](../../../../docs/x402-settlement-scaling-en.md)), and recommend the
mainnet values of `feeEscalation` and `maxFeeStroops`. Measured on 2026-12-14 from closed ledgers,
with no payment of our own: [R-bids-from-closed-ledgers](notes/R-bids-from-closed-ledgers.md).

## Result

- **A bid of 200 stroops per operation is enough.** It finds room in the next ledger in 99% of
  cases, a bid of 100 in 80%. 1,000 and 10,000 do no better than 200.
- **The remaining 1% are dear periods,** from one ledger to about five minutes. No bid we allow buys
  a way through them by price.
- **The 81,924-stroop testnet charges were rent,** an extension of the test token's instance that 102
  settlements in one ledger each paid for.

## Recommended for mainnet

- **`feeEscalation`: off,** as it is now. Its default maximum of 1,000 gains nothing over 200.
- **`maxFeeStroops`: 250,000,** as it is now. The bid takes 400 of it, so rent decides it, not the
  fee market. Payments that create a C-address balance stay refused (about 443,000, see
  [pubnet rent](../../../3-wiki/R-pubnet-new-balance-rent.md)); a higher ceiling for `upto` is 0015's.
- **The automatic bid stays.** To decide: raise its floor from 100 to 200. It is 200 today only
  because of how the RPC counts fee bumps, and falls to 100 when `getFeeStats` has never answered.
  The charge follows the ledger's base fee, so a higher floor costs nothing in calm ledgers.

## Acceptance Criteria

- [x] A bid → delay → fee table for mainnet (the delay is modelled from closed ledgers)
- [x] The 81,924-stroop testnet charges explained
- [x] Recommended `feeEscalation` and `maxFeeStroops` defaults
- [ ] The floor of the automatic bid decided, and the documents that wait for this task's values
      (ADR 0003, ADR 0007, the spine, `config.ts`) updated
