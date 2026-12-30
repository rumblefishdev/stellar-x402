---
id: "0049"
title: "Finish FallbackRpc's switching: frozen endpoints, transport-only errors, URL-free fromUrls names, the Attempt.sent split"
type: FEATURE
status: active
owner: karolkow
milestone: 1
related_adr: []
related_tasks: ["0045", "0007", "0016"]
tags: [signer-pool, rpc, payments, priority-medium, effort-medium]
links:
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-10-16"
    status: backlog
    who: claude
    note: >
      Spawned from 0045 future work (Adam's PR #45 review, C5): `FallbackRpc.call` has the
      late-switch pattern that 0045 fixed in the upstream verify failover.
  - date: "2026-10-16"
    status: backlog
    who: claude
    note: >
      Extended from Adam's second PR #45 review: no return to the first URL (lag in the AD-22
      read), endpoint names that are full URLs, no switch logs, and the A → B → A case.
  - date: "2026-10-16"
    status: backlog
    who: claude
    note: >
      Extended from Adam's fourth PR #41 review (wrap only transport failures) and the third
      PR #45 review (a call never switches to the first URL).
  - date: "2026-10-20"
    status: backlog
    who: karolkow
    note: >
      Extended with frozen endpoints: one that keeps answering with a ledger that no longer
      advances is never switched away from, and settlements hang in `pending`. Kept here, not in
      PR #45, so every switching rule lives in one place.
  - date: "2026-10-21"
    status: backlog
    who: claude
    note: >
      Narrowed by 0045 decision 21: PR #45 made FallbackRpc own the active URL that upstream
      verify shares, with the switch counter, the return to the first endpoint and the switch logs.
      Left here: frozen endpoints, transport-only RpcUnavailableError, fromUrls names, and the
      Attempt.sent split.
  - date: "2026-10-28"
    status: backlog
    who: okarcz
    note: >
      Renamed to what 0045 left: frozen endpoints, transport-only RpcUnavailableError, fromUrls
      names and the Attempt.sent split. The late answer and the return to the first URL are done.
      Raised to medium: a frozen endpoint stalls /settle and no alarm says why.
  - date: "2026-11-10"
    status: active
    who: karolkow
    note: >
      Started with hedged reads: a read the active endpoint hasn't answered in 2 s goes to the next
      one too, and the first answer wins. Production logged 79 timeouts of the first testnet URL in
      3.5 days. The items above follow in later PRs of this task.
  - date: "2026-12-22"
    status: active
    who: karolkow
    note: >
      Hedged reads dropped and PR #233 closed unmerged: it removed the probe, the one way off a
      frozen fallback. Replaced by three rules that send no extra health checks (replaced on
      2026-12-29). Mainnet's first URL hung 30 times from 2026-12-20 to 2026-12-21.
  - date: "2026-12-29"
    status: active
    who: karolkow
    note: >
      The choice of the RPC written anew (section "How a call chooses its RPC"): the one that
      answered last is asked first, and the next one after 0.5 s. The alarm on running on a fallback
      became one on an RPC that is down.
---

# Finish `FallbackRpc`'s switching: frozen endpoints, transport-only errors, URL-free `fromUrls` names, the `Attempt.sent` split

## Summary

**Done on 2026-12-29:** a frozen, hung or failing endpoint is left (section "How a call chooses its
RPC").

**Left to do:** wrap only transport failures in `RpcUnavailableError`,
name `fromUrls`' endpoints without their URL, and split `Attempt.sent`. 0045 fixed the late
answer and the return to the first URL; the two paragraphs below describe the problem as it was
before 0045.

`FallbackRpc.call` (`packages/signer-pool/src/fallback-rpc.ts`) moved the active endpoint
whenever the endpoint that answered isn't the current one: `if (idx !== this.current)`. A call
that began on the old endpoint, before another call switched away from it, can answer late and
switch back. During a brownout that flaps the pool's and the ledger reads' traffic back to the
degraded endpoint, and `onSwitch` reports a switch for an endpoint that never failed. Switch only
when no other call has switched since this one began.

`FallbackRpc` also never leaves an endpoint that answers but has stopped advancing, never
returns to its first endpoint, names endpoints by their full URL, and logs no switches. Fix those together, in the shape 0045 gave upstream verify's failover.

**Done in 0045 (decision 21, PR #45):** `FallbackRpc` now owns the active URL that upstream verify
shares; a switch counter guards `call()`, `sendTransaction` and the shared `markFailed`, so a late
answer can't switch back (A → B → A included); with `failback` it probes the first endpoint every
60 s and returns within 2 ledgers; `main()` builds it with `RPC_URLS[i]#<fingerprint>` names and
logs `rpc_failover`, `rpc_failback` and `rpc_probe_failed`. What's left: frozen endpoints,
transport-only `RpcUnavailableError`, `fromUrls`' names (no longer used by `main()`), and the
`Attempt.sent` split.

**Lane:** Payments

## Context

- 0045 fixed the same pattern in `failoverUpstream`, first with an index guard (decision 10). Adam
  then showed that an A → B → A sequence still lets a late answer switch back with that guard,
  so 0045 uses a switch counter captured at call start (decision 12). Use the counter here too.
- `sendTransaction` already switches only while the active endpoint is still the one it used
  (`this.current === from`), which has the same A → B → A hole.
- **A frozen endpoint is never left.** `call()` switches only on a throw or a timeout. An endpoint
  whose ledger stops advancing still answers 200, so it stays active:
  - `LedgerClock` never sees a new ledger, and `confirm()` (`submitter.ts`) waits for one with no
    deadline, so the settlement stays `pending` and its channel stays held;
  - each new settlement does the same, until the pool runs out and `/settle` refuses with
    `queue-timeout` or `no-channels`;
  - `rpc_stalled_seconds` and the `rpc-stalled` alarm (0027) name the cause within minutes, but
    nothing moves calls off the frozen endpoint.

  Money stays safe. `NOT_FOUND` carries the endpoint's own `latestLedger`, so a frozen endpoint
  never makes a landed transaction look dead. A wall-clock deadline in `confirm()` would make it
  look dead, and a client that signs again then pays twice, so the fix must be in the switching.
  PR #45's probe guard (at most 2 ledgers behind) covers only the return to `RPC_URLS[0]`.
- **No return to the first endpoint** (Adam, PR #45 second review, spine :92). Upstream verify now
  returns to `RPC_URLS[0]` after a payload-free probe (0045 decision 11); `FallbackRpc` stays on
  whichever endpoint last answered. The AD-22 ledger read in `/verify` goes through it, so a
  lagging fallback reports a lower ledger, and `/verify` accepts payloads with fewer real ledgers
  left than `MIN_VALIDITY_LEDGERS`, which `/settle` then refuses.
- **Names are full URLs** (`fromUrls` uses `name: url`). An RPC URL can carry an API key, so a
  name must never reach a log. ADR 0011 (as amended by 0009) logs RPC endpoints as
  `RPC_URLS[i]#<fingerprint>` (`rpcEndpointName`), as 0045 does for upstream verify.
- **No switch logs**: `main()` passes no `onSwitch`, so a pool or ledger-read failover is
  silent, unlike upstream verify's `rpc_failover`.
- **Every all-endpoints failure becomes `RpcUnavailableError`** (Adam, PR #41 fourth review,
  fallback-rpc.ts:107). stellar-sdk throws a JSON-RPC error answer as a plain object
  (`throw response.data.error`), so a request-level error on every endpoint, such as invalid
  params on `simulateTransaction`, becomes `RpcUnavailableError("…: [object Object]")` →
  `rpc_unavailable`, with no `settlement_submit_failed` log. It used to be `unexpected` plus an
  error log.

## Implementation

- In `call()` and `sendTransaction`, capture a switch counter at call start, and switch only if
  it hasn't moved (0045 decision 12).
- Treat a frozen endpoint as failed: when the ledger sequence an endpoint reports hasn't advanced
  for `STALE_AFTER_MS` of wall-clock time, its next answer counts as a failure, and the call moves
  on with reason `stale`. Ledgers close about every 5–6 s (assumption, to confirm on testnet
  before choosing the value; 30 s is the starting point). If every endpoint is frozen, the
  `ready` field of `GET /health` (0026) is false and a log line says why. Never close a
  settlement on this signal: switching is the only change.
- Return to the first endpoint as 0045 decision 11 does: a `getLatestLedger` probe of endpoint 0
  every 60 s while off it, started beside a call, never inside one, and a return only within 2
  ledgers of the active endpoint. A call that wraps around to endpoint 0 never switches to it
  (0045 decision 16).
- Wrap only transport failures (timeouts, no response, 5xx/429) in `RpcUnavailableError`; let a
  JSON-RPC error answer through, so `/settle` logs it as before.
- `fromUrls` names endpoints with `rpcEndpointName` (`RPC_URLS[i]#<fingerprint>`), and `main()` logs switches as `rpc_failover` with
  `component: "rpc"`, the network and a URL-free reason.
- Tests: a frozen endpoint left for a live one, with a pending confirmation that then finishes;
  every endpoint frozen; the late answer, A → B → A, the probe's return and its lag guard, a log
  with no URL, and a JSON-RPC error on every endpoint that isn't `rpc_unavailable`.
- From 0009 (Adam's seventh PR #41 review, decision 58): split `Attempt.sent: "yes"` into
  accepted and refused. `/settle` now keeps a record `pending` after an unexpected error that
  follows any answered send, since `"yes"` can't tell an accepted send from a refused one; with
  the split, only an accepted one needs to.
- From 0045 (Adam's last PR #45 review), none of them blocking it:
  - The `RPC_URLS` docstring in `apps/facilitator/src/config.ts` still says the pool's reads stay
    on the URL they moved to and upstream verify fails over on its own. Since 0045 decision 21
    they share one active URL, and the pool returns to the first one too. Rewrite it to match.
  - Refuse duplicate `RPC_URLS` entries: with `a,a` failover lands on the same provider and costs
    a second 10 s.
  - `failoverUpstream` keeps going after `/settle`'s budget has answered, since `bounded()` can't
    cancel it: it tries the next URLs, reports their timeouts with `markFailed` and logs
    `rpc_exhausted` for a request already answered. Stop it once the caller gives up, for example
    with an abort signal or a deadline passed in.

## How a call chooses its RPC (2026-12-29)

Replaces the `STALE_AFTER_MS` and probe items above, and the hedged reads below.

1. Only one thing is remembered: the RPC calls start on. When it is over 0.5 s late the next one is
   asked too, and when it fails, at once. The first good answer wins, and later calls start on the
   RPC that gave it. Nothing returns calls to the first RPC by itself. Measured from the server on
   2026-12-28 and 2026-12-29, one payment check (latest ledger, simulation, upstream's own ledger
   read) took 0.28 s in the median and 0.44 s at p99, over 2303 checks.
2. A payment check reads the latest ledger and upstream's answer from the same RPC, and the expiry is
   judged against that ledger. A ledger that closed over 15 s ago is a failed answer: healthy
   endpoints answered with one at most 9.4 s old (210 reads of 5 URLs, 2026-12-21). Upstream's
   `unexpected_verify_error` is a failed answer too, and calls move when another RPC then judges the
   payment (it replaces 0045 decision 22). Any other read, simulation or send, from whichever RPC,
   counts only when the ledger it names is at most 3 behind the newest one an RPC named in an answer to a call. That
   costs no request.
3. Every call gets 10 s on each RPC, as before. It matters only when all of them are silent, since
   the next one is asked after 0.5 s. When every RPC fails the call fails with
   `RpcUnavailableError`: the payment isn't judged and can be sent again.
4. A send goes to one RPC, and the same envelope to the next one after 0.5 s of silence or at once
   on a failure. It moves no calls. An RPC that failed or hasn't answered yet may have taken the
   envelope, so a refusal or a busy answer from another one proves nothing: the pool asks by hash
   after each new ledger until the payment lands or can't any more. stellar-core answers "busy" for
   ten ledgers to an envelope that already landed; taken at its word, that kept a paid settlement
   open for 61 s in a simulation, now 6 s (2026-12-30). With no such RPC a refusal is final,
   except `txBadSeq`. A channel's number comes from its last landed transaction or from its account,
   so it is never too high: it was used already, or the RPC is behind. The pool reads the account to
   tell:
   - used: a new envelope is signed with the next number, once, `channel_sequence_refused` is logged,
     and `pool-health` fires at the first one, as `critical`;
   - behind: the same envelope is sent again after the next ledger.

   A payment that expires while its result is read by hash gets the same check, so a use while an RPC
   was in doubt is reported too. When every RPC stays busy until the bound, the next payment on the
   channel reports it; one that a sweep finishes after a restart doesn't (0127 watches the accounts).
   In a simulation with 20 channels, as in production, 240 payments a minute and the second RPC 1, 2
   or 4 s behind, this lost none of 1200 payments, with the first RPC dying or both slow in 1% or 5%
   of calls; signing again at every `txBadSeq` lost up to 57 (2026-12-30). After each new ledger
   without the envelope it is sent again, starting with the RPC after the one that answered last,
   until it lands or can't any more. `random-faults.test.ts` puts random faults on two to four
   simulated RPCs and checks that no payment lands twice, that every answer is true, and that none is
   lost while one RPC works.
   stellar-core drops a queued transaction after 4 ledgers and then refuses it for 10
   (`HerderImpl.cpp:64-65`), so a resend goes to another node. On testnet, 4 envelopes sent through
   three RPCs, twice through the first, landed once each, and 27 of 90 healthy transactions missed
   the first new ledger, so about a third of payments are sent twice (2026-12-29).
5. Every 30 s each RPC is asked for its latest ledger, also the ones calls don't go to, and no calls
   move because of it. `/health` is `ready` only while at least one gave a fresh ledger. The alarm
   `rpc-endpoint-down` fires when one or more gave none for 15 minutes. It replaces
   `rpc-on-fallback`: with no return to the first RPC, working on another one is normal.
6. The latest ledger is read from `getHealth`, not `getLatestLedger`: the same ledger and close time
   without all that the ledger holds, 207 bytes against up to 2.2 MB on mainnet. From 2026-12-23 to
   2026-12-28, 384 of mainnet's 385 switches were `getLatestLedger` (0214). `@x402/stellar` still
   calls it itself in every `exact` verify, which is why a probe of `getHealth` brought calls back to
   an RPC that hung there.
7. The logged `reason` of a failed call names the HTTP status (`http:429`) or the JSON-RPC error code
   (`rpc:-32603`), so a rate limit and a broken RPC no longer look the same; `slow` is an RPC that
   was only late.

## Hedged reads (2026-11-10, dropped on 2026-12-22)

Production, 2026-11-06 19:46 to 2026-11-09 16:09 UTC: 79 `rpc_failover` events, all
`RPC_URLS[0]` → `RPC_URLS[1]` on testnet, all `timeout`, by `getLatestLedger` (43) and
`getLedgerEntries` (36); 79 `rpc_failback`; 0 `rpc_exhausted`. A call on a slow first URL waits
10 s before the next one, and the probe brings calls back to it whatever its speed.

Measured 2026-11-09 16:39 to 17:12 UTC from a laptop, about 205 paired reads per network
(rounds the laptop's network dropped are left out): with gateway.fm first a second request after
2 s starts in 1.0% of reads, with SDF first in 64%, and its p99 falls from 10.5 s to 2.3 s. On
mainnet, sorobanrpc.com first: 0%; Ankr first: 3.4%.

| # | What is done | From | vs the task | Who does the same (checked) |
| --- | --- | --- | --- | --- |
| 1 | A read the active endpoint hasn't answered in 2 s is sent to the next endpoint too; the first answer wins | owner | beyond it | ethers v6 `FallbackProvider` (`stallTimeout`); alloy `FallbackLayer` sends to several at once |
| 2 | Hedge delay 2 s: above the p99 of the fast endpoints measured, below SDF's median | owner, from the measurement above | beyond it | ethers v6 uses 400 ms |
| 3 | Only reads outside a transaction's lifecycle are hedged: the ledger read, account entries and upstream verify. Simulate, send and poll of one transaction stay on one endpoint | owner | beyond it | js-stellar-sdk #1270, the maintainer's comment of 2026-11-06 |
| 4 | The endpoint moves after the active one loses 2 reads in a row (no answer in 2 s), and comes back after 5 good probes in a row | owner | beyond it | no standard; the same counts as another Stellar facilitator |
| 5 | A probe counts as good only when the first endpoint answers within the hedge delay, besides the 2-ledger lag check | owner | changes it | no standard |
| 6 | No cap on the number of `RPC_URLS`; one call takes at most 15 s whatever their number | owner | changes it (0045 decision 14 capped them at 3) | no standard |
| 7 | This PR series does hedging only; the items above (frozen endpoints, transport-only errors, `fromUrls` names, the `Attempt.sent` split, the three review notes) follow as later PRs here | owner | changes it | — |
| 8 | The endpoint that answers first becomes active, if it trails by at most 2 ledgers, and stays active until another one answers first; calls no longer return to `RPC_URLS[0]` on their own, so the probe goes. Replaces rows 4 and 5: the probe kept `RPC_URLS[0]` preferred, and production showed it bringing calls back to a slow endpoint (2026-11-10, 6 failovers and 5 failbacks in 10 minutes, every failback at 0 ledgers of lag) | owner, 2026-11-23 | changes it | viem `fallback` with `rank` and alloy `FallbackLayer` keep the best-ranked endpoint, with no return to the first |
| 9 | After the hedge delay the read goes to every other endpoint at once, not to the next one only: with three endpoints and the first two slow, a fast third can still win. Replaces row 1's "the next endpoint" | owner, 2026-11-23 | changes it | alloy `FallbackLayer` sends to several at once |
| 10 | The channel's sequence read is hedged like other account entries (row 3). A node one ledger behind can return an old number; the network then refuses with `txBadSeq` and the existing resync reads it again. Measured 2026-11-23: public RPCs trailed by 1 ledger in 1-2% of 129 samples each and never by 2; the only 5 `sequence-resync` points in production's CloudWatch metrics (2026-11-06 to 2026-11-25) are the alarm drill's fake ones of 2026-11-09 (`docs/monitoring.md`, Drills) | owner, 2026-11-23 | matches | no standard |
| 11 | Upstream verify is not hedged: it runs on the active endpoint, which rows 8 and 9 keep the fastest, and moves to the next one after 10 s as today. Hedging it would run the whole verify twice, double the Horizon load, and let a node a ledger behind refuse a valid payment first. Measured: 5 verify failovers from 2026-11-06, when the log begins, to 2026-12-02, all on 2026-11-10 from the return to `RPC_URLS[0]` that row 8 removes. Replaces row 3's "upstream verify"; row 6 goes with it | owner, 2026-11-23 | changes it | no standard |

### PR split

1. `signer-pool`: `FallbackRpc` hedges its reads (rows 1-3, 8-10) and drops the probe, with a
   path that never hedges for a transaction's lifecycle. Upstream verify stays as it is (row 11).

## Acceptance Criteria

- [x] Given a call that began on an endpoint before another call switched away from it, when it
      answers late, then the active endpoint doesn't change and `onSwitch` isn't called (0045)
- [x] A signer-pool test covers it, and fails with the old condition (0045)
- [x] Given an RPC that hangs, when a call starts on it, then the next RPC is asked after 0.5 s and
      later calls start there (2026-12-29; replaces 0045's probe back to endpoint 0)
- [x] Given an active endpoint whose latest ledger closed over 15 s ago, when it is read, then calls
      move to the next endpoint and the switch is logged (2026-12-22)
- [x] Given a frozen RPC that isn't in use, when the one in use is late or fails, then the frozen
      one's answer to a simulation, an account read or a status check doesn't count; nor does one
      from the RPC in use once another named a ledger over 3 newer (2026-12-29)
- [x] A read that hangs is given up after 10 s, and a payment's expiry is judged against the ledger of
      the RPC that checked it (2026-12-29)
- [x] An envelope that isn't in the next ledger is sent again after each ledger, the same one, through
      the next RPC, and never past its bound (2026-12-29)
- [x] Given an RPC that hangs or fails on a send, then the next one gets the same envelope after 0.5 s
      or at once, and a refusal ends the payment only when no RPC that send went to took it or may
      have (2026-12-29)
- [x] Given every endpoint frozen, then `GET /health` reports `ready` false and no settlement is
      closed because of it (2026-12-29)
- [x] Given one RPC of the list that gives no fresh ledger, then `rpc_endpoint_down` names it once and
      `rpc_endpoints_down` counts it, also when calls don't go to it (2026-12-29)
- [ ] No `FallbackRpc` name or log line contains an RPC URL, and each switch is logged (done for
      `main()`'s client in 0045; `fromUrls` still names by URL)
