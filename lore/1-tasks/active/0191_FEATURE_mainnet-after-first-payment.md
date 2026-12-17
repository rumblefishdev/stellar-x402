---
id: "0191"
title: "Finish mainnet after its first payment: alarms, the tunnel's own networks, then sellers"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0007", "0011", "0012", "0013", "0016", "0018"]
related_tasks: ["0171", "0038", "0099", "0126", "0159", "0172", "0179"]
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
---

# Finish mainnet after its first payment: alarms, the tunnel's own networks, then sellers

## Summary

0171 opened mainnet as far as one small payment with our own key (2026-12-16). Mainnet refuses a
payment without an API key of its own registry, so no seller can pay through it until we issue one.
This task holds what comes between that payment and the first seller's key, and then the rest of
0171's list.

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

### Before the first seller's key

1. The tunnel and the portal leave testnet's network (below), in a pull request of its own.
2. The alert rules on the monitoring VM, by their pin in `soroban-infrastructure`. Before the
   playbook: the old rules read both networks as one (runbook, Opening mainnet, step 7). The pin is
   rumblefishdev/soroban-infrastructure#31, still open.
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
5. An API key on testnet as on mainnet (#370), once the Prices API and the explorer's API hold one.
   #370 also makes the e2e suite send `E2E_API_KEY`, which nothing reads yet. The repository secret
   is set before testnet requires a key: without it the `payment` jobs of the facilitator's and the
   router's deploys end in a 401, and no image gets the `paid on testnet` mark mainnet's deploy needs.
   Neither API's code sends a key yet: both build the Rust crate's `Facilitator` without
   `with_api_key`, so each needs a change in its own repository first. Sending a key early is
   harmless, as testnet doesn't read it. #370 conflicts with `develop`.
6. A restore drill of mainnet's database now that it has tables, with the rows compared. Its steps
   go into the runbook, which says they aren't written yet (The restore drill).
7. The fee account's XLM or the daily budget: the account holds 20 XLM, while `global` allows 50 XLM
   a day, which breaks ADR 0007's `global ≤ float − alarm`.
8. 19 more channels: with one, payments settle one after another.
9. A deploy shown refused for an image our workflow didn't sign.
10. Task 0112 deployed on mainnet, its `prune-failed` rule on the monitoring VM, and the hub's
    privacy policy stating what the facilitator keeps: a seller's buyers send their URLs, an
    e-mail or ID number among them, from the first seller on.
11. Done on 2026-12-17: rumblefishdev/soroban-infrastructure#30 is merged, so that repository's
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
- The portal doesn't join `x402-entry`, as 0172 planned: there it could call the router with a
  forged `CF-Connecting-IP`, and through it mainnet.
- The tunnel's restart can cut the answer to a payment that still settles, so it comes before any
  seller pays on mainnet. The tunnel's compose file sets no `stop_grace_period`: check whether it
  needs one.
- The tests that name the network change with it (`parity`, `testnet-dir`, `router`), and so do
  `check-production-portal.sh`, the runbook and ADR 0011.

### Notes for that part, moved from 0171

- infra's mainnet RPC endpoints and the sellers' uptime check, where they name testnet only.
- The `production-pubnet` environment must exist, with its reviewers, before the `refuse` job
  leaves `deploy-pubnet.yml`: GitHub creates a missing environment with no rule.
- The procedures in the runbook and `docs/monitoring.md` (deploy, rollback, the RPC list's swap,
  backups and a restore, the watchdog, the router's check after a deploy) give testnet's
  commands only. The runbook leaves mainnet's wallet, its backup and a restore on the server to
  0038, which lists none of them; and who tops up mainnet's account, with a stand-in, is to be
  named before mainnet (ADR 0013).
- Before mainnet is switched on, its fee account's top-up is written out step by step and done
  once for real with a small amount: the runbook has two lines on it, and at the default global
  budget the account falls from the 25 XLM alarm to 10 XLM in about 7 hours.
- On the server, check that a container on one facilitator's network can't reach the router's
  other addresses: the rehearsal shows it on another machine's Docker only.
- The account plans (`ACCOUNT_PLANS`, `SPEND_FREE_STROOPS`, `SPEND_GLOBAL_STROOPS`) from the
  server's `.env` through `${…}` in `deploy/pubnet/compose.yaml`, and `ACCOUNT_PLANS` in
  `portal.compose.yaml` (the portal reads no other): today both run on their images' defaults. The
  portal reads `/srv/x402/production/.env` and mainnet's facilitator `/srv/x402/pubnet/.env`, so
  decide where the one value lives. Check what each does with an empty value before `${…:-}`
  (from 0126, Oskar's review of #236).

### After the first sellers, moved from 0171

- Mainnet's deploy from GitHub: every promotion prepares it, and it waits for its own approval
  (decided 2026-12-16; today it is run on the server by hand). The last job of
  `deploy-production.yml`, after `payment`, calls `deploy-app.yml` with `production-pubnet`. The
  `concurrency` moves from that workflow to its jobs, so a waiting mainnet approval doesn't hold
  testnet's deploys. Not `gh workflow run` with `GITHUB_TOKEN`: a bot would start the run, and the
  promotion's author could approve it alone. `deploy-pubnet.yml` stays for a rollback.
- The rehearsal also stops one network's database and takes its lease, and shows the other still
  settles (0126's criterion, never exercised there).
- The table and the default network are constants in `apps/router/src/main.ts`, so the switch is
  a router deploy: it interrupts both networks for the length of the router's stop. The router
  refuses to start when the default network isn't in its table.
- A body the router can't read a network from goes to the default network's facilitator, so
  from the switch on mainnet's process answers, and counts, malformed traffic.
- Mainnet's search model has `restart: unless-stopped`, as testnet's: after any start of the
  unit it keeps running and comes back at every boot, also after a failed first deploy stopped
  `x402@pubnet`. Its database, started by the deploy's `Wants=`, stays up until a reboot.
- Mainnet's logs ship into testnet's group, `/x402/production/app`, as streams with a `-pubnet`
  suffix, and it writes none while it is off. Decide with its alarms whether it gets a group of
  its own: access and retention are per group.
- The host probe's `openbao_up` and `wal_copy_failing` read testnet's socket and database alone.
- The playbook names testnet through a variable and spells mainnet out. Once it does the same
  for both, each such task loops over the two networks.
- Both networks' RPC list guards read one flag, `rpc_urls_override`: with both lists edited by
  hand, a run that replaces testnet's on purpose replaces mainnet's too, unnoticed. The loop
  above gives each network its own.
- The fee values need no way in: 0010 recommends today's defaults for mainnet. Read what 0010
  couldn't from the first real settlements: the time from send to inclusion, and any
  `txInsufficientFee`.
- CI starts testnet's Postgres and portal from their compose files, never mainnet's database
  (`deploy/scripts/check-production-postgres.sh`); the weekly `verify` of 0169 is testnet's.
- The router passes on a facilitator's `/supported` kinds as they come
  (`apps/router/src/router.ts`): keep only the kinds of the network it asked.
- The balance alarms keep one pair of thresholds for both networks, 25 and 10 XLM
  (`infra/envs/production.json`; decided 2026-12-15): raise mainnet's if they prove too low.
- Two comments in `packages/metrics-catalog` say both networks share one database, the reason
  given for `store_prune_failures_total` and `search_card_failures_total` carrying no network:
  each network has its own since ADR 0016.
- `.github/workflows/pgbackrest-image.yml` and the runbook name testnet's compose file as the one
  place that pins pgBackRest's image; with mainnet's service there are two.
- Once mainnet takes payments, run once by hand the runbook's Logs Insights query for
  `spend_limit_reached`, filtered to `@logStream = "facilitator-pubnet"`, and its `keys plan`
  command in mainnet's `facilitator` container ("Account plans"): testnet has issued keys but
  never reads one, so neither shows anything there (from 0126).
- Check the edge's limits and the registry's pool of 3 on mainnet's traffic.
- The portal and its role move to mainnet's database, and the keys issued in testnet's registry move
  with it unchanged: nobody who took a key has to take a new one or edit their code. Copy the rows
  of `api_keys`, `api_key_copies` and `account_plans`, and keep the portal's `KEY_ENCRYPTION_KEY`: a
  sealed copy opens only under it. No key is issued or revoked between the copy and the portal's
  move. Decide how the rows are checked before the copy: whoever broke into testnet's facilitator
  could have added a key or raised a plan there (threat model, "Router"). Re-count the keys then.
  With it, testnet's facilitator stops asking for a key and a payTo link on facilitator-delegated
  `upto`, since its registry gets no portal keys after the move (ADR 0018 decision 6).
- The mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.
- The sellers the team runs bring their x402 offers to mainnet: the API hub, the explorer's API and
  the Prices API (the team lead, 2026-12-08). The explorer's API sells on both networks, each with
  its own data, so testnet keeps a seller to try for free (the owner, 2026-12-16). The Prices API has
  mainnet's data only, so it moves and leaves testnet. Their docs are updated with it, and a repo
  skill holds the steps, so the next seller's move follows them. Then the sellers probe reads
  mainnet's sellers too, and testnet's list loses the Prices API
  (`uptime.sellers` in `infra/envs/production.json`).

## Acceptance Criteria

- [ ] On a server where testnet's project never started, the tunnel starts and reaches the router
- [ ] The tunnel shares no network with testnet's facilitator, the portal shares only `db` with it, and
      the portal can't reach the router
- [ ] Mainnet's alarms were each fired once
- [ ] Mainnet has each operational piece testnet has — WAL push, daily backup, stamps and their
      alarms per network, watchdog, snapshot — each shown working once, and a restore drill
- [ ] With both networks scraped, a restart of one fires no alert of the other's, and a stopped
      facilitator or search model of either fires its own
- [ ] Mainnet's deploy refuses an image our workflow didn't build, shown once with such an image
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
- [ ] Testnet requires an API key, and ADR 0007 says so and that each network has keys of its own
- [ ] An unfiltered `/discovery/resources` answers mainnet's listings
- [ ] Every active key the hub issued before launch works on mainnet, and the hub still shows it to its
      owner
- [ ] The mainnet sellers are seeded into mainnet's catalog with `pnpm seed` (0155 decision 6:
      testnet's catalog holds testnet's listings only; from 0126)
