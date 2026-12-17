//! The axum layer in front of a route: the requests every integration answers alike
//! (`layer/requests.rs`), and what axum answers in its own way.
#![cfg(feature = "axum")]

#[path = "layer/requests.rs"]
mod requests;
mod support;

use requests::{decoded, seller};
use serde_json::json;
use support::{header_of, HASH};

/// The sellers of `layer/requests.rs`, served by axum.
mod server {
    use std::collections::HashMap;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::time::Duration;

    use axum::extract::Query;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::{Extension, Json, Router};
    use stellar_x402::axum::{PaidRoute, Payer};

    use crate::requests;

    async fn serve(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    pub async fn weather(paid: PaidRoute, served: Arc<AtomicUsize>) -> String {
        let weather = move |Query(query): Query<HashMap<String, String>>,
                            payer: Option<Extension<Payer>>| async move {
            let (status, body) = requests::weather(
                &served,
                query.get("city").map(String::as_str),
                query.contains_key("fail"),
                payer.map(|payer| payer.0 .0),
            );
            (StatusCode::from_u16(status).unwrap(), Json(body))
        };
        let priced = get(weather.clone()).route_layer(paid.clone());
        serve(
            Router::new()
                .route("/weather", get(weather.clone()).route_layer(paid.clone()))
                .route("/assets/{id}/price", priced.clone())
                .nest(
                    "/v1",
                    Router::new()
                        .route("/weather", get(weather).route_layer(paid))
                        .route("/assets/{id}/price", priced),
                ),
        )
        .await
    }

    pub async fn cached(paid: PaidRoute) -> String {
        let cached = |value: &'static str| {
            get(move || async move { ([("cache-control", value)], "14 °C") })
                .route_layer(paid.clone())
        };
        serve(
            Router::new()
                .route("/public", cached("public, max-age=60"))
                .route("/private", cached("Private, max-age=60")),
        )
        .await
    }

    pub async fn stream(paid: PaidRoute, status: u16, breaks: bool) -> String {
        let status = StatusCode::from_u16(status).unwrap();
        let stream = move || async move { (status, axum::body::Body::new(TwoChunks::new(breaks))) };
        serve(Router::new().route("/stream", get(stream).route_layer(paid))).await
    }

    /// A body of two chunks, the second of which is an error when `breaks`. The second comes a
    /// moment after the first, so a server that streams has sent its headers by then.
    struct TwoChunks {
        sent: u8,
        breaks: bool,
        pause: std::pin::Pin<Box<tokio::time::Sleep>>,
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

    impl http_body::Body for TwoChunks {
        type Data = axum::body::Bytes;
        type Error = std::io::Error;

        fn poll_frame(
            mut self: std::pin::Pin<&mut Self>,
            context: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
            use std::future::Future;
            if self.sent == 1 && self.pause.as_mut().poll(context).is_pending() {
                return std::task::Poll::Pending;
            }
            self.sent += 1;
            std::task::Poll::Ready(match (self.sent, self.breaks) {
                (1, _) => Some(Ok(http_body::Frame::data("first, ".into()))),
                (2, false) => Some(Ok(http_body::Frame::data("second".into()))),
                (2, true) => Some(Err(std::io::Error::other("the upstream hung up"))),
                _ => None,
            })
        }
    }
}

#[tokio::test]
async fn a_method_the_route_does_not_have_gets_405_and_no_terms() {
    let seller = seller().await;
    let client = reqwest::Client::new();
    let terms = decoded(
        &seller.get("/weather?city=Warsaw").await,
        "payment-required",
    )
    .unwrap()["accepts"][0]
        .clone();
    let payment = json!({ "x402Version": 2, "accepted": terms, "payload": {} });

    let options = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/weather?city=Warsaw", seller.url),
        )
        .send()
        .await
        .unwrap();
    let paid_post = client
        .post(format!("{}/weather?city=Warsaw", seller.url))
        .header("PAYMENT-SIGNATURE", header_of(&payment))
        .send()
        .await
        .unwrap();

    for response in [options, paid_post] {
        assert_eq!(response.status(), 405);
        assert!(response.headers().get("payment-required").is_none());
    }
    assert_eq!(seller.served(), 0);
    assert_eq!(seller.asked(), Vec::<String>::new());
}

#[tokio::test]
async fn a_head_request_is_paid_for_as_its_get_route_is() {
    // axum answers HEAD with the GET handler; `@x402/core` 2.34.0 charges for it the same way.
    let seller = seller().await;
    let url = format!("{}/weather?city=Warsaw", seller.url);
    let client = reqwest::Client::new();

    let unpaid = client.head(&url).send().await.unwrap();

    assert_eq!(unpaid.status(), 402);
    let required = decoded(&unpaid, "payment-required").unwrap();
    assert_eq!(required["error"], "Payment required");
    assert_eq!(
        required["extensions"]["bazaar"]["info"]["input"]["method"],
        "HEAD"
    );
    assert_eq!(seller.served(), 0);

    let payment = json!({ "x402Version": 2, "accepted": required["accepts"][0], "payload": {} });
    let paid = client
        .head(&url)
        .header("PAYMENT-SIGNATURE", header_of(&payment))
        .send()
        .await
        .unwrap();

    assert_eq!(paid.status(), 200);
    assert_eq!(
        decoded(&paid, "payment-response").unwrap()["transaction"],
        HASH
    );
    assert_eq!(seller.served(), 1);
    assert_eq!(seller.asked(), ["/verify", "/settle"]);
}
