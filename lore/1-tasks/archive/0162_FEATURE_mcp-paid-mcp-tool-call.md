---
id: "0162"
title: "Pay for a seller's MCP tool from the MCP server: call_paid_mcp_tool"
type: FEATURE
status: completed
owner: akot
related_adr: []
related_tasks: ["0037", "0137", "0041", "0044", "0102", "0163"]
tags: [mcp, dev-tools, priority-low, effort-medium]
links: []
history:
  - date: "2026-11-24"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0137: search returns sellers' paid MCP tools, which call_paid_http can't pay.
      0037 left this tool out of scope; no task carried it on.
  - date: "2026-11-25"
    status: backlog
    who: akot
    note: >
      Noted under "Context" what 0102 and 0163 change for this tool: the limits move to the SDK,
      and the client it needs is exported with this task.
  - date: "2026-11-27"
    status: backlog
    who: bstruzyk
    note: >
      Noted from 0068: call_paid_http holds the seller to the listing the agent passes; this tool
      should take the same listing and the SDK's `quoted` terms.
  - date: "2026-12-17"
    status: backlog
    who: bstruzyk
    note: >
      Checked against develop: still undone and still wanted, but nothing to pay yet, since the
      catalog lists no MCP tools. Context brought up to date: 0102 and 0041 are closed, 0041 with
      no MCP example, 0015 is still active, and the facilitator's tests already have an MCP seller
      that asks for payment, though it never takes one.
  - date: "2026-12-23"
    status: active
    who: akot
    note: >
      Started. The catalog still lists no paid MCP tool that we know of; the tool goes into the
      SDK's 0.1.0 (0163), and our own test seller is what it pays.
  - date: "2026-12-31"
    status: completed
    who: akot
    note: >
      PR #431 merged (18926b78): `createPayingToolCall` in the SDK and `call_paid_mcp_tool` in the
      MCP server, 52 new tests. The review's eleven points were fixed before the merge (961280c0) and
      not reviewed again; the testnet run is from before those fixes.
---

# Pay for a seller's MCP tool from the MCP server: `call_paid_mcp_tool`

## Summary

As an agent using our MCP server, I want to pay for a paid tool on a seller's MCP server, so a
search result of type `mcp` is as usable as an HTTP one.

## Context

- The Bazaar catalogs both HTTP endpoints and MCP tools (RFP 7, "Catalog both HTTP endpoints and
  MCP tools"). `call_paid_http` pays only HTTP: request, 402, retry with the payment header. A paid
  MCP tool asks for payment inside MCP: the tool call fails with "payment required" and is retried
  with the payment in `_meta`.
- 0037 put `call_paid_mcp_tool` out of scope, "a separate task together with
  `examples/mcp-metered`, after `upto` settlement (0015)". 0015 is still active, but a tool with a
  fixed (`exact`) price does not need `upto`, so this task does not wait for it.
  `examples/mcp-metered` is still a placeholder, and no other task needs it now.
- Upstream `@x402/mcp` 2.35.0, already in the lockfile, has a paying client
  (`wrapMCPClientWithPayment(mcpClient, x402Client)`). Only `examples/mcp-metered` depends on it;
  `apps/mcp-local` would add it.
- 0137's search tool description says MCP tools are listed but not paid
  (`apps/mcp-local/src/server.ts`); this task changes that sentence.
- 0041 closed with two HTTP examples (Prices API and SorobanScan), no paid MCP seller, so nothing
  besides this task uses a seller's MCP tool.
- 0102 (closed) moved `call_paid_http`'s limits and error codes into `@stellar-x402/sdk`, built as
  a client made per call (`startCall` and `BuyerConfig` in `packages/sdk/src/buyer/call.ts`), which
  `wrapMCPClientWithPayment` takes (`startCall(config).client` is an `x402Client`). `/buyer` exports
  the paying fetch built on it, not `startCall`; 0163 exports the client itself when this task
  starts, so the limits here are the same code.
- One `startCall` must make one payment (0192). From `@x402/core` 2.35 the failure hook also runs when
  the hook before signing throws, so a second payment refused on the same call would give the first
  one's amount back to the budget, though it was sent. The MCP client's corrective retry can do that.
- The facilitator's tests already have an MCP seller (`apps/facilitator/test/mcp-seller.ts`, from
  0063), with one tool, `weather`. It answers the 402 terms as upstream does, for the cataloger's
  check, but never verifies or settles a payment, so the test seller below starts from it and adds
  that half.
- On 2026-12-17 the catalog listed no MCP tools on either network, so this tool would have only our
  test seller to pay. Start it when a paid MCP seller is listed or one is needed for a demo.

## Implementation Plan

- A tool that connects to the seller's MCP server named by the listing, calls the tool with the
  agent's arguments, and pays through upstream's client within the same limits as
  `call_paid_http` (per call, daily budget, allowed assets).
- The same closed error codes as `call_paid_http`, and the same address guard for the server URL.
- The same listing check as `call_paid_http` (0068): take the `search_resources` item the agent
  chose as `listing`, refuse one for another server or tool, and pass its `accepts` to the SDK as
  `quoted`, so a tool asking more than its listing or naming another `payTo` is refused before
  signing (`price_raised`, `payto_changed`, `terms_changed`).
- A test seller with one paid MCP tool, for the tests and the e2e (from the facilitator's
  `mcp-seller.ts`, or `examples/mcp-metered` if it becomes the example).

## Acceptance Criteria

- [x] Given a paid MCP tool on testnet, when the agent calls it through the new tool, then it is
      paid and answered, and the settlement transaction is returned
- [x] Given a price over the per-call limit or the remaining budget, then nothing is signed and the
      agent gets the same error code `call_paid_http` gives
- [x] Given 0137's search tool, then its description no longer says MCP tools can't be paid

## Implementation Notes

- `createPayingToolCall` in `packages/sdk/src/buyer/tool.ts`: `createPayingFetch` for an MCP client's
  `callTool`. The signing both share moved from `fetch.ts` to `pay.ts`.
- `call_paid_mcp_tool` in `apps/mcp-local/src/pay-tool.ts`: Streamable HTTP through the guarded
  fetch, one deadline, the daily budget of `call_paid_http`, and `quotedToolOffers` for the listing.
- Tests: 22 in the SDK, 30 in the MCP server. Testnet, 2026-12-23 (`pnpm mcp:e2e`, E-29): a tool sold
  with upstream's `@x402/mcp` wrapper was paid (`9d9238df…`), cataloged by our facilitator, and paid
  again with its catalog item as the listing (`95536772…`); a third call was `over_budget`.

## Design Decisions

### Emerged

1. **Our own paying call, not `wrapMCPClientWithPayment`.** Upstream's client refuses a whole 402
   for one bad describing field, doesn't return the payment it signed, which `check_payment` needs,
   and can sign a second payment in one call. Its wire format is kept, and the testnet seller is
   upstream's own wrapper.
2. **The SDK exports `createPayingToolCall`, not `startCall`.** A second payment refused on one
   `startCall` gives the first one's amount back to the budget, though it was sent. The new call
   makes one payment per `startCall`, so a caller can't get it wrong.
3. **The SDK takes a `callTool` function** and depends on no MCP library.
4. **A tool's own error is a result with `isError: true`**, not an error code: its text tells the
   agent which argument was wrong. `call_paid_http` drops an error answer's body. After a payment
   that was not settled, as upstream's wrapper does when the tool fails, it is `payment_unknown`, and
   the text comes in the error's `toolError` (review of #431): the seller still holds a valid payment.
5. **`get_resource` still previews HTTP only.** The limits and the listing hold an MCP tool's price.
6. **The MCP server reads a tool's answer with its own loose schema** (review of #431). The MCP SDK's
   refuses a content block it doesn't know, which lost an answer already paid for. Fields it doesn't
   name are dropped; the SDK also drops a `payment` the seller put in an unpaid answer.
