# ADR 0018: Who may set the amount of a facilitator-delegated `upto` settlement

- Status: proposed
- Date: 2026-12-09 (task 0015)

## Context

- In facilitator-delegated mode the facilitator signs the receiver authorization itself (ADR 0017),
  so the chain proves nothing about who asked for `actual_amount`. The spec leaves it to the
  facilitator to authenticate the resource server's `/settle` out of band
  (`scheme_upto_stellar.md`, "Receiver Authorizer Modes").
- Anyone with a copy of the payment can call `/settle`. Without a check:
  1. the client, who holds its own payment, settles it for 0 before the seller does; the record is
     final, the seller's own `/settle` is refused, and the seller served for nothing;
  2. anyone who sees the payment (a log, a proxy) settles it at the ceiling, and the client pays
     the most for what it didn't use.
- An API key (0105) says only who calls. On pubnet every `/verify` and `/settle` needs one
  (`apps/facilitator/src/http/admit.ts:40`); its owner is a registry name such as `discord:<id>`
  or `operator:<name>`, one active key per owner (`api_keys_one_active`), with no link to a
  Stellar account. Anyone can get a key through the portal (0106), a client too. Testnet reads no
  key.
- A `stellar.toml` proves only that its writer controls the domain. For a G account the chain
  closes the loop: only the account's key can set its `home_domain`. A C (contract) account has no
  ledger entry and no `home_domain`; only its own `__check_auth` can speak for it.

## Decision

1. **`/settle` for a facilitator-delegated `upto` payment needs an API key whose owner is linked
   to the offer's payTo.** The check runs before the settlement record's claim; a call that fails
   it is refused with its own error code and records nothing. `exact` and self-managed `upto` don't
   change: there the seller's own signature, checked on chain, is the proof.
2. **The facilitator stores the link,** in a new table next to `api_keys`: `owner → payTo`. Each
   network's facilitator keeps its own links (ADR 0016). The link belongs to the owner, not the key,
   so it survives a revoked and reissued key, and `/settle` needs one database read and no network
   call.
3. **One owner per payTo.** An owner may link several payTo accounts; a payTo has at most one owner.
4. **The seller proves once that it controls the payTo,** by answering a challenge the facilitator
   issues. The challenge names the network, the payTo, the owner and a random nonce, and expires
   after a few minutes. The proof depends on the account:
   - **G account, SEP-53:** the payTo signs the challenge as a SEP-53 message in its wallet. The
     message prefix means the signature can never also authorize a transaction.
   - **G account, `stellar.toml`:** the domain in the payTo's on-chain `home_domain` lists the
     owner for that payTo. A `stellar.toml` at any other domain counts for nothing.
   - **C account, SEP-45:** the contract authorizes the challenge through its own `__check_auth`,
     as SEP-45 does for web authentication.
5. **A new valid proof moves the link.** It replaces the payTo's current owner without that owner's
   consent: whoever controls the payTo decides who settles for it.
6. **Testnet does the same for facilitator-delegated `upto`:** a key and a link. `exact` and
   self-managed `upto` stay keyless (0105), so `admit` reads the key on testnet only for this case.
   Sellers can try the whole flow, and the check runs for real, before mainnet.

## Consequences

- **The portal gets a claim flow** (challenge, proof, link, unlink), and the operator's key script
  the same steps for `operator:` owners.
- **Revoking a key stops its owner's delegated settlements** from the next request, since `admit`
  reads the registry on every request. A seller that loses its key gets a new one and keeps its
  links.
- **Whoever holds the payTo's key can move its link,** and with it the right to set amounts. That
  party can already move the payTo's money.
- **A team shares one key per payTo.** A second team member can't link the same payTo; their proof
  would move the link away from the first.
- **A seller without a link gets a refusal it can act on,** before anything is recorded; the
  payment stays settleable once the link exists.
- **SEP-45 support is new code** on the facilitator side: building the challenge, simulating the
  contract's `__check_auth` and checking its result.

## Alternatives considered

- **The payTo signs every `/settle`.** No table, but the seller keeps the payTo key on its server,
  which is self-managed mode in practice.
- **Read the payTo's `home_domain` and fetch its `stellar.toml` on every `/settle`.** No table and
  nothing to register, but a network call at settle time, settlements that fail while the seller's
  site is down, and no answer for C accounts.
- **A link through the catalog** (`catalog_curation`'s host → payTo). It still needs an owner → host
  link, and the catalog's proof is about the host, not the caller.
- **Several owners per payTo.** Convenient for teams, but any linked owner can settle every payment
  to that payTo, and each leaver's key must be revoked.
- **The first owner must release the link before another can claim it.** Safe, but stuck when that
  owner has left or lost its account.
- **An operator links C accounts by hand.** Simple while C sellers are rare, but manual and based on
  trust.
- **No check on testnet,** or **only self-managed `upto` on testnet.** The first makes testnet
  behave differently from mainnet and leaves the check to unit tests; the second means nobody can
  try delegated mode before mainnet.
