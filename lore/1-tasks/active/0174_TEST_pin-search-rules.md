---
id: "0174"
title: "Pin each Bazaar search rule with a test that fails when the rule changes"
type: TEST
status: active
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
the source. In every run the new test failed and no other test in its file did.

| Rule | Test | Source change made | New test |
|---|---|---|---|
| 1 | `search.test.ts` › "answers 400 naming query to a query over 2,000 characters, and serves one of 2,000" | `MAX_QUERY_LENGTH` 2,000 → 3,000 and → 1,999 | fails |
| 2 | `search.test.ts` › "answers 400 naming cursor to a cursor over 4,096 characters, and serves one of 4,096" | `MAX_CURSOR_LENGTH` 4,096 → 8,192 and → 4,000 | fails |
| 3 | `port-contracts.ts` › "weighs a word in the name 1.0, in tags 0.67, in the description 0.5, in the parameters 0.33" | words SQL weights → `{0.1,0.2,0.4,1.0}` and → `{0.3,0.5,0.7,1.0}` | fails |
| 3 | `port-contracts.ts` › fused › "ranks by words a word in the name above tags, then description, then parameters" | fused SQL weights reversed | fails |
| 4 | `port-contracts.ts` › fused › "counts only success settlements: …" | fused SQL `s.state = 'success'` removed | fails |
| 5 | `curation.test.ts` › "checks again 6 hours after a finished check, not 1 ms before" | `CURATION_RECHECK_MS` 6 h → 12 h and → 3 h | fails |
| 6 | `curation.test.ts` › "reads a file of 100 KiB as a proof, and fails on one of 100 KiB and 1 byte" | `STELLAR_TOML_BYTES` → 200 KiB and → 100 KiB − 1 | fails |
| 7 | `curation-store.test.ts` › "refuses a negative checkedAt in the database, and keeps 0" | `CHECK (checked_at >= 0)` removed from the migration | fails |
| 8 | `discovery.test.ts` › "answers 400 naming offset to an offset over 1,000,000, and serves an offset of 1,000,000" | `MAX_OFFSET` → 5,000,000 and → 999,999 | fails |
| 9 | `port-contracts.ts` › curated › "gives the bonus to a listing on a free shared host, as to any other" | curated check excludes `*.vercel.app` | fails |
| 10 | `packages/config/test/search-model.test.ts` › "is granite-embedding-30m-english at its pinned revision" | revision and repository name changed | fails |
| 11 | `curation.test.ts` › "is false on a subdomain of the home_domain: only the host itself is proved" | `provesPayTo` accepts subdomains | fails |

Suites: facilitator 1,593 → 1,604 passed (3 skipped); `packages/config` 2 → 3. eslint, prettier and
`tsc --noEmit` pass on the touched files.

## Design Decisions

### From Plan

1. **One assertion per rule, with the rule's value written in the test**, in the file that already
   covers the behaviour, following `search-slow.test.ts`.

### Emerged

2. **The fused ranking's copy of the words weights is pinned by field order only.** In the fused
   score the weights act only through the order of matches by words, so weights in the same order
   (`{0.1,0.2,0.4,1.0}`) give the same results and no test can tell them apart; a reversed order fails.
3. **The over-limit cursor is 4,098 characters**, because base64url has no length of 4,097.
