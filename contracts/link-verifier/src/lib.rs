#![no_std]
//! `LinkVerifier`: lets a contract (`C…`) payTo prove it controls itself, for a link to an API
//! key's owner (ADR 0018 decision 4, task 0015 slice 5 PR 2).
//!
//! A contract account authorizes only through its own `__check_auth`, and the host runs that only
//! when a contract calls `require_auth` on it. `prove` is that call: the payTo's signed entry for
//! `prove(challenge)` passes only if its `__check_auth` accepts it. The facilitator runs `prove` in
//! an enforcing simulation and never sends it, so the contract keeps no state. It is immutable: no
//! admin, no constructor, no upgrade path (decision 3). A fix is a new deployment at a new address.

use soroban_sdk::{contract, contractimpl, Address, Env, IntoVal, String};

#[contract]
pub struct LinkVerifier;

#[contractimpl]
impl LinkVerifier {
    /// Requires `pay_to`'s authorization of this call with `challenge` as its one argument
    /// (decision 7), so the wallet shows the challenge's text and nothing else.
    pub fn prove(env: Env, pay_to: Address, challenge: String) {
        pay_to.require_auth_for_args((challenge,).into_val(&env));
    }
}

#[cfg(test)]
mod test;
