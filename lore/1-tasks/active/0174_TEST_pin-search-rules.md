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

- [ ] Each of the 11 rules has a test whose title states the rule and whose assertion holds its value as a literal
- [ ] Each new test fails when its rule's value or condition is changed in the source (checked by hand per rule, recorded in Implementation Notes)
- [ ] No source file changes; `pnpm test` green
