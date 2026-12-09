# ADR 0017: How the facilitator authorizes a facilitator-delegated `upto` settlement

- Status: proposed
- Date: 2026-12-09 (task 0015)

## Context

- `settle_upto` asks for two authorizations (`contracts/upto-proxy/src/lib.rs:123-136`): the
  payer's, signed by the client when it pays, and `receiver_authorizer.require_auth()`, which
  covers every argument, `actual_amount` included. In facilitator-delegated mode the receiver
  authorizer is the facilitator's fee account, with no separate key (ADR 0015, the `upto` trigger
  answered on 2026-12-07). The fee account is the facilitator key's own account (ADR 0015).
- An `exact` settlement carries one auth entry, the payer's. The facilitator key signs only the
  transaction, for the channel account that sends it, and the fee bump. It has never authorized
  anything inside a call: the pool says so (`packages/signer-pool/src/submitter.ts:33`) and refuses
  a source-account auth entry, which would authorize as the channel account
  (`SourceAccountAuthError`, since `d85b041`).
- So the fee account's authorization must be an address-credential entry: it names the fee
  account, carries its own nonce and `signatureExpirationLedger`, and the facilitator key signs it.
  The `upto` e2e suite and `testnet-smoke.ts` still give it as a source-account entry, so the pool
  refuses them. The testnet run of 2026-11-12 used an address-credential entry.
- The pool takes a `ContractCall` of `func` and `auth`, and passes signed auth entries through
  unchanged, as it does the payer's (`submitter.ts:108`).
- The facilitator's signer has only `signTransaction` (`packages/signer-pool/src/types.ts:22`). The
  OpenBao adapter signs a 32-byte hash (`signatureOf`, `apps/facilitator/src/adapters/openbao-signer.ts:204`).
- `/settle` claims the settlement record before it sends anything
  (`apps/facilitator/src/settlement/settle.ts:991`).

## Decision

1. **The facilitator's settlement code builds and signs the fee account's entry** and adds it to
   `ContractCall.auth`, next to the payer's. The pool doesn't change: it still never authorizes a
   call, and still refuses source-account entries. The signer gets a `signAuthEntry` method, which
   signs the entry's hash through the same OpenBao key. Signing an entry for a settlement stays
   within ADR 0013's "the OpenBao key signs settlements only".
2. **The entry's last valid ledger is the client's `signatureExpirationLedger`.** The pool already
   bounds the transaction there (AD-22), so the entry never expires while the payment can still
   settle, and lives no longer than the transaction can.
3. **The facilitator signs only after its `/settle` request wins the settlement record's claim.**
   Two `/settle` calls for one payment that arrive together never both get a signed entry.

What the facilitator checks before it signs:

- `requirements.extra.receiverAuthorizer` is a receiver authorizer this facilitator publishes, so
  the payment is facilitator-delegated (spec, "Receiver Authorizer Modes"). In self-managed mode
  the seller signs, and the facilitator adds no entry.
- `actual_amount` is between 0 and the ceiling, and the call it signs is, byte for byte as XDR, the
  call it sends.
- The caller may set the amount for that payTo (task 0015, decision 2).
- The enforcing simulation passes with both entries in place.

Each entry gets a new random nonce, so the host refuses the same entry twice.

## Consequences

- **A leaked signed entry can only cause the same settlement.** It covers these exact arguments,
  once, until the client's expiry; whoever sends it pays the fee.
- **The facilitator key now sets what a payer pays,** within the ceiling and only to the payTo the
  client signed. A stolen key can do the same for every open facilitator-delegated authorization,
  as ADR 0015 accepted.
- **This works only while the fee account's medium threshold is at most the facilitator key's
  weight.** `require_auth` on a G address checks medium. When ADR 0015's 500 XLM trigger raises
  that threshold, the change must move the receiver authorizer to another account or stop
  facilitator-delegated `upto` (ADR 0015). Moving it is a rotation: the facilitator keeps treating
  the old address as its own until every authorization bound to it has expired.
- **The e2e suite and `testnet-smoke.ts` change** to an address-credential entry signed by the fee
  account (task 0015).

## Alternatives considered

- **The pool signs the entry,** through a new "authorize as the facilitator" option. It keeps every
  use of the key in one package, but the pool would authorize calls without knowing the payment,
  its mode or its caller.
- **A short life for the entry,** such as a few minutes from signing. A copied entry is useful for
  less time, but a settlement that waits for a channel account can outlive its entry and fail, and
  the entry can only cause the same settlement anyway.
- **Sign before the claim.** A simpler order, but racing `/settle` calls each get a signed entry.
- **A separate receiver authorizer account:** declined in ADR 0015 on 2026-12-07; a separate key in
  the same OpenBao doesn't survive a theft of the server.
