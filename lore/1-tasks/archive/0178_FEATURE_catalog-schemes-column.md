---
id: "0178"
title: "Store each catalog entry's schemes, so the scheme filter works once upto is cataloged"
type: FEATURE
status: completed
owner: akot
milestone: 3
related_adr: ["0008", "0012"]
related_tasks: ["0015", "0032"]
tags: [facilitator, bazaar, discovery, upto, priority-low, effort-small]
links: []
history:
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Split from 0015: the column and the filter don't depend on the upto spec upstream (#3781),
      and can land before upto is cataloged.
  - date: "2026-12-21"
    status: active
    who: akot
    note: >
      Started: with 0109 it is what keeps `/supported` from listing `upto`, and so 0187 from
      publishing the crate. Discovery's code is Karol's, so the change is agreed with him first.
  - date: "2026-12-23"
    status: completed
    who: akot
    note: >
      PR #410 merged on 2026-12-21; goes to testnet with the fourteenth deploy (#426). All three
      criteria met. Migration 0024_catalog_schemes; catalog upto settlements left to 0200.
---

# Store each catalog entry's schemes, so the scheme filter works once upto is cataloged

## Summary

`/discovery/resources` and the catalog search answer the `scheme` filter with a shortcut: `exact`
matches every entry, any other scheme matches none. That's only right while `exact` is the only
scheme the facilitator settles. Store the schemes each entry accepts and filter on them, so that
once 0015 lists `upto`, a `scheme=upto` query finds the entries that accept it.

## Context

- From 0032 and the PR #50 discussion, carried in 0015 until now. The shortcut is
  `CATALOGED_SCHEMES` in `apps/facilitator/src/http/discovery.ts`, also used by
  `http/search.ts`.
- An upsert merges `accepts` by `scheme + network + asset` (`adapters/rules.ts`), so one entry can
  hold both `exact` and `upto`.
- `pnpm seed` lists a seller's `upto` offers too, while #391 keeps `upto` payments out of the catalog
  until this task. Mainnet's seeding of 2026-12-17 wrote none (1,553 listings, all `exact`), but a
  later run can.
- This touches the Discovery code, so agree with whoever owns it at the time before starting.

## Implementation

- Add a `schemes text[]` column with a GIN index, kept in step with `accepts[].scheme` on every
  upsert, like `extension_keys` (`adapters/postgres-catalog.ts`, `postgres-schema.ts`). Do the
  same in the in-memory store.
- Backfill the existing rows from their `accepts`.
- Filter on `schemes @> ARRAY[$scheme]` in both the resources list and the search, and remove
  the `CATALOGED_SCHEMES` shortcut. An unknown scheme then returns an empty page from the query
  itself.

## Acceptance Criteria

- [x] Every catalog row has `schemes` filled from its `accepts`, existing rows included
- [x] `scheme=exact` returns only entries that accept `exact`, and a test entry that accepts
      `upto` is found by `scheme=upto` in both the resources list and the search
- [x] `CATALOGED_SCHEMES` is gone, and the existing discovery and search tests pass

## Implementation Notes

- Migration `0024_catalog_schemes` (transactional): the SQL function `catalog_schemes(resource)`,
  the column `schemes text[] NOT NULL DEFAULT '{}'`, one `UPDATE` that fills it, the trigger
  `catalog_schemes` (`BEFORE INSERT OR UPDATE OF resource, schemes`) and a GIN index.
- `scheme` on `CatalogQuery` and `CatalogSearch`, and `schemes @> ARRAY[$n]` as the last parameter
  of `list` (count and page), the words search, the fused search and `waitingForVector`.
- The routes pass `scheme` with the other filters; their `empty` answer is for `extensions` only.
- Tests: the migration test (fill, the release before's insert and update, a direct write put back,
  column and index), 4 store contract cases, route cases with an entry offering `exact` and `upto`.
  Each of the 4 SQL conditions, removed by hand, fails a test. Hostile values: a scheme of random
  bytes past the GIN limit, before and after the migration (the test fails without the 256 cap);
  through both routes, SQL, array literals, LIKE wildcards, a homoglyph, 256 characters (an empty
  page), and 257 characters, a repeat, brackets and a NUL (400, before the store).
- Measured locally on the compose PostgreSQL 18 with ~6 KB listings, 2% with `upto`: the
  migration takes 83 ms at 1,553 entries (mainnet), about 450 ms at 10,000 (the schema's 500 ms
  line for an online migration) and 949 ms at 20,000. At 40,000 its fill fails the runner's 1 s
  statement timeout: the run rolls back whole, and the deploy stops with nothing changed. Under
  concurrent writes it ran 4–6× slower at 1,553 entries (357–555 ms), still within the group's
  1.5 s. `list` with `scheme=upto` counts on the GIN index: 2 ms at 40,000; `scheme=exact` 11 ms.

## Design Decisions

Planned by two planners on their own (BMAD's architect and GSD's planner), who agreed on 1–5;
6 was where they differed.

### From Plan

1. **The database fills `schemes`, by a trigger, not the upsert as with `extension_keys`.** A deploy
   migrates while the release before serves, and a rollback runs it on the migrated schema
   (`postgres-schema.ts`, expand/contract). Its writes name no `schemes`: with the upsert writing
   it, they would keep `{}` and drop out of `scheme=exact` until written again, which an unchanged
   listing never is. The schema's rule says a value computed from the row needs a trigger; 0020's
   `text_hash` is computed in the database for the same reason. The task text said the upsert.
   A column at all, rather than a filter on `resource->'accepts'`, because of the store's read
   rule (`postgres-catalog.ts`, `list`): the count and the page read narrow columns only. The
   filter on `accepts` gives the same answers, but the count for `scheme=exact` reads every listing
   whole, 194–267 ms at 20,000 listings of 36 KiB (karolko9's measurement, PR #410).
2. **One fill statement in a transactional migration**, not a generated column (it rewrites the
   table: about 5× longer) and not an online backfill (none allowed before 0080).
3. **A hit returns its whole `accepts`.** A filter picks entries and doesn't change them, upstream's
   spec says only "Filter by payment scheme", and `get` returns the stored listing. Scheme and
   network match on one offer anyway: every stored offer is to the key's network and `payTo`.
4. **`scheme=exact` is passed to the store**, unlike `extensions=bazaar`: an entry may offer
   `upto` alone. An unknown scheme is the store's empty answer, since a seller's 402 may name any.
5. **`waitingForVector` filters on the scheme too**, or `partialResults` would count listings the
   filter leaves out.

### Emerged

6. **`notCataloged` stays.** Its comment said to remove it with this task, but a zero-amount `upto`
   settles with no ledger, and the cataloger answers that with `internalError("no_ledger")`.
   Whether a payment that moved nothing may list is ADR 0008's question, so it went to 0200. BMAD
   would have removed it in a last commit; GSD kept it.
7. **The trigger fires on `UPDATE OF resource, schemes`**, not on every update: a write of `ledger`
   alone recomputes nothing, and a direct write of `schemes` is still put back (BMAD's `OF resource`
   with GSD's override).
8. **Only schemes of 1 to 256 characters are kept.** A seller's offer may name a scheme of any
   length (upstream's schema asks only for a non-empty string, and the listing cap is 36 KiB). A
   random one over about 2.7 KB failed the GIN index: the seller's listing, and the migration over
   a stored one, which would have stopped the deploy. A query's value is at most 256 characters, so
   no query could find a longer one anyway. Found by testing hostile listings after the plan.
9. **The task's text was stale in two places:** an upsert replaces `accepts` whole, merging
   nothing, and there is no in-memory store to change.

## Issues Encountered

- The tests failed at first with `PostgresPayToOwnerStore is not a constructor`: a stale `dist` of
  `@stellar-x402/api-keys`. Building the facilitator's dependencies fixed it; not a regression.
- `node dist/migrate.js` on a scratch schema applied 0024 over stored rows, a hostile one included.
  The built server didn't start there: its startup checks want the channel accounts on chain and
  OpenBao. The route tests start the same app on PostgreSQL without those checks.
- The migration is the schema's first trigger. Past about 10,000 entries its fill needs 0080's
  online runner.
- #397 also adds a migration numbered `0023`, and #407 one numbered `0024`: both merge after this
  one, so #407's became `0025_payto_challenges`.

## Future Work

- 0200: catalog `upto` settlements, once a zero-amount `upto` has a way to list.
