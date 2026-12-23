# stellar-x402-mcp testnet e2e

End-to-end run of `stellar-x402-mcp` (task 0037): the built CLI started over MCP stdio, the way an
MCP client such as Claude Desktop starts it. Unit tests in `apps/mcp-local/test` cover the logic in one
process with fakes; this run covers what they cannot: the built binary and its settings, real
stdio, real signing, real payments on testnet, and the buyer's secret absent from everything
the servers write.

The scenarios (E-01…E-23) were written from the README, the tool list and the acceptance criteria
only, by a reviewer who had not read the code; E-09h, E-14b, E-14c and E-24 came from a second,
independent review of what the first set left out. E-14d and E-14e came with task 0092, which also
changed E-14's code. E-25 comes from the search tool's acceptance criteria (task 0137); E-26, and the paid search result passed back as the listing in E-25, from the listing check's (task 0068). E-27 and E-28 come from `check_payment`'s (task 0043), and E-29 from the paid MCP tool's (task 0162).

## Run

```sh
pnpm mcp:e2e   # from the repo root: builds the CLI, the example seller and the facilitator, then runs
```

It needs `.env.e2e-testnet` at the repo root (git-ignored), or the file named by `E2E_ENV_FILE`:

| Variable            | Meaning                                                          |
| ------------------- | ---------------------------------------------------------------- |
| `E2E_BUYER_PUBLIC`  | testnet account with a USDC trustline and at least 0.01 USDC     |
| `E2E_BUYER_SECRET`  | its secret key; only ever passed to the server in its env        |
| `E2E_SELLER_PUBLIC` | testnet account with a USDC trustline that receives the payments |

It also needs a PostgreSQL with pgvector for its facilitator: `TEST_DATABASE_URL`, else the local one
from `compose.yaml` (`docker compose up -d`). The run works in a schema of its own and drops it at the end.
It starts the search model beside the facilitator; the first run downloads the model's files, 121 MB,
into `node_modules/.cache/search-model`.

The run checks balances on Horizon, so these accounts must not be used by another run at the same
time. Testnet USDC comes from Circle's faucet; friendbot gives only XLM. The run also creates two
fresh accounts with friendbot: one without a USDC trustline, for `payer_trustline_missing` and, as
a seller's `payTo`, `payto_trustline_missing`; one with a trustline and no USDC, for
`insufficient_funds`.

## Scenarios

| Group                   | Scenarios          | What they prove                                                                                                                                                                                                                 |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| start-up                | E-01 – E-03        | wrong settings stop the server (exit 1, the variable named); 3 tools without a key, 6 with                                                                                                                                      |
| catalog                 | E-04 – E-06        | filters and paging passed on, one request per call; catalog failures; input failing a schema                                                                                                                                    |
| `get_resource`          | E-07 – E-09        | the real seller's terms; every seller failure's code; the address guard, and a public https name passing it                                                                                                                     |
| refusals before signing | E-10 – E-13a, E-26 | each refusal in the documented order, with nothing signed; a seller held to the listing the agent passes                                                                                                                        |
| after signing           | E-13b – E-20, E-24 | what was signed (from the transaction), empty wallets, every after-payment code, one deadline per call, the shared daily budget                                                                                                 |
| real payments           | E-21, E-22, E-25   | two payments settled on testnet, checked on Horizon; then over the budget and over the price limit; search on our facilitator finds the seller E-21 cataloged, and a third payment pays it with that search item as the listing |
| `check_payment`         | E-27, E-28         | a payment never forwarded reads `pending`, then `not_settled` once its expiry ledger closed; one a fake seller settled through the facilitator and then failed reads `settled`, with the facilitator's hash                     |
| a seller's MCP tool     | E-29               | a tool sold with upstream's `@x402/mcp` wrapper is paid, cataloged, and paid again with its catalog item as the listing; a third call is over the budget                                                                        |
| secrets                 | E-23               | no secret in anything the servers wrote                                                                                                                                                                                         |

## What it spends

Six payments of 0.001 testnet USDC: two (E-29) to an MCP seller this run starts, three (E-21, E-22, E-25) to the example seller
(`examples/http-api`, started locally) and one (E-28) that a fake seller forwards, all settled by
our facilitator (`apps/facilitator`, built), which the run starts with
a fresh friendbot account for the fees and one fresh channel. Every other paid path uses a local
fake seller (`src/fakes.ts`) whose 402 copies the example seller's, so a real key signs it; the
fake never forwards the signed payment, so no money moves, except in E-28. It is not the fake of the unit tests
(`apps/mcp-local/test/fake-seller.ts`), which settles in process with fake signing; the catalog fake
is shared.

## Results

`results/testnet-results.json`: the commit it ran on, then one row per check, with what was
expected, what came back, and the transaction hash of a real payment. A failed row fails the run,
but the scenarios after it still run, so the table is complete. A run whose setup fails (no key
file, too little USDC, no database, friendbot, the facilitator or the seller down) writes the error instead of rows.
