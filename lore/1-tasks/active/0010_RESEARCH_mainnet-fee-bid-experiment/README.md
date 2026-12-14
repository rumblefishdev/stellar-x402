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

Find the bid that gets a settlement into the next mainnet ledger under today's load (S3 in the
[settlement scaling analysis](../../../../docs/x402-settlement-scaling-en.md)). 0007 step 8 built
`feeEscalation` but deliberately did not measure it on mainnet.

## Context

- Mainnet is about 81% full on average, mostly with KALE bots bidding 100–200 stroops. A
  200-stroop bid loses in about half the ledgers.
- **Unexplained fees from 0007.** On testnet, the unpipelined 120-channel run averaged 50,442
  stroops per settlement, some at 81,924. Every other run stayed at about 41,000. The step 8
  control pair is recorded in 0007.

## Implementation

- Send real settlements on mainnet at 3 bids (200, 500 and 1,000 stroops). Record the ledgers
  between send and inclusion, and the fee charged.
- Repeat at different times of day.
- Explain the 81,924-stroop charges: look at their ledgers' transaction sets and inclusion fees.
- Recommend defaults for `feeEscalation` (`factor`, `max`) and `maxFeeStroops`.

## Acceptance Criteria

- [ ] A bid → delay → fee table for mainnet
- [ ] The 81,924-stroop testnet charges explained
- [ ] Recommended `feeEscalation` and `maxFeeStroops` defaults
