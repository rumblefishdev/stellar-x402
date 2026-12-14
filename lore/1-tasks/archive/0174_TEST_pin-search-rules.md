---
id: "0174"
title: "Pin each Bazaar search rule with a test that fails when the rule changes"
type: TEST
status: completed
milestone: 3
related_adr: ["0014"]
related_tasks: ["0120", "0154", "0070", "0032"]
tags: [bazaar, search, tests, priority-medium, effort-small]
links: []
history:
  - date: "2026-12-07"
    status: active
    who: karolkow
    note: >
      Seeded edits found search rules whose tests pass for any value: the tests import the
      constant they should pin, or no test exists. One PR of tests only.
  - date: "2026-12-07"
    status: completed
    who: karolkow
    note: >
      PR #326 merged. 11 search rules each fail a test when changed: query, cursor and offset
      caps, words weights in both rankings, success-only payer count, 6 h recheck, 100 KiB
      stellar.toml cap, non-negative checked_at, shared-host and subdomain curation in both
      rankings, the model id. Facilitator 1,593 → 1,603 tests (4 duplicate boundary tests merged).
---

# Pin each Bazaar search rule with a test that fails when the rule changes

## Summary

Changing some of search's rules today leaves every test green. Three constants were changed on a
throwaway copy of `develop` (curation recheck 6 h → 12 h, `stellar.toml` cap 100 KiB → 200 KiB,
list offset cap 1,000,000 → 5,000,000) and all 1,593 facilitator tests still passed. Seeded edits
to the query length cap, the cursor length cap, the words weights, the fused ranking's
success-only count and the curation table's `checked_at` check passed too. Each rule below gets a
test that writes the rule's value into the assertion, so a change of the rule fails the test and
its title names the rule.

## Context

The tests import the constant they cover (`"w".repeat(MAX_QUERY_LENGTH)`), so they follow any value.
The repo already pins two values the right way: `search-slow.test.ts` (`expect(SEARCH_SLOW_MS).toBe(1_000)`)
and `search-vectors.test.ts` (`expect(SEARCH_VECTORS_TICK_MS).toBe(30_000)`).

## Implementation

Tests only; no source file changes. One assertion per rule, in the test file that already covers it:

1. A `query` longer than 2,000 characters is 400 naming `query`; 2,000 is accepted (literal in the test).
2. A `cursor` longer than 4,096 characters is 400 naming `cursor`.
3. The words ranking weighs name, tags, description, parameters as 1.0 / 0.67 / 0.5 / 0.33.
4. The fused ranking counts only `success` settlements as paying wallets (today only the words ranking checks it).
5. Curation is rechecked after 6 h, not before.
6. A `stellar.toml` over 100 KiB is not read as a proof.
7. A negative `checked_at` is refused by the database.
8. `offset` above 1,000,000 is 400 on `/discovery/resources`.
9. A listing on a free shared host (Public Suffix List, e.g. `*.vercel.app`) gets the curation bonus.
10. The search model id is `ibm-granite/granite-embedding-30m-english` at its pinned revision.
11. A subdomain of the proven host does not count as the curated host.

## Acceptance Criteria

- [x] Each of the 11 rules has a test whose title states the rule and whose assertion holds its value as a literal
- [x] Each new test fails when its rule's value or condition is changed in the source (checked by hand per rule, recorded in Implementation Notes)
- [x] No source file changes; `pnpm test` green

## Implementation Notes

Each test was checked by changing its rule in the source, running the test file and restoring
the source. In every run the test named in the row failed. Where an older test already covered a
boundary through the constant, it now holds the literal and no second test was added.

| Rule | Test | Source change made | Test |
|---|---|---|---|
| 1 | `search.test.ts` › parseSearchQuery › "accepts a query of 2,000 characters, the longest" | `MAX_QUERY_LENGTH` 2,000 → 1,999 | fails |
| 1 | `search.test.ts` › parseSearchQuery › "refuses a query over 2,000 characters, naming the param"; route › "answers 400 naming the param, before the store" | `MAX_QUERY_LENGTH` 2,000 → 3,000 | both fail |
| 2 | `search.test.ts` › "answers 400 naming cursor to a cursor over 4,096 characters, and serves one of 4,096" | `MAX_CURSOR_LENGTH` 4,096 → 8,192 and → 4,000 | fails |
| 3 | `port-contracts.ts` › "weighs a word in the name 1.0, in tags 0.67, in the description 0.5, in the parameters 0.33" | words SQL weights → `{0.1,0.2,0.4,1.0}` and → `{0.3,0.5,0.7,1.0}` | fails |
| 3 | `port-contracts.ts` › fused › "ranks by words a word in tags, description and parameters (0.67 + 0.5 + 0.33) above one in the name (1.0)" | fused SQL weights → `{0.1,0.2,0.4,1.0}` | fails |
| 3 | `port-contracts.ts` › fused › "ranks by words a word in the name above tags, then description, then parameters" | fused SQL weights reversed | fails |
| 4 | `port-contracts.ts` › fused › "counts only success settlements: …" | fused SQL `s.state = 'success'` removed | fails |
| 5 | `curation.test.ts` › "does not check again within 6 hours of a finished check" | `CURATION_RECHECK_MS` 6 h → 3 h | fails |
| 5 | `curation.test.ts` › "checks again at exactly 6 hours" | `CURATION_RECHECK_MS` 6 h → 12 h | fails |
| 6 | `curation.test.ts` › "reads a file of 100 KiB as a proof, and fails on one of 100 KiB and 1 byte" | `STELLAR_TOML_BYTES` → 200 KiB and → 100 KiB − 1 | fails |
| 7 | `curation-store.test.ts` › "refuses a negative checkedAt in the database, and keeps 0" | `CHECK (checked_at >= 0)` removed from the migration | fails |
| 8 | `discovery.test.ts` › parseDiscoveryQuery › "accepts the deepest offset, 1,000,000" | `MAX_OFFSET` → 999,999 | fails |
| 8 | `discovery.test.ts` › parseDiscoveryQuery › "refuses an offset past the cap of 1,000,000, naming the param" | `MAX_OFFSET` → 5,000,000 | fails |
| 9 | `curation.test.ts` › "checks and curates a listing on a free shared host, as any other" | the check returns at once for a host ending in `.vercel.app` | fails |
| 9 | `port-contracts.ts` › curated › "gives the bonus to a listing on a free shared host, as to any other" (words and fused) | the curated check excludes `*.vercel.app`, in the words SQL alone and in the fused SQL alone | fails |
| 10 | `packages/config/test/search-model.test.ts` › "is granite-embedding-30m-english at its pinned revision" | revision and repository name changed | fails |
| 11 | `curation.test.ts` › "is false on a subdomain of the home_domain: only the host itself is proved" | `provesPayTo` accepts subdomains | fails |
| 11 | `port-contracts.ts` › curated › "gives no bonus to a subdomain of the proven host: the proof is for that host only" (words and fused) | a curation join also accepts `host LIKE '%.' \|\| k.host`, each of the four joins alone (the bonus and `curated`, words and fused) | fails |

The `curation.test.ts` shared-host test answers `seller.vercel.app` from the test seller on this
machine through a mock of `@stellar-x402/seller-fetch`; every other host is fetched as before.
Reversing the fused weights also fails the older "multiplies both terms, meaning's and words', by q",
which puts tags above the description.

Suites: facilitator 1,593 → 1,603 passed (3 skipped); `packages/config` 2 → 3. eslint,
prettier and `tsc --noEmit` pass on the touched files.

## Design Decisions

### From Plan

1. **Each rule's test asserts the behaviour at its boundary, with the value written as a literal**,
   in the file that already covers the behaviour; an older test of the same boundary takes the
   literal instead of a second test beside it. The search model id has no boundary, so its test
   pins the exported value as a literal, following `search-slow.test.ts`.

### Emerged

2. **The fused ranking's copy of the words weights is pinned by a pair of listings whose order by
   words depends on the summed field weights.** `ts_rank_cd` adds up the weights of every field a
   word is in: a word in tags, description and parameters scores 0.67 + 0.5 + 0.33 = 1.5 and ranks
   above one in the name alone (1.0); with `{0.1,0.2,0.4,1.0}`, in the same order, it scores 0.7 and
   ranks below. The field-order test stays, because the pair alone passes when the order is reversed.
3. **The over-limit cursor is 4,098 characters**, because base64url has no length of 4,097.
