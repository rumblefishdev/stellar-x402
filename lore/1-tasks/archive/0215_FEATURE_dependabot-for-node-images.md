---
id: "0215"
title: "Learn of a new Node base image through a Dependabot pull request"
type: FEATURE
status: completed
owner: karolkow
related_adr: ["0011"]
related_tasks: ["0026", "0147", "0213", "0216"]
tags: [facilitator, deploy, security, priority-medium, effort-small, platform]
links:
  - ../../../.github/dependabot.yml
history:
  - date: "2026-12-28"
    status: active
    who: karolkow
    note: >
      Raised while closing 0213: Ubuntu's updates reach the server, not the inside of the
      containers, and nothing proposes a newer Node image for the ones we build.
  - date: "2026-12-28"
    status: active
    who: karolkow
    note: >
      Decided: stay on Node 22 with fixes only (0216 moves to 24), watch the five images we only run
      too, build all three images in CI, and propose develop as the default branch to the team.
  - date: "2026-12-30"
    status: completed
    who: karolkow
    note: >
      PR #438 merged (3dfa91d3): Dependabot's entries for the three Dockerfiles and the five images
      we only run, CI builds and loads all three images, and a test keeps CI on the server's
      versions. 2 of 3 acceptance criteria met. Closed by the owner's decision before Dependabot's
      first Node pull request, which 0216 now checks.
---

# Learn of a new Node base image through a Dependabot pull request

## Summary

The facilitator, the router and the portal run in images built on `node:22-slim`, pinned by digest.
A security fix in Node or in the image's Debian reaches them only when someone raises that pin by
hand. Have GitHub open a pull request to `develop` when a newer image exists, as it does for the
pgBackRest image. Merged, it goes out with the next deploy.

## Context

- The pin is `ARG NODE_IMAGE=node:22-slim@sha256:…` in `apps/facilitator/Dockerfile`,
  `apps/router/Dockerfile` and `apps/portal/Dockerfile`, the same digest in all three on 2026-12-28.
- `.github/dependabot.yml` watches `deploy/pgbackrest` (docker) and the `@x402/*` npm packages.
- 0026 notes that Dependabot doesn't read an `ARG`. Check that against its documentation or source
  first: if it holds, the pin has to move into `FROM`.
- Dependabot reads its file only from the default branch (0147).
- The images we don't build are pinned by digest too, and nothing watches them either: Postgres with
  pgvector, OpenBao, cloudflared, Prometheus and node-exporter, in the compose files under `deploy/`.
  Whether they join is the owner's choice: their updates restart a database, the key store or the
  tunnel.

## Implementation Plan

### Step 1: Check what Dependabot reads

How it treats a digest behind an `ARG`, several directories in one entry, and one group for the three
Dockerfiles, so that they move together.

### Step 2: Watch the three Dockerfiles

The smallest change to `.github/dependabot.yml`, and to the Dockerfiles only if step 1 needs it.

## Acceptance Criteria

- [ ] (deferred to 0216: Dependabot doesn't read the file yet, decision 6) A newer `node:22-slim` leads to one pull request to `develop` that raises all three Dockerfiles
- [x] The three images still build in CI, and each still pins its base by digest
- [x] Whether the images we don't build are watched too is decided and recorded here (decision 3)

## Implementation Notes

- `.github/dependabot.yml`: one entry for the three Dockerfiles, and the compose files' images.
- The three Dockerfiles pin Node in `FROM … AS base`.
- `.github/workflows/ci.yml` builds the router's and the portal's images, and loads all three
  programs in their images.
- `deploy/test/ci-images.test.ts`: three new tests.
- Modified test, on purpose: `deploy/test/portal.test.ts` follows the pin's move from `ARG` to `FROM`.
- The runbook says how a new version of an image we run reaches the server.

Not active yet: Dependabot reads its file from `main`, which doesn't have these entries (decision 6).

## Design Decisions

### From Plan

1. **The pin moves from an `ARG` into `FROM`.** 0026 was right: Dependabot reads an `ARG` only behind
   its `docker_global_args` flag, added on 2026-12-22 (dependabot-core #17235), and the log of our run
   that day doesn't list it.
2. **One pull request for the three Dockerfiles:** one entry with three `directories` and
   `group-by: dependency-name`, as GitHub's options reference says.
3. **The five images we only run are watched too:** Postgres with pgvector, OpenBao, cloudflared,
   Prometheus and node-exporter. On 2026-12-28 each was behind its newest release, OpenBao by two that
   carry security fixes. A pull request restarts nothing; its deploy does.

### Emerged

4. **Fixes to Node 22 only, no new major.** Dependabot takes the highest tag, so it would offer
   `node:26-slim` and never the fixes to 22. Node 22 ends on 2027-04-30, so 0216 moves to 24 before.
5. **One pull request for each image we run, majors included.** A hard one, the database's for
   example, must not hold back a fix to another. cloudflared numbers its versions by year, so without
   majors its updates would stop each January.
6. **`develop` as the default branch, for the team to decide.** Dependabot reads its file only from
   the default branch, `main`, which gets code only at a milestone. 0026 left the same setting open.
   Until it changes, or this file reaches `main`, these entries do nothing.
7. **The Node pin stays old here,** so that Dependabot's first pull request raises it and shows that
   the entry works. Confirmed on 2026-12-30, with two security releases of Node 22 out since
   the pin: they wait for that pull request.
8. **CI builds the router's and the portal's images on every pull request and loads each program in
   its image.** Before, only the facilitator's was built there, so a base that broke another one would
   have failed at its deploy. The facilitator's program is loaded in its
   image too. It isn't a full start, which needs the settings and the database.
9. **CI fails while it tests another Postgres, OpenBao or agent's Prometheus than the server runs**
   (`deploy/test/ci-images.test.ts`). Dependabot raises only the compose file, so its pull request was
   green on the old version. It now stays red until someone raises `ci.yml` too.

## Known limits

- Dependabot raises only compose files and Dockerfiles. The same versions elsewhere are raised by hand
  (runbook, "A new version of an image we run").
- It never offers a new PostgreSQL major: it keeps a tag's ending, `-pg18-trixie`.
- It doesn't watch cosign, which `deploy/libexec/x402-verify-image` names: it reads no shell script.
- Every update of `22-slim` changes only the digest. Dependabot has a flag that drops such updates,
  `docker_digest_only_update_suppression`. Our run of 2026-12-29 doesn't list it. If GitHub turns it
  on for us, Node's pull requests stop with no error.
- Dependabot waits 3 days after a release and runs once a week, so a fix takes up to about 10 days.
