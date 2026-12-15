//! The seller of the guide `docs/guides/rust-seller.md`: one paid route on testnet, priced in
//! testnet XLM so that friendbot's accounts can sell and pay with nothing else set up. The guide
//! prints this file; keep the two equal.
//!
//! ```bash
//! SELLER_ADDRESS=G... cargo run --example quickstart
//! ```
//!
//! `X402_API_KEY`, when set, is the facilitator's API key.

use axum::{routing::get, Router};
use stellar_x402::axum::{PaymentEvent, PaymentGate};
use stellar_x402::{Facilitator, Network, Price};

/// Testnet's XLM as a token contract (its Stellar Asset Contract).
const TESTNET_XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let seller = std::env::var("SELLER_ADDRESS")?;

    // The facilitator checks each payment, settles it on chain and pays the network fee.
    let mut facilitator = Facilitator::new("https://x402-facilitator.sorobanscan.com")?;
    if let Ok(key) = std::env::var("X402_API_KEY") {
        facilitator = facilitator.with_api_key(key);
    }
    let gate = PaymentGate::connect(facilitator)
        .await?
        .on_event(|event| match event {
            PaymentEvent::Settled(settled) => eprintln!("paid: {}", settled.transaction),
            other => eprintln!("{other:?}"),
        });

    // 1000 base units of XLM (7 decimals): 0.0001 XLM for each request.
    let paid = gate.charge(
        Network::Testnet,
        seller.as_str(),
        Price::token(TESTNET_XLM, 1000)?,
    )?;

    let app = Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:4020").await?;
    eprintln!("selling http://localhost:4020/weather, paid to {seller}");
    axum::serve(listener, app).await?;
    Ok(())
}
