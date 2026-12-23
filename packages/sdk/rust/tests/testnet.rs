//! Payments on testnet, run by hand: a Rust buyer pays a Rust seller on each web framework the
//! crate has an integration for, and the facilitator settles each on chain.
//!
//! ```bash
//! X402_API_KEY=x402_... cargo test --all-features --test testnet a_rust_buyer -- --ignored --nocapture
//! ```
//!
//! Both accounts are new and funded by friendbot, and the price is 0.0001 XLM through its token
//! contract: testnet USDC comes only from Circle's faucet. `FACILITATOR_URL` names another
//! facilitator than our public testnet one, and `X402_API_KEY` is that facilitator's API key.
//!
//! `an_upto_payment_is_settled_for_what_the_route_used` pays with `upto` through a facilitator
//! on this machine; its doc says how to start one.
//!
//! Two other tests are steps of scripts in task 0140's `live/` directory:
//! `upto-self-managed.mjs` settles an `upto` payment on testnet with the amount this crate
//! signed, and `upto-verify-local.mjs` has a seller's gate ask a local facilitator's `/verify`.
// With `signing` alone there is no seller to pay.
#![cfg(all(feature = "signing", any(feature = "tower", feature = "actix")))]

mod support;

use std::io::Read;

#[cfg(feature = "axum")]
use axum::{routing::get, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use stellar_strkey::{ed25519, Strkey};
use stellar_x402::{Buyer, Facilitator, Network, PaidRoute, PaymentGate, Price, Signer};

/// Testnet's XLM as a SEP-41 token.
const XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/// A new account with testnet XLM from friendbot.
async fn funded() -> Signer {
    let mut seed = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut random| random.read_exact(&mut seed))
        .expect("a source of random bytes");
    let secret = Strkey::PrivateKeyEd25519(ed25519::PrivateKey(seed)).to_string();
    let signer = Signer::from_secret(secret.as_str()).unwrap();
    let url = format!("https://friendbot.stellar.org/?addr={}", signer.address());
    let funded = reqwest::get(url).await.expect("friendbot answers");
    assert!(
        funded.status().is_success(),
        "friendbot: {}",
        funded.status()
    );
    signer
}

/// A Rust buyer pays 0.0001 XLM for `GET /weather` on the seller `serve` starts behind `paid`,
/// and the facilitator settles it on chain.
async fn a_rust_buyer_pays<F>(framework: &str, serve: impl FnOnce(PaidRoute) -> F)
where
    F: std::future::Future<Output = String>,
{
    let url = std::env::var("FACILITATOR_URL")
        .unwrap_or_else(|_| "https://x402-facilitator.sorobanscan.com".to_owned());
    let mut facilitator = Facilitator::new(&url).unwrap();
    if let Ok(key) = std::env::var("X402_API_KEY") {
        facilitator = facilitator.with_api_key(key);
    }
    let (buyer, seller) = (funded().await, funded().await);
    println!("{framework}: buyer {}", buyer.address());
    println!("{framework}: payTo {}", seller.address());

    let gate = PaymentGate::connect(facilitator)
        .await
        .unwrap()
        .on_event(|event| println!("event {event:?}"));
    let paid = gate
        .charge(
            Network::Testnet,
            seller.address(),
            Price::token(XLM, 1000).unwrap(),
        )
        .unwrap();
    let url = format!("{}/weather", serve(paid).await);

    let unpaid = reqwest::get(&url).await.unwrap();
    assert_eq!(unpaid.status(), 402);
    let required = unpaid.headers()["payment-required"].to_str().unwrap();
    let payment = Buyer::new(buyer).pay(required).await.expect("a payment");
    let paid = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", payment)
        .send()
        .await
        .unwrap();

    let status = paid.status();
    let settled = paid.headers().get("payment-response").map(|header| {
        let json = STANDARD.decode(header.as_bytes()).unwrap();
        serde_json::from_slice::<Value>(&json).unwrap()
    });
    let body = paid.text().await.unwrap();
    println!("{framework}: status {status}, body {body}");
    assert_eq!(status, 200);
    assert_eq!(body, "14 °C");
    let settled = settled.expect("a PAYMENT-RESPONSE");
    assert_eq!(settled["success"], true);
    let hash = settled["transaction"].as_str().unwrap();
    assert_eq!(hash.len(), 64);
    println!("{framework}: transaction https://stellar.expert/explorer/testnet/tx/{hash}");
}

#[cfg(feature = "axum")]
#[tokio::test]
#[ignore = "pays on testnet; run by hand with --ignored"]
async fn a_rust_buyer_pays_a_seller_on_axum() {
    a_rust_buyer_pays("axum", |paid| async move {
        let app = Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    })
    .await;
}

/// The tower layer with no router, served by hyper as `examples/weather_hyper.rs` serves it.
#[cfg(feature = "tower")]
#[tokio::test]
#[ignore = "pays on testnet; run by hand with --ignored"]
async fn a_rust_buyer_pays_a_seller_on_hyper() {
    use http_body_util::Full;
    use hyper::body::{Bytes, Incoming};
    use tower::Layer;

    a_rust_buyer_pays("hyper", |paid| async move {
        let weather = tower::service_fn(|_: http::Request<Incoming>| async {
            Ok::<_, std::convert::Infallible>(http::Response::new(Full::<Bytes>::from("14 °C")))
        });
        let service = hyper_util::service::TowerToHyperService::new(paid.layer(weather));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (io, service) = (hyper_util::rt::TokioIo::new(stream), service.clone());
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new().serve_connection(io, service),
                );
            }
        });
        url
    })
    .await;
}

#[cfg(feature = "actix")]
#[tokio::test]
#[ignore = "pays on testnet; run by hand with --ignored"]
async fn a_rust_buyer_pays_a_seller_on_actix() {
    use actix_web::{web, App, HttpServer};

    a_rust_buyer_pays("actix-web", |paid| async move {
        let server = HttpServer::new(move || {
            App::new().route(
                "/weather",
                web::get().to(|| async { "14 °C" }).wrap(paid.clone()),
            )
        })
        .workers(1)
        .disable_signals()
        .bind("127.0.0.1:0")
        .unwrap();
        let url = format!("http://{}", server.addrs()[0]);
        tokio::spawn(server.run());
        url
    })
    .await;
}

/// Prints the receiver authorization a seller's gate sends to `/settle` for the `upto` payment
/// in `UPTO_AUTHORIZATION` (the buyer's signed entry), signed with `UPTO_AUTHORIZER_SECRET`, for
/// `UPTO_USED` base units of at most `UPTO_MAX` of testnet XLM paid to `UPTO_PAY_TO`. The
/// facilitator is a local stand-in that keeps what it is sent: ours does not settle `upto` yet.
#[cfg(feature = "axum")]
#[tokio::test]
#[ignore = "a step of live/upto-self-managed.mjs; run by that script"]
async fn a_seller_signs_the_amount_of_an_upto_payment_made_on_testnet() {
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("set {name}"));
    let fake = support::FakeFacilitator::start().await;
    fake.supported_replies(support::Reply::json(
        200,
        serde_json::json!({ "kinds": [
            { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet" }
        ] }),
    ));
    fake.settles_the_amount();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let paid = gate
        .charge_up_to_signed(
            Network::Testnet,
            var("UPTO_PAY_TO"),
            Price::token(XLM, var("UPTO_MAX").parse().unwrap()).unwrap(),
            Signer::from_secret(&var("UPTO_AUTHORIZER_SECRET")).unwrap(),
        )
        .unwrap();
    let used: u128 = var("UPTO_USED").parse().unwrap();
    let route = move || async move { (stellar_x402::SettlementOverrides::base_units(used), "ok") };
    let app = Router::new().route("/metered", get(route).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/metered", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let unpaid = reqwest::get(&url).await.unwrap();
    let required = STANDARD.decode(unpaid.headers()["payment-required"].as_bytes());
    let required: Value = serde_json::from_slice(&required.unwrap()).unwrap();
    let payment = serde_json::json!({
        "x402Version": 2,
        "accepted": required["accepts"][0],
        "payload": { "authorization": var("UPTO_AUTHORIZATION") }
    });
    let paid = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", support::header_of(&payment))
        .send()
        .await
        .unwrap();

    assert_eq!(paid.status(), 200);
    let settle = fake.seen().pop().unwrap();
    assert_eq!(settle.path, "/settle");
    println!("terms={}", required["accepts"][0]);
    println!(
        "receiverAuthorization={}",
        settle.body["paymentPayload"]["payload"]["receiverAuthorization"]
            .as_str()
            .unwrap()
    );
}

/// A seller's gate asks a local facilitator, started with `UPTO_VERIFY=true`, about the `upto`
/// payment in `UPTO_AUTHORIZATION` (the buyer's signed entry), and prints what `/verify` and
/// `/settle` answered. With `UPTO_AUTHORIZER_SECRET` the seller signs each amount itself;
/// without it the facilitator at `FACILITATOR_ADDRESS` does. The gate sends `UPTO_API_KEY`, a key
/// of that facilitator (`pnpm keys issue`): it takes no payment without one (task 0194), and a
/// facilitator-delegated one only for the payTo that key's owner linked (`pnpm keys link`, task
/// 0015).
///
/// The gate talks to a stand-in that lists `upto` at `/supported` and passes `/verify` and
/// `/settle` on to `FACILITATOR_URL` as they came ([`stand_in`]).
#[cfg(feature = "axum")]
#[tokio::test]
#[ignore = "a step of live/upto-verify-local.mjs; needs a local facilitator"]
async fn a_local_facilitator_verifies_the_upto_payment_a_gate_sends() {
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("set {name}"));
    let authorizer = std::env::var("UPTO_AUTHORIZER_SECRET").ok();
    let kind = match &authorizer {
        Some(_) => serde_json::json!({}),
        None => serde_json::json!({ "receiverAuthorizer": var("FACILITATOR_ADDRESS") }),
    };
    let (stand_in_url, answers) = stand_in(kind).await;

    let facilitator = Facilitator::new(&stand_in_url)
        .unwrap()
        .with_api_key(var("UPTO_API_KEY"));
    let gate = PaymentGate::connect(facilitator).await.unwrap();
    let max = Price::token(XLM, var("UPTO_MAX").parse().unwrap()).unwrap();
    let paid = match authorizer {
        Some(secret) => gate.charge_up_to_signed(
            Network::Testnet,
            var("UPTO_PAY_TO"),
            max,
            Signer::from_secret(&secret).unwrap(),
        ),
        None => gate.charge_up_to(Network::Testnet, var("UPTO_PAY_TO"), max),
    }
    .unwrap();
    let used: u128 = var("UPTO_USED").parse().unwrap();
    let route = move || async move { (stellar_x402::SettlementOverrides::base_units(used), "ok") };
    let app = Router::new().route("/metered", get(route).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/metered", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let unpaid = reqwest::get(&url).await.unwrap();
    let required = STANDARD.decode(unpaid.headers()["payment-required"].as_bytes());
    let required: Value = serde_json::from_slice(&required.unwrap()).unwrap();
    let payment = serde_json::json!({
        "x402Version": 2,
        "accepted": required["accepts"][0],
        "payload": { "authorization": var("UPTO_AUTHORIZATION") }
    });
    let paid = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", support::header_of(&payment))
        .send()
        .await
        .unwrap();

    println!("terms={}", required["accepts"][0]);
    println!("status={}", paid.status().as_u16());
    let answers = answers.lock().unwrap().clone();
    for (path, answer) in &answers {
        println!("{path}={answer}");
    }
    let verify = answers.iter().find(|(path, _)| *path == "verify");
    let verify = &verify.expect("the gate asked /verify").1;
    assert_eq!(verify["isValid"], true, "/verify: {verify}");
    // What `/settle` answered is printed above and not judged here: this test is the gate's
    // `/verify`. `an_upto_payment_is_settled_for_what_the_route_used` judges a settlement.
    assert!(
        answers.iter().any(|(path, _)| *path == "settle"),
        "the gate asked /settle"
    );
}

/// What [`stand_in`] was answered by the facilitator behind it, in order: the path and the body.
#[cfg(feature = "axum")]
type Answers = std::sync::Arc<std::sync::Mutex<Vec<(&'static str, Value)>>>;

/// A stand-in for the facilitator at `FACILITATOR_URL`, on a local port: its `/supported` lists
/// `upto` on testnet with `extra`, and it passes `/verify` and `/settle` on to that facilitator as
/// they came and answers what it answered. Our facilitator verifies and settles `upto` before it
/// lists it, and a gate does not start a route its facilitator does not list (decision 10 of task
/// 0140), so the listing is the one part not the facilitator's own.
#[cfg(feature = "axum")]
async fn stand_in(extra: Value) -> (String, Answers) {
    use axum::{
        extract::State,
        http::{header::AUTHORIZATION, HeaderMap, StatusCode},
        routing::post,
        Json,
    };

    async fn pass_on(
        path: &'static str,
        answers: Answers,
        headers: HeaderMap,
        body: Value,
    ) -> (StatusCode, Json<Value>) {
        let facilitator = std::env::var("FACILITATOR_URL").expect("set FACILITATOR_URL");
        let url = format!("{}/{path}", facilitator.trim_end_matches('/'));
        let mut answer = reqwest::Client::new().post(url).json(&body);
        // The seller's API key: the facilitator takes no payment without one.
        if let Some(key) = headers.get(AUTHORIZATION) {
            answer = answer.header(AUTHORIZATION.as_str(), key.as_bytes());
        }
        let answer = answer.send().await.expect("the local facilitator answers");
        let status = StatusCode::from_u16(answer.status().as_u16()).unwrap();
        let body: Value = answer.json().await.expect("a JSON answer");
        answers.lock().unwrap().push((path, body.clone()));
        (status, Json(body))
    }

    let supported = serde_json::json!({ "kinds": [
        { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet", "extra": extra }
    ] });
    let answers = Answers::default();
    let stand_in = Router::new()
        .route("/supported", get(move || async move { Json(supported) }))
        .route(
            "/verify",
            post(
                |State(answers): State<Answers>, headers: HeaderMap, Json(body): Json<Value>| {
                    pass_on("verify", answers, headers, body)
                },
            ),
        )
        .route(
            "/settle",
            post(
                |State(answers): State<Answers>, headers: HeaderMap, Json(body): Json<Value>| {
                    pass_on("settle", answers, headers, body)
                },
            ),
        )
        .with_state(answers.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, stand_in).await.unwrap() });
    (url, answers)
}

#[cfg(feature = "axum")]
/// An account's XLM in stroops, as Horizon has it once it has seen a change from `unless`: the
/// balance is read again for up to 30 s while it still says `unless`, and then it panics.
async fn stroops(account: &str, unless: Option<u128>) -> u128 {
    let url = format!("https://horizon-testnet.stellar.org/accounts/{account}");
    for _ in 0..15 {
        let page: Value = reqwest::get(&url).await.unwrap().json().await.unwrap();
        let balances = page["balances"].as_array().expect("the account's balances");
        let native = balances
            .iter()
            .find(|b| b["asset_type"] == "native")
            .unwrap();
        // "10000.0000000": XLM with 7 decimals, read as text.
        let (whole, fraction) = native["balance"].as_str().unwrap().split_once('.').unwrap();
        let read = format!("{whole}{fraction:0<7}").parse().unwrap();
        if unless != Some(read) {
            return read;
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
    panic!("Horizon still shows the old balance of {account} after 30 s");
}

/// A Rust buyer pays an `upto` route of a Rust seller, and our facilitator settles on testnet the
/// amount the route used (task 0186): at most 0.0001 XLM authorized, 0.000025 used. The buyer's
/// balance falls by that amount and the seller's rises by it, and the transaction is printed.
///
/// The seller signs each amount with its own key, the scheme's self-managed mode, the key of its
/// payTo account; the facilitator is a local one started with `UPTO_VERIFY=true`, at
/// `FACILITATOR_URL`, behind a [`stand_in`] that lists `upto` for it:
///
/// ```bash
/// docker compose up -d                          # at the repo root: PostgreSQL on 15432
/// pnpm install && pnpm build                    # at the repo root
/// cd apps/facilitator
/// export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:15432/postgres
/// pnpm exec tsx src/migrate.ts
/// pnpm exec tsx \
///   ../../lore/1-tasks/archive/0140_FEATURE_rust-seller-crate-part-2/live/local-facilitator.mjs
/// # in another shell, in apps/facilitator and with the same DATABASE_URL: prints a key
/// pnpm exec tsx src/keys.ts issue upto-test
/// # with that key and the FACILITATOR_URL the facilitator printed:
/// cd ../../packages/sdk/rust
/// FACILITATOR_URL=http://127.0.0.1:4022 X402_API_KEY=x402_... cargo test --all-features --test testnet \
///   an_upto_payment_is_settled_for_what_the_route_used -- --ignored --exact --nocapture
/// ```
#[cfg(feature = "axum")]
#[tokio::test]
#[ignore = "pays on testnet through a local facilitator; run by hand with --ignored"]
async fn an_upto_payment_is_settled_for_what_the_route_used() {
    use stellar_x402::{Scheme, SettlementOverrides};

    const MAX: u128 = 1000;
    const USED: u128 = 250;
    let (buyer, seller) = (funded().await, funded().await);
    println!("upto: buyer {}", buyer.address());
    println!("upto: payTo and receiver authorizer {}", seller.address());

    let (facilitator, answers) = stand_in(serde_json::json!({})).await;
    let key = std::env::var("X402_API_KEY").expect("set X402_API_KEY: the facilitator's API key");
    let facilitator = Facilitator::new(&facilitator).unwrap().with_api_key(key);
    let gate = PaymentGate::connect(facilitator)
        .await
        .unwrap()
        .on_event(|event| println!("event {event:?}"));
    let max = || Price::token(XLM, MAX).unwrap();
    let paid = gate
        .charge_up_to_signed(Network::Testnet, seller.address(), max(), seller.clone())
        .unwrap();
    let route = || async { (SettlementOverrides::base_units(USED), "14 °C") };
    let app = Router::new().route("/weather", get(route).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/weather", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let before = (
        stroops(buyer.address(), None).await,
        stroops(seller.address(), None).await,
    );

    let unpaid = reqwest::get(&url).await.unwrap();
    assert_eq!(unpaid.status(), 402);
    let required = unpaid.headers()["payment-required"].to_str().unwrap();
    let buyer = Buyer::new(buyer).accept_up_to(max());
    let offer = buyer.offer(required).unwrap();
    assert_eq!((offer.scheme, offer.amount), (Scheme::Upto, MAX));
    let payment = buyer.pay(required).await.expect("a payment");
    let paid = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", payment)
        .send()
        .await
        .unwrap();

    let status = paid.status();
    let settled = paid.headers().get("payment-response").map(|header| {
        let json = STANDARD.decode(header.as_bytes()).unwrap();
        serde_json::from_slice::<Value>(&json).unwrap()
    });
    let body = paid.text().await.unwrap();
    for (path, answer) in answers.lock().unwrap().iter() {
        println!("upto: {path} {answer}");
    }
    println!("upto: status {status}, body {body}");
    assert_eq!(status, 200);
    let settled = settled.expect("a PAYMENT-RESPONSE");
    assert_eq!(settled["success"], true, "{settled}");
    assert_eq!(settled["amount"], USED.to_string(), "{settled}");
    let hash = settled["transaction"].as_str().unwrap();
    assert_eq!(hash.len(), 64);
    let after = (
        stroops(buyer.address(), Some(before.0)).await,
        stroops(seller.address(), Some(before.1)).await,
    );
    println!(
        "upto: {}",
        serde_json::json!({
            "network": "stellar:testnet",
            "token": XLM,
            "buyer": buyer.address(),
            "payTo": seller.address(),
            "max": MAX.to_string(),
            "settled": settled["amount"],
            "transaction": hash,
            "balances": { "before": [before.0, before.1], "after": [after.0, after.1] },
        })
    );
    println!("upto: transaction https://stellar.expert/explorer/testnet/tx/{hash}");
    let moved = (before.0.checked_sub(after.0), after.1.checked_sub(before.1));
    assert_eq!(
        moved,
        (Some(USED), Some(USED)),
        "buyer's and payTo's balances"
    );
}
