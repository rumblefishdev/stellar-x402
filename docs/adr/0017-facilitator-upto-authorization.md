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
  The `upto` e2e suite (`settleCall`) and `testnet-smoke.ts` already build it that way.
- The pool takes a `ContractCall` of `func` and `auth`, and passes signed auth entries through
  unchanged, as it does the payer's (`submitter.ts:108`).
- The facilitator's signer has only `signTransaction` (`packages/signer-pool/src/types.ts:22`). The
  OpenBao adapter signs a 32-byte hash (`signatureOf`, `apps/facilitator/src/adapters/openbao-signer.ts:204`).
- `/settle` claims the settlement record before it sends anything
  (`apps/facilitator/src/settlement/settle.ts:991`). A repeat call is matched by the fingerprint,
  a hash of the whole payload and requirements (`fingerprintOf`, AD-6); a different one is refused
  as a mismatch, and only a record with the same fingerprint reopens (`reopenable`).
- A client's `upto` signature can be valid for hours: up to the allowance cap of 17,280 ledgers
  (`contracts/upto-proxy/README.md`), and ADR 0015 set no shorter facilitator-side window. The pool
  holds a channel until the transaction's `maxLedger` (AD-22, `submitter.ts`), and `/verify` caps
  an `exact` client's signature at `MAX_VALIDITY_LEDGERS`, 66 ledgers by default.

## Decision

1. **The facilitator's settlement code builds and signs the fee account's entry** and adds it to
   `ContractCall.auth`, next to the payer's. The pool doesn't change: it still never authorizes a
   call, and still refuses source-account entries. The signer gets a `signAuthEntry` method that
   takes the unsigned entry, the expiry and the network passphrase, not a hash, as
   `signTransaction` takes XDR. The adapter builds the preimage itself and signs only an entry
   whose credential address is the fee account, for this network, whose root invocation is
   `settle_upto` on the upto-proxy, with no sub-invocations; it refuses anything else. A bug
   upstream then can't get the fee account's signature on another call, such as a SAC `transfer`.
   Signing an entry for a settlement stays within ADR 0013's "the OpenBao key signs settlements
   only".
2. **The entry and the transaction share one bound,** the lower of the client's
   `signatureExpirationLedger` and the latest ledger plus `MAX_VALIDITY_LEDGERS`, taken from a
   fresh ledger read when the facilitator signs, right after the claim. The entry's last valid ledger is that bound, and the pool gets it
   as the transaction's `maxLedger` (AD-22), so the entry lives no longer than the transaction can
   and a transaction that doesn't land holds its channel no longer than an `exact` one. The
   `/verify` cap of `MAX_VALIDITY_LEDGERS` on the client's signature doesn't apply to `upto`: its
   window is the resource's `maxTimeoutSeconds`, checked by `upto`'s own `/verify` rules (task
   0015), as ADR 0015 chose.
3. **The facilitator signs only after its `/settle` request wins the settlement record's claim.**
   Two `/settle` calls for one payment that arrive together never both get a signed entry.
4. **`actual_amount` is part of the fingerprint.** A repeat `/settle` with a different amount is
   refused as a mismatch and never reopens the record, so the facilitator signs at most one amount
   per payment. This is what `fingerprintOf` does today; `upto` keeps it.

What the facilitator checks before it signs:

- `requirements.extra.receiverAuthorizer` is a receiver authorizer this facilitator publishes, so
  the payment is facilitator-delegated (spec, "Receiver Authorizer Modes"). In self-managed mode
  the seller signs, and the facilitator adds no entry.
- `actual_amount` is between 0 and the ceiling, and the call it signs is, byte for byte as XDR, the
  call it sends.
- The caller may set the amount for that payTo (ADR 0018).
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
  facilitator-delegated `upto` (ADR 0015).
- **A rotation follows a fixed order.** Clients sign the receiver authorizer's address, so after the
  old fee account is merged (ADR 0013's runbook) or its medium threshold rises above the key's
  weight, no open delegated payment bound to it can settle: the seller has served and isn't paid.
  A planned rotation therefore publishes the new receiver authorizer first, waits one window (at
  most a day, ADR 0015), and only then merges the old account or raises its threshold. A rotation
  after a key theft can't wait: the open facilitator-delegated payments bound to the old address
  are lost, and their sellers aren't paid.
- **A transaction that misses its bound** ends its attempt as an `exact` one does, even when the
  client's signature is still valid; it is never held for hours.

## Alternatives considered

- **The pool signs the entry,** through a new "authorize as the facilitator" option. It keeps every
  use of the key in one package, but the pool would authorize calls without knowing the payment,
  its mode or its caller.
- **A short life for the entry,** such as a few minutes from signing, with the transaction still
  bounded by the client's expiry. A copied entry is useful for less time, but a settlement that
  waits for a channel account can outlive its entry and fail, and the entry can only cause the
  same settlement anyway. Decision 2 bounds both together instead.
- **Bound the transaction by the client's expiry alone.** A transaction that doesn't land would hold
  its channel for up to a day.
- **Sign a hash, as `signTransaction`'s adapter does inside.** A simpler signer, but it signs
  whatever hash the caller passes.
- **A different amount reopens an unsent record.** A seller could correct a wrong amount, but one
  payment would then have two signed amounts.
- **Sign before the claim.** A simpler order, but racing `/settle` calls each get a signed entry.
- **A separate receiver authorizer account:** declined in ADR 0015 on 2026-12-07; a separate key in
  the same OpenBao doesn't survive a theft of the server.
