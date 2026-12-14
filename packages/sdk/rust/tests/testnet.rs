//! Payments on testnet, run by hand: a Rust buyer pays a Rust seller on each web framework the
//! crate has an integration for, and the facilitator settles each on chain.
//!
//! ```bash
//! cargo test --all-features --test testnet a_rust_buyer -- --ignored --nocapture
//! ```
//!
//! Both accounts are new and funded by friendbot, and the price is 0.0001 XLM through its token
//! contract: testnet USDC comes only from Circle's faucet. `FACILITATOR_URL` names another
//! facilitator than our public testnet one.
//!
//! The last test is one step of `upto-self-managed.mjs` in task 0140's `live/` directory, which
//! settles an `upto` payment on testnet with the amount this crate signed.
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
    let facilitator = std::env::var("FACILITATOR_URL")
        .unwrap_or_else(|_| "https://x402-facilitator.sorobanscan.com".to_owned());
    let (buyer, seller) = (funded().await, funded().await);
    println!("{framework}: buyer {}", buyer.address());
    println!("{framework}: payTo {}", seller.address());

    let gate = PaymentGate::connect(Facilitator::new(&facilitator).unwrap())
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
