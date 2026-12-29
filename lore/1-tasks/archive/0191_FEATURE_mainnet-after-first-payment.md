---
id: "0191"
title: "Switch on mainnet's alarms, with the tunnel and the portal on networks of their own"
type: FEATURE
status: completed
owner: karolkow
milestone: 3
related_adr: ["0011", "0016"]
related_tasks: ["0171", "0038", "0126", "0159", "0172", "0194", "0195", "0196"]
tags: [facilitator, mainnet, deploy, infra, priority-high, effort-large, platform]
links: []
history:
  - date: "2026-12-16"
    status: backlog
    who: karolkow
    note: >
      Split from 0171, which now ends at mainnet's first payment. What isn't needed for that
      payment is here. Added the tunnel's and the portal's own networks, taken from 0172 and
      corrected.
  - date: "2026-12-17"
    status: active
    who: karolkow
    note: >
      Started with what needs no production change: the restore drill's steps in the runbook, a
      newer pin of the alert rules, and an API key in the code of both sellers.
  - date: "2026-12-17"
    status: active
    who: karolkow
    note: >
      Split into four, so each part closes alone: this task keeps the alarms and the tunnel's
      networks; testnet's API key is 0194, what mainnet needs before a seller 0195, the sellers
      themselves 0196.
  - date: "2026-12-29"
    status: completed
    who: karolkow
    note: >
      All five criteria met, four of them by the drills of 2026-12-28 (docs/monitoring.md, Drills).
      28 of mainnet's alarms were not fired live, accepted by the owner. Two open notes moved to 0195.
---

# Switch on mainnet's alarms, with the tunnel and the portal on networks of their own

## Summary

0171 opened mainnet as far as one small payment with our own key (2026-12-16). Nobody is told when
mainnet stops. This task brings its alarms, the check of our images' signature and networks of their
own for the tunnel and the portal to the server, in one playbook run. No seller gets a key for
mainnet before it, 0194 and 0195 are done.

## Context

- Until the alarms run, nobody is told when mainnet stops. While it doesn't answer, `/supported` is
  a 503 for testnet too; the way back is the router's previous image. A seller that already runs
  keeps its payments. One that starts in that time (tried on `@x402/express` 2.31.0) answers 500 on
  its paid routes and recovers by itself once mainnet answers; one that waits for `initialize()`
  itself, or our Rust crate's `PaymentGate::connect`, doesn't start (from the review of #387).
- The code of the alarms, the probes and the dashboards is on `develop` (#379, #383, #384, #388,
  #389). None of it is deployed.
- The start still needs an answer from every RPC URL (decided 2026-12-16, #390 closed). One that
  stays silent leaves the list on the server before a restart (runbook, The RPC URL list).

## Implementation

### In this order

Steps 1 to 4 reached production on 2026-12-23: the rules on the monitoring VM, the playbook, one
restart of the tunnel and of the portal, then the Watch, Uptime and Alarms stacks. The alarms not yet
fired are in the acceptance criteria. Step 5 was done on 2026-12-28.

The deploys wait until the code of 0194 and 0195 is done too, so that one promotion brings all of it
(the owner, 2026-12-17). Until then nobody is told when mainnet stops; it has no seller yet.

1. The tunnel and the portal leave testnet's network (below), in a pull request of its own.
2. The alert rules on the monitoring VM, by their pin in `soroban-infrastructure`. Before the
   playbook: the old rules read both networks as one (runbook, Opening mainnet, step 7). The pin is
   on that repository's `main` (#31, merged 2026-12-17) and not on the VM: any run of its playbook
   before ours loads the new rules, and `x402-facilitator-silent` then fires for mainnet until ours.
3. The playbook, within 10 minutes of the rules. It brings the scrape of mainnet's metrics, the check
   of the images' signature (#381) and the networks of point 1. Then the tunnel and the portal
   restart once. Before it, testnet, mainnet, the router and the portal each run a signed image: from
   the playbook on the server refuses the images from before #381, as a way back too. After it, the
   threat model's line that the check isn't on the server yet goes.
   The promotion that brings #394 is the first whose images one shared action builds and signs, with
   the server's version of cosign (from the review of #387). Check each of its digests before its
   approval, as the runbook says ("Once, when the check first reaches the server", step 2).
4. Infra's Watch and Uptime stacks, then the Alarms stack, and each of mainnet's alarms fired once.
   `x402-production-uptime-pubnet` is the one that tells of the 503 on `/supported` (Context).
5. A deploy shown refused for an image our workflow didn't sign.
6. Done on 2026-12-17: rumblefishdev/soroban-infrastructure#30 is merged, so that repository's
   `main` routes the address to the router, as Cloudflare's dashboard already did.

### The tunnel and the portal leave testnet's network

`cloudflared` and the portal serve the whole server, yet they run on `x402-production-edge`, which
testnet's Compose project makes (`deploy/production/tunnel.compose.yaml`,
`deploy/production/portal.compose.yaml`). So on a server built from zero the tunnel can't start
until testnet has started once. They and testnet's facilitator also reach each other directly, past
the router, so a portal someone broke into could forge `CF-Connecting-IP` there (ADR 0011, "The
client IP").

- The playbook makes two networks, as it makes `x402-entry`: the tunnel's route out, with the tunnel
  alone on it, and an internal one for the tunnel and the portal.
- Both leave `edge`. The portal keeps testnet's `db` network until it moves to mainnet's database.
  There it still reaches testnet's facilitator, and can forge the client IP: accepted (the owner,
  2026-12-18), since the portal can already add API keys to the registry (ADR 0011, "The client IP").
- The portal doesn't join `x402-entry`, as 0172 planned: there it could call the router with a
  forged `CF-Connecting-IP`, and through it mainnet.
- The tunnel's restart can cut the answer to a payment that still settles, so it comes before any
  seller pays on mainnet. It needs no longer `stop_grace_period`: the router stops first and answers
  what it holds (runbook, Deploy, step 3).
- The tests that name the network change with it (`parity`, `testnet-dir`, `router`), and so do
  `check-production-portal.sh`, the runbook and ADR 0011.

### Notes, moved from 0171

- infra's mainnet RPC endpoints and the sellers' uptime check, where they name testnet only.
- Moved to 0195: on the server, check that a container on one facilitator's network can't reach the
  router's other addresses.
- Moved to 0195: whether mainnet's logs get a group of their own.
- The host probe's `openbao_up` and `wal_copy_failing` read testnet's socket and database alone.
- The balance alarms keep one pair of thresholds for both networks, 25 and 10 XLM
  (`infra/envs/production.json`; decided 2026-12-15): raise mainnet's if they prove too low.
- Two comments in `packages/metrics-catalog` say both networks share one database, the reason
  given for `store_prune_failures_total` and `search_card_failures_total` carrying no network:
  each network has its own since ADR 0016.

## Acceptance Criteria

- [x] On a server where testnet's project never started, the tunnel starts and reaches the router
      (2026-12-28, on another machine with the server's Compose files; no request through Cloudflare)
- [x] The tunnel shares no network with testnet's facilitator, the portal shares only `db` with it, and
      the portal can't reach the router (read on the server on 2026-12-23 with `docker network inspect`:
      the portal and the router have no network in common)
- [x] Mainnet's alarms were each fired once (2026-12-23: both `uptime` alarms, `facilitator-silent` and
      `target-down` by a stop of mainnet; `balance-low`, `balance-critical` and `watch-silent` by
      set-alarm-state; 2026-12-28: `backup-age`, `wal-stale`, `wal-failing`, `search-model-down`,
      `watchdog-restart` and `facilitator-failed`; docs/monitoring.md, Drills. The other 28 were not
      fired live, accepted by the owner on 2026-12-29: decision 3 below)
- [x] With both networks scraped, a restart of one fires no alert of the other's, and a stopped
      facilitator or search model of either fires its own (2026-12-23: a stopped mainnet fired its own
      alarms and none of testnet's; 2026-12-28: testnet's stop, both search models and a hung mainnet,
      each only its own)
- [x] Mainnet's deploy refuses an image our workflow didn't build, shown once with such an image
      (2026-12-28: an image from before the signing, refused before the pull)

## Implementation Notes

Production has it since 2026-12-23. The drills of 2026-12-28 closed the criteria; their times and
results are in docs/monitoring.md, Drills.

## Issues Encountered

- **A stopped testnet stopped new sales on mainnet:** the router's `/supported` was a 503 while one
  network was down, so the explorer's new processes could not sell. Fixed in #437 (0195); the payment
  is repeated after the router's next deploy.

## Design Decisions

### From Plan

1. **Networks of their own for the tunnel and the portal**, made by the playbook, so neither waits for
   testnet's Compose project.
2. **The image check runs on the server**, so a deploy by hand can't pass it by.

### Emerged

3. **28 of mainnet's alarms are not fired live** (the owner, 2026-12-29). To fire most of them, mainnet's
   payments would have to break. One rule reads both networks, and mainnet sends every series they read.
   `search-words-only`, `search-vector-failed` and `search-slow` have no drill on record, on either network.
4. **The tunnel without testnet was shown on another machine**, not on the server: there testnet's
   project already exists, and the real token would take real traffic.
