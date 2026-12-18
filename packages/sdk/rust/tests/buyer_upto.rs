//! A buyer's `upto` payment, against the client entry our facilitator checks: the one
//! `clientInvocation` (`apps/facilitator/src/settlement/verify-upto.ts`) builds and
//! `@stellar/stellar-sdk`'s `authorizeEntry` signs from the same input, made by
//! `apps/facilitator/test/rust-upto-fixture.ts`. And which terms a buyer pays, and which it
//! refuses.
#![cfg(all(feature = "axum", feature = "signing"))]

mod support;

use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use stellar_strkey::{ed25519, Strkey};
use stellar_x402::axum::PaymentGate;
use stellar_x402::{
    Buyer, BuyerError, Facilitator, Network, Offer, Price, Scheme, SettlementOverrides, Signer,
    SigningError,
};
use stellar_xdr::curr::{
    Limits, ReadXdr, ScVal, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanCredentials,
};
use support::{fixture, header_of, FakeFacilitator, Reply, PAY_TO};

const USDC: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

fn facilitators() -> Value {
    fixture("upto-client-facilitator.json")
}

/// The signer whose secret seed is these 64 hex digits.
fn signer(seed: &Value) -> Signer {
    let hex = seed.as_str().unwrap();
    let mut bytes = [0u8; 32];
    for (byte, pair) in bytes.iter_mut().zip(hex.as_bytes().chunks(2)) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap();
    }
    let secret = Strkey::PrivateKeyEd25519(ed25519::PrivateKey(bytes)).to_string();
    Signer::from_secret(secret.as_str()).unwrap()
}

fn decoded(header: &str) -> Value {
    serde_json::from_slice(&STANDARD.decode(header).unwrap()).unwrap()
}

/// A Soroban RPC on a local port that answers `getLatestLedger` and `getLedgerEntries` and keeps
/// every call it gets.
#[derive(Clone)]
struct FakeRpc {
    url: String,
    latest: Value,
    entries: Value,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

async fn rpc(latest: &Value, entries: &Value) -> FakeRpc {
    async fn answer(State(rpc): State<FakeRpc>, Json(call): Json<Value>) -> Json<Value> {
        let method = call["method"].as_str().unwrap().to_owned();
        let result = match method.as_str() {
            "getLatestLedger" => rpc.latest.clone(),
            "getLedgerEntries" => rpc.entries.clone(),
            _ => Value::Null,
        };
        rpc.calls
            .lock()
            .unwrap()
            .push((method, call["params"].clone()));
        Json(json!({ "jsonrpc": "2.0", "id": call["id"], "result": result }))
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rpc = FakeRpc {
        url: format!("http://{}", listener.local_addr().unwrap()),
        latest: latest.clone(),
        entries: entries.clone(),
        calls: Arc::default(),
    };
    let app = Router::new()
        .route("/", post(answer))
        .with_state(rpc.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    rpc
}

impl FakeRpc {
    fn methods(&self) -> Vec<String> {
        let calls = self.calls.lock().unwrap();
        calls.iter().map(|(method, _)| method.clone()).collect()
    }
}

/// The fixture's buyer, reading `rpc`, drawing what `case` drew, and accepting `case`'s maximum.
fn buyer(case: &Value, rpc: &FakeRpc) -> Buyer {
    let terms = &case["required"]["accepts"][0];
    let max = terms["amount"].as_str().unwrap().parse().unwrap();
    let nonce = case["draws"]["nonce"].as_str().unwrap().parse().unwrap();
    let hex = case["draws"]["paymentId"].as_str().unwrap();
    let mut payment_id = [0u8; 32];
    for (byte, pair) in payment_id.iter_mut().zip(hex.as_bytes().chunks(2)) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap();
    }
    Buyer::new(signer(&facilitators()["seed"]))
        .rpc_url(&rpc.url)
        .drawn(nonce, payment_id)
        .accept_up_to(Price::token(terms["asset"].as_str().unwrap(), max).unwrap())
}

async fn rpc_of(case: &Value) -> FakeRpc {
    rpc(
        &case["rpc"]["getLatestLedger"],
        &case["rpc"]["getLedgerEntries"],
    )
    .await
}

#[tokio::test]
async fn a_buyer_signs_the_upto_entry_our_facilitator_builds() {
    let facilitators = facilitators();
    let cases = facilitators["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 3);

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let rpc = rpc_of(case).await;
        let buyer = buyer(case, &rpc);
        assert_eq!(buyer.address(), facilitators["buyer"]);

        let payment = buyer.pay(&header_of(&case["required"])).await.unwrap();

        // The entry byte for byte, the terms it was made for, and the 402's resource echoed.
        let payment = decoded(&payment);
        assert_eq!(
            payment,
            json!({
                "x402Version": 2,
                "accepted": case["required"]["accepts"][0],
                "resource": case["required"]["resource"],
                "payload": { "authorization": case["authorization"] }
            }),
            "{name}"
        );
        // Two reads, nothing simulated: the latest ledger, and the close time by the key the
        // facilitator's own reader asks for.
        assert_eq!(rpc.methods(), ["getLatestLedger", "getLedgerEntries"]);
        let calls = rpc.calls.lock().unwrap().clone();
        assert_eq!(calls[1].1, case["asked"]["getLedgerEntries"], "{name}");
    }
}

#[tokio::test]
async fn each_payment_draws_its_own_nonce_and_payment_id() {
    let case = &facilitators()["cases"][0];
    let rpc = rpc_of(case).await;
    let buyer = Buyer::new(signer(&facilitators()["seed"]))
        .rpc_url(&rpc.url)
        .accept_up_to(Price::usdc("0.001").unwrap());
    let required = header_of(&case["required"]);

    let mut drawn = Vec::new();
    for _ in 0..2 {
        let payment = decoded(&buyer.pay(&required).await.unwrap());
        let raw = STANDARD.decode(payment["payload"]["authorization"].as_str().unwrap());
        let entry = SorobanAuthorizationEntry::from_xdr(raw.unwrap(), Limits::none()).unwrap();
        let SorobanCredentials::Address(credentials) = &entry.credentials else {
            panic!("the first kind of address credentials");
        };
        let SorobanAuthorizedFunction::ContractFn(call) = &entry.root_invocation.function else {
            panic!("a contract call");
        };
        let ScVal::Bytes(payment_id) = &call.args[4] else {
            panic!("the payment ID's bytes");
        };
        assert_eq!(payment_id.len(), 32);
        drawn.push((credentials.nonce, payment_id.to_vec()));
    }

    assert_ne!(drawn[0].0, drawn[1].0);
    assert_ne!(drawn[0].1, drawn[1].1);
}

/// `upto` terms in `asset` for at most `max`, as the fixture's first case offers them.
fn upto(asset: &str, max: &str) -> Value {
    let mut terms = facilitators()["cases"][0]["required"]["accepts"][0].clone();
    terms["asset"] = json!(asset);
    terms["amount"] = json!(max);
    terms
}

/// The same terms as `exact` asks them.
fn exact(amount: &str) -> Value {
    json!({
        "scheme": "exact",
        "network": "stellar:testnet",
        "amount": amount,
        "asset": USDC,
        "payTo": PAY_TO,
        "maxTimeoutSeconds": 300,
        "extra": { "areFeesSponsored": true }
    })
}

fn offering(accepts: Value) -> String {
    let mut required = facilitators()["cases"][0]["required"].clone();
    required["accepts"] = accepts;
    header_of(&required)
}

/// A buyer that asks nothing of the network: its RPC is a closed port.
fn offline() -> Buyer {
    Buyer::new(signer(&facilitators()["seed"])).rpc_url("http://127.0.0.1:9")
}

#[tokio::test]
async fn a_buyer_given_no_limit_pays_no_upto_terms() {
    let only = offering(json!([upto(USDC, "10000")]));

    let error = offline().pay(&only).await.unwrap_err();
    assert!(matches!(error, BuyerError::NoTerms), "{error:?}");
    let error = Offer::from_header(&only).unwrap_err();
    assert!(matches!(error, BuyerError::NoTerms), "{error:?}");
    let error = offline().offer(&only).unwrap_err();
    assert!(matches!(error, BuyerError::NoTerms), "{error:?}");

    // `Offer::from_header` reads as a buyer given no limit, whatever the 402 offers after.
    let both = offering(json!([upto(USDC, "10000"), exact("500")]));
    let offer = Offer::from_header(&both).unwrap();
    assert_eq!((offer.scheme, offer.amount), (Scheme::Exact, 500));
}

#[test]
fn a_buyer_pays_upto_terms_within_its_limit_in_their_token() {
    let usdc = |amount| Price::token(USDC, amount).unwrap();
    let buyer = |limit: Price| offline().accept_up_to(limit);
    let header = offering(json!([upto(USDC, "10000")]));

    let offer = buyer(usdc(10_000)).offer(&header).unwrap();
    assert_eq!(offer.scheme, Scheme::Upto);
    assert_eq!(offer.amount, 10_000);
    assert_eq!(offer.asset, USDC);
    assert_eq!(offer.network, Network::Testnet);
    // `Price::usdc` is the network's USDC.
    let offer = buyer(Price::usdc("0.001").unwrap()).offer(&header).unwrap();
    assert_eq!(offer.scheme, Scheme::Upto);

    for (limit, why) in [
        (usdc(9_999), "below the maximum"),
        (Price::usdc("0.0009").unwrap(), "below the maximum in USDC"),
    ] {
        let error = buyer(limit).offer(&header).unwrap_err();
        assert!(
            matches!(
                &error,
                BuyerError::AboveLimit { asset, maximum: 10_000, limit: 9_000..=9_999 }
                    if asset == USDC
            ),
            "{why}: {error:?}"
        );
    }
    // A limit in another token is no limit in this one: the terms are a scheme it does not pay.
    let xlm = Price::token(
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        1 << 40,
    );
    let error = buyer(xlm.unwrap()).offer(&header).unwrap_err();
    assert!(matches!(error, BuyerError::NoTerms), "{error:?}");

    // For one token the later limit counts, either way.
    let offer = buyer(usdc(1)).accept_up_to(usdc(10_000)).offer(&header);
    assert_eq!(offer.unwrap().scheme, Scheme::Upto);
    let error = buyer(usdc(10_000)).accept_up_to(usdc(1)).offer(&header);
    assert!(matches!(error, Err(BuyerError::AboveLimit { .. })));
}

#[test]
fn the_seller_s_order_chooses_between_exact_and_upto() {
    let buyer = offline().accept_up_to(Price::token(USDC, 10_000).unwrap());
    let chosen = |accepts: Value| {
        let offer = buyer.offer(&offering(accepts)).unwrap();
        (offer.scheme, offer.amount)
    };

    assert_eq!(
        chosen(json!([exact("500"), upto(USDC, "10000")])),
        (Scheme::Exact, 500)
    );
    assert_eq!(
        chosen(json!([upto(USDC, "10000"), exact("500")])),
        (Scheme::Upto, 10_000)
    );
    // An `upto` above the limit is passed over for a later entry, as any entry it cannot pay.
    assert_eq!(
        chosen(json!([upto(USDC, "10001"), exact("500")])),
        (Scheme::Exact, 500)
    );
    assert_eq!(
        chosen(json!([upto(USDC, "10001"), upto(USDC, "9000")])),
        (Scheme::Upto, 9_000)
    );
}

#[tokio::test]
async fn upto_terms_a_buyer_cannot_pay_are_refused_before_the_network_is_asked() {
    let case = &facilitators()["cases"][0];
    let rpc = rpc_of(case).await;
    let buyer = Buyer::new(signer(&facilitators()["seed"]))
        .rpc_url(&rpc.url)
        .accept_up_to(Price::token(USDC, 10_000).unwrap());
    let with = |change: fn(&mut Value)| {
        let mut terms = upto(USDC, "10000");
        change(&mut terms);
        offering(json!([terms]))
    };

    for (unpayable, why) in [
        (
            with(|terms| terms["extra"] = json!({ "areFeesSponsored": true })),
            "receiverAuthorizer",
        ),
        (
            with(|terms| terms["extra"]["areFeesSponsored"] = json!(false)),
            "areFeesSponsored",
        ),
        (
            with(|terms| terms["network"] = json!("stellar:pubnet")),
            "UptoProxy",
        ),
        (with(|terms| terms["amount"] = json!("0")), "positive"),
    ] {
        let error = buyer.pay(&unpayable).await.unwrap_err();
        assert!(
            matches!(&error, BuyerError::Terms(text) if text.contains(why)),
            "{why}: {error:?}"
        );
    }
    let muxed = with(|terms| {
        terms["extra"]["receiverAuthorizer"] =
            json!("MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4")
    });
    let error = buyer.pay(&muxed).await.unwrap_err();
    assert!(
        matches!(error, BuyerError::Signing(SigningError::Muxed)),
        "{error:?}"
    );
    let nobody = with(|terms| terms["extra"]["receiverAuthorizer"] = json!("not an account"));
    let error = buyer.pay(&nobody).await.unwrap_err();
    assert!(
        matches!(error, BuyerError::Signing(SigningError::Address(_))),
        "{error:?}"
    );
    assert!(rpc.methods().is_empty());
}

#[tokio::test]
async fn nothing_is_signed_without_the_ledger_and_its_close_time() {
    let case = &facilitators()["cases"][0];
    let latest = &case["rpc"]["getLatestLedger"];
    let entries = &case["rpc"]["getLedgerEntries"];
    let mut timeless = latest.clone();
    timeless.as_object_mut().unwrap().remove("closeTime");
    let mut zero = entries.clone();
    // The setting's two numbers and a close time of 0 ms.
    zero["entries"][0]["xdr"] = json!(STANDARD.encode([0, 0, 0, 8, 0, 0, 0, 16, 0, 0, 0, 0]));
    let mut other = entries.clone();
    // Another setting: the contract's maximum size, a number like the close time.
    other["entries"][0]["xdr"] = json!(STANDARD.encode([0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 1, 0]));

    for (latest, entries, method) in [
        (&timeless, entries, "getLatestLedger"),
        (
            latest,
            &json!({ "entries": [], "latestLedger": 1 }),
            "getLedgerEntries",
        ),
        (latest, &zero, "getLedgerEntries"),
        (latest, &other, "getLedgerEntries"),
    ] {
        let rpc = rpc(latest, entries).await;
        let error = buyer(case, &rpc)
            .pay(&header_of(&case["required"]))
            .await
            .unwrap_err();
        assert!(
            matches!(&error, BuyerError::Rpc { method: failed, .. } if *failed == method),
            "{method}: {error:?}"
        );
    }
}

/// A close time the RPC answers as a number, not as the string it sends: the same entry.
#[tokio::test]
async fn a_close_time_written_as_a_number_is_read_too() {
    let case = &facilitators()["cases"][0];
    let mut latest = case["rpc"]["getLatestLedger"].clone();
    latest["closeTime"] = json!(1_800_000_000u64);
    let rpc = rpc(&latest, &case["rpc"]["getLedgerEntries"]).await;

    let payment = buyer(case, &rpc).pay(&header_of(&case["required"])).await;

    let payment = decoded(&payment.unwrap());
    assert_eq!(payment["payload"]["authorization"], case["authorization"]);
}

#[tokio::test]
async fn a_window_is_signed_only_when_a_facilitator_can_settle_in_it() {
    let case = &facilitators()["cases"][0];
    let rpc = rpc_of(case).await;
    let paid = |seconds: u64| {
        let mut required = case["required"].clone();
        required["accepts"][0]["maxTimeoutSeconds"] = json!(seconds);
        let buyer = buyer(case, &rpc);
        async move { buyer.pay(&header_of(&required)).await }
    };

    // 17,280 ledgers of 5 s, the contract's cap, and a second more.
    assert!(paid(86_400).await.is_ok());
    let error = paid(86_401).await.unwrap_err();
    assert!(
        matches!(&error, BuyerError::Terms(text) if text.contains("17280")),
        "{error:?}"
    );
    // The window ends 10 s early, and a facilitator two ledgers of 5 s ahead of the buyer's RPC
    // still wants two ledgers left in it: 10 + 10 + 10 s.
    assert!(paid(31).await.is_ok());
    for seconds in [30, 21, 20, 10, 1] {
        let error = paid(seconds).await.unwrap_err();
        assert!(
            matches!(&error, BuyerError::Terms(text) if text.contains("too short")),
            "{seconds}: {error:?}"
        );
    }
}

/// The buyer's payment through the crate's own gate, in the self-managed mode: the seller reads
/// the entry, finds it for its terms, and signs the amount the route used.
#[tokio::test]
async fn the_buyers_upto_payment_passes_the_crates_own_gate() {
    let case = &facilitators()["cases"][0];
    let rpc = rpc_of(case).await;
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(
        200,
        json!({ "kinds": [{ "x402Version": 2, "scheme": "upto", "network": "stellar:testnet" }] }),
    ));
    fake.settles_the_amount();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let authorizer = signer(&json!("03".repeat(32)));
    let paid = gate
        .charge_up_to_signed(
            Network::Testnet,
            PAY_TO,
            Price::usdc("0.001").unwrap(),
            authorizer,
        )
        .unwrap();
    let route = || async { (SettlementOverrides::base_units(1250), "ok") };
    let app = Router::new().route("/metered", get(route).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/metered", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let unpaid = reqwest::get(&url).await.unwrap();
    let required = unpaid.headers()["payment-required"].to_str().unwrap();
    let buyer = Buyer::new(signer(&facilitators()["seed"]))
        .rpc_url(&rpc.url)
        .accept_up_to(Price::usdc("0.001").unwrap());
    let payment = buyer.pay(required).await.unwrap();
    let response = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", &payment)
        .send()
        .await
        .unwrap();

    assert_eq!(response.status(), 200);
    let settled = decoded(response.headers()["payment-response"].to_str().unwrap());
    assert_eq!(settled["amount"], "1250");
    let settle = fake.seen().pop().unwrap();
    assert_eq!(settle.path, "/settle");
    let payload = &settle.body["paymentPayload"]["payload"];
    assert_eq!(
        payload["authorization"],
        decoded(&payment)["payload"]["authorization"]
    );
    assert!(payload["receiverAuthorization"].is_string(), "{payload}");
}
