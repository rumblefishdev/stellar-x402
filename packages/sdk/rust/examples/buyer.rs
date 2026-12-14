//! Pays for one request to an x402 seller on Stellar testnet with the `exact` scheme.
//!
//! Asks the URL, and when the answer is 402 signs the payment its terms ask for and asks again.
//! The account needs the token the seller prices in: for `examples/weather.rs` a USDC trustline
//! and 0.001 testnet USDC (from Circle's faucet).
//!
//! ```bash
//! BUYER_SECRET=S... cargo run --features signing --example buyer -- "http://localhost:4020/weather?city=Warsaw"
//! ```
//!
//! | Variable       | Default                               | Meaning                                        |
//! | -------------- | ------------------------------------- | ---------------------------------------------- |
//! | `BUYER_SECRET` | required                              | secret seed of the testnet account to pay from |
//! | `RPC_URL`      | `https://soroban-testnet.stellar.org` | Soroban RPC to simulate the transfer on        |

use std::env;

use base64::{engine::general_purpose::STANDARD, Engine};
use stellar_x402::{Buyer, Signer};

#[tokio::main]
async fn main() {
    if let Err(error) = pay().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

async fn pay() -> Result<(), Box<dyn std::error::Error>> {
    let url = env::args().nth(1).ok_or("give the URL to pay for")?;
    let secret = env::var("BUYER_SECRET").map_err(|_| "set BUYER_SECRET to a secret seed (S…)")?;
    let mut buyer = Buyer::new(Signer::from_secret(&secret)?);
    if let Ok(rpc) = env::var("RPC_URL") {
        buyer = buyer.rpc_url(rpc);
    }
    eprintln!("paying from {}", buyer.address());

    let http = reqwest::Client::new();
    let unpaid = http.get(&url).send().await?;
    if unpaid.status() != 402 {
        eprintln!("{}: nothing to pay", unpaid.status());
        println!("{}", unpaid.text().await?);
        return Ok(());
    }
    let required = unpaid
        .headers()
        .get("payment-required")
        .ok_or("a 402 without the PAYMENT-REQUIRED header")?
        .to_str()?;
    let payment = buyer.pay(required).await?;

    let paid = http
        .get(&url)
        .header("PAYMENT-SIGNATURE", payment)
        .send()
        .await?;
    let status = paid.status();
    // What the facilitator did with the payment, the transaction's hash in it.
    let settled = paid.headers().get("payment-response").cloned();
    let body = paid.text().await?;
    match settled.and_then(|header| STANDARD.decode(header.as_bytes()).ok()) {
        Some(settled) => eprintln!("{status}: {}", String::from_utf8_lossy(&settled)),
        None => eprintln!("{status}: no PAYMENT-RESPONSE"),
    }
    println!("{body}");
    Ok(())
}
