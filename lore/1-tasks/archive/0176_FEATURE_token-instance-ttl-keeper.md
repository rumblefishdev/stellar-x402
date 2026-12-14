---
id: "0176"
title: "Keep the accepted tokens' contract instances alive outside settlements"
type: FEATURE
status: completed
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
  - date: "2026-12-08"
    status: active
    who: okarcz
    note: >
      Not built: USDC's instance is prepaid for 134 days on mainnet and 180 on testnet, anyone's
      transfer tops it up, and 0035's case was a bench token. 0015 and the docs no longer depend on
      a keeper.
  - date: "2026-12-09"
    status: completed
    who: okarcz
    note: >
      PR #337 merged after Stan's review: no keeper for any token, no gauge on USDC's instance, a
      quiet UptoProxy's rent paid by hand with `stellar contract extend` when 0109's alarm fires.
      0015 and 0173 wait on 0109 before upto opens. Text only, no code or tests changed.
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

## Outcome (2026-12-08): not built

Measured before building, the keeper has nothing to do, and on mainnet it would pay USDC's rent
for everyone.

- **The SAC's own rule** (`soroban-env-host` 28.0.2, `stellar_asset_contract/storage_types.rs`):
  every transfer extends the instance to 7 days (120,960 ledgers) once it has under 6 days
  (103,680) left. Anyone's transfer pays it, not only ours.
- **USDC's instance today**, read from public RPCs at ledgers 65,889,127 (mainnet) and 6,142,647
  (testnet): 2,324,662 ledgers left on mainnet (134.5 days), 3,108,413 on testnet (179.9 days),
  close to the network's maximum of about 180 days. Someone else prepaid it, about 45 days ago on
  mainnet and a few hours before the read on testnet. The 6-day rule can't fire for months on
  either network.
- **0035's 330,032-stroop case was not USDC.** It used the 0006 bench SAC (`CCH46PUS…`), whose
  instance had 3.84 days left (testnet report, "The stacked worst case, measured"). The same
  report found USDC's testnet instance with 120 days left.

## Design Decisions

1. **No keeper** (okarcz): USDC is the busiest stablecoin on the network, so its daily top-up,
   when it comes, almost always lands on someone else's transfer, and a keeper would pay its rent
   for the whole network. On the rare settlement that pays it, 0015's higher `upto` ceiling
   (about 500,000 stroops) absorbs it: 0133 puts the worst stacked settlement at mainnet's rent
   rate at about 123,000.
2. **No gauge or alarm on USDC's instance** (okarcz): a low TTL fixes itself through anyone's
   contract transfer.
3. **No keeper for any token** (okarcz, after Stan's review on #337): the known assets don't
   control acceptance (`exact` settles any SEP-41 token), so a quiet token's instance rent already
   lands on our settlements, bounded by the fee ceiling and the spend budgets. Reopen this task if
   one token's rent shows up often.
4. **The UptoProxy keeps extending itself** (0035): its rent is capped at 720 ledgers a call and
   stays under the fee ceiling on its own. That keeps pace only with about one `upto` settlement
   an hour; in a quieter stretch its rent is paid by hand with `stellar contract extend` on the
   live proxy's instance and code when 0109's alarm fires (okarcz, recorded in 0109).

## Acceptance Criteria

Not needed: the measurement above shows there is nothing to extend (decisions 1-2).

- [ ] For every asset in `/supported`, the job extends the token's instance once its TTL is under
      the threshold, and leaves it alone otherwise (not needed)
- [ ] The keeper's fees go through the spend budgets, and the keeper runs only in the process
      that holds the lease (not needed)
- [ ] On testnet, a token instance brought under the threshold is extended by the job, and an
      `exact` settlement after that carries no instance rent (fee checked against one before)
      (not needed)
- [ ] A metric or log line lets 0139 alarm on an instance the keeper failed to extend (not needed,
      decision 2)
