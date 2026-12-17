# End-to-end suite (0116)

The project's end-to-end suite, run against the **deployed** testnet facilitator, with a positive
and a negative path for each area. The other e2e packages and live scripts build or start their own
facilitator; this one tests what is running at the public URL.

```bash
pnpm e2e
```

The service, payment and catalog areas need no keys: each run funds fresh payer and `payTo`
accounts with friendbot and pays in testnet XLM, whose fees the facilitator sponsors. Two parts
need USDC, which friendbot doesn't give: the MCP area, since every deployed seller asks for it, and
the payments area's USDC trustline case. They use the buyer in `.env.e2e-testnet` at the repo root
(`E2E_BUYER_PUBLIC`, `E2E_BUYER_SECRET`), the same one `apps/mcp-local/e2e` uses; a run pays
0.001 USDC. A refused payment must move nothing, and the suite checks the payer's balance for that.
Those checks read the buyer's whole balance, so don't run the suite while anything else pays with
the same buyer, such as another `pnpm e2e` or `apps/mcp-local/e2e`.

`pnpm e2e` builds the MCP CLI first.

| Env                   | Default                                    |
| --------------------- | ------------------------------------------ |
| `E2E_FACILITATOR_URL` | `https://x402-facilitator.sorobanscan.com` |
| `E2E_ENV_FILE`        | `.env.e2e-testnet` at the repo root        |
| `E2E_COMMIT`          | unset: any commit                          |

`E2E_FACILITATOR_URL` points the service, payment and catalog areas at another facilitator, such
as a local one. The MCP area is skipped then: the deployed seller it pays settles through the
deployed facilitator whatever the variable says.

With `E2E_COMMIT`, the payment area stops before it pays when testnet's facilitator runs another
commit. **Deploy production** sets it.

## Areas

| File                        | Positive                                                                                                                                                                                        | Negative                                                                                                                                                                                                                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/service.e2e.test.ts`  | `/supported`, `/health`                                                                                                                                                                         | unknown route 404, malformed bodies 400, pubnet `invalid_network` at the deployed address until 0171, 401 without a valid API key elsewhere                                                                              |
| `test/payments.e2e.test.ts` | an `exact` payment verifies, settles and moves the amount; two concurrent `/settle` of one payment send one transaction; a made-up API key on testnet stops nothing, at `/verify` and `/settle` | wrong amount, wrong recipient, a `payTo` merged away, a repeated settle, the payload under other terms, `/verify` of a settled payment, a front-run landed first, a USDC `payTo` without its trustline, then merged away |
| `test/catalog.e2e.test.ts`  | `/discovery/resources` pages and filters, `/discovery/search` ranks and pages on its cursor                                                                                                     | malformed `limit`, `offset`, `network`, misspelled filters, a missing or blank query, a malformed cursor, a cursor from another ranking: 400                                                                             |
| `test/mcp.e2e.test.ts`      | the MCP server lists and searches the deployed catalog, reads a seller's terms, and pays a deployed seller through the deployed facilitator                                                     | over the per-call limit, a seller asking more than its listing, a plain-HTTP URL: refused, nothing paid                                                                                                                  |

`upto` follows once 0015 adds its `/settle` (0182). Not part of `pnpm test`.
