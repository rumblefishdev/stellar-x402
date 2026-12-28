---
id: "0167"
title: "Answer /settle with success or failure only, never settlement_pending"
type: FEATURE
status: active
owner: karolkow
related_adr: ["0011", "0006"]
related_tasks: ["0073", "0074", "0148", "0131", "0124", "0153", "0086", "0196"]
tags: [settlement, payments, money-path, effort-large, priority-medium]
links:
  - https://github.com/rumblefishdev/stellar-x402/pull/175
history:
  - date: "2026-11-30"
    status: active
    who: karolkow
    note: >
      Spawned from 0074's review of #175: a seller told "pending" can give up while the
      transaction still lands, so the payer pays for nothing. Activated at once.
  - date: "2026-12-01"
    status: active
    who: karolkow
    note: >
      Premise review: pending may be the right first answer; the goal is open until the owner
      decides between the options below.
  - date: "2026-12-07"
    status: active
    who: karolkow
    note: >
      The one place for the rule on which ended records reopen on the identical payload (okarcz's
      backlog cleanup): 0124 superseded and folded in here, 0148 and 0153 wait for the rule.
      Which of the tasks' decisions holds is the owner's call, not yet made.
  - date: "2026-12-22"
    status: active
    who: karolkow
    note: >
      Two inputs added: the time limits of the seller and the facilitator are in the wrong order, and
      whether a buyer may fetch a lost answer again is decided here.
---

# Answer /settle with success or failure only, never settlement_pending

## Summary

When `/settle` runs out of its budget before the network has a result, the facilitator answers
`settlement_pending` with the hash. The seller's library retries once, then treats a second
pending as a failure, while the transaction can still land for minutes. The goal: every answer
is final, success or failure, so a seller never refuses a resource for a payment that later lands.

## Context

- The budget is 30 s by default, 1–80 s allowed (ADR 0011, `config.ts`). The seller's library
  times out a facilitator call after 90 s (`@x402/core` 2.31.0, `DEFAULT_TIMEOUT_MS`); the load
  balancer after 120 s (ADR 0011). source
- `@x402/core` 2.31.0 `settleWithPendingRetry` retries a pending answer exactly once, with no
  wait, and returns the second answer as it is. A repeat waits up to `SETTLE_TIMEOUT_MS` (20 s)
  for the result (`config.ts`). source
- A transaction stays landable until its ledger bound, which equals the payer's auth expiry
  (0073 decision 1), up to `MAX_VALIDITY_LEDGERS` (66, about 5.5 min). source
- The loss case: the budget ends, the seller hears "pending, X", its one retry hears pending
  again, it serves nothing; X lands later and the payer has paid. #175 added one more way to reach
  "pending, X" (a hash stored just as the budget ended is now sent). derived
- How often: mainnet x402 settlements, 725 of them, 2026-11: 99.7% landed within 4 ledgers of the
  facilitator building the transaction, not of the payer signing. Measured again on 2026-12-22,
  1,111 `exact` payments since 2026-07: from the build, 99.4% within 10 s and 99.8% within 30 s, 2
  took about 184 s; from the signing, inferred from the expiry (1,103 of them), 76% within 15 s,
  95% within 20 s, 98.5% within 30 s, the longest 110 s. Payments that never landed can't be seen
  this way. Ledgers average 5.0 s over the last 30 days (explorer database).
  Our own count of budget answers (`settlement_budget_exhausted_total`) is not measured yet.
  measured

## The idea, and what it must also solve

1. **The transaction expires before the answer is due.** The facilitator builds the transaction,
   so it can set its time bound to the answer deadline, shorter than the auth expiry. Then at the
   deadline the network either has the transaction or never will: the answer is final.
2. **The payer's signature outlives our transaction.** The signed authorization stays valid until
   its own expiry, so anyone holding it could still put it on chain after we answer "failed". A
   failure is final only together with a rule for that window, e.g. 0148 (repeat the same payment
   rather than sign a new one, so the nonce lands at most once).
3. **Earlier decisions it changes:** 0073 decision 1 (ledger bound = auth expiry), decisions 3
   and 5 (an unsent payment is retried as is while its auth is valid). ADR 0011's pending answer.
4. **Waiting longer alone is not enough:** the budget can grow to about 80 s, below the seller's
   90 s, but a transaction valid for 5 minutes can still land after any answer we give.

## Cases left open by #175, closed by this task

Found by two reviews of #175 on 2026-11-30; neither costs money (the seller's retry gets a failure,
the payer is not charged), and both go away with the pending answer.

- **A named hash the pool times out.** The pool gives `onSigned` 5 s (`onSignedTimeoutMs`,
  `submitter.ts:374`, the default). #175 adds a wait of up to the store grace (1 s) for the budget
  answer. A hash write of about 4 s or more then makes the pool give up: the answer named the
  hash, and it is not sent. derived
- **A store-failed budget answer names the hash being written.** When the store gives the budget
  answer no reply, the answer names `call.signing`, set before `addHash`. If that write fails, the
  named hash is never sent. Pre-existing. derived
- **A success mark bounded by the store grace.** `markSuccessAnswered` gets 1 s
  (`settle.ts:447`, `STORE_GRACE_MS`) even with most of the budget left; a slower mark answers the
  success unmarked (0019 decision 9), and during a lease handover another process's repeat could
  answer it too. derived
- Also wanted, not yet built: a count of hashes sent after a budget answer, and a test of a store
  timeout, a late `addHash` that lands and a repeat in between.

## Premise review (2026-12-01), the goal still open

A review given only this goal and its sources found "pending" may be the right first answer, and
"never pending" (acceptance criterion 3) a solution rather than the goal: no payment should land
after the last answer the seller's library acts on.

- The x402 spec defines `settlement_pending` as non-terminal; it must carry `transaction` and
  `network` so the caller can reconcile on chain (x402-specification-v2.md §9). source
- `@x402/core` 2.31.0 `settleWithPendingRetry` retries once with no wait; its doc says "the
  mechanism layer owns any bounded waiting", so the facilitator's repeat is meant to wait. Go and
  Python do the same. source
- Upstream's own Stellar facilitator polls up to `maxTimeoutSeconds`, then answers a terminal
  `transaction_failed` with the hash, though the transaction can still land. source
- Where sellers run: AWS API Gateway HTTP API at most 30 s, ALB and nginx 60 s by default,
  Cloudflare 125 s; the seller library's own client 90 s. A final answer inside 30 s fits only
  narrowly (about 25–28 s). source, derived
- `settlement_budget_exhausted_total` is a Prometheus series on the VM since 0139, read in Grafana,
  not in CloudWatch, so criterion 1 is measured there. measured

Options, deferred by the owner on 2026-12-01:

- **A, hybrid:** the first answer may be pending; the repeat waits until the transaction lands or
  passes its ledger bound, and the bound is set so the first call and the repeat fit inside the
  library's 90 s. The repeat's answer is final. Changes 0073 decision 1 and the rule that the
  repeat's wait is at most the budget (`config.ts`).
- **B, final only:** this task as written; the transaction's bound ends before the answer.
- **C, upstream:** the seller library retries pending with a wait until the transaction's bound.
  Logged as an upstream improvement, not ours to build.
- **D:** measure criterion 1 first and build nothing before it.

## The seller gives up before the facilitator answers (2026-12-22)

The time limits are in the wrong order, so the answer with the hash never reaches our own sellers.

- Both sellers the team runs give one facilitator call 25 s (`FACILITATOR_TIMEOUT` in each `x402.rs`).
  The facilitator answers `settlement_pending` with the hash only after its budget, 30 s by default.
  At 25 s the seller answers 502 with no hash, while the transaction can still land. source
- 25 s was chosen to fit under API Gateway's 29 s, and it bounds one call, not the request: `/verify`,
  `/settle` and the repeat after a pending answer can together pass 29 s. source
- The 29 s is a default, not a fixed limit: both gateways are Regional REST APIs, and AWS raises the
  integration timeout for those on request, perhaps for a lower account throttle quota (API Gateway
  quotas). An HTTP API stops at 30 s for good, so a seller elsewhere may not have the choice. source
- Upstream's seller library waits 90 s for one call (`DEFAULT_TIMEOUT_MS`), its Go middleware 30 s.
  source
- Over the last 29 days neither seller timed out on `/verify` or `/settle`, in 104 paid requests, and
  testnet's facilitator ran out of its budget 0 times in 30 days. The two facilitator failures
  logged were `/supported` reads on 2026-12-02. measured
- Waiting longer gains little: 99.8% land within 30 s of the build, and the two slower ones took
  about 184 s. The order matters more than the length: the facilitator has to answer before the
  seller stops listening, and the seller before its gateway does. derived

This is the "one deadline for the whole paid request". The sellers start on mainnet without it (0196,
the owner, 2026-12-22). The design sets the facilitator's budget, the repeat's wait and the seller's deadline together.

## A paid answer that never reaches the buyer (2026-12-22)

A buyer that loses the connection after the payment landed has paid and has no data: a repeat of the
same payment gets 402, because `/verify` refuses the used nonce. Final answers alone don't fix it.
Whether the buyer may fetch the data again is decided here. Until then it stays as it is.

- How often: from 2026-11-30 to 2026-12-22 every one of the 104 transfers to the two sellers on testnet
  has its "payment settled" line. That shows the data was sent, not that it arrived. measured
- The loss is one request's price, 0.001 to 0.005 USDC at the two sellers today. source
- **The same payment is no proof of the same buyer.** A landed payment can be rebuilt from the chain
  and the seller's public terms, so a repeat must carry something that is never on chain. Honouring a
  repeat without it would give the data to anyone. measured

Options:

- **A secret receipt number:** the seller puts a random value in the 402, standard clients echo it, and
  a repeat with it gets the data. Needs a limit on repeats and on time, a check of the resource's
  URL, and the value kept out of the logs. A try to collect someone else's data has to fail before
  the merge.
- **A new wallet signature** (upstream's `sign-in-with-x`): the strongest proof, but upstream
  describes it for EVM and Solana only.
- **As today:** the buyer pays again.

## One rule for repeating an ended record

This task decides, in one place, which ended settlement records reopen on the identical payload
and what `/verify` and `/settle` answer then. 0148 and 0153 wait for it: the rule decides whether
each is built or closed. 0124 is folded in here. The rule goes into ADR 0006.

What the tasks said, and where they pull apart:

- **0086 (merged, #205):** every refusal of the checks is a final `refused` record, in `/verify`
  and `/settle`; a refused payment never settles through the facilitator. source
- **0153:** a breaker's refusal in `/verify` records nothing (`main.ts`: `verifyWithBreakers`
  wraps `verifyWithRefusals`), so the same payment can settle once the breaker closes. Goes the
  way of 0086. source
- **0148, decisions 1 and 2:** a record whose transaction spent no nonce (simulation refusal,
  on-chain failure, submission refusal) reopens on the identical payload, 0141's codes excluded;
  we never confirm a payment another transaction made. A case after our send; item 2 above names
  it as a candidate. source
- **0124 (superseded), its decisions as they stood:**
  1. a record that ended with nothing sent reopens by default, also for a reason nobody listed
     (`UNSENT_REASONS` goes);
  2. no refusal without a send ends a payment for good: budgets, breakers, fee, simulation, hook
     errors, `unexpected_settle_error` included;
  3. `extra.retryable` says per reason whether a repeat can succeed: `false` for a refusal the
     same payload always gets and for a spend budget, whose 24 h window outlasts the auth entry.

  0124's decisions 1 and 2 and 0148's decision 1 reopen records; 0086 and 0153 keep refusals
  final. Which holds where is not decided yet. source

## Acceptance Criteria

- [ ] Our facilitator's share of budget answers is measured (testnet and, once live, mainnet)
- [ ] The design for items 1–3 is decided, with peers and upstream compared
- [ ] `/settle` never answers `settlement_pending`; a test on real PostgreSQL shows a transaction
      that would land after the deadline is refused by the network and answered as a failure
- [ ] A failure answer says what the payer may do next without paying twice
- [ ] One rule says which ended records reopen on the identical payload (no send, no nonce
      spent, a refusal of the checks or a breaker) and what `/verify` and `/settle` answer, and
      ADR 0006 records it; 0148 and 0153 are rewritten to it or closed
- [ ] From 0124: the rule says what happens to a record that ended with nothing sent for a
      reason not defined today
- [ ] The facilitator answers before the seller stops waiting, and the seller before its gateway cuts
      the request, for the whole paid request; a test with a slow settlement shows the seller's answer
      carries the hash
- [ ] Whether a buyer may fetch a lost answer again is decided, with its reason
- [ ] ADR 0011 and the 0073 decisions it changes are amended
