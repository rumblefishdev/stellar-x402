//! Signing Soroban authorization entries with an account's key (feature `signing`).
//!
//! Two things in x402 on Stellar are signed this way. A buyer signs the entry that authorizes
//! its payment ([`crate::Buyer`]). A seller that charges with `upto` and keeps the amount in its
//! own hands signs, for each settlement, the entry that authorizes the actual amount
//! ([`PaymentGate::charge_up_to_signed`](crate::PaymentGate::charge_up_to_signed)).
//!
//! The XDR is `stellar-xdr` 22.2, the newest that builds with the crate's oldest Rust. It lacks
//! what later protocols added: a muxed account as an address inside a contract call, which the
//! crate refuses by name, and the second kind of address credentials (`AddressV2`). Those have
//! the first kind's layout under another number and are signed over another preimage, so the
//! crate reads them, in a buyer's `upto` authorization, and signs only the first kind itself.

use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signer as _, SigningKey};
use sha2::{Digest, Sha256};
use stellar_strkey::{ed25519, Strkey};
use stellar_xdr::curr::{
    AccountId, BytesM, Hash, HashIdPreimage, HashIdPreimageSorobanAuthorization, Int128Parts,
    InvokeContractArgs, Limits, PublicKey, ReadXdr, ScAddress, ScBytes, ScMap, ScMapEntry,
    ScSymbol, ScVal, ScVec, SorobanAddressCredentials, SorobanAuthorizationEntry,
    SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, StringM, Uint256,
    VecM, WriteXdr,
};

use crate::Network;

/// An account's signing key: the buyer's, or a seller's receiver authorizer.
///
/// `Debug` shows the address and never the key.
#[derive(Clone)]
pub struct Signer {
    key: SigningKey,
    address: String,
}

impl std::fmt::Debug for Signer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Signer")
            .field("address", &self.address)
            .finish_non_exhaustive()
    }
}

/// Why something could not be signed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum SigningError {
    /// The text is left out: it may be most of a secret key.
    #[error("the secret key is not a Stellar secret seed (S…)")]
    Secret,
    #[error("{0} is not an account (G…) or a contract (C…) address")]
    Address(String),
    #[error("a muxed account (M…) cannot be named inside a contract call by this crate's XDR")]
    Muxed,
    /// The source account's credentials or credentials with delegates, which x402 on Stellar
    /// refuses; or, in a simulation's answer to a buyer, the second kind of address credentials,
    /// which the buyer does not ask for and does not sign.
    #[error("the entry's credentials are of a kind that cannot be used here")]
    Credentials,
    #[error("the authorization is not one Soroban authorization entry for {0}")]
    Malformed(&'static str),
}

impl Signer {
    /// The key of the account whose secret seed is `secret`, written `S…`.
    pub fn from_secret(secret: &str) -> Result<Self, SigningError> {
        let Ok(Strkey::PrivateKeyEd25519(seed)) = Strkey::from_string(secret.trim()) else {
            return Err(SigningError::Secret);
        };
        Ok(Self::from_seed(seed.0))
    }

    pub(crate) fn from_seed(seed: [u8; 32]) -> Self {
        let key = SigningKey::from_bytes(&seed);
        let public = ed25519::PublicKey(key.verifying_key().to_bytes());
        let address = Strkey::PublicKeyEd25519(public).to_string();
        Self {
            key,
            address: address.as_str().to_owned(),
        }
    }

    /// The account's address, `G…`.
    pub fn address(&self) -> &str {
        &self.address
    }

    /// `entry` with this account's signature over `invocation`, good until the ledger
    /// `expiration`: what `@stellar/stellar-sdk`'s `authorizeEntry` returns for a keypair.
    pub(crate) fn sign(
        &self,
        network: Network,
        nonce: i64,
        expiration: u32,
        invocation: SorobanAuthorizedInvocation,
    ) -> SorobanAuthorizationEntry {
        let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: Hash(Sha256::digest(network.passphrase()).into()),
            nonce,
            signature_expiration_ledger: expiration,
            invocation: invocation.clone(),
        });
        let payload: [u8; 32] = Sha256::digest(xdr(&preimage)).into();
        let signature = self.key.sign(&payload);
        // An account's signature as its contract reads it: a vector of one map, its keys in order.
        let map = vec![
            ScMapEntry {
                key: ScVal::Symbol(symbol("public_key")),
                val: bytes(&self.key.verifying_key().to_bytes()),
            },
            ScMapEntry {
                key: ScVal::Symbol(symbol("signature")),
                val: bytes(&signature.to_bytes()),
            },
        ];
        let signature = ScVal::Vec(Some(ScVec(fit(vec![ScVal::Map(Some(ScMap(fit(map))))]))));
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: sc_address(&self.address).expect("the signer's own address"),
                nonce,
                signature_expiration_ledger: expiration,
                signature,
            }),
            root_invocation: invocation,
        }
    }

    /// The receiver authorization of an `upto` settlement, as base64 XDR: this account's signed
    /// entry for `settle_upto` with every argument of the buyer's own entry `authorization` and
    /// `actual` as the amount, as the scheme's "Receiver Authorization Entry" describes it.
    ///
    /// It expires with the buyer's allowance. Its nonce is made from the buyer's entry and the
    /// amount, so asking twice for one settlement signs one entry.
    pub(crate) fn receiver_authorization(
        &self,
        network: Network,
        authorization: &str,
        actual: i128,
    ) -> Result<String, SigningError> {
        const WHAT: &str = "the upto scheme's settle_upto";
        let raw = STANDARD
            .decode(authorization)
            .map_err(|_| SigningError::Malformed(WHAT))?;
        let buyers = decode(&raw, WHAT, &[ADDRESS, ADDRESS_V2])?;
        let SorobanCredentials::Address(credentials) = &buyers.credentials else {
            return Err(SigningError::Credentials);
        };
        let SorobanAuthorizedFunction::ContractFn(call) = &buyers.root_invocation.function else {
            return Err(SigningError::Malformed(WHAT));
        };
        // [token, to, receiver_authorizer, max_amount, nonce, valid_after, deadline], and one
        // approve(from, proxy, max_amount, allowance_expiration_ledger) under it.
        let [token, to, authorizer, max, payment_id, valid_after, deadline] = call.args.as_slice()
        else {
            return Err(SigningError::Malformed(WHAT));
        };
        let allowance = match buyers.root_invocation.sub_invocations.as_slice() {
            [SorobanAuthorizedInvocation {
                function: SorobanAuthorizedFunction::ContractFn(approve),
                ..
            }] if approve.function_name.0.as_slice() == b"approve" => approve.args.get(3),
            _ => None,
        };
        let Some(ScVal::U32(allowance)) = allowance else {
            return Err(SigningError::Malformed(WHAT));
        };
        if call.function_name.0.as_slice() != b"settle_upto" {
            return Err(SigningError::Malformed(WHAT));
        }
        let args = vec![
            token.clone(),
            ScVal::Address(credentials.address.clone()),
            to.clone(),
            authorizer.clone(),
            max.clone(),
            i128_val(actual),
            payment_id.clone(),
            valid_after.clone(),
            deadline.clone(),
            ScVal::U32(*allowance),
        ];
        let invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: call.contract_address.clone(),
                function_name: call.function_name.clone(),
                args: fit(args),
            }),
            sub_invocations: VecM::default(),
        };
        let mut seed = Sha256::new();
        seed.update(b"stellar-x402 receiver authorization");
        seed.update(&raw);
        seed.update(actual.to_be_bytes());
        let seed: [u8; 32] = seed.finalize().into();
        let nonce = i64::from_be_bytes(seed[..8].try_into().expect("eight bytes"));
        let signed = self.sign(network, nonce, *allowance, invocation);
        Ok(STANDARD.encode(xdr(&signed)))
    }
}

/// The kinds of credentials an entry starts with, as XDR numbers them: the source account's (0)
/// and credentials with delegates (3) are the other two.
const ADDRESS: u8 = 1;
const ADDRESS_V2: u8 = 2;

/// One authorization entry with the first kind of address credentials, from its XDR; `what`
/// names what it was expected to authorize.
pub(crate) fn entry(
    raw: &[u8],
    what: &'static str,
) -> Result<SorobanAuthorizationEntry, SigningError> {
    decode(raw, what, &[ADDRESS])
}

/// One authorization entry whose credentials are of one of `kinds`. The second kind of address
/// credentials is read as the first: same fields, and this crate's XDR does not know its number.
fn decode(
    raw: &[u8],
    what: &'static str,
    kinds: &[u8],
) -> Result<SorobanAuthorizationEntry, SigningError> {
    let Some([0, 0, 0, kind @ 0..=3]) = raw.get(..4) else {
        return Err(SigningError::Malformed(what));
    };
    if !kinds.contains(kind) {
        return Err(SigningError::Credentials);
    }
    let mut first = raw.to_vec();
    first[3] = ADDRESS;
    SorobanAuthorizationEntry::from_xdr(&first, Limits::none())
        .map_err(|_| SigningError::Malformed(what))
}

pub(crate) fn xdr<T: WriteXdr>(value: &T) -> Vec<u8> {
    value
        .to_xdr(Limits::none())
        .expect("a value built here is within XDR's limits")
}

/// A vector of a few items, well under XDR's `u32` length.
pub(crate) fn fit<T, const MAX: u32>(items: Vec<T>) -> VecM<T, MAX> {
    VecM::try_from(items).expect("a few items")
}

/// An account (`G…`) or a contract (`C…`) as a contract call names it.
pub(crate) fn sc_address(address: &str) -> Result<ScAddress, SigningError> {
    match Strkey::from_string(address) {
        Ok(Strkey::PublicKeyEd25519(key)) => Ok(ScAddress::Account(AccountId(
            PublicKey::PublicKeyTypeEd25519(Uint256(key.0)),
        ))),
        Ok(Strkey::Contract(contract)) => Ok(ScAddress::Contract(Hash(contract.0))),
        Ok(Strkey::MuxedAccountEd25519(_)) => Err(SigningError::Muxed),
        _ => Err(SigningError::Address(address.to_owned())),
    }
}

pub(crate) fn symbol(name: &str) -> ScSymbol {
    ScSymbol(StringM::try_from(name).expect("a short ASCII name"))
}

pub(crate) fn i128_val(value: i128) -> ScVal {
    ScVal::I128(Int128Parts {
        hi: (value >> 64) as i64,
        lo: value as u64,
    })
}

fn bytes(value: &[u8]) -> ScVal {
    ScVal::Bytes(ScBytes(
        BytesM::try_from(value.to_vec()).expect("a key or a signature"),
    ))
}
