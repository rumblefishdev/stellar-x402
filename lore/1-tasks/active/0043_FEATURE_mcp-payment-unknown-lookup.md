---
id: "0043"
title: "Find the settlement on chain when a paid MCP call ends as payment_unknown"
type: FEATURE
status: active
owner: bstruzyk
milestone: 2
related_adr: []
related_tasks: ["0037"]
tags: [mcp, dev-tools, priority-low, effort-medium]
links: []
history:
  - date: "2026-10-13"
    status: backlog
    who: karolkow
    note: "Spawned from 0037 (W315): payment_unknown leaves the agent without a transaction hash."
  - date: "2026-10-14"
    status: active
    who: karolkow
    note: >
      Work started after 0037 closed. Effort raised to medium: three PRs on the payment path.
  - date: "2026-10-15"
    status: backlog
    who: karolkow
    note: >
      Parked (W475 A). The short-authorization PR #42 was closed unmerged; the design depends on
      settlement delays we cannot know until our own facilitator runs (0009, 0026). Findings kept
      below for when it comes back.
  - date: "2026-10-28"
    status: backlog
    who: okarcz
    note: >
      0009 is done; still parked on 0026, since the delays come from our facilitator running in
      public.
  - date: "2026-11-06"
    status: backlog
    who: karolkow
    note: >
      Shape chosen: the buyer reads its own nonce on chain (the `check_payment` row below).
      Unblocked from 0026: the chain decides, whatever the delays. Waits for its grilling round.
  - date: "2026-11-30"
    status: active
    who: bstruzyk
    note: >
      Work started: first the nonce test on testnet, then the grilling round and the acceptance
      criteria.
  - date: "2026-12-02"
    status: backlog
    who: bstruzyk
    note: >
      Back to backlog: no time to work on it now. Nothing built; the plan above still stands.
  - date: "2026-12-07"
    status: active
    who: bstruzyk
    note: >
      Work restarts. Payment now goes through the SDK (0102) and 0141 added a nonce read on the
      facilitator side; first refresh the description, then the nonce test on testnet.
---

# Find the settlement on chain when a paid MCP call ends as payment_unknown

## Summary

When `call_paid_http` ends with `payment_unknown` (the signed payment left, the seller's answer did
not arrive in time), look the payment up on Stellar testnet and tell the agent whether it settled,
with the transaction hash, instead of leaving it unknown.

## Context

- 0037: after the signed payment leaves the process, any failure is `payment_unknown`; the amount
  stays counted; there is no retry (a retry signs a second payment). The purchased response is lost
  either way: x402 has no refunds and sellers do not replay answers.
- Measured 2026-10-13 on testnet: a paid call takes ~5 s (4.8–5.7 s, 3 calls), so this case is
  rare; it matters when a facilitator or seller is slow.
- The signed authorization names payer, payTo, asset, amount and an expiry ledger; after the expiry
  an unsettled payment can no longer settle, so a lookup after it is final.

## Parked (2026-10-15, W475 A)

Nothing is built. Today `call_paid_http` signs for what the seller asks (300 s cap) and answers
`payment_unknown` when a sent payment's outcome cannot be read. Come back when our own facilitator
settles payments in public (0026; 0009 is done) and its delays, queueing included, can be measured: the right shape
depends on them.

What was learned, so it need not be measured again:

- **Settlement delay on mainnet** (read-only, 2026-10-15): the main Stellar seller in the Bazaar
  catalog (560 of 585 Stellar offers, all asking 300 s), 279 settlements July–October; the
  signing ledger recovered per settlement from its expiry and the network's ledger time.
  Signing → settlement: median 12 s, p90 18 s, p95 23 s, p99 65 s, max 183 s. Settled within
  15 s 68.1%, 20 s 93.5%, 30 s 97.1%, 45 s 97.8%; 4 of 279 took over 60 s (61, 65, 180, 183 s).
- **Ledger time** (Horizon): 5.0 s this month on testnet and mainnet; on mainnet in the last
  year a mean of 5.6–5.8 s, single ledgers up to 12 s (a 300-page random sample), the slowest
  6 ledgers in a row 44 s.
- **The MCP client gives up after 60 s** (TypeScript SDK default; Claude Desktop reportedly
  cannot change it; Claude Code honours `MCP_TOOL_TIMEOUT`).
- **Upstream signs a shorter expiry if asked:** `@x402/core` passes the same offer to the scheme
  and into `accepted`, so a wrapped scheme can sign shorter while the seller sees its own terms;
  upstream verify rejects only an expiry that is too far. Our facilitator refuses fewer than 4
  ledgers left (`apps/facilitator`, `MIN_VALIDITY_LEDGERS`).
- **A used nonce is final:** Soroban refuses it a second time (`Error(Auth, ExistingValue)`); the
  entry stays readable until the later of the expiry and the minimum temporary TTL (720 ledgers on
  testnet, 17,280 on mainnet).

Shapes considered:

| Shape | For | Against |
| --- | --- | --- |
| Short authorization: expire before the call ends (PR #42, closed) | certainty within one call | ~3% of payments expire (30 s); sellers whose work outlasts ~30 s can never be paid; rests on guessed ledger and RPC times; clashes with our facilitator's 4-ledger minimum |
| 300 s and a `check_payment` tool reading the nonce (W461 C) | ~100% settle; no clock arithmetic; the agent checks when told | a second call; an agent that ignores the advice may pay twice (bounded by the limits) |
| The buyer cancels by consuming its own nonce first | certainty in ~3–5 s (testnet: works both ways) | rejected: costs the buyer XLM and a transaction per uncertain payment |

Decided while it ran, still valid: the chain decides a sent payment's outcome, not the seller's
word (W444 A, W446 A); a seller-reported hash is checked against our nonce (W435 A); no payment
journal (W447 A); no budget guards against a refusing seller (W448 A). Upstream ideas (a
request-bound nonce, receipts with a response hash, `auth-capture` for Stellar) are not part of
this task (W450).

## Decided 2026-11-06

Picked over three others, after a review of where the project uses time (wall clock or ledger
numbers):

- **Chosen:** the buyer finds the outcome of a sent payment on chain, by its own nonce. Waits on
  other servers stay in seconds: a server that doesn't answer gives no ledger number.
- **Rejected:** counting every limit in ledgers (a hung server and a halted network never end the
  wait); changing nothing (the tool says "do not pay again without checking" and offers no way to
  check); a seller that hands out the purchased response later, by the nonce (needs sellers to
  store or rebuild answers; a direction of its own).

Facts the round rests on, to check in the grilling:

- Expiry makes the outcome final, not negative: "may pay again" needs the expiry ledger closed AND
  the nonce absent. A signature is refused only when the ledger is above
  `signatureExpirationLedger` (`rs-soroban-env` auth), so `latest == expiration` isn't dead yet.
- An absent nonce means nothing once the entry's TTL ran out (the later of the expiry and the
  minimum temporary TTL, above): the tool needs the signing ledger to refuse a verdict past it.
- The 300 s cap checks the seller's `maxTimeoutSeconds`, not the ledger signed
  (`apps/mcp-local/src/pay.ts:125`); upstream signs from the RPC's latest ledger and Horizon's mean
  ledger time, so the signed window can be longer. Decoding the payload for the nonce also gives
  the signed expiry to check before sending. **Decided 2026-11-09:** the buyer checks the ledgers
  it signed before it sends, here, in this task; nothing goes upstream for now (upstream's open
  issue on the same family of skew: x402-foundation/x402#3168).
- Cheapest test, ~15 min on testnet: pay once and sign one entry that is never sent; read both
  nonce keys at the expiry ledger, one after and thirteen after.

## Acceptance Criteria

To be written when the task comes back, for the shape chosen then. Whatever the shape: the agent
learns whether a sent payment settled, from the chain, with the hash when it did.
