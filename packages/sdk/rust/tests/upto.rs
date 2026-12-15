//! A route priced with `upto`: the terms it asks, and the amount it settles after the route
//! answered, against what `@x402/express` 2.34.0 does with the same answers.
#![cfg(feature = "axum")]

mod support;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::Query;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use stellar_x402::axum::{GateError, PaidRoute, PaymentGate};
use stellar_x402::{AddressError, Facilitator, Network, Price, PriceError, SettlementOverrides};
use support::{fixture, header_of, FakeFacilitator, Reply, PAY_TO};

/// Upstream's side of these tests: `@x402/express` 2.34.0 behind a facilitator that lists
/// `upto` with a receiver authorizer, and what it did with each `Settlement-Overrides` header a
/// route set. Upstream has no `upto` scheme for Stellar yet, so its `exact` one stood in under
/// that name; what is compared is the middleware's part, which reads no scheme.
fn upstream() -> Value {
    fixture("settlement-overrides-upstream.json")
}

/// A facilitator that lists `upto` as the fixture's did and settles the amount it is asked to.
async fn facilitator() -> FakeFacilitator {
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(200, upstream()["supported"].clone()));
    fake.settles_the_amount();
    fake
}

struct Seller {
    url: String,
    served: Arc<AtomicUsize>,
    events: Arc<Mutex<Vec<String>>>,
    fake: FakeFacilitator,
}

/// A seller with `GET /metered`, priced up to 0.001 USDC, and `GET /exact`, priced at it. Both
/// answer `{"ok":true}` with the status in `?status=`, and set `Settlement-Overrides` to
/// `?overrides=` when it is there, or to bytes that are no text for `?opaque`. `GET /typed` says what it used with the crate's own type.
async fn seller(fake: FakeFacilitator) -> Seller {
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    seller_behind(fake, gate).await
}

async fn seller_behind(fake: FakeFacilitator, gate: PaymentGate) -> Seller {
    let served = Arc::new(AtomicUsize::new(0));
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let gate = gate.on_event(move |event| seen.lock().unwrap().push(format!("{event:?}")));
    let price = || Price::usdc("0.001").unwrap();
    let metered = gate
        .charge_up_to(Network::Testnet, PAY_TO, price())
        .unwrap();
    let exact = gate.charge(Network::Testnet, PAY_TO, price()).unwrap();
    let count = served.clone();
    let route = move |Query(query): Query<HashMap<String, String>>| async move {
        count.fetch_add(1, Ordering::SeqCst);
        let mut headers = HeaderMap::new();
        if let Some(overrides) = query.get("overrides") {
            let value = HeaderValue::from_str(overrides).unwrap();
            headers.insert("settlement-overrides", value);
        }
        // A value that is no text: HTTP lets a header hold such bytes.
        if query.contains_key("opaque") {
            let value = HeaderValue::from_bytes(b"{\"amount\":\"1250\"}\xff").unwrap();
            headers.insert("settlement-overrides", value);
        }
        let status = query
            .get("status")
            .map_or(200, |status| status.parse().unwrap());
        (
            StatusCode::from_u16(status).unwrap(),
            headers,
            Json(json!({ "ok": true })),
        )
    };
    let typed = |Query(query): Query<HashMap<String, String>>| async move {
        let used = match query.get("usdc") {
            Some(decimal) => SettlementOverrides::usdc(decimal).unwrap(),
            None => SettlementOverrides::base_units(1250),
        };
        (used, Json(json!({ "ok": true })))
    };
    let app = Router::new()
        .route("/metered", get(route.clone()).route_layer(metered.clone()))
        .route("/exact", get(route).route_layer(exact))
        .route("/typed", get(typed).route_layer(metered));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Seller {
        url,
        served,
        events,
        fake,
    }
}

fn decoded(response: &reqwest::Response, header: &str) -> Option<Value> {
    let value = response.headers().get(header)?;
    Some(serde_json::from_slice(&STANDARD.decode(value.as_bytes()).unwrap()).unwrap())
}

impl Seller {
    async fn terms(&self, path: &str) -> Value {
        let unpaid = reqwest::get(format!("{}{path}", self.url)).await.unwrap();
        assert_eq!(unpaid.status(), 402);
        decoded(&unpaid, "payment-required").unwrap()["accepts"][0].clone()
    }

    /// Pays `path` as a buyer's client does, with the terms the 402 named; `query` is what the
    /// route is asked to answer.
    async fn pay(&self, path: &str, query: &[(&str, &str)]) -> reqwest::Response {
        let payment = json!({
            "x402Version": 2,
            "accepted": self.terms(path).await,
            "payload": { "authorization": "AAAA" }
        });
        reqwest::Client::new()
            .get(format!("{}{path}", self.url))
            .query(query)
            .header("PAYMENT-SIGNATURE", header_of(&payment))
            .send()
            .await
            .unwrap()
    }

    /// The bodies `/verify` and `/settle` got since the last call.
    fn sent(&self, route: &str) -> Vec<Value> {
        let seen = self.fake.seen();
        seen.into_iter()
            .filter(|seen| seen.path == route)
            .map(|seen| seen.body)
            .collect()
    }
}

#[tokio::test]
async fn a_route_priced_up_to_names_the_maximum_and_the_facilitators_receiver_authorizer() {
    let seller = seller(facilitator().await).await;

    let terms = seller.terms("/metered").await;

    assert_eq!(terms, upstream()["terms"]);
    assert_eq!(terms["scheme"], "upto");
    assert_eq!(terms["amount"], "10000");
    assert_eq!(
        terms["extra"],
        json!({
            "areFeesSponsored": true,
            "receiverAuthorizer": "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP"
        })
    );
}

/// The amounts upstream sends to `/settle` as the route wrote them, where JavaScript's `BigInt`
/// reads what is not plain digits. The crate refuses them before the facilitator is asked.
const READ_ONLY_BY_BIGINT: [&str; 5] = ["negative", "empty", "spaces", "leading-plus", "hex"];

#[tokio::test]
async fn what_a_route_asks_to_settle_is_settled_as_upstream_settles_it() {
    let upstream = upstream();
    let cases = upstream["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 29);

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let seller = seller(facilitator().await).await;
        let path = match case["scheme"].as_str().unwrap() {
            "upto" => "/metered",
            _ => "/exact",
        };
        let status = case["routeStatus"].to_string();
        let mut query = vec![("status", status.as_str())];
        if let Some(header) = case["header"].as_str() {
            query.push(("overrides", header));
        }

        let response = seller.pay(path, &query).await;

        let settles = seller.sent("/settle");
        let settled = settles
            .first()
            .map(|sent| &sent["paymentRequirements"]["amount"]);
        assert!(
            !response.headers().contains_key("settlement-overrides"),
            "{name}: the buyer got the route's word to the gate"
        );
        assert_eq!(seller.served.load(Ordering::SeqCst), 1, "{name}");
        // The buyer's payment and the terms it was verified against never change.
        let verified = &seller.sent("/verify")[0];
        assert_eq!(verified["paymentRequirements"]["amount"], "10000", "{name}");
        for sent in &settles {
            assert_eq!(sent["paymentPayload"], verified["paymentPayload"], "{name}");
            let mut terms = sent["paymentRequirements"].clone();
            terms["amount"] = json!("10000");
            assert_eq!(terms, verified["paymentRequirements"], "{name}");
        }

        if READ_ONLY_BY_BIGINT.contains(&name) {
            let raw: Value = serde_json::from_str(case["header"].as_str().unwrap()).unwrap();
            let reason = format!(
                "Cannot convert {} to a BigInt",
                raw["amount"].as_str().unwrap()
            );
            assert_eq!(response.status(), 402, "{name}");
            assert_eq!(settled, None, "{name}");
            let failed = decoded(&response, "payment-response").unwrap();
            assert_eq!(failed["success"], false, "{name}");
            assert_eq!(failed["errorReason"], reason.as_str(), "{name}");
            assert_eq!(
                seller.events.lock().unwrap().as_slice(),
                [format!("OverridesRefused({reason:?})")],
                "{name}"
            );
            continue;
        }
        assert_eq!(response.status().as_u16(), case["status"], "{name}");
        // A header that asks for no amount settles the maximum, as upstream's does, and the
        // seller alone is told: a route that meters did not mean it.
        let ignored = ["no-amount-field", "not-json", "json-string", "json-array"].contains(&name);
        let told: Vec<String> = seller.events.lock().unwrap().clone();
        let told: Vec<&String> = told
            .iter()
            .filter(|event| event.starts_with("OverridesIgnored("))
            .collect();
        match ignored {
            true => {
                let header = case["header"].as_str().unwrap();
                assert_eq!(told, [&format!("OverridesIgnored({header:?})")], "{name}");
                assert_eq!(case["settledAmount"], "10000", "{name}");
            }
            false => assert!(told.is_empty(), "{name}: {told:?}"),
        }
        assert_eq!(
            settled,
            case["settledAmount"]
                .as_str()
                .map(|_| &case["settledAmount"]),
            "{name}"
        );
        assert_eq!(
            decoded(&response, "payment-response").unwrap_or(Value::Null),
            case["paymentResponse"],
            "{name}"
        );
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            case["body"],
            "{name}"
        );
    }
}

#[tokio::test]
async fn a_route_says_what_it_used_with_the_crates_own_type() {
    let seller = seller(facilitator().await).await;

    let response = seller.pay("/typed", &[]).await;

    assert_eq!(response.status(), 200);
    assert!(!response.headers().contains_key("settlement-overrides"));
    assert_eq!(
        decoded(&response, "payment-response").unwrap()["amount"],
        "1250"
    );
    assert_eq!(
        seller.sent("/settle")[0]["paymentRequirements"]["amount"],
        "1250"
    );

    let response = seller.pay("/typed", &[("usdc", "0.0005")]).await;

    assert_eq!(
        decoded(&response, "payment-response").unwrap()["amount"],
        "5000"
    );

    // Nothing used: the facilitator is asked to settle nothing, and sends no transaction.
    let response = seller.pay("/typed", &[("usdc", "0")]).await;

    assert_eq!(response.status(), 200);
    let free = decoded(&response, "payment-response").unwrap();
    assert_eq!(free["amount"], "0");
    assert_eq!(free["transaction"], "");
}

#[tokio::test]
async fn a_settlement_overrides_header_that_is_no_text_settles_the_maximum_and_is_reported() {
    let seller = seller(facilitator().await).await;

    let response = seller.pay("/metered", &[("opaque", "")]).await;

    assert_eq!(response.status(), 200);
    assert!(!response.headers().contains_key("settlement-overrides"));
    assert_eq!(
        seller.sent("/settle")[0]["paymentRequirements"]["amount"],
        "10000"
    );
    let events = seller.events.lock().unwrap().clone();
    assert_eq!(
        events[0], "OverridesIgnored(\"{\\\"amount\\\":\\\"1250\\\"}\u{fffd}\")",
        "{events:?}"
    );
    assert_eq!(events.len(), 2, "{events:?}");
}

#[test]
fn an_amount_of_usdc_is_read_as_a_price_is_and_may_be_nothing() {
    let header = |decimal| SettlementOverrides::usdc(decimal).map(|used| used.to_header());

    assert_eq!(header("0.00025").unwrap(), r#"{"amount":"$0.00025"}"#);
    assert_eq!(header("12").unwrap(), r#"{"amount":"$12.0"}"#);
    assert_eq!(header("0").unwrap(), r#"{"amount":"$0.0"}"#);
    assert_eq!(header("0.00000001"), Err(PriceError::TooManyDecimals));
    for text in ["", ".5", "5.", "-1", "1e3", "$1", " 1"] {
        assert_eq!(header(text), Err(PriceError::NotANumber), "{text:?}");
    }
    assert_eq!(
        SettlementOverrides::base_units(0).to_header(),
        r#"{"amount":"0"}"#
    );
}

#[tokio::test]
async fn dollars_are_refused_for_a_token_whose_decimals_the_crate_does_not_know() {
    let fake = facilitator().await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    // Testnet's XLM contract: a token, but not the network's USDC.
    let xlm = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    let paid = gate
        .charge_up_to(Network::Testnet, PAY_TO, Price::token(xlm, 10_000).unwrap())
        .unwrap();
    let used = || async { (SettlementOverrides::usdc("0.0005").unwrap(), "ok") };
    let app = Router::new().route("/metered", get(used).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let seller = Seller {
        url,
        served: Arc::default(),
        events: Arc::default(),
        fake,
    };

    let response = seller.pay("/metered", &[]).await;

    assert_eq!(response.status(), 402);
    assert_eq!(
        decoded(&response, "payment-response").unwrap()["errorReason"],
        "Cannot convert dollar settlement override \"$0.0005\" to atomic units: asset decimals \
         are unknown. Pass an atomic amount or register the asset."
    );
    assert_eq!(seller.sent("/settle"), Vec::<Value>::new());
}

async fn connected(supported: Value) -> PaymentGate {
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(200, supported));
    PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap()
}

fn up_to(gate: &PaymentGate, pay_to: &str) -> Result<PaidRoute, GateError> {
    gate.charge_up_to(Network::Testnet, pay_to, Price::usdc("0.001").unwrap())
}

#[tokio::test]
async fn a_facilitator_that_does_not_list_upto_refuses_the_route_at_start() {
    // Our testnet facilitator's own answer: `exact` only.
    let gate = connected(fixture("supported.json")).await;

    let error = up_to(&gate, PAY_TO).err();

    assert!(
        matches!(
            error,
            Some(GateError::Unsupported {
                scheme: "upto",
                network: Network::Testnet
            })
        ),
        "{error:?}"
    );
    assert_eq!(
        error.unwrap().to_string(),
        "the facilitator does not settle the upto scheme on stellar:testnet"
    );
}

#[tokio::test]
async fn a_facilitator_that_names_no_receiver_authorizer_refuses_the_route_at_start() {
    let listed = |extra: Value| {
        json!({ "kinds": [
            { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet", "extra": extra }
        ] })
    };
    let nameless = [
        json!({ "areFeesSponsored": true }),
        json!({ "receiverAuthorizer": 7 }),
        json!({ "receiverAuthorizer": "not an address" }),
        // A muxed account signs nothing.
        json!({ "receiverAuthorizer": "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4" }),
    ];
    for extra in nameless {
        let gate = connected(listed(extra.clone())).await;

        let error = up_to(&gate, PAY_TO).err();

        assert!(
            matches!(
                error,
                Some(GateError::NoReceiverAuthorizer {
                    network: Network::Testnet
                })
            ),
            "{extra}: {error:?}"
        );
    }

    // A contract may be one: its own code says who signs.
    let contract = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
    let gate = connected(listed(json!({ "receiverAuthorizer": contract }))).await;
    assert!(up_to(&gate, PAY_TO).is_ok());
}

#[tokio::test]
async fn a_lazy_gate_answers_500_for_an_upto_route_the_facilitator_does_not_settle() {
    let fake = FakeFacilitator::start().await;
    let gate = PaymentGate::lazy(Facilitator::new(&fake.url).unwrap());
    // `charge` and `charge_up_to` both pass: a lazy gate has not asked yet.
    let seller = seller_behind(fake, gate).await;

    let response = reqwest::get(format!("{}/metered", seller.url))
        .await
        .unwrap();

    assert_eq!(response.status(), 500);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({ "error": "Internal Server Error" })
    );
    assert_eq!(seller.served.load(Ordering::SeqCst), 0);
    assert_eq!(
        seller.events.lock().unwrap().as_slice(),
        ["Unsupported(Testnet)"]
    );
    // The `exact` route beside it is sold as before.
    let exact = reqwest::get(format!("{}/exact", seller.url)).await.unwrap();
    assert_eq!(exact.status(), 402);
}

#[tokio::test]
async fn a_lazy_gate_answers_500_for_an_upto_route_without_a_receiver_authorizer() {
    // Listed, and no key named to authorize the amount: a connected gate refuses the route at
    // start, a lazy one on each request.
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(
        200,
        json!({ "kinds": [
            { "x402Version": 2, "scheme": "exact", "network": "stellar:testnet",
              "extra": { "areFeesSponsored": true } },
            { "x402Version": 2, "scheme": "upto", "network": "stellar:testnet",
              "extra": { "areFeesSponsored": true } }
        ] }),
    ));
    let gate = PaymentGate::lazy(Facilitator::new(&fake.url).unwrap());
    let seller = seller_behind(fake, gate).await;

    let response = reqwest::get(format!("{}/metered", seller.url))
        .await
        .unwrap();

    assert_eq!(response.status(), 500);
    assert_eq!(seller.served.load(Ordering::SeqCst), 0);
    assert_eq!(
        seller.events.lock().unwrap().as_slice(),
        ["Unsupported(Testnet)"]
    );
    let exact = reqwest::get(format!("{}/exact", seller.url)).await.unwrap();
    assert_eq!(exact.status(), 402);
}

#[tokio::test]
async fn an_upto_payment_is_not_paid_to_a_muxed_account() {
    let gate = connected(upstream()["supported"].clone()).await;
    let muxed = "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4";

    let error = up_to(&gate, muxed).err();

    assert!(
        matches!(error, Some(GateError::Address(AddressError::MuxedPayTo))),
        "{error:?}"
    );
    // The `exact` scheme pays one.
    assert!(gate
        .charge(Network::Testnet, muxed, Price::usdc("0.001").unwrap())
        .is_ok());
}
