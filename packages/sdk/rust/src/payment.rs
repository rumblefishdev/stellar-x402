//! The buyer's payment, as the `PAYMENT-SIGNATURE` header carries it.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{PaymentRequired, PaymentRequirements};

/// A payment a buyer's client signed for one of the seller's terms.
///
/// Kept as the JSON it arrived in and passed to the facilitator unchanged: the seller reads only
/// which terms it was made for.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct PaymentPayload(Map<String, Value>);

/// Why a `PAYMENT-SIGNATURE` header was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum PaymentHeaderError {
    #[error("the PAYMENT-SIGNATURE header is not base64")]
    NotBase64,
    #[error("the PAYMENT-SIGNATURE header does not hold a payment")]
    NotAPayment,
    #[error("the payment is not x402 version 2")]
    UnsupportedVersion,
}

impl PaymentPayload {
    /// Reads the value of the `PAYMENT-SIGNATURE` header: a payment as JSON, in base64.
    pub fn from_header(header: &str) -> Result<Self, PaymentHeaderError> {
        let bytes = STANDARD
            .decode(header.trim())
            .map_err(|_| PaymentHeaderError::NotBase64)?;
        let Ok(Value::Object(payment)) = serde_json::from_slice(&bytes) else {
            return Err(PaymentHeaderError::NotAPayment);
        };
        match payment.get("x402Version") {
            Some(version) if version.as_u64() == Some(2) => Ok(Self(payment)),
            Some(_) => Err(PaymentHeaderError::UnsupportedVersion),
            None => Err(PaymentHeaderError::NotAPayment),
        }
    }

    /// Whether the payment was made for `terms`, by upstream's rule: the terms it echoes equal
    /// the seller's in every field but `extra`, and hold everything the seller's `extra` holds.
    pub fn accepts(&self, terms: &PaymentRequirements) -> bool {
        let (Ok(Value::Object(mut ours)), Some(Value::Object(echoed))) =
            (serde_json::to_value(terms), self.0.get("accepted"))
        else {
            return false;
        };
        let mut echoed = echoed.clone();
        let our_extra = ours.remove("extra");
        let echoed_extra = echoed.remove("extra");
        if ours != echoed {
            return false;
        }
        match our_extra {
            Some(Value::Object(our_extra)) => our_extra.iter().all(|(key, value)| {
                echoed_extra.as_ref().and_then(|extra| extra.get(key)) == Some(value)
            }),
            _ => true,
        }
    }

    /// The buyer's signed authorization of an `upto` payment, as base64 XDR.
    #[cfg(feature = "signing")]
    pub(crate) fn authorization(&self) -> Option<&str> {
        self.0.get("payload")?.get("authorization")?.as_str()
    }

    /// The payment as `/settle` gets it in the `upto` scheme's self-managed mode: with the
    /// seller's own authorization of the amount beside the buyer's.
    #[cfg(feature = "signing")]
    pub(crate) fn with_receiver_authorization(mut self, entry: String) -> Self {
        if let Some(Value::Object(payload)) = self.0.get_mut("payload") {
            payload.insert("receiverAuthorization".to_owned(), Value::String(entry));
        }
        self
    }

    /// Whether the extensions the payment echoes are the ones `required` advertised, by
    /// upstream's rule (`validateExtensions` in `@x402/core`): for each extension the payment
    /// names that the seller advertised, the echoed `info` holds everything the advertised `info`
    /// holds, and may hold more. The `schema` is not compared, and an extension the seller did
    /// not advertise is taken as it is, except a builder code that carries the server's field
    /// `a`, which is refused when the seller advertised none. A payment without extensions
    /// passes.
    ///
    /// The catalog reads a listing from the seller's own 402 and not from the payment, so this
    /// guards no listing of ours; it is here because upstream's middleware refuses such a payment.
    pub fn echoes(&self, required: &PaymentRequired) -> bool {
        let Some(Value::Object(echoed)) = self.0.get("extensions") else {
            return true;
        };
        echoed.iter().all(|(name, echoed)| {
            let advertised = required.extensions().get(name).map(info_of);
            let echoed = info_of(echoed);
            if advertised.is_some_and(|advertised| !holds(advertised, echoed)) {
                return false;
            }
            // Upstream's one server-owned field: a `builder-code`'s `a` must be the advertised
            // one, and this crate advertises no builder code. Its additive field `s` matters
            // only to a seller that advertises one.
            let server_owned = echoed
                .as_object()
                .and_then(|echoed| echoed.get("a"))
                .filter(|_| name == BUILDER_CODE);
            match (server_owned, advertised.and_then(|info| info.get("a"))) {
                (Some(echoed), Some(advertised)) => js_equal(advertised, echoed),
                (Some(_), None) => false,
                (None, _) => true,
            }
        })
    }
}

const BUILDER_CODE: &str = "builder-code";

/// Upstream's `getExtensionInfo`: an extension's `info` when it has one, else the value itself.
fn info_of(extension: &Value) -> &Value {
    extension
        .as_object()
        .and_then(|extension| extension.get("info"))
        .unwrap_or(extension)
}

/// Upstream's `objectContainsSubset`: every key of an object in `expected` is in `actual` with a
/// value that holds it too; anything else, an array included, must be equal.
fn holds(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => expected
            .iter()
            .all(|(key, value)| actual.get(key).is_some_and(|actual| holds(value, actual))),
        (Value::Object(_), _) => false,
        _ => js_equal(expected, actual),
    }
}

/// Equal as upstream's `deepEqual` finds two values JavaScript read from JSON: a number by its
/// value, so `14` equals `14.0`, and an object whatever the order of its keys.
fn js_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| js_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| js_equal(a, b)))
        }
        _ => a == b,
    }
}
