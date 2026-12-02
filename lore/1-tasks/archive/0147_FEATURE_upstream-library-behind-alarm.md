---
id: "0147"
title: "Learn of a new @x402 release through a Dependabot pull request"
type: FEATURE
status: completed
owner: karolkow
milestone: 1
related_adr: []
related_tasks: ["0029", "0026", "0027", "0145"]
tags: [dependencies, upstream, priority-medium, effort-small, platform]
links:
  - ../../../docs/monitoring.md
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-11-16"
    status: active
    who: karolkow
    note: >
      Created after the #149 review: its upstream section reads four spec files, so a new
      @x402/stellar release with no spec change stays silent. On 2026-11-16 production ran 2.28.0
      while npm and develop had 2.31.0.
  - date: "2026-12-01"
    status: active
    who: karolkow
    note: >
      Scope changed: a weekly Dependabot pull request for the @x402 packages replaces the alarm.
      The alarm in #191 would have stayed in ALARM on 19 of the 20 days production has run, so it
      read as a standing to-do, not an incident. #191 closes unmerged.
  - date: "2026-12-02"
    status: completed
    who: karolkow
    note: >
      #296 merged: a Dependabot npm entry for @x402/* (one group, weekly, to develop) next to the
      docker entry from #291. AC 2 checked; AC 1 waits for the file to reach main with the next
      release from develop, since Dependabot reads it only from the default branch.
---

# Learn of a new @x402 release through a Dependabot pull request

## Summary

The facilitator verifies and settles through upstream's `@x402/stellar`. Nothing told the team when
upstream released a newer one. Dependabot now opens one pull request to `develop` at its first
weekly run 3 days or more after a release, raising every `@x402` package together. The pull
request tells a person a raise is due; the person finishes it. It starts once the file reaches
`main` with the next release.

## Context

- `upstream-changed` (#149, task 0029) compares four upstream spec files at the gate's pin with
  upstream main. A library release with no spec change leaves it at 0: 2.31.0 came out on
  2026-11-12 with the four files unchanged (measured 2026-11-16).
- AD-14 (`docs/architecture/m1-spine.md`) keeps every `@x402/*` package on one pinned minor,
  bumped on purpose (0145 moved them from `~2.28.0` to `~2.31.0`). It says how to bump, not how the
  team learns a bump is due.
- `@x402/stellar` had 19 releases from 2026-05-01 to 2026-11-16 (2.12.0 … 2.31.0, npm `time`);
  `@x402/core` and `@x402/extensions` were released with it, at 2.31.0 on 2026-11-16.
- A protocol upgrade the SDK can't read has its own early alarm, `protocol-upgrade-coming` (0027).
- Production's `/health` names its commit (`5d2e26ba` on 2026-11-16); `uptime.url` in
  `infra/envs/production.json` already holds that URL.

## Decisions so far

| # | What is done | From | vs the task | Who does the same (checked) | Code | Test |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | A Dependabot `npm` entry for `@x402/*` only, in one group, weekly, to `develop`: one pull request raises every `@x402` package in every workspace manifest and the lockfile, as AD-14 asks | the owner's decision, 2026-12-01 | changes it: the task built an alarm, and put a bot out of scope | no standard; upstream x402-foundation/x402 runs no dependency bot | `.github/dependabot.yml` | the first Dependabot pull request |
| 2 | No alarm: the one in #191 (production's version against npm's `latest`, daily) would have been in ALARM on 19 of production's first 20 days from 2026-11-04 (measured from the deploys and the npm release dates); `upstream-silent` stays as 0029 built it | the owner's decision, 2026-12-01 | changes it | no standard | none | none |
| 3 | The pull request is a notice for a person, not a finished raise: it raises only `@x402/*`, so CI stays red while a release needs a newer `@stellar/stellar-sdk` or AD-14's pinned versions change; the person finishes the raise on its branch | the owner's decision, 2026-12-02 | beyond it | no standard | `.github/dependabot.yml` (`allow`, `groups`) | none |
| 4 | The file reaches `main`, the default branch Dependabot reads it from, with the next release from `develop`, not by a pull request of its own; until then Dependabot opens nothing | the owner's decision, 2026-12-02 | beyond it | docs.github.com: the file must be in the default branch | none | none |
| 5 | No assignee: the pull request shows in the team's list | the owner's decision, 2026-12-02 | beyond it | no standard | none | none |

## Out of scope

- Other dependencies than `@x402/*`.
- Telling when a raise is merged but not deployed: that was the alarm's half, dropped with it.

## Acceptance Criteria

- [ ] (after the next release to `main`) Given the file on `main` and a new `@x402` release on npm, when Dependabot's weekly run sees it, then one pull request to `develop` raises every `@x402/*` package in every workspace `package.json`, and `pnpm-lock.yaml`, to the same `~X.Y.Z`; its CI may be red, since a person finishes the raise
- [x] Given this task's pull request merged, when #191 is read, then it is closed unmerged, and the `upstream` group keeps `upstream-changed` and `upstream-silent`

## Implementation Notes

- #296 adds one `npm` entry to `.github/dependabot.yml`: `directory: /` (the pnpm workspace root,
  9 manifests with `@x402/*` and the lockfile), `allow` and one `groups` entry for `@x402/*`.
- AC 2: #191 is closed; `infra/src/lib/alarms/upstream.ts` keeps `upstream-changed` and
  `upstream-silent`.

## Issues Encountered

- The repo's default branch is `main`, and Dependabot reads its file only from there. Neither this
  entry nor #291's docker entry runs until the next release from `develop` (row 4).
- `@x402/stellar` 2.32 and 2.33 need `@stellar/stellar-sdk` ^17.4.0, and
  `packages/signer-pool/test/xdr-fixture.test.ts` pins 16.x and 2.31 (AD-14), so a Dependabot pull
  request is red until a person finishes the raise (row 3).
