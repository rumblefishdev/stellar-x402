extern crate std;

use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation},
    vec,
    xdr::{
        self, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits,
        ScSymbol, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, WriteXdr,
    },
    Bytes, BytesN, Symbol, TryFromVal, Val,
};
use test_wallet::TestWallet;

const TEXT: &str = "x402 facilitator link\nnonce: 00ff";

struct Setup {
    env: Env,
    verifier: Address,
    wallet: Address,
    owner: SigningKey,
}

fn setup() -> Setup {
    let env = Env::default();
    let owner = SigningKey::from_bytes(&[7; 32]);
    let wallet = env.register(
        TestWallet,
        (BytesN::from_array(&env, &owner.verifying_key().to_bytes()),),
    );
    let verifier = env.register(LinkVerifier, ());
    Setup {
        env,
        verifier,
        wallet,
        owner,
    }
}

/// The node a wallet signs: `function` on the verifier with `args`.
fn invocation(s: &Setup, function: &str, args: std::vec::Vec<Val>) -> SorobanAuthorizedInvocation {
    let args: std::vec::Vec<ScVal> = args
        .iter()
        .map(|v| ScVal::try_from_val(&s.env, v).unwrap())
        .collect();
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: (&s.verifier).into(),
            function_name: ScSymbol(function.try_into().unwrap()),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: Default::default(),
    }
}

/// `invocation` signed by `key` for the test wallet, the way a wallet signs an address entry.
fn signed(
    s: &Setup,
    key: &SigningKey,
    invocation: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    let (nonce, expiration) = (42, s.env.ledger().sequence() + 100);
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: xdr::Hash(s.env.ledger().network_id().to_array()),
        nonce,
        signature_expiration_ledger: expiration,
        invocation: invocation.clone(),
    })
    .to_xdr(Limits::none())
    .unwrap();
    let payload = s
        .env
        .crypto()
        .sha256(&Bytes::from_slice(&s.env, &preimage))
        .to_array();
    let signature = key.sign(&payload).to_bytes();
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: (&s.wallet).into(),
            nonce,
            signature_expiration_ledger: expiration,
            signature: ScVal::Bytes(signature.to_vec().try_into().unwrap()),
        }),
        root_invocation: invocation,
    }
}

fn text(s: &Setup, text: &str) -> String {
    String::from_str(&s.env, text)
}

fn prove(s: &Setup, auths: &[SorobanAuthorizationEntry]) -> bool {
    s.env.set_auths(auths);
    LinkVerifierClient::new(&s.env, &s.verifier)
        .try_prove(&s.wallet, &text(s, TEXT))
        .is_ok()
}

#[test]
fn requires_the_pay_tos_auth_for_the_challenge_alone() {
    let s = setup();
    s.env.mock_all_auths();
    let pay_to = Address::generate(&s.env);
    LinkVerifierClient::new(&s.env, &s.verifier).prove(&pay_to, &text(&s, TEXT));
    assert_eq!(
        s.env.auths(),
        std::vec![(
            pay_to,
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.verifier.clone(),
                    Symbol::new(&s.env, "prove"),
                    vec![&s.env, text(&s, TEXT).into_val(&s.env)],
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
}

#[test]
fn passes_with_the_wallets_own_signature() {
    let s = setup();
    let entry = signed(
        &s,
        &s.owner,
        invocation(&s, "prove", std::vec![text(&s, TEXT).into_val(&s.env)]),
    );
    assert!(prove(&s, &[entry]));
}

#[test]
fn fails_without_an_entry() {
    let s = setup();
    assert!(!prove(&s, &[]));
}

#[test]
fn fails_with_another_keys_signature() {
    let s = setup();
    let stranger = SigningKey::from_bytes(&[8; 32]);
    let entry = signed(
        &s,
        &stranger,
        invocation(&s, "prove", std::vec![text(&s, TEXT).into_val(&s.env)]),
    );
    assert!(!prove(&s, &[entry]));
}

#[test]
fn fails_with_an_entry_for_another_challenge() {
    let s = setup();
    let other = text(&s, "x402 facilitator link\nnonce: 0100");
    let entry = signed(
        &s,
        &s.owner,
        invocation(&s, "prove", std::vec![other.into_val(&s.env)]),
    );
    assert!(!prove(&s, &[entry]));
}

#[test]
fn fails_with_an_entry_that_also_names_the_pay_to() {
    let s = setup();
    let args = std::vec![s.wallet.into_val(&s.env), text(&s, TEXT).into_val(&s.env)];
    let entry = signed(&s, &s.owner, invocation(&s, "prove", args));
    assert!(!prove(&s, &[entry]));
}
