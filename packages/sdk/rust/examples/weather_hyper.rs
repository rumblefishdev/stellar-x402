//! The paid weather API of `examples/weather.rs` on bare hyper: the tower layer with no axum and
//! no router. Build it with `--no-default-features --features tower`.
//!
//! `GET /weather?city=Warsaw` costs 0.001 testnet USDC. A request without `city` gets 400 and is
//! not charged.
//!
//! ```bash
//! SELLER_ADDRESS=G... cargo run --no-default-features --features tower --example weather_hyper
//! curl -i "http://localhost:4020/weather?city=Warsaw"   # 402 with the PAYMENT-REQUIRED header
//! ```
//!
//! | Variable          | Default                                    | Meaning                                                 |
//! | ----------------- | ------------------------------------------ | ------------------------------------------------------- |
//! | `SELLER_ADDRESS`  | required                                   | testnet account that is paid; it needs a USDC trustline |
//! | `FACILITATOR_URL` | `https://x402-facilitator.sorobanscan.com` | facilitator that verifies and settles                   |
//! | `X402_API_KEY`    | none                                       | sent to the facilitator as a bearer token               |
//! | `PUBLIC_URL`      | none                                       | the seller's public address, when it is behind a proxy  |
//! | `PORT`            | `4020`                                     | port to listen on                                       |

use std::convert::Infallible;
use std::env;

use bytes::Bytes;
use http::header::{HeaderValue, ALLOW};
use http::{Method, Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use serde_json::{json, Value};
use stellar_x402::{Facilitator, Listing, Network, PaymentEvent, PaymentGate, Price};
use tower::{service_fn, Layer, ServiceExt};

const DEFAULT_FACILITATOR: &str = "https://x402-facilitator.sorobanscan.com";

fn answer(status: StatusCode, body: &Value) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::from(body.to_string()))
        .expect("a status and one header")
}

/// The route. The layer verified the payment before this runs and settles it only after it
/// answers; an error status cancels the settlement, so a request without a city costs nothing.
async fn weather(request: Request<Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
    // Read as it is written: this example does not decode a percent-encoded city.
    let city = request
        .uri()
        .query()
        .into_iter()
        .flat_map(|query| query.split('&'))
        .find_map(|pair| pair.strip_prefix("city="))
        .filter(|city| !city.is_empty());
    Ok(match city {
        Some(city) => answer(StatusCode::OK, &json!({ "city": city, "tempC": 14 })),
        None => answer(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "city is required" }),
        ),
    })
}

fn report(event: &PaymentEvent<'_>) {
    match event {
        PaymentEvent::Settled(settled) => eprintln!(
            "settled {} from {}",
            settled.transaction,
            settled.payer.as_deref().unwrap_or("?")
        ),
        PaymentEvent::SettleRefused(settled) => {
            eprintln!("settlement refused: {:?}", settled.error_reason)
        }
        PaymentEvent::VerifyRefused(verified) => {
            eprintln!("payment refused: {:?}", verified.invalid_reason)
        }
        other => eprintln!("{other:?}"),
    }
}

/// A variable that is set and not empty.
fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let seller = var("SELLER_ADDRESS").ok_or("SELLER_ADDRESS is required")?;
    let url = var("FACILITATOR_URL").unwrap_or_else(|| DEFAULT_FACILITATOR.to_owned());
    let port: u16 = match var("PORT") {
        Some(port) => port.parse().map_err(|_| "PORT is not a port number")?,
        None => 4020,
    };

    let mut facilitator = Facilitator::new(&url)?;
    if let Some(key) = var("X402_API_KEY") {
        facilitator = facilitator.with_api_key(key);
    }
    let mut gate = PaymentGate::connect(facilitator).await?.on_event(report);
    if let Some(public_url) = var("PUBLIC_URL") {
        gate = gate.base_url(public_url);
    }
    let paid = gate
        .charge(Network::Testnet, seller.as_str(), Price::usdc("0.001")?)?
        .description("Current temperature for a city")
        .mime_type("application/json")
        .listing(
            Listing::query(json!({ "city": "Warsaw" }))
                .output(json!({ "city": "Warsaw", "tempC": 14 })),
        );

    // The layer goes on the route alone. With no router, the service picks the route itself and
    // answers a method the route does not have before the layer sees it: wrapped whole, a `POST`
    // or a browser's `OPTIONS` would get 402.
    let weather = paid.layer(service_fn(weather));
    let app = service_fn(move |request: Request<Incoming>| {
        let weather = weather.clone();
        async move {
            match (request.method(), request.uri().path()) {
                (&Method::GET | &Method::HEAD, "/weather") => weather.oneshot(request).await,
                (_, "/weather") => {
                    let mut refused = answer(
                        StatusCode::METHOD_NOT_ALLOWED,
                        &json!({ "error": "GET only" }),
                    );
                    let allowed = HeaderValue::from_static("GET, HEAD");
                    refused.headers_mut().insert(ALLOW, allowed);
                    Ok(refused)
                }
                _ => Ok(answer(
                    StatusCode::NOT_FOUND,
                    &json!({ "error": "not found" }),
                )),
            }
        }
    });

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    eprintln!("Paid weather API on http://localhost:{port}/weather?city=Warsaw, paying {seller}");
    loop {
        let (stream, _) = listener.accept().await?;
        let service = TowerToHyperService::new(app.clone());
        tokio::spawn(async move {
            let served = http1::Builder::new().serve_connection(TokioIo::new(stream), service);
            if let Err(error) = served.await {
                eprintln!("connection: {error}");
            }
        });
    }
}
