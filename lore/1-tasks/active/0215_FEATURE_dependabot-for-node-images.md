---
id: "0215"
title: "Learn of a new Node base image through a Dependabot pull request"
type: FEATURE
status: active
owner: karolkow
related_adr: ["0011"]
related_tasks: ["0026", "0147", "0213"]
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

- [ ] A newer `node:22-slim` leads to one pull request to `develop` that raises all three Dockerfiles
- [ ] The three images still build in CI, and each still pins its base by digest
- [ ] Whether the images we don't build are watched too is decided and recorded here
