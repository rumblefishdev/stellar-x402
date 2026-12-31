# ADR 0018: Who may set the amount of a facilitator-delegated `upto` settlement

- Status: accepted (2026-12-23; decision 4's `stellar.toml` proof is not built)
- Date: 2026-12-09 (task 0015), amended 2026-12-15 (task 0171: testnet requires an API key for
  every payment, so it keeps the check of decision 6 after mainnet opens)
- Amended: 2026-12-18 (task 0015 slice 5): the facilitator, not the portal, issues the challenge
  and checks the proof, through `/links/challenge` and `/links/proof`; the SEP-53 proof is built,
  the C account's comes next, and the `stellar.toml` proof is not built. 2026-12-21 (slice 5
  PR 2): the C account's proof is built; the facilitator issues the entry it signs, and the
  verifier is immutable and only simulated, so its TTL is watched and renewed by hand.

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
  Stellar account. Anyone can get a key through the portal (0106), a client too. Testnet read no
  key until 2026-12-15 (ADR 0007).
- A `stellar.toml` proves only that its writer controls the domain. For a G account the chain
  closes the loop: only the account's key can set its `home_domain`. A C (contract) account has no
  ledger entry and no `home_domain`; only its own `__check_auth` can speak for it.

## Decision

1. **`/settle` for a facilitator-delegated `upto` payment needs an API key whose owner is linked
   to the offer's payTo.** The check runs before the settlement record's claim; a call that fails
   it is refused with its own error code and records nothing. `exact` and self-managed `upto` don't
   change: in `exact` the client's signature fixes the amount, and in self-managed `upto` the
   seller's signature, checked on chain, does.
2. **The facilitator stores the link,** in a new table next to `api_keys`: `owner → payTo`. Each
   network's facilitator keeps its own links (ADR 0016). The link belongs to the owner, not the key,
   so it survives a revoked and reissued key, and `/settle` needs one database read and no network
   call.
3. **One owner per payTo.** An owner may link several payTo accounts; a payTo has at most one owner.
4. **The seller proves once that it controls the payTo,** by answering a challenge the facilitator
   issues, through two routes called with the seller's API key, whose owner is the one linked:
   `POST /links/challenge` and `POST /links/proof` (task 0015 slice 5). The challenge names the facilitator's domain, what the signature is for ("link payTo X
   to owner Y on facilitator Z"), the network and a random nonce, and expires after a few minutes,
   so a wallet shows what is being signed and a phishing page can't pass it off as a sign-in. The
   proof depends on the account:
   - **G account, SEP-53:** the payTo signs the challenge as a SEP-53 message in its wallet. The
     message prefix means the signature can never also authorize a transaction. SEP-53 checks the
     master key only, so the facilitator reads the account and accepts the proof only when the
     master key's weight meets its medium threshold. A retired master key (weight 0), or one
     below medium in a multisig, proves nothing.
   - **G account, `stellar.toml` (not built, task 0015 slice 5 decision 4):** the domain in the
     payTo's on-chain `home_domain` lists the owner for that payTo. A `stellar.toml` at any other domain counts for nothing. The
     facilitator fetches it through `guardedFetch`, since the account owner chooses the domain.
   - **C account, a SEP-45-like proof:** the contract authorizes the challenge through its own
     `__check_auth`, checked by an enforcing simulation; a recording simulation checks no signature
     and would accept anything. The host runs `__check_auth` only when a contract calls
     `payTo.require_auth`, so the challenge goes through a small verifier contract of ours, one on
     each network, whose one function `prove(payTo, challenge)` calls `payTo.require_auth_for_args`
     with the challenge as its one argument. A wallet that decodes the entry shows that call
     with the challenge's text; one that signs only its hash, as a passkey does, shows nothing
     by itself (Consequences). The facilitator only simulates it and never sends it, so the
     contract keeps no state. The check is the wallet's own, and the facilitator needs to know no
     wallet's signature rules: a wallet whose `__check_auth` needs only its own entry (a passkey,
     several keys in one signature, a policy on that entry) proves the same way. One that asks
     another address to authorize too can't prove yet (Consequences). It is our own simpler flow,
     not full SEP-45.
5. **A new valid SEP-53 or SEP-45-like proof moves the link.** It replaces the payTo's current
   owner without that owner's consent: whoever controls the payTo decides who settles for it. A
   `stellar.toml` proof can create a link for a payTo that has none, but never move one, since
   whoever controls the domain later (re-registered after it lapsed, shared hosting, a CDN) doesn't
   control the account.
6. **Testnet does the same for facilitator-delegated `upto`:** a key and a link. Sellers can try the whole
   flow, and the check runs for real, before mainnet. _Since 2026-12-15_ every testnet payment needs
   a key (ADR 0007), so this is no case of its own in `admit`, and testnet keeps it after mainnet
   opens. On testnet the two attacks above cost only test money.

## Consequences

- **The facilitator serves the claim flow** (task 0015 slice 5 decision 2): `/links/challenge`
  and `/links/proof`, behind an API key on both networks, with their own rate limit, and a rule
  in the router that sends them to the network their body names. The portal is not in the path:
  the key already names the owner, so no service vouches for one to another, and the portal needs
  no RPC. A portal page can call the two routes later from its backend, with the portal's sealed
  copy of the key (`api_key_copies`), and the browser only asks the wallet to sign: `/links/*`
  need no CORS. The operator links on mainnet the same way, with an `operator:` key; `keys link`
  stays for testnet.
- **Revoking a key stops its owner's delegated settlements** from the next request, since `admit`
  reads the registry on every request. A seller that loses its key gets a new one and keeps its
  links.
- **Whoever holds the payTo's key can move its link,** and with it the right to set amounts. That
  party can already move the payTo's money.
- **A team shares one key per payTo.** A second team member can't link the same payTo; their proof
  would move the link away from the first.
- **A seller without a link gets a refusal it can act on,** before anything is recorded; the
  payment stays settleable once the link exists.
- **The C-account proof is new code:** the verifier contract (`contracts/link-verifier`),
  deployed on each network, and on the facilitator side the unsigned entry for `prove(challenge)`
  issued with the challenge, a check that the signed entry is that call, and its enforcing
  simulation from the fee account (task 0015 slice 5 PR 2). The verifier is immutable, with no
  admin; a fix is a new deployment and a new address in the facilitator. Full SEP-45 would add
  its own `web_auth_verify` contract and a server-signed entry, with a server key that can't be
  the OpenBao key (ADR 0013); standard SEP-45 wallets don't speak our flow.
- **Nothing renews the verifier's TTL by use,** since it is only simulated. The facilitator reads
  it daily and sets a gauge (its alarm is task 0202, not built yet); the runbook renews it by its
  ID. Since Protocol 23 a simulation restores archived entries itself, so an archived verifier
  still proves; one missing from the ledger, or an RPC that asks for a restore by hand, stops
  every C seller's proof (503) until the operator fixes it. G sellers aren't affected.
- **A C seller's link rests on the RPC's answer** (reviews of task 0015 slice 5 PR 2, 2026-12-22).
  A G seller's signature is checked in the facilitator's process; a C seller's by an RPC's
  simulation, and nothing lands on chain afterwards. A success counts only with a result and the
  entry's nonce written under the payTo, which stops a broken endpoint, not one that lies; the
  log names the endpoint that answered. Which endpoint may prove a link is decided before mainnet
  gets a verifier (task 0206; threat model, "A link from the RPC's word").
- **Whatever a C seller's wallet accepts, links.** Since the facilitator knows no wallet's rules,
  a session key or a delegated signer that the wallet doesn't limit to named contracts can sign
  the entry and move the link to another owner, who then sets the amounts of that payTo's
  delegated payments. The funds still go to the payTo. The README warns sellers to limit such keys
  first (threat model, "A wallet's own rules move a link").
- **A passkey wallet doesn't show the challenge by itself.** A passkey signs the entry's hash and
  its device shows nothing; the seller sees the text only when the wallet's app decodes the entry.
  The challenge stays a `String` argument for the wallets that do show it.
- **A C seller whose wallet needs another address's entry can't link.** Only the one entry is
  simulated, so a `__check_auth` that calls `require_auth` on a co-signer's address (an
  OpenZeppelin smart account with a delegated signer) fails every proof. Task 0205 takes the
  co-signers' entries too.
- **The entry may come back with `AddressV2` credentials** (CAP-71), which some wallets upgrade to
  before they sign; the facilitator issues `Address` and takes both.
- **A C seller can't link on mainnet yet:** no verifier is deployed there (task 0038), so a `C…`
  payTo gets `link_payto_not_supported` and can't take facilitator-delegated `upto` payments.
- **A multisig G seller whose master key is below medium** can't use SEP-53; it would prove
  through its `home_domain`, which can create a link but not take one over. If its linked owner
  leaves, the link stays until the seller gives the master key medium weight for a SEP-53 proof or
  an operator unlinks it by hand, which only testnet allows for now: the "first owner must
  release" case below, accepted for these sellers only. **Until that proof is built** (task 0015
  slice 5 decision 4), such a seller can't link on mainnet at all, since an operator's link counts on testnet only: it can't take facilitator-delegated
  `upto` payments there, and self-managed `upto` stays open to it.
- **A link whose owner changed since its challenge isn't moved** (code review of task 0015 slice 5
  PR 1): the proof links only while the payTo has the owner it had when the challenge was issued,
  so the signed text is always right about whom it replaces (decision 5).
- **A seller can't unlink or list its own links** through the routes; the operator does it on
  testnet. Task 0198 adds both.
- **Testnet exercises the check too,** before mainnet opens and after (decision 6).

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
- **The claim flow in the portal** (the ADR's first text): the check in `packages/api-keys`,
  called by the portal and the operator's script. The portal would need an RPC, and the work sits
  in another lane (task 0015 slice 5 decision 2).
- **The portal writes a registry for each network.** A second `DATABASE_URL` and claim flow in the
  portal, and a seller claims each payTo once per network. One registry for both comes instead
  (task 0196).
- **A `stellar.toml` proof moves a link too.** Simpler, but a domain's next controller takes the
  link without the account's key.
- **Full SEP-45 for C accounts.** Standard wallets would work, but it needs a second server key and
  a server-signed entry on top of its contract.
- **A SAC call of amount 0 for C accounts, with the challenge in the entry's nonce.** No contract
  to deploy, but the wallet shows a zero transfer instead of what is being signed.
- **No check on testnet.** Testnet would behave differently from mainnet and leave the check to unit
  tests. Accepted at first for the time after 0171; dropped on 2026-12-15 (decision 6).
- **Only self-managed `upto` on testnet.** Nobody could try delegated mode before mainnet.
