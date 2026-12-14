//! The payment gate and a paid request's flow, free of any web framework.
//!
//! A framework's integration tells the gate what a request asked ([`Asked`]) and gets back either
//! the gate's own answer or leave to run the route ([`PaidRoute::before`]); once the route has
//! answered it asks what to do with that answer ([`PaidRoute::after`]). Every answer to the buyer
//! is worded here, so the integrations cannot differ in it.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use crate::{
    overrides, AddressError, Facilitator, FacilitatorError, Listing, Network, PaymentPayload,
    PaymentRequired, PaymentRequirements, Price, ResourceInfo, SettleResponse, Supported,
    VerifyResponse,
};

const PAYMENT_REQUIRED: &str = "PAYMENT-REQUIRED";
const PAYMENT_RESPONSE: &str = "PAYMENT-RESPONSE";
const CACHE_CONTROL: &str = "Cache-Control";
const CONTENT_TYPE: &str = "Content-Type";
/// The longest a [`PaymentGate::lazy`] gate waits for `/supported` inside a request, whatever the
/// facilitator's timeout allows `/verify` and `/settle`: a request without a payment costs its
/// sender nothing, so it must not hold the seller for long.
const LAZY_READ: Duration = Duration::from_secs(5);
/// How much of a route's answer the gate holds unless [`PaidRoute::body_limit`] says otherwise:
/// 2 MiB, axum's own default for a request's body.
const BODY_LIMIT: usize = 2 * 1024 * 1024;

/// Why a gate or a paid route could not be made.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum GateError {
    #[error(transparent)]
    Facilitator(#[from] FacilitatorError),
    #[error("the facilitator does not settle the {scheme} scheme on {network}")]
    Unsupported {
        /// `exact` or `upto`.
        scheme: &'static str,
        network: Network,
    },
    #[error(
        "the facilitator names no receiver authorizer for upto on {network}, \
         so it cannot be asked to settle what a request used"
    )]
    NoReceiverAuthorizer { network: Network },
    #[error(transparent)]
    Address(#[from] AddressError),
}

/// What happened to a payment, for the seller's logs and metrics. The buyer sees none of it
/// beyond what the answer carries.
#[derive(Debug)]
#[non_exhaustive]
pub enum PaymentEvent<'a> {
    /// A payment was settled. `extension_responses` holds the facilitator's answer about the
    /// listing: for `bazaar`, whether the catalog took it.
    Settled(&'a SettleResponse),
    /// The route answered, and the facilitator then refused to settle, or answered
    /// `settlement_pending` again when asked a second time: that transaction was sent and may
    /// still land. The buyer got 402 and the facilitator's `PAYMENT-RESPONSE`.
    SettleRefused(&'a SettleResponse),
    /// The facilitator found the payment invalid, or could not read it (a 400, or a 413 for its
    /// size). The route did not run; the buyer got 402.
    VerifyRefused(&'a VerifyResponse),
    /// The facilitator gave no answer to act on, or refused the seller itself, as with a wrong
    /// API key. The buyer got what `@x402/express` answers: 402 with the error's message, or 502
    /// when the facilitator's answer could not be read or came too late. For the first read of a
    /// [`PaymentGate::lazy`] gate: 502 for those two, else 500.
    FacilitatorFailed(&'a FacilitatorError),
    /// The facilitator of a [`PaymentGate::lazy`] gate answered, and does not settle the route's
    /// scheme on the route's network; for `upto`, also when it names no receiver authorizer. The
    /// route did not run; the buyer got 500, on every request.
    Unsupported(Network),
    /// The route answered without an error status and asked, in its `Settlement-Overrides`
    /// header, to settle an amount that cannot be: over the terms' amount, or not an amount. The
    /// text is the reason the buyer got, in a 402 with a failed `PAYMENT-RESPONSE`. Nothing was
    /// settled.
    OverridesRefused(&'a str),
    /// The route answered without an error status, with a `Settlement-Overrides` header that
    /// asks for no amount: not a JSON object, or one without `amount`. The text is the header's.
    /// The terms' whole amount was then asked of `/settle`, as upstream does: on an `upto` route
    /// the buyer pays the maximum, which a route that meters and misspells the header does not
    /// mean.
    OverridesIgnored(&'a str),
    /// On a route of [`PaymentGate::charge_up_to_signed`]: the facilitator found the payment
    /// valid, and the gate did not sign an amount for it, since it cannot read the buyer's
    /// authorization or that authorization is not for the route's terms. The route did not run;
    /// the buyer got 402.
    #[cfg(feature = "signing")]
    AuthorizationUnread(&'a crate::SigningError),
    /// The route answered without an error status, and its body broke before its end or was
    /// over [`PaidRoute::body_limit`]. Nothing was settled; the buyer got 500.
    BodyFailed(&'a BodyError),
}

/// Why the body of a route's answer could not be held until its end.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum BodyError {
    #[error("the route's answer is over the {limit} bytes the gate holds")]
    TooLarge { limit: usize },
    #[error("the route's answer broke before its end: {0}")]
    Broken(String),
}

type OnEvent = Arc<dyn Fn(&PaymentEvent<'_>) + Send + Sync>;

/// The account that paid for the request, as the facilitator named it. The tower layer puts it
/// in the request's extensions: an axum handler takes it as `Extension<Payer>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payer(pub String);

/// The seller's side of the payments: a facilitator, and what it supports.
#[derive(Clone)]
pub struct PaymentGate {
    facilitator: Facilitator,
    /// Read by `connect`, or by the first request of a `lazy` gate; one for the gate's clones.
    supported: Arc<OnceLock<Supported>>,
    base_url: Option<String>,
    on_event: Option<OnEvent>,
}

impl PaymentGate {
    /// Reads what the facilitator supports. Fails when it cannot be reached, so a seller with a
    /// wrong facilitator URL does not start.
    pub async fn connect(facilitator: Facilitator) -> Result<Self, GateError> {
        let supported = facilitator.supported().await?;
        Ok(Self {
            supported: Arc::new(OnceLock::from(supported)),
            ..Self::lazy(facilitator)
        })
    }

    /// A gate that reads what the facilitator supports on its first request, not now: for a
    /// seller whose start must not wait for the facilitator, such as an AWS Lambda.
    ///
    /// Until a read succeeds, a request to a paid route gets 502 or 500 as `@x402/express`
    /// answers a facilitator it could not read at start, the route does not run, and the next
    /// request reads again. A network the facilitator does not settle on is found then too, not
    /// by [`Self::charge`]: watch for [`PaymentEvent::Unsupported`].
    pub fn lazy(facilitator: Facilitator) -> Self {
        Self {
            facilitator,
            supported: Arc::default(),
            base_url: None,
            on_event: None,
        }
    }

    /// What the facilitator supports, read now when no read has succeeded yet.
    async fn supported(&self) -> Result<&Supported, FacilitatorError> {
        if let Some(supported) = self.supported.get() {
            return Ok(supported);
        }
        // shortcut: a failed read is not remembered, so every request during an outage waits up
        // to LAZY_READ; remember the failure for a moment if such requests pile up.
        let read = self.facilitator.within(LAZY_READ).supported().await?;
        // Two first requests may both read: the first answer is kept.
        Ok(self.supported.get_or_init(|| read))
    }

    /// The seller's public address, such as `https://api.example.com`: the 402 names the resource
    /// by it, and so does the catalog's listing of a route with [`PaidRoute::listing`]. Without
    /// one the URL is `http://` and the request's `Host` header, as upstream builds it: wrong
    /// behind a proxy that ends TLS, and any buyer can choose the `Host`. A listed route behind
    /// TLS needs it.
    pub fn base_url(mut self, url: impl Into<String>) -> Self {
        self.base_url = Some(url.into().trim_end_matches('/').to_owned());
        self
    }

    /// Calls `observe` with every [`PaymentEvent`], on the request's task: keep it quick.
    pub fn on_event(mut self, observe: impl Fn(&PaymentEvent<'_>) + Send + Sync + 'static) -> Self {
        self.on_event = Some(Arc::new(observe));
        self
    }

    /// What charges `price` for a route, paid to `pay_to` on `network`: a tower layer with the
    /// feature `tower`.
    ///
    /// Fails when an address is mistyped or the facilitator does not settle on `network`; a
    /// [`Self::lazy`] gate has not asked yet, and its routes find that on their first request.
    pub fn charge(
        &self,
        network: Network,
        pay_to: impl Into<String>,
        price: Price,
    ) -> Result<PaidRoute, GateError> {
        self.route(PaymentRequirements::exact(network, pay_to, price)?)
    }

    /// What charges a route for what each request used, from nothing up to `max`, with the
    /// `upto` scheme: the buyer authorizes `max`, the route says what it used with
    /// [`SettlementOverrides`](crate::SettlementOverrides), and that amount is settled. A route
    /// that says nothing is settled for `max`.
    ///
    /// The amount is authorized at settlement by the facilitator's own key, the receiver
    /// authorizer it names in `/supported`, so the seller holds no key here either; the seller
    /// trusts the facilitator to settle the amount it was asked for.
    ///
    /// Fails as [`Self::charge`] does, and when the facilitator lists `upto` without that key.
    /// `pay_to` is an account (`G…`) or a contract (`C…`), not a muxed account.
    pub fn charge_up_to(
        &self,
        network: Network,
        pay_to: impl Into<String>,
        max: Price,
    ) -> Result<PaidRoute, GateError> {
        self.route(PaymentRequirements::upto(network, pay_to, max)?)
    }

    /// [`Self::charge_up_to`] in the scheme's self-managed mode (feature `signing`): each amount
    /// is authorized by `authorizer`, a key of the seller's own, and not by the facilitator's.
    /// The 402 names that key's account as the receiver authorizer, and after the route answered
    /// the gate signs the amount with it and sends the signature with `/settle`.
    ///
    /// No facilitator can then settle more than the seller signed, and a buyer's open
    /// authorization can be settled through another facilitator. The key moves no funds, but its
    /// account must exist on the network: a facilitator simulates the settlement from it. A
    /// facilitator that relays no self-managed payments refuses each one at `/verify`.
    #[cfg(feature = "signing")]
    pub fn charge_up_to_signed(
        &self,
        network: Network,
        pay_to: impl Into<String>,
        max: Price,
        authorizer: crate::Signer,
    ) -> Result<PaidRoute, GateError> {
        let terms = PaymentRequirements::upto(network, pay_to, max)?
            .with_receiver_authorizer(authorizer.address());
        let mut route = self.route(terms)?;
        route.authorizer = Some(authorizer);
        Ok(route)
    }

    /// A route for `terms`, refused when the facilitator is known not to settle them.
    fn route(&self, terms: PaymentRequirements) -> Result<PaidRoute, GateError> {
        let network = terms.network();
        if let Some(supported) = self.supported.get() {
            if !supported.lists(&terms) {
                let scheme = terms.scheme();
                return Err(GateError::Unsupported { scheme, network });
            }
            if !supported.supports(&terms) {
                return Err(GateError::NoReceiverAuthorizer { network });
            }
        }
        Ok(PaidRoute {
            gate: self.clone(),
            terms,
            description: None,
            mime_type: None,
            listing: None,
            body_limit: Some(BODY_LIMIT),
            #[cfg(feature = "signing")]
            authorizer: None,
        })
    }
}

/// One route's price and description. With the feature `tower` it is a tower layer:
/// `get(handler).route_layer(paid)` in axum.
#[derive(Clone)]
pub struct PaidRoute {
    gate: PaymentGate,
    /// As `charge` built them: each request adds what the facilitator says about them.
    terms: PaymentRequirements,
    description: Option<String>,
    mime_type: Option<String>,
    listing: Option<Listing>,
    /// How much of the route's answer is held before the payment is settled; `None` for a route
    /// that streams.
    body_limit: Option<usize>,
    /// The seller's own receiver authorizer, for an `upto` route in self-managed mode.
    #[cfg(feature = "signing")]
    authorizer: Option<crate::Signer>,
}

/// What the gate reads of a request. A header that is not text is `None`, as if it were absent.
#[derive(Debug, Clone, Copy, Default)]
pub struct Asked<'a> {
    /// The request's method, in capitals.
    pub method: &'a str,
    /// The path and the query string as the buyer sent them, such as `/weather?city=Warsaw`:
    /// with the prefix of a router this one is nested in.
    pub target: &'a str,
    /// The router's pattern for the route, such as `/assets/{id}/price`, when it has one. A
    /// listed route with a path parameter is cataloged by it.
    pub route: Option<&'a str>,
    /// The `Host` header.
    pub host: Option<&'a str>,
    /// The `PAYMENT-SIGNATURE` header.
    pub payment_signature: Option<&'a str>,
    /// The `Accept` header.
    pub accept: Option<&'a str>,
    /// The `User-Agent` header.
    pub user_agent: Option<&'a str>,
}

/// An answer of the gate's own, to send in place of the route's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub status: u16,
    /// To set on the answer, `Content-Type` among them. Names and values are ASCII.
    pub headers: Vec<(&'static str, String)>,
    pub body: String,
}

/// What [`PaidRoute::before`] decided about a request.
#[derive(Debug)]
#[must_use]
pub enum Before {
    /// Send this and do not run the route: the terms, a refusal, or a facilitator's failure.
    Answer(Answer),
    /// The facilitator found the payment valid: run the route, then call [`PaidRoute::after`].
    Run(Verified),
}

/// A payment the facilitator found valid, not settled yet.
#[derive(Debug)]
pub struct Verified {
    payment: PaymentPayload,
    terms: PaymentRequirements,
    payer: Option<String>,
}

impl Verified {
    /// The account that pays, when the facilitator named it.
    pub fn payer(&self) -> Option<&str> {
        self.payer.as_deref()
    }
}

/// What the gate reads of the route's answer. Every field is set: there is no default, since a
/// status left at zero would count as an answer that is paid for.
#[derive(Debug, Clone, Copy)]
pub struct Answered<'a> {
    pub status: u16,
    /// The `Cache-Control` header; `None` when it is not text.
    pub cache_control: Option<&'a str>,
    /// The `Settlement-Overrides` header, which the integration takes off the answer whatever
    /// the gate decides: it is the route's word to the gate, not to the buyer. A value that is
    /// not text is passed with its other bytes replaced, not left out, so that the gate can
    /// tell the seller it was ignored ([`PaymentEvent::OverridesIgnored`]).
    pub settlement_overrides: Option<&'a str>,
}

/// What [`PaidRoute::after`] decided about the route's answer.
#[derive(Debug)]
#[must_use]
pub enum After {
    /// The route refused or failed: send its answer as it is. Nothing was settled.
    Unsettled,
    /// The payment was settled: send the route's answer with these headers set, in place of any
    /// it has by the same names.
    Paid(Vec<(&'static str, String)>),
    /// The payment was not settled: send this in place of the route's answer.
    Answer(Answer),
}

impl PaidRoute {
    /// What the route gives, in a sentence. The catalog shows it.
    pub fn description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// The media type of the route's answer.
    pub fn mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// Asks a facilitator that catalogs to list the route. The catalog lists it at the URL the
    /// 402 names: set [`PaymentGate::base_url`] for a route behind a proxy that ends TLS.
    pub fn listing(mut self, listing: Listing) -> Self {
        self.listing = Some(listing);
        self
    }

    /// The most bytes of the route's answer that are held while the payment is settled: 2 MiB
    /// unless set. The whole body is held first, as upstream's middleware holds it, so a body
    /// that breaks before its end is not paid for. An answer over the limit is not settled
    /// either: the buyer gets 500 and the seller [`PaymentEvent::BodyFailed`].
    ///
    /// The limit is on bytes, not on time: the gate waits for the body's end however long it
    /// takes, as upstream's middleware does, while the payment's window runs (the terms'
    /// `maxTimeoutSeconds`, 300 seconds, and the expiry the buyer signed). A route slower than
    /// that is served in full and then not settled. Make such a route [`Self::streamed`], or
    /// answer sooner.
    pub fn body_limit(mut self, bytes: usize) -> Self {
        self.body_limit = Some(bytes);
        self
    }

    /// For a route that must stream its answer, such as server-sent events or a large download:
    /// the payment is settled once the answer has its status and headers, and the body is then
    /// passed on as it comes, without a limit. A stream that breaks halfway is still paid for.
    ///
    /// Also for a route whose whole answer can take longer than the terms' `maxTimeoutSeconds`:
    /// held, it would be settled only after the payment's window has closed.
    pub fn streamed(mut self) -> Self {
        self.body_limit = None;
        self
    }

    fn emit(&self, event: PaymentEvent<'_>) {
        if let Some(observe) = &self.gate.on_event {
            observe(&event);
        }
    }

    /// The 402 answer for a request.
    fn required(&self, asked: &Asked<'_>, terms: &PaymentRequirements) -> PaymentRequired {
        let target = asked.target;
        let url = match &self.gate.base_url {
            Some(base_url) => format!("{base_url}{target}"),
            None => format!("http://{}{target}", asked.host.unwrap_or("localhost")),
        };
        let mut resource = ResourceInfo::new(url);
        if let Some(description) = &self.description {
            resource = resource.description(description);
        }
        if let Some(mime_type) = &self.mime_type {
            resource = resource.mime_type(mime_type);
        }
        let required = PaymentRequired::new(resource, vec![terms.clone()]);
        let path = target.split_once('?').map_or(target, |(path, _)| path);
        let route = asked.route.map(|pattern| (pattern, path));
        match &self.listing {
            Some(listing) => required.listed(listing, asked.method, route),
            None => required,
        }
    }

    /// The first half of a paid request: answers a request without a valid payment, and asks the
    /// facilitator to verify one that has it. Nothing is settled here.
    pub async fn before(&self, asked: &Asked<'_>) -> Before {
        let supported = match self.gate.supported().await {
            Ok(supported) => supported,
            Err(error) => {
                self.emit(PaymentEvent::FacilitatorFailed(&error));
                return Before::Answer(match error.is_response_error() {
                    true => facilitator_error(&error),
                    false => internal_error(),
                });
            }
        };
        if !supported.supports(&self.terms) {
            self.emit(PaymentEvent::Unsupported(self.terms.network()));
            return Before::Answer(internal_error());
        }
        let terms = self.terms.clone().with_supported(supported);
        let required = self.required(asked, &terms);
        // A header that cannot be read is no payment, as in upstream's middleware.
        let payment = asked
            .payment_signature
            .and_then(|header| PaymentPayload::from_header(header).ok());
        let Some(payment) = payment else {
            if from_a_browser(asked) {
                return Before::Answer(paywall_page(&required));
            }
            return Before::Answer(payment_required(&required));
        };
        if !payment.accepts(&terms) {
            let required = required.with_error("No matching payment requirements");
            return Before::Answer(payment_required(&required));
        }
        if !payment.echoes(&required) {
            let required = required.with_error("extension_echo_mismatch");
            return Before::Answer(payment_required(&required));
        }

        let verified = match self.gate.facilitator.verify(&payment, &terms).await {
            Ok(verified) => verified,
            Err(error) => {
                self.emit(PaymentEvent::FacilitatorFailed(&error));
                if error.is_response_error() {
                    return Before::Answer(facilitator_error(&error));
                }
                let required = required.with_error(error.upstream_message());
                return Before::Answer(payment_required(&required));
            }
        };
        if !verified.is_valid {
            self.emit(PaymentEvent::VerifyRefused(&verified));
            let required = required.with_reason(verified.invalid_reason.as_deref());
            return Before::Answer(payment_required(&required));
        }
        // A seller that signs the amount finds out now, before it serves, whether it can.
        #[cfg(feature = "signing")]
        if let Err(error) = self.authorized(&payment, &terms, terms.amount()) {
            self.emit(PaymentEvent::AuthorizationUnread(&error));
            // The reasons a facilitator's `/verify` gives for the same entries.
            let reason = match error {
                crate::SigningError::Credentials => {
                    "invalid_upto_stellar_payload_unsupported_credential_type"
                }
                crate::SigningError::Contract => "invalid_upto_stellar_payload_wrong_contract",
                crate::SigningError::Mismatch => "invalid_upto_stellar_payload_auth_mismatch",
                _ => "invalid_upto_stellar_payload_malformed",
            };
            return Before::Answer(payment_required(&required.with_error(reason)));
        }
        Before::Run(Verified {
            payment,
            terms,
            payer: verified.payer,
        })
    }

    /// The seller's authorization of `amount` for `payment`, as base64 XDR, on a route of
    /// [`PaymentGate::charge_up_to_signed`]; `None` on any other route. `terms` are the route's
    /// own, with the maximum as their amount.
    #[cfg(feature = "signing")]
    fn authorized(
        &self,
        payment: &PaymentPayload,
        terms: &PaymentRequirements,
        amount: &str,
    ) -> Result<Option<String>, crate::SigningError> {
        const WHAT: &str = "the upto scheme's settle_upto";
        let Some(authorizer) = &self.authorizer else {
            return Ok(None);
        };
        let malformed = crate::SigningError::Malformed(WHAT);
        let authorization = payment.authorization().ok_or(malformed.clone())?;
        let amount = amount.parse::<i128>().map_err(|_| malformed)?;
        authorizer
            .receiver_authorization(terms, authorization, amount)
            .map(Some)
    }

    /// How many bytes of the route's answer to hold before [`Self::after`]: the whole body must be
    /// read first, and [`Self::body_failed`] called if it breaks or is longer. `None` when the
    /// answer goes on as it comes: an error status, which is not settled, or a route that is
    /// [`Self::streamed`].
    pub fn holds_body(&self, status: u16) -> Option<usize> {
        self.body_limit.filter(|_| sold(status))
    }

    /// In place of [`Self::after`] when the body of the route's answer could not be held whole.
    /// Nothing is settled: the payment is given up, and the answer to send is 500, as a route
    /// that fails gets from upstream's middleware.
    pub fn body_failed(&self, verified: Verified, error: BodyError) -> Answer {
        drop(verified);
        self.emit(PaymentEvent::BodyFailed(&error));
        internal_error()
    }

    /// The second half: settles the payment when the route answered without an error, for the
    /// terms' amount or for the one the route's `Settlement-Overrides` header asks.
    pub async fn after(&self, verified: Verified, answered: &Answered<'_>) -> After {
        // The route refused or failed: nothing was sold, so nothing is settled.
        if !sold(answered.status) {
            return After::Unsettled;
        }
        let cache_control = answered.cache_control;
        let Verified { payment, terms, .. } = verified;
        let asked = answered.settlement_overrides.map_or(Ok(None), |header| {
            overrides::resolve(header, terms.amount(), terms.decimals())
        });
        let amount = match asked {
            Ok(Some(amount)) => amount,
            // As upstream: a header that asks for no amount settles the terms' own. The buyer
            // sees no difference, so the seller is told.
            Ok(None) => {
                if let Some(header) = answered.settlement_overrides {
                    self.emit(PaymentEvent::OverridesIgnored(header));
                }
                terms.amount().to_owned()
            }
            // As upstream: the route ran, and the buyer gets 402 with the reason.
            Err(reason) => {
                self.emit(PaymentEvent::OverridesRefused(&reason));
                let failed = SettleResponse::failed(reason, terms.network().as_str());
                return After::Answer(settlement_failed(&failed));
            }
        };
        #[cfg(feature = "signing")]
        let payment = match self.authorized(&payment, &terms, &amount) {
            Ok(Some(entry)) => payment.with_receiver_authorization(entry),
            Ok(None) => payment,
            // This route's `before` signed for the same payment, so the gate's own integrations
            // never come here: only a payment that another route's `before` verified does.
            Err(error) => {
                self.emit(PaymentEvent::AuthorizationUnread(&error));
                let reason = "invalid_upto_stellar_payload_receiver_authorization".to_owned();
                let failed = SettleResponse::failed(reason, terms.network().as_str());
                return After::Answer(settlement_failed(&failed));
            }
        };
        let terms = terms.with_amount(amount);
        match self.gate.facilitator.settle(&payment, &terms).await {
            Ok(settled) if settled.success => {
                self.emit(PaymentEvent::Settled(&settled));
                After::Paid(vec![
                    (PAYMENT_RESPONSE, settled.to_header()),
                    (CACHE_CONTROL, private(cache_control)),
                ])
            }
            Ok(settled) => {
                self.emit(PaymentEvent::SettleRefused(&settled));
                After::Answer(settlement_failed(&settled))
            }
            Err(error) => {
                self.emit(PaymentEvent::FacilitatorFailed(&error));
                if error.is_response_error() {
                    return After::Answer(facilitator_error(&error));
                }
                let network = terms.network().as_str();
                let failed = SettleResponse::failed(error.upstream_message(), network);
                After::Answer(settlement_failed(&failed))
            }
        }
    }
}

/// Whether a route that answers `status` sold what it charges for: not when it refused or failed.
fn sold(status: u16) -> bool {
    !(400..600).contains(&status)
}

/// Upstream's `isWebBrowser`: a request that takes HTML from a browser's user agent.
fn from_a_browser(asked: &Asked<'_>) -> bool {
    asked.accept.unwrap_or("").contains("text/html")
        && asked.user_agent.unwrap_or("").contains("Mozilla")
}

/// `@x402/core` 2.34.0's `FALLBACK_PAYWALL_HTML` (Apache-2.0, x402 Foundation): the page a browser
/// gets for a scheme without an in-browser paywall, as Stellar is upstream.
const PAYWALL_PAGE: &str = r#"<!DOCTYPE html>
<html>
  <head>
    <title>Payment Required</title>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
  </head>
  <body>
    <div style="max-width: 600px; margin: 50px auto; padding: 20px; font-family: system-ui, -apple-system, sans-serif;">
      <h1>Payment Required</h1>
      <p>This resource is protected by the x402 payment protocol.</p>
      <p style="margin-top: 2rem; padding: 1rem; background: #fef3c7; border-radius: 0.5rem;">
        <strong>Note to developers:</strong> install <code>@x402/paywall</code> to enable
        the in-browser wallet connection and payment UI. Programmatic clients should read
        the payment requirements from the 402 response headers and JSON body.
      </p>
    </div>
  </body>
</html>"#;

fn paywall_page(required: &PaymentRequired) -> Answer {
    Answer {
        status: 402,
        headers: vec![
            (CONTENT_TYPE, "text/html".to_owned()),
            (PAYMENT_REQUIRED, required.to_header()),
            (CACHE_CONTROL, "no-store".to_owned()),
        ],
        body: PAYWALL_PAGE.to_owned(),
    }
}

/// The route's `Cache-Control` with `private` added, as upstream does: a shared cache must not
/// keep a paid answer and its `PAYMENT-RESPONSE`.
fn private(route: Option<&str>) -> String {
    let Some(value) = route else {
        return "private".to_owned();
    };
    let is_private = value
        .split(',')
        .any(|directive| directive.trim().eq_ignore_ascii_case("private"));
    if is_private {
        return value.to_owned();
    }
    format!("{value}, private")
}

fn json_answer(status: u16, body: &Value) -> Answer {
    Answer {
        status,
        headers: vec![(CONTENT_TYPE, "application/json".to_owned())],
        body: body.to_string(),
    }
}

/// 402 with the terms, and the refusal's reason in the body too, as `@x402/core` 2.34.0's
/// `createHTTPResponse`. No cache may keep it.
fn payment_required(required: &PaymentRequired) -> Answer {
    let body = match required.error() {
        Some(error) => json!({ "error": error }),
        None => json!({}),
    };
    let mut answer = json_answer(402, &body);
    answer.headers.extend([
        (PAYMENT_REQUIRED, required.to_header()),
        (CACHE_CONTROL, "no-store".to_owned()),
    ]);
    answer
}

/// 402 with the failed settlement in `PAYMENT-RESPONSE` and an empty body, as upstream's
/// `buildSettlementFailureResponse`. The route's answer is not sent.
fn settlement_failed(settled: &SettleResponse) -> Answer {
    let mut answer = json_answer(402, &json!({}));
    answer.headers.extend([
        (PAYMENT_RESPONSE, settled.to_header()),
        (CACHE_CONTROL, "no-store".to_owned()),
    ]);
    answer
}

/// Upstream's answer to a `FacilitatorResponseError`: 502 and the error's message.
fn facilitator_error(error: &FacilitatorError) -> Answer {
    json_answer(502, &json!({ "error": error.upstream_message() }))
}

/// Upstream's `sendInternalError`: its answer to a facilitator it could not read at start, for
/// every failure that `facilitator_error` does not answer. Also the answer when a route's body
/// could not be held.
fn internal_error() -> Answer {
    json_answer(500, &json!({ "error": "Internal Server Error" }))
}
