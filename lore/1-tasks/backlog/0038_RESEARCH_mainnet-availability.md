---
id: "0038"
title: "Decide the mainnet availability setup on the Hetzner server"
type: RESEARCH
status: backlog
related_adr: ["0011"]
related_tasks: ["0014", "0025", "0026", "0027", "0039", "0077", "0126"]
tags: [facilitator, mainnet, availability, deploy, priority-low, effort-medium, platform]
links:
  - ../../../docs/adr/0011-facilitator-hosting.md
history:
  - date: "2026-10-12"
    status: backlog
    who: claude
    note: "Spawned from 0014 future work: ADR 0011 leaves the two-task option and the WAF rule to the mainnet launch."
  - date: "2026-10-13"
    status: backlog
    who: stkrolikiewicz
    note: "Reframed for the Hetzner server (0039): two containers on one server, a second machine or standby, edge rate limiting."
  - date: "2026-10-22"
    status: backlog
    who: stkrolikiewicz
    note: "PR #24 round three: one OpenBao per server is settled (ADR 0013); the Hetzner Cloud VM and the digest check in the mainnet deploy.sh are mainnet questions here."
  - date: "2026-10-22"
    status: backlog
    who: stkrolikiewicz
    note: "Cloudflare Tunnel replaces the shared Caddy (0039): the mainnet tunnel, edge rate limiting on Cloudflare and its Free plan's missing SLA are mainnet questions here."
  - date: "2026-10-23"
    status: backlog
    who: stkrolikiewicz
    note: "The Hetzner Cloud VM is rejected for mainnet too (ADR 0011, Alternatives); it is no longer a question here."
  - date: "2026-10-23"
    status: backlog
    who: stkrolikiewicz
    note: "PR #24 round four: the Hetzner Cloud VM is a mainnet question here again, as Oskar's condition for the shared server; the rejection is only proposed (0039 decision 41)."
  - date: "2026-10-28"
    status: backlog
    who: stkrolikiewicz
    note: "0077: one facilitator for both networks in a production environment. Deploy safety once mainnet joins (staging or stricter rules), the memory limit and the shared uptime check are questions here; the mainnet tunnel and the digest check in a mainnet deploy.sh are gone."
  - date: "2026-11-06"
    status: backlog
    who: karolkow
    note: "Names the missing next step: a task that brings mainnet up once this decides the setup."
---

# Decide the mainnet availability setup on the Hetzner server

## Summary

ADR 0011 (revised in 0039 and 0077) runs one facilitator for both networks, in one `production`
environment, on one physical server shared with ClickHouse. A deploy or a crash is a short outage,
and a hardware fault takes the service down until the server is repaired or the service is
restored elsewhere. Before mainnet joins that facilitator, this task decides how much of that to
remove, and how deploys stay safe once every one of them reaches mainnet.

## Context

- **Two facilitator containers with separate channel sets on the same server:**
  - each container takes a free channel set's lease, and a deploy replaces them one at a time;
  - that removes deploy downtime and covers a crash of one container, but not a hardware fault;
  - it changes AD-17's one channel set per network and extends the 0025 lease to channel sets;
  - it costs a second channel set (1.5 XLM reserve per channel) and no extra hardware.
- **A second machine or a standby** for hardware faults. Options:
  - a warm standby restored from the off-server backups;
  - a second server running the second channel set.
- **Edge rate limiting:** the in-app limits (AD-11, AD-18) only act once a request has reached
  the server. Cloudflare can stop a flood earlier, but the Free plan has one rate-limit rule for
  the whole `sorobanscan.com` zone, shared with sorobanscan and the Prices API. From 0105: the
  flood of pubnet requests without a valid key is left to this rule (threat model, "Requests
  without a valid key, in bulk"), since the app counts a refused request nowhere. Decide whether
  that one rule can be the facilitator's, or whether pubnet needs a plan with more. One problem
  with the registry's pool (from 0126): each key of the right form is read in the API key
  registry on its own pool of 3 connections, which also reads each mainnet settlement's account
  plan inside the settle budget, so a flood makes a request with a real key wait, and a slow read
  can use up the budget. Decide whether the edge stops the flood or a guard on refusals in the
  facilitator does, and size that pool with it (threat model, "Requests without a valid key, in
  bulk"; Stanisław's review of #185).
- **Unfinished requests at the router** (from 0179): the router holds each `/verify` and `/settle`
  body, up to 64 KiB, until it has all of it, and Node waits 300 s for one. 2,000 requests held one
  byte short took it to 214 MB of memory and 4,000 to 342 MB (Node 22 on a laptop, 2026-12-15); its
  container has 256 MB, and both networks stop with it: after 5 starts in 5 minutes its unit stays
  down until an operator resets it. Decide whether the edge bounds them, or the
  router does with Node's own `requestTimeout` and `headersTimeout`, and size its memory limit. The
  same answer covers a body over the limit, which the router reads to its end before its 413.
- **Cloudflare's plan:** the Free plan has no uptime SLA. Business (about $200 a month, for the
  whole zone) has one. Decide whether mainnet needs it, weighed against the one server, which
  is the larger risk. Mainnet opens on the Free plan (decided 2026-12-15, 0171).
- **The ECS Fargate variant** in the first version of ADR 0011 remains the managed alternative.
- **From 0077, deploys once mainnet is in production:** production deploys straight from
  `deploy/production` with no promotion step, and every deploy will reach mainnet. A bug that
  passes `ready` and `listed` but breaks settlement goes straight to mainnet, and the automatic
  rollback doesn't see it.
  Decided 2026-12-15 (0171): no staging; a testnet payment before mainnet takes a digest, and
  `production`'s reviewers and rules for mainnet. Who may edit the environments stays open. The
  choices were:
  - a staging environment ahead of production (its own hostname,
    `x402-facilitator-staging.sorobanscan.com`, a second set of containers and a second testnet
    channel set), with production taking only a digest that ran there, as testnet → mainnet did
    until 0077; or
  - stricter rules on production deploys: `v*` tags and a ruleset that protects them, required
    reviewers, "Prevent self-review", and whether admins may bypass them (GitHub lets them by
    default);
  - either way, named reviewers and who may edit the environments, and a deploy user per
    environment if a second one comes.
- **From 0077, other mainnet questions:** the facilitator's memory limit (512 MiB) with two
  channel pools; from Oskar's review of #75, one uptime check, the 99% figure, the zone's rate
  limit and its analytics cover both networks at once; and, from his review of #79, one process
  couples them: the watchdog's 10 s restart, a crash and every deploy cut both networks'
  submissions in flight, and rotating one network's key stops both. From ADR 0013 (0077's PR B,
  Oskar's review of #93): testnet's code paths and switches run beside mainnet's key; decide what
  keeps a testnet-only switch away from mainnet.
- **From 0039 (PR #24 review), to settle before mainnet:**
  - a Hetzner Cloud VM of our own instead of the shared server: ADR 0011's Alternatives list
    what it would remove and what it costs (about €12–20 a month on testnet). Testnet accepts the
    shared server knowingly; mainnet decides here, weighing the risk rows most (root reaching
    the OpenBao key, testnet code and runners on the production server).
- Related tasks: 0014, 0025, 0026, 0027, 0039.

## Implementation

- Set concrete targets for this decision: the longest downtime and the most data lost after a
  hardware fault that mainnet accepts. One machine is fine for testnet, and its backups lose
  about a minute (ADR 0011).
- Weigh the mainnet uptime target (99%, `docs/monitoring.md`) against the measured downtime of a
  testnet deploy, a crash and a restore drill.
- If two containers are chosen:
  - change AD-17 in the spine;
  - extend the 0025 lease to channel sets;
  - run a deploy on testnet with two containers while payments flow.
- Decide the hardware-fault plan and edge rate limiting.
- Once decided, propose the task that brings mainnet up: its key, channel accounts, config and
  first deploy. No task holds that step yet.

## Acceptance Criteria

- [ ] Given the mainnet uptime target and the testnet measurements, when the decision is made,
      then ADR 0011 (or a new ADR) records the mainnet setup for deploys, hardware faults and
      edge rate limiting, and why
- [ ] Given two containers are chosen, when a new version is deployed on testnet with payments
      flowing, then no `/settle` fails for lack of a serving process, and each process settles
      only through its own channel set
