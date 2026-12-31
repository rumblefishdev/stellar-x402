---
id: "0163"
title: "TypeScript SDK, part 2: validateListing, the buyer's core, upto and npm"
type: FEATURE
status: active
owner: akot
milestone: 3
related_adr: ["0001"]
related_tasks: ["0102", "0162", "0075", "0041", "0015", "0034", "0140", "0217"]
tags: [sdk, typescript, priority-medium, effort-medium, dev-tools]
links:
  - ../archive/0102_FEATURE_sdk-helpers-from-the-rfp/notes/R-sdk-helper-survey.md
history:
  - date: "2026-11-25"
    status: backlog
    who: akot
    note: >
      Spawned from 0102 when its helper list was decided: the tranche table puts SDK helpers in #2
      and #3, and no task held the half that waits for M3.
  - date: "2026-12-23"
    status: active
    who: akot
    note: >
      Started with `validateListing`. The open choices are decided, see "Decisions".
  - date: "2026-12-31"
    status: active
    who: akot
    note: >
      The `upto` helpers move to 0217, as decision 4 allows while 0015 is late. This task ends at the
      npm release.
---

# TypeScript SDK, part 2: validateListing, the buyer's core, upto and npm

## Summary

As a developer selling or buying on Stellar with x402, I want the TypeScript SDK from 0102 to check
my listing before my first sale, to pay with `upto`, and to install from npm, so that the SDK the
proposal describes is complete.

## Context

- 0102 is part 1, in Tranche #2: five helpers, in a package that stays `private`. This task is
  what 0102 put off, each item waiting for something M2 doesn't have. The reasons are in 0102's
  [R-sdk-helper-survey](../archive/0102_FEATURE_sdk-helpers-from-the-rfp/notes/R-sdk-helper-survey.md),
  decisions 3, 4, 7, 10 and 11. The split follows the Rust crate's (0136, 0140).
- Dropped for good in 0102, not put off: `searchAndPay`, and adding a trustline (`changeTrust`).
- The example integrations are 0041's; this task gives them what they call.

## Decisions (akot, 2026-12-23)

1. **`validateListing` is built into the SDK.** A bundler takes the catalog's code from
   `@stellar-x402/bazaar`, which stays private.
2. **The SQLite budget store stays in MCP.** 0041's examples didn't need it, and a buyer who wants a
   lasting budget implements `BudgetStore`. This closes the item without code.
3. **The buyer's core is exported by 0162**, which is done before the first npm release: as
   `createPayingToolCall`, not `startCall` (0162's decision 2).
4. **`upto` helpers are our own, after the first npm release**, marked experimental, once 0015 lists
   `upto` in `/supported`. If 0015 is late, they move to a task of their own.
5. **0192 comes before the npm release**, so that the peer dependencies match npm's latest.
6. **Rumble Fish's npm scope**, not `@stellar-x402`: the package is `@rumblefishdev/stellar-x402`.
   akot's manager agreed to it (akot, 2026-12-31).

## Implementation Plan

- Read 0102's closing notes first: they may add to or cut this scope.
- **`validateListing`**: a seller checks its discovery declaration against the catalog's limits
  before the first sale and gets the refusal reason without paying. It runs the catalog's own
  code, which is in the private `@stellar-x402/bazaar`: decide whether that package is published
  or built into the SDK. With the seller guide (0075).
- **SQLite budget store**: `apps/mcp-local/src/daily.ts` as `/sqlite`, or it stays in MCP. Decide
  from what the buyer in 0041's examples needs; "stays in MCP" closes this item without code.
- **The buyer's core as a public API**: the client made per call, so the same limits hold outside
  HTTP. 0162 (paid MCP tools) is its first user; export it with that task, not before.
- **One reader of a seller's 402 terms**: the MCP server reads them twice, with different rules.
  `get_resource` decodes the header and checks it itself (`apps/mcp-local/src/preview.ts`);
  `call_paid_http` pays through the SDK's reading (`packages/sdk/src/buyer/fetch.ts`). The preview
  is stricter, so it can refuse terms that a payment accepts, as the tool's description says. The
  SDK reads the terms in one place, and both tools use it. Before the npm release: it adds to what
  the SDK exports.
- **`upto` helpers**, seller and buyer: moved to 0217 (2026-12-31).
- **Publish to npm**: the `@stellar-x402` scope's owner, the version policy, a release step in CI,
  and what the guide (0075) tells a developer to install. With the Rust crate's release (0140).

## Acceptance Criteria

- [ ] Each item above is built, or the owner has dropped it in writing with the reason
- [ ] `@rumblefishdev/stellar-x402` installs from npm, and the guide names it
- [x] Given a listing the catalog would refuse, when a seller runs `validateListing`, then it gets
      the catalog's reason before any payment, and a test covers it
- [x] Given a 402 whose terms `call_paid_http` can pay, when an agent calls `get_resource`, then it
      gets those terms, and a test covers it

## Implementation Notes

### `validateListing`

- `packages/sdk/src/seller/validate-listing.ts` over the catalog's `listingFromSeller`. The tests put
  the same bad terms through both and expect the same reason.
- `packages/sdk/scripts/build.mjs` bundles the entry points with esbuild; tsc writes the types. The
  build fails when a package other than `@stellar-x402/bazaar` is built in, or when a file in `dist`
  imports that private one. `/buyer` loads none of the catalog's code.
- Compared with the live catalog on 2026-12-23, unpaid: 13 of the 14 listed routes that answered gave
  the stored entry. The other one's seller changed its `output` after it was listed.

### One reader of the 402 terms

- `readPaymentTerms` in `packages/sdk/src/buyer/terms.ts`, exported from `/buyer`: `createPayingFetch`
  pays from it and `get_resource` shows it. A test sends each odd 402 through both tools.

### The npm package

- `@stellar-x402/sdk` is now `@rumblefishdev/stellar-x402`, 0.1.0-rc.0 and no longer `private`, with
  a changelog and a version policy. The milestone 2 evidence keeps the name it was submitted with.
- `packages/sdk/scripts/check-package.mjs`, in CI on Node 22 and 24: `publint`, `attw`, then an install
  from the tarball in an empty project. It fails when a dependency is left out of `package.json`.
- Testnet, 2026-12-31 (`pnpm mcp:e2e`, 32 scenarios, 154 checks, 0 failed): the MCP server pays through
  the package under its new name, HTTP resources and an MCP tool.
- Left: the release workflow, `0.1.0-rc.0` by hand by akot, who may publish in the scope, then trusted
  publishing.

## Design Decisions

### Emerged

1. **`validateListing` takes no URL.** The plan had it as an input. The catalog takes the listing's
   URL from the payment, which copies the terms' `resource.url`, so the check reads it there too: a
   URL given apart would hide an internal address left by a proxy.
2. **`unreadable_402` for terms of another shape**, the facilitator's own word for them.
3. **`listLocal` is an option**, so that a seller can check a server on its machine.
4. **The SDK moves to zod 4.** The catalog's code extends `@x402/core`'s zod 4 schemas, and fields
   of zod 3 in them throw on every parse (0145).
5. **`not_https` for a public `http://` URL** (review of #428), the facilitator's word for it. It
   applies that rule only when it asks the seller, after the payment, so `listingFromSeller` doesn't
   know it. `listLocal` doesn't lift it: that option opens local hosts only.
6. **The reader leaves out what it can't read, and the payment sends back only the rest.** Upstream
   copied a wrong-typed `resource` or `extensions` into the payment, which a facilitator refuses whole.
7. **A broken offer is skipped, not fatal,** for both tools. Before, one on another network hid the
   whole 402 from `get_resource`.
8. **The facilitator's own check of a seller stays strict**: a listing needs the whole shape.
9. **The version is `0.1.0-rc.0` until the release's pull request.** Trusted publishing needs a
   package that exists, so the first upload is by hand, and it is not the version people install.
10. **The declaration maps are not built.** They name `src/`, which the package doesn't carry.
11. **`publishConfig` names npm's registry.** A `~/.npmrc` that sends `@rumblefishdev` to GitHub
    Packages, as akot's does, would publish it there.
