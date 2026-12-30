---
id: "0216"
title: "Move the services from Node 22 to Node 24"
type: FEATURE
status: backlog
related_adr: ["0011"]
related_tasks: ["0215", "0026"]
tags: [facilitator, deploy, security, priority-medium, effort-small, platform]
links:
  - https://github.com/nodejs/Release/blob/main/schedule.json
history:
  - date: "2026-12-28"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0215: Dependabot will propose only fixes within Node 22, and those end on
      2027-04-30.
  - date: "2026-12-30"
    status: backlog
    who: karolkow
    note: >
      Took over 0215's open criterion: Dependabot's first Node pull request raises all three
      Dockerfiles.
---

# Move the services from Node 22 to Node 24

## Summary

The facilitator, the router and the portal run on Node 22, which gets its last fixes on 2027-04-30.
Move them to Node 24, which gets fixes until 2028-04-30. **Do it by 2027-03-31**, so that a problem
found on testnet still leaves a month.

## Context

- After 2027-04-30 Dependabot (0215) stays silent about Node: it is told to skip new major versions,
  and Node 22 has no new fixes to propose. Nothing else warns us.
- Node 22 came with the repo's first commit (2026-09-29); no document gives a reason for it.
- CI has run every test on Node 22 and 24 since that commit.
- A trial on 2026-12-28, on arm64: the three images build on `node:24-slim`, and the search model in
  the facilitator's image answers a query with its 384 numbers. Not tried: the server's amd64, and a
  payment.
- `node:24-slim` is on Debian bookworm, as `node:22-slim` is; `node:26-slim` is on trixie.

## Implementation Plan

### Step 1: Raise the images

The base in `apps/facilitator/Dockerfile`, `apps/router/Dockerfile` and `apps/portal/Dockerfile`,
pinned by digest, and `.nvmrc`. The packages keep supporting Node 22 (`engines`), so CI keeps testing
both.

### Step 2: Check on testnet

The deploy restarts all three services and makes a test payment on testnet.

## Acceptance Criteria

- [ ] The three images run Node 24, and CI builds them for amd64
- [ ] A payment settles on testnet from the new image
- [ ] Dependabot proposes a newer `node:24-slim`
- [ ] (from 0215) Dependabot's first Node pull request, for 22 or 24, goes to `develop` and raises all
      three Dockerfiles at once. It can come only when `develop` is the default branch, or when
      `.github/dependabot.yml` from `develop` is on `main`
