//! The paid weather API of `examples/weather.rs` on actix-web. Build it with
//! `--no-default-features --features actix`, on Rust 1.88 or newer.
//!
//! `GET /weather?city=Warsaw` costs 0.001 testnet USDC and is described for the Bazaar. A request
//! without `city` gets 400 and is not charged.
//!
//! ```bash
//! SELLER_ADDRESS=G... cargo run --no-default-features --features actix --example weather_actix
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

use std::collections::HashMap;
use std::env;

use actix_web::{web, App, HttpResponse, HttpServer};
use serde_json::json;
use stellar_x402::actix::{Payer, PaymentEvent, PaymentGate};
use stellar_x402::{Facilitator, Listing, Network, Price};

const DEFAULT_FACILITATOR: &str = "https://x402-facilitator.sorobanscan.com";

/// The route. The middleware verified the payment before this runs and settles it only after it
/// answers; an error status cancels the settlement, so a request without a city costs nothing.
async fn weather(
    query: web::Query<HashMap<String, String>>,
    payer: Option<web::ReqData<Payer>>,
) -> HttpResponse {
    match query.get("city").filter(|city| !city.is_empty()) {
        Some(city) => {
            // The account that paid, as the facilitator named it.
            if let Some(payer) = payer {
                eprintln!("serving {city} to {}", payer.0);
            }
            HttpResponse::Ok().json(json!({ "city": city, "tempC": 14 }))
        }
        None => HttpResponse::BadRequest().json(json!({ "error": "city is required" })),
    }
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
        PaymentEvent::FacilitatorFailed(error) => eprintln!("{error}"),
        _ => {}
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
    // One gate for every worker: made here, and the route cloned into the factory below.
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
                .input_schema(json!({
                    "properties": { "city": { "type": "string" } },
                    "required": ["city"]
                }))
                .output(json!({ "city": "Warsaw", "tempC": 14 })),
        );

    eprintln!("Paid weather API on http://localhost:{port}/weather?city=Warsaw, paying {seller}");
    HttpServer::new(move || {
        // On the route, after `.to(…)`: a method the route does not have is not charged.
        App::new().route("/weather", web::get().to(weather).wrap(paid.clone()))
    })
    .bind(("127.0.0.1", port))?
    .run()
    .await?;
    Ok(())
}
