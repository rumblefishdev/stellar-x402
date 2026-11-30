---
id: "0135"
title: "Labelled query set and nDCG@10 run for the Bazaar search"
type: FEATURE
status: completed
owner: karolkow
milestone: 2
related_adr: ["0008", "0014"]
related_tasks: ["0120", "0134", "0132"]
tags: [bazaar, search, evaluation, priority-high, effort-medium, discovery]
links:
  - ../../../docs/scf/milestone-1-evidence.md
history:
  - date: "2026-11-12"
    status: backlog
    who: okarcz
    note: >
      Created with okarcz from the Milestone 2 plan. The Panel Review response (§4) promises this
      evaluation; no task held it.
  - date: "2026-11-23"
    status: active
    who: karolkow
    note: >
      Started.
  - date: "2026-11-30"
    status: completed
    who: karolkow
    note: >
      nDCG@10 0.819 (linear gain), 0.890 (exponential) over the 50 queries, above 0.75; the set in
      PR #221, the run in PR #280. Five criteria checked; the curation bonus run moved to Future
      Work.
---

# Labelled query set and nDCG@10 run for the Bazaar search

## Summary

As the team shipping ranked search (0120), we want a fixed, human-labelled query set and a script
that scores the ranking against it, so we can show the ranking is good enough before it replaces
curated order.

## Context

- The Panel Review response (§4) commits to:
  - the metric nDCG@10;
  - 50 natural-language queries against a seeded catalog of 25 test resources, HTTP endpoints and
    MCP tools mixed;
  - every query-result pair graded 0–3 by the team **before** any ranking code is evaluated
    against it;
  - a threshold of nDCG@10 ≥ 0.75 before the ranking ships beyond curation-only mode; below it,
    curated order is used;
  - a re-run at every milestone boundary, then monthly for 6 months after launch.
- The M1 evidence says the evaluation starts with the ranking it measures.
- ADR 0014 (task 0134) sets the ranking's starting weights on a separate set of 3,000 real
  listings and 40 queries; any tuning stays on that kind of set, so this set only scores.

## Implementation Plan

- Seed data: 25 test resources as catalog entries, committed.
- 50 queries and their grades, committed before the ranking of 0120 is run against them; the
  commit order is the proof.
- A script that loads the seed, runs each query through `/discovery/search` and prints nDCG@10
  per query and overall.
- The result for the Tranche #2 boundary, recorded for 0132.

## Acceptance Criteria

- [x] 25 seeded resources (HTTP and MCP) and 50 queries with 0–3 grades are in the repo
- [x] Given the repo history, when it is read, then the grades were committed before the ranking
      was first scored against them
- [x] Given a running facilitator with the seed, when the script runs, then it prints nDCG@10 per
      query and overall, with one command
- [x] The Tranche #2 result is recorded with the commit of the query set and of the ranking
- [x] Given a result under 0.75, when search ships, then it uses curated order, and the task says so —
      not triggered: 0.819

## Tranche #2 result (2026-11-30)

nDCG@10 is **0.819** over the 50 queries, with linear gain as 0134 scores it; with exponential
gain it is 0.890. The threshold is 0.75.

| Class | Queries | Linear | Exponential |
| --- | --- | --- | --- |
| keyword | 10 | 0.823 | 0.905 |
| paraphrase | 10 | 0.768 | 0.874 |
| typo | 8 | 0.756 | 0.816 |
| long | 10 | 0.839 | 0.912 |
| mcp | 6 | 0.894 | 0.947 |
| broad | 6 | 0.873 | 0.897 |

- The best-graded listing is first in 49 of the 50 queries; q24 ("tokn rugpul scaner", three
  typos) returns nothing.
- Set: grades, queries and resources in e3a0ee66, the 25 listings in 8fdfca72. Ranking: develop
  at 779d775f. Script: 0746c50a; its per-query report is
  `apps/facilitator/test/live/results/search-eval.json`.
- Command, with the compose database up and the search model built (the script's header):
  `cd apps/facilitator && npx tsx test/live/search-eval.ts`.
- The same ranking scored 0.724 on 0134's 40 queries over 3,000 real listings (ADR 0014): real
  sellers' listings, many alike, against 25 written for this set.

## Future Work

- Before mainnet, the same run with and without 0070's curation bonus (a proof counts as 3 paying
  wallets in q), so a fall in nDCG@10 from the bonus is seen. §4 asks for no such run.
- §4's re-runs: at the Tranche #3 sign-off, then monthly for 6 months after launch, with
  `test/live/search-eval.ts` on this set.

## Design Decisions

### From Plan

1. **Exactly the §4 promise**: 25 test resources (15 HTTP, 10 MCP), 50 queries, every pair graded
   0–3 before the ranking was scored, a threshold of nDCG@10 ≥ 0.75.
2. **Synthetic resources and queries**: written for this set on `*.example` hosts; a run on the
   real catalog comes after the promise.
3. **The result names its commits**: the set, the 25 listings, the ranking and the script.

### Emerged

4. **The listings are a reviewed data file**: each graded record rewritten word for word in the
   listing shape search reads (a parameter name becomes an input field, the text after its dash
   that field's description; one network and `payTo` for all). A test checks search reads the
   record's words field by field, and the URL.
5. **Loaded straight into an empty local catalog**: the script writes the listings with the store
   write the seed ends with, then asks the real `/discovery/search` with the real model. The seed
   refuses local sellers, and the testnet catalog would show 25 made-up listings to real agents.
6. **Linear gain is the main number**, as 0134 scores it; the exponential one is printed beside it.
7. **Grouped parameter names share their description** (`from`, `to` — ISO dates): each field gets
   it, as a seller's schema would.
8. **The curation bonus run is Future Work**: §4 asks for no such run.
9. **The run calls the model with the deployed 2 s deadline** and fails on `partialResults: true`
   or on a result outside the 25 listings.

## Issues Encountered

- **A flaky settle test on Node 24** (`settle.test.ts`, "reopens once when the identical payload
  comes back twice at the same time") failed once on PR #280, which touches no `src`; a rerun
  passed.
- **Prettier reformatted `listings.json`** after the first run; the JSON is the same and a rerun
  printed the same output.
