# stellar-x402

An x402 facilitator for Stellar with Bazaar discovery, an MCP interface and the `upto` scheme.
Built on the Apache-2.0 [`@x402/stellar`](https://github.com/x402-foundation/x402/tree/main/typescript/packages/mechanisms/stellar)
package.

Status: live on Stellar testnet at `https://x402-facilitator.sorobanscan.com`: `/verify` and
`/settle` for the `exact` scheme with fees sponsored, and the Bazaar catalog under
`/discovery/*`. Mainnet settles for our own sellers only; the `upto` scheme is not live yet.

## Pay per request

Two services we run sell data through this facilitator, one request at a time, to a caller with
no API key and no account: the key this facilitator asks for is the seller's.

- **Prices API** (`prices-api.sorobanscan.com/x402/v1/…`): an asset's price for 0.001 USDC, its
  candles or a batch of prices for 0.005. It takes mainnet USDC: real money.
- **SorobanScan** (`api-testnet.sorobanscan.com/x402/v1/…`): a transaction, a contract's events or
  its interface, 0.001 each, from the explorer's testnet index. It takes testnet USDC.

To buy from them: [`examples/pay-per-request`](examples/pay-per-request) pays from a script, and
[`apps/mcp-local`](apps/mcp-local) lets an agent (Claude Desktop, for one) find them in the
catalog and pay within limits you set. Agent skills teach an agent either way:
[Prices API](https://github.com/rumblefishdev/stellar-prices-api/tree/master/skills/stellar-prices-api)
and
[SorobanScan](https://github.com/rumblefishdev/soroban-block-explorer/tree/develop/skills/sorobanscan-api).

## Layout

| Path                    | Contents                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `apps/facilitator`      | HTTP service: `/verify`, `/settle`, `/supported`, `/health`, `/discovery/*`, `/links/*` |
| `apps/mcp-local`        | stdio MCP server: its tools (search, paid call), error codes and CLI                    |
| `apps/portal`           | the backend the API hub calls: a seller's API key                                       |
| `apps/portal-web`       | the page at `sorobanscan.com/api/x402-facilitator/` (in progress)                       |
| `packages/api-keys`     | the API key registry: a key's form and hash, owners, PostgreSQL store                   |
| `packages/bazaar`       | catalog validation, storage, ranking and search                                         |
| `packages/signer-pool`  | channel accounts: funding, sequence tracking, retry, fee bump                           |
| `packages/seller-fetch` | requests to seller URLs: public addresses only, no redirects, limits                    |
| `packages/config`       | shared network config and types                                                         |
| `packages/sdk`          | TypeScript helpers `@stellar-x402/sdk`: a buyer pays a 402 within limits                |
| `packages/sdk/rust`     | Rust crate `stellar-x402`: a seller charges for a route (axum layer)                    |
| `contracts/upto-proxy`  | Soroban contract for the `upto` scheme                                                  |
| `examples/`             | buyer `pay-per-request`, test seller `http-api`, stub `mcp-metered`                     |
| `conformance/`          | wire-level conformance runs and report                                                  |
| `deploy/`               | per-network config and operational scripts                                              |
| `docs/`                 | ADRs, runbook, monitoring, threat model, security reviews                               |

## Requirements

- Node.js 22.13+ and pnpm 11 (`corepack enable`)
- Rust stable with the `wasm32v1-none` target, and stellar-cli 25.2+ for contract builds
- Docker, for the PostgreSQL the facilitator's tests run on (`compose.yaml`)

## Commands

```sh
pnpm install
pnpm build
pnpm typecheck
docker compose up -d  # PostgreSQL on 127.0.0.1:15432, or set TEST_DATABASE_URL
pnpm test
pnpm lint
pnpm contracts:test
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
