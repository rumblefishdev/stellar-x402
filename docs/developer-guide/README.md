# Developer guide: x402 on Stellar

How to charge for an API with x402 on Stellar through this project's facilitator, and get it
listed in its Bazaar catalog: [seller.md](seller.md). It covers checking that you can be paid,
declaring the route, the first payment, and what to fix when the route is not listed. A seller in
Rust starts with [the Rust seller's page](../guides/rust-seller.md), then follows `seller.md` from
step 3.

Paying for a route is already covered in Stellar's docs, with the standard `@x402` packages. They
pay any seller that uses this facilitator as they are, since the seller, not the payer, picks the
facilitator:

- a client paying from code:
  [x402 quickstart](https://developers.stellar.org/docs/build/agentic-payments/x402/quickstart-guide)
- an agent that discovers a route and pays for it:
  [seller and agent guide](https://developers.stellar.org/docs/build/agentic-payments/x402/seller-and-agent-guide),
  and [`apps/mcp-local`](../../apps/mcp-local/README.md) for this project's MCP server

The guide stays in this repo, beside the code it names. Stellar's docs get an entry for the
facilitator in their Community Facilitators list that links here (task 0190, ADR 0001).
