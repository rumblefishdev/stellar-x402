---
id: "0214"
title: "Mainnet's first RPC provider hangs dozens of times a day: choose which one goes first"
type: FEATURE
status: active
owner: karolkow
related_adr: ["0011"]
related_tasks: ["0049", "0117", "0038", "0171"]
tags: [facilitator, mainnet, rpc, priority-medium, effort-small, payments]
links:
  - ../../../deploy/pubnet/rpc-urls.pubnet
history:
  - date: "2026-12-28"
    status: backlog
    who: karolkow
    note: >
      Raised from the review of the alarms of 2026-12-24 to 2026-12-28. Checked against 0049 first:
      it shortens the wait on a hung provider and leaves the list's order as it is.
  - date: "2026-12-28"
    status: active
    who: karolkow
    note: "Started: the measurement on the server comes first, without waiting for 0049's pull request."
---

# Mainnet's first RPC provider hangs dozens of times a day

## Summary

`https://mainnet.sorobanrpc.com`, first in `deploy/pubnet/rpc-urls.pubnet`, often takes over 10 s
to answer `getLatestLedger`. Calls move to the second provider, the probe brings them back, and
the first one hangs again. Decide which provider goes first, from a measurement on the server,
before mainnet carries payments.

## Context

`rpc_failover` events on mainnet, by UTC day, from `/x402/production/app`:

| Day | Dec 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 (to 09:00) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Failovers | 16 | 14 | 71 | 99 | 30 | 78 | 107 | 130 | 24 |

- From 2026-12-23 23:00 UTC to 2026-12-28 09:00 UTC: 374 failovers, 371 of them timeouts of
  `getLatestLedger`. All went from the first provider to the second,
  `rpc.mainnet.stellar.gateway.fm`.
- `rpc_exhausted`: 0 in the same log since 2026-12-20, so another provider always answered.
- Mainnet ran on the second provider in 8.9% of the metric's samples over 4 days; testnet in 0.07%.
- `x402-rpc-on-fallback` never fired: it needs about 15 minutes in a row, and each episode is
  shorter.
- From a laptop on 2026-12-28, 40 `getLatestLedger` reads each: no hang on any provider; median
  0.33 s for the first and the second, 1.14 s for Ankr. A short measurement from elsewhere does
  not show the problem.
- Why the first provider hangs is not known. What the logs add (2026-12-28):
  - Only one method fails. From 2026-12-23 23:00 UTC, 384 of 385 failovers were `getLatestLedger`,
    1 was `getLedgerEntries`, which the balance read sends to the same provider about as often. So
    a limit on the number of requests is unlikely.
  - `getLatestLedger` also returns the ledger's whole metadata: from about 0.5 MB to 2.2 MB of JSON
    in our samples. `getHealth` returns the same sequence and close time in 207 bytes, on all three
    mainnet providers.
  - Failovers grow with the ledger's size, from 1.8 an hour in the smallest fifth of hours to 5.6
    in the largest. Size is a part of the cause, not proven to be all of it: they began on
    2026-12-20 with no change on our side.
  - `@x402/stellar` calls `getLatestLedger` itself in every `exact` verify, so a change in our own
    reads leaves that call. The order of the list still matters for it.

**What 0049 does and does not do.** Its open branch gives up on a ledger read after 5 s instead of
10 s, and leaves a provider whose ledger is stale. It keeps the list's order and the return to the
first provider, so a hang can still cost a call 5 s. This task is the order.

**What 0117 gives.** The list is a file in the repository, so a new order is a small pull request
and a deploy.

## Implementation Plan

1. Measure the three providers from the server, `getLatestLedger`, `getHealth` and
   `getLedgerEntries`, at the facilitator's own rate and long enough to catch the hangs (a day at
   the current rate).
2. Choose the order from the result. If none is good enough, that is the input 0038 needs for a
   keyed provider.
3. Change `deploy/pubnet/rpc-urls.pubnet`, deploy, and count `rpc_failover` for a week.

## Acceptance Criteria

- [ ] Each provider's share of reads over 5 s and over 10 s, measured from the server, is recorded
      here.
- [ ] The list's order follows that measurement, or this task says why it stays.
- [ ] A week after the change, mainnet's `rpc_failover` count per day is recorded next to the table
      above.

## Notes

- Whether the alarm should also count short, repeated episodes is a separate decision; raise it
  only if the new order does not end them.
