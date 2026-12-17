# Changelog

What changed for someone who depends on the crate, newest first. The version policy is in the
README's "Versions".

## 0.1.0

The first release.

- **Seller, `exact` and `upto`:** `PaymentGate` charges for a route through a facilitator. Its
  answers are held equal to `@x402/express` 2.34.0: the 402 and its terms, the `bazaar` listing,
  `extension_echo_mismatch`, settlement after the route's whole answer, `Settlement-Overrides`
  for the amount an `upto` request used.
- **Integrations:** axum 0.8 (feature `axum`, on by default), hyper through a tower layer on the
  `http` crate's types (feature `tower`, with an example), actix-web 4.14 or newer (feature
  `actix`).
- **Signing** (feature `signing`): a `Buyer` pays a 402 with the `exact` scheme, or with `upto`
  up to a limit per token (`Buyer::accept_up_to`); `Offer` and `Buyer::offer` read what the 402
  asks before anything is signed, its `Scheme` among it. A seller can authorize each `upto` amount with its own key
  (`PaymentGate::charge_up_to_signed`). Both sign the first kind of address credentials (the
  README's "Signing" says why).
- **Oldest Rust:** 1.81, and 1.88 for the feature `actix`.
