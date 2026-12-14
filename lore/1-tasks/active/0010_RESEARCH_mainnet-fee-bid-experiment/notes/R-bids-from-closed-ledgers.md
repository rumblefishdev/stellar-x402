---
title: "Which inclusion-fee bid gets into a mainnet ledger, read from closed ledgers"
type: research
status: mature
tags: [fees, mainnet, throughput]
links:
  - https://github.com/stellar/stellar-core
  - https://registry.opendata.aws/aws-public-blockchain/
history:
  - date: "2026-12-14"
    status: mature
    who: karolkow
    note: "Measured from public ledgers, read only; attacked by an independent review, which changed the part on dear periods."
---

# Which inclusion-fee bid gets into a mainnet ledger

Bids are in stroops **per operation**. A settlement is a fee bump around one operation, so it counts
as two: it signs twice the bid and is charged twice the ledger's base fee, whatever it bid.

## How it was read

- Source: every ledger from the public archive (`s3://aws-public-blockchain/v1.1/stellar/ledgers`),
  which holds each transaction's bid and declared resources and the Soroban phase's base fee.
- stellar-core fills a ledger from the highest bid down and skips what doesn't fit
  (`ParallelTxSetBuilder.cpp`, master at `56c259d2`). So a bid had room when the base fee wasn't
  above it and the included transactions with the same or a higher bid left space for our `upto`
  settlement (2,516 B, 792 B of writes, 1.6 M instructions). Ties count against us.
- Samples at random ledgers from 2026-10-22, when the current limits took effect (ledger
  65,080,525), to 2026-12-14.

## Bid, delay and fee

2,000 random starts, each followed ledger by ledger until the bid had room. A ledger closes about
every 5 s. The delay is modelled from what got in, not timed on payments of ours.

| Bid    | First ledger | Second | Third or later | Longest wait | Inclusion fee charged |
| ------ | -----------: | -----: | -------------: | -----------: | --------------------- |
| 100    |        80.4% |   6.5% |          13.2% |   38 ledgers | 200                   |
| 101    |        99.2% |   0.5% |           0.4% |    5 ledgers | 200–202               |
| 200    |        99.2% |   0.5% |           0.4% |    4 ledgers | 200–400               |
| 500    |        99.3% |   0.4% |           0.3% |    4 ledgers | 200–1,000             |
| 1,000  |        99.3% |   0.4% |           0.3% |    4 ledgers | 200–2,000             |
| 10,000 |        99.3% |   0.4% |           0.3% |    4 ledgers | 200–20,000            |

The charge is 200 in a ledger at the minimum base fee, about 98% of them. A second sample of 2,400
single ledgers agrees: no room for a bid of 100 in 20.9%, for 200 in 1.0% (95% range 0.7–1.5%), for
1,000 in 0.96%. By week, 100 misses 7–37% and 200 misses 0–1.9%; the time of day doesn't matter.

- **Why 100 loses and 101 doesn't:** most transactions bid 100.5, a fee bump one stroop above the
  minimum.
- **What fills a ledger** is its write bytes (297,000), over 90% used in 28% of ledgers. Transaction
  bytes, the limit the October analysis worked with, never pass 70%: the upgrade raised them from
  266,240 to 864,000.

## Dear periods

In under 1% of ledgers the base fee jumps to 10,000–23 million stroops. From 26 such ledgers, walked
out both ways: 19 periods lasted up to a minute, 6 lasted 74–150 s and one 285 s. Random ledgers
favour long periods, so most are shorter than this list suggests. A bid of 10,000 gets into almost
none of these ledgers by price.

## The automatic bid

With no `INCLUSION_FEE_STROOPS`, we bid p90 of `getFeeStats`, at least 100 and at most 10,000.
Replayed on 150 random windows of 50 ledgers, it was 200 in 148 and did as well as a fixed 200 or
1,000 (147 of 150 in the next ledger; 117 for a bid of 100).

It is 200 rather than 100 by luck: the RPC reports the whole inclusion fee of a fee bump, which is
two operations, and we bid that number per operation. It drops to 100 if most traffic stops using fee
bumps, or when `getFeeStats` fails before a first good reading.

## The 81,924-stroop charges on testnet

Rent, not surge pricing. Testnet ledger 5,051,023 held the first 102 settlements of 0007's run. All
bid 100, at a base fee of 100. The test token's instance was due an extension (from 102,817 to 120,960 ledgers
left), and since all 102 landed in the same ledger, each paid for it: 38,023 stroops. The next ledger's
paid 43,901. `exact` and `upto` pay a token's extension alike (0176 looked at USDC's: prepaid for
months).

The smaller gap 0007 left open, about 43,900 against 40,950, is a payer's allowance entry: created on
its first settlement, already there on the next.

## What this can't show

- The time from our send to the network, and a bid refused in the validators' queue before any
  ledger: core answers `txINSUFFICIENT_FEE`, and the pool ends that settlement as `rejected` without
  a retry. Nothing is paid, and the buyer signs again. Closed ledgers hold only winners.
- Many settlements at once: 50 in one ledger miss about 3% at 200 instead of 1%.
- A different market. These are two months under today's limits.
