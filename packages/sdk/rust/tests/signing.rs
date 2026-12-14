//! What the crate signs, against what upstream signs from the same input: a buyer's `exact`
//! payment (`@x402/stellar` 2.34.0's client), and a seller's receiver authorization for an
//! `upto` settlement (`@stellar/stellar-sdk`'s `authorizeEntry`).
#![cfg(all(feature = "axum", feature = "signing"))]

mod support;

use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use stellar_strkey::{ed25519, Strkey};
use stellar_x402::axum::PaymentGate;
use stellar_x402::{
    Buyer, BuyerError, Facilitator, GateError, Network, Price, SettlementOverrides, Signer,
    SigningError,
};
use support::{fixture, header_of, FakeFacilitator, Reply, PAY_TO};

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

/// A Soroban RPC and a Horizon on one local port, answering what upstream's client was answered
/// when the fixture was made.
#[derive(Clone)]
struct FakeNetwork {
    url: String,
    /// The simulations to answer, in order; then an error.
    simulations: Arc<Mutex<Vec<Value>>>,
    /// The transactions sent to be simulated.
    simulated: Arc<Mutex<Vec<Value>>>,
    latest: Value,
    /// Horizon's page of ledgers; `None` for a Horizon that fails.
    ledgers: Option<Value>,
}

async fn network(latest: &Value, simulations: Vec<Value>, ledgers: Option<Value>) -> FakeNetwork {
    async fn rpc(State(network): State<FakeNetwork>, Json(call): Json<Value>) -> Json<Value> {
        let result = match call["method"].as_str().unwrap() {
            "getLatestLedger" => network.latest.clone(),
            _ => {
                network
                    .simulated
                    .lock()
                    .unwrap()
                    .push(call["params"].clone());
                let mut left = network.simulations.lock().unwrap();
                match left.is_empty() {
                    true => json!({ "error": "no simulation left" }),
                    false => left.remove(0),
                }
            }
        };
        Json(json!({ "jsonrpc": "2.0", "id": call["id"], "result": result }))
    }
    async fn page(State(network): State<FakeNetwork>) -> axum::response::Response {
        match network.ledgers {
            Some(page) => Json(page).into_response(),
            None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let network = FakeNetwork {
        url: format!("http://{}", listener.local_addr().unwrap()),
        simulations: Arc::new(Mutex::new(simulations)),
        simulated: Arc::default(),
        latest: latest.clone(),
        ledgers,
    };
    let app = Router::new()
        .route("/", post(rpc))
        .route("/ledgers", get(page))
        .with_state(network.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    network
}

/// The buyer of the fixture `upstream`, reading `network`, with the clock where upstream's was.
fn buyer(upstream: &Value, network: &FakeNetwork) -> Buyer {
    Buyer::new(signer(&upstream["seed"]))
        .rpc_url(&network.url)
        .horizon_url(&network.url)
        .at(upstream["nowSeconds"].as_u64().unwrap())
}

fn simulations(upstream: &Value) -> Vec<Value> {
    upstream["rpc"]["simulateTransaction"]
        .as_array()
        .unwrap()
        .clone()
}

#[tokio::test]
async fn a_buyer_signs_the_payment_upstreams_client_signs() {
    let upstream = fixture("exact-client-upstream.json");
    let cases = upstream["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 4);

    for case in cases {
        let horizon = case["horizon"].as_str().unwrap();
        let ledgers = upstream["horizon"].get(horizon).cloned();
        let network = network(
            &upstream["rpc"]["getLatestLedger"],
            simulations(&upstream),
            ledgers,
        )
        .await;
        let buyer = buyer(&upstream, &network);
        assert_eq!(buyer.address(), upstream["buyer"]);

        let payment = buyer.pay(&header_of(&upstream["required"])).await.unwrap();

        // The whole payment: the envelope with the signed entry byte for byte, the terms it was
        // made for, and the 402's resource and extensions echoed.
        assert_eq!(decoded(&payment), case["payment"], "{horizon}");
        // And the two transactions it had simulated on the way.
        let simulated = network.simulated.lock().unwrap().clone();
        let sent = |calls: &[Value]| -> Vec<Value> {
            calls
                .iter()
                .map(|call| call["transaction"].clone())
                .collect()
        };
        assert_eq!(
            sent(&simulated),
            sent(case["simulated"].as_array().unwrap()),
            "{horizon}"
        );
        // The one thing asked otherwise than upstream asks: the kind of credentials to sign.
        for call in &simulated {
            assert_eq!(call["useUpgradedAuth"], false, "{horizon}");
        }
    }
}

#[tokio::test]
async fn the_buyers_payment_passes_the_crates_own_gate() {
    let upstream = fixture("exact-client-upstream.json");
    let network = network(
        &upstream["rpc"]["getLatestLedger"],
        simulations(&upstream),
        None,
    )
    .await;
    let fake = FakeFacilitator::start().await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let paid = gate
        .charge(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap();
    let app = Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/weather", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let unpaid = reqwest::get(&url).await.unwrap();
    let required = unpaid.headers()["payment-required"].to_str().unwrap();
    let payment = buyer(&upstream, &network).pay(required).await.unwrap();
    let response = reqwest::Client::new()
        .get(&url)
        .header("PAYMENT-SIGNATURE", payment)
        .send()
        .await
        .unwrap();

    assert_eq!(response.status(), 200);
    assert!(response.headers().contains_key("payment-response"));
    assert_eq!(fake.paths(), ["/supported", "/verify", "/settle"]);
}

/// The first simulation's answer with one byte of the amount in its entry changed: an RPC that
/// asks the buyer to sign for another amount than the terms'.
fn another_amount(upstream: &Value) -> Value {
    let mut simulation = simulations(upstream)[0].clone();
    let entry = simulation["results"][0]["auth"][0].as_str().unwrap();
    let mut raw = STANDARD.decode(entry).unwrap();
    // The entry ends with the amount's sixteen bytes and the count of calls under it.
    let last = raw.len() - 5;
    raw[last] ^= 1;
    simulation["results"][0]["auth"][0] = json!(STANDARD.encode(raw));
    simulation
}

#[tokio::test]
async fn a_buyer_signs_nothing_but_its_own_transfer() {
    let upstream = fixture("exact-client-upstream.json");
    let latest = &upstream["rpc"]["getLatestLedger"];
    let required = header_of(&upstream["required"]);
    let mut two = simulations(&upstream)[0].clone();
    let entry = two["results"][0]["auth"][0].clone();
    two["results"][0]["auth"] = json!([entry, entry]);
    let mut none = simulations(&upstream)[0].clone();
    none["results"][0]["auth"] = json!([]);
    // The source account's credentials: nothing for the buyer to sign.
    let mut sourced = simulations(&upstream)[0].clone();
    sourced["results"][0]["auth"] = json!(["AAAAAA=="]);

    // The newer kind of address credentials, which the buyer did not ask for.
    let mut newer = simulations(&upstream)[0].clone();
    let mut raw = STANDARD.decode(entry.as_str().unwrap()).unwrap();
    raw[3] = 2;
    newer["results"][0]["auth"] = json!([STANDARD.encode(raw)]);

    for lying in [another_amount(&upstream), two, none] {
        let network = network(latest, vec![lying], None).await;
        let error = buyer(&upstream, &network).pay(&required).await.unwrap_err();
        assert!(
            matches!(error, BuyerError::UnexpectedAuthorization),
            "{error:?}"
        );
        assert_eq!(network.simulated.lock().unwrap().len(), 1);
    }
    for other in [sourced, newer] {
        let network = network(latest, vec![other], None).await;
        let error = buyer(&upstream, &network).pay(&required).await.unwrap_err();
        assert!(
            matches!(error, BuyerError::Signing(SigningError::Credentials)),
            "{error:?}"
        );
    }
}

#[tokio::test]
async fn a_transfer_the_token_refuses_is_not_signed() {
    let upstream = fixture("exact-client-upstream.json");
    let refused = json!({ "error": "HostError: Error(Contract, #13)", "latestLedger": 1 });
    let network = network(&upstream["rpc"]["getLatestLedger"], vec![refused], None).await;

    let error = buyer(&upstream, &network)
        .pay(&header_of(&upstream["required"]))
        .await
        .unwrap_err();

    assert!(
        matches!(&error, BuyerError::Simulation(text) if text == "HostError: Error(Contract, #13)"),
        "{error:?}"
    );
}

#[tokio::test]
async fn terms_a_buyer_cannot_pay_are_refused_before_the_network_is_asked() {
    let upstream = fixture("exact-client-upstream.json");
    let network = network(&upstream["rpc"]["getLatestLedger"], Vec::new(), None).await;
    let buyer = buyer(&upstream, &network);
    let with = |change: fn(&mut Value)| {
        let mut required = upstream["required"].clone();
        change(&mut required["accepts"][0]);
        header_of(&required)
    };

    let error = buyer.pay("not base64").await.unwrap_err();
    assert!(matches!(error, BuyerError::NotTerms), "{error:?}");
    let error = buyer
        .pay(&header_of(&json!({ "x402Version": 1 })))
        .await
        .unwrap_err();
    assert!(matches!(error, BuyerError::NotTerms), "{error:?}");
    for other in [
        with(|terms| terms["scheme"] = json!("upto")),
        with(|terms| terms["network"] = json!("eip155:8453")),
    ] {
        let error = buyer.pay(&other).await.unwrap_err();
        assert!(matches!(error, BuyerError::NoTerms), "{error:?}");
    }
    for unpayable in [
        with(|terms| terms["amount"] = json!("0")),
        with(|terms| terms["amount"] = json!("-5")),
        with(|terms| terms["amount"] = json!(10000)),
        with(|terms| terms["asset"] = json!(PAY_TO)),
        with(|terms| terms["extra"] = json!({ "areFeesSponsored": false })),
        with(|terms| terms["extra"] = json!({})),
        with(|terms| terms["maxTimeoutSeconds"] = json!(0)),
    ] {
        let error = buyer.pay(&unpayable).await.unwrap_err();
        assert!(matches!(error, BuyerError::Terms(_)), "{error:?}");
    }
    // A muxed account cannot be named in a contract call by the crate's XDR.
    let muxed = with(|terms| {
        terms["payTo"] =
            json!("MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4")
    });
    let error = buyer.pay(&muxed).await.unwrap_err();
    assert!(
        matches!(error, BuyerError::Signing(SigningError::Muxed)),
        "{error:?}"
    );
    assert!(network.simulated.lock().unwrap().is_empty());

    // Pubnet has no public RPC to fall back on.
    let pubnet = with(|terms| terms["network"] = json!("stellar:pubnet"));
    let error = Buyer::new(signer(&upstream["seed"]))
        .pay(&pubnet)
        .await
        .unwrap_err();
    assert!(
        matches!(error, BuyerError::NoRpc(Network::Pubnet)),
        "{error:?}"
    );
}

#[test]
fn a_secret_key_is_read_and_never_shown() {
    let signer = signer(&json!("01".repeat(32)));
    assert_eq!(
        signer.address(),
        "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR"
    );
    let shown = format!("{signer:?}");
    assert!(
        shown.contains(signer.address()) && !shown.contains("key"),
        "{shown}"
    );

    for not_a_secret in ["", "S", signer.address(), "not a key"] {
        let error = Signer::from_secret(not_a_secret).unwrap_err();
        assert_eq!(error, SigningError::Secret);
        assert_eq!(
            error.to_string(),
            "the secret key is not a Stellar secret seed (S…)"
        );
    }
}

// ---- A seller that authorizes each `upto` amount with its own key ------------------------------

/// A facilitator that lists `upto` on testnet, with or without a receiver authorizer of its own.
async fn facilitator(extra: Value) -> FakeFacilitator {
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(
        200,
        json!({ "kinds": [
            { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet", "extra": extra }
        ] }),
    ));
    fake.settles_the_amount();
    fake
}

struct Seller {
    url: String,
    fake: FakeFacilitator,
    events: Arc<Mutex<Vec<String>>>,
}

/// A seller whose route `GET /metered` is priced up to 0.001 USDC and signed for by the
/// fixture's authorizer; the route says it used `?used=` base units when asked to.
async fn seller(upstream: &Value, fake: FakeFacilitator) -> Seller {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap()
        .on_event(move |event| seen.lock().unwrap().push(format!("{event:?}")));
    let paid = gate
        .charge_up_to_signed(
            Network::Testnet,
            PAY_TO,
            Price::usdc("0.001").unwrap(),
            signer(&upstream["authorizerSeed"]),
        )
        .unwrap();
    let route = |axum::extract::RawQuery(query): axum::extract::RawQuery| async move {
        let used = query.and_then(|query| query.strip_prefix("used=")?.parse().ok());
        (used.map(SettlementOverrides::base_units), "ok")
    };
    let app = Router::new().route("/metered", get(route).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/metered", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Seller { url, fake, events }
}

impl Seller {
    async fn terms(&self) -> Value {
        let unpaid = reqwest::get(&self.url).await.unwrap();
        decoded(unpaid.headers()["payment-required"].to_str().unwrap())["accepts"][0].clone()
    }

    /// Pays with `payload` as the scheme's part of the payment; `used` is what the route says.
    async fn pay(&self, payload: Value, used: Option<&str>) -> reqwest::Response {
        let payment =
            json!({ "x402Version": 2, "accepted": self.terms().await, "payload": payload });
        let url = match used {
            Some(used) => format!("{}?used={used}", self.url),
            None => self.url.clone(),
        };
        reqwest::Client::new()
            .get(url)
            .header("PAYMENT-SIGNATURE", header_of(&payment))
            .send()
            .await
            .unwrap()
    }

    fn sent(&self, route: &str) -> Vec<Value> {
        let seen = self.fake.seen().into_iter();
        seen.filter(|seen| seen.path == route)
            .map(|seen| seen.body)
            .collect()
    }
}

#[tokio::test]
async fn a_seller_signs_each_amount_as_the_sdk_signs_it() {
    let upstream = fixture("receiver-authorization-upstream.json");
    // The facilitator names a key of its own too: the seller's is the one the terms carry.
    let fake = facilitator(json!({
        "areFeesSponsored": true,
        "receiverAuthorizer": "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP"
    }))
    .await;
    let seller = seller(&upstream, fake).await;

    let terms = seller.terms().await;
    assert_eq!(terms["scheme"], "upto");
    assert_eq!(terms["amount"], upstream["max"]);
    assert_eq!(terms["payTo"], upstream["payTo"]);
    assert_eq!(
        terms["extra"],
        json!({ "areFeesSponsored": true, "receiverAuthorizer": upstream["authorizer"] })
    );

    // A buyer may sign with either kind of address credentials; the seller signs the first.
    let payments = upstream["payments"].as_array().unwrap();
    assert_eq!(payments.len(), 2);
    for payment in payments {
        let (kind, authorization) = (&payment["credentials"], &payment["authorization"]);
        for settlement in payment["settlements"].as_array().unwrap() {
            let amount = settlement["amount"].as_str().unwrap();
            // The maximum is settled when the route says nothing.
            let used = (amount != upstream["max"]).then_some(amount);

            let response = seller
                .pay(json!({ "authorization": authorization }), used)
                .await;

            assert_eq!(response.status(), 200, "{kind} {amount}");
            let settled = decoded(response.headers()["payment-response"].to_str().unwrap());
            assert_eq!(settled["amount"], amount);
            // `/verify` gets the buyer's payment as it came; `/settle` the seller's signature
            // too.
            let verified = seller.sent("/verify").pop().unwrap();
            assert_eq!(
                verified["paymentPayload"]["payload"],
                json!({ "authorization": authorization }),
                "{kind} {amount}"
            );
            let sent = seller.sent("/settle").pop().unwrap();
            assert_eq!(sent["paymentRequirements"]["amount"], amount);
            assert_eq!(
                sent["paymentPayload"]["payload"],
                json!({
                    "authorization": authorization,
                    "receiverAuthorization": settlement["receiverAuthorization"]
                }),
                "{kind} {amount}"
            );
        }
    }
}

#[tokio::test]
async fn a_seller_that_cannot_sign_for_a_payment_refuses_it_before_it_serves() {
    let upstream = fixture("receiver-authorization-upstream.json");
    let authorization = upstream["payments"][0]["authorization"].as_str().unwrap();
    let raw = STANDARD.decode(authorization).unwrap();
    // The two kinds of credentials the scheme refuses: the source account's, which is the whole
    // of them, and credentials with delegates. And an entry cut short, and a kind there is not.
    let kind = |kind: u8| {
        let mut other = raw.clone();
        other[3] = kind;
        json!({ "authorization": STANDARD.encode(other) })
    };
    let cut = &raw[..raw.len() - 12];
    const MALFORMED: &str = "invalid_upto_stellar_payload_malformed";
    const CREDENTIALS: &str = "invalid_upto_stellar_payload_unsupported_credential_type";
    let cases = [
        (json!({}), MALFORMED),
        (json!({ "authorization": "not base64" }), MALFORMED),
        (json!({ "authorization": STANDARD.encode(cut) }), MALFORMED),
        (kind(4), MALFORMED),
        (json!({ "authorization": "AAAAAA==" }), CREDENTIALS),
        (kind(3), CREDENTIALS),
    ];
    for (payload, reason) in cases {
        let seller = seller(&upstream, facilitator(json!({})).await).await;

        let response = seller.pay(payload, None).await;

        assert_eq!(response.status(), 402, "{reason}");
        let required = decoded(response.headers()["payment-required"].to_str().unwrap());
        assert_eq!(required["error"], reason);
        assert_eq!(
            response.text().await.unwrap(),
            json!({ "error": reason }).to_string()
        );
        // The facilitator found it valid; nothing was served, and nothing settled.
        assert_eq!(seller.fake.paths(), ["/supported", "/verify"]);
        let events = seller.events.lock().unwrap().clone();
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(events[0].starts_with("AuthorizationUnread("), "{events:?}");
    }
}

#[tokio::test]
async fn a_seller_with_its_own_key_needs_the_scheme_listed_and_no_key_of_the_facilitators() {
    let upstream = fixture("receiver-authorization-upstream.json");
    let signed = |gate: &PaymentGate| {
        gate.charge_up_to_signed(
            Network::Testnet,
            PAY_TO,
            Price::usdc("0.001").unwrap(),
            signer(&upstream["authorizerSeed"]),
        )
    };
    // Listed without a receiver authorizer: the delegated route cannot start, the signed can.
    let fake = facilitator(json!({ "areFeesSponsored": true })).await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    assert!(signed(&gate).is_ok());
    let delegated = gate.charge_up_to(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap());
    assert!(matches!(
        delegated,
        Err(GateError::NoReceiverAuthorizer { .. })
    ));

    // Not listed at all, as on our facilitator today: neither starts.
    let fake = FakeFacilitator::start().await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let error = signed(&gate).err();
    assert!(
        matches!(error, Some(GateError::Unsupported { scheme: "upto", .. })),
        "{error:?}"
    );
}
