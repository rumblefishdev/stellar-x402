---
id: "0174"
title: "Let the deploy tests pass on main, where the deploy workflows are stubs"
type: BUG
status: completed
owner: okarcz
related_adr: []
related_tasks: ["0106", "0132"]
tags: [ci, deploy, release, effort-small, priority-high, platform]
links:
  - https://github.com/rumblefishdev/stellar-x402/pull/323
  - https://github.com/rumblefishdev/stellar-x402/pull/126
history:
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      Created and activated: the release of Milestone 2 to main (#323) fails CI in
      deploy/test/portal.test.ts, which reads the deploy workflows that main keeps as stubs.
  - date: "2026-12-07"
    status: completed
    who: okarcz
    note: >
      PR #325 (Stan approved) rebase-merged to develop as 7ede6d30. develop merged into
      release/tranche-2; #323's CI 8/8 green on fd906d2a with both stubs, and #323 merged to main
      as c478605b. Deploy tests: 225 passed, 2 skipped on develop; 31 passed, 4 skipped on the
      stubs; a stub with another name or input fails 2.
---

# Let the deploy tests pass on main, where the deploy workflows are stubs

## Summary

As the team releasing `develop` to `main` at each tranche, we want CI on `main` to pass, so the
default branch a reviewer opens shows green checks, while the deploy tests keep guarding the real
workflows on `develop`.

## Context

- `main` keeps a stub of `deploy-production.yml` (#126): GitHub offers Run workflow only for a
  workflow on the default branch, and a run from `main` must fail and name `deploy/production`.
  The runbook's portal setup (step 9) asks for the same stub of `deploy-portal-production.yml`,
  which 0106 left to do. The release branch of #323 adds it.
- 0106 added `deploy/test/portal.test.ts` on 2026-11-19, after Milestone 1's release (#176). Four
  of its tests read both workflow files and check their content: the image, `paths` and
  `paths-ignore`, the environment, the queue and the host key. On `main` they read the stubs and
  fail, on Node 22 and 24 (#323's first CI run, 2026-12-07). Without the portal stub, the
  facilitator's alone still fails two of them.
- `main` is not protected, so red CI would not block the merge, but it would show on the default
  branch, the one SCF's reviewers open.

## Decisions (okarcz, 2026-12-07)

1. **A stub is recognised by its message**, "Run this from deploy/production", which no real
   workflow contains. The result depends on the file only, not on the branch or the CI's
   environment.
2. **On a stub, the content checks are skipped, and the stub's shape is checked instead:** the
   same `name` and `digest` input as the real file, which the Run workflow form and `gh workflow
   run -f` read from `main`, and a step that fails and names the ref.
3. **No guard against a real file made to look like a stub.** It would take pasting the stub's
   exact message, and review of the pull request would see it.

## Implementation Plan

- `deploy/test/portal.test.ts`: an `isStub` check; the content tests skip when either workflow is
  a stub; the playbook test's one workflow assertion moves to a test of its own, so the rest runs
  on `main` too.
- New tests that run on every branch: each workflow has its `name` and the `digest` input. A test
  that runs on a stub only: it ends with `exit 1` and names `deploy/production`.
- After the merge to `develop`: merge `develop` into `release/tranche-2` again, and #323's CI runs
  on it.

## Acceptance Criteria

- [x] Given `develop`'s real workflows, when `pnpm test` runs, then every content check runs and
      passes, and the new name and input checks pass (deploy: 225 passed, 2 skipped, the two
      stub-only tests)
- [x] Given `main`'s stubs (the release branch), when CI runs, then the content checks are
      skipped, the stub checks pass, and CI is green (locally: 31 passed, 4 skipped; #323's CI on
      `fd906d2a`: 8 of 8 green)
- [x] Given a stub whose `name` or `digest` input differs from the real file's, when the tests
      run, then they fail (a stub renamed to "Deploy portal prod" and one with `image:` for
      `digest:`: 2 failed)

## Implementation Notes

- `deploy/test/portal.test.ts` only (#325): `isStub` and `STUBS`; `test.skipIf(STUBS)` on the
  three workflow tests and on the playbook's key-file assertion, now a test of its own;
  `describe.each` over both workflows for the name and `digest` input, and `test.runIf(isStub)`
  for the stub's `exit 1` and ref.

## Design Decisions

### From Plan

1. **Recognised by the stub's message**, content tests skip, the stub's shape is checked, no
   guard against a real file made to look like a stub (Decisions above).

### Emerged

2. **The name and input checks run on the real files too**, so a rename on `develop` fails before
   a release leaves `main`'s stub behind.
3. **One condition for both files**: the workflow tests compare the two with each other, so a
   single stub makes them meaningless.
4. **On `main`, "build the image" no longer checks `repo=` in `x402-app-deploy`** either; the
   script is the same as on `develop`, where the check runs.

## Issues Encountered

- **Found by the release, not on `develop`**: #323 was the first release to `main` since 0106 added
  these tests, so nothing had read them against the stubs before.
- **ID clash**: Karol's #326 (`0174_TEST_pin-search-rules`, opened 12:48) took the same ID before
  this task reached `develop` (13:00); one of the two takes a new ID.

