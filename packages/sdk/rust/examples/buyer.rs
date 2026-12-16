//! Pays for one request to an x402 seller on Stellar testnet with the `exact` scheme.
//!
//! Asks the URL, and when the answer is 402 says what its terms ask for, signs the payment when
//! that is within `MAX_AMOUNT`, and asks again.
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
//! | `MAX_AMOUNT`   | `100000`                              | the most to pay, in the token's base units     |

use std::env;

use base64::{engine::general_purpose::STANDARD, Engine};
use stellar_x402::{Buyer, Offer, Signer};

/// The most the example pays unless `MAX_AMOUNT` says otherwise: 0.01 of a token with 7
/// decimals, as USDC and XLM have.
const MAX_AMOUNT: u128 = 100_000;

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
    // The seller names the amount, the token and the account: read them before signing.
    let limit = match env::var("MAX_AMOUNT") {
        Ok(limit) => limit
            .parse()
            .map_err(|_| "MAX_AMOUNT is base units, a whole number")?,
        Err(_) => MAX_AMOUNT,
    };
    let offer = Offer::from_header(required)?;
    eprintln!(
        "asked for {} base units of {} to {}",
        offer.amount, offer.asset, offer.pay_to
    );
    if offer.amount > limit {
        return Err(format!("more than MAX_AMOUNT ({limit}): not paid").into());
    }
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
