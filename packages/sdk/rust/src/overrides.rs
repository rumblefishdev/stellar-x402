//! The amount a route asks to settle, in place of the terms' own: upstream's settlement
//! overrides.
//!
//! A route behind an `upto` price says what the request used by setting the
//! `Settlement-Overrides` header on its answer, as a route does with `@x402/express`'s
//! `setSettlementOverrides`. The gate reads the header, takes it off the answer and settles that
//! amount.

use serde_json::{json, Value};

use crate::price::USDC_DECIMALS;
use crate::PriceError;

/// What a route asks the gate to settle: an amount from nothing up to the terms' amount.
///
/// ```
/// use stellar_x402::SettlementOverrides;
///
/// let used = SettlementOverrides::base_units(1250);
/// assert_eq!(used.to_header(), r#"{"amount":"1250"}"#);
/// ```
///
/// The header's value is upstream's, so a route may also write it by hand: `{"amount": "…"}`
/// with base units (`"1250"`), a share of the terms' amount with at most two decimals (`"50%"`,
/// rounded down) or dollars (`"$0.0005"`, for a price in the network's USDC).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettlementOverrides {
    amount: String,
}

impl SettlementOverrides {
    /// The header of a route's answer that carries the overrides. The buyer never sees it.
    pub const HEADER: &'static str = "Settlement-Overrides";

    /// An amount in the token's base units; zero settles nothing and costs the buyer nothing.
    pub fn base_units(amount: u128) -> Self {
        Self {
            amount: amount.to_string(),
        }
    }

    /// An amount of USDC written as a decimal, such as `"0.00025"`, for a route priced with
    /// [`Price::usdc`](crate::Price::usdc). Zero is an amount here.
    pub fn usdc(decimal: &str) -> Result<Self, PriceError> {
        let (whole, fraction) = decimal.split_once('.').unwrap_or((decimal, "0"));
        if !digits(whole) || !digits(fraction) {
            return Err(PriceError::NotANumber);
        }
        if fraction.len() > USDC_DECIMALS {
            return Err(PriceError::TooManyDecimals);
        }
        Ok(Self {
            amount: format!("${whole}.{fraction}"),
        })
    }

    /// The value of the [`Self::HEADER`] header.
    pub fn to_header(&self) -> String {
        json!({ "amount": self.amount }).to_string()
    }
}

/// With the feature `axum`, a handler returns the overrides before its answer:
/// `(SettlementOverrides::base_units(1250), Json(forecast))`.
#[cfg(feature = "axum")]
impl axum::response::IntoResponseParts for SettlementOverrides {
    type Error = std::convert::Infallible;

    fn into_response_parts(
        self,
        mut parts: axum::response::ResponseParts,
    ) -> Result<axum::response::ResponseParts, Self::Error> {
        let name = http::HeaderName::from_static("settlement-overrides");
        let value = http::HeaderValue::from_str(&self.to_header()).expect("digits, $ and a point");
        parts.headers_mut().insert(name, value);
        Ok(parts)
    }
}

/// The amount to settle for an answer whose `Settlement-Overrides` header is `header`, in the
/// token's base units, as `@x402/core` 2.34.0 resolves it against the terms' amount `max`.
///
/// `Ok(None)` when the header asks for no other amount: it is not JSON, or has no `amount`.
/// `Err` holds upstream's message for an amount that cannot be settled, which the buyer gets.
///
/// One difference: upstream reads a plain amount with JavaScript's `BigInt`, which also takes an
/// empty text, spaces around the digits, a sign and `0x` forms, and sends the text to `/settle`
/// as written. Here a plain amount is digits only, and anything else is refused as upstream
/// refuses a text `BigInt` does not read.
pub(crate) fn resolve(
    header: &str,
    max: &str,
    decimals: Option<usize>,
) -> Result<Option<String>, String> {
    let Ok(Value::Object(overrides)) = serde_json::from_str(header) else {
        return Ok(None);
    };
    let raw = match overrides.get("amount") {
        None => return Ok(None),
        Some(Value::String(raw)) => raw,
        // What JavaScript says of the same values, since upstream calls `amount.match`.
        Some(Value::Null) => {
            return Err("Cannot read properties of null (reading 'match')".to_owned())
        }
        Some(_) => return Err("rawAmount.match is not a function".to_owned()),
    };
    let resolved = if let Some(percent) = raw.strip_suffix('%').and_then(percent) {
        share(max, percent)
    } else if let Some(dollars) = raw.strip_prefix('$').filter(|text| decimal(text)) {
        let Some(decimals) = decimals else {
            return Err(format!(
                "Cannot convert dollar settlement override \"{raw}\" to atomic units: asset \
                 decimals are unknown. Pass an atomic amount or register the asset."
            ));
        };
        Some(base_units(dollars, decimals))
    } else if digits(raw) {
        Some(raw.clone())
    } else {
        return Err(format!("Cannot convert {raw} to a BigInt"));
    };
    match resolved {
        Some(resolved) if !above(&resolved, max) => Ok(Some(resolved)),
        resolved => Err(format!(
            "Settlement override amount \"{raw}\" resolves to {} atomic units, which exceeds the \
             authorized maximum of {max} in PaymentRequirements.",
            // Only a share so large that the amount is past what a token amount holds.
            resolved.as_deref().unwrap_or("too many")
        )),
    }
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Upstream's `\d+(?:\.\d+)?`.
fn decimal(text: &str) -> bool {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
    digits(whole) && digits(fraction)
}

/// Upstream's `\d+(?:\.\d{0,2})?` as hundredths of a percent: `"12.5"` is 1250. `None` when
/// the text is not that; `Some(None)` when it is, and is more than the number holds.
fn percent(text: &str) -> Option<Option<u128>> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let read = digits(whole) && fraction.len() <= 2 && fraction.bytes().all(|b| b.is_ascii_digit());
    if !read {
        return None;
    }
    let hundredths = format!("{fraction:0<2}").parse::<u128>().ok();
    let whole = whole.parse::<u128>().ok();
    Some(
        whole
            .zip(hundredths)
            .and_then(|(whole, hundredths)| whole.checked_mul(100)?.checked_add(hundredths)),
    )
}

/// `max × hundredths / 10000`, rounded down; `None` when it is past what a token amount holds.
fn share(max: &str, hundredths: Option<u128>) -> Option<String> {
    let (max, hundredths) = (max.parse::<u128>().ok()?, hundredths?);
    let whole = (max / 10_000).checked_mul(hundredths)?;
    let rest = (max % 10_000).checked_mul(hundredths)? / 10_000;
    Some(whole.checked_add(rest)?.to_string())
}

/// Upstream's `convertToTokenAmount`: the decimal in base units, digits past `decimals` cut off.
fn base_units(decimal: &str, decimals: usize) -> String {
    let (whole, fraction) = decimal.split_once('.').unwrap_or((decimal, ""));
    let fraction: String = fraction.chars().take(decimals).collect();
    let amount = format!("{whole}{fraction:0<decimals$}");
    match amount.trim_start_matches('0') {
        "" => "0".to_owned(),
        amount => amount.to_owned(),
    }
}

/// Whether the digits `amount` are a larger number than the digits `max`, whatever their length.
fn above(amount: &str, max: &str) -> bool {
    let (amount, max) = (amount.trim_start_matches('0'), max.trim_start_matches('0'));
    (amount.len(), amount) > (max.len(), max)
}

#[cfg(test)]
mod tests {
    use super::resolve;

    fn asked(amount: &str, max: &str) -> Result<Option<String>, String> {
        resolve(&format!(r#"{{"amount":"{amount}"}}"#), max, Some(7))
    }

    /// Upstream computes `max × percent / 100` in whole numbers of any size and rounds down.
    #[test]
    fn a_share_is_rounded_down_whatever_the_size_of_the_maximum() {
        assert_eq!(asked("33.33%", "12345"), Ok(Some("4114".to_owned())));
        assert_eq!(asked("0.01%", "12345"), Ok(Some("1".to_owned())));
        assert_eq!(asked("0.01%", "9999"), Ok(Some("0".to_owned())));
        assert_eq!(asked("50.%", "9999"), Ok(Some("4999".to_owned())));
        // The largest amount a token holds: the product is past 128 bits, the share is not.
        let max = i128::MAX.to_string();
        assert_eq!(
            asked("99.99%", &max),
            Ok(Some("170124169342123184808514134985512517316".to_owned()))
        );
        assert_eq!(asked("100%", &max), Ok(Some(max.clone())));
    }

    #[test]
    fn an_amount_longer_than_any_number_is_still_compared() {
        let long = "9".repeat(60);
        assert_eq!(
            asked(&long, "10000").unwrap_err(),
            format!(
                "Settlement override amount \"{long}\" resolves to {long} atomic units, which \
                 exceeds the authorized maximum of 10000 in PaymentRequirements."
            )
        );
        let dollars = asked(&format!("${long}"), "10000").unwrap_err();
        assert!(dollars.contains(&format!("resolves to {long}0000000 atomic units")));
        // A share too large to multiply has no number to name.
        let share = asked(&format!("{long}%"), "10000").unwrap_err();
        assert!(
            share.contains("resolves to too many atomic units"),
            "{share}"
        );
        // Leading zeros change nothing, and go to the facilitator as written, as upstream's do.
        assert_eq!(asked("00010000", "10000"), Ok(Some("00010000".to_owned())));
        assert!(asked("00010001", "10000").is_err());
    }
}
