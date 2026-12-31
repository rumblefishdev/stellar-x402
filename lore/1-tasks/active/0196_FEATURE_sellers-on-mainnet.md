---
id: "0196"
title: "Bring the sellers to mainnet: keys from the portal, the default network, deploys from GitHub"
type: FEATURE
status: active
milestone: 3
related_adr: ["0012", "0016", "0018"]
related_tasks: ["0191", "0194", "0195", "0171", "0126", "0172", "0112"]
tags: [facilitator, router, portal, mainnet, priority-medium, effort-large, platform]
links: []
history:
  - date: "2026-12-17"
    status: backlog
    who: karolkow
    note: >
      Split from 0191. It waits for 0191, 0194 and 0195.
  - date: "2026-12-17"
    status: backlog
    who: karolkow
    note: >
      Mainnet's catalog is seeded, ahead of the rest, as it needs none of the three tasks: 1,553
      listings from 18 hosts, all `exact`. Both networks stayed ready during the run.
  - date: "2026-12-18"
    status: backlog
    who: karolkow
    note: >
      Decided where a new seller gets a testnet key: the portal issues keys for both networks, with
      a second copy of it on mainnet's database. Testnet's portal stays where it is.
  - date: "2026-12-21"
    status: backlog
    who: karolkow
    note: >
      Decided that one key works on both networks, that the registry gets a database of its own
      with a read-only copy in each network's, and that testnet keeps mainnet's per-minute limit.
      This replaces the second copy of the portal.
  - date: "2026-12-21"
    status: backlog
    who: karolkow
    note: >
      Decided the limits of the one key: one plan for both networks, payments counted on each, and
      120 requests a minute in place of 600.
  - date: "2026-12-22"
    status: backlog
    who: karolkow
    note: >
      The team's Daily confirmed it: each network's data is sold on that network. The explorer's API
      sells on both, the Prices API on mainnet only.
  - date: "2026-12-23"
    status: active
    who: karolkow
    note: >
      Active: the Prices API's move to mainnet is in review here and in its own repository. Nothing
      is released before 0191, 0194 and 0195 are done.
  - date: "2026-12-30"
    status: active
    who: karolkow
    note: >
      Took over the two checks on production from the Prices API's own task (stellar-prices-api 0375),
      closed before its release: the terms name mainnet, and a payment on each route settles.
---

# Bring the sellers to mainnet: keys from the portal, the default network, deploys from GitHub

## Summary

Sellers start to take payments on mainnet. The portal issues keys that mainnet knows, our own sellers
move or add their offers, mainnet becomes the router's default network, and its deploys start from
GitHub.

## Context

- It starts once 0191 (alarms), 0194 (testnet's API key) and 0195 (funds, channels, backups) are done.
- The first seller gets its key by hand, from the registry; the portal lets every seller take one.

## Implementation

Moved from 0171:

- The `production-pubnet` environment must exist, with its reviewers, before the `refuse` job
  leaves `deploy-pubnet.yml`: GitHub creates a missing environment with no rule.
- Mainnet's deploy from GitHub: every promotion prepares it, and it waits for its own approval
  (decided 2026-12-16; today it is run on the server by hand). The last job of
  `deploy-production.yml`, after `payment`, calls `deploy-app.yml` with `production-pubnet`. The
  `concurrency` moves from that workflow to its jobs, so a waiting mainnet approval doesn't hold
  testnet's deploys. Not `gh workflow run` with `GITHUB_TOKEN`: a bot would start the run, and the
  promotion's author could approve it alone. `deploy-pubnet.yml` stays for a rollback.
- The table and the default network are constants in `apps/router/src/main.ts`, so the switch is
  a router deploy: it interrupts both networks for the length of the router's stop. The router
  refuses to start when the default network isn't in its table.
- A body the router can't read a network from goes to the default network's facilitator, so
  from the switch on mainnet's process answers, and counts, malformed traffic.
- The router passes on a facilitator's `/supported` kinds as they come
  (`apps/router/src/router.ts`): keep only the kinds of the network it asked.
- One API key works on both networks (the team's Daily and the owner, 2026-12-21). The portal is one
  service that issues keys for both. This replaces a key of its own for each network (0171,
  2026-12-15), so ADR 0007, #370 and 0194's criterion, which say each network has keys of its own,
  change with it.
- The registry gets a database of its own: `api_keys`, `api_key_copies` and `account_plans` move
  there, and the portal is its only writer. Each network's Postgres holds a read-only copy of
  `api_keys` and `account_plans` by logical replication (`CREATE PUBLICATION` on the registry,
  `CREATE SUBSCRIPTION` in each network's Postgres). On a payment each facilitator reads only its
  own database, and no container of one network reaches the other's. A registry that is down stops
  no payment: new keys and revocations wait until it is back. The sealed copies stay in the
  registry alone. This replaces a second copy of the portal on mainnet's database (decided
  2026-12-18): with one key, two registries would have to be written together, and no transaction
  spans two databases. ADR 0012's "a key is for the callers of the network whose database holds it"
  changes with it.
- Open before code: where the portal reads each network's usage (`account_usage` is counted in each
  network's own database); the registry's backups; its migrations, since a subscription doesn't
  copy schema changes; an alarm on the replication's lag and slots; and how long a revocation takes
  to reach each network, measured on the server.
- The keys issued in testnet's registry before that move to the registry unchanged: nobody who took
  a key has to take a new one or edit their code. Move the rows of `api_keys`, `api_key_copies` and
  `account_plans`; the portal keeps its `KEY_ENCRYPTION_KEY`, as a sealed copy opens only under it.
  No key is issued or revoked during the move. Decide how the rows are checked first: whoever broke
  into testnet's facilitator could have added a key or raised a plan there (threat model, "Router").
  Re-count the keys then.
- The key `e2e`, which the deploys pay with on testnet, is revoked before that move and issued again
  for testnet alone, or its row stays out of mainnet's copy: on mainnet it would spend real fees, up
  to the free plan's 2 XLM a day, from a job that runs third-party packages.
- The limit a minute goes from 600 to 120 for `/verify` and for `/settle`, on both networks. The
  monthly quota doesn't count `/verify`, so at 600 a free key could check without end. `pro`,
  100,000 payments a month, is 2 to 3 a minute on average. 120 isn't measured on our own traffic. It
  is the default of `RATE_LIMIT_VERIFY` and `RATE_LIMIT_SETTLE`, changed in #370: no compose file
  passes either variable, so a value in `.env` would change nothing. It comes with the key because
  without one testnet counts by IP, which several sellers can share.
- An account has one plan for both networks, and each network counts its own payments: 1,000 on
  testnet take nothing from mainnet's 1,000.
- Testnet requires a key before the common registry exists: first the two sellers' changes, then
  #370, then the registry.
- Testnet keeps asking for a key and a payTo link on facilitator-delegated `upto`, since its copy of
  the registry holds the portal's keys. #370 corrects ADR 0018 decision 6, which said it would stop.
- Done on 2026-12-17: the mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.
- The sellers the team runs bring their x402 offers to mainnet: the API hub, the explorer's API and
  the Prices API (the team lead, 2026-12-08). The explorer's API sells on both networks, each with
  its own data, so testnet keeps a seller to try for free (the owner, 2026-12-16). The Prices API has
  mainnet's data only, so it moves and leaves testnet. Their docs are updated with it, and a repo
  skill holds the steps, so the next seller's move follows them. Testnet's list in the sellers
  probe loses the Prices API in the same step (`uptime.sellers` in `infra/envs/production.json`).
  Then the probe reads mainnet's sellers too. The sellers start before that (the owner, 2026-12-23):
  until then no alarm tells that a seller stopped selling on mainnet. The probe never pays, so it
  misses a refused API key, a failing facilitator and a used-up account limit, which the seller
  answers with a `402`: an alarm on the errors the sellers log for these covers them. The facilitator
  raises none for an account at its own limit, by design (`budget-nearing` in `docs/monitoring.md`).
- Before the first outside seller's key works on mainnet: 0112 is deployed there, its `prune-failed`
  rule is on the monitoring VM, and the hub's privacy policy says what the facilitator keeps. That
  seller's buyers send their URLs, which can hold an e-mail or ID number.
- Before a seller's first payment on mainnet: all five channels are in `CHANNELS_PUBNET` (0195). With
  one channel payments wait in line, about one a ledger, and a seller stops waiting after 25 s while
  the facilitator can still send the payment. And each of our two sellers is on `basic` there, 10,000
  payments a month (the owner, 2026-12-23): on `free` its
  sales stop after 1,000 payments a month, which a buyer can use up for 1 USDC (ADR 0007).
- Before that payment too, mainnet's registry gets the rows of our two sellers' keys,
  `operator:prices-api` and `operator:sorobanscan-explorer`, copied from testnet's: one key works on
  both networks, and until the common registry exists mainnet doesn't know them. `keys.js issue` would
  make other keys. Compare each row's hash with the key in its seller's secret first.
- The sellers' alarm also warns when an account passes 80% of its month's payments, before its sales
  stop. The facilitator skips single accounts there today.
- Pay each route once after its release, since the catalog lists a route only after a payment.
- Still open: the repo skill for the next seller's move, and the Prices API's three listings in
  testnet's catalog, which outlive its move because nothing deletes a listing.
- The sellers start on mainnet without one deadline for the whole paid request (the owner,
  2026-12-22); it comes later, from 0167. Until then API Gateway can cut a request at 29 s after the
  payment landed: the buyer has paid and has no answer.
  Each seller also needs a mainnet account that receives the payments, and the Prices API stops
  limiting what it sells to a sandbox.

## Acceptance Criteria

- [ ] A new seller takes one key from the hub, and it settles a payment on testnet and on mainnet
- [ ] A key revoked in the hub is refused on both networks, and the time it took is measured
- [ ] Both networks allow 120 `/verify` and 120 `/settle` a minute for each key's owner
- [ ] An unfiltered `/discovery/resources` answers mainnet's listings
- [ ] An alarm fires when the Prices API or the explorer's API stops selling on mainnet, also when the
      facilitator refuses its key, doesn't answer, or refuses because the account's limit is used up;
      each case is fired once on purpose
- [ ] After the Prices API's next release its three paid routes answer `402` with `stellar:pubnet`, and
      one payment on each settles on mainnet and the buyer gets the data (from stellar-prices-api 0375)
- [ ] Every active key the hub issued before launch works on both networks, and the hub still shows it
      to its owner
- [x] The mainnet sellers are seeded into mainnet's catalog with `pnpm seed` (0155 decision 6:
      testnet's catalog holds testnet's listings only; from 0126)
