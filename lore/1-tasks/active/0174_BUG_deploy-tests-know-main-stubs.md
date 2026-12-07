---
id: "0174"
title: "Let the deploy tests pass on main, where the deploy workflows are stubs"
type: BUG
status: active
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
- [ ] Given `main`'s stubs (the release branch), when CI runs, then the content checks are
      skipped, the stub checks pass, and CI is green (locally, with the release branch's stubs in
      place: 31 passed, 4 skipped; CI on #323 still to run)
- [x] Given a stub whose `name` or `digest` input differs from the real file's, when the tests
      run, then they fail (a stub renamed to "Deploy portal prod" and one with `image:` for
      `digest:`: 2 failed)
