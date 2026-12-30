---
id: "0214"
title: "Mainnet's first RPC provider hangs dozens of times a day: choose which one goes first"
type: FEATURE
status: completed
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
  - date: "2026-12-30"
    status: active
    who: karolkow
    note: >
      Order chosen: Gateway.fm, SorobanRPC, Ankr, from 43 h measured on the server and 113 days
      of an outside benchmark. Left: the deploy, then the check a week after it.
  - date: "2026-12-30"
    status: completed
    who: karolkow
    note: >
      PR #441 merged (b0009ffd): Gateway.fm first in mainnet's list, and the off-server balance
      check reads its RPC from that list. 2 of 3 acceptance criteria met. Closed by the owner's
      decision before the deploy: the check a week after it is not done and has no task.
---

# Mainnet's first RPC provider hangs dozens of times a day

## Summary

`https://mainnet.sorobanrpc.com`, first in `deploy/pubnet/rpc-urls.pubnet` until this task,
often took over 10 s to answer `getLatestLedger`. Calls move to the second provider, the probe brings them back, and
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
  - Failovers grew with the ledger's size, from 1.8 an hour in the smallest fifth of hours to 5.6
    in the largest. Size alone is not the cause: the ledgers of 2026-12-29 were as large, with no
    hang.
  - `@x402/stellar` calls `getLatestLedger` itself in every `exact` verify, so a change in our own
    reads leaves that call. The order of the list still matters for it.

**What 0049 changes.** Its open pull request (#422, read at 2c25f383) keeps the list's order, but
asks the next provider after 0.5 s of silence, in `@x402/stellar`'s `exact` verify too. Calls then
stay on the provider that answered first: nothing brings them back to the first of the list. So
once it is deployed a hang costs about 0.5 s once, and the order decides where calls start after a
restart.

**What 0117 gives.** The list is a file in the repository, so a new order is a small pull request
and a deploy.

## Measurements

**From the server,** 2026-12-28 13:47 to 2026-12-30 09:09 UTC, one read of each method every 30 s,
in a script apart from the facilitator. `getLatestLedger`:

| Provider | Reads | Over 5 s | Over 10 s | Median |
| --- | --- | --- | --- | --- |
| SorobanRPC (`mainnet.sorobanrpc.com`) | 5200 | 0 | 0 | 0.15 s |
| Gateway.fm (`rpc.mainnet.stellar.gateway.fm`) | 5200 | 3 (0.06%) | 2 (0.04%) | 0.14 s |
| Ankr (`rpc.ankr.com/stellar_soroban`) | 5200 | 5 (0.10%) | 2 (0.04%) | 1.06 s |
| Lightsail (`rpc.lightsail.network`), not in the list | 5038 | 0 | 0 | 0.15 s |

- `getHealth`, `getLedgerEntries` and `simulateTransaction`: none over 5 s on any provider.
- These hours were calm: mainnet logged no failover from 2026-12-28 09:31 to 2026-12-29 17:42 UTC,
  where the logs were last read. So they show each provider's speed, not how often it goes bad.

**From outside,** 113 days between 2026-09-01 and 2026-12-30; 8 more have no data:
[OpenChainBench](https://huggingface.co/datasets/OpenChainBench/benchmarks) sends `getLatestLedger`
to each provider every 60 s from 3 regions, and publishes a snapshot of the last 24 h each day. A
failure is an error, a stale ledger or no answer in 8 s.

| Provider | Failed, mean of the days | Days over 2% failed | Failed, snapshots of Dec 21 to 28 |
| --- | --- | --- | --- |
| SorobanRPC | 2.33% | 30 | 3.05% |
| Gateway.fm | 0.93% | 11 | 0.00% |
| Ankr | 0.35% | 2 | 0.02% |
| Lightsail | 1.51% | 16 | 3.18% |

The benchmark asks Gateway.fm at `soroban-rpc.mainnet.stellar.gateway.fm`, our list at
`rpc.mainnet.stellar.gateway.fm`. They are one service: calls to one lower the other's limit
counter (2026-12-30).

**The orders compared,** on the code that runs today, before #422. An estimate from both: the
outside failures, 10 s lost on each, and the server's medians. It is an upper bound: some of those
failures are errors, which cost no wait, and the benchmark does not say how many. It takes two
providers' failures within a day as independent.

| Order | Mean time to an answer | Waits 10 s or more, at most |
| --- | --- | --- |
| Gateway.fm, SorobanRPC, Ankr | 0.24 s | 0.93% |
| Gateway.fm, Ankr, SorobanRPC | 0.24 s | 0.93% |
| SorobanRPC, Gateway.fm, Ankr (before) | 0.39 s | 2.33% |
| SorobanRPC, Ankr, Gateway.fm | 0.40 s | 2.33% |
| Ankr first, either order | 1.09 s | 0.35% |

## Design Decisions

### From Plan

1. **Gateway.fm first, SorobanRPC second, Ankr third** (owner, 2026-12-30). Over the 113 days
   SorobanRPC failed 2.5 times as often and had 30 bad days against 11. The server's calm 43 h
   show the two equally fast; alone they would not change the order. Gateway.fm has bad spells
   too, the worst from Oct 31 to Nov 2 with up to 24.1% failed, on other days than SorobanRPC's.
   So a keyed provider (0038) is not needed for the hangs: when one is bad, the next answers.
2. **Ankr is not first** though it fails least: every `getLatestLedger` takes about 0.9 s longer.
   It is not second either: after a failover calls stay on the second provider, today for at least
   a minute.

### Emerged

3. **Lightsail stays out.** Its bad days are SorobanRPC's (daily failures correlate at 0.92), so it
   is no fallback for it.
4. **The off-server balance check takes its RPC from the list** (owner, 2026-12-30). It had a
   copy of the first URL in `infra/envs/production.json`, from when the list was a secret on the
   server. It follows a new order only at the Watch stack's next deploy, by hand, apart from the
   facilitator's.
5. **The second criterion was reworded.** It asked for the order to follow the server's
   measurement, whose hours were too calm to judge a provider's failures.

**Gateway.fm's limit** is 30 requests a second for one IP: of 40 sent at once, 8 got a 429. A read
then goes to the next provider at once; a send is repeated there about a ledger later.

## Implementation Notes

- `deploy/pubnet/rpc-urls.pubnet`: Gateway.fm and SorobanRPC swapped.
- `infra/src/lib/stacks/watch-stack.ts` reads the first URL of each network's list;
  `watch.rpcUrls` is gone from `infra/envs/production.json` and `infra/src/lib/config.ts`.
- Neither is deployed yet. The facilitator takes the order at its next promotion and restart, the
  balance check at the Watch stack's next deploy.

**Modified tests,** all on purpose, because the copy they checked is gone: five cases of
`watch.rpcUrls` removed from `infra/test/config.test.ts`; `infra/test/watch-stack.test.ts` takes
the expected URL from the list; one exception removed from `deploy/test/parity.test.ts`.

## Issues Encountered

- **The server's 43 h were calm:** no provider hung often enough to judge its failures, so those
  come from the outside benchmark.

## Implementation Plan

1. Measure the three providers from the server, `getLatestLedger`, `getHealth` and
   `getLedgerEntries`, at the facilitator's own rate and long enough to catch the hangs (a day at
   the current rate).
2. Choose the order from the result. If none is good enough, that is the input 0038 needs for a
   keyed provider.
3. Change `deploy/pubnet/rpc-urls.pubnet`, deploy, and count `rpc_failover` for a week.

## Acceptance Criteria

- [x] Each provider's share of reads over 5 s and over 10 s, measured from the server, is recorded
      here.
- [x] The list's order follows the measurements above, the outside one for how often a provider
      fails and the server's for its speed.
- [ ] Not done: the owner closed the task before the deploy (2026-12-30), and no task carries the
      check. What it asked for: seven days after the deploy,
      mainnet's `rpc_failover` count per day is recorded next to the table above, with
      OpenChainBench's failures of Gateway.fm and SorobanRPC for the same days. If #422 is deployed
      by then, the count is not comparable with the table: it also counts a slow provider, and calls
      do not return. The outside numbers judge the order: if Gateway.fm failed more than SorobanRPC,
      the order is decided again.

## Notes

- Whether the alarm should also count short, repeated episodes is a separate decision; raise it
  only if the new order does not end them.
