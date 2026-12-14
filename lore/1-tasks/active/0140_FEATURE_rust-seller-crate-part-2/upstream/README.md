# What upstream does: the scripts behind the crate's fixtures

Each script runs upstream's own code and prints the JSON a fixture in
`packages/sdk/rust/tests/fixtures/` holds. Run them outside the repo, which is on older `@x402`
packages:

```bash
mkdir /some/dir && cd /some/dir && npm init -y
npm install @x402/core@2.34.0 @x402/express@2.34.0 @x402/extensions@2.34.0 @x402/stellar@2.34.0 express
cp <repo>/lore/1-tasks/active/0140_FEATURE_rust-seller-crate-part-2/upstream/*.mjs .
```

| Script                    | Fixture                              | Run                                                                                               |
| ------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `extension-echo.mjs`      | `extension-echo-upstream.json`       | `node extension-echo.mjs <repo>/packages/sdk/rust/tests/fixtures/payment-required-upstream.json` |
| `settlement-overrides.mjs` | `settlement-overrides-upstream.json` | `node settlement-overrides.mjs`                                                                   |

`extension-echo.mjs` asks `x402ResourceServer.validateExtensions` for its verdict on 25 echoes of
a 402's `bazaar` block.

`settlement-overrides.mjs` starts a seller on `@x402/express` behind a facilitator of its own
that lists `upto` and settles any amount, pays 29 routes and records what `/settle` was asked and
what the buyer got for each `Settlement-Overrides` header. Upstream has no `upto` scheme for
Stellar, so its `exact` one stands in under that name: the part compared is the middleware's,
which reads no scheme.

After a run, format the fixture with `pnpm exec prettier --write`.
