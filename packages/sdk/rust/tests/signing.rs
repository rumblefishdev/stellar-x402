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
    After, Answered, Asked, Before, Buyer, BuyerError, Facilitator, GateError, Network, Offer,
    Price, SettlementOverrides, Signer, SigningError,
};
use stellar_xdr::curr::{
    AccountId, Asset, ContractExecutable, ContractIdPreimage, CreateContractArgs, Hash,
    Int128Parts, InvokeContractArgs, Limits, PublicKey, ReadXdr, ScAddress, ScVal,
    SorobanAuthorizationEntry, SorobanAuthorizedFunction, Uint256, WriteXdr,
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

/// The first simulation's answer with its entry in another account's name.
fn another_account(upstream: &Value) -> Value {
    let mut simulation = simulations(upstream)[0].clone();
    let entry = simulation["results"][0]["auth"][0].as_str().unwrap();
    let mut raw = STANDARD.decode(entry).unwrap();
    // The kind of credentials, of address and of key, four bytes each, and then the key.
    raw[12] ^= 1;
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

    for lying in [
        another_amount(&upstream),
        another_account(&upstream),
        two,
        none,
    ] {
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
async fn a_simulation_that_asks_for_a_restore_first_is_not_signed() {
    let upstream = fixture("exact-client-upstream.json");
    // The first simulation as it came, and an archived entry to restore before it can run.
    let mut archived = simulations(&upstream)[0].clone();
    archived["restorePreamble"] =
        json!({ "minResourceFee": "100", "transactionData": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    let network = network(&upstream["rpc"]["getLatestLedger"], vec![archived], None).await;

    let error = buyer(&upstream, &network)
        .pay(&header_of(&upstream["required"]))
        .await
        .unwrap_err();

    assert!(
        matches!(&error, BuyerError::Simulation(text) if text.contains("restored first")),
        "{error:?}"
    );
    // Nothing was signed: the signed transaction is what the second simulation gets.
    assert_eq!(network.simulated.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_simulation_without_its_transaction_data_is_not_signed() {
    let upstream = fixture("exact-client-upstream.json");
    for data in [json!("AAAA"), json!("not base64"), Value::Null] {
        let mut short = simulations(&upstream)[0].clone();
        short["transactionData"] = data.clone();
        let network = network(&upstream["rpc"]["getLatestLedger"], vec![short], None).await;

        let error = buyer(&upstream, &network)
            .pay(&header_of(&upstream["required"]))
            .await
            .unwrap_err();

        assert!(
            matches!(
                &error,
                BuyerError::Rpc {
                    method: "simulateTransaction",
                    ..
                }
            ),
            "{data}: {error:?}"
        );
        assert_eq!(network.simulated.lock().unwrap().len(), 1);
    }
}

/// Ledgers that all closed in one second give no pace to divide by.
#[tokio::test]
async fn ledgers_that_closed_at_one_time_are_read_as_a_horizon_that_does_not_say() {
    let upstream = fixture("exact-client-upstream.json");
    let case = &upstream["cases"][0];
    assert_eq!(case["horizon"], "fails");
    let closed = json!({ "closed_at": "2027-01-15T08:00:00Z" });
    let ledgers = json!({ "_embedded": { "records": [closed, closed] } });
    let network = network(
        &upstream["rpc"]["getLatestLedger"],
        simulations(&upstream),
        Some(ledgers),
    )
    .await;

    let payment = buyer(&upstream, &network)
        .pay(&header_of(&upstream["required"]))
        .await
        .unwrap();

    assert_eq!(decoded(&payment), case["payment"]);
}

/// What `pay` signs for can be read first, without a key and without the network.
#[test]
fn an_offer_is_the_terms_the_buyer_would_pay() {
    let upstream = fixture("exact-client-upstream.json");
    let good = &upstream["required"]["accepts"][0];

    let offer = Offer::from_header(&header_of(&upstream["required"])).unwrap();

    assert_eq!(offer.network, Network::Testnet);
    assert_eq!(offer.asset, good["asset"].as_str().unwrap());
    assert_eq!(offer.pay_to, good["payTo"].as_str().unwrap());
    assert_eq!(offer.amount, 10_000);
    assert_eq!(offer.max_timeout_seconds, 300);

    // The same choice among several as `pay` makes: the first entry it can read.
    let mut dear = good.clone();
    dear["amount"] = json!("99999999999");
    let mut unpaid_fee = good.clone();
    unpaid_fee["extra"] = json!({ "areFeesSponsored": false });
    let mut required = upstream["required"].clone();
    required["accepts"] = json!([unpaid_fee, dear, good]);
    let offer = Offer::from_header(&header_of(&required)).unwrap();
    assert_eq!(offer.amount, 99_999_999_999);

    // And the same refusals.
    required["accepts"] = json!([unpaid_fee]);
    let error = Offer::from_header(&header_of(&required)).unwrap_err();
    assert!(matches!(error, BuyerError::Terms(_)), "{error:?}");
    let error = Offer::from_header("not base64").unwrap_err();
    assert!(matches!(error, BuyerError::NotTerms), "{error:?}");
}

#[tokio::test]
async fn terms_the_buyer_cannot_read_are_passed_over_for_later_ones() {
    let upstream = fixture("exact-client-upstream.json");
    let case = &upstream["cases"][0];
    let ledgers = upstream["horizon"]
        .get(case["horizon"].as_str().unwrap())
        .cloned();
    let network = network(
        &upstream["rpc"]["getLatestLedger"],
        simulations(&upstream),
        ledgers,
    )
    .await;
    let good = upstream["required"]["accepts"][0].clone();
    let mut unpaid_fee = good.clone();
    unpaid_fee["extra"] = json!({ "areFeesSponsored": false });
    let mut no_amount = good.clone();
    no_amount["amount"] = json!("0");
    // An account the crate's XDR cannot name in a contract call.
    let mut muxed = good.clone();
    muxed["payTo"] = json!("MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4");
    let mut required = upstream["required"].clone();
    required["accepts"] = json!([unpaid_fee, no_amount, muxed, good]);

    let payment = buyer(&upstream, &network)
        .pay(&header_of(&required))
        .await
        .unwrap();

    // The payment upstream's client signs for the third entry alone.
    assert_eq!(decoded(&payment), case["payment"]);

    // With none left to read, the first entry's refusal is the one told.
    required["accepts"] = json!([unpaid_fee, no_amount]);
    let error = buyer(&upstream, &network)
        .pay(&header_of(&required))
        .await
        .unwrap_err();
    assert!(
        matches!(&error, BuyerError::Terms(why) if why.contains("areFeesSponsored")),
        "{error:?}"
    );
}

/// A buyer given an `upto` limit pays `exact` terms as one given none: `upto` terms above the
/// limit before them are passed over, and the payment is upstream's.
#[tokio::test]
async fn an_upto_limit_leaves_the_exact_payment_as_it_was() {
    let upstream = fixture("exact-client-upstream.json");
    let case = &upstream["cases"][0];
    let ledgers = upstream["horizon"]
        .get(case["horizon"].as_str().unwrap())
        .cloned();
    let network = network(
        &upstream["rpc"]["getLatestLedger"],
        simulations(&upstream),
        ledgers,
    )
    .await;
    let good = upstream["required"]["accepts"][0].clone();
    let mut upto = good.clone();
    upto["scheme"] = json!("upto");
    upto["amount"] = json!("10001");
    upto["extra"]["receiverAuthorizer"] = json!(PAY_TO);
    let mut required = upstream["required"].clone();
    required["accepts"] = json!([upto, good]);

    let buyer = buyer(&upstream, &network).accept_up_to(Price::usdc("0.001").unwrap());
    let payment = buyer.pay(&header_of(&required)).await.unwrap();

    assert_eq!(decoded(&payment), case["payment"]);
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
        with(|terms| terms["amount"] = json!("+5")),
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
    let nobody = with(|terms| terms["payTo"] = json!("not an account"));
    let error = buyer.pay(&nobody).await.unwrap_err();
    assert!(
        matches!(error, BuyerError::Signing(SigningError::Address(_))),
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

/// A facilitator that lists `upto` on both networks, with or without a receiver authorizer of
/// its own.
async fn facilitator(extra: Value) -> FakeFacilitator {
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(
        200,
        json!({ "kinds": [
            { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet", "extra": extra },
            { "x402Version": 2, "scheme": "upto", "network": "stellar:pubnet", "extra": extra }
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
    seller_on(Network::Testnet, upstream, fake).await
}

async fn seller_on(network: Network, upstream: &Value, fake: FakeFacilitator) -> Seller {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap()
        .on_event(move |event| seen.lock().unwrap().push(format!("{event:?}")));
    let paid = gate
        .charge_up_to_signed(
            network,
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

/// The fixture's buyer entry with `change` made to it, as a payment's payload.
fn changed(upstream: &Value, change: impl FnOnce(&mut SorobanAuthorizationEntry)) -> Value {
    let authorization = upstream["payments"][0]["authorization"].as_str().unwrap();
    let raw = STANDARD.decode(authorization).unwrap();
    let mut entry = SorobanAuthorizationEntry::from_xdr(&raw, Limits::none()).unwrap();
    change(&mut entry);
    json!({ "authorization": STANDARD.encode(entry.to_xdr(Limits::none()).unwrap()) })
}

/// The call an entry's root authorizes.
fn call(entry: &mut SorobanAuthorizationEntry) -> &mut InvokeContractArgs {
    let SorobanAuthorizedFunction::ContractFn(call) = &mut entry.root_invocation.function else {
        panic!("the fixture's entry authorizes a contract call");
    };
    call
}

/// Changes the arguments of `call`.
fn args(call: &mut InvokeContractArgs, change: impl FnOnce(&mut Vec<ScVal>)) {
    let mut args = call.args.to_vec();
    change(&mut args);
    call.args = args.try_into().unwrap();
}

/// Changes the `approve` under an entry's root.
fn approve(entry: &mut SorobanAuthorizationEntry, change: impl FnOnce(&mut InvokeContractArgs)) {
    let mut under = entry.root_invocation.sub_invocations.to_vec();
    let SorobanAuthorizedFunction::ContractFn(approve) = &mut under[0].function else {
        panic!("the fixture's entry approves an allowance");
    };
    change(approve);
    entry.root_invocation.sub_invocations = under.try_into().unwrap();
}

fn address(strkey: &str) -> ScAddress {
    match Strkey::from_string(strkey).unwrap() {
        Strkey::PublicKeyEd25519(key) => {
            ScAddress::Account(AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(key.0))))
        }
        Strkey::Contract(contract) => ScAddress::Contract(Hash(contract.0)),
        other => panic!("{other:?} is no account or contract"),
    }
}

/// Testnet's XLM as a token contract: a token, and not the terms'.
const XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/// The seller's facilitator found each of these valid, as one that checks less than ours might:
/// the seller signs for none of them, by the rule a facilitator's `/verify` follows.
#[tokio::test]
async fn a_seller_signs_for_no_entry_but_the_one_its_terms_ask_for() {
    let upstream = fixture("receiver-authorization-upstream.json");
    const CONTRACT: &str = "invalid_upto_stellar_payload_wrong_contract";
    const MISMATCH: &str = "invalid_upto_stellar_payload_auth_mismatch";
    // Another account and another contract than any the terms name.
    let other = "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP";
    let usdc = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
    let amount = |value: i128| {
        ScVal::I128(Int128Parts {
            hi: (value >> 64) as i64,
            lo: value as u64,
        })
    };
    type Change = Box<dyn FnOnce(&mut SorobanAuthorizationEntry)>;
    let root = |index: usize, value: ScVal| -> Change {
        Box::new(move |entry| args(call(entry), |args| args[index] = value))
    };
    let allowance = |index: usize, value: ScVal| -> Change {
        Box::new(move |entry| approve(entry, |approve| args(approve, |args| args[index] = value)))
    };
    let cases: Vec<(&str, &str, Change)> = vec![
        (
            "another function",
            CONTRACT,
            Box::new(|entry| call(entry).function_name = "settle".try_into().unwrap()),
        ),
        (
            "another contract",
            CONTRACT,
            Box::new(|entry| call(entry).contract_address = address(usdc)),
        ),
        (
            "no function of a contract",
            CONTRACT,
            Box::new(|entry| {
                entry.root_invocation.function =
                    SorobanAuthorizedFunction::CreateContractHostFn(CreateContractArgs {
                        contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
                        executable: ContractExecutable::StellarAsset,
                    });
            }),
        ),
        (
            "an argument less",
            MISMATCH,
            Box::new(|entry| args(call(entry), |args| drop(args.pop()))),
        ),
        (
            "an argument more",
            MISMATCH,
            Box::new(|entry| args(call(entry), |args| args.push(ScVal::U32(1)))),
        ),
        (
            "another token",
            MISMATCH,
            root(0, ScVal::Address(address(other))),
        ),
        // Another token in every place, so the entry agrees with itself and not with the terms.
        (
            "another token throughout",
            MISMATCH,
            Box::new(|entry| {
                args(call(entry), |args| args[0] = ScVal::Address(address(XLM)));
                approve(entry, |approve| approve.contract_address = address(XLM));
            }),
        ),
        (
            "a call under the approve",
            MISMATCH,
            Box::new(|entry| {
                let mut under = entry.root_invocation.sub_invocations.to_vec();
                under[0].sub_invocations = vec![under[0].clone()].try_into().unwrap();
                entry.root_invocation.sub_invocations = under.try_into().unwrap();
            }),
        ),
        (
            "another receiver",
            MISMATCH,
            root(1, ScVal::Address(address(other))),
        ),
        (
            "another receiver authorizer",
            MISMATCH,
            root(2, ScVal::Address(address(other))),
        ),
        ("another maximum", MISMATCH, root(3, amount(10_001))),
        (
            "no approve",
            MISMATCH,
            Box::new(|entry| entry.root_invocation.sub_invocations = Default::default()),
        ),
        (
            "two approves",
            MISMATCH,
            Box::new(|entry| {
                let mut under = entry.root_invocation.sub_invocations.to_vec();
                under.push(under[0].clone());
                entry.root_invocation.sub_invocations = under.try_into().unwrap();
            }),
        ),
        (
            "another function under it",
            MISMATCH,
            Box::new(|entry| {
                approve(entry, |approve| {
                    approve.function_name = "transfer".try_into().unwrap()
                })
            }),
        ),
        (
            "an approve of another token",
            MISMATCH,
            Box::new(|entry| approve(entry, |approve| approve.contract_address = address(other))),
        ),
        (
            "an approve from another account",
            MISMATCH,
            allowance(0, ScVal::Address(address(other))),
        ),
        (
            "an approve to another spender",
            MISMATCH,
            allowance(1, ScVal::Address(address(other))),
        ),
        (
            "an approve of another amount",
            MISMATCH,
            allowance(2, amount(9_999)),
        ),
        (
            "an expiration that is no ledger",
            MISMATCH,
            allowance(3, ScVal::U64(1_000_000)),
        ),
        (
            "an approve with an argument more",
            MISMATCH,
            Box::new(|entry| {
                approve(entry, |approve| {
                    args(approve, |args| args.push(ScVal::U32(1)))
                })
            }),
        ),
    ];
    for (name, reason, change) in cases {
        let seller = seller(&upstream, facilitator(json!({})).await).await;

        let response = seller.pay(changed(&upstream, change), None).await;

        assert_eq!(response.status(), 402, "{name}");
        let required = decoded(response.headers()["payment-required"].to_str().unwrap());
        assert_eq!(required["error"], reason, "{name}");
        // Nothing was served, and nothing settled.
        assert_eq!(seller.fake.paths(), ["/supported", "/verify"], "{name}");
        let events = seller.events.lock().unwrap().clone();
        assert_eq!(events.len(), 1, "{name}: {events:?}");
        assert!(
            events[0].starts_with("AuthorizationUnread("),
            "{name}: {events:?}"
        );
    }
    // The entry as it is, through the same helper: signed for.
    let seller = seller(&upstream, facilitator(json!({})).await).await;
    let response = seller.pay(changed(&upstream, |_| {}), None).await;
    assert_eq!(response.status(), 200);
}

/// The spec names a canonical UptoProxy for testnet alone, so on pubnet the seller signs for
/// whichever contract the buyer's entry calls; the rest of the rule holds there too.
#[tokio::test]
async fn where_the_spec_names_no_proxy_any_contract_is_signed_for() {
    let upstream = fixture("receiver-authorization-upstream.json");
    const PUBNET_USDC: &str = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
    // The fixture's entry for pubnet's USDC, through `proxy`.
    let through = |proxy: &'static str, token: &'static str| {
        changed(&upstream, move |entry| {
            call(entry).contract_address = address(proxy);
            args(call(entry), |args| args[0] = ScVal::Address(address(token)));
            approve(entry, |approve| {
                approve.contract_address = address(token);
                args(approve, |args| args[1] = ScVal::Address(address(proxy)));
            });
        })
    };

    let seller = seller_on(Network::Pubnet, &upstream, facilitator(json!({})).await).await;
    let response = seller.pay(through(XLM, PUBNET_USDC), Some("250")).await;
    assert_eq!(response.status(), 200);
    let settled = seller.sent("/settle");
    assert_eq!(settled[0]["paymentRequirements"]["amount"], "250");
    assert!(settled[0]["paymentPayload"]["payload"]["receiverAuthorization"].is_string());

    // Another token than the terms' is refused there as anywhere.
    let seller = seller_on(Network::Pubnet, &upstream, facilitator(json!({})).await).await;
    let response = seller.pay(through(XLM, XLM), None).await;
    assert_eq!(response.status(), 402);
    let required = decoded(response.headers()["payment-required"].to_str().unwrap());
    assert_eq!(
        required["error"],
        "invalid_upto_stellar_payload_auth_mismatch"
    );
    assert_eq!(seller.fake.paths(), ["/supported", "/verify"]);
}

/// The gate's own integrations call `before` and `after` on one route. By hand the two can be
/// different routes: a payment the signing route's `before` never read is not signed for.
#[tokio::test]
async fn a_payment_another_routes_before_verified_is_not_signed_for_after_it() {
    fn asked(payment: Option<&str>) -> Asked<'_> {
        Asked {
            method: "GET",
            target: "/metered",
            payment_signature: payment,
            ..Asked::default()
        }
    }
    let upstream = fixture("receiver-authorization-upstream.json");
    let fake = facilitator(json!({
        "areFeesSponsored": true,
        "receiverAuthorizer": "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP"
    }))
    .await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let price = || Price::usdc("0.001").unwrap();
    let delegated = gate
        .charge_up_to(Network::Testnet, PAY_TO, price())
        .unwrap();
    let signed = gate
        .charge_up_to_signed(
            Network::Testnet,
            PAY_TO,
            price(),
            signer(&upstream["authorizerSeed"]),
        )
        .unwrap();
    let header = |answer: &stellar_x402::Answer, name: &str| {
        let found = answer.headers.iter().find(|(header, _)| *header == name);
        decoded(&found.unwrap().1)
    };

    let Before::Answer(unpaid) = delegated.before(&asked(None)).await else {
        panic!("a request without a payment gets the terms");
    };
    let terms = header(&unpaid, "PAYMENT-REQUIRED")["accepts"][0].clone();
    let payment = header_of(&json!({ "x402Version": 2, "accepted": terms, "payload": {} }));
    let Before::Run(verified) = delegated.before(&asked(Some(&payment))).await else {
        panic!("the facilitator finds the payment valid");
    };
    let answered = Answered {
        status: 200,
        cache_control: None,
        settlement_overrides: None,
    };
    let After::Answer(answer) = signed.after(verified, &answered).await else {
        panic!("nothing is signed for a payment the route did not read");
    };

    assert_eq!(answer.status, 402);
    assert_eq!(
        header(&answer, "PAYMENT-RESPONSE")["errorReason"],
        "invalid_upto_stellar_payload_receiver_authorization"
    );
    assert_eq!(fake.paths(), ["/supported", "/verify"]);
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
