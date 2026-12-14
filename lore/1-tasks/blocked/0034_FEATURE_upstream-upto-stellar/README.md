---
id: "0034"
title: "Merge the Stellar upto scheme upstream: scheme_upto_stellar.md and the @x402/stellar classes"
type: FEATURE
status: blocked
owner: okarcz
milestone: 2
related_adr: ["0001"]
related_tasks: ["0002", "0003", "0004", "0005", "0015"]
tags: [upstream, upto, spec, priority-high, effort-large, payments]
links:
  - https://stellar.gitbook.io/scf-handbook/scf-awards/build-award/rfp-track#x402-facilitator-with-bazaar-discovery-support
  - https://github.com/x402-foundation/x402/blob/main/specs/CONTRIBUTING.md
  - https://github.com/x402-foundation/x402/blob/main/CONTRIBUTING.md
  - https://github.com/x402-foundation/x402/blob/main/specs/schemes/upto/scheme_upto.md
  - https://github.com/x402-foundation/x402/pull/3781
  - ../../../../docs/adr/0001-repo-layout.md
  - ../../../../docs/rfp/07-x402-facilitator-bazaar.md
history:
  - date: "2026-10-08"
    status: backlog
    who: claude
    note: >
      Task created with okarcz from the published RFP, which makes the upstream merge a
      deliverable. No earlier task covered it: 0005 only lists the spec input, and M1 leaves the
      merge out.
  - date: "2026-10-08"
    status: active
    who: okarcz
    note: "Started while 0005's PR (#12) waits for review; work is on a local branch from lore-0005."
  - date: "2026-10-09"
    status: active
    who: claude
    note: >
      Added the 0035 security review's rules for the spec and the client: the allowance window
      bound and the contract's 17,280-ledger cap (D11), and that the client never signs a
      simulated tree without comparing it to the terms. The proxy is now CAL7SBTO…V2VC.
  - date: "2026-10-13"
    status: active
    who: okarcz
    note: >
      Spec PR x402-foundation/x402#3781 opened on 2026-10-12 from okarcz's fork, in place of the
      issue: upstream proposes new schemes through the spec PR itself. Competing PRs #3098, #3134
      and #3428 recorded; the first criterion now tracks maintainer acknowledgement on #3781.
  - date: "2026-10-15"
    status: blocked
    who: okarcz
    note: >
      Waiting for the x402 Foundation maintainers to review the upstream upto spec PR. Nothing
      more to do on our side until they answer.
  - date: "2026-10-28"
    status: blocked
    who: okarcz
    note: >
      Status note brought up to date: a maintainer started reviewing #3781 on 2026-10-20, and
      Eras256 (#3098) asked on 2026-10-23 which PR to converge on, still unanswered. Still blocked
      on the review; the reply to Eras256 is ours to send.
  - date: "2026-11-12"
    status: active
    who: okarcz
    note: >
      Unblocked: jeesunikim's review of #3781 landed with two comments. okarcz accepted both: an
      `extra.receiverAuthorizer` with self-managed and facilitator-delegated modes, as in SVM
      upto; and no x402 nonce storage in UptoProxy, relying on Soroban's auth nonce as #3134
      does. The contract's `facilitator` parameter becomes `receiver_authorizer`. Work on the
      local branch lore-0034-review-fixes; nothing goes upstream until okarcz says so.
  - date: "2026-11-13"
    status: active
    who: okarcz
    note: >
      #181 merged after Stan's review. On #3781: the updated spec pushed (a3ac96fe), the
      description replaced, both of jeesunikim's comments answered, and a comment asking for CI
      approval and a re-review. Eras256's question is still open.
  - date: "2026-11-13"
    status: blocked
    who: okarcz
    note: "Blocked again: waiting for jeesunikim's re-review of #3781 and the CI approval."
---

# Merge the Stellar upto scheme upstream: scheme_upto_stellar.md and the @x402/stellar classes

## Summary

Write the Stellar network spec for the `upto` scheme, `scheme_upto_stellar.md`, and get it and
the matching `upto` classes merged into `x402-foundation/x402`. The RFP counts this as done only
once it is **merged**, not when it is proposed.

**Lane:** Payments

## Status: Blocked

> jeesunikim's review of #3781 (2026-11-12) is answered: the contract, the e2e suite and the docs
> changed in our #181 (merged 2026-11-13), and the updated spec, a new description and replies to
> both comments went up on 2026-11-13 (see [Upstream update](#upstream-update-2026-11-13)). #3781
> now waits for a maintainer to approve its CI runs and for jeesunikim's re-review; blocked until
> she replies. Eras256's
> convergence question (2026-10-23) is still unanswered. The code PR also waits on 0015. Drafts are
> in [`drafts/`](drafts/).

## Context

The published RFP (SCF Build Award, RFP track, "x402 Facilitator with Bazaar Discovery
Support") says:

- `upto` (authorize up to a cap, settle actual usage) fits metered services such as token
  billing. The spec has EVM and SVM versions but no Stellar one, "so this work includes authoring
  `scheme_upto_stellar.md` as well as the implementation, contributed upstream so the whole
  ecosystem benefits."
- Deliverable: "upto scheme merged upstream into the x402 package with its
  `scheme_upto_stellar.md` network spec." This covers the code as well as the spec.
- "Coordinate the upstream contribution through the x402 Technical Steering Committee. SDF's
  board seat is available to unblock maintainer review."
- "Respondents must state whether their upto design ships a Soroban contract." A design without
  a contract must document its weaker trust model, because SEP-41 allowances alone can't enforce
  the recipient binding and single settlement the spec requires.

Our local copy, `docs/rfp/07-x402-facilitator-bazaar.md`, is shortened and lacks the last two
points.

What we have:

- **Design:** the UptoProxy contract spec and research in 0002
  (`archive/0002_RESEARCH_upto-proxy-design-on-soroban/notes/G-upto-proxy-contract-spec.md`).
- **Contract:** `contracts/upto-proxy` (0003). It enforces the recipient binding and single
  settlement, so we do ship a Soroban contract.
- **On-chain proof:** 0004 ran 49 scenarios on testnet across Circle USDC, a SAC asset and a
  non-SAC SEP-41 token (`docs/upto-proxy-testnet-report.md`).
- **Spec input:** 0005 step 5 lists the rules the spec needs, and its threat model covers the
  leftover allowance.
- **Facilitator settlement:** 0015 wires `upto` into our `/settle`.

ADR 0001 sets where the work happens: the spec and the `upto` classes are written in our fork of
`x402-foundation/x402`; UptoProxy is offered to upstream `contracts/stellar/` once the Technical
Steering Committee agrees; until the release ships, we depend on a local build of the fork.

### Upstream layout and rules (checked 2026-10-08)

- Specs: `specs/schemes/upto/` has `scheme_upto.md`, `scheme_upto_evm.md` and
  `scheme_upto_svm.md`. A network spec follows `specs/scheme_impl_template.md`: Summary, Payment
  header payload, Verification, Settlement, Appendix. `scheme_exact_stellar.md` is the house
  style for Stellar.
- Code: `typescript/packages/mechanisms/stellar/src/` has only `exact/` (`client`, `server`,
  `facilitator`). `typescript/packages/mechanisms/svm/src/upto/` is the layout to copy.
- Contracts: `contracts/evm/` holds `x402UptoPermit2Proxy.sol` with its tests. There is no
  `contracts/stellar/` yet.
- Process (`specs/CONTRIBUTING.md`): open an issue or discussion first (the problem, the
  approach, why the existing schemes don't suffice), then write the spec from the template, then
  open the PR.
- PR rules (`CONTRIBUTING.md`):
  - Every commit is signed.
  - Disclose AI use when most of a PR was generated, and review it yourself before marking it
    ready.
  - A changeset goes in `typescript/.changeset/`.
  - `pnpm test` must pass in `typescript/`.
  - Merging is at the x402 Foundation's discretion, based on risk and quality.

## Implementation

### 1. Open the conversation early

Upstream review is the slow part, so start it before the code is ready:

- Open an issue in `x402-foundation/x402` proposing `upto` on Stellar. Cover the problem
  (metered payments, no Stellar `upto` yet), the approach (a Soroban proxy contract, the client
  signs one auth entry, the facilitator settles the actual amount), and why `exact` is not enough.
- Ask through the Technical Steering Committee for a maintainer to own the review. Ask SDF to
  use its board seat if review stalls.
- Ask where the contract should live: upstream `contracts/stellar/`, or our repo with the spec
  pointing to its deployed address and WASM hash.

### 2. Write `scheme_upto_stellar.md`

Write it in the fork, from `scheme_impl_template.md`, in the style of `scheme_exact_stellar.md`.
Base it on 0005's spec-input list. It covers:

- **`PaymentRequirements` and payload:** the network IDs, the asset (SAC or SEP-41), `maxAmount`,
  `payTo`, `extra` fields (the proxy contract ID, the facilitator address), and the signed auth
  entry carried in the payload.
- **The authorization:**
  - the client signs a `settle_upto` entry with an `approve` sub-invocation;
  - the signed arguments are everything except `from` and `actual_amount`;
  - the nonce, `valid_after`, `deadline` and allowance expiration;
  - the client never pays a fee.
- **Verification:**
  - the auth tree matches the terms exactly;
  - credential types (`Address` / `AddressV2`);
  - simulation;
  - the validity window against the current ledger;
  - `allowance_expiration_ledger` no earlier than the deadline's ledger and no further than the
    window (`maxTimeoutSeconds` in ledgers plus a margin), and equal to `signatureExpirationLedger`
    (a MUST: the host's nonce for the client's signature lives until then, and the contract never
    sees it). The facilitator pays all three entries' rent. The contract refuses anything over 17,280 ledgers ahead
    (ADR 0010, D11), so `maxTimeoutSeconds` for `upto` is at most about a day;
  - `from` is not the facilitator;
  - the nonce is unused.
- **Settlement:**
  - the facilitator swaps in the actual amount and re-simulates;
  - it submits with the facilitator as the operation source;
  - zero-amount settlement;
  - the `upto_settled` event;
  - what `SettlementResponse` returns.
- **Security:**
  - replay is refused twice (Soroban auth `ExistingValue` and contract `NonceUsed`);
  - the recipient and facilitator bindings;
  - the leftover allowance until expiration (0005 threat model);
  - why a contract is required, and the weaker trust model without one, as the RFP asks.
- **Appendix:** the contract interface and error codes, deployed testnet IDs, and links to the
  0004 transactions.

### 3. Upstream the `upto` classes

In the fork, add `typescript/packages/mechanisms/stellar/src/upto/` with `client`, `server` and
`facilitator`, following `svm/src/upto/`. Move the logic out of our own code rather than writing
it twice:

- **Client:** build and sign the auth entry (from `contracts/upto-proxy/e2e/src/upto.ts`,
  `clientSign` and `signSimulatedEntry`). Never sign a simulated tree without comparing it to the
  one built from the terms: the simulation comes from an RPC or facilitator the client doesn't
  control (threat model, "Blind signing by the client"). Include a unit test with a forged tree.
- **Facilitator:** verify the tree and settle the actual amount (`checkClientAuth`, `settleCall`,
  and the 0015 settle path). Keep the facilitator's own submission pluggable, as `exact` does.
- **Server:** price and build `PaymentRequirements` for `upto`.
- Unit tests in the package's style, a changeset, and the docs page (`docs/schemes/upto.mdx`
  lists the networks).
- Add an e2e scenario to the upstream harness if maintainers want one.

### 4. Get it merged

- Open the spec PR first and the code PR after it, or one PR if maintainers prefer. Each one
  links the issue, the 0004 report and the audit status.
- Answer the review. Record every change it forces in our contract or facilitator as a follow-up
  task.
- Once it is released, switch the monorepo from the local fork build to the published
  `@x402/stellar` (ADR 0001) and delete our duplicated client and facilitator code.

## Acceptance Criteria

- [ ] A maintainer or the Technical Steering Committee has acknowledged the Stellar `upto`
      proposal on the spec PR (#3781). It replaces the planned issue: upstream proposes new
      schemes through the spec PR itself
- [ ] `specs/schemes/upto/scheme_upto_stellar.md` is merged into `x402-foundation/x402`
- [ ] The Stellar `upto` client, server and facilitator classes are merged into
      `@x402/stellar`, with tests and a changeset
- [ ] The spec states that the design ships a Soroban contract and explains why
- [ ] The monorepo depends on the published `@x402/stellar` with `upto`, not the local fork build
- [ ] `docs/rfp/07-x402-facilitator-bazaar.md` matches the published RFP's `upto` wording

## Dependencies

- **0005:** the spec-input list and the threat model.
- **0015:** facilitator settlement for `upto`, the source of the upstream facilitator class.
- **An audit or security review of UptoProxy:** maintainers may ask for one before merging code
  that moves value.
- Step 1 can start now. Steps 2–4 follow 0005 and 0015.

## Implementation Notes

Local work so far, steps 1 and 2 as drafts. Nothing is sent upstream.

- **Upstream checked** at `x402-foundation/x402` `7f2b2f1` (shallow clone, read-only): the
  template, `scheme_upto.md`, `scheme_upto_evm.md`, `scheme_exact_stellar.md`, and the Stellar
  `exact` client and facilitator (`maxTransactionFeeStroops` default 50,000; error reasons
  `invalid_exact_stellar_*`).
- [`drafts/scheme_upto_stellar.md`](drafts/scheme_upto_stellar.md): the network spec, in upstream
  style (unwrapped lines, like `scheme_exact_stellar.md`). It covers every item of 0005's spec-input
  list: requirements with `extra.facilitatorAddress`, the payload, the exact auth tree, verification,
  settlement with zero settlement, fees, 15 error codes, security considerations including why a
  contract is needed, and an appendix with the interface, errors, event, canonical deployments
  and the 0004 testnet evidence.
- [`drafts/issue-proposal.md`](drafts/issue-proposal.md): the step 1 issue. It states the problem,
  why `exact` and plain allowances fall short, the approach and status, and asks maintainers four
  questions: contract location, payload shape, a spec-pinned proxy address, and the PR split.

- **Synced with 0035 (2026-10-12):** both drafts now match the deployed proxy `CAL7SBTO…V2VC`
  (WASM `00a06b16…b79c`) and the 58/58 testnet run. The spec adds the TTL self-extension (an
  Availability appendix with 518,400 / 120 / 720), the 17,280-ledger expiry cap with error #6 and
  the `maxTimeoutSeconds` limit it implies, the verify MUSTs (`signatureExpirationLedger ==
  allowance_expiration_ledger`, the allowance from the deadline's ledger to the window, `from` not
  a facilitator address), the client's refusal to sign a simulated tree that differs from the
  terms, the network's close time instead of a fixed 5 s (CAP-0070), a required settled-nonce
  record for zero settlements, the rent breakdown and fee numbers, and the seller's credit risk in
  the security section.

### Upstream spec PR (2026-10-12)

- **[x402-foundation/x402#3781](https://github.com/x402-foundation/x402/pull/3781)**, "docs(specs):
  add upto scheme for Stellar": one signed commit (`f31b9d9e`) adding
  `specs/schemes/upto/scheme_upto_stellar.md`, byte-identical to
  [`drafts/scheme_upto_stellar.md`](drafts/scheme_upto_stellar.md) (blob `eddeea8`). Opened from
  okarcz's personal fork `karczuRF/x402`, branch `feature/upto-stellar-spec`, with maintainer
  edits allowed. Labels `specs` and `stellar`; no review or maintainer comment as of 2026-10-13.
  Vercel's preview deploy waits for a Coinbase team member, as for any outside contributor.
- **No issue was opened.** Upstream takes new schemes through the spec PR, so the issue's content
  went into the PR description. [`drafts/issue-proposal.md`](drafts/issue-proposal.md) stays as
  the source of the four maintainer questions, which can still go in as a first comment.
- **Competing PRs** for the same file, all open with no reviews: #3098 (Eras256, stateful nonce
  and profiles), #3134 (Iam0TI, stateless) and #3428 (davedumto, interoperability requirements).
  #3781's description names all three and offers to converge. AutoLayer, another RFP respondent,
  said it won't open a competing spec PR.

### Review of #3781 (2026-11-12)

jeesunikim left two inline comments; okarcz accepted both on 2026-11-12.

1. **`extra.receiverAuthorizer` with two modes** (line 71), as in `scheme_upto_svm.md`.
   Facilitator-delegated: the server copies the facilitator's key from `/supported`, as
   `facilitatorAddress` works today. Self-managed: the server puts its own key there and, at
   `/settle`, sends its own auth entry for `settle_upto`. That entry covers every argument,
   including `actual_amount`, so the facilitator can't charge more than the server signed, and
   open authorizations survive a change of facilitator. The contract's `require_auth()` already
   covers all arguments, so only the parameter name changes (`facilitator` →
   `receiver_authorizer`). Open: the payload field name, the limit on the server entry's
   `signatureExpirationLedger`, and whether the key must be a `G...` account.
2. **No x402 nonce storage in UptoProxy** (line 182), as in #3134. Soroban's auth nonce already
   makes each signed entry single-use. ADR 0010 D6's two reasons for storing it are weak: the
   host's nonce entry can be read with `getLedgerEntries`, and a client that signs two entries with
   the same x402 nonce signed two payments (today the second seller serves and goes unpaid). `nonce`
   stays as a signed payment ID in the arguments and the `upto_settled` event; `is_nonce_used` and
   `NonceUsed` go. Open: key the facilitator's zero-settlement record on Soroban's nonce.

Both need a new WASM and a new canonical testnet address, the e2e suite rerun, and ADR 0010, the
threat model, the testnet report and the spec updated.

**Done on 2026-11-12** (branch `lore-0034-review-fixes`, committed, nothing posted upstream):

- UptoProxy changed as above, error code 7 retired (not renumbered). `cargo test` 40/40 and the two
  WASM tests pass.
- The e2e suite settles again: the receiver authorizer signs its own address-credential entry
  (`packages/signer-pool` refuses source-account entries since `d85b041`, which had blocked the
  suite until 0015). 61/61 on testnet against the new proxy `CDPHI4JY…EA2X` (WASM `a3d7bd0a…f666`),
  including a self-managed payment relayed by another facilitator.
- Contract README, ADR 0010 (D6 amended, D12 added), threat model, testnet report (new run on top),
  `deploy/testnet.env.example` and `drafts/scheme_upto_stellar.md` updated. The `docs/scf/`
  milestone 1 documents keep the old address: they record what milestone 1 delivered.

**okarcz's decisions on the open points (2026-11-12):**

- The payload field is `payload.receiverAuthorization` (base64 `SorobanAuthorizationEntry`).
- The receiver authorization's `signatureExpirationLedger` is at most the client's
  `allowance_expiration_ledger`.
- The spec allows `G...` and `C...` receiver authorizers (a `C...` one is verified only by the
  enforcing simulation, as for a smart-wallet client); our seller SDK signs with a `G...` key first.
- The facilitator keys its zero-settlement record on `(from, authorization nonce)`.

**Emerged while writing the spec** (for okarcz to confirm):

- In self-managed mode the receiver authorizer signs only at `/settle`, so `/verify` simulates in
  recording mode and checks the client's signature and authorization nonce itself; the enforcing
  simulation moves to settlement. A `C...` client's failing `__check_auth` then surfaces only at
  settlement (Security Considerations, item 6).
- A self-managed `/settle` with amount 0 still needs `payload.receiverAuthorization`, since it is
  what authorizes the server's claim.
- In facilitator-delegated mode the facilitator MAY still authorize as the operation source, but
  never with source-account credentials when the operation has no source of its own.
- ~~Non-zero settlements no longer need a facilitator record.~~ Reversed by okarcz after the code
  review (2026-11-12): the facilitator records `(from, authorization nonce)` before every
  settlement, so concurrent `/settle` calls on one payload don't pay for a doomed duplicate.
- New error reason `invalid_upto_stellar_payload_receiver_authorization`;
  `invalid_upto_stellar_payload_nonce_used` now means the client entry's authorization nonce.

**okarcz's decisions from the code review (2026-11-12):**

- Record every settlement before submitting it (above).
- Add an e2e scenario for self-managed mode: the seller's account is the receiver authorizer and
  the other facilitator relays its entry.
- A facilitator that doesn't relay self-managed payments refuses them at `/verify` with
  `invalid_upto_stellar_payload_receiver_authorization`.

**okarcz's decisions from Stan's review of #181 (2026-11-13):**

- A recorded settlement reopens for the same client entry and actual amount while that entry is
  unexpired: SHOULD when nothing was sent (as `exact` does since 0073), MAY when its transaction
  ended `FAILED`, which rolls back the host's nonce. Unlike `exact`, the seller has already served
  and the client has no reason to sign again. A reopened settlement repeats the enforcing
  simulation first, and an uncertain outcome never reopens. Written into the spec (Phase 4, Security
  item 9), the contract README, ADR 0010 and the threat model.
- For 0015: how many resends per entry after a `FAILED` transaction, and how a reopen is claimed.
- `UptoTerms.facilitator` in the e2e code is now `receiverAuthorizer`; `settleAndCheck` takes the
  authorizer, submitter, payer and channels, and the self-managed relay scenario uses it.
- The spec's 2026-11-12 fee figures now come from the 61/61 run; the issue draft and
  `deploy/README.md` name `CDPHI4JY…EA2X`; the signer-pool smoke script signs an
  address-credential receiver entry (it had been broken since `d85b041`; not run). The e2e suite
  passed 61/61 again on 2026-11-13 against the same proxy
  (`contracts/upto-proxy/e2e/results/testnet-results-2026-11-13.json`); the report keeps citing the
  2026-11-12 run.

### Upstream update (2026-11-13)

Posted by okarcz's go, step by step:

- **Spec:** `a3ac96fe` "docs(specs): add receiver authorizer modes to upto on Stellar", signed,
  pushed to `karczuRF/x402:feature/upto-stellar-spec`; the file equals
  [`drafts/scheme_upto_stellar.md`](drafts/scheme_upto_stellar.md) as merged in #181. Local
  `main` of the fork clone was moved to upstream `27e37052` first; upstream changed no `upto` spec
  and none of the anchors the draft links to, so no rebase was needed.
- **Description:** replaced (the posted body is the record): the two receiver authorizer modes, single use from Soroban's nonce, proxy `CDPHI4JY…EA2X` and
  the 61/61 run, an "Updated after review" line, and the relationship to #3134 instead of #3098.
- **Replies** to both of jeesunikim's comments (`discussion_r4564647727`, receiver authorizer;
  `discussion_r4564648146`, no nonce storage). okarcz left out of the first reply the two points
  still listed above for confirmation (recording-mode `/verify` in self-managed mode, and a
  self-managed zero `/settle` carrying `receiverAuthorization`); both stay in the pushed spec.
- **PR comment** (`issuecomment-6856267580`): asks a maintainer to approve the CI runs and
  jeesunikim to look again.
- **CI:** CarsonBot's checklist (`issuecomment-6729323361`) had only "CI passes" open, failing
  `lint-python`, `test-python` and `Check Python` on `f31b9d9`. Both failures were infrastructure:
  a 504 while downloading tools, and the runner picking Python 3.15, which `rignore` (PyO3) can't
  build on. Python CI passes on upstream `main` since. The runs for `a3ac96fe` show
  `action_required`: a fork's workflows wait for a maintainer. Vercel's preview still waits for a
  Coinbase team member, as for any outside contributor.

**Future work:** C-account signing in our seller SDK (backlog task 0146, Milestone 3). Enforcing
the receiver-entry rules in the facilitator belongs to 0015.

**Note for whoever builds the seller SDK (2026-11-13):**

- There is no seller SDK package yet. `packages/sdk` was empty and 0101 removed it (`623bfa26`);
  0102 creates it with its first helper. "Our seller SDK" above means the planned seller-side code.
- The seller-side `upto` code lands in two places: the `upto` `server` class upstream (step 3) and
  the Rust crate, part 2 (0140).
- The `server` class needs, at the 402:
  - `extra.areFeesSponsored: true`;
  - `extra.receiverAuthorizer`: the address from the facilitator's `/supported` entry
    (facilitator-delegated) or the seller's own public address (self-managed). The seller picks
    the mode in its configuration.
- At `/settle`, in self-managed mode only:
  - build the receiver authorization entry from the client's entry and the actual amount: the 10
    `settle_upto` arguments, no sub-invocations, a random nonce, and a `signatureExpirationLedger`
    no later than the client's `allowance_expiration_ledger` (spec, "Receiver Authorization
    Entry");
  - sign it with a `G...` key through a pluggable signer, so `C...` signing can come later;
  - send it as `payload.receiverAuthorization`, for a zero amount too;
  - handle a facilitator that refuses self-managed payments
    (`invalid_upto_stellar_payload_receiver_authorization`).
  - Unit tests: the entry matches the spec's tree byte for byte, the expiry bound, a zero amount.
- Check first: how the server in `svm/src/upto/` adds its signature to the payload before
  `/settle`. In x402 the payload comes from the client. Not checked yet.
- The `client` class puts `requirements.extra.receiverAuthorizer` in the `receiver_authorizer`
  argument. `contracts/upto-proxy/e2e/src/upto.ts` already does this.
- The backlog task for `C...` signing is 0146: it lands in both the `server` class and 0140.
- 0015 still says `facilitator.require_auth()` and doesn't cover self-managed mode. Update it after
  #181 merges.

## Design Decisions

### Planned

- **okarcz confirmed emerged decisions 1, 2 and 4 on 2026-10-12:** the payload is the signed
  entry alone, the proxy address is pinned in the spec, and the spec suggests an `upto` fee
  ceiling of about 500,000 plus a keeper for the accepted tokens' instances. Decisions 1 and 2
  remain open questions to the maintainers in the issue.

### Emerged

1. **Payload is the signed entry alone** (`payload.authorization`, base64
   `SorobanAuthorizationEntry`), not `exact`'s `payload.transaction`. Every signed argument can be
   read from the entry, and a client-built transaction would add source, fee and sequence fields
   the facilitator must ignore. This closes item 1 of 0005's spec-input list for the draft; it is
   question 2 to the maintainers.
2. **Proxy address pinned in the spec**, not a requirements field, like EVM's fixed
   `x402UptoPermit2Proxy`. A resource server must not be able to point a client's `approve` at
   another contract.
3. **The client may skip simulation.** The tree is fully determined by the requirements, so the
   client can build it directly (as the 0004 suite's `clientSignDirect` does); simulating with the
   facilitator as source stays an option for preflight.
4. **Fee ceiling note**: the spec says `exact`'s 50,000-stroop default is too low for `upto`
   because of rent, and suggests a separate `upto` ceiling of about 500,000 (330,032 measured in
   0035 when a SAC instance extends itself in the same settlement; up to about 480,000
   extrapolated). A busy token's instance rarely charges it: USDC's was prepaid for months on
   2026-12-08, so no keeper extends it (0176).
5. **Links point to `develop`** in our public repo. ADR 0010, the testnet report and the threat
   model are all on develop since PR #14 merged.
6. **Task converted to a directory** to hold the drafts.
7. **The spec PR comes from the personal fork** `karczuRF/x402`, not an org fork: the commit must
   be signed by its author, and an org fork can still carry the code PR later (ADR 0001).

## Open

- **#3781:** wait for the CI approval and jeesunikim's re-review (asked 2026-11-13); reply to
  Eras256's convergence comment of 2026-10-23; ask through the Technical Steering Committee, or
  SDF's board seat, if it stalls. Optionally post the four maintainer questions as a first
  comment and point #3098 and #3134 at #3781.
- **Code PR:** the `upto` classes wait on 0015. The org fork of `x402-foundation/x402` (ADR 0001)
  can be created for it.
- The mainnet deployment row stays TBD until there is one (and a decision on the deployer key,
  0026).
- `docs/rfp/07` wording: only with okarcz's go-ahead.
