//! Charges for an actix-web route (feature `actix`): [`PaidRoute`] is the middleware.
//!
//! ```no_run
//! use actix_web::{web, App, HttpServer};
//! use stellar_x402::actix::PaymentGate;
//! use stellar_x402::{Facilitator, Network, Price};
//!
//! # async fn serve() -> Result<(), Box<dyn std::error::Error>> {
//! let facilitator = Facilitator::new("https://x402-facilitator.sorobanscan.com")?;
//! let gate = PaymentGate::connect(facilitator).await?;
//! let paid = gate.charge(
//!     Network::Testnet,
//!     "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
//!     Price::usdc("0.001")?,
//! )?;
//! HttpServer::new(move || {
//!     App::new().route("/weather", web::get().to(|| async { "14 °C" }).wrap(paid.clone()))
//! })
//! .bind(("127.0.0.1", 4020))?
//! .run()
//! .await?;
//! # Ok(())
//! # }
//! ```
//!
//! **On the route, after `.to(…)`:** `web::get().to(handler).wrap(paid)`. That is axum's
//! `route_layer`: only the route's own method is charged, and a `POST` or a browser's `OPTIONS`
//! gets actix's own answer, 405. On a resource, a scope or the `App`, `wrap` also answers 402 to
//! a method the route does not have. The other order, `.wrap(paid).to(handler)`, panics
//! when the route is built; actix-web before 4.14 dropped the middleware there without a word
//! and served the route unpaid, which is one reason the feature asks for 4.14.
//!
//! The answers are the ones the tower layer gives ([`crate::tower`]), from the same core: the
//! 402 and its terms, the route held whole until the payment is settled
//! ([`PaidRoute::body_limit`], [`PaidRoute::streamed`]), and `Settlement-Overrides` read and
//! taken off the route's answer. What actix does in its own way:
//!
//! - A handler reads who paid with `Option<web::ReqData<Payer>>`.
//! - The route's pattern is the one actix matched (`ServiceRequest::match_pattern`), a scope's
//!   prefix included, so a listed route with a path parameter is cataloged once. A pattern with
//!   a regex (`{id:\d+}`) or a tail (`{tail:.*}`) gets no template: such a route is listed by
//!   each URL that is paid.
//! - actix does not answer `HEAD` with a `GET` route: a `HEAD` request is not charged unless the
//!   route is registered for it.
//! - A gate is `Send` and `Sync`: make it once, before `HttpServer::new`, and clone the
//!   [`PaidRoute`] into the factory, so every worker shares one `/supported`.

use std::future::{ready, Future, Ready};
use std::pin::Pin;
use std::rc::Rc;

use actix_web::body::{to_bytes_limited, BoxBody, EitherBody, MessageBody};
use actix_web::dev::{forward_ready, Service, ServiceRequest, ServiceResponse, Transform};
use actix_web::http::header::{
    HeaderMap, HeaderName, HeaderValue, InvalidHeaderValue, TryIntoHeaderPair, ACCEPT,
    CACHE_CONTROL, HOST, USER_AGENT,
};
use actix_web::http::StatusCode;
use actix_web::{Error, HttpMessage, HttpResponse};

use crate::gate::{After, Answer, Answered, Asked, Before};
use crate::SettlementOverrides;

pub use crate::gate::{BodyError, GateError, PaidRoute, Payer, PaymentEvent, PaymentGate};

const PAYMENT_SIGNATURE: HeaderName = HeaderName::from_static("payment-signature");
const SETTLEMENT_OVERRIDES: HeaderName = HeaderName::from_static("settlement-overrides");

impl<S, B> Transform<S, ServiceRequest> for PaidRoute
where
    S: Service<ServiceRequest, Response = ServiceResponse<B>, Error = Error> + 'static,
    B: MessageBody + 'static,
{
    /// Left: the route's own body, passed on as it comes. Right: an answer of the gate's, or the
    /// route's body once it was held whole.
    type Response = ServiceResponse<EitherBody<B>>;
    type Error = Error;
    type Transform = PaidService<S>;
    type InitError = ();
    type Future = Ready<Result<Self::Transform, ()>>;

    fn new_transform(&self, route: S) -> Self::Future {
        ready(Ok(PaidService {
            paid: Rc::new(self.clone()),
            route: Rc::new(route),
        }))
    }
}

/// A route behind its [`PaidRoute`], in actix-web.
pub struct PaidService<S> {
    paid: Rc<PaidRoute>,
    route: Rc<S>,
}

impl<S, B> Service<ServiceRequest> for PaidService<S>
where
    S: Service<ServiceRequest, Response = ServiceResponse<B>, Error = Error> + 'static,
    B: MessageBody + 'static,
{
    type Response = ServiceResponse<EitherBody<B>>;
    type Error = Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Error>>>>;

    forward_ready!(route);

    fn call(&self, request: ServiceRequest) -> Self::Future {
        let (paid, route) = (self.paid.clone(), self.route.clone());
        Box::pin(async move { handle(&paid, request, &*route).await })
    }
}

async fn handle<S, B>(
    paid: &PaidRoute,
    request: ServiceRequest,
    route: &S,
) -> Result<ServiceResponse<EitherBody<B>>, Error>
where
    S: Service<ServiceRequest, Response = ServiceResponse<B>, Error = Error>,
    B: MessageBody + 'static,
{
    // The pattern actix matched, a scope's prefix included.
    let pattern = request.match_pattern();
    let before = {
        let headers = request.headers();
        let target = request.uri().path_and_query();
        let asked = Asked {
            method: request.method().as_str(),
            target: target.map_or("/", |target| target.as_str()),
            route: pattern.as_deref(),
            host: text(headers, &HOST),
            payment_signature: text(headers, &PAYMENT_SIGNATURE),
            accept: text(headers, &ACCEPT),
            user_agent: text(headers, &USER_AGENT),
        };
        paid.before(&asked).await
    };
    let verified = match before {
        Before::Answer(answer) => {
            return Ok(request
                .into_response(response(answer))
                .map_into_right_body())
        }
        Before::Run(verified) => verified,
    };
    if let Some(payer) = verified.payer() {
        request.extensions_mut().insert(Payer(payer.to_owned()));
    }

    let mut answered = route.call(request).await?;
    let status = answered.status().as_u16();
    let cache_control = text(answered.headers(), &CACHE_CONTROL).map(str::to_owned);
    // The route's word to the gate, never sent to the buyer.
    let overrides = answered.headers_mut().remove(&SETTLEMENT_OVERRIDES).next();
    // Not text: passed on as it reads, so that the gate tells the seller it was ignored.
    let overrides = overrides.map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned());
    let answer = Answered {
        status,
        cache_control: cache_control.as_deref(),
        settlement_overrides: overrides.as_deref(),
    };
    let Some(limit) = paid.holds_body(status) else {
        // An error status, or a route that streams: the body goes on as it comes.
        return Ok(match paid.after(verified, &answer).await {
            After::Unsettled => answered.map_into_left_body(),
            After::Paid(headers) => {
                set(answered.headers_mut(), headers);
                answered.map_into_left_body()
            }
            After::Answer(answer) => answered
                .into_response(response(answer))
                .map_into_right_body(),
        });
    };
    // Held whole before the payment is settled, so a body that breaks is not paid for.
    let (request, answered) = answered.into_parts();
    let (mut head, body) = answered.into_parts();
    let body = match to_bytes_limited(body, limit).await {
        Ok(Ok(body)) => body,
        Ok(Err(broken)) => {
            let broken: Box<dyn std::error::Error> = broken.into();
            let error = BodyError::Broken(broken.to_string());
            let answer = response(paid.body_failed(verified, error));
            return Ok(ServiceResponse::new(request, answer).map_into_right_body());
        }
        Err(_over) => {
            let answer = response(paid.body_failed(verified, BodyError::TooLarge { limit }));
            return Ok(ServiceResponse::new(request, answer).map_into_right_body());
        }
    };
    let answer = match paid.after(verified, &answer).await {
        After::Unsettled => head.set_body(BoxBody::new(body)),
        After::Paid(headers) => {
            set(head.headers_mut(), headers);
            head.set_body(BoxBody::new(body))
        }
        After::Answer(answer) => response(answer),
    };
    Ok(ServiceResponse::new(request, answer).map_into_right_body())
}

fn text<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn set(onto: &mut HeaderMap, headers: Vec<(&'static str, String)>) {
    for (name, value) in headers {
        // `from_bytes` and not `from_static`, which refuses a capital letter: the gate's names
        // are written `PAYMENT-RESPONSE` and `Cache-Control`.
        let name = HeaderName::from_bytes(name.as_bytes()).expect("the gate's header names");
        let value = HeaderValue::from_str(&value).expect("the gate's header values are ASCII");
        onto.insert(name, value);
    }
}

fn response(answer: Answer) -> HttpResponse {
    let status = StatusCode::from_u16(answer.status).expect("the gate answers 402, 500 or 502");
    let mut response = HttpResponse::with_body(status, BoxBody::new(answer.body));
    set(response.headers_mut(), answer.headers);
    response
}

/// What a route used, as a header of its answer:
/// `HttpResponse::Ok().insert_header(SettlementOverrides::base_units(1250))`.
impl TryIntoHeaderPair for SettlementOverrides {
    type Error = InvalidHeaderValue;

    fn try_into_pair(self) -> Result<(HeaderName, HeaderValue), Self::Error> {
        Ok((
            SETTLEMENT_OVERRIDES,
            HeaderValue::from_str(&self.to_header())?,
        ))
    }
}
