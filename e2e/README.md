# End-to-end suite (0116)

The project's end-to-end suite, run against the **deployed** testnet facilitator, with a positive
and a negative path for each area. The other e2e packages and live scripts build or start their own
facilitator; this one tests what is running at the public URL.

```bash
pnpm e2e
```

It needs no keys: each run funds fresh payer and `payTo` accounts with friendbot and pays in
testnet XLM, whose fees the facilitator sponsors. A refused payment must move nothing, and the
suite checks the payer's balance for that.

| Env                   | Default                                    |
| --------------------- | ------------------------------------------ |
| `E2E_FACILITATOR_URL` | `https://x402-facilitator.sorobanscan.com` |

## Areas

| File                        | Positive                                                                                    | Negative                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `test/service.e2e.test.ts`  | `/supported`, `/health`                                                                     | unknown route 404, malformed bodies 400, pubnet without a valid API key 401                                 |
| `test/payments.e2e.test.ts` | an `exact` payment verifies, settles and moves the amount                                   | wrong amount, wrong recipient, a `payTo` merged away, a payment settled twice                               |
| `test/catalog.e2e.test.ts`  | `/discovery/resources` pages and filters, `/discovery/search` ranks and pages on its cursor | malformed `limit`, `offset`, `network`, misspelled filters, a missing or blank query, a foreign cursor: 400 |

MCP and `upto` follow; `upto` waits on 0015. Not part of `pnpm test`.
