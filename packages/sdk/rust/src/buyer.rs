//! The buyer's side of the `exact` and `upto` schemes (feature `signing`): from a seller's 402 to
//! the payment that answers it.
//!
//! For `exact`, [`Buyer::pay`] does what `@x402/stellar`'s client does, request for request: it
//! reads the latest ledger from a Soroban RPC, has the token's `transfer` simulated, signs the one
//! authorization entry the transfer needs and has it simulated again. The buyer signs no
//! transaction and pays no fee: the facilitator sends the transfer in a transaction of its own.
//!
//! For `upto`, which upstream's client does not pay yet, it builds the one entry the scheme's spec
//! describes ("Authorization Entry"): `settle_upto` on the network's canonical UptoProxy, with the
//! token's `approve` of the maximum to the proxy under it. It reads the latest ledger and the
//! network's ledger close time from the RPC and simulates nothing: every part of the tree is the
//! terms' or the buyer's own choice, so there is nothing an RPC could add, and the facilitator
//! simulates the settlement before the seller serves. Nothing moves until the seller settles, and
//! then at most the maximum.
//!
//! One difference from upstream: its client from 2.34 on asks the RPC for the newer kind of
//! address credentials (`AddressV2`), and this one for the first kind, which is what it signs, for
//! `upto` too. A facilitator takes either.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use stellar_strkey::Strkey;
use stellar_xdr::curr::{
    HostFunction, InvokeContractArgs, InvokeHostFunctionOp, Memo, MuxedAccount, Operation,
    OperationBody, Preconditions, ScVal, SequenceNumber, SorobanAuthorizationEntry,
    SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, TimeBounds,
    TimePoint, Transaction, TransactionEnvelope, TransactionExt, TransactionV1Envelope, Uint256,
    VecM,
};

use crate::signing::{bytes, entry, fit, i128_val, sc_address, symbol, xdr};
use crate::{Network, Price, Signer, SigningError};

/// Upstream's client builds its transaction with the SDK's defaults: a fee of 100 stroops and
/// 300 seconds to live. The facilitator replaces both; they only have to be there.
const BASE_FEE: u32 = 100;
const TRANSACTION_SECONDS: u64 = 300;
/// Upstream's `DEFAULT_ESTIMATED_LEDGER_SECONDS`, when Horizon does not say.
const LEDGER_SECONDS: u64 = 5;
/// Upstream's `HORIZON_LEDGERS_SAMPLE_SIZE`.
const LEDGERS_SAMPLED: usize = 20;
const TIMEOUT: Duration = Duration::from_secs(30);
/// How far an `upto` payment's window starts before the latest ledger closed, in seconds: two
/// ledgers at the 5 s of testnet and pubnet. The facilitator's "now" is its own latest ledger's
/// close time, from an RPC that may be a ledger or two behind the buyer's, and it refuses a
/// `valid_after` after its now and a `deadline` more than `maxTimeoutSeconds` after it. The spec
/// allows a minute.
const LEDGER_LAG: u64 = 10;
/// Our facilitator's `SETTLE_MIN_VALIDITY_LEDGERS`: it refuses a `deadline` fewer than this many
/// ledgers after its now, since a settlement sent then would land after it.
const MIN_VALIDITY_LEDGERS: u64 = 2;
/// How many ledgers a facilitator's RPC may be ahead of the buyer's: its now is that much later,
/// and the window must still leave it [`MIN_VALIDITY_LEDGERS`]. [`LEDGER_LAG`] covers an RPC as
/// far behind.
const AHEAD_LEDGERS: u64 = 2;
/// The UptoProxy's cap on an allowance's life (`MAX_ALLOWANCE_LEDGERS`): a later expiry is never
/// settled.
const MAX_ALLOWANCE_LEDGERS: u128 = 17_280;
/// The ledger key of the network's SCP timing (CAP-0070), in XDR: `CONFIG_SETTING` (8), then
/// `CONFIG_SETTING_SCP_TIMING` (16). The entry's data starts with the same eight bytes. Written
/// out, since `stellar-xdr` 22.2 is older than the setting.
const SCP_TIMING: [u8; 8] = [0, 0, 0, 8, 0, 0, 0, 16];

/// A buyer: an account's key, and where to read the network.
#[derive(Debug, Clone)]
pub struct Buyer {
    signer: Signer,
    http: reqwest::Client,
    rpc_url: Option<String>,
    horizon_url: Option<String>,
    /// Unix seconds, in place of the clock: a test's way to a payment it can compare.
    now: Option<u64>,
    /// The most the buyer authorizes for one `upto` payment, per token; none pays no `upto`.
    limits: Vec<Price>,
    /// The Soroban nonce and the payment ID, in place of random ones: a test's way to an `upto`
    /// payment it can compare.
    drawn: Option<(i64, [u8; 32])>,
}

/// Why a 402 could not be paid.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum BuyerError {
    #[error("the PAYMENT-REQUIRED header is not base64 JSON of x402 version 2")]
    NotTerms,
    /// No `exact` terms on a Stellar network, and no `upto` ones for a buyer that was given a
    /// limit ([`Buyer::accept_up_to`]).
    #[error("the 402 offers no payment on a Stellar network that the buyer makes")]
    NoTerms,
    #[error("the terms cannot be paid: {0}")]
    Terms(String),
    #[error("{0} has no default Soroban RPC: set Buyer::rpc_url")]
    NoRpc(Network),
    #[error(transparent)]
    Signing(#[from] SigningError),
    #[error("the Soroban RPC could not be asked for {method}: {reason}")]
    Rpc {
        method: &'static str,
        reason: String,
    },
    /// The token refused the transfer in simulation: no trustline, too low a balance, a wrong
    /// contract. The text is the RPC's.
    #[error("the transfer failed in simulation: {0}")]
    Simulation(String),
    /// The simulation asked for another signature than the buyer's for its own transfer. Signing
    /// what an RPC returns unread would let a lying one have anything signed.
    #[error("the simulation asked for something else to be signed than the buyer's transfer")]
    UnexpectedAuthorization,
    /// `upto` terms whose maximum is above the limit the buyer was given for their token
    /// ([`Buyer::accept_up_to`]). Terms in a token it was given no limit for are not paid at all.
    #[error(
        "the upto terms ask to authorize up to {maximum} base units of {asset}, above the \
         buyer's limit of {limit}"
    )]
    AboveLimit {
        asset: String,
        maximum: u128,
        limit: u128,
    },
    /// The operating system gave no random numbers for an `upto` payment's nonce and payment ID.
    #[error("no random numbers for the payment: {0}")]
    Random(String),
}

/// The scheme of the terms a buyer pays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Scheme {
    /// The amount, paid in full.
    Exact,
    /// At most the amount: the seller settles what the request used, from nothing up to it.
    Upto,
}

/// What a 402 asks a buyer to pay: the terms [`Buyer::pay`] signs for, read without signing.
///
/// [`Buyer::pay`] has no limit of its own for `exact` and signs whatever price the seller asks, so
/// read the offer first and decide:
///
/// ```
/// # fn decide(payment_required: &str) -> Result<(), Box<dyn std::error::Error>> {
/// use stellar_x402::Offer;
///
/// let offer = Offer::from_header(payment_required)?;
/// if offer.amount > 10_000 {
///     return Err(format!("{} base units of {} is too much", offer.amount, offer.asset).into());
/// }
/// # Ok(())
/// # }
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Offer {
    pub scheme: Scheme,
    pub network: Network,
    /// The token's contract, `C…`. The seller names it: check it is the token you mean to pay in.
    pub asset: String,
    /// The account or contract that is paid.
    pub pay_to: String,
    /// In the token's base units: the price, or for `upto` the most the seller can settle.
    pub amount: u128,
    /// How long the signed payment can be settled.
    pub max_timeout_seconds: u64,
}

impl Offer {
    /// Reads the value of a 402's `PAYMENT-REQUIRED` header: the terms a [`Buyer`] given no
    /// `upto` limit pays for the same header, by the same choice among several, so `exact` terms
    /// only. [`Buyer::offer`] reads them with a buyer's own limits. Nothing is asked of the
    /// network.
    pub fn from_header(payment_required: &str) -> Result<Self, BuyerError> {
        Self::read(payment_required, &[])
    }

    fn read(payment_required: &str, limits: &[Price]) -> Result<Self, BuyerError> {
        let required = required(payment_required)?;
        let (_, terms) = chosen(&required, limits)?;
        Ok(Self {
            scheme: terms.scheme.scheme(),
            network: terms.network,
            asset: terms.asset.to_owned(),
            pay_to: terms.pay_to.to_owned(),
            amount: terms.amount.unsigned_abs(),
            max_timeout_seconds: terms.max_timeout_seconds,
        })
    }
}

/// A 402's `PAYMENT-REQUIRED` header as JSON.
fn required(payment_required: &str) -> Result<Map<String, Value>, BuyerError> {
    STANDARD
        .decode(payment_required.trim())
        .ok()
        .and_then(|json| serde_json::from_slice::<Map<String, Value>>(&json).ok())
        .filter(|required| required.get("x402Version").and_then(Value::as_u64) == Some(2))
        .ok_or(BuyerError::NotTerms)
}

/// The terms a buyer pays of the ones a 402 offers: the first entry on a Stellar network that it
/// can read and pay, in the seller's order: `exact`, or `upto` in a token `limits` has a limit
/// for. When it can pay none, the error is the first such entry's.
///
/// The seller's order is the order of preference x402 gives `accepts`, and the one upstream's
/// `x402Client` picks by. An `upto` entry in a token with no limit is passed over unread, as a
/// scheme the buyer does not pay, which is how every `upto` entry was passed over before the
/// buyer paid `upto`.
fn chosen<'a>(
    required: &'a Map<String, Value>,
    limits: &[Price],
) -> Result<(&'a Value, Terms<'a>), BuyerError> {
    let mut unread = BuyerError::NoTerms;
    let offered = required.get("accepts").and_then(Value::as_array);
    for terms in offered.into_iter().flatten() {
        let Some(network) = network_of(terms) else {
            continue;
        };
        let limit = match terms["scheme"].as_str() {
            Some("exact") => None,
            Some("upto") => match limit_for(limits, network, terms["asset"].as_str()) {
                Some(limit) => Some(limit),
                None => continue,
            },
            _ => continue,
        };
        match read(terms, limit) {
            Ok(read) => return Ok((terms, read)),
            Err(error) if matches!(unread, BuyerError::NoTerms) => unread = error,
            Err(_) => {}
        }
    }
    Err(unread)
}

/// The most the buyer authorizes with `upto` in `asset` on `network`: the last limit given for
/// that token, or `None` when it was given none.
fn limit_for(limits: &[Price], network: Network, asset: Option<&str>) -> Option<u128> {
    let asset = asset?;
    let limit = limits
        .iter()
        .rev()
        .find(|limit| limit.asset_on(network) == asset);
    limit.map(Price::amount)
}

/// The terms of one payment, as the buyer reads them.
struct Terms<'a> {
    scheme: Paid<'a>,
    network: Network,
    asset: &'a str,
    pay_to: &'a str,
    /// The price, or the maximum.
    amount: i128,
    max_timeout_seconds: u64,
}

/// The scheme of terms the buyer pays, with what `upto` adds to them.
enum Paid<'a> {
    Exact,
    Upto {
        /// The terms' `extra.receiverAuthorizer`, which authorizes the amount at settlement.
        receiver_authorizer: &'a str,
        /// The network's canonical UptoProxy: never one the terms name.
        proxy: &'static str,
    },
}

impl Paid<'_> {
    fn scheme(&self) -> Scheme {
        match self {
            Self::Exact => Scheme::Exact,
            Self::Upto { .. } => Scheme::Upto,
        }
    }
}

impl Buyer {
    /// A buyer that pays from `signer`'s account. On testnet it reads SDF's public RPC and
    /// Horizon unless told otherwise; pubnet has no public RPC, so [`Self::rpc_url`] must name
    /// one.
    pub fn new(signer: Signer) -> Self {
        Self {
            signer,
            http: reqwest::Client::new(),
            rpc_url: None,
            horizon_url: None,
            now: None,
            limits: Vec::new(),
            drawn: None,
        }
    }

    /// Pays `upto` terms in `max`'s token for at most `max`'s amount: the most a seller can then
    /// settle for one request. `upto` terms in a token the buyer was given no limit for are passed
    /// over as a scheme it does not pay, and terms above the limit are refused
    /// ([`BuyerError::AboveLimit`]), with a later entry of the 402 paid if there is one it can pay.
    ///
    /// Once for each token the buyer pays `upto` in; for a token given twice the later limit
    /// counts. [`Price::usdc`] is the USDC of the terms' network, [`Price::token`] any token by
    /// its contract.
    pub fn accept_up_to(mut self, max: Price) -> Self {
        self.limits.push(max);
        self
    }

    /// The Soroban RPC to read the ledger from and simulate on.
    pub fn rpc_url(mut self, url: impl Into<String>) -> Self {
        self.rpc_url = Some(url.into());
        self
    }

    /// The Horizon to read the pace of ledgers from, for how long the signature lasts. When it
    /// cannot be read the pace is taken as 5 seconds, as upstream's client takes it.
    pub fn horizon_url(mut self, url: impl Into<String>) -> Self {
        self.horizon_url = Some(url.into().trim_end_matches('/').to_owned());
        self
    }

    /// Fixes the clock of an `exact` payment at `unix_seconds`, so a test gets the same payment
    /// every time. An `upto` payment's times are the latest ledger's, not the clock's.
    #[doc(hidden)]
    pub fn at(mut self, unix_seconds: u64) -> Self {
        self.now = Some(unix_seconds);
        self
    }

    /// Fixes what an `upto` payment draws at random, its Soroban nonce and its payment ID, so a
    /// test gets the same entry every time. Not for real payments: two entries with one nonce
    /// cannot both be settled, and two with one payment ID are two payments the seller cannot tell
    /// apart.
    #[doc(hidden)]
    pub fn drawn(mut self, nonce: i64, payment_id: [u8; 32]) -> Self {
        self.drawn = Some((nonce, payment_id));
        self
    }

    /// The account that pays.
    pub fn address(&self) -> &str {
        self.signer.address()
    }

    /// The terms [`Self::pay`] pays for a 402's `PAYMENT-REQUIRED` header, with this buyer's
    /// `upto` limits, read without signing. Nothing is asked of the network.
    pub fn offer(&self, payment_required: &str) -> Result<Offer, BuyerError> {
        Offer::read(payment_required, &self.limits)
    }

    /// Answers a 402: `payment_required` is the value of its `PAYMENT-REQUIRED` header, and the
    /// result the value of the `PAYMENT-SIGNATURE` header to send the request again with.
    ///
    /// Pays the first terms on a Stellar network that the buyer can read and pay, in the order the
    /// seller lists them: `exact`, or `upto` within a limit given with [`Self::accept_up_to`].
    /// An entry it cannot pay (an amount that is no number, a fee it would pay itself, an account
    /// it cannot name, a maximum above its limit) is passed over for a later one, and is the error
    /// only when no entry is left. What only the network tells, read once an entry is chosen, is
    /// the error at once: for `upto`, a `maxTimeoutSeconds` too short to settle in or longer than
    /// an allowance lasts at the network's ledger close time. Nothing leaves the buyer's account
    /// here: the payment is a signed authorization, and it is the seller's facilitator that
    /// settles it, once, within the terms' `maxTimeoutSeconds`.
    ///
    /// **For `exact`, whatever the seller asks is signed**: any amount, in any token, to any
    /// account. There is no limit here. Read the same header with [`Self::offer`] first and pay
    /// only what you mean to. For `upto` the limit bounds what is signed, and the seller then
    /// settles what it says the request used, up to the terms' maximum.
    pub async fn pay(&self, payment_required: &str) -> Result<String, BuyerError> {
        let required = required(payment_required)?;
        let (accepted, terms) = chosen(&required, &self.limits)?;
        let payload = match terms.scheme {
            Paid::Exact => json!({ "transaction": self.transaction(&terms).await? }),
            Paid::Upto {
                receiver_authorizer,
                proxy,
            } => {
                let authorization = self
                    .authorization(&terms, receiver_authorizer, proxy)
                    .await?;
                json!({ "authorization": authorization })
            }
        };
        // The payment as upstream's `x402Client` builds it: the terms it was made for, and the
        // 402's resource and extensions echoed.
        let mut payment = Map::new();
        payment.insert("x402Version".to_owned(), json!(2));
        payment.insert("payload".to_owned(), payload);
        for echoed in ["extensions", "resource"] {
            if let Some(value) = required.get(echoed) {
                payment.insert(echoed.to_owned(), value.clone());
            }
        }
        payment.insert("accepted".to_owned(), accepted.clone());
        let json = serde_json::to_vec(&payment).expect("JSON values only");
        Ok(STANDARD.encode(json))
    }

    /// The Soroban RPC to read `network` from.
    fn rpc(&self, network: Network) -> Result<&str, BuyerError> {
        match (&self.rpc_url, network) {
            (Some(url), _) => Ok(url.as_str()),
            (None, Network::Testnet) => Ok("https://soroban-testnet.stellar.org"),
            (None, Network::Pubnet) => Err(BuyerError::NoRpc(network)),
        }
    }

    /// The transfer's envelope as base64 XDR, with the buyer's signed authorization in it.
    async fn transaction(&self, terms: &Terms<'_>) -> Result<String, BuyerError> {
        let network = terms.network;
        let rpc = self.rpc(network)?;
        let from = self.signer.address();
        let transfer = InvokeContractArgs {
            contract_address: sc_address(terms.asset)?,
            function_name: symbol("transfer"),
            args: fit(vec![
                ScVal::Address(sc_address(from)?),
                ScVal::Address(sc_address(terms.pay_to)?),
                i128_val(terms.amount),
            ]),
        };
        let invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(transfer.clone()),
            sub_invocations: VecM::default(),
        };

        let latest = self.ask(rpc, "getLatestLedger", Value::Null).await?;
        let ledger = sequence(&latest)?;
        let pace = self.ledger_seconds(network).await;
        let lasts = terms.max_timeout_seconds.div_ceil(pace);
        let expiration = u32::try_from(u64::from(ledger) + lasts)
            .map_err(|_| BuyerError::Terms("maxTimeoutSeconds is past the last ledger".into()))?;

        let now = self.now.unwrap_or_else(|| {
            let since = SystemTime::now().duration_since(UNIX_EPOCH);
            since.map_or(0, |since| since.as_secs())
        });
        let draft = envelope(&transfer, Vec::new(), now + TRANSACTION_SECONDS);
        let recorded = self.simulate(rpc, &draft).await?;
        // The one entry to sign: the buyer's own, for exactly this transfer and nothing under it.
        let [auth] = recorded.auth.as_slice() else {
            return Err(BuyerError::UnexpectedAuthorization);
        };
        let SorobanCredentials::Address(credentials) = &auth.credentials else {
            return Err(BuyerError::UnexpectedAuthorization);
        };
        if credentials.address != sc_address(from)? || auth.root_invocation != invocation {
            return Err(BuyerError::UnexpectedAuthorization);
        }
        let signed = self
            .signer
            .sign(network, credentials.nonce, expiration, invocation);

        // Simulated again with the signature, as upstream does, and the envelope is the second
        // simulation's: its footprint and fee are the ones the signed transfer needs.
        let draft = envelope(&transfer, vec![signed], now + TRANSACTION_SECONDS);
        let first = with_data(&draft, &recorded.transaction_data)?;
        let enforced = self.simulate(rpc, &first).await?;
        let last = with_data(&draft, &enforced.transaction_data)?;
        Ok(STANDARD.encode(last))
    }

    /// The `upto` payment's authorization as base64 XDR: the entry the scheme's "Authorization
    /// Entry" describes, built here from the terms and signed, never simulated.
    ///
    /// The window: "now" is the latest ledger's close time, which is what the facilitator and the
    /// contract read, less [`LEDGER_LAG`]. `valid_after` is now and `deadline` now plus
    /// `maxTimeoutSeconds`; the allowance, and the signature with it, expire
    /// `ceil(maxTimeoutSeconds / ledgerCloseSeconds)` ledgers after the latest, the close time
    /// read from the network as the spec asks. The payment ID and the Soroban nonce are random.
    async fn authorization(
        &self,
        terms: &Terms<'_>,
        authorizer: &str,
        proxy: &str,
    ) -> Result<String, BuyerError> {
        let network = terms.network;
        let rpc = self.rpc(network)?;
        let latest = self.ask(rpc, "getLatestLedger", Value::Null).await?;
        let ledger = sequence(&latest)?;
        // A string in the RPC's answer; a number is read too.
        let closed = match &latest["closeTime"] {
            Value::String(time) => time.parse::<u64>().ok(),
            time => time.as_u64(),
        };
        let closed =
            closed.ok_or_else(|| unread("getLatestLedger", "no close time in the answer"))?;
        let close_millis = self.close_millis(rpc).await?;

        let seconds = terms.max_timeout_seconds;
        // The window ends `LEDGER_LAG` early, and a facilitator refuses one that ends too soon to
        // settle in, by its own now, which may be `AHEAD_LEDGERS` later than the buyer's: 30 s
        // at 5 s ledgers. Shorter terms could be refused, so they are not signed.
        let shortest =
            LEDGER_LAG + ((MIN_VALIDITY_LEDGERS + AHEAD_LEDGERS) * close_millis).div_ceil(1000);
        if seconds <= shortest {
            return Err(BuyerError::Terms(format!(
                "maxTimeoutSeconds is too short to settle in: {seconds} s, and at least \
                 {} s are needed",
                shortest + 1
            )));
        }
        let lasts = (u128::from(seconds) * 1000).div_ceil(u128::from(close_millis));
        if lasts > MAX_ALLOWANCE_LEDGERS {
            return Err(BuyerError::Terms(format!(
                "maxTimeoutSeconds is {lasts} ledgers, and an allowance lasts at most \
                 {MAX_ALLOWANCE_LEDGERS}"
            )));
        }
        let expiration = u32::try_from(u128::from(ledger) + lasts)
            .map_err(|_| BuyerError::Terms("maxTimeoutSeconds is past the last ledger".into()))?;
        let valid_after = closed.saturating_sub(LEDGER_LAG);
        let deadline = valid_after
            .checked_add(seconds)
            .ok_or_else(|| BuyerError::Terms("maxTimeoutSeconds is past the last second".into()))?;
        let (nonce, payment_id) = self.draw()?;

        // settle_upto(token, to, receiver_authorizer, max_amount, nonce, valid_after, deadline),
        // and under it approve(from, proxy, max_amount, allowance_expiration_ledger) on the token.
        let token = sc_address(terms.asset)?;
        let max = i128_val(terms.amount);
        let approve = InvokeContractArgs {
            contract_address: token.clone(),
            function_name: symbol("approve"),
            args: fit(vec![
                ScVal::Address(sc_address(self.signer.address())?),
                ScVal::Address(sc_address(proxy)?),
                max.clone(),
                ScVal::U32(expiration),
            ]),
        };
        let settle = InvokeContractArgs {
            contract_address: sc_address(proxy)?,
            function_name: symbol("settle_upto"),
            args: fit(vec![
                ScVal::Address(token),
                ScVal::Address(sc_address(terms.pay_to)?),
                ScVal::Address(sc_address(authorizer)?),
                max,
                bytes(&payment_id),
                ScVal::U64(valid_after),
                ScVal::U64(deadline),
            ]),
        };
        let invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(settle),
            sub_invocations: fit(vec![SorobanAuthorizedInvocation {
                function: SorobanAuthorizedFunction::ContractFn(approve),
                sub_invocations: VecM::default(),
            }]),
        };
        // The signature expires with the allowance: the spec's rule, which bounds how long the
        // host keeps the nonce, at the facilitator's cost.
        let signed = self.signer.sign(network, nonce, expiration, invocation);
        Ok(STANDARD.encode(xdr(&signed)))
    }

    /// The network's target ledger close time in milliseconds, CAP-0070's
    /// `ConfigSettingSCPTiming`: a network setting since protocol 23, which the spec says to read
    /// rather than take as 5 seconds.
    async fn close_millis(&self, rpc: &str) -> Result<u64, BuyerError> {
        const METHOD: &str = "getLedgerEntries";
        let params = json!({ "keys": [STANDARD.encode(SCP_TIMING)] });
        let result = self.ask(rpc, METHOD, params).await?;
        let data = result["entries"][0]["xdr"].as_str();
        let data = data.and_then(|data| STANDARD.decode(data).ok());
        // The setting's two numbers, and then the target close time first of its five fields.
        let millis = data
            .as_deref()
            .and_then(|data| data.strip_prefix(&SCP_TIMING[..]))
            .and_then(|timing| timing.get(..4))
            .map(|millis| u32::from_be_bytes(millis.try_into().expect("four bytes")))
            .filter(|millis| *millis > 0);
        millis
            .map(u64::from)
            .ok_or_else(|| unread(METHOD, "no ledger close time (SCP timing) in the answer"))
    }

    /// An `upto` payment's Soroban nonce and payment ID, drawn from the operating system's
    /// random numbers for each payment: the spec asks for 32 bytes from a secure source for the
    /// ID, and a nonce used twice makes the second entry worthless.
    fn draw(&self) -> Result<(i64, [u8; 32]), BuyerError> {
        if let Some(drawn) = self.drawn {
            return Ok(drawn);
        }
        let mut random = [0u8; 40];
        getrandom::getrandom(&mut random).map_err(|error| BuyerError::Random(error.to_string()))?;
        let (nonce, payment_id) = random.split_at(8);
        Ok((
            i64::from_be_bytes(nonce.try_into().expect("eight bytes")),
            payment_id.try_into().expect("32 bytes"),
        ))
    }

    /// Upstream's `getEstimatedLedgerCloseTimeSeconds`: the mean gap of Horizon's latest 20
    /// ledgers, rounded up, or 5 seconds when Horizon does not answer with two ledgers.
    async fn ledger_seconds(&self, network: Network) -> u64 {
        let horizon = match (&self.horizon_url, network) {
            (Some(url), _) => url.as_str(),
            (None, Network::Testnet) => "https://horizon-testnet.stellar.org",
            (None, Network::Pubnet) => "https://horizon.stellar.org",
        };
        let url = format!("{horizon}/ledgers?limit={LEDGERS_SAMPLED}&order=desc");
        let read = async {
            let response = self.http.get(url).timeout(TIMEOUT).send().await.ok()?;
            let page: Value = response.error_for_status().ok()?.json().await.ok()?;
            let records = page["_embedded"]["records"].as_array()?;
            if records.len() < 2 {
                return None;
            }
            let newest = unix_millis(records.first()?["closed_at"].as_str()?)?;
            let oldest = unix_millis(records.last()?["closed_at"].as_str()?)?;
            let gaps = u64::try_from(records.len() - 1).ok()?;
            // Milliseconds over (gaps × 1000), rounded up: the mean in seconds, rounded up.
            Some(newest.checked_sub(oldest)?.div_ceil(gaps * 1000))
        };
        read.await
            .filter(|seconds| *seconds > 0)
            .unwrap_or(LEDGER_SECONDS)
    }

    async fn simulate(&self, rpc: &str, envelope: &[u8]) -> Result<Simulated, BuyerError> {
        const METHOD: &str = "simulateTransaction";
        // Upstream's client (2.34) asks for the second kind of address credentials here and
        // signs whichever kind comes back. This crate signs the first kind, so it asks for it:
        // both are valid payments, and the RPC's default may change.
        let transaction = STANDARD.encode(envelope);
        let params = json!({ "transaction": transaction, "useUpgradedAuth": false });
        let result = self.ask(rpc, METHOD, params).await?;
        if let Some(error) = result.get("error").and_then(Value::as_str) {
            return Err(BuyerError::Simulation(error.to_owned()));
        }
        if result
            .get("restorePreamble")
            .is_some_and(|it| !it.is_null())
        {
            return Err(BuyerError::Simulation(
                "an archived ledger entry must be restored first".to_owned(),
            ));
        }
        let data = result["transactionData"].as_str();
        let transaction_data = data
            .and_then(|data| STANDARD.decode(data).ok())
            .filter(|data| data.len() >= 8)
            .ok_or_else(|| unread(METHOD, "no transaction data in the answer"))?;
        let auth = result["results"][0]["auth"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|auth| {
                let raw = auth.as_str().and_then(|auth| STANDARD.decode(auth).ok());
                let raw = raw.ok_or(SigningError::Malformed("the transfer"))?;
                entry(&raw, "the transfer")
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Simulated {
            auth,
            transaction_data,
        })
    }

    /// One JSON-RPC call; the result, or why there is none.
    async fn ask(
        &self,
        rpc: &str,
        method: &'static str,
        params: Value,
    ) -> Result<Value, BuyerError> {
        let mut call = json!({ "jsonrpc": "2.0", "id": 1, "method": method });
        if !params.is_null() {
            call["params"] = params;
        }
        let failed = |reason: String| BuyerError::Rpc { method, reason };
        let response = self
            .http
            .post(rpc)
            .timeout(TIMEOUT)
            .json(&call)
            .send()
            .await;
        let response = response.map_err(|error| failed(error.without_url().to_string()))?;
        let status = response.status();
        let answer: Value = response
            .json()
            .await
            .map_err(|_| failed(format!("status {status}, and the answer is not JSON")))?;
        if let Some(error) = answer.get("error") {
            return Err(failed(
                error["message"].as_str().unwrap_or("an error").to_owned(),
            ));
        }
        match answer.get("result") {
            Some(result) => Ok(result.clone()),
            None => Err(failed(format!("status {status}, and no result"))),
        }
    }
}

/// What the buyer reads of a simulation.
struct Simulated {
    auth: Vec<SorobanAuthorizationEntry>,
    /// The `SorobanTransactionData` as the RPC sent it, kept as bytes: the envelope carries it
    /// unread, so a layout newer than this crate's XDR passes through.
    transaction_data: Vec<u8>,
}

fn unread(method: &'static str, reason: &str) -> BuyerError {
    BuyerError::Rpc {
        method,
        reason: reason.to_owned(),
    }
}

/// The sequence of the latest ledger, from `getLatestLedger`'s answer.
fn sequence(latest: &Value) -> Result<u32, BuyerError> {
    latest["sequence"]
        .as_u64()
        .and_then(|sequence| u32::try_from(sequence).ok())
        .ok_or_else(|| unread("getLatestLedger", "no ledger sequence in the answer"))
}

fn network_of(terms: &Value) -> Option<Network> {
    match terms["network"].as_str()? {
        "stellar:testnet" => Some(Network::Testnet),
        "stellar:pubnet" => Some(Network::Pubnet),
        _ => None,
    }
}

/// Upstream's `validateCreateAndSignPaymentInput`, and its refusal of terms whose fee the buyer
/// would pay. For `upto` also what the spec asks of the terms, and the buyer's limit.
fn read(terms: &Value, limit: Option<u128>) -> Result<Terms<'_>, BuyerError> {
    let refuse = |why: &str| BuyerError::Terms(why.to_owned());
    let text = |field: &str| {
        terms[field]
            .as_str()
            .ok_or_else(|| refuse(&format!("no {field}")))
    };
    let network = network_of(terms).ok_or_else(|| refuse("not a Stellar network"))?;
    let amount = text("amount")?;
    let plain = !amount.is_empty() && amount.bytes().all(|byte| byte.is_ascii_digit());
    let amount = amount
        .parse::<i128>()
        .ok()
        .filter(|amount| plain && *amount > 0);
    let amount = amount.ok_or_else(|| refuse("the amount is not a positive whole number"))?;
    let asset = text("asset")?;
    if !matches!(Strkey::from_string(asset), Ok(Strkey::Contract(_))) {
        return Err(refuse("the asset is not a contract address"));
    }
    if terms["extra"]["areFeesSponsored"] != true {
        return Err(refuse(
            "the facilitator does not pay the fee (areFeesSponsored)",
        ));
    }
    // An account the crate cannot name in a contract call, a muxed one among them.
    let pay_to = text("payTo")?;
    sc_address(pay_to)?;
    let max_timeout_seconds = terms["maxTimeoutSeconds"].as_u64().filter(|it| *it > 0);
    let max_timeout_seconds = max_timeout_seconds.ok_or_else(|| refuse("no maxTimeoutSeconds"))?;
    let scheme = match limit {
        None => Paid::Exact,
        Some(limit) => {
            let authorizer = terms["extra"]["receiverAuthorizer"].as_str();
            let receiver_authorizer =
                authorizer.ok_or_else(|| refuse("no extra.receiverAuthorizer"))?;
            sc_address(receiver_authorizer)?;
            // The spec names the proxy per network, so that a seller cannot name another contract.
            let proxy = network.upto_proxy().ok_or_else(|| {
                refuse(&format!("the upto scheme names no UptoProxy on {network}"))
            })?;
            let maximum = amount.unsigned_abs();
            if maximum > limit {
                return Err(BuyerError::AboveLimit {
                    asset: asset.to_owned(),
                    maximum,
                    limit,
                });
            }
            Paid::Upto {
                receiver_authorizer,
                proxy,
            }
        }
    };
    Ok(Terms {
        scheme,
        network,
        asset,
        pay_to,
        amount,
        max_timeout_seconds,
    })
}

/// The transaction upstream's client builds around the transfer: from the all-zero account with
/// sequence 1, since the facilitator sends the transfer in a transaction of its own; one
/// operation, no memo, no signature, no Soroban data yet.
fn envelope(
    transfer: &InvokeContractArgs,
    auth: Vec<SorobanAuthorizationEntry>,
    max_time: u64,
) -> Vec<u8> {
    xdr(&TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([0; 32])),
            fee: BASE_FEE,
            seq_num: SequenceNumber(1),
            cond: Preconditions::Time(TimeBounds {
                min_time: TimePoint(0),
                max_time: TimePoint(max_time),
            }),
            memo: Memo::None,
            operations: fit(vec![Operation {
                source_account: None,
                body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                    host_function: HostFunction::InvokeContract(transfer.clone()),
                    auth: fit(auth),
                }),
            }]),
            ext: TransactionExt::V0,
        },
        signatures: VecM::default(),
    }))
}

/// `envelope` with a simulation's Soroban data as the transaction's extension and the data's
/// resource fee added to the fee, as the SDK's `assembleTransaction` leaves it.
///
/// Done on the bytes. The envelope ends with the extension's arm (0, four bytes) and the count of
/// signatures (0, four bytes); its fee is the four bytes after the envelope's type (4) and the
/// source account (36); and the data's resource fee is its last eight bytes.
fn with_data(envelope: &[u8], data: &[u8]) -> Result<Vec<u8>, BuyerError> {
    let resource_fee = i64::from_be_bytes(data[data.len() - 8..].try_into().expect("eight bytes"));
    let fee = u32::try_from(resource_fee)
        .ok()
        .and_then(|fee| fee.checked_add(BASE_FEE))
        .ok_or_else(|| unread("simulateTransaction", "a resource fee that is no fee"))?;
    let mut bytes = envelope[..envelope.len() - 8].to_vec();
    bytes[40..44].copy_from_slice(&fee.to_be_bytes());
    bytes.extend_from_slice(&1u32.to_be_bytes());
    bytes.extend_from_slice(data);
    bytes.extend_from_slice(&0u32.to_be_bytes());
    Ok(bytes)
}

/// Milliseconds since 1970 of a UTC time as Horizon writes it, `2026-12-14T11:59:48Z`, with or
/// without a fraction of a second.
fn unix_millis(time: &str) -> Option<u64> {
    let time = time.strip_suffix('Z')?;
    let (date, clock) = time.split_once('T')?;
    let mut date = date.split('-').map(|part| part.parse::<u64>().ok());
    let (year, month, day) = (date.next()??, date.next()??, date.next()??);
    let (clock, fraction) = clock.split_once('.').unwrap_or((clock, "0"));
    let mut clock = clock.split(':').map(|part| part.parse::<u64>().ok());
    let (hour, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
    if year < 1970 || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let millis = format!("{fraction:0<3}").get(..3)?.parse::<u64>().ok()?;
    // Days since 1970-01-01 in the Gregorian calendar, the year counted from March.
    let year = if month <= 2 { year - 1 } else { year };
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = year * 365 + year / 4 - year / 100 + year / 400 + day_of_year - 719_468;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use super::unix_millis;

    #[test]
    fn a_horizon_time_is_read_to_the_millisecond() {
        assert_eq!(unix_millis("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            unix_millis("2027-01-15T08:00:00.000Z"),
            Some(1_800_000_000_000)
        );
        assert_eq!(
            unix_millis("2027-01-15T07:59:54.95Z"),
            Some(1_799_999_994_950)
        );
        assert_eq!(unix_millis("2024-02-29T23:59:59Z"), Some(1_709_251_199_000));
        assert_eq!(unix_millis("2024-03-01T00:00:00Z"), Some(1_709_251_200_000));
        for broken in [
            "",
            "2027-01-15",
            "2027-01-15T08:00:00",
            "2027-13-01T00:00:00Z",
        ] {
            assert_eq!(unix_millis(broken), None, "{broken}");
        }
    }
}
