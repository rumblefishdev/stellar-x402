---
id: "0193"
title: "upto settle follow-ups from the review of #391"
type: FEATURE
status: backlog
related_adr: ["0017"]
related_tasks: ["0015", "0146"]
tags: [upto, payments, priority-medium, effort-medium]
links: []
history:
  - date: "2026-12-16"
    status: backlog
    who: okarcz
    note: >
      Spawned from 0015 ("Decisions (review of #391)" 7): the follow-ups Adam listed in his review
      of #391, kept out of that PR.
---

# upto settle follow-ups from the review of #391

## Summary

Adam's review of #391 (0015 slice 3, self-managed `upto` at `/settle`) listed points that aren't
for that PR. Each is small; together they decide how `upto` failures are blamed and answered, and
what `upto` leaves in the store, before mainnet.

## Context

#391 fixed the review's blocking points (0015, "Decisions (review of #391)" 1–6). The one about
facilitator-delegated `upto` at `/verify` and `/settle` is done by slice 4 (#393). The rest:

## Implementation

- **Attribution** (`spend/attribution.ts:30-57`): any `sceAuth` failure that isn't
  `ExistingValue`, and the proxy's `Expired`, are blamed on the client, though the seller or the
  proxy may have caused them. Three in an hour open the client's payer breaker for every seller.
  Decide who each `upto` on-chain failure counts against.
- **A `C…` client's codes:** a bad seller signature or a used seller nonce gets the client's codes,
  since `sellerAtFault` is set only for a `G…` client. Decide with 0146, which decides `C…`
  clients.
- **An allowance with fewer than 2 ledgers left** is refused as the seller's
  `receiver_authorization`, which the seller can't fix: answer it as the client's expiry.
- **Zero-amount records are kept for good,** with no quota and no spend check. Decide before
  mainnet whether they count against a quota and when they can be pruned.
- **Another amount after a failure that sent nothing** gets `nonce_used` for good. That follows
  0015 slice 3 decision 10 (one payment is the client's entry and the actual amount); state it in
  the README's `upto` section.
- **Coverage:**
  - a unit test for the pool's `SimulationError` under `upto`, and for its
    `nonce_consumed_elsewhere` upgrade;
  - the two `upto` `nonce_used` tests pin their advice (`none`), not only `toMatchObject`;
  - a reopen test whose two entries have different expiries, showing validity follows the
    client's.

## Acceptance Criteria

- [ ] Each `upto` on-chain failure counts against the party that caused it, with tests
- [ ] A `C…` client's seller-side failures get the seller's codes, or 0146 records why not
- [ ] An allowance too close to expiry is answered as the client's
- [ ] A decision on zero-amount records (quota, pruning) is recorded
- [ ] The README states that another amount after a nothing-sent failure is `nonce_used`
- [ ] The three coverage gaps have tests
