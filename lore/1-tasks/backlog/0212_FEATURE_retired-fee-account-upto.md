---
id: "0212"
title: "Keep signing delegated upto for a retired fee account for one window"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0013", "0015", "0017"]
related_tasks: ["0015", "0034", "0099", "0133"]
tags: [facilitator, upto, signer, keys, mainnet, priority-medium, effort-medium, payments]
links:
  - ../../../docs/adr/0017-facilitator-upto-authorization.md
history:
  - date: "2026-12-23"
    status: backlog
    who: okarcz
    note: "Spawned from 0015 (slice 4 decision 9): ADR 0017 decision 6 is accepted but not built, and delegated upto must not run on mainnet without it."
---

# Keep signing delegated upto for a retired fee account for one window

## Summary

After a planned change of the fee account, the facilitator must keep accepting and signing
facilitator-delegated `upto` payments bound to the old account until they have all expired, a day at
most (ADR 0017 decision 6). Today it signs only for its current fee account, so such a change leaves
those payments unpaid after their sellers have served. **Needed before facilitator-delegated `upto`
runs on mainnet.**

## Context

- A client signs the receiver authorizer's address into its payment. In facilitator-delegated mode
  that address is the fee account, so a payment signed before the change can settle only with the
  old account's key.
- The `upto` spec makes this a MUST ("Receiver Authorizer Modes"): a facilitator that rotates its
  receiver authorizer keeps treating the retired one as its own until every authorization bound to
  it has expired.
- Until this is built, the fee account must not be changed for a planned reason while delegated
  `upto` runs (0015 slice 4 decision 9; `docs/runbook.md`, "Lost access to the facilitator's
  accounts").
- A change after a key theft stays one step and loses the open delegated payments (ADR 0013,
  ADR 0017). This task doesn't change that.

What the code has today:

- `receiverAuthorizers` is already a list in the checks and the settler (`verify-upto.ts`,
  `settle.ts`), but `buildUptoChecks` in `main.ts` puts only the current fee account in it.
- The OpenBao signer holds one address, one Transit key and one version, and its `signAuthEntry`
  refuses an entry for any other address (`openbao-signer.ts`).
- The enforcing simulation of a delegated payment is sourced from the fee account, whose
  source-account entry stands for the receiver's authorization. For a retired account it must be
  sourced from that account, which therefore has to exist until its window ends.
- An address that isn't in the list is judged as self-managed. So once the old account is off the
  list, a payment bound to it can pass `/verify` if the account still exists, and then fail at
  `/settle` (code review of 0015's `/supported` slice).

## Decide before building

1. **How the retired account is configured:** its address, its Transit key's name and version, and
   when its window ends.
2. **What a payment signed late in the window gets.** One that outlives the window can't be
   settled after it. The likely rule is that `/verify` refuses a payment bound to the retired
   account whose allowance ends after the window does.
3. **When the window starts.** A seller's server reads `/supported` when it starts, so it offers the
   old account until it restarts. Either the window counts from when the sellers have restarted, or
   their later payments are refused.
4. **What `/verify` answers for the retired account after its window:** a clear refusal, instead of
   judging the payment as self-managed.

## Implementation

- Config for one retired receiver authorizer, refused at start when only part of it is set.
- `/verify` and `/settle` treat a payment bound to it as facilitator-delegated within its window: the
  owner check, the simulation from that account, and the reopen after a missed bound.
- The signer signs that account's `settle_upto` entry with that account's own key, after the same
  shape check, and nothing else with it: no transaction and no fee bump.
- `/supported` lists only the current fee account.
- The runbook gets the planned change in two steps: the new account first, then, one window later,
  the merge of the old one. OpenBao's policy allows both keys until then.

## Acceptance Criteria

- [ ] The four points above are recorded before the code that depends on them
- [ ] Within the window, a delegated payment bound to the retired account verifies and settles,
      signed with that account's key; tests cover it, a reopen after a missed bound included
- [ ] The retired account's key signs nothing but that `settle_upto` entry; a test shows a
      transaction and an entry of another shape refused
- [ ] After the window, `/verify` refuses a payment bound to the retired account, before the seller
      serves
- [ ] `/supported` never lists the retired account
- [ ] A testnet run changes the fee account with a delegated payment open, and that payment settles
- [ ] The runbook has the two-step planned change, and its warning against one while delegated
      `upto` runs is gone
