//! Charge for an HTTP route with x402 payments on Stellar.
//!
//! A seller answers a request that carries no payment with 402 and its terms, and checks and
//! settles the payment that follows through a facilitator. The seller signs nothing and holds no
//! key: the buyer signs, and the facilitator pays the network fee.
//!
//! A route has a price ([`PaymentGate::charge`], the `exact` scheme) or a maximum, of which each
//! request pays what it used ([`PaymentGate::charge_up_to`] and [`SettlementOverrides`], the
//! `upto` scheme).
//!
//! With the feature `signing` the crate also signs: a `Buyer` pays a seller's 402 with the
//! `exact` scheme, or with `upto` up to a limit it was given (`Offer` reads what it asks first),
//! and a seller may authorize each `upto` amount with its own key
//! (`PaymentGate::charge_up_to_signed`) in place of the facilitator's.
//!
//! [`PaymentGate`] does all of it for a route, in two halves a web framework's integration calls
//! around the route: [`PaidRoute::before`] and [`PaidRoute::after`], with the route's whole body
//! read between them ([`PaidRoute::holds_body`]). With the feature `tower` a
//! [`PaidRoute`] is a tower layer on the `http` crate's types ([`tower`]); the feature `axum`, on
//! by default, adds what axum's router knows about a request ([`axum`]). With the feature `actix`
//! it is actix-web middleware (`stellar_x402::actix`).
//!
//! The parts are here to build on too: the 402 answer ([`PaymentRequired`]) with its `bazaar`
//! listing ([`Listing`]), the buyer's payment ([`PaymentPayload`]) and the facilitator's client
//! ([`Facilitator`]).

#[cfg(feature = "actix")]
pub mod actix;
#[cfg(feature = "axum")]
pub mod axum;
mod bazaar;
#[cfg(feature = "signing")]
mod buyer;
mod facilitator;
mod gate;
mod network;
mod overrides;
mod payment;
mod price;
#[cfg(feature = "signing")]
mod signing;
mod terms;
#[cfg(feature = "tower")]
pub mod tower;

pub use bazaar::Listing;
#[cfg(feature = "signing")]
pub use buyer::{Buyer, BuyerError, Offer, Scheme};
pub use facilitator::{Facilitator, FacilitatorError, SettleResponse, VerifyResponse};
pub use gate::{
    After, Answer, Answered, Asked, Before, BodyError, GateError, PaidRoute, Payer, PaymentEvent,
    PaymentGate, Verified,
};
pub use network::Network;
pub use overrides::SettlementOverrides;
pub use payment::{PaymentHeaderError, PaymentPayload};
pub use price::{Price, PriceError};
#[cfg(feature = "signing")]
pub use signing::{Signer, SigningError};
pub use terms::{
    AddressError, PaymentRequired, PaymentRequirements, ResourceInfo, Supported, SupportedKind,
};

/// Compiles the README's examples as doc tests, so they stay true. They use the axum layer.
#[cfg(all(doctest, feature = "axum"))]
#[doc = include_str!("../README.md")]
struct ReadmeExamples;
