//! Charges for an axum route: the tower layer of [`crate::tower`], with what axum's router knows
//! about the request.
//!
//! ```no_run
//! use axum::{routing::get, Router};
//! use stellar_x402::axum::PaymentGate;
//! use stellar_x402::{Facilitator, Network, Price};
//!
//! # async fn app() -> Result<Router, Box<dyn std::error::Error>> {
//! let facilitator = Facilitator::new("https://x402-facilitator.sorobanscan.com")?;
//! let gate = PaymentGate::connect(facilitator).await?;
//! let paid = gate.charge(
//!     Network::Testnet,
//!     "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
//!     Price::usdc("0.001")?,
//! )?;
//! Ok(Router::new().route("/weather", get(|| async { "14 °C" }).route_layer(paid)))
//! # }
//! ```
//!
//! [`PaymentGate::connect`] asks the facilitator at start; [`PaymentGate::lazy`] on the first
//! request, for a seller whose start must not wait, such as an AWS Lambda.
//!
//! `route_layer`, not `layer`: `layer` also wraps the answer to a method the route does not have,
//! so a `POST` or a browser's `OPTIONS` would get 402 in place of 405.
//!
//! A request without a payment gets 402 and the terms. A request with one is checked by the
//! facilitator, then the route runs, and only when the route answers without an error is the
//! payment settled: a request the route refuses costs the buyer nothing.
//!
//! The route's whole answer is held, up to [`PaidRoute::body_limit`], before the payment is
//! settled, as upstream's middleware holds it: a body that breaks before its end is not paid for.
//! A route that must stream says so with [`PaidRoute::streamed`], and is settled once its answer
//! has its status and headers.
//!
//! Every answer the layer gives the buyer is the one `@x402/express` 2.34.0 gives for the same
//! request and the same facilitator answer: status, `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`,
//! `Cache-Control` and body, its error messages word for word.
//!
//! With this feature on, the layer reads two things axum's router leaves in a request: the
//! route's pattern (`MatchedPath`), so a listed route with a path parameter is cataloged once,
//! by its template, and the URI before any `nest` cut its prefix (`OriginalUri`), so the 402
//! names the resource by its full path.

use ::axum::extract::{MatchedPath, OriginalUri};
use ::axum::http::{Request, Uri};

pub use crate::gate::{BodyError, GateError, PaidRoute, Payer, PaymentEvent, PaymentGate};
pub use crate::tower::PaidService;

/// The request's URI as the buyer sent it and the pattern of the route that matched it, when
/// axum's router handled the request.
pub(crate) fn routed<B>(request: &Request<B>) -> (&Uri, Option<&str>) {
    let extensions = request.extensions();
    let uri = extensions
        .get::<OriginalUri>()
        .map_or(request.uri(), |uri| &uri.0);
    (
        uri,
        extensions.get::<MatchedPath>().map(MatchedPath::as_str),
    )
}
