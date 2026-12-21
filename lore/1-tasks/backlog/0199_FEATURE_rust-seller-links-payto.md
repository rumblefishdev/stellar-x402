---
id: "0199"
title: "Rust seller: link its payTo through the facilitator's /links with a SEP-53 proof"
type: FEATURE
status: backlog
related_adr: ["0018"]
related_tasks: ["0015", "0186", "0198"]
tags: [sdk, rust, seller, upto, priority-low, effort-small, platform]
links: []
history:
  - date: "2026-12-18"
    status: backlog
    who: okarcz
    note: >
      Spawned from the review of #403 (0186), on 0015 slice 5 PR 1 (#407): the crate has nothing
      that calls `/links`. Waits for #407 to merge.
---

# Rust seller: link its payTo through the facilitator's /links with a SEP-53 proof

## Summary

0015 slice 5 (#407) lets a seller link its payTo to its API key's owner through
`POST /links/challenge` and `POST /links/proof`, with the payTo's SEP-53 signature of the
challenge. On mainnet that is the only way to link, since an operator's link doesn't count there.
Without a link, the facilitator refuses facilitator-delegated `upto` payments to that payTo
(`invalid_upto_stellar_payto_not_linked`). The Rust crate has no call for these routes and no
SEP-53 signing, so a Rust seller can't take facilitator-delegated `upto` payments on mainnet.

## Context

- The crate's seller gate settles facilitator-delegated `upto` with `PaymentGate::charge_up_to`,
  and sends the seller's key with `Facilitator::with_api_key` (0140, 0186).
- 0186's live test links the payTo by hand with `pnpm keys link` (testnet only).
- `Signer` (feature `signing`) signs Soroban entries and transactions, not messages.
- The routes, their answers and errors are in the facilitator README's "Linking a payTo" (#407).
  Only the payTo's master key counts, with weight at least the medium threshold; a `C…` payTo
  can't link yet.

## Implementation

- SEP-53 signing on `Signer`: ed25519 over `sha256("Stellar Signed Message:\n" + message)`, checked
  against `Keypair.signMessage` from the JS SDK on the same input.
- A call on `Facilitator`, with its API key, that asks for a challenge, has the payTo's `Signer`
  sign the text exactly as given, and sends the proof. Decide its name and whether it is one call
  or two (a caller may want to show the text before signing).
- Map the routes' errors to typed ones, `link_owner_changed` (409) and `link_challenge_unknown`
  among them, and return `moved` from the answer.
- Use it in 0186's ignored live test instead of `pnpm keys link`.
- README (crate): how a seller links, and that self-managed `upto` and `exact` need no link.

## Acceptance Criteria

- [ ] Given the same message and key, when the crate signs it with SEP-53, then the signature is
      the JS SDK's `Keypair.signMessage` signature, byte for byte
- [ ] Given a Rust seller with an API key on testnet, when it links its payTo through `/links`,
      then the facilitator answers `linked: true` and a facilitator-delegated `upto` payment to
      that payTo settles
- [ ] Given a challenge whose payTo changed owner before the proof, when the seller sends the
      proof, then the crate returns a typed `link_owner_changed` error
