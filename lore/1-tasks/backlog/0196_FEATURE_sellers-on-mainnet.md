---
id: "0196"
title: "Bring the sellers to mainnet: keys from the portal, the default network, deploys from GitHub"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0012", "0016", "0018"]
related_tasks: ["0191", "0194", "0195", "0171", "0126", "0172"]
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
---

# Bring the sellers to mainnet: keys from the portal, the default network, deploys from GitHub

## Summary

Sellers start to take payments on mainnet. The portal issues keys that mainnet knows, our own sellers
move or add their offers, mainnet becomes the router's default network, and its deploys start from
GitHub.

## Context

- It starts once 0191 (alarms), 0194 (testnet's API key) and 0195 (funds, channels, backups) are done.
- The first seller gets its key by hand, from mainnet's registry; the portal's move lets every seller
  take one.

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
- The portal and its role move to mainnet's database, and the keys issued in testnet's registry move
  with it unchanged: nobody who took a key has to take a new one or edit their code. Copy the rows
  of `api_keys`, `api_key_copies` and `account_plans`, and keep the portal's `KEY_ENCRYPTION_KEY`: a
  sealed copy opens only under it. No key is issued or revoked between the copy and the portal's
  move. Decide how the rows are checked before the copy: whoever broke into testnet's facilitator
  could have added a key or raised a plan there (threat model, "Router"). Re-count the keys then.
  With it, testnet's facilitator stops asking for a key and a payTo link on facilitator-delegated
  `upto`, since its registry gets no portal keys after the move (ADR 0018 decision 6).
- Decide where a new seller gets a testnet key after the portal's move: 0194 makes testnet ask for
  one from its own registry, and the moved portal writes to mainnet's alone.
- Done on 2026-12-17: the mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.
- The sellers the team runs bring their x402 offers to mainnet: the API hub, the explorer's API and
  the Prices API (the team lead, 2026-12-08). The explorer's API sells on both networks, each with
  its own data, so testnet keeps a seller to try for free (the owner, 2026-12-16). The Prices API has
  mainnet's data only, so it moves and leaves testnet. Their docs are updated with it, and a repo
  skill holds the steps, so the next seller's move follows them. Then the sellers probe reads
  mainnet's sellers too, and testnet's list loses the Prices API
  (`uptime.sellers` in `infra/envs/production.json`).

## Acceptance Criteria

- [ ] An unfiltered `/discovery/resources` answers mainnet's listings
- [ ] Every active key the hub issued before launch works on mainnet, and the hub still shows it to its
      owner
- [x] The mainnet sellers are seeded into mainnet's catalog with `pnpm seed` (0155 decision 6:
      testnet's catalog holds testnet's listings only; from 0126)
