//! The tower layer in front of a plain service, with no router and no axum type in the seller:
//! the service is called directly. `tests/axum_layer.rs` holds the layer's answers one by one.
#![cfg(feature = "tower")]

mod support;

use std::future::{ready, Ready};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body::Frame;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use stellar_x402::tower::PaidService;
use stellar_x402::{Facilitator, Network, PaidRoute, Payer, PaymentGate, Price};
use support::{header_of, FakeFacilitator, HASH, PAYER, PAY_TO};
use tower_layer::Layer;
use tower_service::Service;

/// What the route answers with: bytes, as the layer needs for its own answers, or a body that
/// gives `first, ` and then breaks.
#[derive(Debug)]
enum Answer {
    Whole(Option<Bytes>),
    Breaking(u8),
}

impl From<Bytes> for Answer {
    fn from(bytes: Bytes) -> Self {
        Answer::Whole(Some(bytes))
    }
}

impl http_body::Body for Answer {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        Poll::Ready(match self.get_mut() {
            Answer::Whole(bytes) => bytes.take().map(|bytes| Ok(Frame::data(bytes))),
            Answer::Breaking(sent) => {
                *sent += 1;
                match *sent {
                    1 => Some(Ok(Frame::data(Bytes::from_static(b"first, ")))),
                    _ => Some(Err(std::io::Error::other("the upstream hung up"))),
                }
            }
        })
    }
}

/// A service that answers who paid, 303 to `/moved`, 400 to `/refuse`, an error of its own to `/break`, a body
/// that breaks to `/broken-body` (with 400 to `/refuse/broken-body`) and as many bytes as
/// `/bytes/<n>` names.
#[derive(Clone)]
struct Route;

impl Service<Request<()>> for Route {
    type Response = Response<Answer>;
    type Error = &'static str;
    type Future = Ready<Result<Self::Response, Self::Error>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: Request<()>) -> Self::Future {
        let payer = request.extensions().get::<Payer>().cloned();
        let payer = payer.map_or("nobody".to_owned(), |payer| payer.0);
        let refused = |body: Answer| {
            Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(body)
                .unwrap()
        };
        let path = request.uri().path();
        ready(match path {
            "/break" => Err("the route broke"),
            "/moved" => Ok(Response::builder()
                .status(StatusCode::SEE_OTHER)
                .body(Bytes::from("there").into())
                .unwrap()),
            "/refuse" => Ok(refused(Bytes::from("no").into())),
            "/refuse/broken-body" => Ok(refused(Answer::Breaking(0))),
            "/broken-body" => Ok(Response::new(Answer::Breaking(0))),
            _ => Ok(Response::new(match path.strip_prefix("/bytes/") {
                Some(count) => Bytes::from(vec![b'x'; count.parse().unwrap()]).into(),
                None => Bytes::from(payer).into(),
            })),
        })
    }
}

/// The route behind its price, and what the gate reported of its payments.
struct Seller {
    route: PaidService<Route>,
    events: Arc<Mutex<Vec<String>>>,
}

async fn seller(fake: &FakeFacilitator, set: impl FnOnce(PaidRoute) -> PaidRoute) -> Seller {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap()
        .on_event(move |event| seen.lock().unwrap().push(format!("{event:?}")));
    let paid = gate
        .charge(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap();
    Seller {
        route: set(paid).layer(Route),
        events,
    }
}

async fn paid_route(fake: &FakeFacilitator) -> PaidService<Route> {
    seller(fake, |paid| paid).await.route
}

/// Calls the service as tower's contract has it: once it says it is ready.
async fn call(
    route: &mut PaidService<Route>,
    request: Request<()>,
) -> Result<Response<Answer>, &'static str> {
    std::future::poll_fn(|context| route.poll_ready(context)).await?;
    route.call(request).await
}

fn request(path: &str, payment: Option<&Value>) -> Request<()> {
    let mut request = Request::get(path).header("host", "seller.example");
    if let Some(payment) = payment {
        request = request.header("PAYMENT-SIGNATURE", header_of(payment));
    }
    request.body(()).unwrap()
}

fn decoded(response: &Response<Answer>, header: &str) -> Value {
    let value = response.headers()[header].as_bytes();
    serde_json::from_slice(&STANDARD.decode(value).unwrap()).unwrap()
}

async fn body(response: Response<Answer>) -> Bytes {
    response.into_body().collect().await.unwrap().to_bytes()
}

/// Asks for the terms, then sends the request again with a payment for them.
async fn pay(route: &mut PaidService<Route>, path: &str) -> Result<Response<Answer>, &'static str> {
    let unpaid = call(route, request(path, None)).await.unwrap();
    let terms = decoded(&unpaid, "payment-required")["accepts"][0].clone();
    let payment = json!({ "x402Version": 2, "accepted": terms, "payload": {} });
    call(route, request(path, Some(&payment))).await
}

#[tokio::test]
async fn a_request_without_a_payment_gets_the_terms_in_the_services_own_body_type() {
    let fake = FakeFacilitator::start().await;
    let mut route = paid_route(&fake).await;

    let response = call(&mut route, request("/weather?city=Warsaw", None))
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

/// As upstream's middleware: every status below 400 is an answer that was sold.
#[tokio::test]
async fn a_redirect_is_an_answer_and_is_settled() {
    let fake = FakeFacilitator::start().await;
    let mut route = paid_route(&fake).await;

    let response = pay(&mut route, "/moved").await.unwrap();

    assert_eq!(response.status(), 303);
    assert_eq!(decoded(&response, "payment-response")["transaction"], HASH);
    assert_eq!(body(response).await, "there");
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

#[tokio::test]
async fn a_body_that_breaks_or_is_over_the_limit_is_not_settled() {
    let fake = FakeFacilitator::start().await;
    let mut broken = seller(&fake, |paid| paid).await;
    let mut long = seller(&fake, |paid| paid.body_limit(4)).await;

    let cut_short = pay(&mut broken.route, "/broken-body").await.unwrap();
    let over = pay(&mut long.route, "/bytes/5").await.unwrap();
    let within = pay(&mut long.route, "/bytes/4").await.unwrap();

    for response in [cut_short, over] {
        assert_eq!(response.status(), 500);
        assert_eq!(response.headers().get("payment-response"), None);
        assert_eq!(
            serde_json::from_slice::<Value>(&body(response).await).unwrap(),
            json!({ "error": "Internal Server Error" })
        );
    }
    assert_eq!(within.status(), 200);
    assert_eq!(body(within).await, "xxxx");
    assert_eq!(
        broken.events.lock().unwrap().as_slice(),
        [r#"BodyFailed(Broken("the upstream hung up"))"#]
    );
    let events = long.events.lock().unwrap().clone();
    assert_eq!(events[0], "BodyFailed(TooLarge { limit: 4 })");
    assert!(events[1].starts_with("Settled("), "{events:?}");
    // One `/settle`, for the answer within the limit.
    let settles = fake.paths().into_iter().filter(|path| path == "/settle");
    assert_eq!(settles.count(), 1);
}

#[tokio::test]
async fn an_answer_is_held_up_to_two_mebibytes_unless_the_route_says_otherwise() {
    const DEFAULT: usize = 2 * 1024 * 1024;
    let fake = FakeFacilitator::start().await;
    let mut seller = seller(&fake, |paid| paid).await;

    let whole = pay(&mut seller.route, &format!("/bytes/{DEFAULT}"))
        .await
        .unwrap();
    let over = pay(&mut seller.route, &format!("/bytes/{}", DEFAULT + 1))
        .await
        .unwrap();

    assert_eq!(whole.status(), 200);
    assert!(whole.headers().contains_key("payment-response"));
    assert_eq!(body(whole).await.len(), DEFAULT);
    assert_eq!(over.status(), 500);
    let events = seller.events.lock().unwrap().clone();
    assert!(events[0].starts_with("Settled("), "{events:?}");
    assert_eq!(events[1], "BodyFailed(TooLarge { limit: 2097152 })");
}

#[tokio::test]
async fn an_error_answer_whose_body_breaks_is_passed_on_and_is_no_failed_payment() {
    let fake = FakeFacilitator::start().await;
    let mut seller = seller(&fake, |paid| paid.body_limit(1)).await;

    let refused = pay(&mut seller.route, "/refuse/broken-body").await.unwrap();

    // Not held: the status goes out, and the body breaks in the buyer's hands, not the gate's.
    assert_eq!(refused.status(), 400);
    assert_eq!(refused.headers().get("payment-response"), None);
    assert!(refused.into_body().collect().await.is_err());
    assert_eq!(seller.events.lock().unwrap().as_slice(), [""; 0]);
    assert_eq!(fake.paths(), ["/supported", "/verify"]);
}
