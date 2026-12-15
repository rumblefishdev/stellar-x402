# Sell an API call for a payment, in Rust

A seller's first paid request on Stellar testnet: a Rust service that answers `402 Payment
Required`, a buyer that pays it, and the payment settled on chain. It takes two testnet accounts
and about fifteen minutes; nothing is installed but Rust.

The service charges with [x402](https://www.x402.org). It signs nothing and holds no account's key:
the buyer signs the payment, and a facilitator checks it, settles it and pays the network fee. This
page uses our public testnet facilitator, `https://x402-facilitator.sorobanscan.com`, and the
crate [`stellar-x402`](../../packages/sdk/rust/README.md).

## 1. Two testnet accounts

One is paid (the seller), one pays (the buyer). Make both in
[Stellar Lab](https://lab.stellar.org): choose the test network, then _Account_ → _Create Account
Keypair_ → _Fund account with Friendbot_. Keep the seller's public key (`G…`) and the buyer's
secret key (`S…`).

With the Stellar CLI instead:

```bash
stellar keys generate seller --network testnet && stellar keys fund seller --network testnet
stellar keys generate buyer --network testnet && stellar keys fund buyer --network testnet
stellar keys address seller   # G…, the account that is paid
stellar keys secret buyer     # S…, the key that pays
```

Friendbot gives each account testnet XLM, and this page charges in XLM, so there is nothing else
to set up. [USDC](#charge-in-usdc) needs one step more.

## 2. The seller

A current stable Rust: this page was followed on 1.97. A new project has no lock file, so cargo
picks the newest dependencies, and several of them need Rust 1.82 to 1.87. The crate itself builds
on 1.81 with older ones: [its README](../../packages/sdk/rust/README.md#develop) says how.

```bash
cargo new paid-weather && cd paid-weather
```

`Cargo.toml`:

```toml
[dependencies]
stellar-x402 = { git = "https://github.com/rumblefishdev/stellar-x402", branch = "develop" }
axum = "0.8"
tokio = { version = "1", features = ["macros", "net", "rt-multi-thread"] }
```

`src/main.rs`:

```rust
use axum::{routing::get, Router};
use stellar_x402::axum::{PaymentEvent, PaymentGate};
use stellar_x402::{Facilitator, Network, Price};

/// Testnet's XLM as a token contract (its Stellar Asset Contract).
const TESTNET_XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let seller = std::env::var("SELLER_ADDRESS")?;

    // The facilitator checks each payment, settles it on chain and pays the network fee.
    let mut facilitator = Facilitator::new("https://x402-facilitator.sorobanscan.com")?;
    if let Ok(key) = std::env::var("X402_API_KEY") {
        facilitator = facilitator.with_api_key(key);
    }
    let gate = PaymentGate::connect(facilitator)
        .await?
        .on_event(|event| match event {
            PaymentEvent::Settled(settled) => eprintln!("paid: {}", settled.transaction),
            other => eprintln!("{other:?}"),
        });

    // 1000 base units of XLM (7 decimals): 0.0001 XLM for each request.
    let paid = gate.charge(
        Network::Testnet,
        seller.as_str(),
        Price::token(TESTNET_XLM, 1000)?,
    )?;

    let app = Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4020").await?;
    eprintln!("selling http://localhost:4020/weather, paid to {seller}");
    axum::serve(listener, app).await?;
    Ok(())
}
```

`charge` makes a layer for one route. `route_layer` puts it on that route alone, so another route
of the same service stays free.

```bash
SELLER_ADDRESS=G... cargo run
```

The seller reads what the facilitator supports when it starts, and does not start with a mistyped
address or a facilitator it cannot reach.

**The facilitator's API key.** Testnet takes payments without one today, and mainnet needs one. Where
the facilitator asks for a key, a payment without it is not settled: the buyer gets 402 again, with
`(401)` and `missing_api_key` in the 402's `error`. Get a key at
[sorobanscan.com/api](https://sorobanscan.com/api/) and start the seller with it; each network has
its own keys:

```bash
SELLER_ADDRESS=G... X402_API_KEY=x402_... cargo run
```

## 3. Ask without paying

```bash
curl -i http://localhost:4020/weather
```

```text
HTTP/1.1 402 Payment Required
content-type: application/json
payment-required: eyJ4NDAyVmVyc2lvbiI6Miwi…
cache-control: no-store

{"error":"Payment required"}
```

The header is the offer, in base64: what to pay, in which token, to whom, and how long the buyer's
signature may last.

```bash
curl -s -D - -o /dev/null http://localhost:4020/weather \
  | grep -i '^payment-required:' | cut -d' ' -f2 | tr -d '\r' | base64 -d
```

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": { "url": "http://localhost:4020/weather", "description": "", "mimeType": "" },
  "accepts": [
    {
      "scheme": "exact",
      "network": "stellar:testnet",
      "amount": "1000",
      "asset": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      "payTo": "G…",
      "maxTimeoutSeconds": 300,
      "extra": { "areFeesSponsored": true }
    }
  ]
}
```

## 4. Pay

Any x402 client for Stellar can pay this. The crate has one; run it from a clone of the
repository's `develop` branch, in a second terminal. The first run there installs the Rust the
crate pins (1.97.1, through `rust-toolchain.toml`), when rustup has not got it yet.

```bash
git clone -b develop https://github.com/rumblefishdev/stellar-x402 && cd stellar-x402/packages/sdk/rust
BUYER_SECRET=S... cargo run --features signing --example buyer -- http://localhost:4020/weather
```

```text
paying from G…
asked for 1000 base units of CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC to G…
200 OK: {"network":"stellar:testnet","payer":"G…","success":true,"transaction":"be5cd8e1…6a01"}
14 °C
```

The buyer asked, got the 402, said what it asks for (the example pays at most `MAX_AMOUNT` base
units, 100000 unless set), signed an authorization for 0.0001 XLM to the seller, and asked again
with it in the `PAYMENT-SIGNATURE` header. The seller's terminal prints `paid:` and the same
transaction. Look it up on
[stellar.expert](https://stellar.expert/explorer/testnet): the facilitator's account sent it and
paid its fee, and 0.0001 XLM moved from the buyer to the seller.

What the layer did with the second request:

1. Asked the facilitator to verify the payment. A payment it refuses gets 402 again, and the route
   does not run.
2. Ran the route.
3. Asked the facilitator to settle, and only then sent the route's answer, with the transaction in
   the `PAYMENT-RESPONSE` header. A route that answers an error (400 or above) is not settled: the
   buyer pays for answers, not for failures.

## Next

### Charge in USDC

`Price::usdc("0.001")` in place of `Price::token(…)` charges a tenth of a cent in the network's
USDC. Two things change:

- **The seller's account needs a USDC trustline** before its first sale. Without one every buyer's
  client stops before signing, and the seller sees only unpaid requests. In Stellar Lab: _Build
  Transaction_ → _Change Trust_ for `USDC`, issuer
  `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` on testnet. To check it:

  ```bash
  curl -s https://horizon-testnet.stellar.org/accounts/G... | grep -B3 -A3 '"asset_code": "USDC"'
  ```

- **The buyer needs testnet USDC**, a trustline first and then [Circle's faucet](https://faucet.circle.com)
  (choose Stellar).

### Get listed in the catalog

The facilitator keeps a catalog of paid services, the Bazaar, where buyers and agents find them. A
route asks to be listed by describing itself:

```rust
use serde_json::json;
use stellar_x402::Listing;

let paid = paid
    .description("Current temperature for a city")
    .mime_type("application/json")
    .listing(Listing::query(json!({ "city": "Warsaw" })).output(json!({ "tempC": 14 })));
```

This needs `serde_json = "1"` in `Cargo.toml`. The route is listed after its first settled payment. The seller is told whether the catalog took it, in
`PaymentEvent::Settled`, and behind a proxy it must say its public address
(`PaymentGate::base_url`): the catalog lists the route at the URL the 402 names.

### More

In the [crate's README](../../packages/sdk/rust/README.md):

- a route whose price is known only after it ran, such as one that pays for a model's tokens
  ("Charge for what a request used");
- the same seller on actix-web, or on hyper through the tower layer;
- every answer a buyer can get, and what the seller is told about each
  (`PaymentGate::on_event`);
- the settings for production: the facilitator's API key and timeout, the public URL, how much of
  an answer is held until it is paid.

Mainnet is `Network::Pubnet` with a mainnet facilitator, and two things more: a price in a
mainnet token (`TESTNET_XLM` above is testnet's contract; `Price::usdc` follows the network), and
a mainnet API key in `X402_API_KEY`, which pubnet's `/verify` and `/settle` ask for.
