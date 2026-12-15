# UptoProxy: security tool scan (2026-12-15)

Two tools ran on `contracts/upto-proxy` before the SCF Audit Bank's audit. Neither found a way to
move funds without the payer's signature. One finding is a false positive, and the rest are
dependency advisories, of which only `heapless` reaches the contract's WASM. Task 0185.

## What ran

| Tool               | Version                    | How                                                                                                                                                        | On                                                                                                                     |
| ------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Scout (CoinFabrik) | `cargo-scout-audit` 0.3.19 | Docker image `coinfabrik/scout@sha256:cd0cf6ae9687a340b8a511449c6594a7618475a94addacfb42ed233dd566647a` (published 2026-12-11), `-m upto-proxy/Cargo.toml` | `develop` at `3512169f`; the last change to `contracts/` is `2953b5a4`                                                 |
| cargo-audit        | 0.23.0                     | `cargo audit` in `contracts/`                                                                                                                              | `develop` at `3512169f`: `contracts/Cargo.lock`, 243 crates; RustSec database `e38d1f95`, 2026-12-14, 1,650 advisories |

Raw reports: [`upto-proxy-tool-scan/scout.json`](upto-proxy-tool-scan/scout.json),
[`upto-proxy-tool-scan/cargo-audit.json`](upto-proxy-tool-scan/cargo-audit.json).

Scout ran from its Docker image because installing it locally needs Rust 1.98, newer than the
1.97.1 the contract builds with (`contracts/rust-toolchain.toml`). It ran all 39 of its Soroban
detectors, the default set (`--list-detectors`), with none excluded.

**Why these two.** Scout is the static analyzer for Soroban listed in Stellar's security tools, and
runs locally; cargo-audit checks the dependencies against RustSec. Almanax, an AI scanner also on
that list, wasn't run: it is a hosted service that needs an account and access to the repository.
It can be added to this report later.

## Scout: 1 critical, 1 enhancement

| #   | Detector                                | Where                                       | Verdict                 |
| --- | --------------------------------------- | ------------------------------------------- | ----------------------- |
| S1  | `unrestricted_transfer_from` (Critical) | `lib.rs:163`, the `from` of `transfer_from` | False positive          |
| S2  | `soroban_version` (Enhancement)         | crate                                       | Known, accepted for now |

**S1.** The detector flags a `transfer_from` whose `from` comes from a function argument. Here
`from` authorizes the call first: `from.require_auth_for_args` (`lib.rs:123`) covers the token,
`to`, the receiver authorizer, `max_amount`, `nonce` and the time window, with the token's
`approve` as its sub-invocation. The allowance that `transfer_from` spends is the one that `approve`
grants in the same call, with the proxy as spender. Without the payer's signature the host
refuses the call before any transfer. Unit tests pin this: `a_signature_by_another_key_is_rejected`,
`signed_entry_without_approve_is_rejected`, `a_signed_entry_cannot_be_replayed` and
`changing_any_signed_field_fails_the_signature` (`src/test/real_signatures.rs`),
`leftover_allowance_needs_a_new_client_signature` and `proxy_as_payer_cannot_drain_its_balance`
(`src/test/adversarial.rs`).

**S2.** The contract builds with `soroban-sdk` 28.0.0, and the latest is 30.0.0. A contract built
with an older SDK runs on a newer protocol; 0133 already records this and puts the version in the
audit scope. Upgrading changes the WASM and needs a new deployment, so it is 0133's decision, not
this scan's. It is also the only way to update `heapless` (D1).

## cargo-audit: 6 vulnerabilities, 16 warnings

The 6 vulnerabilities are 5 advisory IDs: RUSTSEC-2026-0620 counts once for each of
`curve25519-dalek` 4.1.3 and 5.0.0. The 16 warnings are 10 unsound (9 `heapless`, 1 `rustix`),
2 unmaintained and 4 yanked.

Whether a crate reaches the contract was checked with
`cargo tree -p upto-proxy --target wasm32v1-none -e normal,no-proc-macro -i <crate>`. Crates that
only proc macros, build scripts or test utilities use run on the developer's machine at build
time, never in the contract.

| #   | Crate                                                                    | Advisories                                          | In the WASM                                          | Verdict                            |
| --- | ------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------- | ---------------------------------- |
| D1  | `heapless` 0.8.0                                                         | 9 unsound: RUSTSEC-2026-0574 to 0582                | Yes, through `soroban-sdk` → `stellar-strkey` 0.0.16 | Affected types not used, see below |
| D2  | `crypto-bigint` 0.5.5                                                    | RUSTSEC-2026-0387 (timing)                          | No                                                   | Build and test only                |
| D3  | `curve25519-dalek` 4.1.3, 5.0.0                                          | RUSTSEC-2026-0620 (AVX-512 backend)                 | No                                                   | Build and test only                |
| D4  | `serde_json` 1.0.151                                                     | RUSTSEC-2026-0649, 0650, 0659                       | No                                                   | Build and test only                |
| D5  | `rustix` 1.1.5                                                           | RUSTSEC-2026-0486 (unsound)                         | No                                                   | Build and test only                |
| D6  | `chrono` 0.4.45, `paste` 1.0.15                                          | unmaintained (RUSTSEC-2026-0543, RUSTSEC-2024-0436) | No                                                   | Build and test only                |
| D7  | `pin-project-lite` 0.2.17, `serde`, `serde_core`, `serde_derive` 1.0.229 | yanked                                              | No                                                   | Build and test only                |

**D1.** `soroban-sdk` 28.0.0 pins `stellar-strkey = "=0.0.16"`, which uses only heapless's
`String` and `Vec` (`convert.rs`, `strkey.rs`, `ed25519.rs`). The advisories concern other types:
the treiber stack, `Deque`, `IndexMap`, `Spsc`, `SortedLinkedList` and `FindMutView`. The
remaining one, RUSTSEC-2026-0577, is about a panicking `Drop` while unwinding. The contract builds
with `panic = "abort"` (`contracts/Cargo.toml`), and strkey stores only `u8` and `char`, whose
drop can't panic. Nothing in `lib.rs` converts strkeys. heapless 0.9.4 fixes all nine; it comes
with a `soroban-sdk` that depends on a newer strkey (S2).

D2 to D7 can be updated in `Cargo.lock` without changing the contract, but none of them affects it.
They are left to the next dependency update.

## Deployed contract and spec

Checked on 2026-12-15, read-only.

**The testnet deployment is the scanned code.** The WASM fetched from
`CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X` and a local build of `develop`
(`stellar contract build`, stellar-cli 28.1.0, Rust 1.97.1) both hash to
`a3d7bd0a4d8f24002b2a07162b32c36abe4620bc60d3550262da05b4ef52f666`. The contract's source hasn't
changed since `376fd19e` (2026-12-08). There is no mainnet deployment yet (0133).

**The contract matches the upstream spec.** It was compared with
`specs/schemes/upto/scheme_upto_stellar.md` in the `x402-foundation/x402` repository, at the spec
PR's head commit `a38160af`, using the source and the interface read from testnet:

| Spec                                                                                                   | Contract                                   |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| Canonical testnet address and WASM hash (Appendix)                                                     | Same                                       |
| `settle_upto`'s 11 parameters, order and types                                                         | Same on chain                              |
| Execution order, steps 1 to 10                                                                         | Same (`lib.rs`, `settle_upto`)             |
| Client's signed args `[token, to, receiver_authorizer, max_amount, nonce, valid_after, deadline]`      | Same vector and order                      |
| `MAX_ALLOWANCE_LEDGERS` 17,280; TTL 518,400 / 120 / 720                                                | Same                                       |
| Errors 1 to 6 and 8, 7 retired                                                                         | Same codes on chain                        |
| `upto_settled`: topics `token, from, to`; data `receiver_authorizer, max_amount, actual_amount, nonce` | Same on chain                              |
| The contract stores no data of its own                                                                 | Its only storage call is the TTL extension |

No difference was found.

## After this scan

- **CI.** `cargo audit` runs when `contracts/**` changes (`.github/workflows/contracts-audit.yml`),
  and fails on a new vulnerability. It has no schedule, so an advisory published against an
  unchanged lockfile shows up at the next contract change; run the workflow by hand (Actions, "Run
  workflow") before the audit. D2 to D4's five IDs are ignored in `contracts/.cargo/audit.toml`,
  each with its reason. Scout isn't in CI; run it by hand, as above, after a change to the contract.
- **The ignores hold only while those crates stay out of the WASM.** A change to `soroban-sdk` or
  to the contract's dependencies must run the `cargo tree` check above for each ignored crate, and
  remove the ignore of any crate that reaches the WASM.
- **Not decided here:** the `soroban-sdk` upgrade (S2, D1), decided by 0133 with the audit scope.
