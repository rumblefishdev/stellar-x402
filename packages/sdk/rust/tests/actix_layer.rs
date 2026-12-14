//! The actix-web middleware in front of a route: the requests every integration answers alike
//! (`layer/requests.rs`, the axum layer's own set), and what actix-web answers in its own way.
#![cfg(feature = "actix")]

#[path = "layer/requests.rs"]
mod requests;
mod support;

use actix_web::{web, App, HttpResponse};
use requests::{decoded, seller};
use serde_json::{json, Value};
use stellar_x402::actix::PaymentGate;
use stellar_x402::{Facilitator, Network, Price, SettlementOverrides};
use support::{header_of, FakeFacilitator, Reply, HASH, PAY_TO};

/// The sellers of `layer/requests.rs`, served by actix-web.
mod server {
    use std::collections::HashMap;
    use std::pin::Pin;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::task::{Context, Poll};
    use std::time::Duration;

    use actix_web::body::{BodySize, MessageBody};
    use actix_web::dev::{ServiceFactory, ServiceRequest, ServiceResponse};
    use actix_web::http::StatusCode;
    use actix_web::web::{self, Bytes};
    use actix_web::{App, Error, HttpResponse, HttpServer, Route};
    use stellar_x402::actix::{PaidRoute, Payer};

    use crate::requests;

    /// Serves the app `build` makes on one worker, on a free local port.
    pub fn serve<F, T>(build: F) -> String
    where
        F: Fn() -> App<T> + Clone + Send + 'static,
        T: ServiceFactory<
                ServiceRequest,
                Config = (),
                Response = ServiceResponse,
                Error = Error,
                InitError = (),
            > + 'static,
    {
        let server = HttpServer::new(build)
            .workers(1)
            .disable_signals()
            .bind("127.0.0.1:0")
            .unwrap();
        let url = format!("http://{}", server.addrs()[0]);
        tokio::spawn(server.run());
        url
    }

    pub async fn weather(paid: PaidRoute, served: Arc<AtomicUsize>) -> String {
        // The route with its middleware: on the route, after `.to(…)`.
        let route = move || -> Route {
            let served = served.clone();
            let weather = move |query: web::Query<HashMap<String, String>>,
                                payer: Option<web::ReqData<Payer>>| {
                let (status, body) = requests::weather(
                    &served,
                    query.get("city").map(String::as_str),
                    query.contains_key("fail"),
                    payer.map(|payer| payer.into_inner().0),
                );
                async move { HttpResponse::build(StatusCode::from_u16(status).unwrap()).json(body) }
            };
            web::get().to(weather).wrap(paid.clone())
        };
        serve(move || {
            App::new()
                .route("/weather", route())
                .route("/assets/{id}/price", route())
                .service(
                    web::scope("/v1")
                        .route("/weather", route())
                        .route("/assets/{id}/price", route()),
                )
        })
    }

    pub async fn cached(paid: PaidRoute) -> String {
        let cached = move |value: &'static str| {
            let answer = move || async move {
                HttpResponse::Ok()
                    .insert_header(("cache-control", value))
                    .body("14 °C")
            };
            web::get().to(answer).wrap(paid.clone())
        };
        serve(move || {
            App::new()
                .route("/public", cached("public, max-age=60"))
                .route("/private", cached("Private, max-age=60"))
        })
    }

    pub async fn stream(paid: PaidRoute, status: u16, breaks: bool) -> String {
        let status = StatusCode::from_u16(status).unwrap();
        let stream =
            move || async move { HttpResponse::build(status).body(TwoChunks::new(breaks)) };
        serve(move || App::new().route("/stream", web::get().to(stream).wrap(paid.clone())))
    }

    /// A body of two chunks, the second of which is an error when `breaks`. The second comes a
    /// moment after the first, so a server that streams has sent its headers by then.
    struct TwoChunks {
        sent: u8,
        breaks: bool,
        pause: Pin<Box<tokio::time::Sleep>>,
    }

    impl TwoChunks {
        fn new(breaks: bool) -> Self {
            Self {
                sent: 0,
                breaks,
                pause: Box::pin(tokio::time::sleep(Duration::from_millis(50))),
            }
        }
    }

    impl MessageBody for TwoChunks {
        type Error = std::io::Error;

        fn size(&self) -> BodySize {
            BodySize::Stream
        }

        fn poll_next(
            mut self: Pin<&mut Self>,
            context: &mut Context<'_>,
        ) -> Poll<Option<Result<Bytes, Self::Error>>> {
            use std::future::Future;
            if self.sent == 1 && self.pause.as_mut().poll(context).is_pending() {
                return Poll::Pending;
            }
            self.sent += 1;
            Poll::Ready(match (self.sent, self.breaks) {
                (1, _) => Some(Ok(Bytes::from_static(b"first, "))),
                (2, false) => Some(Ok(Bytes::from_static(b"second"))),
                (2, true) => Some(Err(std::io::Error::other("the upstream hung up"))),
                _ => None,
            })
        }
    }
}

#[tokio::test]
async fn a_method_the_route_does_not_have_gets_actixs_own_answer_and_no_terms() {
    let seller = seller().await;
    let client = reqwest::Client::new();
    let url = format!("{}/weather?city=Warsaw", seller.url);
    let terms = decoded(
        &seller.get("/weather?city=Warsaw").await,
        "payment-required",
    )
    .unwrap()["accepts"][0]
        .clone();
    let payment = json!({ "x402Version": 2, "accepted": terms, "payload": {} });

    let options = client.request(reqwest::Method::OPTIONS, &url).send().await;
    let paid_post = client
        .post(&url)
        .header("PAYMENT-SIGNATURE", header_of(&payment));
    let paid_post = paid_post.send().await;
    // actix-web does not answer HEAD with a GET route, where axum does and charges for it.
    let head = client.head(&url).send().await;

    for (method, response) in [("OPTIONS", options), ("POST", paid_post), ("HEAD", head)] {
        let response = response.unwrap();
        // The middleware is on the route, so it never saw these: actix-web answers a method the
        // path has no route for itself.
        assert_eq!(response.status(), 405, "{method}");
        assert_eq!(response.headers()["allow"], "GET", "{method}");
        assert!(response.headers().get("payment-required").is_none());
    }
    assert_eq!(seller.served(), 0);
    assert_eq!(seller.asked(), Vec::<String>::new());
}

#[tokio::test]
async fn a_head_request_is_paid_for_when_the_route_takes_head() {
    let fake = FakeFacilitator::start().await;
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let paid = gate
        .charge(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap();
    let url = server::serve(move || {
        let answer = || async { "14 °C" };
        App::new().service(
            web::resource("/weather")
                .route(web::get().to(answer).wrap(paid.clone()))
                .route(web::head().to(answer).wrap(paid.clone())),
        )
    });
    let client = reqwest::Client::new();

    let unpaid = client.head(format!("{url}/weather")).send().await.unwrap();

    assert_eq!(unpaid.status(), 402);
    let required = decoded(&unpaid, "payment-required").unwrap();
    let payment = json!({ "x402Version": 2, "accepted": required["accepts"][0], "payload": {} });
    let paid = client
        .head(format!("{url}/weather"))
        .header("PAYMENT-SIGNATURE", header_of(&payment))
        .send()
        .await
        .unwrap();

    assert_eq!(paid.status(), 200);
    assert_eq!(
        decoded(&paid, "payment-response").unwrap()["transaction"],
        HASH
    );
    // And a method the resource has no route for is not charged: actix answers 405 itself.
    let post = client.post(format!("{url}/weather")).send().await.unwrap();
    assert_eq!(post.status(), 405);
    assert!(post.headers().get("payment-required").is_none());
}

#[test]
fn a_route_wrapped_before_its_handler_does_not_build() {
    // `.wrap(paid).to(handler)` was served unpaid by actix-web before 4.14; since then the
    // route panics when it is built, so a seller finds the mistake at start.
    let gate = PaymentGate::lazy(Facilitator::new("http://127.0.0.1:9").unwrap());
    let paid = gate
        .charge(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap();

    let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = web::get().wrap(paid).to(|| async { "14 °C" });
    }));

    assert!(built.is_err());
}

#[tokio::test]
async fn a_route_says_what_it_used_with_a_header_the_buyer_never_sees() {
    let fake = FakeFacilitator::start().await;
    fake.supported_replies(Reply::json(
        200,
        json!({ "kinds": [{
            "x402Version": 2,
            "scheme": "upto",
            "network": "stellar:testnet",
            "extra": { "receiverAuthorizer": PAY_TO }
        }] }),
    ));
    fake.settles_the_amount();
    let gate = PaymentGate::connect(Facilitator::new(&fake.url).unwrap())
        .await
        .unwrap();
    let metered = gate
        .charge_up_to(Network::Testnet, PAY_TO, Price::usdc("0.001").unwrap())
        .unwrap();
    let url = server::serve(move || {
        let used = || async {
            HttpResponse::Ok()
                .insert_header(SettlementOverrides::base_units(1250))
                .body("a summary")
        };
        let refused = || async {
            HttpResponse::BadRequest()
                .insert_header(SettlementOverrides::base_units(1250))
                .body("no text")
        };
        App::new()
            .route("/summary", web::get().to(used).wrap(metered.clone()))
            .route("/refused", web::get().to(refused).wrap(metered.clone()))
    });
    let pay = |path: &'static str| {
        let url = format!("{url}{path}");
        async move {
            let unpaid = reqwest::get(&url).await.unwrap();
            let terms = decoded(&unpaid, "payment-required").unwrap()["accepts"][0].clone();
            let payment = json!({ "x402Version": 2, "accepted": terms, "payload": {} });
            reqwest::Client::new()
                .get(&url)
                .header("PAYMENT-SIGNATURE", header_of(&payment))
                .send()
                .await
                .unwrap()
        }
    };

    let served = pay("/summary").await;
    let refused = pay("/refused").await;

    assert_eq!(served.status(), 200);
    assert_eq!(served.headers().get("settlement-overrides"), None);
    assert_eq!(
        decoded(&served, "payment-response").unwrap()["amount"],
        "1250"
    );
    assert_eq!(served.text().await.unwrap(), "a summary");
    let settle = fake.seen().into_iter().find(|seen| seen.path == "/settle");
    let settle: Value = settle.unwrap().body;
    assert_eq!(settle["paymentRequirements"]["amount"], "1250");
    // Taken off an answer that is not settled too.
    assert_eq!(refused.status(), 400);
    assert_eq!(refused.headers().get("settlement-overrides"), None);
    assert_eq!(refused.headers().get("payment-response"), None);
}
