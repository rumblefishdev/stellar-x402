---
id: "0179"
title: "Match the gate, the MCP search and the threat model to the router, and close ADR 0016's review"
type: BUG
status: completed
owner: karolkow
milestone: 3
related_adr: ["0007", "0011", "0016"]
related_tasks: ["0044", "0121", "0126", "0171", "0197"]
tags: [router, facilitator, mainnet, security, docs, priority-medium, effort-medium, platform]
links:
  - https://github.com/rumblefishdev/stellar-x402/pull/305
  - https://github.com/rumblefishdev/stellar-x402/pull/314
  - https://github.com/rumblefishdev/stellar-x402/pull/321
  - https://github.com/rumblefishdev/stellar-x402/pull/361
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
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Part 1 dropped: the router keeps passing a seller's API key on to testnet. Whether testnet
      takes a key is open (0171), and the threat model names the risk.
  - date: "2026-12-17"
    status: completed
    who: karolkow
    note: >
      PRs #361 and #396 merged, and rumblefishdev/sorobanscan-api-portal#17 for the copy of
      `openapi.json`. All nine criteria met; parts 1, 7 and 8 dropped. Follow-up: 0197, the
      facilitator serves the document itself, so the copy goes.
---

# Match the gate, the MCP search and the threat model to the router, and close ADR 0016's review

## Summary

The review of ADR 0016 (#305) left findings that the router (#314, merged 2026-12-09) and mainnet's
unit (#321) don't cover. The threat model has no entry for the router. Two more things go wrong once
0171 makes mainnet the default network: the conformance gate and the MCP server's search. The rest
is mostly docs that describe the router differently from its code. Whether the router caps its drain
of an oversized body is 0038's question. Part 1, a seller's API key that reaches testnet, is dropped
and its risk accepted. Part 2 blocks 0171. Parts 3 and 4 land before 0171 changes the default
network. Parts 5 to 8 are mostly docs.

## Context

- These are findings 2, 4, 5, 6, 7, 8 and 10 of the #305 review, re-checked on develop at
  `e01c6f32` (after #314 and #338). Findings 1 and 9 (shared Docker networks, ADR 0011's unit
  layout) are deploy changes and go on #318 and #321. Finding 3 is fixed (`router.ts:150-177`).
- 0171 already plans the gate's `commit` (0171:63-65). This task does it, and 0171 points here.
- The router is `apps/router/src/router.ts`. Its table and default network are constants in
  `apps/router/src/main.ts:8-12`.

## Implementation

1. **`Authorization` reaches testnet (finding 2): dropped on 2026-12-15, the risk accepted.** The SDK
   sends the seller's key on every `/verify` and `/settle`, whatever the network
   (`packages/sdk/src/seller/facilitator.ts:27-31`), and the router passes every header on, as ADR
   0016 says. Once mainnet takes keys, testnet's process sees keys that spend mainnet's budgets.
   The plan was that the router drops the header for a network that takes no key. It is not built:
   - whether testnet takes a key is open (0171), and if it does, the drop would turn every testnet
     payment into a 401;
   - it stops only a break-in that stays in testnet's container: root on the one server reads both
     networks;
   - with `exact`, a key moves no funds. It spends its owner's budgets and can be revoked.

   The threat model names the risk. Keys of their own for each network would end it, if the seller's
   client also picks the key by network (0171).
2. **The threat model has no entry for the router (finding 10; blocks 0171).**
   `docs/threat-model.md` mentions the router only at :636-639, and its list of what is written
   (:3-6) doesn't name it. ADR 0016:79 ("It holds no key and no state") is the only security
   statement about the router. Add a "Router" section with the entry drafted below, and name the
   router at :3-6. The security review (0121) reads the threat model, so the entry has to exist
   before that review.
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
     `threat-model.md:687-688` covers a parse of at most 64 KiB, not an unbounded read. A caller on
     the shared Docker networks never passes the edge. Today those networks hold the facilitators,
     not the router, so reaching the router is a further step. Whether to cap the drain is 0038's
     question (the owner, 2026-12-15); until then ADR 0016 and the threat model name Cloudflare's
     upload cap and the router's `requestTimeout` as its only bounds.
   - Reword ADR 0016:72-73. The router keeps at most 64 KiB and reads the rest to its end,
     then answers its own 413. Add that its 413 and its `invalid_network` count in no limiter.
   - Correct `m1-spine.md:208` and the facilitator README at :59 and :84-85. The threat model's
     passage already says it (PR #361).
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
  request.
- **Residual risk:** A key read here spends its owner's budgets until someone notices and revokes
  it, and nothing shows that it was read. A forged `/verify` or `/settle` answer goes unseen
  unless the seller checks the transaction on chain. A seller's server that starts while
  `/supported` is falsified keeps the false list until its next start. The router is one process
  for both networks: if it stops or hangs, both networks stop at once.

Oversized and unfinished bodies went into the threat model under "The router stops"; a cap on
them is 0038's question.
```

## Acceptance Criteria

- [x] The threat model names the risk that a seller's API key reaches testnet's facilitator, and why
      the router doesn't drop it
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
- [x] ADR 0016:72-73, `m1-spine.md:208`, the facilitator README at :59
      and :84-85, and ADR 0007:186-188 describe what the router reads and counts, as the code does
- [x] ADR 0016 says why the router lists `signers` per network. AD-13, `openapi.json` and its
      copy in sorobanscan-api-portal match the router

## Design Decisions

### From Plan

1. **The docs follow the router, not the other way round**: its own 413 and `invalid_network` count in
   no limiter, since a limiter needs state and ADR 0016 rules state out.
2. **`signers` by network id**: under one `stellar:*` key a reader couldn't tell which account pays on
   which network.

### Emerged

3. **Part 1 dropped, its risk accepted** (the owner, 2026-12-15): the router passes a seller's key on
   to testnet, and the threat model names the risk.
4. **Parts 7 and 8 dropped**: 0171 already planned a readiness signal per network and already waited
   for this task.

## Future Work

- The facilitator serves its OpenAPI document, so the hub needs no copy (0197).
- Whether the router caps its drain of an oversized body (0038).
