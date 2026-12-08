---
id: "0176"
title: "Keep the accepted tokens' contract instances alive outside settlements"
type: FEATURE
status: active
owner: okarcz
milestone: 3
related_adr: ["0007", "0010"]
related_tasks: ["0015", "0035", "0025", "0024", "0109", "0139"]
tags: [facilitator, upto, fees, mainnet, priority-medium, effort-medium, payments]
links: []
history:
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Split from 0015: the keeper doesn't depend on the upto spec upstream (#3781) and helps exact
      too, so it can be built before 0015 starts.
  - date: "2026-12-08"
    status: active
    who: okarcz
    note: Started.
---

# Keep the accepted tokens' contract instances alive outside settlements

## Summary

Before a token's contract instance gets close to archival, extend its TTL in a separate
transaction, so a payment's settlement never carries that rent. This applies to every token in
`/supported`, and to the UptoProxy instance once `upto` is listed. 0015 needs it before `upto`
settlements fit their fee ceiling, but `exact` gains from it too, because an `exact` transfer
can also extend the token's instance.

## Context

- Measured in 0035 (testnet report, "The stacked worst case, measured"): an `upto` settlement in
  which the SAC extends its own instance (+54,689 ledgers) and the proxy extends itself (+720)
  cost 330,032 stroops, over the default 250,000 `maxFeeStroops`. A SAC instance close to expiry
  can push it to about 480,000. 0015 needs both a higher `upto` ceiling and this keeper. The
  ceiling goes in 0015; the keeper is this task.
- The UptoProxy already extends its own instance and WASM (0035), and 0109 alarms on its TTL.
  This task adds the token instances, which nobody extends today except a settlement that happens
  to touch them.
- Spend budgets and breakers (0024) and the channel lease (0025) are in place: the keeper's fees
  count against the budgets, and only the process that holds the lease runs it.

## Implementation

- A periodic job in the facilitator. For every asset in `/supported` on the network, read the
  token contract's instance TTL. When it falls under a threshold, submit an `ExtendFootprintTTL`
  for the instance.
- Pick the threshold and the extension so that a settlement never has to extend the instance,
  and record why. The extension is sized like the SAC's own (about 54,689 ledgers on testnet);
  the threshold should leave at least a day of margin over the job's interval.
- Pay from the fee account through the budgets (0024), only while the process holds the lease
  (0025). A failed or skipped run is retried on the next interval, never in a tight loop.
- Log each extension (asset, old and new live-until ledger, fee) and expose a metric, so 0139
  can alarm when an accepted token's instance gets near its threshold and the job hasn't
  extended it.
- Leave the UptoProxy to its own extension (0035) for now. Add it here only if that turns out to
  be simpler than keeping two mechanisms; note the choice.

## Acceptance Criteria

- [ ] For every asset in `/supported`, the job extends the token's instance once its TTL is under
      the threshold, and leaves it alone otherwise
- [ ] The keeper's fees go through the spend budgets, and the keeper runs only in the process
      that holds the lease
- [ ] On testnet, a token instance brought under the threshold is extended by the job, and an
      `exact` settlement after that carries no instance rent (fee checked against one before)
- [ ] A metric or log line lets 0139 alarm on an instance the keeper failed to extend
