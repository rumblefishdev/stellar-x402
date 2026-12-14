---
id: "0140"
title: "Rust crate, part 2: upto, the buyer side, more frameworks and crates.io"
type: FEATURE
status: active
owner: akot
milestone: 3
related_adr: ["0001"]
related_tasks: ["0136", "0015", "0034", "0041", "0075", "0102", "0163", "0165"]
tags: [sdk, rust, seller, priority-medium, effort-medium, platform]
links:
  - ../../../../docs/rfp/07-x402-facilitator-bazaar.md
  - ../../../../docs/rfp/x402-facilitator-bazaar-technical-architecture.md
history:
  - date: "2026-11-12"
    status: backlog
    who: akot
    note: >
      Spawned from 0136 when it started: the Milestone 2 plan carries the crate's second half to
      Tranche #3, and no task held it.
  - date: "2026-12-14"
    status: active
    who: akot
    note: >
      Started. The shape of `upto` is fixed by PR #344 and the spec in x402-foundation/x402#3781;
      the facilitator's `/settle` for `upto` (0015) is still to come.
---

# Rust crate, part 2: upto, the buyer side, more frameworks and crates.io

## Summary

As a Rust developer, I want the crate from 0136 to cover `upto`, to pay as well as charge, to fit
my web framework and to install from crates.io, so that the Rust SDK the proposal describes is
complete.

## Context

- The Panel Review response splits the Rust crate in two: part 1 in Tranche #2 (0136), part 2 in
  Tranche #3. 0136 is a seller's paid request with `exact` on one framework.
- The proposal's architecture (§7) describes the Rust SDK as a Stellar scheme plugin that builds
  and signs Soroban auth entries, as `@x402/stellar` does in TypeScript. That is the buyer side,
  and 0136 leaves it out.
- `upto` in Rust needs what TypeScript needs first: the facilitator settling `upto` (0015) and
  the accepted scheme spec (0034). If either is late, the `upto` part waits and the rest ships.
- 0136 closes with a list of what it left for part 2 and a record of whether the crate builds on
  an existing Rust x402 crate. Read both before planning: they may add to or cut this scope.

## Scope (akot, 2026-12-14)

Read against 0136's leftovers, 0165, the `upto` spec (0034, x402-foundation/x402#3781) and the
facilitator's `/verify` for `upto` (PR #344). This replaces the first plan.

1. **`upto`'s shape is closed.** PR #344 lands as it is; the spec has Stellar's approval and
   waits for upstream's merge. Only tests, documents and comments may still change.
2. **Seller, `upto`:** built to the spec and #344, in both modes: facilitator-delegated, and
   self-managed with a signed `receiverAuthorization`. Tested on a fake facilitator, and `/verify`
   live against a facilitator run locally with `UPTO_VERIFY=true`.
3. **No settled `upto` transaction yet.** Our facilitator's `/settle` still answers
   `unsupported_scheme` for `upto` and `/supported` does not list it: later slices of 0015. The
   first acceptance criterion stays open until then.
4. **Buyer: `exact` only.** A Rust client pays a 402 through our facilitator on testnet, and a
   test compares the signed entry with the one `@x402/stellar` builds from the same input. A buyer
   for `upto` waits for 0015.
5. **Settlement after the whole body:** the body is held as upstream holds it, with a size limit
   and a way out for a route that must stream.
6. **`Retry-After` on 503 `no_lease` / `shutting_down`: not asked again**, as `@x402/express`.
7. **`extension_echo_mismatch` is built**, the one check of upstream's that part 1 lacks.
8. **crates.io: everything but the publication.** Metadata, docs.rs, the version policy, the
   release step in CI, `cargo publish --dry-run`. `cargo publish` is the owner's, after the task
   is merged and closed.
9. **Two frameworks beyond axum.** A tower layer on the `http` crate's types, without axum, with
   an example on bare hyper; the axum layer stays as a thin addition to it. actix-web behind the
   feature `actix`, with its own example server. The payment's flow and every answer's wording
   move to the core, so both integrations call it and neither copies it. The axum layer's test
   requests pass on actix too, the frameworks' own differences recorded. The README names only
   frameworks something ran on.

Out of scope: `apps/facilitator`, the contracts, mainnet, and the TypeScript `upto` helpers (0163).

### 0136's leftovers

| Leftover | Verdict |
| --- | --- |
| `upto`; the buyer's side | Built: points 2 to 4 |
| Frameworks beyond axum | Built: point 9 |
| Publishing to crates.io | Prepared, not published: point 8 |
| Path parameters and `routeTemplate` | Done in 0165 |
| `extension_echo_mismatch` | Built: point 7 |
| Settling after the whole body | Built: point 5 |
| `Retry-After` on 429 and 503 | No: point 6. The buyer gets 402 after the route ran, as from `@x402/express` |
| A live test in the repo | Built with the buyer (point 4): the first live run the crate can make alone |
| `form-data` and `text` bodies in a listing; MCP tools | No: no seller of ours lists such a route, and the MCP servers are TypeScript |
| More than one way to pay (`accepts` holds one) | No: nothing in the scope needs it; a seller that takes `exact` and `upto` mounts two routes |
| Settling before the route runs (`upfront`) | No: nothing in the scope needs it, and `upto` settles after the route by definition |
| A retry of `/supported` on 429 | No: `connect` fails at start, where the seller sees it, and a lazy gate reads again on the next request |
| A buyer who disconnects | No: settling on a task of its own ties the core to one runtime. The README keeps the warning |
| An event that names its route | No: no seller asked; one `on_event` per gate, and a gate per route, already tells them apart |
| A muxed `payTo` settled on testnet | No: accepted as terms since part 1, and no point of the scope pays one |

### Pull requests

One after another, each to `develop`:

1. This scope; the payment's flow moved to the core and the tower layer cut out of `src/axum.rs`,
   with no change in behaviour.
2. `extension_echo_mismatch`, settlement after the whole body, the hyper example.
3. Seller `upto`: the terms in the 402, the actual amount after the route, delegated mode.
4. Signing: the `exact` buyer and `receiverAuthorization` for self-managed mode, the live test.
5. actix-web: the integration, its example and tests; CI builds and tests every feature.
6. The release's preparation, the guide page, the licence audit.

## Implementation Notes

### PR 1: the flow in the core, the tower layer

- `src/gate.rs` (no feature): `PaymentGate`, `PaidRoute`, the events, and a paid request as two
  calls around the route, `PaidRoute::before(&Asked) -> Before` and
  `PaidRoute::after(verified, status, cache_control) -> After`. Every answer to the buyer is
  worded there, as a status, headers and a body.
- `src/tower.rs` (feature `tower`): `PaidRoute` as a `tower_layer::Layer`, for a service on
  `http::Request` whose response body is `From<Bytes>`; the service's own error passes through.
- `src/axum.rs` (feature `axum`, which turns `tower` on): the old paths re-exported, and
  `routed`, which reads `MatchedPath` and `OriginalUri`.
- `tests/axum_layer.rs` is unchanged and passes; `tests/tower_layer.rs` (3 tests) calls the layer
  around a plain service with `Bytes` as its body. 120 tests with axum, 71 with `tower` alone, 68
  with no feature. CI checks the three sets, on 1.97.1 and on 1.81.

### PR 2: the echo check, the whole body, hyper

- `PaymentPayload::echoes` (`src/payment.rs`) is upstream's `validateExtensions`; the gate answers
  402 `extension_echo_mismatch` between the terms' match and `/verify`.
  `tests/fixtures/extension-echo-upstream.json` holds the verdicts of `@x402/core` 2.34.0 on 25
  echoes of the 402 in `payment-required-upstream.json`; the test runs the same 25.
- The tower layer reads the route's whole answer, up to `PaidRoute::body_limit` (2 MiB unless
  set), before it settles. A body that breaks, or is over the limit, gets 500, is not settled and
  reports `PaymentEvent::BodyFailed`. `PaidRoute::streamed()` is the way out: settled on the
  status and headers, as part 1 settled every route.
- Upstream on the same routes (`@x402/express` 2.34.0 behind a fake facilitator, 2026-12-14): a
  route that writes and then ends is held and settled; one that writes and then throws gets
  express's 500 and no `/settle`; one that destroys the connection, or never ends, gets no
  `/settle` either. The crate's 500 carries upstream's `{"error": "Internal Server Error"}`,
  express's its own HTML page.
- `examples/weather_hyper.rs`: the weather seller on hyper 1 alone, built with
  `--no-default-features --features tower`. Run against the testnet facilitator, unpaid: 402
  with the terms and the `bazaar` block, the browser's page, 405 for `POST` and `OPTIONS`, 404
  elsewhere. Its paid run comes with PR 4's buyer.
- 2.31.0 to 2.34.0, by a diff of `@x402/core`'s and `@x402/extensions`' server builds: nothing
  that words an answer to the buyer changed, so the rustdoc and the README now name 2.34.0.
- 130 tests with axum, 74 with `tower` alone, 71 with no feature.

### PR 3: the seller's `upto`

- `PaymentGate::charge_up_to` prices a route with `upto`: the 402 names the maximum,
  `areFeesSponsored: true` and the facilitator's `receiverAuthorizer` from `/supported`
  (facilitator-delegated mode). The self-managed mode needs a signature and comes with PR 4.
- The route says what it used as with upstream: the `Settlement-Overrides` header on its answer,
  which the layer reads and takes off. `SettlementOverrides` writes it (`base_units`, `usdc`); in
  axum a handler returns it before its answer. `/settle` gets the same payment and the same
  terms with `amount` changed, and the buyer's `PAYMENT-RESPONSE` the facilitator's `amount`.
- `PaidRoute::after` takes `Answered` (status, `Cache-Control`, `Settlement-Overrides`) in place
  of two arguments.
- `tests/fixtures/settlement-overrides-upstream.json`: `@x402/express` 2.34.0 on 29 routes
  (`upstream/settlement-overrides.mjs`). The crate gives the same status, `/settle` amount,
  `PAYMENT-RESPONSE` and body on 24, and refuses 5 that upstream sends on (decision 12).
- Not run against a real facilitator: ours lists no `upto`, so by decision 10 the route does not
  start against it. `/verify` live needs a local facilitator with `UPTO_VERIFY=true` and a signed
  `upto` payment; the session has no PostgreSQL to run one. Open, with PR 4.
- 143 tests with axum, 77 with `tower` alone, 74 with no feature.

## Design Decisions

### From Plan

Points 1 to 9 of the scope, and the verdicts on 0136's leftovers.

### Emerged

1. **One `PaidRoute` for every framework, not one type per integration.** `charge` returns it,
   and each feature gives it a trait: tower's `Layer` now, actix's `Transform` in PR 5. The axum
   feature adds no layer of its own; the tower service asks `axum::routed` for the pattern and
   the original URI when that feature is on. A wrapper type per framework would have doubled
   `PaymentGate` and `PaidRoute`'s builders to forward to the core. A tower service that is not
   behind axum's router finds neither extension and behaves as without the feature.
2. **The tower layer keeps the service's response type** and asks that its body be `From<Bytes>`,
   which `Full<Bytes>`, `Bytes` and axum's `Body` are. A body type of the crate's own would have
   changed the type every seller's stack sees and added `http-body-util` to the public API; a
   seller with a boxed body maps it before the layer.
3. **`before` and `after` are public**, with `Asked`, `Answer`, `Before`, `After` and `Verified`.
   A seller on a framework the crate has no feature for gets the same answers, word for word,
   without copying them; the README's six steps by hand are gone.
4. **The newest upstream is 2.34.0** (2026-12-14), not 2.31.0, so decision 23 of 0136 now means
   2.34.0. What changed for a seller's answers between the two is in `@x402/express`'s body
   buffering (PR 2 checks the crate against it); the 402 and the facilitator's wording are the
   same. The repo's TypeScript stays on 2.31.0; dependabot's #329 would raise it to 2.33.0.

5. **The body limit is 2 MiB unless the seller sets one**, axum's own default for a request's
   body; upstream holds without a limit. Over it the buyer gets 500 and nothing is settled,
   as for a body that breaks: the gate cannot send part of an answer and then charge for it, and
   settling first would be part 1's order again. A seller with larger answers raises the limit or
   marks the route `streamed`.
6. **A held answer loses its trailers**, since the layer rebuilds the body from its bytes. A route
   that sends trailers is `streamed`.
7. **Echoed numbers are compared by value**, so `14` equals `14.0`: upstream compares what
   JavaScript read from JSON, where both are one number. serde_json would tell them apart.
8. **Only `bazaar` and `builder-code` are known to the echo check.** Upstream also has fields a
   registered extension marks as dynamic (`sign-in-with-x`, `offer-receipt`) and an additive
   array for a builder code the server advertises; the crate advertises neither, so an echo of
   them is taken as it is, as upstream takes an extension the server did not advertise.
9. **The hyper example picks its route by hand**, and answers 405 before the layer: the layer on
   the whole service would answer 402 to a `POST` or a browser's `OPTIONS` (0136, decision 17).

10. **An `upto` route starts only against a facilitator that lists `upto` with a receiver
    authorizer** (proposed and built, akot to confirm). Three versions were weighed:
    - **A, strict (built).** What decision 13 of 0136 does for `exact`: a connected gate refuses
      the route at start (`GateError::Unsupported`, or `NoReceiverAuthorizer`), a lazy one
      answers 500 and reports `Unsupported`. No new setting. Until 0015 lists `upto`, a route
      cannot start against our facilitator; tests use a facilitator that lists it.
    - **B, strict with an opt-in.** A plus a setting by which the seller names the receiver
      authorizer itself for a facilitator that does not list `upto` yet. The whole path would run
      against our facilitator today, up to `/settle`'s `unsupported_scheme`: served, not paid.
      The setting outlives its reason, and a wrong key in it fails every payment at `/verify`.
    - **C, open.** Trust the seller's configuration and learn at `/verify`, as `x402-axum` of
      x402-rs does. Every request finds what start could have found, and a facilitator that
      verifies and does not settle (ours, behind `UPTO_VERIFY`) gets the route served unpaid.

    A, because the seller carries the risk of serving before settlement (`scheme_upto.md`,
    "Delivery-Before-Settlement Risk"), and a refusal at start costs nothing while one after the
    route ran costs the work. It is also what upstream does: its TypeScript server exits on a
    kind missing from `/supported`, and its Go `upto` for Solana refuses to start without a
    receiver authorizer. Card networks ask the same way: a partial approval or an incremental
    authorization is used only where the acquirer says it is supported. B is A with one more
    setting, so it can follow if the full path must run before 0015 lists `upto`.
11. **A gate keeps the `/supported` it read for its life** (0136), so a seller sees `upto` after
    a restart once the facilitator lists it. Not changed here; the README says so.
12. **A plain amount in `Settlement-Overrides` is digits only.** Upstream reads it with
    JavaScript's `BigInt`, which also takes `-5`, `0x10`, an empty text and spaces, and sends the
    text to `/settle` as written. The crate refuses those with upstream's wording for a text
    `BigInt` does not read (`Cannot convert … to a BigInt`): 402 after the route ran, nothing
    sent. Everything else is upstream's, the JavaScript error texts for a `null` or a number
    included, since the buyer reads them in `PAYMENT-RESPONSE`.
13. **The header counts on an `exact` route too**, as upstream's middleware reads no scheme. A
    Stellar facilitator refuses an `exact` payment for any amount but the signed one
    (`invalid_exact_stellar_payload_wrong_amount`), so the seller's mistake costs it the sale.
14. **Dollars are read for the network's USDC only** (7 decimals), as upstream's Stellar scheme
    knows the decimals of its default asset and no other; for another token the buyer gets
    upstream's "asset decimals are unknown".
15. **`upto` terms say `areFeesSponsored: true` whatever `/supported` says**: the spec's MUST.
    `exact` terms still copy the facilitator's value.
16. **`upto` refuses a muxed `payTo`** (`AddressError::MuxedPayTo`): the spec pays `G…` or `C…`.
17. **`GateError::Unsupported` names the scheme**; `PaymentEvent::Unsupported` still carries the
    network alone, and covers a missing receiver authorizer too.
18. **The scripts behind the upstream fixtures are in the task** (`upstream/`), so a fixture can
    be made again for a newer upstream.

## Acceptance Criteria

- [ ] Given a route priced with `upto`, when an unmodified x402 client pays it, then the server
      settles the actual amount through our facilitator, and the run's transaction hash is
      recorded for the Tranche #3 evidence
      (open: the seller's side is built in PR 3 and tested against upstream's middleware; our
      facilitator's `/settle` refuses `upto` and `/supported` does not list it until later slices
      of 0015, and no unmodified client signs Stellar `upto` yet)
- [ ] Given a 402 from a Stellar seller, when the Rust client pays it with `exact`, then our
      facilitator settles the payment on testnet, and a test covers the signed entry against one
      `@x402/stellar` builds from the same input; or the buyer side is dropped in writing
- [ ] Given each framework the task names, when its example server runs, then it charges for a
      route as part 1's example does
- [x] Given a paid route whose streamed body breaks before it ends, when the server answers, then
      nothing is settled, as with upstream's middleware; or the README says why it still is
      (PR 2: `a_body_that_breaks_before_its_end_is_not_settled`, and the run of upstream 2.34.0
      on the same route)
- [ ] The crate is on crates.io under Apache-2.0, its docs build on docs.rs, and a release is one
      documented step
- [ ] The dependencies pass the licence audit, and CI builds and tests every feature
- [ ] The seller guide has a Rust page that a new seller can follow to a paid request on testnet
