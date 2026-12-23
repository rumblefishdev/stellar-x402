# Changelog

What changed for someone who depends on the package, newest first. The version policy is in the
README's "Versions".

## 0.1.0

The first release. It pays and charges with the `exact` scheme on Stellar testnet and mainnet.

- **`/buyer`:** `createPayingFetch` pays a seller's 402 within a limit per call and a daily budget
  (`memoryBudget`, or a `BudgetStore` of your own); `createPayingToolCall` does the same for a
  seller's MCP tool. `readPaymentTerms` reads what a 402 asks, and `checkPayment` asks the chain
  what became of a payment.
- **`/seller`:** `createFacilitatorConfig`, `validateListing` (would the Bazaar take this listing),
  `checkTrustline`, `readCatalogAnswer` and `readVerifyRefusal`.
- **`/bazaar`:** `createBazaarClient` lists and searches the Bazaar catalog.
- **Peer dependencies:** `@x402/core` and `@x402/stellar` 2.35. **Node:** 22.13 or newer, ESM only.
