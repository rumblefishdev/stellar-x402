---
id: "0015"
title: "Wire upto settlement into the facilitator's /settle (post-T1)"
type: FEATURE
status: active
owner: okarcz
milestone: 3
related_adr: ["0003", "0005", "0006", "0013", "0015", "0017", "0018"]
related_tasks: ["0009", "0004", "0005", "0012", "0035", "0019", "0024", "0025", "0034", "0105", "0058", "0048", "0176", "0177", "0178", "0201", "0202", "0205", "0206", "0211", "0212"]
tags: [facilitator, signer-pool, upto, settlement, priority-medium, effort-medium, payments]
links:
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Split from 0009 by the 0012 M1 architecture spine: upto settlement in /settle comes after T1."
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Tagged Payments lane by 0012 (outside T1)."
  - date: "2026-10-09"
    status: backlog
    who: claude
    note: >
      Added the upto /verify rules from the 0035 security review: the allowance window bound
      (fee inflation by rent), the signature-expiry match, from != facilitator, the token from
      the requirements. related_tasks += 0035.
  - date: "2026-10-09"
    status: backlog
    who: claude
    note: >
      Added the stacked-rent measures from 0035 (330,032 stroops measured on testnet): a separate,
      higher upto fee ceiling and a keeper for the accepted tokens' instances.
  - date: "2026-10-28"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 2 and waits on 0034: work starts only once the x402 Foundation
      accepts the Stellar upto spec. Context fixed: the record, budgets and lease come from 0019,
      0024 and 0025, not 0009.
  - date: "2026-11-16"
    status: backlog
    who: okarcz
    note: >
      Added the seller check for facilitator-delegated mode: the facilitator signs the amount
      itself, so `/settle` must check that the caller owns the offer's payTo (an API key alone
      is not enough). related_tasks += 0105.
  - date: "2026-11-16"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 3. The Panel Review budget gives Tranche #2 only the spec, submitted to
      the TSC (0034). Tranche #3 holds the upstream merge, the conformance suite with a settled
      transaction per scheme, and the buffer for TSC turnaround, and all of them need this task.
      It can still start early if upstream accepts the spec during M2.
  - date: "2026-12-03"
    status: backlog
    who: okarcz
    note: >
      Took in 0058 (the upto e2e harness's account reads) in the Payments-lane cleanup before M3.
      related_tasks += 0058.
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Split out the parts that don't depend on the upto spec upstream (#3781): the token instance
      keeper (0176), the e2e harness's account reads (0177) and the catalog's schemes column
      (0178). Context brought up to date: 0024, 0025, 0105 and 0048 are done. Added "Decide before
      building" for the facilitator's consent and the seller check in delegated mode.
      related_tasks += 0048, 0176, 0177, 0178.
  - date: "2026-12-08"
    status: backlog
    who: okarcz
    note: >
      0176 not built: USDC's instance is prepaid for months and anyone's transfer tops it up, so
      the stacked rent needs only the higher upto ceiling. Measure 2 and the criteria no longer
      wait on 0176.
  - date: "2026-12-09"
    status: active
    who: okarcz
    note: Started.
  - date: "2026-12-09"
    status: active
    who: okarcz
    note: >
      Decision 1 recorded in ADR 0017 (proposed): the settlement code signs the fee account's
      address-credential entry after the claim, expiring with the client's signature.
      related_adr += 0013, 0015, 0017.
  - date: "2026-12-09"
    status: active
    who: okarcz
    note: >
      Decision 2 recorded in ADR 0018 (proposed): a stored owner → payTo link, proved once
      (SEP-53 or home_domain stellar.toml for G, SEP-45 for C), needed on testnet too.
      related_adr += 0018.
  - date: "2026-12-11"
    status: active
    who: okarcz
    note: >
      Stan's approval of #340 applied: ADR 0017 decisions 5 (a missed bound reopens once the
      client's nonce is unused) and 6 (a retired receiver authorizer accepted for one window,
      ADR 0013 and 0015 amended), ADR 0018's verifier contract for C accounts, text fixes.
  - date: "2026-12-14"
    status: active
    who: okarcz
    note: >
      Slice 2 (the simulation at /verify) decided after a testnet spike: decisions 1-5 below.
  - date: "2026-12-14"
    status: active
    who: okarcz
    note: >
      Slice 2's code review: a C client in self-managed mode had no signature check at /verify.
      Second spike: a G seller's own account can source an enforcing draft, so decisions 4-6 now
      enforce for G sellers; C client with a C seller refused; fee rule only with UPTO_VERIFY;
      stateful C wallets refused for now (0146).
  - date: "2026-12-15"
    status: active
    who: okarcz
    note: >
      Slices 1 and 2 merged: #344 (/verify for upto behind UPTO_VERIFY) and #351 (the simulation
      at /verify), both approved by Adam. #351 also took his last point (a token whose contract
      doesn't exist is refused with simulation_failed, not a 503) and, after #344's rebase-merge,
      two adaptations to develop: 0010's fixed inclusion bid and #348's required RPC_URLS. Full
      facilitator suite 1701 passed. Next: slice 3, /settle for upto.
  - date: "2026-12-16"
    status: active
    who: okarcz
    note: >
      Adam requested changes on #391 (slice 3): three paths left a seller who served unpaid.
      Decisions on each point recorded under "Decisions (review of #391)".
  - date: "2026-12-17"
    status: active
    who: okarcz
    note: >
      Adam requested changes on #393 (slice 4) at f07d3014: three blockers (an AddressV2 client
      entry never signed, a txBadSeq attempt left `sent` so the payment never reopens, a late
      `resolved` ending a reopened claim). Decisions recorded under "Decisions (review of #393)".
  - date: "2026-12-18"
    status: active
    who: okarcz
    note: >
      Slices 3 and 4 merged on 2026-12-17: #391 (/settle for self-managed upto) and #393
      (facilitator-delegated upto, the owner link and the reopen after a missed bound), both
      approved by Adam, #393 after its three blockers were rerun on testnet at its fixed head.
      Four criteria ticked: settlement through the pool, the zero amount, upto's own fee ceiling
      at /settle, the delegated owner check. Adam's notes on #393: the reopen metric's labels are
      in #393 (95396f6c); the testnet env needs checking for `free <= global` before the next
      deploy. Left: slice 5 (ADR 0018's owner proofs) and /supported, which waits on 0178 and
      0109. #391's review follow-ups are 0193.
  - date: "2026-12-23"
    status: active
    who: okarcz
    note: >
      Slice 5 merged: #407 (a G payTo's SEP-53 link) and #416 (a contract payTo's link through the
      verifier), both approved by Adam. Two fixes from his approval of #416 went in with it: an
      entry with a muxed contract address answers 400 instead of 500, and testnet's compose passes
      LINK_VERIFIER_CONTRACT_ID. #416 was merged by mistake with CI red: the compose line broke
      deploy's parity test. #429 fixed it, and develop's CI is green again. Follow-ups: 0201 (three
      points added), 0202, 0205, 0206 and 0211 (tests for muxed contract addresses in the payment
      checks). Left: `upto` in /supported on testnet with its request in openapi.json. 0178 and 0109
      are done, so what comes first is the testnet /verify with a C seller.
      related_tasks += 0201, 0202, 0211.
  - date: "2026-12-23"
    status: active
    who: okarcz
    note: >
      ADRs 0017 and 0018 accepted. ADR 0017 decision 6, signing for a retired fee account, is task
      0212, needed before delegated upto runs on mainnet. related_tasks += 0212.
---

# Wire upto settlement into the facilitator's /settle (post-T1)

## Summary

Add `upto` to the facilitator's settlement path built in 0009 for `exact`, and advertise it in
`/supported`. In T1, `upto` is only the contract and its design (0004, 0005). This task comes
after T1.

**The facilitator must consent to every `upto` settlement.** `settle_upto` calls
`receiver_authorizer.require_auth()`, which in facilitator-delegated mode is the fee account. The
pool has refused a source-account entry since `d85b041`, and since 0093 it sets no operation
source; it accepts an address entry signed by the facilitator, which the
`upto` e2e suite and `testnet-smoke.ts` already build (neither runs in CI). Choose how the
facilitator gives consent here (see "Decide before building"). Both ways need the consenting
account's medium threshold (`soroban-env-host` 30.0.0 `account_contract.rs:245`). 0048 kept the hot
key's full power (ADR 0015), so the fee account can still consent; if a later threshold change
raises its medium threshold (ADR 0015's trigger, 0133), consent must come from another account, and
clients sign that address.

## Context

- **Waits on 0034** (okarcz, 2026-10-28): start only once the x402 Foundation accepts the
  Stellar `upto` spec (#3781). Until then the design can still change, so nothing is built here.
  After that, this task is the source of 0034's upstream facilitator class.
- 0009 built `/settle` for `exact` on the pool. The rest of the path that `upto` reuses (AD-2,
  AD-6, AD-16, AD-18) comes from three other tasks, all done:
  - **0019** (done): the settlement record, its attempt states and the startup and periodic
    reconciliation of records that aren't final. An `upto` attempt goes through the same
    records.
  - **0024** (done): the spend budgets and breakers. `upto`'s higher fee ceiling (below)
    counts against them, and pubnet stays refused until 0024 lands.
  - **0025** (done): the channel lease and the shutdown drain. `upto` settles only while the
    process holds the lease, and an unsent `upto` call is refused on shutdown like an `exact`
    one.
- **0105** (done) requires an API key on pubnet's `/verify` and `/settle`; the caller reaches the
  settlement hooks as `Caller.owner` (`settlement/hooks.ts`), a registry name such as
  `operator:acme-weather`, with no link to a Stellar account yet.
- The `upto` client classes and `scheme_upto_stellar.md` go upstream later (ADR 0001); until
  then we depend on a local build.
- **Split out on 2026-12-07,** because they don't depend on the spec and can be built before
  this task starts: the token instance keeper (**0176**, not built: see "Stacked rent"), the e2e
  harness's account reads (**0177**, from 0058) and the catalog's schemes column (**0178**, from
  0032).

## Decide before building

Write both down (task note or ADR) while waiting on #3781, and build them only after it merges,
since they touch the spec's "Receiver Authorizer Modes".

1. **How the facilitator consents to `settle_upto`.** `settle_upto` calls
   `receiver_authorizer.require_auth()`. The pool refuses a source-account entry, so either the fee
   account signs an address entry (as the pool still accepts), or another account consents and
   clients sign that address. Pick one, with what each means for the medium threshold (above)
   and for the address clients put in their payload.

   **Recorded in ADR 0017 (proposed, 2026-12-09):** the fee account consents, as ADR 0015 already
   chose. The settlement code signs its address-credential entry after it wins the claim, through a
   `signAuthEntry` that checks the entry's shape, and adds it to `ContractCall.auth`; the pool
   doesn't change. The entry and the transaction share the bound `min(client's expiry, latest +
   MAX_VALIDITY_LEDGERS)`, and a planned rotation waits one window before merging (Stan's review
   of #340, 2026-12-10). A sent envelope that misses that bound reopens the payment once the
   client's nonce is shown unused, and a retired receiver authorizer stays accepted and signed
   for during that window (Stan's approval of #340, 2026-12-10).
2. **How `/settle` knows the caller owns the offer's `payTo` in facilitator-delegated mode.** Today
   an API key's owner is a registry name only. Decide where the binding between a key and a
   seller's Stellar account lives (the key registry, the catalog's offer, or a signed proof), how
   a seller proves it once, and what testnet does, where 0105 asks for no key.

   **Recorded in ADR 0018 (proposed, 2026-12-09):** `/settle` needs an API key whose owner is linked
   to the offer's payTo, checked before the claim. The facilitator stores one owner per payTo,
   proved once by a challenge: SEP-53 or the `stellar.toml` at the payTo's `home_domain` for a G
   account, a SEP-45-like proof for a C account. A new proof moves the link. Testnet asks for a key
   and a link for facilitator-delegated `upto` only, until 0171; a `stellar.toml` proof can create a
   link but not move one, and SEP-53 counts only when the master key meets medium (Stan's review of
   #340). A C account proves through a small verifier contract of ours, simulated only; a
   multisig seller whose owner left waits for a SEP-53 proof or an operator's unlink.

## Implementation

- **`/verify` for `upto`**, the rules in the contract README's "Facilitator guide › Verify".
  The 0035 security review found that today only the e2e suite's `checkClientAuth` enforces
  them, and the threat model relies on them. Refuse:
  - `allowance_expiration_ledger` past `latestLedger + ceil(maxTimeoutSeconds / closeTime)` plus a
    small margin. The payer picks it and the facilitator pays temporary rent on the nonce and the
    allowance until then, about 1.3 stroops per ledger on testnet; the furthest the network
    allows is 3.9 million stroops, refused by the fee ceiling after the seller has served. The
    contract caps it at 17,280 ledgers (ADR 0010, D11) only as a backstop.
  - **MUST:** a `signatureExpirationLedger` that differs from `allowance_expiration_ledger`. The
    host keeps a nonce entry for the client's signature until then and the contract never sees
    it, so this check is its only bound (PR #14 review);
  - **MUST:** `allowance_expiration_ledger` before the deadline's ledger, less a margin. It would
    pass verify and then fail the settlement with `Expired` after the seller has served (PR #14
    review);
  - `from` equal to the facilitator's address (the host refuses it on chain anyway);
  - a `token` other than the requirements' asset; take it from the requirements, never the
    payload, and check balance changes in the simulation, not only events (a no-op token
    "settles" with an event and no transfer).
  - Estimate ledgers from a fresh `getLatestLedger()`, never a stale anchor (PR #14 review).
  - Port `checkClientAuth` and its e2e scenarios ("facilitator refuses an allowance that outlives
    the window", "... a signature expiry that differs") as unit tests.
- **Stacked rent: don't refuse valid payments over rent** (measured in 0035, testnet report
  "The stacked worst case, measured"). A settlement where the proxy extends itself (+720) and the
  SAC extends its own instance (+54,689 ledgers), with an expiry at the cap, cost 330,032 stroops,
  over the default 250,000 ceiling; up to about 480,000 is possible for a SAC instance close to
  expiry. **A separate, higher `maxFeeStroops` for `upto`,** about 500,000 by default, or sized
  per token from its instance TTL. The facilitator pays it only on the rare settlement that
  extends; ADR 0007's spend budgets still bound the total. No keeper (0176, 2026-12-08): the
  measured case used a bench token with 3.84 days left, while USDC's instance is prepaid for
  months (134 days on mainnet, 180 on testnet, on 2026-12-08) and anyone's transfer tops it up.
- Build the `settle_upto` call from the payload and submit it through the pool (AD-2, AD-4).
- **Facilitator-delegated mode: only the seller may set the amount.** Here the facilitator signs
  the receiver authorization itself, so the chain proves nothing about who asked for the amount.
  The spec leaves it to the facilitator to authenticate the resource server's `/settle` "out of
  band" (`scheme_upto_stellar.md`, "Receiver Authorizer Modes"). Without that check:
  1. The client, who holds its own payload, calls `/settle` with amount 0 before the seller does.
     The facilitator records `(from, authorization nonce)` as settled, and the seller's own
     `/settle` is refused: served, never paid.
  2. Anyone who sees the payload (logs, a proxy) calls `/settle` with amount = the ceiling, and the
     client pays the maximum for what it didn't use.

  An API key alone (0105) is not enough, since a client can have one too. `/settle` for a
  facilitator-delegated `upto` payment must check that the caller owns the offer's `payTo` (the
  key bound to that seller's account), and refuse others before recording anything. Decide how
  that binding is kept and what testnet does, where 0105 asks for no key. Self-managed mode needs
  none of this: the seller's own signature over `actual_amount` is the proof, checked by the
  enforcing simulation and on chain.
- **Zero-amount `upto`:** submit nothing and return `transaction: ""`, as the spec allows.
  Document that the client's nonce stays unused until its deadline. This was 0007 step 5
  (0007 Emerged 2).
- The transaction's `maxLedger` (AD-22) and the fee account's entry share ADR 0017's bound,
  `min(client's signatureExpirationLedger, latest + MAX_VALIDITY_LEDGERS)`, with AD-22's
  minimum-validity check. A sent envelope that misses it reopens the payment once the client's
  nonce is shown unused (ADR 0017 decision 5).
- Advertise `upto` in `/supported` (AD-13) once it works end to end.
- The catalog's `scheme` filter (from 0032) is now **0178**: it must be done before `upto`
  settlements are cataloged.
- The `upto` e2e harness's account reads (from 0058) are now **0177**.

## Decisions (slice 2, the simulation at `/verify`)

Decided by okarcz on 2026-12-14, after a testnet spike (fresh accounts, the XLM SAC, the canonical
proxy).

1. **Facilitator-delegated mode simulates with enforcing auth, and signs nothing.** The draft's
   source is the receiver authorizer (the fee account), and its authorization is a
   source-account entry, which the transaction's signature authorizes. The simulation doesn't
   check that signature, so the host still enforces the client's entry: the spike passed a valid
   client, refused a stranger's signature (`Error(Auth, InvalidAction)`) and a used nonce
   (`Error(Auth, ExistingValue)`), and refused the same entry with a draft from another account.
   The unsigned draft sent signed by another key was refused (`txBadAuth`). A signed
   address-credential entry at the ceiling would have left a complete call with the RPC, which
   anyone reading it could land outside `/settle` (threat model). ADR 0017's "sign after the claim"
   stays. Rejected: recording in both modes (breaks the spec's MUST; a `C…` client's
   `__check_auth` only at `/settle`), and a signed entry with a short expiry.
2. **The simulation runs straight on the RPC,** as `trustline.ts` does: no channel account, no
   lease, no signer. The pool's only simulation is inside `submit()`, which signs and sends.
3. **The balance check reads `stateChanges`, SAC tokens only.** The writes may be only `from`'s and
   `payTo`'s balances by the maximum (an account entry for XLM, a trustline for an issued asset's
   `G…` holder, a `Balance` entry for a `C…` holder, every other field unchanged), the
   `(from, proxy)` allowance spent to 0, the host's nonce entries and TTLs. A token that isn't a
   SAC is refused with `unexpected_balance_change` until a decoder exists for it.
4. **The fee is checked on an enforcing simulation only.** Recording reported 624,875 stroops for a
   call that enforcing reported at 22,895, over the 500,000 ceiling, so with a `C…` seller (5) the
   fee waits for `/settle`'s enforcing simulation, before anything is sent.
   `UPTO_MAX_FEE_STROOPS`, 500,000 by default, is `upto`'s ceiling; it must be at least
   `MAX_FEE_STROOPS` only while `UPTO_VERIFY` is on, so raising `MAX_FEE_STROOPS` on a network
   without `upto` never stops the process from starting (code review, 2026-12-14).
5. **Self-managed mode with a `G…` seller enforces too,** the draft sourced from the seller's own
   account with a source-account entry, as in delegated mode (revised after the code review found
   that recording never checks a `C…` client's signature). A second testnet spike (2026-12-14, the
   repo's `test-wallet` contract as the client): from the seller, a `G…` client passed (fee
   22,898), a `C…` wallet signed by its owner passed (22,249), the same wallet signed by a stranger
   was refused (`Error(Auth, InvalidAction)`), and so was the valid wallet from the fee account;
   recording passed the stranger-signed wallet. A missing seller account is refused. A `C…` seller
   (0146) can't be a transaction's source, so it still records with no auth entries, sourced from
   the fee account (the RPC refuses recording with any: `cannot set authMode to 'record' with an
   auth footprint`): the two recorded trees must be the client's signed one and the seller's
   `settle_upto` call, a `G…` client's signature and every nonce are the earlier checks', and a
   `C…` client is refused until 0146 finds a check.
6. **Only the payment's parties write nonces, and stateful wallets wait.** A nonce entry may be
   only `from`'s or the receiver authorizer's. A `C…` wallet whose `__check_auth` writes its own
   storage is refused with `unexpected_balance_change` for now; 0146 decides whether the write
   check loosens, with a real wallet to test (code review, 2026-12-14).

## Decisions (slice 3, `/settle` for self-managed `upto`)

Decided by okarcz on 2026-12-16, before any code.

1. **One settler, with per-scheme parts.** `createSettler` keeps the one path for lookup, replay,
   claim, budget, lease, records and hooks; each scheme gives its identity (`upto`: payer and nonce
   from the client's auth entry), its checks and its contract call. Rejected: a separate `upto`
   settler, which would copy the record rules (AD-6, 0073, 0086).
2. **The owner check comes first,** before the record lookup, then the lookup and replay, the
   checks and the enforcing simulation, the claim, `beforeSubmit`, the fee account's signature and
   the submit. A stranger gets no stored answer and can't reopen a payment closed with nothing
   sent.
3. **Slice 3 settles self-managed mode only.** Facilitator-delegated mode is refused before any
   record, where the owner check will be, until slice 4 builds ADR 0018's owner link. ADR 0017's
   signing by the fee account comes with it, since only delegated mode needs it.
4. **A zero amount is recorded as settled,** sends nothing and answers `transaction: ""` and
   `amount: "0"` (the contract README's "Facilitator guide › Settle", step 2), so the same payment
   can't settle again here at a higher amount.
5. **What a self-managed settlement checks,** from the README's Settle steps 1, 3 and 4:
   re-verify against the signed `max_amount`; `payload.receiverAuthorization`, required even for
   0, is one address entry for `extra.receiverAuthorizer`, whose root is exactly this
   `settle_upto` call with no sub-invocations and whose expiry is no later than the client's; an
   enforcing simulation with both entries moves only `from` −actual and `to` +actual, leaves both
   trees unchanged, and costs at most `UPTO_MAX_FEE_STROOPS`. A reopen repeats that simulation.
   `beforeSubmit` gets `upto`'s ceiling as the most the facilitator can pay (ADR 0007).
   `/supported` doesn't list `upto` yet.
6. **Before the claim, `/settle` simulates at the actual amount, not the maximum.** One enforcing
   simulation with both signed entries checks both signatures, both nonces, the balances and the
   fee. The `/verify` simulation at the maximum isn't run again: a client whose balance still
   covers the actual charge, but no longer the maximum, would be refused after the seller served.
   The pool simulates again after the claim, as for `exact`.
7. **An `upto` refusal at `/settle` writes no `refused` row** (0086's record). The seller adds the
   amount and `receiverAuthorization` to the payload, so a row under the client's `payer:nonce`
   would answer the seller's corrected call `nonce_used`: served, never paid. Without a row the
   seller gets the reason in the response, and can retry the same entry until its allowance
   expires, after fixing its own mistake or once a client's moved-out balance is back. The claim,
   the host's nonce and the allowance's expiry still stop a second settlement. `/verify` before
   serving stays the seller's protection; a client that breaks its authorization after `/verify`
   (moves its funds, changes its signers) is the same risk as in `exact`, bounded by short windows.
8. **A zero amount skips `beforeSubmit`:** nothing is sent and no fee is paid, so there is nothing
   to reserve, and a free quota isn't spent on a charge of 0.
9. **`upto` settlements aren't cataloged** until 0178 adds the catalog's schemes column:
   `listingOf` and `onSuccess` pass them over. 0178 added the column and kept them out: a
   zero-amount `upto` settles with no ledger to list, so 0200 decides when they list.
10. **One payment is the client's entry and the actual amount** (code review, okarcz, 2026-12-16).
    The record's fingerprint leaves out `payload.receiverAuthorization`, so a seller that signs its
    entry again repeats or reopens the same payment, and its validity is the client's entry's. A
    bound that came too close while the call waited for a channel
    (`settle_upto_stellar_signature_expiration_too_soon`) sent nothing and reopens: with the
    seller's earlier expiry the seller signs again. The checks refuse a seller entry with fewer
    than 2 ledgers left before the claim. Without this a failure after the claim left the seller
    served and never paid: its re-signed entry was another fingerprint, `nonce_used`. The spec's
    Settlement reopens "for the same entry and actual amount" (SHOULD).
11. **`upto` answers with `upto`'s codes** (code review, okarcz, 2026-12-16). The pool's refusals
    about the payment take the spec's codes (`…_unexpected_balance_change`,
    `…_simulation_failed`, `…_fee_exceeds_maximum`), the bound our own
    `settle_upto_stellar_signature_expiration_too_soon`, and a replay with another amount
    `invalid_upto_stellar_payload_nonce_used`. With a `G…` client, whose signature and nonce the
    checks read just before, a host auth error in the simulation is the seller's entry:
    `invalid_upto_stellar_payload_receiver_authorization`. The reasons about the facilitator itself
    (timeouts, channels, signing, the lease, the spend lane, the transaction's result) stay
    `exact`'s, shared by both schemes.

## Decisions (slice 4, `/settle` for facilitator-delegated `upto`)

Decided by okarcz on 2026-12-16, before any code.

1. **Slice 4 is the settle side; the proofs are slice 5.** Slice 4 builds the owner → payTo link
   table, the owner check, the fee account's signed entry, the shared bound and the reopen after a
   missed bound. ADR 0018's proofs (SEP-53, the payTo's `stellar.toml`, the C account verifier
   contract) come next, in their own slice.
2. **Until the proofs exist, an operator links by hand,** with `keys link <owner> <payTo>`, refused
   on pubnet. The link records `operator` as its proof, so slice 5 can tell it from a proven one.
   Mainnet never gets a link nobody proved: the settler too counts an `operator` link on testnet
   only, however it got into the table (code review, 2026-12-16).
3. **The owner check comes first, then the signing,** the shared bound and the reopen, in that
   order: the check that stops both attacks exists before the fee account signs anything.
4. **Testnet stays keyless at `admit`, but for this one call.** `admit` reads the key for a
   facilitator-delegated `upto` `/settle` on testnet too, so one without a key gets 401
   `missing_api_key` (ADR 0018 decision 6; reworded after the code review, 2026-12-16). `/settle`
   refuses a key whose owner isn't linked to the offer's payTo with its own reason, before the
   record lookup and without a `refused` row (slice 3 decisions 2 and 7). `exact` and
   self-managed `upto` don't change.
5. **The link table has the payTo as its key:** payTo, owner, when it was linked and the proof, so
   a payTo has at most one owner (ADR 0018 decision 3).
6. **The fee account signs through `signAuthEntry`** on the signer, and the adapter checks ADR
   0017's shape itself: the credential is the fee account, the root is `settle_upto` on the
   canonical proxy, given to the signer at startup, with no sub-invocations, its arguments are the
   client's signed terms at an actual amount from 0 to the maximum, and the expiry is no later
   than the client's (arguments added in the code review, 2026-12-16).
7. **The bound comes from a fresh ledger read after the claim:** `min(client's
   signatureExpirationLedger, latest + MAX_VALIDITY_LEDGERS)` is both the entry's expiry and the
   transaction's `maxLedger`, passed to the pool for this call.
8. **A sent envelope past its bound reopens only on a strict nonce read.** The facilitator reads
   the client's nonce entry; unused reopens the record and signs a new entry for the same amount,
   and a failed read answers 200 `settle_exact_stellar_rpc_unavailable`, `retryable: true`,
   rather than guess (ADR 0017 decision 5; was "503" until the review of #393, decision 2).
9. **A retired receiver authorizer waits** (ADR 0017 decision 6). Slice 4 signs only for the
   current fee account, so the fee account must not be rotated while facilitator-delegated `upto`
   runs: a rotation would leave payments in flight unpaid. This must be built before delegated
   `upto` runs on mainnet (0212).
10. **Tests:** unit tests for each piece, and the live script gets the delegated cases: the
    client's own zero `/settle`, a stranger's `/settle` at the ceiling, and the owner's paid one.
    `/supported` still doesn't list `upto`.
11. **Step 4, an envelope that missed its bound reopens** (decided 2026-12-16): an `upto` record
    that ended `expired`, or later with a reason that reopens, reopens on the same fingerprint once
    every attempt is `dead`; the checks' strict nonce read, before the claim, refuses it if the
    nonce was used. The old hashes stay, their attempts `dead`. Reconcile judges a `claimed` record
    as one with no hash, so it can't end a reopened one while the call signs (the simplest of the
    two ways; the other, a reopen count on each attempt, needs a migration for a rare case). The
    answer advises repeating the same payment. Same branch and PR as steps 1–3. No testnet case:
    an envelope can't be made to miss its bound on demand.

## Decisions (review of #391)

Decided by okarcz on 2026-12-16, on Adam's review of #391 (slice 3). Each point of the review was
checked against the code first.

1. **A simulation that fails at the bound is the bound.** The pool's `prepare()` simulates before
   it checks the bound, so a seller entry that expires while the call waits for a channel ended
   `simulation_failed`, final: served, never paid. When the simulation fails and its
   `latestLedger` already leaves too few ledgers before `maxLedger`, the pool throws
   `LedgerBoundError`, and the payment reopens as `…_expiration_too_soon`. The simulation's
   answer carries the ledger it saw, so this needs no extra read. Rejected: a fresh ledger read
   before every simulation, and the mapping in `settle.ts`.
2. **`/verify` for `upto` reads the settlement record.** A zero amount sends nothing, so the
   client's nonce stays unused on chain and the same payload passed `/verify` again until its
   allowance expired. `/verify` reads the record under `uptoIdentityOf`'s key; any record answers
   `invalid_upto_stellar_payload_nonce_used`, one that may still reopen too: it belongs to a
   request the seller already served, which the seller settles at `/settle`.
3. **Self-managed mode caps the transaction's bound** at `min(seller's expiry, latest +
   MAX_VALIDITY_LEDGERS)`, as ADR 0017 decision 2 asks; the seller's entry doesn't change. Without
   it an envelope could hold its channel, and the shutdown drain, for up to a day. The reopen of a
   sent envelope that missed its bound (ADR 0017 decision 5) comes with slice 4 (#393), in both
   modes.
4. **The proxy's deadline bounds the envelope.** `/settle` refuses a payment with fewer than
   `SETTLE_MIN_VALIDITY_LEDGERS` ledgers' worth of seconds before its deadline, and the pool takes
   `maxTime` next to `maxLedger`, set to the deadline, so an envelope that would land late is
   dropped without a fee. This keeps 0073 decision 1: past the deadline the payload can't land
   anywhere.
5. **Wiring tests:** `createChecker` with the `"settle"` phase, and `buildSettlement` with
   `UPTO_VERIFY` on, giving the pool `UPTO_MAX_FEE_STROOPS`.
6. **Docs:** the stale comments, the README's `upto` rows in `/settle`'s answers, the retry advice
   for a zero amount whose record wasn't written (the same payment reopens) and for
   `…_expiration_too_soon` (the seller signs its entry again), and the live case that expected
   `/settle` to refuse `upto`.
7. **The review's follow-ups go to one backlog task**, not this PR.

## Decisions (second review of #391)

Decided by okarcz on 2026-12-17, on Adam's second review of #391 (at `6401b0ba`). The three
blockers were checked against the code first; Adam reproduced each on testnet.

1. **A failure at the bound reads the payer's nonce too.** Decision 1 of the first review made a
   simulation that fails within 2 ledgers of the bound a `LedgerBoundError`, for `exact` as well,
   and its reason wasn't one that reads the nonce (0141). A payment another facilitator landed was
   then told to pay again. Both schemes' `…_signature_expiration_too_soon` now read it, and answer
   `settle_exact_stellar_nonce_consumed_elsewhere` when it is used.
2. **`upto` has its own key space:** `network:upto:payer:nonce`, at `/settle` and in `/verify`'s
   lookup (`settlementKey`). An `exact` refusal writes its row before any signature is checked, so
   an unsigned `exact` payload with the client's nonce closed the seller's `upto` payment for good,
   for free. The chain still keeps one nonce to one use, whatever the scheme. No `upto` record
   exists yet anywhere, so nothing moves. A mismatch answer takes its code from the request's
   scheme. Rejected: `upto` taking over another scheme's `refused` row (the store's claim logic
   changes), and a `refused` row only after the payer's signature is proved (`exact`'s 0086
   behaviour changes on mainnet).
3. **`/verify` asks the deadline margin too.** The client picks the deadline, so `/verify` passed
   one `/settle` must refuse, and the request was served for free. The comment that said the
   deadline is still `maxTimeoutSeconds` away was wrong.
4. **Budgets and plans are checked against `UPTO_MAX_FEE_STROOPS`** while `UPTO_VERIFY` is on:
   an `upto` settlement reserves that ceiling, so a budget between the two refused every `upto`
   payment after `/verify` passed it.
5. **For `upto`, every ending with nothing sent reopens** (no hash): the spend budgets, the
   breakers, the quota, the fee ceiling, a record write, the pool's simulation and an error of ours
   too, besides 0073's. The seller has served by then and the client's entry stays valid, so a
   repeat runs the checks and the simulation again. This keeps slice 3 decision 7's promise ("once
   a client's moved-out balance is back") after the claim too. A nonce used elsewhere never
   reopens. An envelope that was sent and missed its bound reopens in #393 (ADR 0017 decision 5).
   Rejected: only the facilitator's own refusals, and recording the limit for later.
6. **The retry advice reads the deadline:** past it the payment can land nowhere, so "sign a new
   payment" at once; closer than the margin, nothing is repeatable here.
7. **Tests for the mutants that survived:** the pool's time bound with both bounds, the resend
   loop's stop with a later `maxTime`, `upto`'s nonce used elsewhere, the `nonce_used` advice,
   `/verify` refusing `rejected` and `expired` records, and a channel hold that ends by its time
   bound first (`pastBound` already did; only the test was missing).
8. **Docs:** decision 2 of the first review reads "any record"; `/verify`'s message tells the seller
   to settle at `/settle`; the README's rows and "`upto` after serving"; the stale threat-model
   text. The review's follow-ups are task 0193.

## Decisions (review of #393)

Decided by okarcz on 2026-12-17, on Adam's review of #393 (slice 4, at `f07d3014`). Each point was
checked against `25066745`, after the rebase onto #391's second-review fixes. #391's findings 1–3
and most of finding 5 (every spend, quota and breaker refusal reopens `upto`) are fixed there.

1. **`/verify` refuses a delegated payment whose payTo has no link that counts.** It reads the
   link by the offer's payTo, with no key, and refuses before the seller serves: no link, or an
   `operator` link off testnet (slice 4 decision 2). Without it the seller served and every
   `/settle` answered `caller_not_payto_owner`. Rejected: only documenting that the link must
   exist before serving.
2. **A failed nonce read before a reopen answers 200 `rpc_unavailable`,** `retryable: true`, as the
   code already does and as every other `/settle` refusal answers; slice 4 decision 8 is reworded.
   Both refuse to guess, so neither settles twice. A test covers a read that fails or times out
   before an `expired` record reopens. Rejected: a 503.
3. **A refused entry shape is its own final reason, with a metric** (Adam's suggestion). After the
   V2 fix (point 4) only a bug of ours or an attack reaches `AuthEntryRefusedError`, so it isn't
   wrapped as `transaction_signing_failed` (`retryable: true`, read as OpenBao down). Rejected:
   the shared reason with a metric only.
4. **The client's entry may carry `AddressV2` credentials** at `/settle`, as `/verify` accepts:
   `receiverEntryProblem` reads them as `verify-upto.ts` does. V2 cases in the signer and settler
   tests.
5. **A classified error writes a sent attempt `dead`.** After `txBadSeq` and a failed rebuild, the
   last attempt stayed `sent`, so `reopen` (every attempt `dead`) refused for good while each answer
   said `retryable: true`. The pool's classified error says the envelope won't land.
6. **A late `resolved` for a dead attempt only marks attempts.** When the hash's attempt is already
   `dead` and the result isn't `success` or `failed`, `resolved()` writes the attempt and leaves the
   record, so it can't end a reopened claim whose new envelope lands. Passing the claim isn't
   enough: the record is read after the reopen.
7. **`replay()` and the budget answer treat a `claimed` record as unsigned,** as reconcile does:
   a repeat beside a reopened claim doesn't wait for, or name, the old dead hash.
8. **`linkOf` is bounded and inside the call's budget,** with tests for a lookup that fails or
   hangs.
9. **The signer pins the network passphrase at startup,** beside `uptoProxy`, and refuses an
   entry for another network.
10. **Testnet spend with delegated `upto`:** its settlements carry an account, so while delegated
    `upto` is on, testnet keeps spend records for the longest window (the monthly quota sees the
    month) and checks `free` ≤ `global` at startup. Rejected: documenting both as testnet limits.
11. **Tests for the mutants that survived,** first two payTos linked to different owners and each of
    `receiverEntryProblem`'s argument checks; then the owner check before the lookup, the delegated
    simulation check, the client's debit, the amount argument, which `upto` rejections stay final,
    and the rest of Adam's list. The `main.test.ts` "linked" case asserts one reason.
12. **Docs:** the README's reopen rows (`transaction_expired`, "never reopened", "only after the
    expiry"), the delegated `expiration_too_soon` row, "API keys on pubnet" and `openapi.json` (a
    delegated `upto` `/settle` on testnet needs a key), the self-managed `expired` advice, the
    fee account rotation limit in the runbook and 0171. The live script revokes its keys and
    unlinks; the PR body gets the delegated testnet run on the final head.

## Decisions (slice 5, the owner proofs)

Decided by okarcz on 2026-12-18, before any code.

1. **G accounts first, C accounts after.** PR 1: the challenge, the SEP-53 proof and the `keys`
   script's steps. PR 2: the verifier contract and the C account's proof. A portal page, if any,
   comes later and apart, in Adam's lane.
2. **The facilitator issues the challenge and checks the proof,** through two endpoints,
   `POST /links/challenge` and `POST /links/proof`, called with the seller's API key: the key's
   owner is the link's owner, read by the check `admit` already makes. The portal is not in the
   path, needs no RPC, and no service vouches for an owner to another. Costs: a router rule for
   the new paths, which take the network from the request, their own rate limit, and ADR 0018's
   Consequences ("the portal gets a claim flow") rewritten. Checked first against the RFP, ADRs
   0004, 0007, 0016 and 0018 and the x402 spec: none limits the facilitator to the payment
   endpoints, and `scheme_upto_stellar.md` asks for "an authenticated caller it has registered for
   that `payTo`". Rejected: the check in `packages/api-keys` called by the portal (the portal
   needs an RPC, Adam's lane); the portal alone (no proven link from the operator on mainnet).
3. **The challenge is a stored row, deleted when used,** in the same transaction that writes the
   link, and refused once expired. A captured proof can't move a link back. Rejected: a stateless
   HMAC challenge (a proof replays until it expires), HMAC plus a table of used nonces (two
   mechanisms for one).
4. **No `stellar.toml` proof in slice 5.** It covers only a multisig seller whose master key is
   below medium; an operator's link covers those until one asks, and its owner field in the file
   is still undesigned. ADR 0018 keeps it, marked not built. When it is built, the file comes
   through `guardedFetch` with a size cap and a strict parse, never through the SDK's
   `StellarToml.Resolver`, which fetches without our guard.
5. **The challenge text says all it binds, and lives 5 minutes.** Readable lines: the purpose, the
   facilitator's domain, the network, the payTo, the owner, the nonce, and when it was issued and
   expires. The wallet shows everything the signature covers. Rejected: 15 minutes (a captured
   challenge lives longer), a minimal text (more room for a phishing page).
6. **One open challenge per owner and payTo.** The row holds the nonce, owner, payTo, the exact
   text and its expiry; a new challenge for the same owner and payTo replaces the old one, and
   issuing one deletes the expired rows, so no pruning job. Rejected: many open rows with a prune,
   kept rows for audit.
7. **Both endpoints need an API key on both networks,** whatever `/verify` and `/settle` need:
   the key's owner is what gets linked. After 0171, testnet links only for operator keys.
8. **A proof may move a link, and the text says so.** When the payTo has an owner, the challenge
   adds that the link replaces the payTo's current owner, without naming it (ADR 0018 decision
   5). Rejected: a silent move, and refusing moves (against decision 5).
9. **PR 1's details** (Implementation checkpoint, 2026-12-18): a `C…` payTo is refused
   `link_payto_not_supported` until PR 2; a payTo with no account is refused
   `link_payto_not_found`; the challenge names `LINK_DOMAIN` (`x402-facilitator.sorobanscan.com`
   by default); one error code per refusal, 403 only for another owner's challenge; the logs carry
   the owner, payTo and nonce, never the text or the signature; `/links/*` has its own budget,
   `RATE_LIMIT_LINKS` (30 a window per owner). The `keys` script doesn't change: on mainnet the
   operator links through the routes with an `operator:` key, so decision 1's "the `keys` script's
   steps" is dropped.

## Decisions (code review of slice 5 PR 1)

Decided by okarcz on 2026-12-18, on the code review of PR 1 before it was opened. Each finding was
checked against the code first.

1. **A proof moves a link only from the owner its challenge saw.** The challenge row keeps the
   payTo's owner when it was issued (`seen_owner`), and the proof's upsert replaces a link only
   while it still has that owner. A link written or moved since answers 409 `link_owner_changed`,
   uses the challenge up and keeps the link, so the seller asks again and signs the warning
   (decision 8). The same conditional upsert closes the race of two proofs for a payTo with no
   link. Rejected: dropping the warning from the text, and accepting the race.
2. **Mainnet's gap is written down, not filled.** A multisig seller below medium, and a C seller
   until PR 2, can't link on mainnet, so they can't take delegated `upto` there; the README and
   ADR 0018's Consequences say so. Rejected: counting an operator's link on pubnet (slice 4
   decision 2).
3. **A seller's own unlink and list are task 0198,** not this PR.
4. **The review's patches:** a `compose()` test that the link routes are served; the owner a move
   took in the `link_proof` log; no malformed nonce in the logs; one clock reading for the expiry
   check and the store's, so a challenge that expires during the account read still links; the
   OpenAPI 400 list and the README's testnet sentence; tests for a relink by the same owner,
   `bad_request`, `invalid_network` on the proof and the shared 429; the live script drops its
   schema.

## Decisions (Adam's review of slice 5 PR 1)

Decided by okarcz on 2026-12-21, on Adam's review of #407 (at `23855e93`). Each point was checked
against the code first.

1. **The docs that disagreed with the code are fixed in PR 1** (Adam's B items): the signing step
   (`Buffer.from`, `jq -r`, the tools that sign), the key and rate-limit sentences, the route
   lists, ADR 0018's testnet and unlink lines, the openapi payTo pattern, the logs sentence, and
   the live script rerun after the review fixes.
2. **The rest are follow-ups** (Adam's C items): `keys unlink` on pubnet goes to 0198, as the
   operator's incident tool (unlinking only takes authority away); the other points go to 0201.

## Decisions (rebase of slice 5 onto 0171's key on both networks)

Decided by okarcz on 2026-12-23, while rebasing #407 onto develop after #370 (0171, 0194).

1. **The link routes ask for their key by the network their body names.** #370 made both Stellar
   networks require a key and dropped `admit`'s `keyWanted`, which the link routes used to always
   ask for one (`keyWanted: () => true`). `admit` now takes `networkOf`, where the body names its
   network: `paymentRequirements.network` by default, the top-level `network` for `/links/*`. One
   rule everywhere: a Stellar network means a key. Rejected: an option on `admit` that always asks
   for a key (a second rule, a day after #370 removed one), and a key check of the link routes' own
   (the 401s, the registry read and the owner's budget written twice).
2. **A link body that names no Stellar network is refused without a key.** It gets in as a
   malformed payment does, counted under the caller's IP against `RATE_LIMIT_LINKS`, and its
   `Authorization` header isn't read; the routes check the network before the owner and answer 400
   `bad_request` or `invalid_network`, where they answered 401 before. No challenge or link is ever
   given without a key, so decision 7 of slice 5 holds for both networks.
3. **`/settle`'s special case for facilitator-delegated `upto` on testnet is gone** with #370:
   every testnet payment needs a key, so slice 4 decision 4's rule in `admit` (`delegatedUpto`) has
   nothing left to do. The owner check in `/settle` doesn't change.
4. **Slice 5 decision 7's last sentence no longer holds** ("After 0171, testnet links only for
   operator keys"). It followed 0171's earlier plan, the portal moving to mainnet's database. #370
   went the other way: the portal writes testnet's registry, so a seller's own key links on
   testnet, and mainnet has only operator keys until both networks share a registry (0196). The
   decision itself stands: both routes need a key on both networks.

## Decisions (slice 5 PR 2, the C account's proof)

Decided by okarcz on 2026-12-21, before any code.

1. **The facilitator builds the authorization entry.** For a `C…` payTo, the challenge answer
   carries the unsigned Soroban authorization entry for `verifier.prove(payTo, challenge)`, with
   its nonce and expiry ledger; the wallet only signs it, and the proof sends it back. The
   facilitator checks that the signed entry is exactly the call it issued. Rejected: the seller
   building the call (more client code, more ways to get it wrong).
2. **The simulation's source is the fee account.** It always exists, and `upto`'s checks already
   simulate from it; it signs nothing, since nothing is sent. Rejected: an account of its own (one
   more to fund and watch per network).
3. **The verifier is immutable,** with no admin, no constructor arguments and no upgrade path, as
   `upto-proxy` (ADR 0010 D8). Its address is a per-network constant in code, with an env override
   for tests. A fix is a new deploy and a new constant; only the challenges open at that moment,
   five minutes at most, are lost, since the contract holds no state. Rejected: an admin key that
   can upgrade it (a new cold key per network under ADR 0013, and whoever holds it could ship a
   verifier that skips the check and link any C payTo), and the same with the facilitator pinning
   the wasm hash (each upgrade needs a release anyway).
4. **`prove` takes the challenge as a `String`, the full text,** so a wallet that shows the call's
   arguments shows the lines a G seller signs. The facilitator writes the text, so the contract
   checks no size. Rejected: `Bytes` (shown as hex), a 32-byte hash (unreadable to the signer).
5. **The testnet run uses `contracts/test-wallet` as the C payTo,** in a live script like PR 1's,
   with a wrong-key and a wrong-call refusal. Rejected for now: a hand-run link from a real passkey
   wallet.

6. **The verifier's TTL is watched, and renewed by hand.** It is only simulated, so no sent
   transaction renews it. The deploy extends it to the network's maximum (ADR 0010 D10). The
   facilitator reads its `liveUntilLedger` at start and every 24 hours, and logs
   `link_verifier_ttl_low` (warn) under 30 days. The runbook renews it by its ID with `stellar
   contract extend`, which any account can pay, never by rerunning `deploy-contract.sh`, whose ID
   follows the build (0109, 0203; corrected 2026-12-21). (Two lines here were stale and are
   corrected, 2026-12-22: the alarm reads a gauge, not the log line, decision 9; and an archived
   verifier still proves, so only one missing from the ledger answers 503
   `link_verifier_unavailable`, decision 1 of the code review.) Daily, not hourly: the alarm fires 30
   days ahead, so a day-old reading costs nothing. Rejected: the facilitator renewing it from the
   fee account (the OpenBao key would sign a non-settlement, a second exception to 0036 decision
   15), and a calendar step alone (a missed date shows up only as failing C proofs).
7. **The signed call is `prove(challenge)`:** `require_auth_for_args` with the text as its one
   argument, as ADR 0018 says. The payTo is a line of the text, and the facilitator checks the
   entry's address. Rejected: plain `require_auth`, signing `[payTo, challenge]` (nothing safer).
8. **The facilitator sets the entry's expiry ledger:** the latest ledger plus the challenge's five
   minutes and a margin, so the entry works as given in any wallet. `/links/challenge` reads the
   RPC for a `C…` payTo and answers 503 `rpc_unavailable` with `Retry-After` when it can't.
   Neither the nonce nor the expiry is stored: the host checks the expiry, and the used-up
   challenge row stops replays. Rejected: the wallet setting it (a wallet that signs the entry as
   given gets `link_signature_invalid`).
9. **The TTL reaches an alarm through a gauge** (found while coding, decided by okarcz on
   2026-12-21). Decision 6's "an alarm counts the log line" doesn't fit: the facilitator's alarms
   are rules on metrics, from the alarm rows in `infra/`. Each daily reading sets the
   `link_verifier_ttl_ledgers` gauge (0 when the verifier can't be found), beside the log line;
   the alarm row, its `docs/monitoring.md` section and its drill are task 0202. The first alarm
   can't come sooner than about 180 days after the deploy. Rejected: the alarm in this PR (infra
   and monitoring work in a payments PR), the log line alone (a calendar check, rejected in 6).

## Decisions (code review of slice 5 PR 2)

Decided by okarcz on 2026-12-21, on the code review of PR 2 before it was opened. Each finding was
checked against the code first.

1. **An archived verifier still proves; decision 6's 503 is for what can't.** Since Protocol 23 a
   simulation restores archived entries itself (SDF's simulateTransaction docs; 0066 relies on the
   same), so the `restorePreamble` the code read is only the RPC's fallback. `link_payto_archived`
   is gone. A verifier missing from the ledger (a testnet reset, a wrong override) or a restore
   asked by hand answers 503 `link_verifier_unavailable`, not `link_signature_invalid`; the seller
   asks for a new challenge once it is fixed. 0202's alarm drops to low priority. Rejected:
   reading the verifier's wasm hash to tell its archived code from the payTo's (a branch the RPC
   no longer takes).
2. **The live run goes through the verifier that ships.** The first run deployed its own verifier
   with `cargo build` (wasm `942224b0…`); the constant's, built by `stellar contract build`, is
   `ee427e7d…`. The script takes `--canonical` to use `LINK_VERIFIER` and records the wasm hash.
3. **The review's patches:** the mainnet gap for a C payTo written down again (until 0038); the
   TTL gauge cleared after a failed read, so it goes missing rather than stale;
   `LINK_VERIFIER_CONTRACT` checked by its checksum and refused off testnet (decision 3); tests of
   `linkContracts` (enforcing mode, the fee account), of `compose()`'s wiring per network and of
   the gauge's registration; the route's remaining refusals; and the docs' rows.

## Decisions (Adam's and Karol's reviews of slice 5 PR 2)

Decided by okarcz on 2026-12-22, on Adam's review (sent before posting) and Karol's review of #416
(at `f865dd38`). Each point was checked against the code first; three were run on testnet with a
throwaway `test-wallet` and the canonical verifier.

1. **A success must show the entry's nonce** (Adam's P1, and more than he asked). The SDK reads
   every simulation answer whose `error` isn't a string as a success, so an endpoint's `{}` linked
   an entry nobody signed: only the simulation checks the signature, and the challenge and its
   unsigned entry go to any API key that names the payTo. A proof now counts only with a `result`
   and with the entry's own nonce created under the payTo in `stateChanges`, as a real proof
   answers (testnet: one temporary nonce entry, the entry's, and nothing else). Other writes are
   ignored, so a wallet whose `__check_auth` writes its own storage still links: nothing is sent
   and `prove` moves no funds, unlike `upto` (slice 2 decision 6). Anything else answers 503
   `rpc_unavailable`, logged `link_simulation_unexpected` (error). Rejected: `result` alone
   (Adam's fix), and the nonce as the only write.
2. **The log takes the first line of the RPC's error, cut to 200 characters** (Adam's P2). The
   whole error held the event log, with the challenge's text and the signature, against slice 5
   decision 9, and a hostile wallet could size it. Rejected: the first line uncut
   (`simulate-upto.ts`), and nothing from the RPC.
3. **ADR 0018 says which wallets prove; co-signers' entries are 0205** (Adam's D1, Karol's 1).
   Only the one entry is simulated, so a wallet whose `__check_auth` calls `require_auth` on
   another address can't link. Rejected for this PR: taking extra entries (no such wallet to test
   with, and mainnet has no verifier yet).
4. **Two wallet facts are written down, not fixed** (Adam's D2): a session key the wallet doesn't
   limit to named contracts can move a link, and a passkey signs a hash, so its device shows no
   challenge text. ADR 0018's Consequences, the README's warnings and the threat model say so;
   "the wallet shows that call" (decision 7 above) now reads "a wallet that decodes the entry".
   The challenge stays a `String` (decision 4) for the wallets that do show it.
5. **The log names the endpoint; which endpoint may prove is 0206** (Adam's D3, Karol's 2). A
   contract payTo's link rests on one RPC's answer, a fallback's too. `link_proof` carries
   `endpoint`, the one calls were on once the simulation answered, and the threat model has "A
   link from the RPC's word". 0206 decides before mainnet gets a verifier (0038). Rejected for
   this PR: simulating on `RPC_URLS[0]` only, and the threat-model entry alone.
6. **The entry may carry `AddressV2` credentials** (Adam's D4, Karol's 1), as at `/verify` and
   `/settle` (review of #393, decision 4): passkey-kit upgrades the entry before it signs. The
   facilitator still issues `Address`. On testnet a V2 entry signed over its own payload passed
   and wrote the same nonce entry; a V1 signature under V2 credentials was refused.
7. **The entry lives 360 ledgers:** five minutes at a 1 s ledger, plus 60 (Adam's P6, Karol's 3).
   The challenge's five minutes then always end first, so a late proof is
   `link_challenge_expired` and never a bad signature, down to a 1 s ledger. Rejected: a separate
   answer for an expired entry (a case this removes), and keeping 72.
8. **`link_verifier_unavailable` carries no `Retry-After`** (Adam's P7): only the operator can
   fix it. `rpc_unavailable` keeps its 5 s. Rejected: a long value (a guess), and keeping 5 s.
9. **The draft's source stays the fee account** (Karol's 4; decision 2 above kept). `NULL_ACCOUNT`
   passed both cases on testnet and would drop one RPC read and a 500 path, but it is a
   simplification, not a fix, and `upto`'s simulations use the fee account. Not built.
10. **The override is `LINK_VERIFIER_CONTRACT_ID`** (Adam's P5), the name `deploy-contract.sh`
    prints, as `UPTO_PROXY_CONTRACT_ID`. The earlier sections above say `LINK_VERIFIER_CONTRACT`.
11. **The rest of Adam's list:** the README's signing step with `authorizeEntry` (P3); tests that
    `main()` starts and closes the TTL watch, of `c_verifier` in `countingOwner` and of a missing
    payTo or verifier through `linkContracts` (P4); and the docs (P8): "the call issued", not
    "the entry issued", `keys links`' `c_verifier`, the logged `link_rpc_unavailable` of a
    challenge, decision 6's stale lines, `LinkProofRequest`'s `oneOf` in `openapi.json`, and the
    PR body. The live script gets two cases: the entry as issued, unsigned, and a V2 entry.

## Decisions (the `/supported` slice)

Decided by okarcz on 2026-12-23, before any code.

1. **`UPTO_VERIFY` lists `upto` in `/supported` too.** One switch: what the facilitator advertises
   always matches what it accepts. Turning it on in the testnet deploy makes `upto` public at once.
   Rejected: a flag of its own, for a quiet trial on the server (one more setting, and the two
   could disagree).
2. **The `upto` kind's `extra` follows the spec** ("Receiver Authorizer Modes"):
   `areFeesSponsored: true`, as for `exact`, and `receiverAuthorizer`, the fee account.
3. **`openapi.json` describes `upto` in the same PR,** as accepted only on a network whose
   `/supported` lists it, so switching it on needs no second change. Rejected: a second PR on that
   day.
4. **The deployed testnet facilitator takes `UPTO_VERIFY` from the server's `.env`,** `false` when
   unset, as it takes `LINK_VERIFIER_CONTRACT_ID`: it goes off in an incident with an edit and a
   restart, and the public `/supported` shows its state. Rejected: a fixed value in `compose.yaml`.
5. **It goes on only after a promotion and 0099's rehearsal,** which changes testnet's fee account
   twice (slice 4 decision 9). The `/supported` criterion is ticked then.
6. **Switching it on takes one real payment** (code review, 2026-12-23): a small self-managed `upto`
   payment through the public address, before the criterion is ticked. `upto-settle.ts` starts its
   own facilitator, so it first needs an option to take an address. Rejected: only checking
   `/supported` and `/health`.
7. **While it is off, a payment already sent answers `unsupported_scheme` too** (code review,
   2026-12-23), with no hash, though it may have landed. The runbook says so; the restart's drain
   makes it rare. Rejected: `/settle` answering from its records while `upto` is off, a new path
   through the settlement code.

## Decisions (the `C…` seller check at `/verify`)

Decided by okarcz on 2026-12-23, before any code.

1. **One contract is payTo and receiver authorizer,** the usual smart-wallet seller: a `test-wallet`
   on testnet, as case 7 of `upto-verify.ts`. Rejected: a second payment with a `G…` payTo.
2. **An enforcing simulation confirms a "valid" answer,** with the wallet's own signature on the
   seller's part; nothing is sent. `/verify` only records here and checks no seller signature.
   Rejected: `/verify`'s answer alone, and a real settlement (0146's testnet run).
3. **Two refusals:** a stranger's signature for the client, which recording doesn't check (so
   `checkUpto`'s own check refuses it, before any simulation), and a `C…` client, refused on purpose
   until 0146. The chain isn't asked about the second: it may accept a payment `/verify` can't
   check.
4. **Two more cases after the code review** (2026-12-23), since only the valid payment had reached
   the recording simulation: a client that can't pay the maximum, refused by that simulation, and a
   payment with `AddressV2` credentials to the wallet once it holds XLM. A contract seller's first
   payment costs more, a resource fee of 235,395 stroops against 25,822 once it holds the token:
   it creates the wallet's balance entry. Every case the chain accepts must also fit
   `UPTO_MAX_FEE_STROOPS`, which `/verify` doesn't check for a `C…` seller.

Not run on testnet since stellar-sdk 17: a `C…` client paying a `G…` receiver authorizer (last in the
2026-12-14 spike, slice 2 decision 5).

## Acceptance Criteria

- [x] `/settle` settles `upto` through the pool with the same record and budget rules as `exact`
- [x] A zero-amount `upto` settlement submits nothing
- [x] `/verify` refuses an `upto` allowance that outlives the payment window or ends before the
      deadline, a signature expiry that differs from it, `from` equal to the facilitator, and a
      token other than the asset
- [x] `upto` settlements use their own fee ceiling (about 500,000 by default), and a settlement
      whose simulated fee is between 250,000 and 500,000 stroops is accepted (`/verify` side done
      in #351, `UPTO_MAX_FEE_STROOPS`; `/settle` in #391)
- [x] Both "Decide before building" points are recorded before the code that depends on them
- [ ] `/supported` lists `upto` on testnet, after 0178 and 0109 are done: a quiet proxy's rent is
      paid by hand when 0109's alarm fires (0176)
- [x] Before that, `/verify` accepts a self-managed `upto` payment with a `C…` seller on testnet
      (`upto-verify.ts` case 7, 2026-12-23, 15 of 15; an enforcing simulation agreed on each
      payment)
- [x] When `/supported` lists `upto`, `apps/router/openapi.json` describes the `upto` request, so a
      client built from the document can send `upto`'s `authorization` and `receiverAuthorization`
- [x] In facilitator-delegated mode, `/settle` refuses a caller that doesn't own the offer's
      `payTo`, before it records anything; tests cover the client's own zero `/settle` and a
      stranger's `/settle` at the ceiling
