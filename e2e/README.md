# End-to-end suite (0116)

The project's end-to-end suite, run against the **deployed** testnet facilitator, with a positive
and a negative path for each area. The other e2e packages and live scripts build or start their own
facilitator; this one tests what is running at the public URL.

```bash
pnpm e2e
```

The service, payment and catalog areas need no keys: each run funds fresh payer and `payTo`
accounts with friendbot and pays in testnet XLM, whose fees the facilitator sponsors. The MCP area
pays a deployed seller, and every deployed seller asks for USDC, which friendbot doesn't give: it
pays with the buyer in `.env.e2e-testnet` at the repo root (`E2E_BUYER_PUBLIC`,
`E2E_BUYER_SECRET`), the same one `apps/mcp-local/e2e` uses, 0.001 USDC a run. A refused payment
must move nothing, and the suite checks the payer's balance for that.

`pnpm e2e` builds the MCP CLI first.

| Env                   | Default                                    |
| --------------------- | ------------------------------------------ |
| `E2E_FACILITATOR_URL` | `https://x402-facilitator.sorobanscan.com` |
| `E2E_ENV_FILE`        | `.env.e2e-testnet` at the repo root        |

## Areas

| File                        | Positive                                                                                                                                    | Negative                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `test/service.e2e.test.ts`  | `/supported`, `/health`                                                                                                                     | unknown route 404, malformed bodies 400, pubnet without a valid API key 401                                 |
| `test/payments.e2e.test.ts` | an `exact` payment verifies, settles and moves the amount                                                                                   | wrong amount, wrong recipient, a `payTo` merged away, a payment settled twice                               |
| `test/catalog.e2e.test.ts`  | `/discovery/resources` pages and filters, `/discovery/search` ranks and pages on its cursor                                                 | malformed `limit`, `offset`, `network`, misspelled filters, a missing or blank query, a foreign cursor: 400 |
| `test/mcp.e2e.test.ts`      | the MCP server lists and searches the deployed catalog, reads a seller's terms, and pays a deployed seller through the deployed facilitator | over the per-call limit, a seller asking more than its listing, a plain-HTTP URL: refused, nothing paid     |

`upto` follows once 0015 adds its `/settle`. Not part of `pnpm test`.
