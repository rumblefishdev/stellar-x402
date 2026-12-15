# What upstream does: the scripts behind the crate's fixtures

Each script runs upstream's own code and prints the JSON a fixture in
`packages/sdk/rust/tests/fixtures/` holds. Run them outside the repo, which is on older `@x402`
packages:

```bash
mkdir /some/dir && cd /some/dir && npm init -y
npm install @x402/core@2.34.0 @x402/express@2.34.0 @x402/extensions@2.34.0 @x402/stellar@2.34.0 express
cp <repo>/lore/1-tasks/archive/0140_FEATURE_rust-seller-crate-part-2/upstream/*.mjs .
```

| Script | Fixture | Run |
| --- | --- | --- |
| `extension-echo.mjs` | `extension-echo-upstream.json` | `node extension-echo.mjs <repo>/packages/sdk/rust/tests/fixtures/payment-required-upstream.json` |
| `settlement-overrides.mjs` | `settlement-overrides-upstream.json` | `node settlement-overrides.mjs` |
| `exact-client.mjs` | `exact-client-upstream.json` | `node exact-client.mjs <repo>/packages/sdk/rust/tests/fixtures/payment-required-upstream.json` |
| `receiver-authorization.mjs` | `receiver-authorization-upstream.json` | `node receiver-authorization.mjs` |

`extension-echo.mjs` asks `x402ResourceServer.validateExtensions` for its verdict on 25 echoes of
a 402's `bazaar` block.

`settlement-overrides.mjs` starts a seller on `@x402/express` behind a facilitator of its own
that lists `upto` and settles any amount, pays 29 routes and records what `/settle` was asked and
what the buyer got for each `Settlement-Overrides` header. Upstream has no `upto` scheme for
Stellar, so its `exact` one stands in under that name: the part compared is the middleware's,
which reads no scheme.

`exact-client.mjs` runs `x402Client` with `@x402/stellar`'s `ExactStellarScheme` for a buyer whose
RPC and Horizon are canned (`fetch` is replaced) and whose clock is fixed, once for each way
Horizon can answer: an error, ledgers 5 s apart, ledgers a little over 5 s apart, and one ledger.
It records the transactions the client sent to be simulated and the payment it made. The RPC's
canned simulation records the first kind of address credentials, which is the kind the crate
signs.

`receiver-authorization.mjs` signs, with `@stellar/stellar-sdk`'s `authorizeEntry`, a buyer's
`upto` entry in each kind of address credentials and the seller's receiver authorization for
three amounts of each. The seller's nonce is the crate's rule, made in the script the same way.

After a run, format the fixture with `pnpm exec prettier --write`.

`../live/upto-self-managed.mjs` is not a fixture's script: it settles an `upto` payment on testnet
with the amount signed by the crate (see its header). It needs `cargo` and the same packages.
