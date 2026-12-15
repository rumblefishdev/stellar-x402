---
id: "0179"
title: "Keep sellers' API keys off testnet behind the router, and close ADR 0016's review"
type: BUG
status: active
owner: karolkow
milestone: 3
related_adr: ["0007", "0011", "0016"]
related_tasks: ["0044", "0121", "0126", "0171"]
tags: [router, facilitator, mainnet, security, docs, priority-medium, effort-medium, platform]
links:
  - https://github.com/rumblefishdev/stellar-x402/pull/305
  - https://github.com/rumblefishdev/stellar-x402/pull/314
  - https://github.com/rumblefishdev/stellar-x402/pull/321
history:
  - date: "2026-12-09"
    status: backlog
    who: stkrolikiewicz
    note: >
      Spawned from the review of #305 (ADR 0016), re-checked on develop after #314 merged: the
      findings that neither #314 nor #321 covers. Parts 1 and 2 block 0171.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Started with what 0171 needs first: parts 1 to 4, and the e2e tests that don't match the
      router's answers since it took the public address on 2026-12-14.
---

# Keep sellers' API keys off testnet behind the router, and close ADR 0016's review

## Summary

The review of ADR 0016 (#305) left findings that the router (#314, merged 2026-12-09) and
mainnet's unit (#321) don't cover. One is a leak that starts when 0171 adds `stellar:pubnet` to
the router's table and mainnet takes keys. From then on, the router forwards a seller's
`Authorization` header to testnet's facilitator, which takes no key. The router is the one place
to stop it. The threat model has no entry for the router. Two more things go wrong once 0171
makes mainnet the default network: the conformance gate and the MCP server's search. The rest is
mostly docs that describe the router differently from its code. Part 5 also caps the router's
drain of an oversized body. Parts 1 and 2 block 0171. Parts 3 and 4 land before 0171 changes the
default network. Parts 5 to 8 are mostly docs.

## Context

- These are findings 2, 4, 5, 6, 7, 8 and 10 of the #305 review, re-checked on develop at
  `e01c6f32` (after #314 and #338). Findings 1 and 9 (shared Docker networks, ADR 0011's unit
  layout) are deploy changes and go on #318 and #321. Finding 3 is fixed (`router.ts:150-177`).
- 0171 already plans the gate's `commit` (0171:63-65). This task does it, and 0171 points here.
- The router is `apps/router/src/router.ts`. Its table and default network are constants in
  `apps/router/src/main.ts:8-12`.

## Implementation

1. **`Authorization` will reach testnet (finding 2; blocks 0171).** `forward` (`router.ts:67-83`)
   passes every header on, as ADR 0016:46-48 says ("body and headers unchanged"). The SDK sends
   the seller's key on every `/verify` and `/settle`, whatever the network
   (`packages/sdk/src/seller/facilitator.ts:27-31`). Nothing leaks today. The router isn't
   deployed yet (#318), and its table holds testnet only (`main.ts:8-10`). Today's keys come from
   testnet's registry and spend nothing. Once 0171 adds `stellar:pubnet` and mainnet takes keys,
   testnet's process will receive keys that will spend mainnet budgets. It ignores them (AD-11,
   `m1-spine.md:206`), but only while it runs unmodified code. A break-in on testnet's container
   would then read mainnet's keys. ADR 0016:84-86 rules out the same crossing for the signing
   key. The router is the one place to stop it, so this lands before 0171.
   - Drop `authorization` from the forwarded request unless the target network takes a key.
     Only `stellar:pubnet` takes one (AD-11, `m1-spine.md:206`). It joins the table in 0171, so
     the list starts with it and the table follows. Keep the list next to the table in `main.ts`.
   - Drop it on `/discovery/*` too: no network takes a key there (`m1-spine.md:206`).
   - A body the router can't read a network from (`router.ts:110`) follows the default
     network's rule.
   - Change ADR 0016:46-48 and the router README (`apps/router/README.md:6-7`) to say so.
   - `router.test.ts:111-137` asserts that the header reaches pubnet. Keep that test and rename
     it. Add tests that a testnet-bound `/verify`, a testnet-bound `/settle` and a
     `/discovery/*` request arrive without the header.
2. **The threat model has no entry for the router (finding 10; blocks 0171).**
   `docs/threat-model.md` mentions the router only at :636-639, and its list of what is written
   (:3-6) doesn't name it. ADR 0016:79 ("It holds no key and no state") is the only security
   statement about the router. Add a "Router" section with the entry drafted below, and name the
   router at :3-6. The security review (0121) gates mainnet (0171:30-31), so the entry has to
   exist before that review.
3. **The conformance gate after the default changes (finding 4).**
   - `conformance/src/gate.ts:61-64` reads `commit` from the top of `/health`, and only on a
     2xx. The router puts the default network's fields on top. It answers 503 when that network
     isn't ready (`router.ts:146-147`). From 0171 the default is mainnet, but the gate pays on
     testnet. So the gate records mainnet's commit, or no commit while mainnet answers but isn't
     ready. Read the body whatever the status. Take `networks["stellar:testnet"].commit`, and
     fall back to the top-level `commit` for a single facilitator.
   - `gate.ts:50-52` takes the signers under every `stellar:*` key, so from 0171 it also takes
     mainnet's fee account. Take `signers["stellar:testnet"]`, and fall back to `stellar:*` for a
     single facilitator (`apps/facilitator/src/http/supported.ts:13`).
   - `gate.ts:47-48` throws on a `/supported` that isn't OK. While either network is down, the
     router answers 503 for both (`router.ts:161-166`). So from 0171 a mainnet outage stops a
     testnet run before it pays anything. Say so in `conformance/README.md`. Don't add a retry.
   - `gate.ts` is a top-level script with no exports. Move the reading of `/supported` and
     `/health` into a function so `conformance/test` can call it.
   - Replace the gate sentence at 0171:63-65 with a pointer to this task.
4. **MCP search goes to the router's default network (finding 5).** `search_resources` calls
   `catalog.search(params)` with no network (`apps/mcp-local/src/server.ts:100`).
   `list_resources` passes `params.network ?? PAY_NETWORK` (:72). Each network's catalog holds
   only its own listings (0155 decision 6; ADR 0016:121-122). So today the search covers testnet
   only, and "both Stellar networks are searched" (`server.ts:87-88`) is already wrong. Behind
   the router, a search with no network goes to the default network (`router.ts:116`). From
   0171 that is mainnet, while the server pays on testnet.
   - Default the network to `PAY_NETWORK`, as `list_resources` does.
   - Correct the text at `server.ts:87-88`, `catalog.ts:64-65` and `README.md:9`.
   - Pin the default in `test/search.test.ts`.
5. **What the router counts and reads (finding 6).** The router answers two cases itself: an
   oversized body with its own 413 (`router.ts:96`), and a network it doesn't serve with its own
   `invalid_network` (:112). Neither reaches a facilitator. The router has no limiter, so neither
   counts under the client's IP. Several docs say they do: AD-11 (`m1-spine.md:208`),
   `threat-model.md:683-684`, and the facilitator README (`apps/facilitator/README.md:59` and
   :84-85). Separately, ADR 0016:72-73 says the router "reads at most" 64 KiB. In fact the router
   reads every byte of an oversized body and keeps at most 64 KiB of it (`router.ts:211-226`).
   Since `417da3dc` it answers the 413 only once the body has ended.
   - The recommended fix for the counting is in the docs. A limiter in the router needs state,
     which ADR 0016:79 rules out. An `invalid_network` costs the router a parse of at most
     64 KiB. A flood of those is the edge's to stop, as `threat-model.md:687-688` already says of
     parses.
   - The 413 is different: the drain has no byte cap. Only Node's default `requestTimeout` and
     Cloudflare's upload cap stop it, and `417da3dc`'s message records 100 MB being read.
     `threat-model.md:687-688` covers a parse of at most 64 KiB, not an unbounded read. A caller
     on the shared Docker networks never passes the edge. Today those networks hold the
     facilitators, not the router, so reaching the router is a further step. Cap the drain: past
     N bytes or N seconds, stop reading and close the connection. If it stays uncapped, name
     Cloudflare's upload cap and the router's `requestTimeout` as its only bounds in ADR 0016
     and the threat model.
   - Reword ADR 0016:72-73. The router keeps at most 64 KiB and drops the rest up to the cap,
     then answers its own 413. Add that its 413 and its `invalid_network` count in no limiter.
   - Correct `m1-spine.md:208`, `threat-model.md:683-684` and the facilitator README at :59 and
     :84-85.
   - ADR 0007:186-188 still holds for a malformed body, which goes to the default network's
     facilitator (`router.ts:110`). Add that behind the router, an oversized body gets the
     router's 413 and counts nowhere.
6. **`signers` keys (finding 7).** The router lists each network's fee account under its own id
   (`router.ts:173-174`, ADR 0016:55-56). A facilitator lists its fee account under `stellar:*`
   (`supported.ts:13`). AD-13 (`m1-spine.md:232`) says `stellar:*`. So does
   `apps/facilitator/openapi.json`, in its description at :704 ("by network pattern") and its
   example at :711-713. ADR 0016 doesn't say why the router differs.
   - Record the reason in ADR 0016's Rationale. Under one `stellar:*` key, both networks' fee
     accounts would form one list, and a reader couldn't tell which account pays on which
     network.
   - Update AD-13 (:232) and `openapi.json` to the shape the one address answers. Note that a
     single facilitator still answers `stellar:*`. `openapi.json` is copied to
     `public/docs/x402/openapi.json` in sorobanscan-api-portal (`apps/facilitator/README.md:10-13`).
     Change that copy too, or the public doc keeps showing `stellar:*`.
7. **One uptime check for both networks (finding 8).** ADR 0011:1039-1040 lists one uptime
   check for both networks among the open items for 0038 (:1031). `/health`'s status follows
   only the default network (`router.ts:147`, ADR 0016:67-68). So a non-default network that is
   down raises no alarm. 0171:61-63 plans a readiness signal per network before the default
   changes.
   - At ADR 0011:1039-1040 and ADR 0016:65-68, point to 0171's note. Keep ADR 0011's bullet.
8. Add this task to what 0171 waits for (0171:30-31).

## Threat-model entry (draft)

```markdown
## Router

Scope: the router on the facilitator's one address ([ADR 0016](adr/0016-a-facilitator-per-network.md),
`apps/router`). It reads the network from each `/verify` and `/settle` body and forwards the
request to that network's facilitator. It answers `/supported` and `/health` for every
network. It holds no key and no state.

### Threats

#### Code runs in the router's container

- **Attack:** A bug in the router or in its forwarding library (`httpxy`) lets someone run code in
  its container. Every request to both networks passes through it in plaintext, so they read the
  sellers' API keys and the signed payments. They can drop or delay a `/settle`. They can answer
  a `/verify` or `/settle` themselves, with `isValid: true` or `success` and a made-up
  transaction, so the seller serves without being paid. The facilitator never sees that request.
  They can set any `CF-Connecting-IP`. The facilitators trust that header (`CLIENT_IP=cloudflare`),
  so per-IP budgets on testnet and on `/discovery` mean nothing. They can answer `/supported` and
  `/health` with whatever they like: another fee account under `signers`, or a network that is
  down shown as ready.
- **Mitigation:** The router holds no key and no state, so it has nothing to sign with or to take.
  Only the payer's signature authorizes a payment, and it binds the amount and `payTo`. A payment
  changed on the way fails the facilitator's checks. Each facilitator refuses any network but its
  own (`invalid_network`), so a request sent to the wrong facilitator is not settled there. A key
  read here is revoked like a leaked one ("A key leaks"), and the revocation holds from the next
  request. Testnet's facilitator never receives a key: the router drops `Authorization` for a
  network that takes none.
- **Residual risk:** A key read here spends its owner's budgets until someone notices and revokes
  it, and nothing shows that it was read. A forged `/verify` or `/settle` answer goes unseen
  unless the seller checks the transaction on chain. A seller's server that starts while
  `/supported` is falsified keeps the false list until its next start. The router is one process
  for both networks: if it stops or hangs, both networks stop at once.

#### A flood of oversized bodies

- **Attack:** Someone sends bodies larger than 64 KiB. The router reads every byte of such a body
  before it answers its own 413, and that answer counts in no limiter.
- **Mitigation:** The router stops reading past a cap (N bytes or N seconds) and closes the
  connection. Cloudflare's upload cap bounds what comes through the edge.
- **Residual risk:** A caller that doesn't pass the edge is bounded only by the router's cap.
  The router serves both networks, so a flood slows both at once.
```

### Left to do

Parts 1 to 4 and the e2e fix are one pull request. Parts 5 and 6, the docs on what the router counts
and on `signers`, come after it. Parts 7 and 8 drop out: 0171 already plans a readiness signal per
network, and already waits for this task.

## Acceptance Criteria

- [x] A testnet-bound `/verify` and `/settle` and any `/discovery/*` request reach their
      facilitator without `Authorization`, while a pubnet-bound `/verify` and `/settle` keep it.
      Tests pin both, and ADR 0016:46-48 and the router README say so
- [x] `docs/threat-model.md` has the router's section with "Code runs in the router's container"
      and, under "The router stops", oversized and unfinished bodies, and its list at :3-6 names
      the router
- [x] Behind a router whose default network is mainnet, the gate records testnet's commit and
      takes testnet's fee account. This also holds when mainnet answers `/supported` but its
      `/health` is a 503. The gate still works against a single facilitator. The reading of
      `/supported` and `/health` is a function, and a test in `conformance/test` pins both cases
- [x] The conformance README says that a 503 on `/supported` stops the run, and 0171:63-65
      points here
- [x] `search_resources` without a network searches `PAY_NETWORK`, a test pins it, and the three
      texts say so
- [x] Whether the router limits an oversized or unfinished body is 0038's question, with the memory
      it measured; the threat model names today's bounds
- [x] The e2e suite passes against the deployed address, which is the router since 2026-12-14
- [ ] ADR 0016:72-73, `m1-spine.md:208`, `threat-model.md:683-684`, the facilitator README at :59
      and :84-85, and ADR 0007:186-188 describe what the router reads and counts, as the code does
- [ ] ADR 0016 says why the router lists `signers` per network. AD-13, `openapi.json` and its
      copy in sorobanscan-api-portal match the router
