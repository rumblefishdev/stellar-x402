//! The wire types of the 402 answer, x402 version 2.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use stellar_strkey::Strkey;

use crate::{Listing, Network, Price};

const X402_VERSION: u8 = 2;
const EXACT: &str = "exact";
const UPTO: &str = "upto";
/// Upstream's default: how long a buyer's signed payment stays valid.
const MAX_TIMEOUT_SECONDS: u64 = 300;
/// The one field upstream's Stellar scheme copies from the facilitator's `/supported`.
const ARE_FEES_SPONSORED: &str = "areFeesSponsored";
/// The key that authorizes the actual amount of an `upto` payment when it is settled.
const RECEIVER_AUTHORIZER: &str = "receiverAuthorizer";

/// Why terms were refused. The address is left out: it may be a secret key pasted by mistake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum AddressError {
    #[error("the account to pay is not a Stellar account (G…, M…) or contract (C…) address")]
    PayTo,
    #[error("the token is not a Stellar contract (C…) address")]
    Token,
    #[error("an upto payment is paid to an account (G…) or a contract (C…), not a muxed account")]
    MuxedPayTo,
}

/// One way to pay for a resource: the scheme, the network, the token, the amount and who is paid.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequirements {
    scheme: String,
    network: Network,
    amount: String,
    asset: String,
    pay_to: String,
    max_timeout_seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    extra: Option<Map<String, Value>>,
}

impl PaymentRequirements {
    /// Terms of the `exact` scheme: the buyer pays `price` to `pay_to` on `network`.
    ///
    /// `pay_to` is an account (`G…`), a muxed account (`M…`) or a contract (`C…`). It and the
    /// token's contract are checked here, since a mistyped address fails every payment.
    pub fn exact(
        network: Network,
        pay_to: impl Into<String>,
        price: Price,
    ) -> Result<Self, AddressError> {
        Self::of(EXACT, network, pay_to.into(), price)
    }

    /// Terms of the `upto` scheme: the buyer authorizes at most `max` to `pay_to` on `network`,
    /// and the seller settles what the request used, from nothing up to `max`.
    ///
    /// `pay_to` is an account (`G…`) or a contract (`C…`): the scheme pays no muxed account.
    /// The terms name no receiver authorizer yet: [`Self::with_supported`] adds the
    /// facilitator's.
    pub fn upto(
        network: Network,
        pay_to: impl Into<String>,
        max: Price,
    ) -> Result<Self, AddressError> {
        let pay_to = pay_to.into();
        if matches!(
            Strkey::from_string(&pay_to),
            Ok(Strkey::MuxedAccountEd25519(_))
        ) {
            return Err(AddressError::MuxedPayTo);
        }
        let mut terms = Self::of(UPTO, network, pay_to, max)?;
        // The scheme's own rule, whatever the facilitator says: the buyer never pays a fee.
        terms.extra = Some(Map::from_iter([(
            ARE_FEES_SPONSORED.to_owned(),
            Value::Bool(true),
        )]));
        Ok(terms)
    }

    fn of(
        scheme: &str,
        network: Network,
        pay_to: String,
        price: Price,
    ) -> Result<Self, AddressError> {
        let asset = price.asset_on(network);
        let payable = matches!(
            Strkey::from_string(&pay_to),
            Ok(Strkey::PublicKeyEd25519(_) | Strkey::MuxedAccountEd25519(_) | Strkey::Contract(_))
        );
        if !payable {
            return Err(AddressError::PayTo);
        }
        if !matches!(Strkey::from_string(&asset), Ok(Strkey::Contract(_))) {
            return Err(AddressError::Token);
        }
        Ok(Self {
            scheme: scheme.to_owned(),
            network,
            amount: price.amount().to_string(),
            asset,
            pay_to,
            max_timeout_seconds: MAX_TIMEOUT_SECONDS,
            extra: None,
        })
    }

    /// These `upto` terms with the seller's own receiver authorizer, an account (`G…`): the
    /// scheme's self-managed mode, where the seller and not the facilitator authorizes each
    /// amount. [`Self::with_supported`] then leaves it as it is.
    ///
    /// Inside the crate only: [`PaymentGate::charge_up_to_signed`](crate::PaymentGate) calls it
    /// with its signer's own address, so no other text can become a receiver authorizer.
    #[cfg(feature = "signing")]
    pub(crate) fn with_receiver_authorizer(mut self, account: &str) -> Self {
        self.extra.get_or_insert_with(Map::new).insert(
            RECEIVER_AUTHORIZER.to_owned(),
            Value::String(account.to_owned()),
        );
        self
    }

    fn receiver_authorizer(&self) -> Option<&Value> {
        self.extra.as_ref()?.get(RECEIVER_AUTHORIZER)
    }

    /// The scheme's name on the wire: `exact` or `upto`.
    pub(crate) fn scheme(&self) -> &'static str {
        match self.is_upto() {
            true => UPTO,
            false => EXACT,
        }
    }

    pub(crate) fn is_upto(&self) -> bool {
        self.scheme == UPTO
    }

    /// The amount in the token's base units: the price, or the most an `upto` payment settles.
    pub(crate) fn amount(&self) -> &str {
        &self.amount
    }

    /// These terms as `/settle` gets them for an `upto` payment: `amount` is what to settle.
    pub(crate) fn with_amount(mut self, amount: String) -> Self {
        self.amount = amount;
        self
    }

    /// The decimals of the terms' token when the crate knows them: 7 for the network's USDC, as
    /// upstream's `getAssetDecimals` knows its default asset and no other.
    pub(crate) fn decimals(&self) -> Option<usize> {
        (self.asset == self.network.usdc()).then_some(crate::price::USDC_DECIMALS)
    }

    pub(crate) fn network(&self) -> Network {
        self.network
    }

    /// The token's contract, `C…`.
    #[cfg(feature = "signing")]
    pub(crate) fn asset(&self) -> &str {
        &self.asset
    }

    /// The account or contract that is paid.
    #[cfg(feature = "signing")]
    pub(crate) fn pay_to(&self) -> &str {
        &self.pay_to
    }

    /// Adds what the facilitator says about these terms' scheme and network. A buyer's client
    /// reads it before it signs.
    ///
    /// For `exact`, whether the facilitator pays the network fee. For `upto`, the facilitator's
    /// receiver authorizer: the key the buyer binds its authorization to, and with which the
    /// facilitator authorizes the amount the seller asks it to settle.
    pub fn with_supported(mut self, supported: &Supported) -> Self {
        if self.is_upto() {
            if self.receiver_authorizer().is_some() {
                return self;
            }
            if let Some(authorizer) = supported.receiver_authorizer(&self) {
                let authorizer = Value::String(authorizer.to_owned());
                self.extra
                    .get_or_insert_with(Map::new)
                    .insert(RECEIVER_AUTHORIZER.to_owned(), authorizer);
            }
            return self;
        }
        let sponsored = supported
            .kind_of(&self)
            .and_then(|kind| kind.extra.as_ref()?.get(ARE_FEES_SPONSORED)?.as_bool());
        if let Some(sponsored) = sponsored {
            self.extra
                .get_or_insert_with(Map::new)
                .insert(ARE_FEES_SPONSORED.to_owned(), Value::Bool(sponsored));
        }
        self
    }
}

/// The resource a payment buys.
///
/// `description` and `mimeType` are always sent, empty when not set, as upstream's middleware
/// sends them.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceInfo {
    url: String,
    description: String,
    mime_type: String,
}

impl ResourceInfo {
    /// The resource at `url`: the request's full URL, its query string included, as upstream's
    /// middleware sends it.
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            description: String::new(),
            mime_type: String::new(),
        }
    }

    /// What the resource is, in a sentence.
    pub fn description(mut self, description: impl Into<String>) -> Self {
        self.description = description.into();
        self
    }

    /// The media type of the resource's answer.
    pub fn mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = mime_type.into();
        self
    }
}

/// The 402 answer: the resource and every way to pay for it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequired {
    x402_version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    resource: ResourceInfo,
    accepts: Vec<PaymentRequirements>,
    #[serde(skip_serializing_if = "Map::is_empty")]
    extensions: Map<String, Value>,
}

impl PaymentRequired {
    /// The answer to a request that carries no payment.
    pub fn new(resource: ResourceInfo, accepts: Vec<PaymentRequirements>) -> Self {
        Self {
            x402_version: X402_VERSION,
            error: Some("Payment required".to_owned()),
            resource,
            accepts,
            extensions: Map::new(),
        }
    }

    /// Says why a payment was refused, in place of "Payment required": a reason code from the
    /// facilitator, or upstream's wording.
    pub fn with_error(mut self, error: impl Into<String>) -> Self {
        self.error = Some(error.into());
        self
    }

    /// Sets `error`, or leaves it out as upstream does for a refusal without a reason.
    pub(crate) fn with_reason(mut self, reason: Option<&str>) -> Self {
        self.error = reason.map(str::to_owned);
        self
    }

    /// Why the payment was refused, when the answer says.
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    /// Asks a facilitator that catalogs to list the route, as `listing` describes it. `method` is
    /// the method of the request being answered.
    pub fn with_listing(self, listing: &Listing, method: &str) -> Self {
        self.listed(listing, method, None)
    }

    /// [`Self::with_listing`] for a route the router matched: `route` is its pattern and the
    /// request's path.
    pub(crate) fn listed(
        mut self,
        listing: &Listing,
        method: &str,
        route: Option<(&str, &str)>,
    ) -> Self {
        self.extensions
            .insert("bazaar".to_owned(), listing.extension(method, route));
        self
    }

    /// The extensions this answer advertises, by name.
    pub(crate) fn extensions(&self) -> &Map<String, Value> {
        &self.extensions
    }

    /// The value of the `PAYMENT-REQUIRED` header: this answer as JSON, in base64.
    pub fn to_header(&self) -> String {
        let json =
            serde_json::to_vec(self).expect("the answer is strings, numbers and JSON values");
        STANDARD.encode(json)
    }
}

/// What a facilitator's `/supported` answers; only what a seller reads from it.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Supported {
    #[serde(default)]
    kinds: Vec<SupportedKind>,
}

impl Supported {
    /// Whether the facilitator verifies and settles payments for `terms`: their scheme, on their
    /// network. For `upto` terms that name no receiver authorizer of their own it must name its
    /// own too, see [`Self::receiver_authorizer`].
    pub fn supports(&self, terms: &PaymentRequirements) -> bool {
        let delegated = terms.is_upto() && terms.receiver_authorizer().is_none();
        match delegated {
            true => self.receiver_authorizer(terms).is_some(),
            false => self.kind_of(terms).is_some(),
        }
    }

    /// The key the facilitator authorizes the amount of an `upto` payment with on the terms'
    /// network: `extra.receiverAuthorizer` of its `upto` entry, an account (`G…`) or a contract
    /// (`C…`). `None` when the facilitator lists no `upto` there, or names no such key.
    pub fn receiver_authorizer(&self, terms: &PaymentRequirements) -> Option<&str> {
        let extra = self.kind_of(terms)?.extra.as_ref()?;
        let authorizer = extra.get(RECEIVER_AUTHORIZER)?.as_str()?;
        matches!(
            Strkey::from_string(authorizer),
            Ok(Strkey::PublicKeyEd25519(_) | Strkey::Contract(_))
        )
        .then_some(authorizer)
    }

    /// Whether the facilitator lists the terms' scheme on their network at all.
    pub(crate) fn lists(&self, terms: &PaymentRequirements) -> bool {
        self.kind_of(terms).is_some()
    }

    fn kind_of(&self, terms: &PaymentRequirements) -> Option<&SupportedKind> {
        self.kinds.iter().find(|kind| {
            kind.x402_version == u64::from(X402_VERSION)
                && kind.scheme == terms.scheme
                && kind.network == terms.network.as_str()
        })
    }
}

/// One scheme on one network that a facilitator verifies and settles.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportedKind {
    x402_version: u64,
    scheme: String,
    network: String,
    #[serde(default)]
    extra: Option<Map<String, Value>>,
}
