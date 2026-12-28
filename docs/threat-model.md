# Threat model

Written so far: the `upto` contract, `/verify` RPC failover, auth-entry expiry, settlement fees
(what `/settle` can cost the facilitator: spend budgets, breakers, fee griefing with failed
transactions), API keys, the facilitator key, the router, monitoring, Bazaar search and the MCP
server that pays. Planned: catalog integrity, auth-entry validation, SSRF in the facilitator's own
requests to sellers.

## `upto` contract

Scope: `contracts/upto-proxy` ([README](../contracts/upto-proxy/README.md),
[ADR 0010](adr/0010-upto-proxy-design.md)) and the facilitator rules it relies on. The facilitator
itself is covered separately.

### Assets and trust

- **The payer's tokens.** The client authorizes up to `max_amount` of one token, to one
  recipient, with one receiver authorizer, within a time window.
- **The seller's payment.** The seller serves first. In self-managed mode it signs the actual
  amount itself; in facilitator-delegated mode it relies on the facilitator to settle the amount
  it asks for.
- **The facilitator's XLM.** It pays every transaction fee and fee bump.

What each party must trust:

- **The client trusts the seller and its facilitator up to the ceiling.** The contract enforces
  `actual_amount <= max_amount`, not that the charge is fair. This is inherent in `upto` on every
  network; short windows limit the exposure.
- **Nobody trusts the contract's operator**, because there is none: no admin, no upgrade, no held
  funds.
- **Everyone trusts the token contract they chose.** The proxy accepts any SEP-41 token.

### Threats

#### Front-running

- **Attack:** Someone who sees the client's signed entry (in the payload, or in a pending
  transaction) settles it first, for example for 1 stroop, cheating the seller.
- **Mitigation:** The client signs `receiver_authorizer`, and the contract calls
  `receiver_authorizer.require_auth()`; that authorization covers `actual_amount`. Without the
  receiver authorizer's signature, a submitter fails with `Error(Auth, InvalidAction)` (spike S5,
  and the e2e "different facilitator" scenario). Another facilitator that rewrites
  `receiver_authorizer` to itself breaks the client's signature (e2e tampering scenario).
- **Residual risk:** None found.

#### Replay of a signed entry

- **Attack:** Submitting the same signed entry a second time.
- **Mitigation:** Soroban makes each auth entry single-use: `Error(Auth, ExistingValue)`. This is
  the only single-use check; the contract stores no nonce of its own (ADR 0010, D6). Shown on
  testnet in 0004 and again on 2026-11-12. The facilitator records `(from, auth nonce)` before
  every settlement and refuses the entry afterwards: a zero settlement never reaches the chain, and
  the record keeps concurrent `/settle` calls from paying for a duplicate (spec §8.1). The record
  reopens only when nothing was sent or the transaction ended `FAILED`; either way the host's
  nonce is unused, so the entry still settles at most once.
- **Residual risk:** None.

#### Reuse of a payment ID

- **Attack:** A client signs two entries with the same x402 `nonce`.
- **Mitigation:** None needed: `nonce` is only a payment ID, and two signed entries are two
  payments the client authorized. Both settle (e2e, 2026-11-12). Until 2026-11-12 the contract
  stored the nonce and refused the second with `NonceUsed`, which left a second seller who had
  already served unpaid.
- **Residual risk:** An indexer or seller that treats `nonce` as unique sees two settlements under
  one ID. Use the transaction hash, or `(from, auth nonce)`, as the unique key.

#### Receiver authorizer key

- **Attack:** In self-managed mode the resource server holds a hot key that authorizes the actual
  amount. Someone who steals it authorizes charges on open authorizations.
- **Mitigation:** The key can only authorize `settle_upto` calls the client already signed: the
  money goes to the signed `payTo`, at most the signed ceiling, within the signed window. It holds
  no funds. In facilitator-delegated mode the facilitator holds this authority instead, and the
  server trusts it to charge only the amount asked for; a stolen facilitator key is covered under
  "Facilitator key" below.
- **Residual risk:** A stolen key can charge every open authorization up to its ceiling, to the
  seller's own `payTo`. The exposure is the same as a dishonest seller's (see the trust note
  above), bounded by the ceilings and windows. Open authorizations are bound to the key, so it
  can't be revoked before they expire, and rotating it strands them; short windows limit both.
  Each facilitator's settlement record is its own, so in self-managed mode a server that
  zero-settled an entry at one facilitator can still charge it, within its ceiling, through
  another.

#### Blind signing by the client

- **Attack:** The client gets its entry from a simulation run by an RPC or a facilitator it
  doesn't control. A lying simulation returns a different tree, for example a plain
  `token.transfer` of the payer's balance, and a client that signs whatever came back authorizes
  it.
- **Mitigation:** The client compares the simulated tree with the one it builds from the payment
  terms and refuses to sign anything else, or builds the entry from the terms without simulation
  (README, "Getting the entry from simulation"). The e2e client does this (`signSimulatedEntry`),
  and the "client refuses a simulated tree" scenario checks it; the `@x402/stellar` client classes
  (0034) must do the same.
- **`exact`:** The same attack. Both our SDKs' buyers sign only the chosen offer's transfer:
  `packages/sdk/src/buyer/guard.ts`, which the MCP server pays through, and the Rust crate's
  `Buyer` (`BuyerError::UnexpectedAuthorization`).
- **Residual risk:** None, for a client that checks, beyond the payment it chose. With `exact` the
  RPC gets the signed transfer before the seller does, to simulate it, and can submit it until it
  expires: the same amount to the same `payTo`. The expiry counts from the latest ledger that RPC
  names, so one that lies from the start can get a signature valid for longer than the seller asked.
  If it then answers with an error, the TypeScript SDK reports that nothing was paid and gives the
  amount back to the day's budget. So an RPC that works with the seller can take more than the daily
  budget, one payment for each call the buyer makes.

#### Recipient substitution

- **Attack:** The facilitator or a relayer redirects the payment.
- **Mitigation:** `to` is signed; a changed recipient fails auth (0004 tampering scenario).
  `to == proxy` is refused (`InvalidRecipient`), so funds can't be locked in the contract.
- **Residual risk:** None.

#### Token substitution

- **Attack:** Settling in another token the payer holds or has approved.
- **Mitigation:** `token` is the first signed argument, and the `approve` sub-invocation names the
  same token. A changed token fails auth (0004).
- **Residual risk:** None.

#### Ceiling or window tampering

- **Attack:** Raising `max_amount`, moving `valid_after` or `deadline`, or extending the allowance.
- **Mitigation:** All are signed, `allowance_expiration_ledger` through the `approve`
  sub-invocation. A changed ceiling or nonce fails auth (0004). The facilitator also checks
  `signatureExpirationLedger == allowance_expiration_ledger` and the `maxTimeoutSeconds` bounds.
- **Residual risk:** None.

#### Leftover allowance

- **Attack:** After settling `actual < max`, the proxy still holds `max - actual` of allowance from
  the payer until `allowance_expiration_ledger`; after a zero settlement, the full ceiling. 0004
  measured 750,000 left after settling 250,000 of a 1,000,000 ceiling.
- **Mitigation:** Only the proxy is the spender, and it calls `transfer_from` only inside
  `settle_upto`, after a new client signature and the receiver authorizer's authorization.
  The next settlement's `approve` overwrites the value. The allowance expires with the ledger the
  client signed, at most about `maxTimeoutSeconds` ahead.
- **Residual risk:** A wallet or explorer shows an open allowance to the proxy for a few minutes. A
  non-SAC token that ignores allowance expiry keeps it longer, still spendable only by the proxy
  under a fresh signature.

#### Malicious or non-standard token

- **Attack:** A token contract re-enters the proxy, lies in events, charges transfer fees or ignores
  expiry.
- **Mitigation:** Soroban forbids re-entry. The proxy holds no funds and stores no contract data a
  token could reach.
  The facilitator lists accepted tokens in `/supported` and checks balance changes in the
  settle-time simulation, not only events.
- **Residual risk:** A bad token can only harm the payer and seller who chose it, for example a
  seller receiving less than `actual_amount` from a fee-on-transfer token.

#### Seller not paid

- **Attack:** In `upto` the seller serves before settlement, so a client can receive the service
  and then make the settlement fail: move its balance away between `/verify` and `/settle`, or
  revoke its allowance to the proxy.
- **Mitigation:** Short windows (`maxTimeoutSeconds`) and settling soon after serving. At settle,
  the facilitator re-simulates against current state, which shows a balance below the actual
  amount, and refuses before sending, so it pays no fee. Sellers can settle per request or in
  small ceilings, and refuse payers whose settlements failed.
- **Residual risk:** This is the credit risk of `upto` on every network: the seller is exposed to
  at most one ceiling per open authorization. The protocol can't prevent it; sellers price it in
  through the ceiling and the window.

#### Fee griefing

- **Attack:** A client sends payloads that pass `/verify` but fail on chain, for example by moving
  its balance away before settlement, so the facilitator pays fees for failed transactions.
- **Mitigation:** Settlement re-simulates in enforcing mode against current state, and the submitter
  refuses before sending when simulation fails; refused settlements cost nothing (all rejections in
  0004 were caught this way). Spend budgets and breakers per payer and per facilitator ([ADR
  0007](adr/0007-fee-abuse-containment.md)) bound what gets through.
- **Residual risk:** The state can still change between simulation and inclusion (a few seconds),
  and the fee is charged on failure. Bounded by the budgets. An `upto` record reopened after a
  `FAILED` transaction is resent only after a passing simulation, and the number of resends per
  entry is bounded (0015).

#### Fee inflation by rent

- **Attack:** Payments that create ledger entries (a recipient's first balance in a token, a
  client's first allowance entry, a host nonce entry with a long TTL) or extend an entry's TTL (a token
  instance whose TTL runs low, or the proxy's own instance and code) pay rent on top of the normal
  fee. A payment that touches an archived entry (the token's instance or code, a non-SAC balance,
  a C-account's SAC balance) restores it and pays its restore rent in the same fee: 0021's testnet
  run measured resource fees of 342,189 and 551,787 stroops with archived entries, against 14,278
  for live USDC.
  The payer picks `allowance_expiration_ledger`, and the facilitator pays temporary rent on the
  token's allowance entry until then: in the unit test
  `a_far_allowance_expiration_costs_the_facilitator_rent`, the furthest expiry the network allows
  costs about 14 million stroops more than one 12 ledgers ahead. The host also keeps a nonce
  entry for the client's signature until `signatureExpirationLedger`, which the payer picks too
  and the contract never sees; in self-managed mode the same holds for the server's entry and its
  `signatureExpirationLedger`. Over the fee ceiling, the settlement is refused after the seller
  has served; under it, every settlement can be made to cost up to the ceiling.
- **Mitigation:** The facilitator computes fees from a fresh simulation and caps them with
  `maxFeeStroops` (250,000 by default, ADR 0007). At verify it refuses an
  `allowance_expiration_ledger` beyond the payment window and a `signatureExpirationLedger` that
  differs from it (README, Verify step 2); at settle, in self-managed mode, it refuses a server
  entry whose `signatureExpirationLedger` is past the client's (README, Settle step 3, task 0015).
  The second check is the only bound on the signature nonce's rent, so it is required, not defence
  in depth; the facilitator's `/verify` and `/settle` for `upto` enforce both, as the e2e suite's
  `checkClientAuth` does. The contract refuses an
  expiry more than 17,280 ledgers (about a day) ahead, so even a facilitator that skips the check
  pays at most about 25,000 stroops of it (ADR 0010, D11). The proxy's own extension
  is capped at 720 ledgers per settlement, about 149,000 stroops on testnet (ADR 0010, D10).
  For `exact`, restore rent is rent too: over the ceiling the payment is refused, and when its
  transaction lists the archived entries the refusal's message names them, so anyone can restore
  them from their own account and pay again (task 0066); under the ceiling the facilitator pays it.
  The list comes from the buyer's transaction and is not checked against the chain. A payment that
  would create a C-address `payTo`'s balance of a SAC token is refused the same way, with
  `invalid_exact_stellar_pay_to_balance_missing` and the fix: the seller creates the balance once,
  from its own account (0107). On pubnet such a USDC payment has a fee of about 443,000 stroops
  and is charged about 382,000 (measured 2026-11-05 and 2026-11-23), where a typical settlement
  is charged 12,203, so rotating C-address `payTo`s can't make us pay a new USDC balance's rent.
  Rent under the ceiling is still ours to pay. Each account's settlements also count in
  its plan's fee budget per 24 hours, and the free accounts' together in `free`, whatever the rent.
- **Residual risk:** Rent depends on the entry's size and the length of the extension, so there
  is no fixed bound. When the token extends its own instance in the same settlement as the
  proxy's extension, the total goes over the default ceiling, and a valid payment is refused
  before sending. Measured on testnet: 330,032 stroops for a SAC instance extended by 54,689
  ledgers, the proxy and code by 720, and an expiry at the cap. Up to about 480,000 is possible for
  a SAC instance close to expiry (extrapolated). `upto` has its own ceiling for it,
  `UPTO_MAX_FEE_STROOPS` (500,000 by default, task 0015). A busy token
  rarely charges it: USDC's instance was prepaid for months on 2026-12-08, and anyone's transfer tops it up, so
  no keeper extends it (0176). A settlement that pays it can cost several times a normal one; the
  [testnet report](upto-proxy-testnet-report.md#known-limits) has the measured case. Pubnet's rent
  is at its floor rate while the live state is under about 2 GB (1.64 GB on 2026-11-23); at ten
  times that rate a C-address balance's TTL extension would cost 100,000 to over a million
  stroops, so settlements to or from C-addresses would at times be refused under today's
  ceiling, a question for the ceiling (0010), not the quota.

#### Nonce griefing

- **Attack:** A third party consumes a client's auth nonce to block its payment.
- **Mitigation:** Consuming it requires the client's signed entry and the receiver authorizer's
  authorization. Host nonces are keyed per address, so payers can't collide.
- **Residual risk:** None.

#### Proxy archived

- **Attack:** Not an attack: the proxy's instance and WASM entries are persistent and expire when
  their TTL runs out.
- **Mitigation:** The deploy script extends both to the network's maximum TTL (about 180 days),
  and every successful settlement extends them toward 30 days, at most 720 ledgers (about an
  hour) at a time (task 0035, ADR 0010 D10). The 0035 testnet run ended with both at the maximum.
- **Residual risk:** A deployment with fewer than about one settlement an hour runs down after
  the deploy-time extension, about 180 days; its operator must extend it again. If it is archived
  anyway, anyone can restore it, and a settlement restores it by itself at extra cost, possibly
  above `maxFeeStroops`. Open authorizations are bound to the address, so a new deployment can't
  settle them.

#### Contract bug

- **Attack:** A flaw in the immutable contract.
- **Mitigation:** Small surface (two public functions, I1–I7 tested, 12 hand-made mutations each
  caught by a test in 0003). A fix is a new deployment; facilitators switch through `/supported`,
  and open authorizations expire within minutes. A security review of the contract is planned
  (`docs/security/`).
- **Residual risk:** Until the review, the contract is unaudited. Open authorizations to an old
  address stay settleable there until they expire.

#### No client cancellation

- **Attack:** A client wants to revoke an authorization before its deadline.
- **Mitigation:** Not supported in v1 (decided by okarcz). The window is bounded by
  `maxTimeoutSeconds`, typically 60–300 s.
- **Residual risk:** For long windows, the client can't revoke. Adding `cancel` would need a new
  deployment, so it must be decided before mainnet.

#### Facilitator key rotation

- **Attack:** The facilitator changes its key while authorizations are open.
- **Mitigation:** Authorizations bind the facilitator's address, not its key. A G-account can
  rotate signers and keep its address: add the new key as a signer, remove the old one. Open
  authorizations stay valid. The channel accounts must get the same change, since the facilitator
  key is their only signer: add the new key to each channel before removing the old one.
- **Residual risk:** Only an address change drops open authorizations, and they expire within the
  window. A careless rotation that removes the old key from a channel before adding the new one
  locks that channel.

#### Smart-wallet policy

- **Attack:** A policy-based wallet signs `settle_upto` but not the nested `approve`, or the
  reverse.
- **Mitigation:** The client's tree has exactly two contexts; the spec tells wallets to allow both.
- **Residual risk:** Wallets that don't follow it can't pay with `upto`.

## `/verify` RPC failover

Scope: upstream verify's failover across `RPC_URLS` (spine AD-3, task 0045).

### Threats

#### RPC steering

- **Attack:** A client moves every user's `/verify`, `/settle` and pool traffic to a fallback RPC:
  it exhausts `RPC_URLS[0]`'s per-key quota until it answers 429. Upstream reports that as
  `unexpected_verify_error`, which moves nothing, but the shared client's next read (the AD-22
  ledger read, a pool read) fails there and moves every caller (0045 decision 21). Keeping
  traffic there needs only to keep `RPC_URLS[0]` failing.
- **Mitigation:** Calls return to `RPC_URLS[0]` only when a probe (`getLatestLedger`, no client
  payload) finds it healthy and at most 2 ledgers behind, so no payload can bring it back early or
  keep traffic away once it answers. A failure of a fallback doesn't bring it back either: calls go
  to the next fallback, or stay and probe at once (0045 decision 26). A verify call never moves the
  shared URL on an answer, and an
  odd payload's `unexpected_verify_error` doesn't move it either (0045 decision 22). A client's own
  verdict can't be chosen this way: a rejection is never failed over.
- **Residual risk:** Until the rate limit (0023), anyone can spend `RPC_URLS[0]`'s quota, and
  traffic stays on the fallback while they do. Each probe interval then costs one probe, not a
  user request. The trustline lookup (0078) adds to that: it runs on the shared client after
  upstream's `simulation_failed`, so a client can trigger it, and with `RPC_URLS[0]` at its quota
  its failed read moves every caller sooner. A payload needs the payer's one auth entry to reach
  it, so one without costs upstream's 1 call; one with a junk entry costs 2, and only a real `#13`
  costs the 3rd.

#### Lagging RPC answers

- **Attack:** A fallback RPC that trails the network by a few ledgers answers `/verify`. Besides
  rejecting valid payments, it can accept a payment the first URL would refuse: a replay whose
  nonce is used on chain but not yet on that RPC, a balance spent since its ledger, a revoked SAC
  authorization.
- **Mitigation:** For `exact`, `/verify` is advisory: `/settle` simulates again through
  `FallbackRpc` before it submits, and AD-6 refuses a nonce already used. The probe only returns to
  `RPC_URLS[0]` when it isn't lagging, and `verified` names the URL that answered, so false answers
  can be traced to it.
- **Residual risk:** A seller that serves on `/verify`'s answer alone, without `/settle`, can serve
  a payment that never settles. For `upto` (0015) `/verify` carries more weight, so its rules must
  not rely on a single RPC's view.

## Auth-entry expiry

Scope: the `exact` payer's auth entry and how long it stays landable (spine AD-6, AD-22, task 0073).

### Threats

#### An extra auth entry hides the payer's expiry

- **Attack:** A seller adds a second signed auth entry from an account it controls, valid for 60
  ledgers, next to the payer's entry signed for days. Upstream accepts it, and an expiry check
  that reads the earliest entry sees 60, so the payer's signature stays landable for days, and a
  "sign a new payment" answer given once the extra entry expires invites a second payment.
- **Mitigation:** `/verify` and `/settle` refuse any address-credential entry that isn't the
  payer's (`…_payer_auth_entries`, 0073 decision 21), so every expiry the facilitator reads is
  the payer's.
- **Residual risk:** None known.

#### A refused payment settles after its payer signed again

- **Attack:** A payment P1 is refused before the claim. The seller has its payer sign P2, which
  settles. P1 is then sent again, by a seller retrying with backoff or by anyone holding it, once
  the reason it was refused no longer holds (fees drop, the payer tops up or adds a trustline, the
  ledger gap closes), and settles too.
- **Mitigation:** Every refusal of the checks for a payload with a key is recorded as a final
  `refused` record (0086), in `/verify` and in `/settle`, so P1 never settles through us; the
  answer says to sign P2 only once P1's auth entry has expired. `/verify` answers 503 when it
  can't record the refusal. A resource asking for more than the cap fits stays refused on its
  `maxTimeoutSeconds` anyway (0073 decision 22). The record is kept until P1's expiration ledger
  has closed: the checks can refuse P1 for its fee before any expiry check. That ledger comes
  from the payload alone, before any signature check, so a refusal whose auth entry expires more
  than 720 ledgers ahead isn't recorded (0156): otherwise junk payloads signed by throwaway keys
  could keep rows for good. Its answer still says to wait for P1's expiration ledger.
- **Residual risk:** Whoever holds P1 can submit it on chain without us until its auth entry
  expires; the answer's wait covers a seller that follows it. P1 with another payload under the
  same key (an edited `maxTimeoutSeconds`) is answered `…_nonce_already_used`, and its nonce
  makes only one of them land. During a rolling deploy, a process of the release before reads a
  `refused` record as open and answers `settlement_pending`, without settling it. A breaker's
  refusal in `/verify` isn't recorded and has the same path once the breaker closes. P1 signed
  more than 720 ledgers ahead isn't recorded either (0156), so it can settle through us once it
  passes, as it could elsewhere; a seller that waits as the answer says pays once. Junk payloads
  within the 720 ledgers still each leave a row for up to about an hour, at the rate limit's pace.
  While the latest ledger can't be read within 1 s (an RPC outage, or one a flood slows down),
  `/verify` records every refusal as before 0156, so junk gets rows until its own ledger for as
  long as that lasts.

#### A payment ended after its claim settles after its payer signed again

- **Attack:** A payment P1 ends after the claim: a refusal by the pool or a spend limit, or a
  transaction that failed or was refused, which doesn't use the auth entry's nonce. An answer of
  "sign a new payment" has the payer sign P2, which settles. Whoever holds P1 then lands it before
  its auth entry expires, through another facilitator or directly on chain.
- **Mitigation:** Every such answer names the expiration ledger and says to sign again only once
  it has closed (0082).
- **Residual risk:** The answer only guides the client: nothing stops P1 landing, so a client that
  signs early can still pay twice. A record claimed before 0073 keeps its old answer, and a release
  from before 0082, during a deploy or after a rollback, answers without the wait. MCP agents get
  no ledger, since it would come through the seller; they are told not to pay again without
  checking.

## Settlement fees

Scope: what `/settle` for `exact` can cost the facilitator, which pays every fee (AD-10), and the
spend budgets and breakers that bound it (AD-18, [ADR 0007](adr/0007-fee-abuse-containment.md),
task 0024). `/settle` accepts any SEP-41 token. It requires an API
key (0105, "API keys" below), on testnet too since 2026-12-15 (task 0171).

### Threats

#### Parallel spend of one balance

- **Attack:** A payer funded with one payment's `amount` signs N payments with N nonces and sends
  N `/settle` calls at once. Each passes both simulations, N channels submit in one ledger, and
  N−1 fail on chain at our fee. Done to USDC, the failures could also trip a breaker that refuses
  everyone's USDC.
- **Mitigation:** At most one settlement per (network, payer, asset) is in flight, enforced by
  PostgreSQL in the claim and in a reopen (0073), across instances and lease hand-overs. Another
  call waits within the settle budget, then gets `settle_exact_stellar_payer_busy` with nothing
  recorded. The next settlement's simulation sees the previous transfer, so a payment the balance
  no longer covers is refused before anything is sent. Failures count against the payer, never
  against a SAC asset.
- **Residual risk:** A payer that sends its payments one after another pays for its own failures,
  up to its budget. Fan-out from one payer in one asset is serialized, which may slow a buyer
  that pays many sellers at once.

#### A token that skips `require_auth`

- **Attack:** A wasm token whose `transfer` never calls `from.require_auth()`. Upstream checks
  only that the payer's auth entry is signed, and Soroban checks an entry only when `require_auth`
  uses it, so the payment settles with any `from` and any nonce. On testnet it settled with a
  victim as payer who never signed. Per-payer budgets and breakers then bound nothing, and records
  and the catalog carry a payer the attacker picked.
- **Mitigation:** `/settle` requires the payer's nonce key in the settlement simulation's
  read-write footprint, which the host writes only for an auth entry it matched, authenticated and
  found fresh. Without it the settlement is refused before anything is signed
  (`settle_exact_stellar_payer_not_authorized`). It works for G and C payers, SAC and wasm tokens.
- **Residual risk:** `/verify` doesn't run the check, so it accepts such a payment. Only a seller
  paid in its own forged token is fooled, and `/settle` refuses it at no cost.

#### Breaker abuse

- **Attack:** Someone makes a breaker refuse other people's payments: a payer fails a few USDC
  payments on purpose to close USDC for everyone, or pays a competing seller with failing
  payments to close its `payTo`.
- **Mitigation:** Breakers count only included, charged failures, against the party that caused
  them (attribution from the operation result and the host's diagnostic events; an event a
  contract publishes itself is ignored, so a token can't name an error of its choice). A SAC's code
  is the host's, so a SAC asset never has a breaker, and a failure that is ours counts against
  nobody. A failure on the recipient's side of a SAC transfer blames the `payTo` only for a known
  asset and only when the error names it alone; anything else blames the payer, since whoever
  issues a classic asset can wrap it in a SAC and deauthorize any `payTo`. A C-account payer's
  breaker opens on one failure only in its own contract; elsewhere it takes 3, like a G-account's.
  The payer's and the `payTo`'s scopes are split per other asset, so a seller's own token can't
  trip a buyer's USDC scope, nor a junk token a seller's. A wasm token's breaker needs 5 failures
  and at least as many failures as successes.
- **Residual risk:** A wasm token's issuer, or its payers together, can close that token. A
  `payTo` whose own contract fails transfers to it closes itself. Both hurt only that token or
  seller. Each failure still costs us its fee, bounded by the budgets.

#### Payload front-running

- **Attack:** Anyone who sees the buyer's signed entry submits it in a transaction of their own,
  paying its own fee, before the facilitator's lands. It reaches the seller, anyone the seller's
  logs reach, and every node of the network: our pending transaction is flooded to all connected
  peers, and the RPC node holds it. Our transaction then fails on chain at our fee with
  `Error(Auth, ExistingValue)`: the nonce is used. Or it lands first and our checks' simulation
  fails the same way. The payer can also spend the nonce itself, on a second entry it signs under
  the same nonce. Charged to the payer, three of them would close the buyer's USDC breaker for
  every seller.
- **Mitigation:** A used nonce proves only that some entry with that nonce was used, not that this
  payment was paid: the same signed entry pays the seller, a second entry under the same nonce
  (shown on testnet: 1 stroop to another account) pays the seller nothing. So `/settle` never
  answers `success` for a transaction it didn't submit, and never tells the client to sign a new
  payment either: it answers `…_nonce_consumed_elsewhere`, and the chain tells which it was (task
  0141; both cases in `apps/facilitator/test/fixtures/nonce-consumed-elsewhere.json`). The code
  comes from the payer's nonce entry on chain, not from the error: our failed transaction wrote no
  nonce, so an entry means another transaction used it. Answering
  `success` would let a buyer race one entry through two facilitators to the same seller and be
  served twice. With an error event that names it, a used nonce feeds no breaker; without one (an
  RPC without diagnostic events) it still does until task 0141 decision 9. The fee still counts
  against the budgets, and each such record is logged with it
  (`settlement_nonce_consumed_elsewhere`). The host runs a C-account's `__check_auth` first and
  checks the nonce after it, when the token calls `require_auth` (`authenticate`, then
  `verify_and_consume_nonce`, in soroban-env-host's `auth.rs`), so for a payer whose `__check_auth`
  passes the error names the token: shown on testnet for a `test-wallet` payer in a wasm token and
  in a SAC (task 0024, `apps/facilitator/test/live/results/front-run-testnet.json`). A wallet whose
  own check fails first, say on a spending limit the front-run used up, fails in its own frame.
- **Residual risk:** A buyer whose entry was submitted by someone else paid and is refused: the
  seller holds the payment until it refunds. The front-runner gains nothing and pays its own fee; no
  case was found in about 4,500 pubnet settlements of four submitters (March to November 2026).
  Stellar has no private submission, so only an entry bound to the facilitator, as
  `contracts/upto-proxy` binds it, would prevent it. Each front-run costs us one fee, bounded by the
  budgets. A wasm token can raise `Error(Auth, ExistingValue)` itself (a `require_auth` of its own
  on a used entry), so its failures feed no breaker; they stay bounded by the budgets. They are
  answered as a used nonce only when the payer's nonce entry is on chain. The same error in a C-account payer's own frame can't come from a
  front-run (the token's frame fails first), only from the wallet's own nested auth, so it is blamed
  on the payer like any failure there: its breaker opens at once.

#### Shared budget exhaustion by Sybil self-payments

- **Attack:** Someone pays themself valid 1-unit USDC payments (the value comes back) from many
  cheap addresses. Per-payer and per-`payTo` budgets stop each address, but `asset:USDC`,
  `tier:other` and `global` sum over everyone. At the defaults about 13 payers and 3 `payTo`s
  fill `asset:USDC` in about 17,000 payments. With one payment per payer in flight, 13 payers take
  about two hours; about 50 payers and 50 channels take half an hour.
  The addresses' reserves (about 1.5 XLM each) come back on merge, and about 0.2 payments a second
  keep USDC closed as the window rolls. Every payment succeeds, so no breaker opens. USDC is then
  refused for every seller. `global` stays out of reach while USDC is the only known asset.
- **Mitigation:** The loss stops at the budgets, 25 XLM for USDC and 10 XLM for other tokens per
  window; with no budget the same attack would empty the 100 XLM float. The budgets bound the
  rate, not the sum: kept up for under three days, the attack takes the float to its 5 XLM floor,
  and `/settle` then refuses everyone until a top-up.
  `spend_budget_nearing` fires at 80 % of a shared budget, and the facilitator README has a
  runbook to tell an attack from real traffic. `/verify` and `/settle` require an API
  key (0105), issued after Discord sign-in (0106), and a settlement counts in its caller's
  account, `free` and `global`, never in `asset:` or `tier:other` (0107), so USDC is no longer a
  lever there. A Discord account plays the part of an address, up to its plan: a free account
  stops at 1,000 payments a month or 2 XLM of fees in 24 hours, whichever comes first.
- **Residual risk:** Accepted on testnet while it took no key (decided by akot, 2026-10-30): the
  shared budgets bound the loss, not availability. With a key, which both
  networks require, the residual moves to the free tier (akot, 2026-11-23):
  13 free accounts whose payments cost the ceiling fill `free` (25 XLM per 24 hours) and refuse
  every free account for a day, and about 30 keep it full for a month, since an account's month
  is at most 1,000 ceilings, 25 XLM. Accounts on a raised plan keep settling: they count in
  `global`, not in `free`. Each attacking account is a member of Stellar Developers past its
  screening and older than 5 minutes (0106). `free` bounds the rate, not the sum: kept up, the
  attack costs up to 25 XLM a day, which takes the float to its alarm in about 3 days, and the
  float's alarms and hand top-ups bound the total (ADR 0013). `spend_budget_nearing` and the
  `budget-nearing` alarm cover `free`.

#### Targeted `payTo` budget exhaustion

- **Attack:** Someone fills one seller's `payTo` budget so its real payments are refused
  (`settle_exact_stellar_spend_limit_pay_to`) until the window rolls. The budget counts the fee of
  every payment to that seller, whoever pays. In USDC, about 7,000 1-unit payments from a handful
  of cheap payers (each within its own budget) fill its 10 XLM; the units go to the seller. In a
  junk token the attacker issues, the same payments would cost it nothing.
- **Mitigation:** The `payTo` budget is split by tier like the payer's: payments in another token
  count in `payTo:<address>/<token>`, so a junk token fills only that, never the seller's USDC
  budget. The USDC route stays bounded by `asset:USDC` and `global`, and `spend_budget_nearing`
  reports the `payTo` budget at 80 %.
- **Residual risk:** Without a key the USDC route stays open, as Sybil self-payments do: per-party
  budgets bound one address, not one attacker. With a key it moves rather than closes (0107): a
  settlement counts in its caller's account and no `payTo` budget, so another caller's key can't
  fill a seller's budget any more, but the seller's own key carries its buyers' payments, so a
  buyer can use up the seller's month ("A buyer uses up a seller's quota", under "API keys").

## API keys

Scope: the API key a `/verify` or `/settle` request must carry, on either network (AD-11,
[ADR 0007](adr/0007-fee-abuse-containment.md)'s amendments of 2026-11-03, 2026-11-13 and 2026-12-15, task
0105), and its registry. A key says who calls, so the rate limiter and the account's quota and
fee budget (0107) count a caller; it gives no right over anyone's funds, and a payment is still
authorized only by its payer's signature. Who may get a key is the portal's rule (0106), not
covered here.

### Threats

#### A key leaks

- **Attack:** A seller's key ends up in a repository, a log or a client bundle, and someone else
  calls `/verify` and `/settle` with it. They use up the owner's rate budget, so the owner's own
  requests get a 429, and the account's payments for the month and its fee budget (0107).
- **Mitigation:** The owner's key is revoked, by the operator's script or the portal, and the
  revocation holds from the next request on every instance: the registry is read on each request
  and nothing caches it. The count is the owner's, so the replacement key starts no new budget
  for the thief to share. What the thief costs us stops at the account's plan: its fee budget per
  24 hours, 2 XLM on the free plan, and its payments for the month. The `x402_` prefix lets a
  secret scanner recognize a key. The facilitator logs a key's owner, never the key or its hash.
- **Residual risk:** Until the owner notices, the thief spends the owner's budgets, and the owner
  is then refused until its month rolls or the operator raises its plan. A key the portal issued
  is replaced only from the next calendar month (0106 decision 24), so the owner waits for that
  too. A key never expires on its own. `/settle` can't be called from a browser (no CORS), but
  nothing stops a seller from shipping its key in one.

#### The registry or its backup is read

- **Attack:** Someone reads `api_keys`, from the database, a dump or a backup (ADR 0012), to call
  as the sellers in it.
- **Mitigation:** The registry holds each key's SHA-256, never the key, and the table's own CHECK
  refuses anything but 64 hex digits in that column. A key is 32 random bytes, so its hash can't
  be searched back into the key, salted or not. The hash is not a credential: sent as a key it is
  refused as malformed, without a read. Beside it, `api_key_copies` holds a sealed copy of each
  key the portal issued, so the API hub can show it again (0106): AES-256-GCM under the portal's
  `KEY_ENCRYPTION_KEY`, which the database never holds, bound to the key's owner and hash so a
  copy moved to another row doesn't open, and deleted when the portal revokes the key. A dump
  alone opens no copy.
- **Residual risk:** The owners are readable, and from 0106 they are Discord account ids, which
  its privacy policy has to cover. A dump together with `KEY_ENCRYPTION_KEY`, an encrypted
  credential on the server that only the portal's container reads, gives every active key the
  portal issued. Grants don't close the copies to anyone else in the database: the facilitator
  connects as its owner and could read them, so only the encryption keeps them (0106 decision
  18). Whoever can write the database can add a key of their own; that takes the database
  password, which only the facilitator and the migration service hold (ADR 0012), or the
  password of the portal's role `x402_portal`, which may insert a key.

#### Someone holds the hub's token secret

- **Attack:** The portal's backend issues, shows and revokes a key on the word of a token the API
  hub signs, an HMAC under the secret `sorobanscan-hub/production/x402-token` (0106). Whoever
  holds the secret signs a token for any Discord account and any act: a key for an account that
  never asked or that the hub would refuse, any account's key shown, or revoked.
- **Mitigation:** The secret is in AWS Secrets Manager, where the hub's backend reads it, and on
  the server in one file, the encrypted credential `portal-hub-token-secret`, decrypted for the
  portal's container only. Neither side logs it or a token. A token lives 60 seconds, names one
  account and one act, and is signed under x402's own audience and context, so a token for
  another of the hub's products doesn't pass here. The secret can be changed with no moment in
  which a good token is refused, apart from the seconds of each of the backend's two restarts
  (runbook, The portal's backend).
- **Residual risk:** The backend can't tell a token the hub signed from one signed with a stolen
  secret, and a key issued with one is a real key for that account. Membership of Stellar
  Developers and its screening are the hub's to check before it signs for `issue`; the backend
  checks only the account's age. Whoever can read the secret in that AWS account holds this
  power, and so does root on the server.

#### Requests without a valid key, in bulk

- **Attack:** Someone floods `/verify` and `/settle` with requests that carry no key, or a
  made-up one. A request refused for its key counts in no budget, so no 429 ever stops them: each
  costs a body read and parse of at most `BODY_LIMIT_BYTES` (64 KiB), and each made-up key of the
  right form one read of the registry.
- **Mitigation:** A key of the wrong form is refused without a read. The read is one primary-key
  lookup on the registry's own pool of 3 connections, so the flood queues there and takes no
  connection from settlement, which runs on the main pool, or from the rate limiter's counters,
  which have their own. Nothing is verified or simulated for
  such a request, so it costs no RPC call and no fee. The facilitator is reachable only through
  Cloudflare (ADR 0011), whose rate rules are the place to stop a flood. The Free plan has one
  rate-limit rule for the whole `sorobanscan.com` zone, shared with sorobanscan and the Prices
  API, so that rule may not be ours to set. Its DDoS protection is always on and unmetered, but
  Cloudflare gives no thresholds for it.
- **Residual risk:** Accepted (akot, 2026-11-13). A real key is read from the registry like a
  made-up one, so while the flood keeps the registry's pool busy, every request with a key waits
  behind it and may get a 500. Each network has a process and a database of its own, so a flood on
  testnet holds up no mainnet payment. Counting these requests by IP would stop it, but one caller without a key could then lock out
  every seller behind its address, as sellers on Cloudflare Workers are (0060). A budget of their
  own for refused requests has the same fault if it is checked before the read, and spares no read
  if it is checked after; remembering unknown hashes stops only a repeated key, and a flood makes up
  a new one each time. Mainnet opens on the Free plan (decided 2026-12-15): a small flood that
  looks like normal traffic may pass Cloudflare, and a paid plan with a rate rule for our hostname
  follows if one hurts. How many keys a
  second the registry's pool of 3 answers on the server isn't measured; it stays at 3 unless
  mainnet's traffic shows it is too small. No alarm watches the 401s yet: they
  are in `http_requests_total` under their route, with the status as a log field only.

#### Guessing a key, or learning which keys exist

- **Attack:** Someone tries keys until one works, or probes whether a key was ever issued.
- **Mitigation:** A key is 256 random bits. An unknown key and a revoked one get the same answer,
  401 `invalid_api_key`, after the same lookup, so the answer doesn't tell them apart.
- **Residual risk:** None known.

#### Naming another network to skip the key

- **Attack:** A caller without a key misspells the network, in the hope of a settlement that asks
  for none.
- **Mitigation:** The rule reads `paymentRequirements.network`, the field the checks and the
  settlement run on: a request settles only if that field is exactly the network its process serves,
  `stellar:testnet` or `stellar:pubnet`, and then it needs that network's key. Any other value is
  `invalid_network`. A payload that names a network other than
  its requirements' is refused by the checks (`network_mismatch`).
- **Residual risk:** The rule holds as long as the network a settlement runs on comes from this
  field. The router (ADR 0016) also picks the network's facilitator by it, and a facilitator
  refuses any network but its own (`invalid_network`), so a request the router sends to the
  wrong facilitator is refused, not settled there.

#### A new key for a new budget

- **Attack:** A caller that used up its rate budget, or its account's quota, replaces its key to
  start again.
- **Mitigation:** The limiter and the account's quota count by the key's owner, not the key, and
  an owner has one active key (a partial unique index, whoever writes the row), so a replaced key
  continues both counts. The account's plan is the owner's too. A test pins it: an account uses
  part of its quota, revokes its key, gets a new one, and its use carries over (0107).
- **Residual risk:** A caller with several owners has several budgets, on the free plan within
  `free` ("Shared budget exhaustion by Sybil self-payments"). An owner costs a Discord account
  that passed the portal's gates (0106), or the operator's decision to issue one by hand. There
  is no ban (0107, as in stellar-prices-api): an account that abused its quota gets it back with
  the month.

#### A buyer uses up a seller's quota

- **Attack:** The seller's server calls `/settle` with the seller's key, so every buyer's payment
  counts in the seller's account. A buyer pays a free seller 1,000 times and the seller's month is
  gone: `/settle` refuses its other buyers with `settle_exact_stellar_quota_exhausted` until the
  month rolls. Or the buyer pays from a C-address wallet whose own check makes each settlement
  cost the ceiling: 80 payments spend a free account's fee budget, and the seller is refused for
  a day (`settle_exact_stellar_spend_limit_account`).
- **Mitigation:** The first route costs the buyer 1,000 times the resource's price, all of it paid
  to the seller. A payment that fails on chain counts too and pays the seller nothing, so there
  the price bounds nothing: the payer's breaker does, which closes that payer address for an hour
  after 3 failures in an hour (1 in a C-account payer's own contract) but binds one address only,
  and the seller's fee budget per 24 hours. The fee budget is per 24 hours, so the second route
  refuses the seller for a day, not for the rest of the month. The operator raises a plan by hand
  when the seller writes to us.
- **Residual risk:** Accepted (akot, 2026-11-23): such a buyer can't be told from a popular
  seller's buyers. Charging past the quota (0108) is the fix. Past its quota a seller's `/verify`
  still passes, so its handler serves and `/settle` refuses; `@x402/express` 2.35.0 then withholds
  the response it held back.

#### A client over its budget still makes the server read its body

- **Attack:** A client past its rate budget keeps sending. Before 0105 it got its 429 without the
  body being read; now `/verify` and `/settle` read the body first, since it names the network,
  so each request costs a read and a JSON parse of at most 64 KiB. A caller past its
  owner's budget costs a read of the key registry too: only the read names the owner, so it comes
  before the count.
- **Mitigation:** The body limit bounds each request's cost, and a client over budget is still
  answered from memory, without a store write. A body that names no network counts under the
  client's IP, so a malformed one is limited as before; behind the router an oversized one gets
  the router's own 413 and counts nowhere ("Router"). The registry read is the one
  primary-key lookup a made-up key costs, on the registry's own pool ("Requests without a valid
  key, in bulk").
- **Residual risk:** Accepted (akot, 2026-11-13): a parse costs less than the store write every
  request within budget already makes. A flood large enough to matter is the edge's to stop.
  Revoking the key of an owner that floods doesn't spare the read: a revoked key is looked up
  like any other.

## PayTo links

A link from a payTo to an API key's owner decides who may set the amount of that payTo's
facilitator-delegated `upto` payments (ADR 0018). A seller proves it once: a `G…` payTo by a SEP-53
signature, checked in the facilitator's process, and a `C…` payTo by signing an authorization
entry that the facilitator simulates through the link verifier (task 0015 slice 5). A link moves
no funds: a payment still goes to the payTo. Whoever holds a link it shouldn't can settle the
payTo's payments at 0, so the seller serves unpaid, or at the ceiling, so the client pays the
maximum.

### Threats

#### A link from the RPC's word

- **Attack:** For a `C…` payTo the facilitator can't run the wallet's `__check_auth`: an RPC's
  enforcing simulation does, and nothing lands on chain afterwards, so no network rule ever
  checks the answer. An endpoint of `RPC_URLS` that answers "success" for an entry nobody signed
  links that payTo to the caller's API key, or moves its link. Any API key can ask: the challenge
  is issued to whoever names the payTo, and the unsigned entry comes back with it. A client can
  keep traffic on a fallback endpoint ("RPC steering" above).
- **Mitigation:** A success counts only with a result and with the entry's own nonce written under
  the payTo, which the host does once `__check_auth` accepted that entry. An empty or mangled
  answer, which the SDK reads as a success, therefore links nothing and answers 503
  `rpc_unavailable`, logged as `link_simulation_unexpected` (error). Each `link_proof` line names
  the endpoint that answered, so a link can be traced to it afterwards. A `G…` payTo's link doesn't
  rest on the RPC's verdict: the RPC only supplies the account's key weights.
- **Residual risk:** An endpoint that lies on purpose can forge the result and the nonce too. Until
  task 0206 decides which endpoint may prove a link, every endpoint of `RPC_URLS` is trusted with
  contract payTo links, the third-party fallback included. Only testnet has a link verifier today;
  0206 must be decided before mainnet gets one (0038). A forged link is undone by the operator's
  `keys unlink`, on testnet only (0198).

#### A wallet's own rules move a link

- **Attack:** The facilitator knows no wallet's signature rules: whatever a `C…` payTo's
  `__check_auth` accepts for the verifier's `prove` call is its proof. A session key or a delegated
  signer that the wallet doesn't limit to named contracts can sign the entry, so whoever holds
  that key (a dapp, or a thief) links the payTo to its own API key. A passkey signs only the
  entry's hash and its device shows nothing, so a page that asks the seller to "confirm" can pass
  the entry off as something else, unless the wallet's app decodes and shows it.
- **Mitigation:** The entry authorizes one call, `prove` on the verifier with the challenge's full
  text as its argument, so a wallet that decodes entries shows what is being linked, to whom, and
  that an owner is replaced. A key limited to other contracts can't sign it. The challenge lives
  five minutes and is used once. A move is logged with the owner it took the link from.
- **Residual risk:** A seller with an unlimited session key, or one who confirms a passkey prompt on
  a page it shouldn't trust, loses its link. The README warns of both ("A contract payTo"). The
  seller isn't told when its link moves, and can't list or remove its links itself (0198).

## Facilitator key

Scope: the facilitator key in OpenBao Transit on the facilitator's Hetzner server
([ADR 0013](adr/0013-facilitator-key-custody.md)). The key signs for every channel and pays fee
bumps (AD-12). It can't move buyers' or sellers' tokens: a theft reaches the fee account's float and
the channels' reserves, about 130 XLM at launch (a 100 XLM float plus ~30 XLM of reserves).

### Threats

#### A bug in the facilitator leaks its memory or environment

- **Attack:** A bug, a crash dump or a debugging session exposes what the facilitator holds.
- **Mitigation:** The facilitator holds an AppRole token allowed `transit/sign/<key>` and the secret
  ID that mints it, never the key. The token expires within 1 hour; the secret ID doesn't.
- **Residual risk:** A leaked secret ID mints new tokens until it is destroyed (runbook, 0026). The
  theft alarm shows a changed signer or money leaving our accounts.

#### Code runs in the facilitator's container

- **Attack:** A bug lets someone run code in the facilitator's container. They read the role ID and
  secret ID from its tmpfs files, mint tokens, and have OpenBao sign any 32-byte hash for that
  network's key, a channel `set_options` included.
- **Mitigation:** None that stops it: nothing checks what OpenBao signs, and the secret ID doesn't
  expire. The theft alarm detects it, the runbook destroys the secret ID, and the float caps the
  loss.
- **Residual risk:** Accepted at today's stakes, as for root on the server: they can also lock us
  out of the channels ([ADR 0015](adr/0015-hot-key-full-power.md)).

#### Root on the server

- **Attack:** Root, through another service on the shared server or a container escape, copies the
  key from OpenBao's memory, or its disk plus the unseal credential.
- **Mitigation:** None that stops it. The theft alarm (a signer or threshold change on the fee account or
  a channel, or a Horizon effect on them other than a credit or a claimable balance naming them,
  read off the server) and the low-balance alarms catch it; the float caps the loss. The float has no
  upper limit, so the weekly review re-checks that this custody still fits it.
- **Residual risk:** Accepted at today's stakes ([ADR 0015](adr/0015-hot-key-full-power.md)). The
  hot key is each account's only signer with every threshold at 0, so a thief can also lock us out
  of the channels; we rebuild under a new key (runbook, "lost access"). Revisited when the float
  and reserves pass 500 XLM; the `upto` re-check is answered (below). Upgrades: TPM-bound credentials,
  OpenBao on its own machine, a second key in KMS in a separate AWS account with both keys needed
  for high (ADR 0015's B0).

#### A stolen key charges open `upto` authorizations

- **Attack:** Once `upto` is live (task 0015), the facilitator key is the receiver authorizer of
  every open authorization in facilitator-delegated mode. A thief settles each at its full
  `max_amount` before its `deadline`.
- **Mitigation:** The money goes only to the signed `payTo`, at most the signed ceiling, within the
  signed window ("Receiver authorizer key" above), so the thief gains nothing unless it controls a
  `payTo`. Windows last at most a day (ADR 0010, D11). A rebuild moves to a new key and address, so
  new authorizations bind the new one.
- **Residual risk:** Payers pay up to their ceilings on authorizations open at the theft, and those
  can't be revoked before they expire. Accepted before mainnet, with no separate receiver
  authorizer key and no window cap; a change to the fee account's thresholds re-considers a
  separate key ([ADR 0015](adr/0015-hot-key-full-power.md), task 0133).

#### A `/verify` simulation leaks a settleable `upto` call

- **Attack:** The spec's §6 asks `/verify` for an enforcing simulation of `settle_upto` at the
  maximum in facilitator-delegated mode, which needs the receiver authorizer's authorization too.
  Signed as an address-credential entry, it would sit beside the client's entry in the request to
  the RPC: whoever reads that request (the RPC operator, its logs, a proxy) holds a complete call
  and lands it at the ceiling, outside `/settle` and its payTo check (ADR 0018). The payer pays the
  ceiling for what it didn't use.
- **Mitigation:** `/verify` signs nothing (task 0015). The draft's source is the fee account, and
  its authorization is a source-account entry, which the transaction's signature authorizes; the
  simulation doesn't check that signature, so the host still enforces the client's entry. The RPC
  sees the client's entry and an unsigned draft, which the chain refuses without the fee account's
  signature (`txBadAuth`, testnet 2026-12-14). The fee account signs its address entry only at
  `/settle`, after it wins the claim (ADR 0017).
  A self-managed payment to a `G…` seller is simulated the same way, from the seller's account.
- **Residual risk:** None from `/verify`. The client's own entry is in every request, as in `exact`;
  alone it settles nothing. One gap stays open, refused rather than leaked: with a `C…` seller
  (task 0146) the simulation can only record, which never runs a `C…` client's `__check_auth`, so
  `/verify` refuses a `C…` client paying a `C…` seller until 0146 finds a check.

#### A copied disk or snapshot

- **Attack:** Someone copies a Raft snapshot from the Storage Box, or the server's disk.
- **Mitigation:** Snapshots are encrypted by OpenBao and open only with the unseal key, which is kept
  apart from them in AWS Secrets Manager. The Borg repository is encrypted too.
- **Residual risk:** A copy of the whole disk includes the unseal credential in `host` mode; TPM mode
  would bind it to the board.

#### Someone reads the backup set in AWS

- **Attack:** An admin of the AWS account soroban-explorer and prices-api share, or someone who takes
  over such an admin, reads `x402/production/openbao-backup` and, with the read-only Storage Box key
  it holds, copies one snapshot. Together they open OpenBao's data and give the key.
- **Mitigation:** The facilitator's server has no AWS credentials that can read the secret (only
  ADR 0011's logs-and-metrics role), so a break-in there doesn't reach it. People sign in to AWS
  through SSO only. Each restore drill checks the 90-day CloudTrail event history for reads that
  weren't drills; the theft and balance alarms catch a theft.
- **Residual risk:** Accepted at today's stakes, as for root on the server. The account has no
  CloudTrail trail, so the alarm on a read uses the event history, about 15 minutes behind.

#### OpenBao lost or down

- **Attack:** OpenBao's disk dies, or it is sealed, down, or can't write its audit log.
- **Mitigation:** `/settle` fails closed and an alarm fires; `/verify` keeps working. Daily snapshots
  leave the server. The backup set (seal key and key ID, recovery key, Borg passphrase, seal config,
  the read-only Storage Box key) is in AWS Secrets Manager, and a restore drill proves it before mainnet and every quarter.
- **Residual risk:** The key can't be exported and has no cold backup. Losing both the snapshots and
  the backup set, or access to the shared AWS account, loses the fee account and every channel.

## Router

Scope: the router on the facilitator's one address ([ADR 0016](adr/0016-a-facilitator-per-network.md),
`apps/router`). It reads the network from each `/verify`, `/settle`, `/links/challenge` and
`/links/proof` body and forwards the request to that network's facilitator, and it answers
`/supported` and `/health` for every network. It holds no signing key and no database, and in memory
only each network's last `/supported` answer, which is public, but every request to both networks
passes through it in plaintext.

### Threats

#### A break-in on testnet's facilitator reads sellers' API keys

- **Attack:** A seller's client sends its key on every `/verify` and `/settle`, whatever the network
  (`createAuthHeaders` in `@x402/core` isn't told the network). Whoever runs code in testnet's
  container could collect the keys and use them on mainnet.
- **Mitigation:** With `exact`, a key moves no funds: it spends its owner's budgets, and is revoked
  as in "A key leaks". Until the networks share a registry (task 0196), the portal's keys aren't
  valid on mainnet. Testnet's container is read-only, has no capabilities and doesn't run as
  root. Over Docker's networks a facilitator can't call the router or the other facilitator: no
  network holds two facilitators, and the router listens only on the tunnel's (ADR 0016; still to be
  checked on the server itself, task 0171).
- **Residual risk:** Accepted (2026-12-15): one key works on both networks (decided
  2026-12-21), so once they share a registry, a key read on testnet works on mainnet too. A break-in
  can also write to testnet's registry ("The registry or its backup is read"): a key added there would reach mainnet when those
  rows move to the common registry, unless they are checked first (task 0196).

#### Code runs in the router's container

- **Attack:** A bug in the router or in its forwarding library (`httpxy`), or a forged image, runs
  an attacker's code there. It can:
  - read the sellers' API keys and the signed payments;
  - drop or delay a `/settle`;
  - answer a `/verify` or `/settle` itself, with `isValid: true` or a made-up transaction, so the
    seller serves without being paid and no facilitator sees the request;
  - set any `CF-Connecting-IP`, which the facilitators trust, so the limits per IP mean nothing;
  - answer `/supported`, `/health` and `/openapi.json` with whatever it likes.
- **Mitigation:** It has nothing to sign with, and the payer's signature binds an `exact` payment's
  amount and `payTo`: one changed on the way fails the facilitator's checks, and a facilitator
  refuses any network but its own. The container is read-only, has no capabilities and publishes no
  port. A key read here is revoked like a leaked one, from the next request. Before it pulls, the
  server checks that our workflow built the image on `deploy/production` and signed it, for the
  router, the portal and each facilitator, so neither a stolen deploy key nor a pushed image puts
  other code here (task 0171, `x402-verify-image`).
- **Residual risk:** The check is on the server only from task 0191's playbook on; until then a deploy
  takes any image in our registry. It trusts whoever can change `deploy/production` (ADR 0011), Sigstore
  and GitHub, and doesn't stop root on the server. A stolen deploy key can still deploy any
  image our workflow signed: an older one, or one whose deploy nobody has approved yet, since the
  image is signed when it is built. A key read here spends its owner's budgets until someone notices, and
  nothing shows that it was read. A forged answer goes unseen unless the seller checks the transaction on
  chain. In facilitator-delegated `upto` (ADR 0018, not served yet) the payer signs a ceiling, not
  the amount, so this attacker, who sees the seller's own key and the payment, could settle at the
  ceiling, still to the seller.

#### The router stops

- **Attack:** Someone crashes or exhausts the router, the one process in front of both networks. It
  holds each `/verify` and `/settle` body, up to 64 KiB, until it has all of it, so many requests that
  never finish fill its memory: 4,000 of them took it to 342 MB (measured on a laptop,
  2026-12-15), and its container has 256 MB. Of a longer body it keeps at most 64 KiB and reads the
  rest to its end; its 413 counts in no limiter.
- **Mitigation:** Node ends a request that isn't complete after 300 s. Cloudflare bounds an
  upload's size and is the only way in. The watchdog restarts a router that hangs, and its unit one
  that exits, up to 5 starts in 5 minutes.
- **Residual risk:** No limit of the router's own on unfinished requests. One that keeps killing
  the router leaves both networks down after those 5 starts, until an operator resets its unit
  (`systemctl reset-failed`). How many of them Cloudflare passes on isn't measured. Task 0038
  decides it with the rest of the edge's limits.

## Monitoring

Scope: the metrics and alarms of task 0027 ([ADR 0011](adr/0011-facilitator-hosting.md)): the
facilitator's and the host's metric lines, shipped by the CloudWatch agent with the logging role,
and the two Lambdas off the server, the uptime probe and the check that watches the accounts.

### Threats

#### Root on the server forges metric points

- **Attack:** Root holds the agent's credentials and writes metric lines of its own. A metric
  line's namespace is free text that no IAM condition covers, so it can add points to the
  off-server metrics too, such as a high balance, `ready` at 1 or no mismatch, to hide what the
  check reads. This is untested, but nothing stops it.
- **Mitigation:** Each alarm on an off-server metric's value uses the statistic a forged point can't
  hide a real one behind: `Minimum` for a balance and for `ready`, `Maximum` for a count. Root can't
  stop the Lambdas from the server, and their silence and their failed runs are read from
  `AWS/Lambda` (`watch-no-invocations`, `watch-errors`), a namespace AWS keeps for itself. That a
  metric line can't name it is untested.
- **Residual risk:** Forged points can raise false alarms. They can also quiet `watch-silent`, the
  alarm on one network's missing reads. `watch-errors` still fires, but it counts both networks, so
  while one network's reads already fail, forged points can hide the other's. Metrics the server
  writes itself, such as `fee_charged_stroops`, can be forged or held back; the weekly review sets
  the fee spend against the balance, which comes from off the server.

#### A flood of effects on our accounts

- **Attack:** Anyone can send dust payments or make claimable balances that name our accounts, so
  the check reads many pages, and a real debit sits among them.
- **Mitigation:** Both effects are allowed, and the check pages back to where it last read in
  full, so a debit can't fall off a page. A flood longer than a run's time fails the run, and
  `watch-errors` fires.
- **Residual risk:** A long enough flood keeps the check failing, which shows as an alarm, not as
  silence.

#### A client IP in the shared account's logs

- **Attack:** The `rate_limited` line names the client's IP, and the logs sit in the AWS account
  that soroban-explorer and prices-api share, so every admin there can read 30 days of them.
- **Mitigation:** The line is written only past a rate limit, and it lets anyone with AWS access
  block the address at the edge without a shell on the server.
- **Residual risk:** Accepted on testnet. Looked at again before mainnet, with the retention
  (0038).

## Bazaar search

`GET /discovery/search` (task 0120, [ADR 0014](adr/0014-bazaar-search.md)) is public and ranks
listings that sellers write. It ranks by meaning and words fused, and by words alone while the
search model can't be used.

### Threats

#### Ranking by repeated words

- **Attack:** A seller repeats a word in its listing to rank first for it. `ts_rank_cd` counts
  every occurrence: a description of "weather" 62 times, inside its 500-character limit, ranks 31
  for `weather` against 1 for a listing named "Weather"; a URL path of the word 250 times, inside
  the 2,048-character URL limit, ranks 250. A listing costs one small settlement, or a seed entry.
- **Mitigation:** The words weigh a fifth of a listing's score and count only by their rank among
  matches (ADR 0014), which bounds what repetition buys.
- **Residual risk:** When the model is down, search falls back to words alone and repetition wins
  again. It stays a named risk with no limit of its own (ADR 0014).

#### Costly queries

- **Attack:** A client sends the longest query, 2,000 characters of common words, so PostgreSQL
  scans every listing that holds any of them; or a cursor PostgreSQL can't read, to cause 500s.
- **Mitigation:** Only the first 32 distinct words are looked for: on 2,200 listings 330 common
  words took 1.1–1.2 s and the first 32 of them 67 ms, against 10 ms for 7 words. Search reads
  through the discovery pool of 3 connections, apart from `/settle`'s, inside `/discovery/*`'s
  per-IP limit (ADR 0007). A cursor whose rank PostgreSQL can't hold is refused with `400`.
- **Residual risk:** The queries share the database's CPU with payments. A client within its
  limit can keep the discovery pool busy, which slows the database for every route and makes
  `/discovery/resources` wait too, since it reads through the same pool. The cap bounds the words,
  not the listings they match: on 39,578 real listings (CDP's Bazaar) the 32 most common words
  matched 39,170 of them and took 1.8–2.2 s, the pool's statement timeout, so such a query may
  answer 500 at that size. It keeps no limit of its own: once the catalog passes about 10,000
  listings, a pool of its own for search is the next step.

#### Load on the search model

- **Attack:** A client sends many long queries at once, so the model, which embeds one query at a
  time, falls behind. One query of 2,000 characters took 0.12 s on the model's 1 CPU; 40 sent at
  once kept its health check waiting 3.25 s (both on an arm64 build of the image).
- **Mitigation:** The model runs in its own container, capped at 1 CPU and 768 MiB, so it never
  takes the facilitator's memory, and inside `/discovery/*`'s per-IP limit (ADR 0007). A query
  that waits past 2 s is answered by words alone with `partialResults: true`, and
  `search-words-only` fires. Nothing restarts an overloaded model: a restart would drop every
  query in its queue and leave search on words alone while the model loads, about 12 s.
- **Residual risk:** A client within its limit can keep search on words alone for every client,
  and a hung model stays hung until an operator restarts it. A query is cut at 256 tokens, which
  halves a long query's cost. The model computes a query its caller gave up on, so its backlog
  outlasts a burst. A listing cataloged while the model fails gets no vector until the next start,
  and search by meaning leaves it out until then.

#### Ranking by meaning

- **Attack:** A seller writes a listing whose text sits close to many queries, so it crosses the
  0.60 floor for searches it doesn't serve. Meaning weighs four fifths of the score.
- **Mitigation:** None beyond the floor and the fusion; the floor and the weights come from 0134's
  40 queries.
- **Residual risk:** Not measured. Task 0135's labelled set is where it would show.

#### The model's files and runtime

- **Attack:** The model's files come from Hugging Face at a pinned revision when the image is
  built, and onnxruntime's binaries from npm. A changed file at the source reaches the image that
  also holds the payment code.
- **Mitigation:** The revision is pinned, the npm lockfile holds integrity hashes, the container
  is read-only, without capabilities and on a network with no way out, and onnxruntime's
  telemetry is off (`ORT_DISABLE_TELEMETRY`). The build checks each model file against a SHA-256
  value in `model.ts` before it writes the file.
- **Residual risk:** The values were taken from the pinned revision once; a revision that was bad
  from the start passes the check.

## MCP server that pays

Scope: the local MCP server ([`apps/mcp-local`](../apps/mcp-local/README.md)). It runs on the buyer's
computer, holds the buyer's key and pays sellers in USDC when the buyer's agent asks. The buyer sets
the network, the catalog, the RPC and the two limits when starting it, and no tool changes them.
What a lying RPC can do is under "Blind signing by the client".

### Threats

#### An agent is talked into paying the wrong seller

- **Attack:** The agent reads text that sellers wrote: listings, 402 answers and paid responses. One
  tells it to call another URL, to pay again, or to leave the listing out. Or a seller lists itself
  as something it isn't: a listing costs one settled payment (ADR 0008).
- **Mitigation:** Each payment is held to the per-call limit and the day's payments to the daily
  budget, both set by the buyer and out of the agent's reach. With a listing, the server refuses a
  seller whose `payTo`, price or terms differ from it. The tool descriptions say that seller-written
  text is data. Many MCP clients can ask the user before a tool call; the server doesn't ask.
- **Residual risk:** The daily budget, each day, to any account. There is no allowlist of payees, and
  a listing doesn't vouch for its seller. A budget spent just before midnight UTC and the next one
  just after it can go within minutes.

#### A listed URL points into the buyer's network

- **Attack:** A catalog lists, or a prompt names, a URL on the buyer's machine or private network, or
  a public name that resolves there. The server sends the request from inside that network and
  hands the answer to the agent.
- **Mitigation:** `get_resource` and `call_paid_http` call only `https` URLs at public addresses. The
  address is checked when it is connected to, so DNS can't answer differently in between, and
  redirects are not followed (`packages/seller-fetch`). Such a listing is still shown, and the call is
  refused as `unsafe_url` before anything is signed.
- **Residual risk:** On testnet, `STELLAR_X402_ALLOW_INSECURE_LOCAL=1` opens the buyer's own machine;
  the README says to set it only with a catalog the buyer runs. On mainnet the server refuses to
  start with it.

#### The catalog lies

- **Attack:** The catalog the buyer chose is dishonest, or someone changes its answers on the way,
  which plain `http` allows. It swaps a listing's `payTo` and URL for its own, or redirects the
  catalog request to an address in the buyer's network.
- **Mitigation:** The catalog's address comes from the buyer alone. Its answer must have the catalog's
  shape, is at most 4 MiB and has the call's time limit. The price paid comes from the seller's 402,
  within the two limits.
- **Residual risk:** The address is not checked: it may be `http` or private, and redirects are
  followed. A lying catalog can send payments to its own sellers, up to the daily budget.

#### The buyer's key is taken

- **Attack:** Another program under the buyer's user reads the key from the MCP client's config, and
  pays without this server.
- **Mitigation:** The server never writes the key out: no log, error or tool answer carries it. The
  README tells the buyer to use a key for this server alone and to keep only a small amount on it.
- **Residual risk:** Everything on the key's account. Both limits are kept by the server, so they
  don't hold for someone who has the key. A limit enforced on chain by a smart account would, but
  our facilitator refuses such payments until upstream accepts the policy's events
  (x402-foundation/x402#3352, #3764).
