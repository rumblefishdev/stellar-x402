//! A tower layer that charges for a route, on the `http` crate's types: for axum, for hyper
//! behind `hyper_util`'s `TowerToHyperService`, and for any other server built on tower.
//!
//! [`PaidRoute`] is the layer. It wraps a service that takes an `http::Request` and answers an
//! `http::Response` whose body can be made from bytes, as `http_body_util::Full` and axum's
//! `Body` can: the gate's own answers (the 402, a facilitator's failure) are built that way.
//!
//! The layer knows no router, so the 402 names the resource by the request's own path. The
//! feature `axum` adds what axum's router knows: see [`crate::axum`].

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use bytes::Bytes;
use http::header::{HeaderName, ACCEPT, CACHE_CONTROL, HOST, USER_AGENT};
use http::{HeaderMap, HeaderValue, Request, Response, StatusCode};
use tower_layer::Layer;
use tower_service::Service;

use crate::gate::{After, Answer, Asked, Before};
use crate::{PaidRoute, Payer};

const PAYMENT_SIGNATURE: &str = "PAYMENT-SIGNATURE";

impl<S> Layer<S> for PaidRoute {
    type Service = PaidService<S>;

    fn layer(&self, route: S) -> Self::Service {
        PaidService {
            paid: Arc::new(self.clone()),
            route,
        }
    }
}

/// A route behind its [`PaidRoute`].
#[derive(Clone)]
pub struct PaidService<S> {
    paid: Arc<PaidRoute>,
    route: S,
}

impl<S, ReqBody, ResBody> Service<Request<ReqBody>> for PaidService<S>
where
    S: Service<Request<ReqBody>, Response = Response<ResBody>> + Clone + Send + 'static,
    S::Future: Send,
    ReqBody: Send + 'static,
    ResBody: From<Bytes> + Send + 'static,
{
    type Response = Response<ResBody>;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, context: &mut Context<'_>) -> Poll<Result<(), S::Error>> {
        self.route.poll_ready(context)
    }

    fn call(&mut self, request: Request<ReqBody>) -> Self::Future {
        let paid = self.paid.clone();
        // The clone that was polled ready takes the call; a fresh one waits for the next.
        let fresh = self.route.clone();
        let route = std::mem::replace(&mut self.route, fresh);
        Box::pin(handle(paid, request, route))
    }
}

async fn handle<S, ReqBody, ResBody>(
    paid: Arc<PaidRoute>,
    mut request: Request<ReqBody>,
    mut route: S,
) -> Result<Response<ResBody>, S::Error>
where
    S: Service<Request<ReqBody>, Response = Response<ResBody>>,
    ResBody: From<Bytes>,
{
    let verified = match paid.before(&asked(&request)).await {
        Before::Answer(answer) => return Ok(response(answer)),
        Before::Run(verified) => verified,
    };
    if let Some(payer) = verified.payer() {
        request.extensions_mut().insert(Payer(payer.to_owned()));
    }

    let mut answered = route.call(request).await?;
    let status = answered.status().as_u16();
    let cache_control = text(answered.headers(), CACHE_CONTROL).map(str::to_owned);
    match paid.after(verified, status, cache_control.as_deref()).await {
        After::Unsettled => Ok(answered),
        After::Paid(headers) => {
            set(answered.headers_mut(), headers);
            Ok(answered)
        }
        After::Answer(answer) => Ok(response(answer)),
    }
}

/// What the gate reads of `request`.
fn asked<B>(request: &Request<B>) -> Asked<'_> {
    #[cfg(feature = "axum")]
    let (uri, route) = crate::axum::routed(request);
    #[cfg(not(feature = "axum"))]
    let (uri, route) = (request.uri(), None);
    let headers = request.headers();
    Asked {
        method: request.method().as_str(),
        target: uri.path_and_query().map_or("/", |target| target.as_str()),
        route,
        host: text(headers, HOST),
        payment_signature: headers
            .get(PAYMENT_SIGNATURE)
            .and_then(|value| value.to_str().ok()),
        accept: text(headers, ACCEPT),
        user_agent: text(headers, USER_AGENT),
    }
}

fn text(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

fn set(onto: &mut HeaderMap, headers: Vec<(&'static str, String)>) {
    for (name, value) in headers {
        // The gate's header names are constants and its values base64 or fixed words; a route's
        // own `Cache-Control`, passed back with `private` added, was read as text.
        let value = HeaderValue::from_str(&value).expect("the gate's header values are ASCII");
        onto.insert(name, value);
    }
}

fn response<B: From<Bytes>>(answer: Answer) -> Response<B> {
    let mut response = Response::new(B::from(Bytes::from(answer.body)));
    *response.status_mut() =
        StatusCode::from_u16(answer.status).expect("the gate answers 402, 500 or 502");
    set(response.headers_mut(), answer.headers);
    response
}
