//! The tower layer in front of a plain service, with no router and no axum type in the seller:
//! the service is called directly. `tests/axum_layer.rs` holds the layer's answers one by one.
#![cfg(feature = "tower")]

mod support;

use std::future::{ready, Ready};
use std::task::{Context, Poll};

use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};
use stellar_x402::tower::PaidService;
use stellar_x402::{Facilitator, Network, Payer, PaymentGate, Price};
use support::{header_of, FakeFacilitator, HASH, PAYER, PAY_TO};
use tower_layer::Layer;
use tower_service::Service;

/// A service that answers who paid, 400 to `/refuse`, and an error of its own to `/break`.
#[derive(Clone)]
struct Route;

impl Service<Request<()>> for Route {
    type Response = Response<Full<Bytes>>;
    type Error = &'static str;
    type Future = Ready<Result<Self::Response, Self::Error>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: Request<()>) -> Self::Future {
        let payer = request.extensions().get::<Payer>().cloned();
        let payer = payer.map_or("nobody".to_owned(), |payer| payer.0);
        ready(match request.uri().path() {
            "/break" => Err("the route broke"),
            "/refuse" => Ok(Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Full::from("no"))
                .unwrap()),
            _ => Ok(Response::new(Full::from(payer))),
        })
    }
}

async fn paid_route(fake: &FakeFacilitator) -> PaidService<Route> {
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    gate.charge(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap()
        .layer(Route)
}

fn request(path: &str, payment: Option<&Value>) -> Request<()> {
    let mut request = Request::get(path).header("host", "seller.example");
    if let Some(payment) = payment {
        request = request.header("PAYMENT-SIGNATURE", header_of(payment));
    }
    request.body(()).unwrap()
}

fn decoded(response: &Response<Full<Bytes>>, header: &str) -> Value {
    let value = response.headers()[header].as_bytes();
    serde_json::from_slice(&STANDARD.decode(value).unwrap()).unwrap()
}

async fn body(response: Response<Full<Bytes>>) -> Bytes {
    response.into_body().collect().await.unwrap().to_bytes()
}

/// Asks for the terms, then sends the request again with a payment for them.
async fn pay(
    route: &mut PaidService<Route>,
    path: &str,
) -> Result<Response<Full<Bytes>>, &'static str> {
    let unpaid = route.call(request(path, None)).await.unwrap();
    let terms = decoded(&unpaid, "payment-required")["accepts"][0].clone();
    let payment = json!({ "x402Version": 2, "accepted": terms, "payload": {} });
    route.call(request(path, Some(&payment))).await
}

#[tokio::test]
async fn a_request_without_a_payment_gets_the_terms_in_the_services_own_body_type() {
    let fake = FakeFacilitator::start().await;
    let mut route = paid_route(&fake).await;

    let response = route
        .call(request("/weather?city=Warsaw", None))
        .await
        .unwrap();

    assert_eq!(response.status(), 402);
    assert_eq!(response.headers()["content-type"], "application/json");
    assert_eq!(response.headers()["cache-control"], "no-store");
    let required = decoded(&response, "payment-required");
    assert_eq!(
        required["resource"]["url"],
        "http://seller.example/weather?city=Warsaw"
    );
    assert_eq!(required["accepts"][0]["payTo"], PAY_TO);
    assert_eq!(
        serde_json::from_slice::<Value>(&body(response).await).unwrap(),
        json!({ "error": "Payment required" })
    );
}

#[tokio::test]
async fn a_paid_request_runs_the_service_with_the_payer_and_is_settled() {
    let fake = FakeFacilitator::start().await;
    let mut route = paid_route(&fake).await;

    let response = pay(&mut route, "/weather").await.unwrap();

    assert_eq!(response.status(), 200);
    assert_eq!(decoded(&response, "payment-response")["transaction"], HASH);
    assert_eq!(response.headers()["cache-control"], "private");
    assert_eq!(body(response).await, PAYER);
    assert_eq!(fake.paths(), ["/supported", "/verify", "/settle"]);
}

#[tokio::test]
async fn the_services_refusal_and_its_own_error_pass_through_unsettled() {
    let fake = FakeFacilitator::start().await;
    let mut route = paid_route(&fake).await;

    let refused = pay(&mut route, "/refuse").await.unwrap();
    let broken = pay(&mut route, "/break").await;

    assert_eq!(refused.status(), 400);
    assert_eq!(refused.headers().get("payment-response"), None);
    assert_eq!(body(refused).await, "no");
    assert_eq!(broken.unwrap_err(), "the route broke");
    assert_eq!(fake.paths(), ["/supported", "/verify", "/verify"]);
}
