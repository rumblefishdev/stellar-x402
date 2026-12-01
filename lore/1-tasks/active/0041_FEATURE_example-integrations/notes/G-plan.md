---
title: "0041 plan: pay per request in Prices API and SorobanScan"
type: generation
status: mature
spawned_from: S-design.md
spawns: []
tags: [examples, sdk, prices-api, sorobanscan, bazaar, x402, plan]
history:
  - date: "2026-11-27"
    status: developing
    who: akot
    note: "Written with Claude after the design session, for a new session to run. Not yet approved."
  - date: "2026-12-01"
    status: mature
    who: akot
    note: "Carried out; its Status records each task, and the design's open calls are confirmed."
---

# Pay per request in Prices API and SorobanScan: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prices API and SorobanScan each sell three data routes per request for USDC through
x402 on Stellar testnet, settled by this project's facilitator and listed in its Bazaar.

**Architecture:** Both sellers are Rust/axum Lambdas that put this repository's crate
(`stellar_x402::axum::PaymentGate`) in front of thin wrappers over their keyed handlers, under
`/x402/v1/`. The crate first gains two things both need: route templates in a listing, and a gate
that asks the facilitator on the first paid request. A TypeScript buyer in this repository pays
each route and records the evidence.

**Tech Stack:** Rust 1.81+ (crate), axum 0.8, reqwest 0.12 (rustls), AWS CDK (TypeScript),
Terraform (Cloudflare), TypeScript with `@stellar-x402/sdk/buyer` and `@x402/*` `~2.31.0`.

**Spec:** [`S-design.md`](S-design.md), beside this file. Read it first: this plan argues from it.

## Global Constraints

- USDC only; one price per route; prices in settings, never in code.
- Stage 1 sells on `stellar:testnet` only. No setting of a deployed service names pubnet.
- The keyed routes, API keys, plans and quotas of both services do not change.
- A paid route answers 4xx, and so charges nothing, wherever its keyed twin answers 200 with
  nothing in it (the tables in the spec).
- The crate's answers stay equal to `@x402/express` 2.31.0 for the same request (0136 decision
  23); a new answer is written from upstream's code and says so in its test.
- The crate takes no new runtime dependency.
- Each seller pins the crate by `rev` to a commit of this repository's `develop`, never a branch.
- No Lambda calls the facilitator at cold start.
- One lore task per pull request; a task that needs another's merge waits for it. Commits:
  Conventional Commits with the `lore-NNNN` scope, no AI trailers, in every repository.
- The build ends at open pull requests. Deploys, Terraform applies and pushes to a `develop`
  branch that carry more than a task's status are akot's.
- Rust on this machine: put `~/.rustup/toolchains/1.97.1-x86_64-unknown-linux-gnu/bin` first in
  `PATH`; `/usr/bin/cargo` is 1.93.1 and mixes with clippy's compiler. pnpm: `corepack pnpm` with
  `~/.nvm/versions/node/v22.22.0/bin` first.

## Status

- **2026-11-27, Tasks 0 (step 2), 1 and 2:** task 0165, pull request
  [#276](https://github.com/rumblefishdev/stellar-x402/pull/276), merged and closed. Tasks 3 and
  4 pin `rev = "ff5933c2b8648b327fe09f7c0369df88efea37d3"`.
- **2026-11-27, Task 0 steps 1 and 4:** akot has the SorobanScan maintainers' agreement. The two
  testnet receiving accounts exist, funded, with a trustline to testnet USDC; their keys are in
  AWS Secrets Manager (profile `stellar`, eu-central-1) and nowhere else:
  - Prices API: `GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN`, secret
    `prices/production/x402/testnet-pay-to`;
  - SorobanScan testnet: `GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFVC`, secret
    `soroban/testnet/x402/pay-to`.
- **2026-11-27, Tasks 3, 4 and 5: built, none deployed.**
  - Task 4, Prices API: task 0356 there,
    [stellar-prices-api#437](https://github.com/rumblefishdev/stellar-prices-api/pull/437), CI
    green with its ClickHouse tests. Gateway: one `/x402/{proxy+}` with `GET` and `POST`, not
    three resources. No `AppConfig` field and no `auth::is_exempt` change: the routes are added
    after `auth::apply`. Not in the OpenAPI document; no facilitator API key setting.
  - Task 3, SorobanScan: task 0682 there,
    [soroban-block-explorer#765](https://github.com/rumblefishdev/soroban-block-explorer/pull/765),
    stacked on [#764](https://github.com/rumblefishdev/soroban-block-explorer/pull/764), which
    fixes six infra tests that failed on its `develop` since 2026-11-23 and block every commit
    there. No wrapper handlers: the keyed handlers behind `map_response`.
  - Task 5, Cloudflare:
    [soroban-infrastructure#28](https://github.com/rumblefishdev/soroban-infrastructure/pull/28),
    merged on 2026-11-27 (618714cf), not applied. `terraform fmt`, `validate` and `plan` were
    not run: no Terraform and no token here, so akot's plan is the first check of it.
  - In both sellers an empty `200` is marked by a response extension in the keyed handler and
    turned into the error by the paid route; a paid answer is `no-store`; a wrong setting
    leaves the API running without paid routes.
  - Prices API's production and SorobanScan's testnet 5xx alarms count the paid routes while the
    facilitator cannot be read.
- **2026-11-27, Task 5 applied:** the Terraform state of 14:08 UTC holds the rule with the Prices
  API's `/x402/` paths; the Free plan took `starts_with`. Its effect was not measured.
- **2026-11-27, Task 6 steps 1 and 4, and a local run of step 3.** The buyer, the evidence run
  and the README are in `examples/pay-per-request`. Before any deploy the whole path ran on one
  machine: both sellers from their pull requests' commits (Prices API's `serve`; SorobanScan's
  API with its `main()` patched to a plain ClickHouse client and a TCP listener, nothing else),
  a local ClickHouse (Prices: prices entered by hand; SorobanScan: testnet ledgers 5949440 to
  5949620 from the public archive), the buyer's account of `.env.e2e-testnet`.
  - Through the public testnet facilitator: three Prices routes settled (`0d632b58…`,
    `1697ec46…`, `c03dbe57…`); the catalog answered `resource_not_public`, as it must for
    `127.0.0.1`.
  - Through a local facilitator with `CATALOG_LIST_LOCAL=true` (the MCP e2e's harness, a
    pgvector PostgreSQL on 15433): the evidence run passed every check. Settlements, ledgers
    5953405 to 5953415: `prices.price` `3030e589…541e99`, `prices.ohlcv` `93b95f33…1ac84b`,
    `prices.batch` `91a94533…71aa58`, `sorobanscan.events` `a9543fa3…bba744`,
    `sorobanscan.interface` `866adbcf…0e6759`, `sorobanscan.transaction` `128337e7…369dbf`.
    The catalog held six listings, one a route (`…/x402/v1/assets/:/price` and so on); two
    assets on `price` made one listing. Two refused requests settled nothing, and the buyer's
    balance fell by exactly 0.014 USDC.
  - This is not the evidence the criteria ask for: the sellers were not public, so nothing is in
    the testnet Bazaar, and Prices answered entered prices. Its result files were dropped once
    the public run of 2026-11-30 replaced them; the hashes above are the record.
  - Found: the buyer's SDK reports every refusal after a sent payment as `payment_unknown` and
    drops the answer (0041's "Open"); `pathParams` in a 402 carries a `:` percent-encoded
    (`USDC%3AG…`); the small local index has no row for testnet USDC's contract, so the run
    takes `SOROBANSCAN_CONTRACT`. Check on the deployment that
    `…/contracts/CBIELTK6…/events` has data before the evidence run.
- **2026-11-30, Tasks 3 and 4 deployed, Task 6 steps 2 and 3 on the public addresses.** Prices
  API: #437 and the path guard #440 (Prices task 0357, a dot segment through a keyless resource
  reached keyed routes) merged and released to production in #441. SorobanScan: #765 merged and
  deployed to testnet by hand (`Explorer-testnet-Compute`, `Explorer-testnet-ApiGateway`).
  Unpaid, every route answered `402` with the testnet terms; keyed routes answered as before.
  The evidence run passed every check, ledgers 6003788 to 6003798, results in
  `examples/pay-per-request/test/live/results/`; the buyer's balance fell by exactly 0.014 USDC.
  SorobanScan's refusal was an unknown transaction (`404 not_found`), not the contract without
  events of step 3. Its hashes: Prices API `a0d641d6…c73a`, `9b5420a3…511a`, `d2b9af4f…bc4a`;
  SorobanScan `b7dd14a4…491e`, `89cd4f48…de69`, `e8a9bd95…837a`.
- **2026-12-01, the review and the rerun.** The review of #282 (with 0042's #283 to #285) and
  karczuRF's tightened the buyer and the evidence run: one listing per route, to the 402's
  `payTo`; a refusal needs a sent payment and the expected status; a test holds the route table.
  The run was repeated on that code, every check passed, ledgers 6021053 to 6021063, and its
  results replaced the first run's files.
- **Next:** Task 6 step 5: this pull request, then `/promote-task 0041 completed`. On closing,
  the links to `…/blob/develop/lore/1-tasks/active/0041_FEATURE_example-integrations.md` in
  Prices 0356 and SorobanScan 0682 go to the archived directory.
- **What 0165 built differs from Tasks 1 and 2 below in three places** (0165's "Emerged"
  decisions): there is no `Listing::path_schema` and no public `with_route_listing`, a seller
  just adds `.listing(...)`; a lazy gate that can't read `/supported` answers as
  `@x402/express` does, 502 with the message when the answer is late or unreadable and 500
  `{"error": "Internal Server Error"}` otherwise, a network the facilitator does not settle
  included; a failed read is not remembered, so each request during an outage waits up to 5 s.
- **Task 5 moves next to Task 4:** its rule names paths that exist only after Task 4, and whether
  the Free plan takes `starts_with` in a rate-limit expression shows only in akot's dry run.

## Review Focus

1. **An asset id with a colon or percent-encoding in the path** (`USDC:GA5Z…`, `USDC%3AGA5Z…`):
   the 402 still names the template and the raw segment as the parameter. Test in Task 1.
2. **A paid route inside a nested router** (`Router::nest("/x402/v1", …)`): the template carries
   the prefix, as the resource URL does. Test in Task 1.
3. **The catalog's own check of a POST route**: it sends `POST` with no body and must get 402, not
   400 from the body's extractor. Test in Task 4.
4. **A facilitator that accepts the connection and never answers**: an unpaid request to a paid
   route must end in seconds, not hold a Lambda for 25 s. Test in Task 2.
5. **The sandbox's side doors in Prices API**: an allowed asset named by its contract address, in
   another letter case, or percent-encoded. `native` in any case passes; everything not literally
   on the list is refused before any query. Test in Task 4.

---

## Order

```
Task 0  tasks, branches, accounts            (all repos)
Task 1  crate: route templates   ┐ one lore task, one PR to this repo's develop
Task 2  crate: the lazy gate     ┘
        ── merge, note the commit: sellers pin it ──
Task 3  SorobanScan seller, testnet          (soroban-block-explorer)   ┐ independent
Task 4  Prices API seller, sandbox           (stellar-prices-api)       ┤ of each other
Task 5  Cloudflare limit for Prices /x402/   (soroban-infrastructure)   ┘
        ── akot deploys 3, 4, 5 ──
Task 6  buyer, evidence run, docs, close 0041 (this repo, branch lore-0041-example-integrations)
```

Left from the first build, for reference only: `backup/lore-0041-key-sale` in this repository
(the portal's key sale and the buyer `examples/buy-a-key`) and `backup/lore-0355-x402-key-sale`
in stellar-prices-api (the crate's gate inside its router and `serve`). Nothing of them is
merged; delete both when 0041 closes.

### Task 0: Tasks, branches and the two receiving accounts

- [ ] **Step 1: akot's go for SorobanScan.** The spec's "Open with akot": its maintainers agree to
      a keyless `/x402/` prefix in the auth gate and to explicit gateway methods. Without it, do
      Tasks 1, 2, 4, 5 and stop.
- [ ] **Step 2: this repository.** With `/lore-framework-tasks`, create an active task from the
      next free id (0165 on 2026-11-27; check `origin/develop` and local branches): "Rust crate:
      route templates in a listing and a gate that connects on the first request", `owner: akot`,
      `related_tasks: ["0041", "0136", "0140"]`, spawned from 0041. In 0140's file, mark its item
      "Path parameters and `routeTemplate` in a listing" as moved to the new task. Push the two
      files to `develop` as `/promote-task` does, then `/branch <id>`.
- [ ] **Step 3: the other repositories.** In stellar-prices-api and soroban-block-explorer, create
      one active task each by that repository's rules (read its `CLAUDE.md` and `lore/CLAUDE.md`):
      "Sell three data routes per request through x402 (testnet)", linking this spec. Next free
      ids on 2026-11-27: 0355 and 0681, but an unpushed local branch in the explorer already uses
      0681: check branches too.
- [ ] **Step 4: two testnet accounts**, one per service: a new keypair each, funded by friendbot,
      with a trustline to testnet USDC (issuer
      `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). A seller needs the address
      only. Hand both secrets to akot for the team's store and write neither to a file in a
      repository. Verify: Horizon shows a `USDC` balance line on each.

### Task 1: The crate names a route's template

**Files** (all under `packages/sdk/rust/`):

- Modify: `Cargo.toml` (axum feature `matched-path` beside `original-uri`)
- Modify: `src/bazaar.rs`, `src/terms.rs`, `src/axum.rs`
- Create: `tests/fixtures/bazaar-route-template.json`
- Test: `tests/bazaar.rs`, `tests/axum_layer.rs`, and in `packages/bazaar/test/` the file that
  holds `matchRouteTemplate`'s cases
- Modify: `README.md` (the listing section), `lore/1-tasks/…/0140…md` is Task 0's

**Interfaces:**

- Produces: `Listing::path_schema(self, schema: serde_json::Value) -> Self`: the JSON Schema of
  the path parameters, spread over `{"type": "object"}` as `input_schema` is for a query.
- Produces: `PaymentRequired::with_route_listing(self, listing: &Listing, method: &str,
  pattern: &str, path: &str) -> Self`. `pattern` is axum's (`/assets/{id}/price`), `path` the
  request's path. `with_listing` stays as it is.
- Produces: a paid route answers its 402 with the template whenever the request has a
  `MatchedPath` and the pattern has a parameter. No seller code changes.

**What the block gains**, written from `bazaarResourceServerExtension`'s `extractDynamicRouteInfo`
in `@x402/extensions` 2.31.0:

- `routeTemplate` at the block's top level: the pattern with each `{name}` as `:name`.
- `info.input.pathParams`: each name with the request's raw path segment (not percent-decoded).
- `schema.properties.input.properties.pathParams`: `path_schema`'s, else `{"type": "object"}`.

No template, and the block as today, when: the pattern has no parameter; it has a wildcard
(`{*rest}`); a segment mixes text and a parameter (`{id}.json`); a name is outside
`[A-Za-z_][A-Za-z0-9_]*`; a static segment is outside `[A-Za-z0-9_.~-]+`; the pattern and the path
differ in their number of segments; a parameter's segment is empty. These are the catalog's rules
(`packages/bazaar/src/url.ts`, `matchRouteTemplate`), so the crate never sends one it would drop.

- [ ] **Step 1: Write the fixture and the failing tests in `tests/bazaar.rs`**

`tests/fixtures/bazaar-route-template.json` holds the whole `bazaar` block for
`Listing::query(json!({})).path_schema(json!({"properties": {"id": {"type": "string"}}}))`,
method `GET`, pattern `/x402/v1/assets/{id}/price`, path `/x402/v1/assets/native/price`: today's
block for that listing, plus `"routeTemplate": "/x402/v1/assets/:id/price"`,
`info.input.pathParams == {"id": "native"}` and the schema's
`pathParams == {"type": "object", "properties": {"id": {"type": "string"}}}`.

```rust
#[test]
fn a_route_with_a_path_parameter_is_declared_as_upstream_declares_it() {
    // == fixture("bazaar-route-template.json")
}

#[test]
fn a_path_value_is_named_as_the_request_wrote_it() {
    // path "/x402/v1/assets/USDC:GA5Z/price"   -> pathParams.id == "USDC:GA5Z"
    // path "/x402/v1/assets/USDC%3AGA5Z/price" -> pathParams.id == "USDC%3AGA5Z"
    // both: routeTemplate == "/x402/v1/assets/:id/price"
}

#[test]
fn a_route_without_path_schema_declares_any_object() {
    // schema…["pathParams"] == json!({"type": "object"})
}

#[test]
fn a_pattern_the_catalog_would_drop_gets_no_template() {
    // for (pattern, path) in [("/weather", "/weather"), ("/files/{*rest}", "/files/a/b"),
    //   ("/a/{id}.json", "/a/1.json"), ("/a/{id}", "/a/1/2"), ("/a/{id}/b", "/a//b"),
    //   ("/a/{my-id}", "/a/1"), ("/a b/{id}", "/a b/1")]:
    //   the block == with_listing's block: no routeTemplate, no pathParams anywhere
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `cargo test --test bazaar` in `packages/sdk/rust`. Expected: FAIL, `with_route_listing` and
`path_schema` not found.

- [ ] **Step 3: Implement `path_schema`, the pattern matching in `src/bazaar.rs`, and
      `with_route_listing` in `src/terms.rs`**

The matching is one private function from `(pattern, path)` to an optional template and its
parameters; `Listing::extension` takes that optional value. Keep `with_listing`'s output byte for
byte: `tests/payment_required.rs` compares it with upstream's fixture.

- [ ] **Step 4: Run them to see them pass**

Run: `cargo test --test bazaar --test payment_required`. Expected: PASS.

- [ ] **Step 5: Write the failing axum tests in `tests/axum_layer.rs`**

Add to `seller_on`'s router a third route with the same `paid` layer,
`/assets/{id}/price`, plain and under the existing `.nest("/v1", …)`.

```rust
#[tokio::test]
async fn a_route_with_a_path_parameter_names_its_template_in_the_402() {
    // GET {url}/assets/native/price, unpaid -> 402; PAYMENT-REQUIRED decoded:
    //   extensions.bazaar.routeTemplate == "/assets/:id/price"
    //   extensions.bazaar.info.input.pathParams == {"id": "native"}
    //   resource.url == "https://api.example.com/assets/native/price"
}

#[tokio::test]
async fn a_nested_route_names_its_template_with_the_prefix() {
    // GET {url}/v1/assets/native/price -> routeTemplate == "/v1/assets/:id/price"
}

#[tokio::test]
async fn a_route_without_a_parameter_names_no_template() {
    // GET {url}/weather -> extensions.bazaar has no "routeTemplate"
}
```

- [ ] **Step 6: Run to fail, then read `MatchedPath` in `PaidRoute::required` (`src/axum.rs`)**

Run: `cargo test --test axum_layer a_route_with a_nested_route`. Expected: FAIL (no
`routeTemplate`). Then: `required` takes the pattern from the request's `MatchedPath` extension
and the path from the same `OriginalUri` it builds the URL from, without the query, and calls
`with_route_listing`; without a `MatchedPath` it calls `with_listing`.

- [ ] **Step 7: Run the crate's suite**

Run: `cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --check`. Expected:
PASS, no warning.

- [ ] **Step 8: The catalog reads the crate's block (TypeScript)**

In `packages/bazaar/test/`, one test that feeds the fixture's block, as the `bazaar` extension of
a 402 for `https://api.example.com/x402/v1/assets/native/price`, through the package's validate
and normalize, and expects the listing's `resourceUrl` to be
`https://api.example.com/x402/v1/assets/:/price` and `routeTemplateIgnored` false. Run:
`corepack pnpm --filter @stellar-x402/bazaar test`. Expected: PASS.

- [ ] **Step 9: README and commit**

In the crate's `README.md`, where `.listing(...)` is described: a route with a path parameter is
one listing, named by its template; `path_schema` describes the parameters; the cases that get
no template. Commit: `feat(lore-NNNN): name a route's template in its listing`.

### Task 2: The crate's gate that connects on the first request

**Files:** `packages/sdk/rust/src/axum.rs`, `src/facilitator.rs` (the read's time limit),
`tests/axum_layer.rs`, `README.md`.

**Interfaces:**

- Produces: `PaymentGate::lazy(facilitator: Facilitator) -> PaymentGate`: no call is made. The
  same builder methods (`base_url`, `on_event`, `charge`) apply.
- Produces: on a lazy gate, `charge` checks the address and the price and never answers
  `GateError::Unsupported`.
- Produces: `PaymentEvent::Unsupported(Network)`: the facilitator answered and doesn't settle
  `exact` on the route's network.
- Unchanged: `PaymentGate::connect` and every answer of a connected gate.

**Behaviour**, written from `prepareHttpServer` and the middleware's use of it in `@x402/express`
2.31.0 (`initPromise = null` on failure, `sendFacilitatorError`):

- The first request to any route of the gate, paid or not, reads `/supported`; a success is kept
  for the gate's life and shared by its clones and routes.
- A failed read is not kept: the next request reads again.
- While there is no successful read: 502, `{"error": "<message>"}`, the message upstream's client
  gives for a failed `getSupported`, built where the crate builds upstream's messages for
  `/verify` and `/settle`. The route does not run, nothing is verified, and
  `PaymentEvent::FacilitatorFailed` is reported.
- A successful read without the route's network: 502,
  `{"error": "the facilitator does not settle the exact scheme on <network>"}`, and
  `PaymentEvent::Unsupported`.
- The read is given at most 5 s, or the facilitator's own timeout when that is shorter, whatever
  `Facilitator::with_timeout` allows `/verify` and `/settle`.
- After the read, a lazy gate's 402 for a route is the same bytes as a connected gate's.

- [ ] **Step 1: Write the failing tests in `tests/axum_layer.rs`**

A helper `lazy_seller_on(fake, facilitator)` beside `seller_on`, differing only in
`PaymentGate::lazy(facilitator)` and no `.await`.

```rust
#[tokio::test]
async fn a_lazy_gate_asks_the_facilitator_on_the_first_request_and_once() {
    // after start: fake.paths() is empty
    // two unpaid GET /weather?city=Warsaw -> 402, 402
    // fake.paths() holds "/supported" exactly once
}

#[tokio::test]
async fn a_lazy_gate_answers_the_402_of_a_connected_one() {
    // PAYMENT-REQUIRED of GET /weather?city=Warsaw: lazy == connected, same fake, same base_url
}

#[tokio::test]
async fn a_lazy_gate_answers_502_while_the_facilitator_fails_and_then_serves() {
    // fake.supported_replies(Reply::json(503, json!({"error": "shutting_down"})))
    // GET /weather?city=Warsaw with a payment -> 502, body.error is a string, served == 0,
    //   fake.paths() has no "/verify", events hold one "facilitator failed: …"
    // fake.supported_replies(<the good fixture>) -> the same request -> 200, served == 1
}

#[tokio::test]
async fn a_lazy_gate_refuses_a_network_the_facilitator_does_not_settle() {
    // a route charged on Network::Pubnet against the testnet-only fixture -> 502,
    // body.error == "the facilitator does not settle the exact scheme on stellar:pubnet",
    // served == 0
}

#[tokio::test]
async fn a_facilitator_that_never_answers_ends_an_unpaid_request_at_its_timeout() {
    // fake.supported_replies(<good>.after(Duration::from_secs(2)));
    // Facilitator::new(&fake.url).unwrap().with_timeout(Duration::from_millis(200))
    // unpaid GET -> 502 in under 1 s
}
```

- [ ] **Step 2: Run to fail.** Run: `cargo test --test axum_layer a_lazy a_facilitator_that_never`.
      Expected: FAIL, `PaymentGate::lazy` not found.
- [ ] **Step 3: Implement.** The gate holds what it read behind a `std::sync` lock shared by its
      clones; the read happens outside the lock, so two first requests may both read. A route keeps
      its terms as `charge` built them and finishes them (`with_supported`) from the read.
- [ ] **Step 4: Run the suite.** Run: `cargo test && cargo clippy --all-targets -- -D warnings &&
      cargo fmt --check`. Expected: PASS.
- [ ] **Step 5: README and commit.** A section "Connect at start, or on the first request": when
      each fits (a server that should refuse to start on a wrong URL; a Lambda whose cold start
      must not wait). Commit: `feat(lore-NNNN): add a gate that connects on the first request`.
- [ ] **Step 6: `/pr`.** One pull request for Tasks 1 and 2 to `develop`. After its merge, note
      the merge commit's full hash here: Tasks 3 and 4 pin it.

### Task 3: SorobanScan sells three routes on its testnet deployment

Repository: `soroban-block-explorer`, its own task and branch. Read `crates/api/src/main.rs`
(layer order), `crates/api/src/auth/mod.rs` (`is_exempt`), `crates/api/src/config.rs` and
`infra/src/lib/stacks/{api-gateway,compute}-stack.ts` on fresh `origin/develop` first; the
references in the spec were read on 2026-11-27.

**Files:**

- Modify: `crates/api/Cargo.toml` (`stellar-x402`, git, `rev` from Task 2)
- Create: `crates/api/src/x402/mod.rs` (settings, the gate, the router), `…/x402/routes.rs` (the
  three wrappers)
- Modify: `crates/api/src/config.rs`, `crates/api/src/main.rs`, `crates/api/src/auth/mod.rs`
- Modify: `infra/src/lib/stacks/api-gateway-stack.ts`, `compute-stack.ts`, `infra/src/lib/types.ts`,
  `infra/envs/testnet.json`
- Test: `crates/api/tests/x402.rs`

**Interfaces:**

- Consumes: `PaymentGate::lazy`, `Facilitator::new(url)?.with_timeout(25 s)`, `.with_api_key`,
  `gate.base_url(API_BASE_URL)`, `gate.charge(Network, pay_to, Price::usdc(text)?)?`,
  `.description`, `.mime_type`, `.listing(Listing::query(…).output(…))`,
  `on_event` for the logs (log `PaymentEvent::Unsupported` as an error: every request is 500).
- Produces, settings (environment): `X402_PAY_TO` (unset: no paid routes), `X402_NETWORK`
  (`stellar:testnet` or `stellar:pubnet`), `X402_FACILITATOR_URL` (default
  `https://x402-facilitator.sorobanscan.com`), `X402_FACILITATOR_API_KEY` (optional),
  `X402_PRICE_USD` (default `0.001`).
- Produces, routes: `GET /x402/v1/transactions/{hash}`,
  `GET /x402/v1/contracts/{contract_id}/events`, `GET /x402/v1/contracts/{contract_id}/interface`.

**Decisions the code must hold:**

- The routes mount only when `X402_PAY_TO` is set and `X402_NETWORK` is the network of
  `STELLAR_NETWORK_PASSPHRASE` (`Test SDF Network ; September 2015` is `stellar:testnet`,
  `Public Global Stellar Network ; September 2015` is `stellar:pubnet`). A mismatch logs an error
  and mounts nothing.
- `auth::is_exempt` lets `/x402/` through only when the routes are mounted; otherwise the gate
  answers it as any other path. The edge-secret lock is not touched.
- Each wrapper calls the keyed route's handler logic and maps its typed result, never a
  serialized body: `transactions`: 503 `heavy_unavailable` when the archive part is missing;
  `events`: 404 `no_data` for an empty page; `interface`: 404 `no_data` for a null
  `interface_metadata`. Every other answer is the keyed route's.
- Gateway: a resource `/x402/{proxy+}` with an explicit `GET` method to the same Lambda,
  throttled at 10 a second, burst 20. The stage's cache stays off.
- `infra/envs/testnet.json` sets the network and the account from Task 0; `production.json` sets
  nothing.

- [ ] **Step 1: Tests first, `crates/api/tests/x402.rs`**, the router in process, a facilitator
      mocked on loopback as the crate's `tests/support` does:
  - no `X402_PAY_TO`: `GET /x402/v1/transactions/<hash>` is what an unknown path answers;
  - testnet passphrase with `X402_NETWORK=stellar:pubnet`: the same, and an error is logged;
  - unpaid, with the auth gate armed and no key: 402, with `routeTemplate`
    `/x402/v1/transactions/:hash` and the testnet terms at `0.001` USDC (`amount` `10000`);
  - paid: 200, `PAYMENT-RESPONSE` with the mock's transaction, `Cache-Control` has `private`;
  - `events` with an empty page: 404 `no_data`, the mock saw no `/settle`;
  - `interface` with null metadata: 404 `no_data`, no `/settle`;
  - `transactions` without the archive part: 503 `heavy_unavailable`, no `/settle`;
  - a keyed route without a key is still 401.
- [ ] **Step 2: Run to fail**, then implement the module, the mounting and the exemption.
- [ ] **Step 3: Run** the repository's checks for the API crate (its CI's cargo test, clippy with
      `-D warnings`, fmt, and `cargo lambda build` if CI runs it). Expected: PASS.
- [ ] **Step 4: Infra.** The gateway resource, the Lambda's environment, `testnet.json`. Run the
      infra package's tests and `cdk synth` for testnet as the repository documents; the diff
      shows the new resource and method, and no change to `/{proxy+}`.
- [ ] **Step 5: Commit** per risk class and open the pull request by the repository's rules. In
      its body: the deploy is to testnet only, and what to check after it (Task 6, Step 2).

### Task 4: Prices API sells three routes, sandbox scope

Repository: `stellar-prices-api`, its own task and branch. Its rules: no `rm` (move to
`.trash/`), tasks created on `develop`, two reviewers.

**Files:**

- Modify: `packages/prices-api/Cargo.toml` (`stellar-x402`, git, `rev` from Task 2; a plain
  dependency, the Lambda build needs it)
- Create: `packages/prices-api/src/x402/mod.rs` (settings, gate, router), `…/x402/sandbox.rs`,
  `…/x402/routes.rs`
- Modify: `src/lib.rs` (mount before `auth::apply`), `src/auth/mod.rs` (`is_exempt` for the
  prefix when the routes are mounted), `src/config.rs` (`AppConfig.x402: Option<…>`; every test's
  `AppConfig` literal gains `x402: None`), `src/main.rs`, `src/bin/serve.rs`
- Modify: `infra/src/lib/stacks/api-gateway-stack.ts`, `compute-stack.ts`,
  `infra/envs/production.json` (the API handler's timeout 15 to 29, the settings)
- Test: `packages/prices-api/tests/x402.rs`

**Interfaces:**

- Consumes: as Task 3, with `Listing::json_body` for the batch.
- Produces, settings: `X402_PAY_TO`, `X402_NETWORK`, `X402_FACILITATOR_URL`,
  `X402_FACILITATOR_API_KEY`, `X402_PRICE_USD` (default `0.001`, `price`), `X402_PRICE_HEAVY_USD`
  (default `0.005`, `ohlcv` and `batch`), `X402_SANDBOX_ASSETS` (default
  `native,USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`).
- Produces, routes: `GET /x402/v1/assets/{id}/price`, `GET /x402/v1/assets/{id}/ohlcv`,
  `POST /x402/v1/prices/batch`.

**Decisions the code must hold:**

- The sandbox applies exactly when `X402_NETWORK` is `stellar:testnet`, before any query:
  an id not on the list is 403 `sandbox_scope`, compared as text after the path's
  percent-decoding, `native` in any letter case; an allowed asset's contract address is refused.
  `ohlcv`: `timeframe` `1h` or `24h` (the default) and no `start` or `end`, else 403. `batch`:
  at most 5 ids, each on the list, else 403.
- `price`: 404 `unpriced` for `price_status: unpriced`. `ohlcv`: 404 `no_data` for an empty
  `data`. `batch`: 404 `no_data` when `prices` is empty; 200 when at least one id was found.
- The gate is `PaymentGate::lazy`, built in `main` and in `serve` alike; its events go to
  `tracing` with the transaction's hash, never a payer's whole payload.
- Gateway: three resources with `apiKeyRequired: false`, caching off for each
  (`cachingEnabled: false` in the method settings, as the portal's routes have it), and a
  throttle of 10 a second, burst 20 on each method. No data-CORS preflight for them.

- [ ] **Step 1: Tests first, `packages/prices-api/tests/x402.rs`**, the router in process
      (`AppState::without_ch()` wherever no query is reached), a facilitator mocked on loopback
      as `tests/common/mock_discord.rs` mocks Discord:
  - no `x402` in the config: the three paths answer what an unknown path answers;
  - unpaid `GET /x402/v1/assets/native/price`: 402, `routeTemplate`
    `/x402/v1/assets/:id/price`, `amount` `10000`; `ohlcv`: `amount` `50000`;
  - unpaid `POST /x402/v1/prices/batch` with no body: 402 (Review Focus 3);
  - with `API_KEYS` armed and no key: the paid path is still 402, a keyed path still 401;
  - sandbox: `USDC%3AGA5Z…` passes the scope; `Native` passes; an id off the list, the allowed
    asset's `C…` address, `timeframe=7d`, `start=…`, and a batch of 6 are each 403
    `sandbox_scope` with a payment attached, and the mock saw no `/settle` (Review Focus 5);
  - with `X402_NETWORK=stellar:pubnet` in the config, an id off the list is not 403.
  The 200 and the 404 `unpriced` / `no_data` paths need ClickHouse: put them beside the
  repository's `*_it.rs` tests, with its gating.
- [ ] **Step 2: Run to fail**, then implement.
- [ ] **Step 3: Run** `cargo test -p prices-api`, `cargo clippy -p prices-api --all-targets --
      -D warnings`, `cargo fmt --check`, and the Lambda build CI runs. Expected: PASS.
- [ ] **Step 4: Infra.** Resources, method settings, environment, the timeout. Run the infra
      package's tests and `cdk synth`; the diff shows three keyless methods with caching off and
      no change to a keyed method.
- [ ] **Step 5: Commit** per risk class and open the pull request. In its body: this is the
      first keyless data path on production; the timeout change reaches every route; what to
      check after the deploy (Task 6, Step 2).

### Task 5: Cloudflare's per-address limit covers Prices API's paid prefix

Repository: `soroban-infrastructure`, `cloudflare/explorer.tf` (the zone's one rate-limit rule)
and `cloudflare/prices.tf`.

- [ ] **Step 1:** The rule's expression becomes the explorer API hosts, or
      `http.host eq "prices-api.sorobanscan.com" and starts_with(http.request.uri.path, "/x402/")`.
      Rename the rule's `ref` only if the repository's convention asks for it; update its comment.
- [ ] **Step 2:** `terraform fmt -check` and `terraform validate` in `cloudflare/`. A `plan`
      needs the Cloudflare token: akot runs it; expected, one rule changed in place.
- [ ] **Step 3:** Pull request by the repository's rules; the apply is akot's.

### Task 6: The buyer, the evidence run, the docs

Branch `lore-0041-example-integrations` in this repository, after akot deployed Tasks 3 to 5.

**Files:**

- Create: `examples/pay-per-request/` (`package.json`, `tsconfig*.json` as `examples/http-api`
  has them, `src/routes.ts`, `src/index.ts`, `test/live/pay-per-request.ts`,
  `test/live/results/`, `README.md`). Start from `backup/lore-0041-key-sale:examples/buy-a-key`.
- Modify: `lore/1-tasks/active/0041…/README.md`; with akot's word, `docs/scf/` for 0132 (left
  to 0132: 0041's Future Work).

**Interfaces:**

- Consumes: `createPayingFetch`, `memoryBudget` from `@stellar-x402/sdk/buyer`; the six routes.
- Produces: `ROUTES`: for each of `prices.price`, `prices.ohlcv`, `prices.batch`,
  `sorobanscan.transaction`, `sorobanscan.events`, `sorobanscan.interface`: the service's base
  URL, how to build the request from arguments, its price in atomic units, and the listing's URL
  in the catalog (`…/x402/v1/assets/:/price` and so on: parameter names erased).

- [ ] **Step 1: The buyer.** `pnpm buy <route> [arguments]` pays one route with `BUYER_SECRET`
      and prints the answer's first lines, the amount and the transaction's explorer link.
      `maxPerCall` is the route's price; an answer without `payment` is an error. Typecheck and
      lint clean.
- [ ] **Step 2: After each deploy, by hand first:** an unpaid `curl` to each new route answers
      402 through Cloudflare; a keyed route answers as before; one paid call per route succeeds.
- [ ] **Step 3: The evidence run**, `test/live/pay-per-request.ts`: pays each route once with
      inputs that have data: `native` for the prices; for SorobanScan the hash of this run's own
      first settlement (wait until the explorer has it), testnet USDC's contract
      `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` for `events`, and UptoProxy's
      testnet contract (`docs/upto-proxy-testnet-report.md`) for `interface`. For each: the
      transaction is successful on Horizon; the answer is 200 with data; within 60 s the
      facilitator's `GET /discovery/resources` lists the route's template URL with the seller's
      account. It also checks one refusal per service that must cost nothing: an unpriced or
      off-scope asset, and a contract without events. Writes one JSON per route with the hash,
      the ledger, the listing's URL and the checks; never a secret.
- [ ] **Step 4: README**, for a developer from a clean checkout: what the two integrations are,
      the buyer's steps, each seller's code by link to its repository, the sandbox's scope, the
      limits (one payment a ledger per payer; 10 requests a second per service), and the
      written risk of the spec's decision 14: a payment that settles after the seller gave up.
- [ ] **Step 5: Close out.** 0041's README: summary, both acceptance criteria with the hashes,
      decisions as "From Plan" and "Emerged", follow-ups spawned as tasks: stage 2 (the spec's
      list), `decompiled`, the hub's documentation page for paid access, a second asset. Delete
      the two `backup/` branches. `/pr`, then `/promote-task 0041 completed` after the merge.
