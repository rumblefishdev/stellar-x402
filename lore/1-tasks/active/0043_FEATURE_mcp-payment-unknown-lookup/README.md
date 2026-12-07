---
id: "0043"
title: "Find the settlement on chain when a paid MCP call ends as payment_unknown"
type: FEATURE
status: active
owner: bstruzyk
milestone: 2
related_adr: []
related_tasks: ["0037", "0044", "0102", "0141"]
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

When `call_paid_http` ends with `payment_unknown` (the signed payment left, and what happened to it
could not be read), the agent can ask the chain whether that payment settled and get the
transaction hash when it did, instead of being told "do not pay again without checking" with no way
to check.

## Context

- 0037: after the signed payment leaves the process, any failure is `payment_unknown`; the amount
  stays counted; there is no retry (a retry signs a second payment). The purchased response is lost
  either way: x402 has no refunds and sellers do not replay answers.
- The signed authorization names payer, payTo, asset, amount, a nonce and an expiry ledger. A used
  nonce is final; after the expiry an unsettled payment can no longer settle.
- What the first round measured (settlement delays, ledger time, the MCP client's 60 s, the shapes
  weighed): [R-parked-findings](notes/R-parked-findings.md).

## Where it stands on `develop` (2026-12-07, `355d1de1`)

- **Payment moved into the SDK (0102).** `call_paid_http` calls `createPayingFetch`
  (`@stellar-x402/sdk/buyer`). `payment_unknown` is `outcomeUnknown()` in
  `packages/sdk/src/buyer/fetch.ts:43`; the payload is built at `fetch.ts:106`. `PaymentError`
  carries `code`, `paid` and `cause` only: no nonce, payer or expiry ledger, so nothing after it can
  look the payment up. The 300 s cap is `MAX_AUTHORIZATION_SECONDS` (`call.ts:115`, checked at
  `:266`) on the seller's `maxTimeoutSeconds`; no code reads the ledger actually signed.
- **The agent still has no way to check.** The tool description says not to pay again without
  checking (`apps/mcp-local/src/server.ts:165`); the README sends the user to Horizon or
  stellar.expert by hand (`apps/mcp-local/README.md:244`).
- **The facilitator already reads a nonce (0141).** `createNonceLookup`
  (`apps/facilitator/src/settlement/nonce-used.ts:28`) builds the payer's temporary nonce key and
  calls `getLedgerEntries`: the read this task needs on the buyer's side.
- **A hash can be found (0141, out of its scope).** The nonce entry's `lastModifiedLedgerSeq`, then
  `getTransactions` for that ledger; it worked on testnet, where the RPC keeps 7 days
  ([R-nonce-after-expiry](notes/R-nonce-after-expiry.md)).
- **A payment can land in someone else's transaction (0141).** The money still reaches `payTo`, so
  the nonce says whether it was paid; the hash found is whichever transaction used it.
- **`payment_unknown` can be made on demand.** The Prices API on testnet answers `403` after the
  payment for a request outside its sandbox, and nothing settles (`apps/mcp-local/README.md:99`).
  0111 saw one through `x402.org` with the money moved.
- **The 0026 wait is gone.** Our facilitator runs on public testnet; since 2026-11-06 the chain
  decides, whatever the delays.
- **Our facilitator takes 4 to 66 ledgers of validity** (`MIN_VALIDITY_LEDGERS`,
  `MAX_VALIDITY_LEDGERS`, `apps/facilitator/src/config.ts:241,252`).

## Decisions

| # | What is done | From | Vs the task |
| --- | --- | --- | --- |
| 1 | The buyer finds a sent payment's outcome on chain, by its own nonce, with a 300 s window; waits on other servers stay in seconds (a server that doesn't answer gives no ledger number). Rejected: a short authorization (PR #42), counting every limit in ledgers, changing nothing, a seller that replays the answer by nonce | karolkow, 2026-11-06 | sets the shape |
| 2 | The buyer checks the ledgers it signed before it sends, in this task; nothing goes upstream for now (x402-foundation/x402#3168 is the open issue on the same skew) | karolkow, 2026-11-09 | adds to it |
| 3 | Earlier rounds, still valid: the chain decides, not the seller's word (W444 A, W446 A); a seller-reported hash is checked against our nonce (W435 A); no payment journal (W447 A); no budget guard against a refusing seller (W448 A); upstream ideas are out (W450) | 0037, 2026-10 | matches |

## Facts to check in the grilling

- Expiry makes the outcome final, not negative: "may pay again" needs the expiry ledger closed AND
  the nonce absent. A signature is refused only when the ledger is above
  `signatureExpirationLedger` (`rs-soroban-env` auth), so `latest == expiration` isn't dead yet.
- An absent nonce means nothing once the entry's TTL ran out (the later of the expiry and the
  minimum temporary TTL: 720 ledgers on testnet, 17,280 on mainnet): the answer needs the signing
  ledger to refuse a verdict past it.
- **Done 2026-12-07 on testnet** ([R-nonce-after-expiry](notes/R-nonce-after-expiry.md)): a paid
  nonce stays readable past the expiry, 720 ledgers from the ledger that wrote it; an unsent one
  never appears, and is refused once its expiry ledger has closed (`Error(Auth, InvalidInput)`);
  the entry's ledger and `getTransactions` find the transaction; the RPC keeps 7 days, so on
  testnet the entry's 720 ledgers bound the check. Not covered: landing in the expiry ledger
  itself, a read past the TTL, mainnet.

## Not yet decided

- **Where the check lives.** The data it needs is in the SDK; the tool is MCP's. The SDK could
  export a `checkPayment` any buyer uses, with MCP's tool over it.
- **What `payment_unknown` returns.** It is an error today (`isError`, code and message): the agent
  needs what to check with, either the nonce and payer in the error or an id the tool keeps.
- **Testnet only, or mainnet too.** 0044 brings MCP to mainnet; the TTL and RPC differ there.
- **`payment_rejected` too?** It also counts as spent while the authorization is valid.
- **Reuse 0141's lookup or write the buyer's own:** it lives in `apps/facilitator`, which the SDK
  does not depend on.

## Plan

1. ~~The nonce test on testnet~~ (done 2026-12-07, above).
2. The grilling round: the facts and open points above; then the acceptance criteria.
3. SDK: hand out the payment's nonce, payer, network and expiry ledger with `payment_unknown`;
   check the signed ledgers before sending (decision 2).
4. The check (SDK and/or MCP tool) answering one of: settled with its hash; not settled, final;
   pending until ledger X; no longer knowable.

## Acceptance Criteria

To be written after the grilling. Whatever the shape: the agent learns whether a sent payment
settled, from the chain, with the hash when it did.
