---
id: "0010"
title: "Measure inclusion-fee bids against inclusion delay on mainnet"
type: RESEARCH
status: completed
owner: karolkow
milestone: 3
related_adr: ["0003", "0007"]
related_tasks: ["0007", "0006", "0125", "0184"]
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
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Read mainnet's whole history since February 2024: bids above 200 do gain in dear periods.
      The bid becomes a fixed 1,000 stroops per operation, and the fee-stats bid goes.
  - date: "2026-12-15"
    status: completed
    who: karolkow
    note: >
      PR #363 fixed the bid at 1,000 stroops per operation and PR #364 removed escalation. All 4
      criteria are met. signer-pool 187 tests and facilitator 1,614 pass; on testnet 8 payers over 2
      channels settled 8 of 8. Sending a dropped settlement again is 0184.
---

# Measure inclusion-fee bids against inclusion delay on mainnet

## Summary

Find the bid that gets a settlement into the next mainnet ledger (S3 in the
[settlement scaling analysis](../../../../docs/x402-settlement-scaling-en.md)), and recommend the
mainnet values of `feeEscalation` and `maxFeeStroops`. Measured on 2026-12-14 from closed ledgers,
with no payment of our own: [R-bids-from-closed-ledgers](notes/R-bids-from-closed-ledgers.md).

## Result

- **In the last two months a bid of 200 per operation was enough.** It found room in the next
  ledger in 99% of cases, a bid of 100 in 80%, and higher bids did no better.
- **Mainnet's whole history says otherwise.** In June 2025 the price was above 200 in about a third
  of ledgers (at most 491), and in spring 2025 often exactly 501. Since February 2024 it was above
  200 in 3.0% of ledgers, above 1,000 in 0.57% and above 10,000 in 0.52%
  ([the whole history](notes/R-bids-from-closed-ledgers.md#the-whole-history)).
- **The rest are dear ledgers,** usually for seconds to minutes. In three weeks of spring 2025 they
  were 13% of ledgers, scattered, at about 400,000. No bid we allow buys a way through them by price.
- **The 81,924-stroop testnet charges were rent,** an extension of the test token's instance that 102
  settlements in one ledger each paid for.

## Recommended for mainnet

- **`feeEscalation`: removed,** with its settings and its `fee-raised` event. It raised the bid while
  calls waited for a channel. It was off, and its default maximum of 1,000 is the bid itself, so it
  would raise nothing. A queue means busy channels, not a dear ledger, and the network charges the
  ledger's price, so one bid set high once does the same job up to that bid.
- **`maxFeeStroops`: 250,000,** as it is now. The bid takes 2,000 of it at most, so rent decides it, not the
  fee market. That leaves 248,000 for the resource fee, where the old bid of 200 left 249,600: a
  payment between the two is now refused, and how often one comes wasn't measured. Payments that create a C-address balance stay refused (about 443,000, see
  [pubnet rent](../../../3-wiki/R-pubnet-new-balance-rent.md)); a higher ceiling for `upto` is 0015's.
- **The bid: a fixed 1,000 stroops per operation,** the default of `INCLUSION_FEE_STROOPS`.
  The network charges the ledger's price, so it costs more than 100 only in dear ledgers: at most
  2,000 stroops per settlement. 10,000 would meet 5 more ledgers in 10,000 and leave 18,000 less for
  the resource fee. The `getFeeStats` bid goes: it met the price as well as a fixed one does
  ([replayed](notes/R-bids-from-closed-ledgers.md#the-automatic-bid-removed)), but added a read
  at most every 30 s, up to 20 s more on a `/verify` whose RPC URLs hang, and fell to 100 when
  `getFeeStats` had never answered.

## Acceptance Criteria

- [x] A bid → delay → fee table for mainnet (the delay is modelled from closed ledgers)
- [x] The 81,924-stroop testnet charges explained
- [x] Recommended `feeEscalation` and `maxFeeStroops` defaults
- [x] The bid decided (a fixed 1,000), and the documents that wait for this task's values
      (ADR 0003, ADR 0007, the spine, `config.ts`) updated

## Design Decisions

### From Plan

1. **Measured from closed ledgers, not our own payments.** Every closed ledger holds the bids that
   got in, so no mainnet payment was needed. The delay is modelled, not timed.

### Emerged

2. **A fixed bid instead of the `getFeeStats` percentile.** The task asked only for values. The
   percentile met past prices as well as a fixed bid does; the fixed bid is simpler and shortens the
   worst `/verify`.
3. **1,000, not 10,000.** #363 first set 10,000. It would meet 5 more ledgers in 10,000 and refuse
   payments whose resource fee is above 230,000 stroops.
4. **Escalation removed, in its own PR.** The task asked for its values.
5. **A leftover `FEE_ESCALATION_*` stops the start,** so a setting that does nothing isn't ignored
   silently.

## Issues Encountered

- **The first reason for the fixed bid was wrong.** #363 first said the percentile lags dear periods.
  A replay on 400 random ledgers priced 101–10,000 showed that it met the price in 396.
- **A bid that loses doesn't wait on.** stellar-core drops a transaction that missed 4 ledgers, and
  the pool doesn't send it again. This is older than both PRs.

**Modified tests:** the fee-stats and escalation tests went with their code. `fee-escalation.test.ts`
now checks that the bid stays the same while calls wait.

## Future Work

- Send a settlement again when the network dropped it or refused its fee: 0184.
