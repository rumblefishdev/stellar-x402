//! The buyer's payment, read from the `PAYMENT-SIGNATURE` header, and matched to the seller's terms.

mod support;

use serde_json::{json, Value};
use stellar_x402::{
    Listing, Network, PaymentHeaderError, PaymentPayload, PaymentRequired, PaymentRequirements,
    Price, ResourceInfo,
};
use support::{fixture, header_of, payment_json, terms, PAY_TO};

#[test]
fn a_payment_for_the_sellers_terms_matches_them() {
    let payment = PaymentPayload::from_header(&header_of(&payment_json(&terms()))).unwrap();

    assert!(payment.accepts(&terms()));
}

#[test]
fn a_payment_for_another_amount_does_not_match() {
    let cheaper =
        PaymentRequirements::exact(Network::Testnet, PAY_TO, Price::usdc("0.0001").unwrap())
            .unwrap();
    let payment = PaymentPayload::from_header(&header_of(&payment_json(&cheaper))).unwrap();

    assert!(!payment.accepts(&terms()));
}

#[test]
fn a_payment_to_another_account_does_not_match() {
    let other = "GAZQTB6FZ6O7GPATG3OXCV5PPI3Y62RVF7GEKXF3P53VJPLKLBQSZFKG";
    let elsewhere =
        PaymentRequirements::exact(Network::Testnet, other, Price::usdc("0.001").unwrap()).unwrap();
    let payment = PaymentPayload::from_header(&header_of(&payment_json(&elsewhere))).unwrap();

    assert!(!payment.accepts(&terms()));
}

#[test]
fn a_payment_may_add_to_extra_but_not_change_what_the_seller_put_there() {
    // Upstream's rule: the seller's `extra` is a subset of the echoed one.
    let mut added = payment_json(&terms());
    added["accepted"]["extra"]["note"] = json!("from the client");
    let mut changed = payment_json(&terms());
    changed["accepted"]["extra"]["areFeesSponsored"] = json!(false);
    let mut dropped = payment_json(&terms());
    dropped["accepted"].as_object_mut().unwrap().remove("extra");

    assert!(PaymentPayload::from_header(&header_of(&added))
        .unwrap()
        .accepts(&terms()));
    assert!(!PaymentPayload::from_header(&header_of(&changed))
        .unwrap()
        .accepts(&terms()));
    assert!(!PaymentPayload::from_header(&header_of(&dropped))
        .unwrap()
        .accepts(&terms()));
}

#[test]
fn a_header_that_is_not_base64_json_is_refused() {
    assert_eq!(
        PaymentPayload::from_header("not base64!").unwrap_err(),
        PaymentHeaderError::NotBase64
    );
    assert_eq!(
        PaymentPayload::from_header(&header_of(&json!("text"))).unwrap_err(),
        PaymentHeaderError::NotAPayment
    );
    assert_eq!(
        PaymentPayload::from_header("bm90IGpzb24=").unwrap_err(),
        PaymentHeaderError::NotAPayment
    );
}

#[test]
fn a_payment_of_another_protocol_version_is_refused() {
    let mut old = payment_json(&terms());
    old["x402Version"] = json!(1);

    assert_eq!(
        PaymentPayload::from_header(&header_of(&old)).unwrap_err(),
        PaymentHeaderError::UnsupportedVersion
    );
}

/// The 402 of `tests/fixtures/payment-required-upstream.json`, which the echo fixture was made
/// from.
fn listed_answer() -> PaymentRequired {
    let listing = Listing::query(json!({ "city": "Warsaw" }))
        .input_schema(
            json!({ "properties": { "city": { "type": "string" } }, "required": ["city"] }),
        )
        .output(json!({ "city": "Warsaw", "tempC": 14 }));
    let resource = ResourceInfo::new("http://localhost:4021/weather?city=Warsaw");
    PaymentRequired::new(resource, vec![terms()]).with_listing(&listing, "GET")
}

fn echoing(extensions: &Value) -> PaymentPayload {
    let mut payment = payment_json(&terms());
    if !extensions.is_null() {
        payment["extensions"] = extensions.clone();
    }
    PaymentPayload::from_header(&header_of(&payment)).unwrap()
}

#[test]
fn echoed_extensions_are_judged_as_upstream_judges_them() {
    // The verdicts of `x402ResourceServer.validateExtensions` (`@x402/core` 2.34.0, with
    // `@x402/extensions`' bazaar extension registered) on 25 echoes of that 402's extensions.
    let upstream = fixture("extension-echo-upstream.json");
    let required = listed_answer();
    assert_eq!(
        serde_json::to_value(&required).unwrap()["extensions"],
        upstream["advertised"],
        "the fixture was made from another 402"
    );

    for case in upstream["cases"].as_array().unwrap() {
        let payment = echoing(&case["extensions"]);

        assert_eq!(
            payment.echoes(&required),
            case["valid"].as_bool().unwrap(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn a_seller_without_a_listing_takes_any_echo_but_a_builder_codes_server_field() {
    let required = PaymentRequired::new(ResourceInfo::new("http://localhost/"), vec![terms()]);

    assert!(echoing(&json!({ "bazaar": { "info": { "anything": 1 } } })).echoes(&required));
    assert!(!echoing(&json!({ "builder-code": { "info": { "a": "seller" } } })).echoes(&required));
}

#[test]
fn an_echoed_number_is_compared_by_its_value_as_javascript_reads_it() {
    let required = listed_answer();
    let mut extensions = serde_json::to_value(&required).unwrap()["extensions"].clone();
    // A client in another language may write 14 back as 14.0; JavaScript reads both as one number.
    extensions["bazaar"]["info"]["output"]["example"]["tempC"] = json!(14.0);

    assert!(echoing(&extensions).echoes(&required));
}
