# stellar-x402 (Rust)

Charge for an HTTP route with [x402](https://www.x402.org) payments on Stellar, from a Rust
service. The seller signs nothing and holds no key: the buyer signs the payment, and a facilitator
checks it, settles it and pays the network fee.

The seller's side of the `exact` and `upto` schemes, on axum, on actix-web and on hyper (a tower
layer on the `http` crate's types); with the feature `signing`, the buyer's side of both too.

New to it? [A seller's first paid request on testnet](https://github.com/rumblefishdev/stellar-x402/blob/develop/docs/guides/rust-seller.md)
takes about fifteen minutes.

## Charge for an axum route

```toml
stellar-x402 = "0.1"
```

Until 0.1.0 is on crates.io, from this repository:

```toml
stellar-x402 = { git = "https://github.com/rumblefishdev/stellar-x402", branch = "develop" }
```

The axum layer is the feature `axum`, on by default, for axum 0.8.

```rust,no_run
use axum::{routing::get, Router};
use serde_json::json;
use stellar_x402::axum::PaymentGate;
use stellar_x402::{Facilitator, Listing, Network, Price};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let facilitator = Facilitator::new("https://x402-facilitator.sorobanscan.com")?;
    // Reads what the facilitator supports; a seller with a wrong URL does not start.
    let gate = PaymentGate::connect(facilitator).await?;

    let paid = gate
        .charge(
            Network::Testnet,
            "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
            Price::usdc("0.001")?,
        )?
        .description("Current temperature for a city")
        // Asks the facilitator's catalog (the Bazaar) to list the route.
        .listing(Listing::query(json!({ "city": "Warsaw" })));

    let app = Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4020").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

`route_layer`, not `layer`: `layer` also wraps axum's answer to a method the route does not have,
so a `POST` or a browser's `OPTIONS` preflight would get 402 in place of 405.

`examples/weather.rs` is the whole seller, the twin of the TypeScript `examples/http-api`:

```bash
SELLER_ADDRESS=G... cargo run --example weather
curl -i "http://localhost:4020/weather?city=Warsaw"   # 402 with the PAYMENT-REQUIRED header
```

## Connect at start, or on the first request

`PaymentGate::connect(facilitator).await?` reads the facilitator's `/supported` at start: a seller
with a wrong facilitator URL, or a route on a network the facilitator does not settle, does not
start. Use it for a server that runs for long.

`PaymentGate::lazy(facilitator)` makes no call. The first request to a paid route, with or without
a payment, reads `/supported`, and the answer is kept for the gate's life. Use it where a start
must not wait for the facilitator, as on AWS Lambda, where it would also happen on every cold
start. Until a read succeeds, a paid route answers 502 or 500 as upstream's middleware answers a
facilitator it could not read at start, the route does not run, and the next request reads again.
That read is given at most 5 seconds. A route on a network the facilitator does not settle
answers 500 on every request and reports `PaymentEvent::Unsupported`: watch for it in `on_event`.

## Charge for what a request used

A route whose cost is known only after it ran, such as one that pays for a model's tokens, is
priced with the `upto` scheme: the buyer authorizes a maximum, the route says what the request
used, and that amount is settled, from nothing up to the maximum.

```rust,no_run
use axum::{routing::get, Json, Router};
use serde_json::{json, Value};
use stellar_x402::axum::PaymentGate;
use stellar_x402::{Facilitator, Network, Price, SettlementOverrides};

async fn summary() -> (SettlementOverrides, Json<Value>) {
    let used = 1250; // in the token's base units: 0.000125 USDC
    (SettlementOverrides::base_units(used), Json(json!({ "summary": "…" })))
}

# async fn app(facilitator: Facilitator) -> Result<Router, Box<dyn std::error::Error>> {
let gate = PaymentGate::connect(facilitator).await?;
let metered = gate.charge_up_to(
    Network::Testnet,
    "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
    Price::usdc("0.001")?, // the most one request costs
)?;
Ok(Router::new().route("/summary", get(summary).route_layer(metered)))
# }
```

`SettlementOverrides` sets the `Settlement-Overrides` header on the route's answer, the one
`@x402/express`'s `setSettlementOverrides` sets; the gate reads it, takes it off the answer and
asks the facilitator to settle that amount. Outside axum a route sets the header itself:
`SettlementOverrides::HEADER` and `to_header()`. The value is upstream's, `{"amount": "…"}` with
base units (`"1250"`), a share of the maximum with at most two decimals (`"50%"`, rounded down) or
dollars for a price in the network's USDC (`"$0.0005"`, also `SettlementOverrides::usdc`).

- A route that sets no header is settled for the maximum.
- So is one whose header asks for no amount, as with upstream: a value that is not a JSON
  object, or an object without `amount` (`{"amout":"1250"}`). The buyer then pays the maximum,
  and only the seller is told: `PaymentEvent::OverridesIgnored` with the header's text. Watch
  for it on a route that meters.
- An amount of zero is asked of `/settle` like any other. By the scheme's spec the facilitator
  then sends no transaction, and the buyer's `PAYMENT-RESPONSE` says `amount: "0"` with an empty
  `transaction`; our facilitator does so once it settles `upto` (task 0015).
- An amount over the maximum, or one that is not an amount, is not settled: the buyer gets 402
  with the reason in `PAYMENT-RESPONSE`, after the route ran, and the seller
  `PaymentEvent::OverridesRefused`. A plain amount is digits only; upstream also takes what
  JavaScript's `BigInt` reads (`-5`, `0x10`, spaces, an empty text) and sends it to `/settle` as
  written.
- The header counts on an `exact` route too, as with upstream, where a facilitator refuses any
  amount but the price.

The amount is authorized on chain by a key called the receiver authorizer, which the buyer binds
its payment to. `charge_up_to` uses the facilitator's own (facilitator-delegated mode): the 402
names the key the facilitator lists as `extra.receiverAuthorizer` in `/supported`, and the seller
still holds no key. The seller trusts that facilitator to settle the amount it was asked for and
no more. [A seller can sign each amount itself](#sign-each-amount-yourself) instead.

**The route needs a facilitator that lists `upto` with that key.** One that does not stops the
seller at start (`GateError::Unsupported`, or `NoReceiverAuthorizer` when the key is missing); a
lazy gate answers 500 on every request and reports `PaymentEvent::Unsupported`. A gate keeps the
`/supported` it read, so a seller sees a facilitator's new scheme after a restart. Our facilitator
lists `upto` only while its operator has it switched on, on testnet only (task 0015): read
`/supported` to see whether it is.

`upto` pays an account (`G…`) or a contract (`C…`), not a muxed account (`M…`). Price it in a
Stellar Asset Contract token, as USDC and XLM are: our facilitator's `/verify` refuses `upto` in any
other token, and neither the gate nor its start checks the token's kind.

### Sign each amount yourself

With the feature `signing` the receiver authorizer can be a key of the seller's own (the scheme's
self-managed mode). The 402 names that key's account, and after the route answered the gate signs
the amount with it and sends the signature to `/settle` beside the buyer's payment. No facilitator
can then settle more than the seller signed, and the buyer's payment is not bound to one
facilitator's key.

```rust,ignore
let authorizer = Signer::from_secret(&std::env::var("RECEIVER_AUTHORIZER_SECRET")?)?;
let metered = gate.charge_up_to_signed(
    Network::Testnet,
    "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
    Price::usdc("0.001")?,
    authorizer,
)?;
```

- The key moves no funds and needs no balance beyond the account's reserve, but **its account must
  exist on the network**: a facilitator simulates the settlement from it. It can be the account
  that is paid or another one. An account behind a contract (`C…`) cannot sign here.
- The facilitator must list `upto` for the network; a receiver authorizer of its own is not
  needed.
- The buyer's payment is read before the route runs, and its call is checked against the route's
  own terms as a facilitator's `/verify` checks it, so the seller serves for no payment it would
  not sign for, whatever its facilitator let through. What stays the facilitator's word: the
  buyer's signature, the entry's `valid_after` and `deadline`, and whether its allowance has
  expired; a facilitator that calls such an entry valid gets the route served and no settlement.
  The entry must authorize `settle_upto` on
  the network's canonical UptoProxy (testnet has one; where the spec names none, any contract
  passes), for the terms' token, `payTo` and maximum, with the seller's key as the receiver
  authorizer, and under it the one `approve` of that maximum to the proxy. Any other gets 402
  with the scheme's reason and the seller `PaymentEvent::AuthorizationUnread`:
  `invalid_upto_stellar_payload_malformed` (not one authorization entry),
  `…_unsupported_credential_type`, `…_wrong_contract` or `…_auth_mismatch`.
- Asking `/settle` twice for one payment and amount sends the same signature: the entry's nonce
  is made from the buyer's entry and the amount.

A test holds the signature equal to the one `@stellar/stellar-sdk`'s `authorizeEntry` makes for
the same entry (`tests/fixtures/receiver-authorization-upstream.json`), and the canonical
UptoProxy on testnet settled payments with it (task 0140 has the transactions).

## What a request gets

The same answer, for the same request and the same facilitator answer, as `@x402/express` 2.34.0
gives: status, `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`, `Cache-Control` and body, its error
messages word for word. A 402 with an `error` repeats it in the body, `{"error": "…"}`.

| Request                                                                    | Answer                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No payment, or a `PAYMENT-SIGNATURE` nobody can read                       | 402, the terms in `PAYMENT-REQUIRED`, `error: "Payment required"`; a browser gets upstream's HTML page instead of the JSON body                                                                                                                                                             |
| A payment made for other terms                                             | 402, `error: "No matching payment requirements"`; the facilitator is not asked                                                                                                                                                                                                              |
| A payment that echoes other extensions than the 402 advertised             | 402, `error: "extension_echo_mismatch"`; the facilitator is not asked                                                                                                                                                                                                                       |
| A payment the facilitator refuses, its verdict sent with 200               | 402, `error` is its reason code; its message goes to the seller's `on_event` only                                                                                                                                                                                                           |
| A facilitator answer with an error status (400, 401, 429, 503, …)          | 402, `error` is upstream's, e.g. `Facilitator verify failed (503): {"error":"rpc_unavailable"}`, or for a verdict sent with an error status `"<reason>: <message>"`; the route does not run                                                                                                 |
| A facilitator answer over 1 MiB                                            | 402, `error: "http response body too large: limit 1048576 bytes"`; the route does not run                                                                                                                                                                                                   |
| A valid payment, and the route answers below 400                           | the route's answer, with `PAYMENT-RESPONSE` and the transaction's hash                                                                                                                                                                                                                      |
| A valid payment, and the route answers 400 or above                        | the route's answer; nothing is settled, so the buyer pays nothing                                                                                                                                                                                                                           |
| A valid payment, and the route asks to settle an amount that cannot be     | 402, an empty body, `PAYMENT-RESPONSE` with upstream's reason; the facilitator is not asked, the route's answer is not sent. More than the terms' amount, text that is no amount (`"abc"`, `"0.5"`), `null` or a JSON number, or dollars for a token whose decimals the crate does not know |
| A valid payment, and the route's `Settlement-Overrides` names no amount    | the route's answer, settled for the terms' whole amount, as upstream settles it; the seller gets `PaymentEvent::OverridesIgnored`                                                                                                                                                           |
| Self-managed `upto`: a valid payment the seller's key does not sign for    | 402 before the route runs, `error` is the scheme's `invalid_upto_stellar_payload_malformed`, `…_unsupported_credential_type`, `…_wrong_contract` or `…_auth_mismatch`                                                                                                                       |
| By hand: `after` gets a payment that another route's `before` verified     | 402, an empty body, `PAYMENT-RESPONSE` with `invalid_upto_stellar_payload_receiver_authorization`; the facilitator is not asked                                                                                                                                                             |
| A valid payment, and the route's body breaks or is over the limit          | 500 `{"error": "Internal Server Error"}`; nothing is settled                                                                                                                                                                                                                                |
| The route answered, and the facilitator won't settle or can't              | 402, an empty body, `PAYMENT-RESPONSE` with the reason (for an error status, upstream's message); the route's answer is not sent                                                                                                                                                            |
| The facilitator answers `settlement_pending` with a transaction hash       | `/settle` is asked once more, as upstream does, and that answer counts. A second `settlement_pending` is 402 while the transaction may still land: the buyer can pay and get nothing                                                                                                        |
| A lazy gate's first read of `/supported` fails                             | 502 and upstream's message when the answer is late or can't be read, else 500 `{"error": "Internal Server Error"}`; the route does not run                                                                                                                                                  |
| A facilitator answer that is not JSON, not what the route returns, or late | 502, `{"error": "Facilitator verify returned invalid JSON: …"}` or `… request timed out after 90000ms`                                                                                                                                                                                      |

The facilitator's answers are read as upstream's client reads them: at most 1 MiB (a longer one is
402, not 502), checked against its schemas, and a `PAYMENT-RESPONSE` with only the fields its
schema keeps. A redirect is
the one place the crate is stricter: it is not followed (upstream follows it), so it answers as an
error status.

A paid answer keeps the route's own `Cache-Control`, with `private` added, so a shared cache does
not keep it.

The payment is checked, the route runs and the payment is settled inside the request. A buyer who
disconnects ends all three where they are: during `/settle` the facilitator may still move the
money with no event to say so, and after the route ran its work is not paid for.

The route's whole answer is held before the payment is settled, as upstream's middleware holds
it, so a body that breaks before its end is not paid for: the buyer gets 500, nothing is settled,
and the seller gets `PaymentEvent::BodyFailed`. The same goes for an answer over the limit,
2 MiB unless `PaidRoute::body_limit` sets another. A held answer's trailers are dropped. A route
that must stream, such as server-sent events or a large download, says so with
`PaidRoute::streamed()`: it is settled once its answer has its status and headers, the body is
passed on as it comes, and a stream that breaks halfway is still paid for.

The hold has a limit in bytes and none in time, as upstream's has none: the gate waits for the
body's end while the payment's window runs (the terms' `maxTimeoutSeconds`, 300 seconds, and the
expiry the buyer signed). A route that takes longer than that is served in full and then fails at
`/settle`. Such a route, and a server-sent-events route written for part 1 of this crate, must be
`streamed()`, or answer sooner.

A payment that echoes other extensions than the 402 advertised gets 402
`extension_echo_mismatch` before the facilitator is asked, by upstream's rule: the echoed `info`
must hold everything the advertised `info` holds.

When `/settle` answers 503 `no_lease` or `shutting_down` (a deploy, nothing sent) with a
`Retry-After`, the gate does not ask again: the buyer gets 402 after the route ran, as from
`@x402/express`, and pays again with a new request.

The 402 is held equal to what `@x402/express` sends for the same route: a test compares the two
(`tests/fixtures/payment-required-upstream.json`, captured from 2.28.0; 2.31.0 sends the same,
and 2.34.0 changes nothing in what builds it).

What the seller gets that upstream's middleware does not pass on, through
`PaymentGate::on_event`: the facilitator's message with each refusal, its own code (`extra`, such
as our facilitator's `reason`), the cause of each failure, and the catalog's answer from
`EXTENSION-RESPONSES`: whether the Bazaar took the listing, and why not.

## Settings

| Call                                             | Meaning                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Facilitator::with_api_key(key)`                 | sent to `/verify` and `/settle` as `Authorization: Bearer`; testnet and pubnet both require one; a portal key works on testnet only for now                                                                                                      |
| `Facilitator::with_timeout(duration)`            | the longest one call may take; 90 s unless set. One paid request can make three calls, `/verify` and `/settle` twice after a `settlement_pending`: 270 s plus the route on the defaults, so size a proxy's timeout to that                       |
| `PaymentGate::base_url(url)`                     | the seller's public address: the 402 and the catalog's listing name the resource by it. Without it the URL is `http://{Host}{path}`, wrong behind a proxy that ends TLS, and any buyer can choose the `Host`; a listed route behind TLS needs it |
| `PaymentGate::on_event(observe)`                 | settlements, the facilitator's refusals and its failures, for logs and metrics                                                                                                                                                                   |
| `PaymentGate::charge_up_to(…)`                   | a route priced with `upto`: `price` is the most a request costs, and the route says what it used                                                                                                                                                 |
| `PaymentGate::charge_up_to_signed(…, signer)`    | the same, with each amount signed by the seller's own key (feature `signing`)                                                                                                                                                                    |
| `Signer::from_secret("S…")`                      | an account's key, for `charge_up_to_signed` and for `Buyer::new` (feature `signing`)                                                                                                                                                             |
| `Buyer::rpc_url(url)`, `Buyer::horizon_url(url)` | where a buyer reads the network; SDF's public testnet servers unless set, and pubnet needs an RPC named                                                                                                                                          |
| `Buyer::accept_up_to(price)`                     | the most a buyer authorizes for one `upto` payment in `price`'s token; without it the buyer pays no `upto` terms                                                                                                                                 |
| `SettlementOverrides::base_units(n)`             | what a route asks to settle, returned before its answer in axum; `usdc("0.0005")` for a decimal of USDC                                                                                                                                          |
| `Price::usdc("0.001")`                           | USDC as a decimal, read as text and never as a float; at most 7 decimals                                                                                                                                                                         |
| `Price::token(contract, base_units)`             | any SEP-41 token, in its base units; zero is refused, as for USDC                                                                                                                                                                                |
| `PaidRoute::description(text)`                   | what the route gives, in a sentence: the 402's `resource.description`, shown by the catalog                                                                                                                                                      |
| `PaidRoute::mime_type(type)`                     | the media type of the route's answer: the 402's `resource.mimeType`                                                                                                                                                                              |
| `PaidRoute::body_limit(bytes)`                   | the most of the route's answer that is held while the payment is settled; 2 MiB unless set. An answer over it gets 500 and is not settled. No limit in time: a route slower than the terms' 300 s is `streamed()`                                |
| `PaidRoute::streamed()`                          | for a route that must stream: settled on its status and headers, the body passed on as it comes; a stream that breaks is still paid for                                                                                                          |
| `PaidRoute::listing(Listing::query(…))`          | the `bazaar` block; `Listing::json_body` for POST, PUT and PATCH. The catalog lists the route at the 402's URL: see `base_url`                                                                                                                   |
| `Extension<Payer>` in a handler                  | the account that paid, as `/verify` named it; the only way a handler learns who paid                                                                                                                                                             |

A mistyped `payTo` or token contract, and a scheme or a network the facilitator does not settle,
stop the seller at start; a lazy gate finds them on its first request.

A listed route with a path parameter, such as `/assets/{id}/price`, is one listing and not one per
asset: its 402 names the template (`routeTemplate: "/assets/:id/price"`) and the request's value
(`pathParams`), as upstream's middleware does. A wildcard (`{*rest}`) and a segment that mixes
text and a parameter (`{id}.json`) get no template, since the catalog would drop it: such a route
is listed by each URL that is paid.

## Without axum

The gate itself knows no web framework. A paid request is three steps around the route, and every
answer to the buyer is worded inside them, the facilitator's failures included:

1. `PaidRoute::before(&Asked { method, target, host, payment_signature, .. })` with what the
   request asked. It answers `Before::Answer(answer)`, to send in place of the route (the 402 and
   its terms, a refusal, a facilitator's failure: a status, headers and a body), or
   `Before::Run(verified)`: the facilitator found the payment valid, so run the route.
2. `PaidRoute::holds_body(status)` with the status of the route's answer. `Some(limit)`: read the
   whole body first, up to `limit` bytes, and if it breaks or is longer send what
   `PaidRoute::body_failed(verified, error)` answers (500) and stop: nothing is settled. `None`
   (an error status, or a route that is `streamed()`): pass the body on as it comes. `after` does
   not check that the body was read, so an integration that skips this step settles on the status
   and headers and charges for a body that breaks.
3. `PaidRoute::after(verified, &Answered { status, cache_control, settlement_overrides })` with
   the route's answer's status, `Cache-Control` and `Settlement-Overrides` (which the caller takes
   off the answer). It answers `After::Unsettled` (the route answered 400 or above: send its
   answer as it is), `After::Paid(headers)` (settled: send the route's answer with these headers
   set) or `After::Answer(answer)` (not settled: send this in place of the route's answer).

The feature `tower` is those three steps as a tower layer on the `http` crate's types, with no axum
in the build:

```toml
stellar-x402 = { git = "https://github.com/rumblefishdev/stellar-x402", branch = "develop", default-features = false, features = ["tower"] }
```

`PaidRoute` is the layer, for a service that takes an `http::Request` and answers an
`http::Response` whose body can be made from bytes (`From<Bytes>`), as `Full<Bytes>` can. It puts
`Payer` in the request's extensions and passes the service's own error on. It knows no router:
the 402 names the resource by the request's own path, a listing gets no `routeTemplate`, and the
layer goes on the route's service alone, so the server answers a method the route does not have
before the layer sees it. The feature `axum` is this layer plus what axum's router leaves in a
request, `MatchedPath` and `OriginalUri`.

`examples/weather_hyper.rs` is the weather seller on hyper alone:

```bash
SELLER_ADDRESS=G... cargo run --no-default-features --features tower --example weather_hyper
```

With `default-features = false` and no feature the crate has the gate and its parts
(`PaymentRequired`, `PaymentPayload`, `Facilitator`) and no `http`, tower or axum.

## On actix-web

The feature `actix` makes a `PaidRoute` actix-web middleware:

```toml
stellar-x402 = { git = "https://github.com/rumblefishdev/stellar-x402", branch = "develop", default-features = false, features = ["actix"] }
```

```rust,ignore
use actix_web::{web, App, HttpServer};
use stellar_x402::actix::PaymentGate;

let gate = PaymentGate::connect(facilitator).await?;
let paid = gate.charge(Network::Testnet, "G…", Price::usdc("0.001")?)?;
HttpServer::new(move || {
    App::new().route("/weather", web::get().to(weather).wrap(paid.clone()))
})
```

`examples/weather_actix.rs` is the weather seller on actix-web:

```bash
SELLER_ADDRESS=G... cargo run --no-default-features --features actix --example weather_actix
```

The answers are the ones the axum layer gives: the same requests are run against both
(`tests/layer/requests.rs`, 54 of them), and a payment was settled on testnet through each. What
is actix-web's own:

- **The middleware goes on the route, after `.to(…)`**: `web::get().to(handler).wrap(paid)`, the
  counterpart of axum's `route_layer`. Then a method the route does not have gets actix-web's
  405 and is not charged. On a resource, a scope or the `App`, `wrap` answers 402 to any method.
  The other order, `.wrap(paid).to(handler)`, panics when the route is built.
- **`HEAD` is not `GET`.** axum answers `HEAD` with the `GET` handler and the layer charges for
  it; actix-web answers 405 unless the route is registered for `HEAD` too.
- A handler reads who paid with `Option<web::ReqData<Payer>>`, and says what an `upto` request
  used with `HttpResponse::Ok().insert_header(SettlementOverrides::base_units(1250))`.
- A listed route's template comes from the pattern actix-web matched, a scope's prefix
  included. A pattern with a regex (`{id:\d+}`) or a tail (`{tail:.*}`) gets none: such a route
  is listed by each URL that is paid.
- Make the gate once, before `HttpServer::new`, and clone the `PaidRoute` into the factory: every
  worker then shares one read of `/supported`.

**The feature needs Rust 1.88 or newer** (1.89 with the versions in `Cargo.lock`), where the rest
of the crate builds with 1.81. It asks for actix-web 4.14 or newer for two reasons. actix-web's
last version for older Rust is 4.12.1 (2025-11), and the fixes since, a request-smuggling fix in
actix-http 3.12.1 among them, need 1.88. And before 4.14 a route built `.wrap(paid).to(handler)`
was served without the middleware, unpaid and without a word.

## Pay a 402

The feature `signing` adds the buyer's side of the `exact` and `upto` schemes: from a seller's 402
to the payment that answers it.

```toml
stellar-x402 = { git = "https://github.com/rumblefishdev/stellar-x402", branch = "develop", default-features = false, features = ["signing"] }
```

```rust,ignore
let buyer = Buyer::new(Signer::from_secret(&std::env::var("BUYER_SECRET")?)?);
let unpaid = http.get(url).send().await?; // 402
let required = unpaid.headers()["payment-required"].to_str()?;
// The seller names the amount and the token: decide before signing.
let offer = Offer::from_header(required)?;
if offer.asset != USDC || offer.amount > 10_000 {
    return Err("more than this request is worth".into());
}
let paid = http
    .get(url)
    .header("PAYMENT-SIGNATURE", buyer.pay(required).await?)
    .send()
    .await?;
```

`Buyer::pay` takes the 402's `PAYMENT-REQUIRED` header and returns the `PAYMENT-SIGNATURE` header
to ask again with. It pays the first terms on a Stellar network that it can read and pay, in the
order the seller lists them (an entry with an amount that is no number, a fee the buyer would pay
or an account the crate cannot name is passed over for a later one), in any SEP-41 token the
account holds: `exact` terms, and `upto` terms within a limit the buyer was given (below). The
buyer signs one authorization entry and no transaction, and pays no fee: the seller's facilitator
sends the transaction.

**For `exact`, `pay` has no limit: it signs whatever the seller asks**, any amount of any token
the account holds. `Offer::from_header` reads the same header without signing and gives the terms
`pay` would pay (`scheme`, `network`, `asset`, `pay_to`, `amount` in base units), so a caller
checks them first, as above; `Buyer::offer` reads them with the buyer's `upto` limits.
`examples/buyer.rs` pays one URL, says what it was asked for, and pays at most `MAX_AMOUNT` base
units (100000 unless set), and `upto` terms too in the token `UPTO_TOKEN` names:

```bash
BUYER_SECRET=S... cargo run --features signing --example buyer -- "http://localhost:4020/weather?city=Warsaw"
```

- For `exact` it does what `@x402/stellar`'s client does, request for request: the latest ledger
  from a Soroban RPC, the pace of ledgers from Horizon (5 s when Horizon does not answer), and the
  transfer simulated before and after it is signed. A test holds the payment equal, byte for byte,
  to the one `@x402/stellar` 2.34.0 signs from the same answers
  (`tests/fixtures/exact-client-upstream.json`).
- It signs only its own transfer: an RPC that returns anything else to sign, another amount or a
  second entry, gets `BuyerError::UnexpectedAuthorization`.
- On testnet it reads SDF's public RPC and Horizon. Pubnet has no public RPC:
  `Buyer::rpc_url` must name one (`Buyer::horizon_url` for another Horizon).
- The signature lasts for the terms' `maxTimeoutSeconds`, and can be settled once.
- The secret seed is read from text (`Signer::from_secret`) and never printed: `Debug` shows the
  address.

### Pay with `upto`

A route priced with `upto` asks the buyer to authorize a maximum, of which the seller settles what
the request used. A buyer pays such terms only once it is told the most it authorizes, per token:

```rust,ignore
let buyer = Buyer::new(signer).accept_up_to(Price::usdc("0.01")?);
let offer = buyer.offer(required)?; // Scheme::Upto, amount = the maximum
let payment = buyer.pay(required).await?;
```

- Terms in a token the buyer has no limit for are passed over as a scheme it does not pay, so a
  buyer given no limit pays `exact` alone, as `Offer::from_header` reads. Terms whose maximum is
  above the limit are passed over for a later entry; when no entry can be paid the first one's
  refusal is the error, `BuyerError::AboveLimit` for these.
- Two refusals come only once the network is read, after the entry is chosen, and are the error
  then: a `maxTimeoutSeconds` longer than an allowance lasts (17,280 ledgers) and one too short to
  settle in: 30 s or less at 5 s ledgers, the 10 s the window starts early, two ledgers for a
  facilitator whose RPC is ahead of the buyer's, and the two it wants left to settle in.
- When a 402 offers both schemes the buyer pays the first it can, in the seller's order, the order
  of preference x402 gives `accepts` and the one upstream's `x402Client` picks by.
- The buyer builds the one entry the scheme's spec describes, `settle_upto` on the network's
  canonical UptoProxy with the token's `approve` of the maximum under it, and signs it; nothing is
  simulated, since every part of it is the terms' or the buyer's own. It asks the RPC for two
  things: the latest ledger, and the network's ledger close time (CAP-0070, as the spec asks, not
  5 s assumed). The window starts at the latest ledger's close time less 10 s, the facilitator's
  "now" on an RPC up to two ledgers behind, and lasts `maxTimeoutSeconds`, so a facilitator up to
  two ledgers either way takes it; the allowance and the
  signature expire `ceil(maxTimeoutSeconds / ledgerCloseSeconds)` ledgers after the latest, at
  most the contract's 17,280. The payment ID and the Soroban nonce are random, from the operating
  system (`getrandom`).
- Pubnet has no canonical UptoProxy in the spec yet, so `upto` terms there are refused.
- A test holds the entry equal, byte for byte, to the one our facilitator's `clientInvocation`
  builds and `@stellar/stellar-sdk`'s `authorizeEntry` signs from the same input
  (`tests/fixtures/upto-client-facilitator.json`, made by
  `apps/facilitator/test/rust-upto-fixture.ts`). The facilitator's own tests build the fixture
  again and run `/verify`'s checks on each entry, so a change on its side fails there first.
  Upstream has no `upto` client for Stellar to compare with yet.

### Signing

The feature's XDR is `stellar-xdr` 22.2, the newest that builds with Rust 1.81. What it lacks from
later protocols: a muxed account (`M…`) cannot be named inside a contract call, so a buyer cannot
pay one (`SigningError::Muxed`; a seller's `charge` still takes a muxed `payTo` for buyers on
other SDKs), and the crate signs the first kind of address credentials. `@x402/stellar` from 2.34
asks the RPC for the newer kind (`AddressV2`) and signs that; a facilitator takes either, and a
self-managed seller reads either in a buyer's `upto` payment.

The first kind stays, for `exact` and for `upto`, for these reasons:

- Both kinds are valid by both schemes' specs and on the network, and our facilitator takes both.
- The newer kind puts the address into what is signed (CAP-71), so a key that signs for several
  accounts cannot have its signature moved to another account's entry. The buyer's entries name
  the payer inside what is signed already, `transfer`'s `from` and `approve`'s `from`, so such a
  moved signature authorizes nothing.
- `stellar-xdr` has the type from 27.0, which needs Rust 1.84, and the oldest Rust is raised only
  in a minor version. The preimage could be built by hand, as the crate already reads the newer
  kind on the bytes, but nothing asks for it yet.

The crate signs the newer kind once a facilitator or the network stops taking the first, or once
the crate's oldest Rust reaches a `stellar-xdr` with the type.

## Versions

- Before 1.0 a minor version (0.1 to 0.2) may change the API, and a patch version (0.1.0 to
  0.1.1) does not: it fixes and adds. From 1.0 on, semantic versioning.
- The enums marked `#[non_exhaustive]` (`PaymentEvent`, `GateError` and the other errors) may gain
  a variant in a patch version.
- The oldest supported Rust, 1.81 (1.88 for the feature `actix`), is raised only in a minor
  version, and the changelog says so.
- The buyer-facing answers are held equal to one version of `@x402/express`, 2.34.0 for 0.1.
  Moving to a newer one changes what a buyer reads, so it comes in a minor version.
- `CHANGELOG.md` has what changed in each version.

## Develop

```bash
cd packages/sdk/rust
cargo fmt --all --check
# With axum (the default), with no feature, with the tower layer alone, with signing or actix
# alone, and with every feature.
for features in "" "--no-default-features" "--no-default-features --features tower" \
  "--no-default-features --features signing" "--no-default-features --features actix" \
  "--all-features"; do
  cargo clippy --all-targets $features -- -D warnings && cargo test $features || exit 1
done
# A payment on testnet through the public facilitator, for a seller on axum, on hyper and on
# actix-web (new friendbot accounts, 0.0001 XLM each), with a testnet API key:
X402_API_KEY=x402_... cargo test --all-features --test testnet a_rust_buyer -- --ignored --nocapture
# An `upto` payment settled by a facilitator on this machine (the test's doc says how to start
# one), with a key of that facilitator:
FACILITATOR_URL=http://127.0.0.1:4022 X402_API_KEY=x402_... \
  cargo test --all-features --test testnet an_upto_payment_is_settled_for_what_the_route_used \
  -- --ignored --exact --nocapture
```

The oldest supported Rust is 1.81, with the versions in `Cargo.lock`, for every feature but
`actix` ([1.88](#on-actix-web)). Newer versions of several
dependencies (`idna_adapter`, `stellar-strkey` 1.0) need 1.82 to 1.87. A seller on 1.81 sets
`rust-version = "1.81"` in its own `Cargo.toml`, resolves its `Cargo.lock` with cargo 1.84 or
newer, which then picks versions that fit it:

```bash
CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo update
```

and builds with 1.81. Cargo 1.81 does not read that setting, and without `rust-version` the
resolver aims at the cargo it runs on.

## Release

A release is one step: push the tag `rust-v<version>` for the commit of `develop` to release.

```bash
git tag rust-v0.1.0 origin/develop && git push origin rust-v0.1.0
```

`.github/workflows/release-rust-crate.yml` then checks that the tagged commit is on `develop`,
that the tag names the version in `Cargo.toml` and that `CHANGELOG.md` has it, lints and tests
every feature set as CI does (the build on Rust 1.81 included), and publishes the crate to
crates.io. A tag on any other commit publishes nothing. docs.rs builds the documentation from the published crate, with every feature.

Before the tag, in a pull request like any change: the new `version` in `Cargo.toml` (and
`Cargo.lock`, which `cargo check` updates), and the version's entry in `CHANGELOG.md`. CI runs
`cargo publish --dry-run` on every push, which packages the crate and builds the package without
uploading it, so a crate that cannot be published does not reach `develop`.

Once, before the first release: the crates.io account that owns `stellar-x402` makes an API token
and puts it in the repository's `crates-io` environment as `CARGO_REGISTRY_TOKEN`.
