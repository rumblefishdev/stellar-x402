#![no_std]
//! `UptoProxy`: settles an x402 `upto` payment on Soroban.
//!
//! The client signs a ceiling (`max_amount`) once; the bound receiver authorizer then authorizes
//! any `actual_amount` between 0 and that ceiling. The receiver authorizer is the facilitator's key
//! (facilitator-delegated mode) or the resource server's own key (self-managed mode). The contract
//! is immutable: no admin, no constructor arguments, no upgrade path and no funds held between
//! calls.
//!
//! Normative spec: `lore/1-tasks/archive/0002_RESEARCH_upto-proxy-design-on-soroban/notes/
//! G-upto-proxy-contract-spec.md`. Section numbers in comments (§N) refer to it. ADR 0010's D6
//! and D12 supersede its nonce storage (§4 step 8, §7) and its `facilitator` name.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, token, vec, Address, BytesN, Env, IntoVal,
};

/// Contract errors (§5). Auth failures surface as host `Error(Auth, …)` instead.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum UptoError {
    InvalidAmount = 1,
    AmountExceedsMax = 2,
    SelfPayment = 3,
    NotYetValid = 4,
    Expired = 5,
    InvalidAllowanceExpiration = 6,
    // 7 was `NonceUsed`; single use is now Soroban's auth nonce, so the code is retired.
    InvalidRecipient = 8,
}

/// Emitted on every successful settlement, including zero settlements (§6).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UptoSettled {
    #[topic]
    pub token: Address,
    #[topic]
    pub from: Address,
    #[topic]
    pub to: Address,
    pub receiver_authorizer: Address,
    pub max_amount: i128,
    pub actual_amount: i128,
    pub nonce: BytesN<32>,
}

/// TTL that `settle_upto` keeps on the contract instance and its WASM code, in ledgers (task
/// 0035). At 5 s ledgers: extend toward 30 days, skip gains under about 10 minutes, add at most
/// about 1 hour per call. The facilitator pays the rent inside the settlement fee: 198.8 stroops
/// per ledger plus about 5,800 per extension on testnet. With the allowance expiry at
/// `MAX_ALLOWANCE_LEDGERS`, the costliest settlement is about 215,000 stroops, 86% of the default
/// 250,000-stroop fee ceiling. Rent the token charges in the same settlement is not bounded here
/// and does push a valid payment over it: with a SAC instance extending itself, the stack measured
/// 330,032 stroops on testnet. The facilitator's `upto` ceiling (task 0015) covers it; no keeper
/// extends the token's instance (task 0176). Below the
/// target every settlement extends; once the TTL is at the target, the minimum keeps extensions to
/// about one per 10 minutes under steady traffic.
pub const TTL_EXTEND_TO: u32 = 518_400;
pub const TTL_MIN_EXTENSION: u32 = 120;
pub const TTL_MAX_EXTENSION: u32 = 720;

/// The furthest `allowance_expiration_ledger` a settlement accepts, in ledgers after the current
/// one: 17,280 (about 1 day at 5 s ledgers). The facilitator pays temporary rent on the token's
/// allowance, and on the host's nonce entry for the client's signature (whose expiry `/verify`
/// holds equal to this ledger), until that ledger, and the payer picks it, so without a cap a payer
/// could make one settlement pay for up to `max_entry_ttl` (about 180 days, 3.9 million stroops on
/// testnet). A day costs about 25,000 stroops (1.3 per ledger, measured on testnet). The
/// facilitator's `/verify` holds expiries to the payment window; this is defence in depth if it
/// doesn't. It does not bound the host's own nonce entry for the client's signature, which lives
/// until `signatureExpirationLedger` and which the contract never sees: only the facilitator's
/// `signatureExpirationLedger == allowance_expiration_ledger` check bounds that, so the check is
/// required.
pub const MAX_ALLOWANCE_LEDGERS: u32 = 17_280;

#[contract]
pub struct UptoProxy;

#[contractimpl]
impl UptoProxy {
    /// Settles `actual_amount` (at most `max_amount`) of `token` from `from` to `to`.
    ///
    /// `from` signs every argument except `actual_amount` (and itself), plus the
    /// `token.approve` sub-invocation that binds `allowance_expiration_ledger` (§3).
    /// `receiver_authorizer` must authorize the full call, `actual_amount` included (§3.2).
    ///
    /// Single use comes from Soroban's own auth nonce in `from`'s signed entry: the host refuses
    /// the same signed entry twice. `nonce` is not stored; it is a signed payment ID, carried in
    /// the arguments and the event.
    #[allow(clippy::too_many_arguments)]
    pub fn settle_upto(
        env: Env,
        token: Address,
        from: Address,
        to: Address,
        receiver_authorizer: Address,
        max_amount: i128,
        actual_amount: i128,
        nonce: BytesN<32>,
        valid_after: u64,
        deadline: u64,
        allowance_expiration_ledger: u32,
    ) -> Result<(), UptoError> {
        let proxy = env.current_contract_address();

        // §4 steps 1–3: input checks.
        if max_amount <= 0 || actual_amount < 0 {
            return Err(UptoError::InvalidAmount);
        }
        if actual_amount > max_amount {
            return Err(UptoError::AmountExceedsMax);
        }
        if from == to {
            return Err(UptoError::SelfPayment);
        }
        if to == proxy {
            return Err(UptoError::InvalidRecipient);
        }

        // §4 step 4: the client's signed payload (§3). It must come before `approve` so the
        // approve call matches the sub-invocation of the client's auth entry.
        from.require_auth_for_args(vec![
            &env,
            token.into_val(&env),
            to.into_val(&env),
            receiver_authorizer.into_val(&env),
            max_amount.into_val(&env),
            nonce.into_val(&env),
            valid_after.into_val(&env),
            deadline.into_val(&env),
        ]);

        // §4 step 5: receiver authorizer binding. It covers every argument, so in self-managed
        // mode the resource server's key signs the exact `actual_amount`.
        receiver_authorizer.require_auth();

        // §4 step 6: time window, unix seconds, inclusive.
        let now = env.ledger().timestamp();
        if now < valid_after {
            return Err(UptoError::NotYetValid);
        }
        if now > deadline {
            return Err(UptoError::Expired);
        }

        // §4 step 7: allowance expiration ledger.
        let seq = env.ledger().sequence();
        if allowance_expiration_ledger < seq {
            return Err(UptoError::Expired);
        }
        if allowance_expiration_ledger > env.ledger().max_live_until_ledger()
            || allowance_expiration_ledger > seq.saturating_add(MAX_ALLOWANCE_LEDGERS)
        {
            return Err(UptoError::InvalidAllowanceExpiration);
        }

        // §4 steps 9–10: the approve sub-invocation the client signed, then the transfer.
        // The proxy is the spender, so `transfer_from` needs no further client signature.
        let token_client = token::Client::new(&env, &token);
        token_client.approve(&from, &proxy, &max_amount, &allowance_expiration_ledger);
        if actual_amount > 0 {
            token_client.transfer_from(&proxy, &from, &to, &actual_amount);
        }

        // Keep the instance and code alive (task 0035). Without it, an archived proxy makes
        // every settlement pay for a restore first.
        env.storage().instance().extend_ttl_with_limits(
            TTL_EXTEND_TO,
            TTL_MIN_EXTENSION,
            TTL_MAX_EXTENSION,
        );

        // §4 step 11.
        UptoSettled {
            token,
            from,
            to,
            receiver_authorizer,
            max_amount,
            actual_amount,
            nonce,
        }
        .publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
