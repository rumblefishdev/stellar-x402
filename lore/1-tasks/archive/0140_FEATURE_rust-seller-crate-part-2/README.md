---
id: "0140"
title: "Rust crate, part 2: upto, the buyer side, more frameworks and crates.io"
type: FEATURE
status: completed
owner: akot
milestone: 3
related_adr: ["0001"]
related_tasks: ["0136", "0015", "0034", "0041", "0075", "0102", "0163", "0165", "0186", "0187"]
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
  - date: "2026-12-15"
    status: completed
    who: akot
    note: >
      Closed. #350, #353 and #356 are merged: five criteria of seven met. The two that wait for
      0015, the `upto` payment through our facilitator and the crates.io release, moved to 0187;
      the Rust `upto` buyer is 0186. Seven feature sets tested (229 tests with every feature), 46
      decisions.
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

Opened as six (#349, #350, #352, #353, #355, #356) and joined into three on akot's word
(2026-12-14), with the commits unchanged: parts 1 and 2 are #350, parts 3 and 4 are #353, parts 5
and 6 are #356, each on the one before. The notes below keep the six parts' names.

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

### PR 4: signing, the `exact` buyer and the seller's own `upto` key

- The feature `signing` (`ed25519-dalek` 2, `sha2` 0.10, `stellar-xdr` 22.2): `Signer`, an
  account's key read from its secret seed, signs Soroban authorization entries.
- **Buyer, `exact`:** `Buyer::pay` takes a 402's `PAYMENT-REQUIRED` and returns the
  `PAYMENT-SIGNATURE` to ask again with. It makes upstream's requests in upstream's order: the
  latest ledger, Horizon's last 20 ledgers for their pace, the transfer simulated, the one entry
  signed, the transfer simulated again. `examples/buyer.rs` pays one URL.
- `tests/fixtures/exact-client-upstream.json` (`upstream/exact-client.mjs`): `@x402/stellar`
  2.34.0's client on canned answers of the RPC and Horizon, with the clock fixed, for four ways
  Horizon can answer. The crate's buyer, given the same answers, sends the same two transactions
  to be simulated and makes the same payment, byte for byte, the signed entry in it.
- **Seller, `upto`, self-managed:** `PaymentGate::charge_up_to_signed(…, signer)`. The 402 names
  the signer's account as `receiverAuthorizer`; `/verify` gets the buyer's payment as it came;
  `/settle` gets it with `payload.receiverAuthorization`, the seller's signed entry for the
  amount the route used (the maximum when it says nothing, zero included).
- `tests/fixtures/receiver-authorization-upstream.json` (`upstream/receiver-authorization.mjs`):
  the buyer's entry with each kind of address credentials, and for each the seller's entry for
  three amounts, signed by `@stellar/stellar-sdk`'s `authorizeEntry`. The crate sends the same
  bytes to `/settle`.
- `tests/testnet.rs`, run by hand (`--ignored`): a Rust buyer pays a Rust seller on axum through
  the public testnet facilitator, with new friendbot accounts and 0.0001 XLM through its token
  contract (the session has no testnet USDC).
- CI's `sdk-rust` job lints, tests and checks on 1.81 two more sets of features: `signing` beside
  axum (every feature there is) and `signing` alone.
- 153 tests with axum and `signing`, 75 with `signing` alone; without it the counts are PR 3's.

**Transactions on testnet (2026-12-14), for the Tranche #3 evidence:**

| What | Transaction | Ledger |
| --- | --- | --- |
| `exact`: Rust buyer, Rust seller (axum), our public testnet facilitator settles 0.0001 XLM | `4005f64b42cd6b45c1237bd521e9946beb2d72f4bca2b90c6fd155a80b3a8702` | 6245397 |
| The same, an earlier run of the same test | `40a56f6551fc2e4ae760e1be848ed8f00762ae878ed744b98fbe513533c70ab8` | 6245273 |
| `upto`, self-managed: the crate signs 250 of at most 1000; `settle_upto` on the canonical UptoProxy, submitted by `live/upto-self-managed.mjs` | `fd6e210284fdd2c5297d88e719be556607b258229f194ce24b3c58584bb35b17` | 6245333 |
| The same with the buyer's entry in `AddressV2` credentials, 400 of at most 1000 | `ee381c4926decb9f4bb6f45b38344b46841a6f97be5c2d2e4282bcee3bf31f0a` | 6245371 |
| `upto`, self-managed, after the review: the crate checks the buyer's entry against its terms (decision 40) and then signs 250 of at most 1000 | `b06f6c021f8904f05b8b8c2a2ec9c3e92738d5cbd0719ae4aab9d27fb2e6c22f` | 6247528 |

The two `upto` rows are not the first acceptance criterion's hash: no facilitator settled them.
`live/upto-self-managed.mjs` stands in for one on chain: a buyer signs the scheme's entry with the
SDK, a seller's gate from this crate signs the amount (the second test of `tests/testnet.rs`
prints what the gate sends to `/settle`), and the script submits `settle_upto` with both. The
contract took the crate's signature and moved the amount the seller signed, not the maximum.

**`/verify` live against a local facilitator with `UPTO_VERIFY=true`** (scope point 2), run on
2026-12-14 with akot, who started the database and the facilitator (the session's user cannot
reach Docker). The facilitator is PR #351's branch at `68bbdaf0`, on testnet, started by
`live/local-facilitator.mjs` as its own `test/live/upto-verify.ts` sets one up (account
`GAHUVY3M…VJNX`, channels made in `44efd812…b0f9`). `live/upto-verify-local.mjs` signs a buyer's
`upto` entry for at most 1000 stroops of XLM and runs
`a_local_facilitator_verifies_the_upto_payment_a_gate_sends` (`tests/testnet.rs`): a seller's gate
whose route uses 250.

| Mode | Buyer's credentials | `/verify` | `/settle` | Seller answers |
| --- | --- | --- | --- | --- |
| self-managed (`charge_up_to_signed`) | `Address` | `isValid: true` | `unsupported_scheme` | 402 |
| facilitator-delegated (`charge_up_to`) | `Address` | `isValid: true` | `unsupported_scheme` | 402 |
| self-managed | `AddressV2` | `isValid: true` | `unsupported_scheme` | 402 |
| facilitator-delegated | `AddressV2` | `isValid: true` | `unsupported_scheme` | 402 |

So the facilitator's `/verify`, simulation included, takes the terms and the payment as the crate
sends them, in both modes. `/settle` refuses as PR #351 says it does
("this facilitator doesn't settle upto payments yet"), and the seller answers 402 after its route
ran: the first criterion's hash still waits for 0015.

The gate talks to the facilitator through a stand-in that lists `upto` at `/supported`: the
facilitator verifies `upto` before it lists it, and by decision 10 a gate does not start a route
its facilitator does not list. Two things about the run: the repository's `compose.yaml` on an
older branch has PostgreSQL without pgvector, so the database comes from the facilitator's own
checkout; and a Docker installed as a snap reads no compose file under a hidden directory, so it
is given on standard input (`docker compose -p <name> -f - up -d < compose.yaml`).

**What PR #344 and PR #351 (0015) say that a seller on this crate meets:**

- Self-managed with a `G…` key: `/verify` simulates `settle_upto` from the receiver authorizer's
  own account, so that account must exist on chain. The seller signs nothing at `/verify`. In the
  README.
- A receiver authorizer behind a contract (`C…`) is task 0146; the crate's `Signer` is a key.
- Our facilitator takes `upto` for Stellar Asset Contract tokens only. In the README.
- Facilitator-delegated `/settle` will need an API key whose owner is linked to the terms'
  `payTo` (ADR 0018), on testnet too; self-managed needs none. `Facilitator::with_api_key` sends
  one already.
- `/supported` lists `upto` after 0178 and 0109; until then a route priced with `upto` does not
  start against our facilitator (decision 10).

Both merged on 2026-12-15. Read against the crate then: the same rules for the entry's call and the
same reasons, so nothing in the crate changes. `live/local-facilitator.mjs` now sets `RPC_URLS`,
which `develop` requires; the live run was not repeated on the merged code.

### PR 5: actix-web

- **Checked before building** (the two questions of the task's start):
  - _Can the route's pattern be read?_ Yes: `ServiceRequest::match_pattern()` gives it wherever
    the middleware is placed, before the route runs, a scope's prefix included
    (`/v1/assets/{id}/price`). A pattern with a regex (`{id:\d+}`) or a tail (`{tail:.*}`) gets no
    `routeTemplate` from the crate, so such a route is listed by each URL paid; a resource with
    several patterns reports the first.
  - _Do its dependencies fit Rust 1.81?_ Only an old one: actix-web 4.12.1 with actix-http 3.11.2
    (2025-11) is the newest that builds with 1.81. Everything since needs 1.88 or 1.89, the
    request-smuggling fix of actix-http 3.12.1 included. Decision 30.
- The feature `actix`: `PaidRoute` is actix-web middleware (`src/actix.rs`), on the same core as
  the tower layer. It holds the route's body with `to_bytes_limited`, reads and takes off
  `Settlement-Overrides`, and leaves `Payer` in the request for `web::ReqData<Payer>`.
- `examples/weather_actix.rs`, the weather seller. Started against the public testnet
  facilitator it answered 402 with the facilitator's terms and the `bazaar` block, and 405 to
  POST, OPTIONS and HEAD.
- **The axum layer's requests run against both frameworks.** They moved from
  `tests/axum_layer.rs` to `tests/layer/requests.rs`, which a framework's test crate includes
  with its own way to serve the three sellers (`mod server`). 52 requests, all pass on both,
  with no change to an expectation. What each framework answers in its own way is in its own
  file:

  | Request | axum (`route_layer`) | actix-web (`.to(…).wrap(…)`) |
  | --- | --- | --- |
  | POST or OPTIONS to a GET route | 405, not charged | 405 with `Allow: GET`, not charged |
  | HEAD to a GET route | served by the GET handler and charged, the listing says `HEAD` | 405, not charged; charged when the route is registered for HEAD |
  | The middleware given before the handler | does not apply | `.wrap(paid).to(handler)` panics when built (served unpaid before 4.14) |
  | What a route used (`upto`) | `(SettlementOverrides, answer)` | `.insert_header(SettlementOverrides::…)` |

- `tests/testnet.rs` pays through a seller on each integration. On 2026-12-14, through the public
  testnet facilitator, 0.0001 XLM each:

  | Seller on | Transaction |
  | --- | --- |
  | axum | `fc0c690c410efc0c65bc5fa66594bfb92d8b3c379d820aeda2ca3f043a49e586` |
  | hyper (the tower layer alone) | `28752ccc04a5cfdde4dd5d9591fcc115f9e7e05a7af6873e4456123f41605533` |
  | actix-web | `cbfd6242be0acf222fade76a72425c64d53f3803b1e88515eee89417fab1a040` |

- CI's `sdk-rust` job: `actix` alone and `--all-features` are linted and tested; the 1.81 check
  keeps every set without `actix`.
- 56 tests in `tests/actix_layer.rs` (52 shared, 4 of actix-web's own), 54 in
  `tests/axum_layer.rs` as before the move.

### PR 6: the release prepared, the guide page, the licence audit

- **Nothing is published.** `cargo publish` was not run, and nothing was done on crates.io; the
  name `stellar-x402` is free there (2026-12-14). The owner publishes after the task is merged
  and closed.
- **Prepared:** version 0.1.0; `publish = false` gone; `homepage`, `documentation`, keywords and
  categories; `LICENSE` (Apache-2.0) and `CHANGELOG.md` in the crate; the repository's resolver
  setting and toolchain pin left out of the package; docs.rs set to document every feature.
- **`cargo publish --dry-run --locked`** packages 47 files (118 KiB compressed), builds the
  package and stops before the upload. It flagged four yanked versions in `Cargo.lock`
  (`serde`, `serde_core`, `serde_derive` 1.0.229, `pin-project-lite` 0.2.17), now moved to
  1.0.230 and 0.2.19.
- **A release is one step**: push the tag `rust-v<version>`.
  `.github/workflows/release-rust-crate.yml` checks the tag against `Cargo.toml` and the
  changelog, tests every feature and publishes, with the owner's token from the `crates-io`
  environment. Without the token the step fails and nothing is released. The README's
  "Release" and "Versions" say the rest. CI runs the dry run on every push.
- **Left to the owner (akot): the crates.io account.** Which account (or team) owns
  `stellar-x402`, its API token in the `crates-io` environment as `CARGO_REGISTRY_TOKEN`, and the
  environment's rules. The workflow was not run: it needs the tag and the token.
- **docs.rs:** `RUSTDOCFLAGS="-D warnings" cargo doc --all-features --no-deps` is clean; docs.rs
  itself builds only a published crate.
- **The guide page:** `docs/guides/rust-seller.md`, a seller's first paid request on testnet,
  with `examples/quickstart.rs` as its seller. Followed to the letter on 2026-12-14: a new
  project with the page's `Cargo.toml` (the crate from `develop` by git) and `main.rs`, two
  friendbot accounts, the 402 read, and the payment by `examples/buyer.rs`: transaction
  `be5cd8e108c15201ec4c5e942d3b187d126eeb1479a833542fd28c463c106a01`. Step 4's clone has the
  buyer example once PR 4 (#353) is on `develop`.
- **The licence audit** of the crate's whole tree, by the method of
  `docs/scf/milestone-2-license-audit.md` with `--all-features`: 226 crates from crates.io, none
  under AGPL, GPL, SSPL or without a licence. Tranche #2 had 159; the growth is the features
  `signing` (28) and `actix` (39).

  | License expression | Crates |
  | --- | --- |
  | MIT OR Apache-2.0 (and its spellings) | 145 |
  | MIT | 31 |
  | Unicode-3.0 | 19 |
  | Apache-2.0 | 6 |
  | BSD-3-Clause | 3 |
  | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | 3 |
  | Unlicense OR MIT | 2 |
  | ISC | 2 |
  | Zlib OR MIT OR Apache-2.0 | 2 |
  | Apache-2.0 OR ISC OR MIT | 2 |
  | BSD-2-Clause OR Apache-2.0 OR MIT | 2 |
  | Zlib | 1 |
  | MIT AND BSD-3-Clause | 1 |
  | CDLA-Permissive-2.0 | 1 |
  | MIT OR Apache-2.0 OR LGPL-2.1-or-later | 1 |
  | Apache-2.0 OR BSL-1.0 | 1 |
  | MIT OR Apache-2.0 OR BSD-1-Clause | 1 |
  | Apache-2.0 AND ISC | 1 |
  | (MIT OR Apache-2.0) AND Unicode-3.0 | 1 |
  | (Apache-2.0 OR MIT) AND BSD-3-Clause | 1 |
  | **Total** | **226** |

  LGPL appears only as one option of three in `r-efi`, used under MIT or Apache-2.0, and
  `webpki-roots` is under CDLA-Permissive-2.0, both as at Tranche #2. New since then: BSD-3-Clause
  alone (`curve25519-dalek`, `ed25519-dalek`, `subtle`), Zlib alone (`foldhash`), and
  BSD-3-Clause as a part (`encoding_rs`). The Tranche #3 audit document is the evidence task's.

### Review of #350, #353 and #356 (karczuRF, 2026-12-14)

Twenty-seven points, none blocking, all taken; the code changes are decisions 40 to 44.

- **#350.** The README's "Without axum" is three steps, with `holds_body` and `body_failed`
  between `before` and `after`. The hold's lack of a time limit is written next to `body_limit`
  and `streamed` and in the README (the terms' `maxTimeoutSeconds` is 300 s). `echoes`' doc names
  the builder code's `a`. New tests: an error status with a breaking body or one over the limit
  goes out as it comes, on axum, actix-web and the bare tower layer; the default limit at exactly
  2 MiB and one byte more; a breaking body and one over the limit with the feature `tower` alone,
  called after `poll_ready`. "Any tower server" is gone from the README, the changelog and the
  guide. The Develop loop stops at the first failure. The hyper example's 405 has `Allow`. The
  test comments name 2.34.
- **#353.** Decisions 40 to 43. New tests: eighteen well-formed entries that are not the terms'
  (another function, contract, token, receiver, authorizer or maximum, an argument more or less,
  no `approve`, two, or one that differs in any argument), each refused before the route with
  the facilitator's reason; a simulation with `restorePreamble`; a lazy gate whose facilitator
  lists `upto` without a receiver authorizer; a header that names no amount, for the four such
  cases of upstream's fixture and for bytes that are no text. The README says a zero amount is
  what the spec allows and what our facilitator does once 0015 lands, and its table has the
  self-managed refusals and every `OverridesRefused` case.
- **#356.** The guide clones `develop`, names the Rust it was followed on, adds `serde_json` and
  says what mainnet changes besides the network. The release workflow publishes only a commit
  that is on `develop`, after CI's lint and tests for every feature set and the build on 1.81;
  the changelog check reads the version as text. CI lints `signing,actix` without `tower`. New
  tests: a streamed route whose settlement is refused gets 402 on both frameworks; actix-web's
  `{id:\d+}` and `{tail:.*}` get no template. The local `/verify` test asserts the whole outcome
  it states (`unsupported_scheme`, 402), so it fails once 0015 settles `upto`.

Checked after the fixes (2026-12-14): `cargo fmt --check`; clippy `-D warnings` and tests for
seven feature sets (150, 74, 80, 75, 133, 134 and 222 passed, none failed); rustdoc with
`-D warnings`; `cargo +1.81.0 check --locked` for the five sets without actix. On testnet: the
three `exact` payments of `a_rust_buyer` through the public facilitator
(`b9c9d7f8…7a3e` axum, `b9b0fff3…4b14` actix-web, `580130d5…76a8` hyper) and one self-managed
`upto` settlement with the new check (the table of PR 4, last row). Not run again: the local
facilitator's `/verify` (its process was stopped); the fixture's entries, signed by the SDK, pass
the same check.

### Self-review of the stack (akot, 2026-12-14)

One pass over the whole diff against `develop`, with the conditions under suspicion removed one
at a time on a copy of the crate to see whether a test fails. Nothing that serves unpaid or
charges for nothing. Fixed in #356, decisions 45 and 46:

- **The buyer signed any amount unread.** `Offer::from_header` now reads what `pay` would pay,
  and `examples/buyer.rs` says it and stops over `MAX_AMOUNT` (decision 45).
- **Decision 40's wording promised more than the check does.** The rustdoc and the README now
  say what stays the facilitator's word (decision 46).
- **Three conditions of that check had no test**: another token in every place of the entry
  (the listed "another token" was caught by the `approve`'s contract), a call under the
  `approve`, and pubnet, where any contract is signed for. Each has one now.
- Smaller: a `payTo` the buyer cannot name (muxed, or no address) is passed over for a later
  entry like any other unreadable terms (decision 42 left it out); the branch of `after` that
  signs nothing is reached only with another route's `Verified`, which its comment, a test and
  the README's row now say; new tests for a 3xx answer (settled), an amount with a sign,
  transaction data too short to hold a fee, ledgers that closed at one time, and a simulated
  entry in another account's name; "any server built on tower" is gone from `src/tower.rs` and
  `Cargo.toml` too; the README counts 54 shared requests.

Checked after: `cargo fmt --check`; clippy `-D warnings` and tests for seven feature sets (151,
74, 81, 76, 133, 135 and 229 passed, none failed); rustdoc with `-D warnings`;
`cargo +1.81.0 check --locked` for the five sets without actix. Not run again: testnet.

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
    authorizer** (confirmed by akot, 2026-12-15). Three versions were weighed:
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
19. **Signing is behind the feature `signing`, on `stellar-xdr` 22.2, and the oldest Rust stays
    1.81.** 22.2 is the newest that builds with 1.81 (newer ones need 1.84 and up). 28 more
    crates in `Cargo.lock`, no version of an existing one changed; all MIT, Apache-2.0 or
    BSD-3-Clause (`fiat-crypto` also offers BSD-1-Clause), inside the M1 audit's list. A seller
    that signs nothing builds none of them.
20. **What 22.2 lacks is handled on the bytes, in three places.** (a) A simulation's
    `SorobanTransactionData` may have a layout newer than 22.2 knows, so the buyer never decodes
    it: the envelope carries it as it came, and the fee is read from its last eight bytes, as the
    SDK's `assembleTransaction` computes it (100 plus the data's own resource fee, not
    `minResourceFee`; the fixture tells the two apart). (b) `AddressV2` credentials have the first
    kind's fields under the number 2, so an entry is decoded with the number swapped. (c) A muxed
    account inside a contract call has no form in 22.2: `SigningError::Muxed`, so a Rust buyer
    cannot pay a muxed `payTo`.
21. **The buyer asks for and signs the first kind of address credentials**
    (`useUpgradedAuth: false` in `simulateTransaction`). `@x402/stellar` 2.34.0 asks for the
    newer kind (the SDK's default from 17.5) and signs what comes back: on testnet today that is
    `AddressV2` (probed: the RPC records `AddressV2` when asked and `Address` when not). Both are
    valid by the `exact` spec, and our testnet facilitator takes both: it settled the crate's
    payment and answered `isValid: true` at `/verify` for an unmodified 2.34.0 client's. So on
    the real network the crate's entry and upstream's differ in kind; on the fixture's answers,
    where the RPC records the first kind, they are equal byte for byte. Signing `AddressV2` (a
    second preimage, with the address in it) is left for when a facilitator stops taking the
    first kind, or with a newer `stellar-xdr` (task 0186). Confirmed by akot, 2026-12-15.
22. **The buyer signs only its own transfer.** Upstream signs the entries a simulation returns
    once their signer is the payer. The crate compares the returned entry with the transfer it
    built (token, from, to, amount, nothing under it) and refuses anything else, a second entry
    included (`BuyerError::UnexpectedAuthorization`): an RPC is not trusted with what gets signed.
23. **The buyer validates terms as upstream's `validateCreateAndSignPaymentInput` does** (a
    positive whole amount, a contract as the asset, `areFeesSponsored: true`) and pays the first
    `exact` terms on a Stellar network. No spend limits and no choice among several terms, which
    upstream's `x402Client` has: the caller of `Buyer::pay` decides whether to pay.
24. **Pubnet needs `Buyer::rpc_url`**, as upstream's client needs an RPC URL there; testnet
    falls back on SDF's public RPC and Horizon as upstream does.
25. **A self-managed seller reads the buyer's entry before the route runs**, after a valid
    `/verify`, and signs for the maximum to find out whether it can. An entry it cannot sign for
    gets 402 with the scheme's `invalid_upto_stellar_payload_malformed` or
    `…_unsupported_credential_type` and `PaymentEvent::AuthorizationUnread`, in place of a route
    that ran and a `/settle` that cannot be asked. It reads `Address` and `AddressV2` and refuses
    the source account's credentials and credentials with delegates, as the scheme does.
26. **The seller's entry is signed with the first kind of address credentials, expires with the
    buyer's allowance, and its nonce is made from the buyer's entry and the amount**
    (`sha256("stellar-x402 receiver authorization" ‖ entry ‖ amount)`, first 8 bytes). So the
    second `/settle` after a `settlement_pending` sends the same entry, and two amounts for one
    payment never share a nonce. The scheme leaves the nonce to the signer.
27. **The seller checks nothing of the buyer's entry against its terms** (`to`, the maximum, the
    authorizer): `/verify` does, and a signature over other arguments than the facilitator
    submits authorizes nothing. A lying facilitator can serve a seller unpaid in any mode.
    _Replaced on review by decision 40._
28. **Self-managed needs the facilitator to list `upto`, and no key of its.** `Supported::supports`
    asks for the facilitator's receiver authorizer only when the terms name none
    (`PaymentRequirements::with_receiver_authorizer`), and `with_supported` leaves the seller's
    in place. Decision 10 (strict) holds for both modes.
29. **The live test pays in XLM through its token contract**, with new friendbot accounts, as
    `apps/facilitator/test/live/pay-through.ts` does: testnet USDC comes from Circle's faucet,
    and the test must run on any machine.
30. **The feature `actix` needs Rust 1.88 or newer; every other feature stays on 1.81.** The
    crate asks for actix-web 4.14 or newer, and `Cargo.lock` holds 4.23.1 with actix-http 3.23.0
    (Rust 1.89). The other way, keeping 1.81 for `actix` too, means a lock on actix-web 4.12.1:
    the last for Rust below 1.88, a year without security fixes, a request-smuggling fix among
    those it lacks. A seller on actix-web is on a current Rust anyway to have those. The floor is
    4.14 and not 4.13 for the second reason: before 4.14, `web::get().wrap(mw).to(handler)`
    dropped the middleware silently, so a paid route was served unpaid; since 4.14 it panics when
    built. 39 more crates in `Cargo.lock` (a second `http`, 0.2, among them), no existing entry
    changed, and `cargo update` keeps actix-web where it is (the floor leaves the resolver no
    1.81-compatible version to fall back to). Licences: MIT or Apache-2.0, one with a
    BSD-3-Clause part (`encoding_rs`), one Zlib (`foldhash`): inside the M1 audit's list. CI
    checks 1.81 for every set of features without `actix`. Confirmed by akot, 2026-12-15.
31. **`PaidRoute` is the actix-web middleware itself**, as it is the tower layer: no second type
    to keep equal. It goes on the route after `.to(…)`, axum's `route_layer`.
32. **No dev-dependency on actix-web.** Its tests and example use the optional dependency and
    start `HttpServer` under tokio, so a build without the feature compiles no actix crate.
33. **One set of requests for every integration** (`tests/layer/requests.rs`), included by each
    framework's test crate. A new integration passes the set by writing three small servers.
34. **`SettlementOverrides` is an actix-web header pair** (`TryIntoHeaderPair`), the counterpart
    of axum's `IntoResponseParts`.

35. **The Rust page is in this repository, `docs/guides/rust-seller.md`.** 0075 holds the seller
    guide and has not settled its place (`docs/`, the example's README, or a pull request to
    `stellar/stellar-docs`), and the TypeScript page does not exist yet. A page under
    `docs/guides/` is where a guide in this repository would go, it can be moved or lifted into
    stellar-docs whole, and 0075's history now points at it. It covers the paid request; getting
    listed is 0075's subject and is named only as a next step.
36. **The guide charges in testnet XLM, through its token contract.** Friendbot's accounts can
    then sell and pay with nothing else: no trustline, no faucet. USDC is the first "Next" step,
    with the trustline check 0094 recommends.
37. **The first version is 0.1.0, released by a tag `rust-v<version>`**, and the version policy
    is in the README: before 1.0 a minor version may break, the oldest Rust and the upstream
    version the answers follow change only in a minor version.
38. **CI runs `cargo publish --dry-run` on every push**, so a change that makes the crate
    unpublishable (a file the package lacks, a dependency by path) fails its pull request and not
    the release. The dry run does not mind a version that is already on crates.io (checked with
    cargo 1.97.1), so it keeps passing between releases.
39. **No new audit tool.** The licences are counted with `cargo metadata`, as the tranche audits
    count them; `cargo-deny` in CI would be a new dependency of the build for a check made at
    each tranche boundary.
40. **A self-managed seller checks the buyer's entry against its own terms before it serves**
    (karczuRF's review of #353; replaces decision 27). The entry is already decoded to be signed
    for, so the check costs nothing, and self-managed mode is the one sold on not depending on
    one facilitator. The rule is the one our facilitator's `/verify` follows (PR #344,
    `verify-upto.ts`): `settle_upto` on the network's canonical UptoProxy, for the terms' token,
    `payTo` and maximum, with the seller's key as the receiver authorizer, and under it one
    `approve(payer, proxy, maximum, ledger)` on that token with nothing under it. The reasons are
    the facilitator's too, `…_wrong_contract` and `…_auth_mismatch`, and not `…_malformed` as the
    review suggested: a buyer then reads one reason for one fault whoever refused. Only testnet
    has a canonical UptoProxy in the spec, so on pubnet any contract passes: the signature is
    bound to that contract and moves nothing of the seller's.
41. **A `Settlement-Overrides` header that names no amount is reported, and settles as before**
    (`PaymentEvent::OverridesIgnored`, review of #353). The wire answer stays upstream's. A header
    that is not text is no longer dropped by the integrations: they pass it with its other bytes
    replaced, so it is reported too, and one that still reads as JSON with a broken amount is
    refused like any amount that is no number.
42. **The buyer passes over terms it cannot read** for a later `exact` entry, and tells the first
    entry's refusal when none is left (review of #353). Upstream's client takes the first entry
    of its scheme and network and fails on it.
43. **Two public items are gone before the first release** (review of #353):
    `PaymentRequirements::with_receiver_authorizer` is the crate's own, since it took any text and
    any scheme, and `Answered` has no `Default`, since a status of zero counts as sold.
44. **The review's fixes are commits on top of the stack, in #356**, and not spread over the three
    branches: part 5 moved the layer's tests to `tests/layer/requests.rs`, so a fix under it would
    conflict in every commit above, and the three merge one after another anyway.
45. **`Buyer::pay` keeps no limit of its own; `Offer::from_header` reads the terms first**
    (self-review; adds to decision 23). A limit inside `pay` needs a token to count in, and a
    caller that pays several sellers has its own budget; what it lacked was a way to read the
    amount, the token and the account without decoding the header by hand. `Offer` makes the
    choice among several terms that `pay` makes, from the same code. The example has the limit.
46. **The seller's check of a buyer's `upto` entry is of its call, not of its validity**
    (self-review; narrows decision 40's words, not its code). The buyer's signature, `valid_after`,
    `deadline` and the allowance's expiry stay with the facilitator's `/verify`: an account's
    signers and the ledger are on chain, and the gate reads no chain. So a facilitator that calls
    an unsigned or expired entry valid still gets the route served and no settlement.

## Future Work

What this task left, all of it in other tasks:

- **The `upto` hash through our facilitator** (the first criterion): moved to 0187. Waits for 0015's later
  slices (`/settle` for `upto`, then `/supported` listing it after 0178 and 0109). Then: a seller
  with `charge_up_to` against the facilitator, an unmodified client's payment, the hash here.
- **The publication** (the crates.io criterion): moved to 0187. akot, 2026-12-15: nothing is
  published before our facilitator settles `upto` (0015), since a version on crates.io cannot be
  taken back.

Spawned:

- **0186**: the Rust buyer pays with `upto` and signs the newer address credentials.
- **0187**: the crate's publication on crates.io, after 0015.

Elsewhere already: a receiver authorizer behind a contract is 0146; the TypeScript `upto`
helpers are 0163; the seller guide's other parts are 0075.

## Acceptance Criteria

- [ ] Given a route priced with `upto`, when an unmodified x402 client pays it, then the server
      settles the actual amount through our facilitator, and the run's transaction hash is
      recorded for the Tranche #3 evidence
      (deferred to 0187: the seller's side is built in PR 3 and tested against upstream's middleware; our
      facilitator's `/settle` refuses `upto` and `/supported` does not list it until later slices
      of 0015, and no unmodified client signs Stellar `upto` yet. PR 4 settled two `upto`
      payments on testnet with the crate's signature, submitted without a facilitator: evidence
      for the crate's side, not this criterion's hash)
- [x] Given a 402 from a Stellar seller, when the Rust client pays it with `exact`, then our
      facilitator settles the payment on testnet, and a test covers the signed entry against one
      `@x402/stellar` builds from the same input; or the buyer side is dropped in writing
      (PR 4: transaction `4005f64b…8702` through the public testnet facilitator, by
      `tests/testnet.rs`; `a_buyer_signs_the_payment_upstreams_client_signs` compares the whole
      payment with `@x402/stellar` 2.34.0's on the same answers. On the real network the two
      differ in the kind of credentials: decision 21)
- [x] Given each framework the task names, when its example server runs, then it charges for a
      route as part 1's example does
      (hyper: PR 2, `examples/weather_hyper.rs`; actix-web: PR 5, `examples/weather_actix.rs`.
      Both examples answer the public testnet facilitator's terms, and a payment through each
      integration was settled on testnet by `tests/testnet.rs`: PR 5's table. The examples price
      in USDC, which the session's accounts do not hold, so the settled payments are the test's
      XLM ones on the same layers)
- [x] Given a paid route whose streamed body breaks before it ends, when the server answers, then
      nothing is settled, as with upstream's middleware; or the README says why it still is
      (PR 2: `a_body_that_breaks_before_its_end_is_not_settled`, and the run of upstream 2.34.0
      on the same route)
- [ ] The crate is on crates.io under Apache-2.0, its docs build on docs.rs, and a release is one
      documented step
      (deferred to 0187: prepared in PR 6 and not published, by the owner's decision of 2026-12-14. Done: the
      licence and metadata, the dry run, the docs with every feature, the release as one tag.
      0187 waits for 0015 and then the owner's account, token and tag)
- [x] The dependencies pass the licence audit, and CI builds and tests every feature
      (the audit: PR 6's table, 226 crates, none copyleft-only or unlicensed. CI: PR 5,
      `--all-features` and each feature alone)
- [x] The seller guide has a Rust page that a new seller can follow to a paid request on testnet
      (PR 6: `docs/guides/rust-seller.md`, followed to the letter to transaction
      `be5cd8e1…6a01`; decision 35 for where it is)
