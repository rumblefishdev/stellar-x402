import { randomBytes } from "node:crypto";
import { Address, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import { settleArgs } from "./simulate-upto.js";
import { addressCredentials, type UptoTerms } from "./verify-upto.js";

/**
 * An entry {@link AuthEntrySigner.signAuthEntry} refused to sign; nothing was sent to the key. Only
 * a bug of ours or an attack builds one, so `/settle` ends the payment with its own final reason,
 * never a retryable signing failure (review of #393, decision 3).
 */
export class AuthEntryRefusedError extends Error {
  override readonly name = "AuthEntryRefusedError";
}

/**
 * Signs the fee account's authorization of one `settle_upto` call (ADR 0017 decision 1): the
 * facilitator's consent in facilitator-delegated mode. Takes the unsigned entry, not a hash, so
 * the signer checks what it signs ({@link receiverEntryProblem}) and builds the preimage itself.
 * Resolves the entry signed, valid until `expirationLedger`; rejects one it won't sign.
 */
export interface AuthEntrySigner {
  signAuthEntry(
    entry: xdr.SorobanAuthorizationEntry,
    opts: {
      /** The client's signed entry, whose expiry bounds this one's. */
      clientEntry: xdr.SorobanAuthorizationEntry;
      /** The entry's last valid ledger: the bound it shares with the transaction (decision 2). */
      expirationLedger: number;
      networkPassphrase: string;
    },
  ): Promise<xdr.SorobanAuthorizationEntry>;
}

/**
 * The fee account's unsigned entry for `settle_upto` at `actual`: an address entry of
 * `terms.receiverAuthorizer`, with no sub-invocations and a new random nonce, so the host refuses
 * the same entry twice (ADR 0017). The signer sets its expiry.
 */
export function receiverEntry(
  proxy: string,
  terms: UptoTerms,
  actual: bigint,
  nonce: bigint = randomBytes(8).readBigInt64BE(),
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(terms.receiverAuthorizer).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(proxy).toScAddress(),
          functionName: "settle_upto",
          args: settleArgs(terms, actual),
        }),
      ),
      subInvocations: [],
    }),
  });
}

/** An entry's contract call at its root, or `undefined` for any other root. */
function rootCall(entry: xdr.SorobanAuthorizationEntry): xdr.InvokeContractArgs | undefined {
  const fn = entry.rootInvocation().function();
  return fn.switch() === xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()
    ? fn.contractFn()
    : undefined;
}

/**
 * The fee account's own entry's address credentials, or `undefined` for any other kind: we build it
 * with `Address` credentials ({@link receiverEntry}), so an `AddressV2` one isn't ours.
 */
function addressOf(
  entry: xdr.SorobanAuthorizationEntry,
): xdr.SorobanAddressCredentials | undefined {
  return entry.credentials().switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddress()
    ? entry.credentials().address()
    : undefined;
}

/**
 * Why the fee account must not sign `entry`, or `undefined` when it may (ADR 0017 decision 1,
 * 0015 slice 4 decision 6): the credential is `signer`'s own address; the root is `settle_upto`
 * on `proxy`, the network's canonical UptoProxy, with no sub-invocations; its arguments are the
 * client's signed terms (token, from, to, receiver authorizer, maximum, payment id, window and
 * allowance expiry) at an actual amount from 0 to the maximum; and the expiry is no later than the
 * client's. A bug upstream then can't get the fee account's signature on anything else: a SAC
 * `transfer`, another contract, or another payment's `settle_upto`. Only the current fee account:
 * a retired one waits (0015 slice 4 decision 9).
 */
export function receiverEntryProblem(
  signer: string,
  proxy: string,
  entry: xdr.SorobanAuthorizationEntry,
  clientEntry: xdr.SorobanAuthorizationEntry,
  expirationLedger: number,
): string | undefined {
  const credentials = addressOf(entry);
  if (!credentials) return "the entry isn't an address entry";
  if (Address.fromScAddress(credentials.address()).toString() !== signer)
    return `the entry's address isn't ${signer}`;
  const call = rootCall(entry);
  if (!call || call.functionName().toString() !== "settle_upto")
    return "the entry's root isn't settle_upto";
  if (Address.fromScAddress(call.contractAddress()).toString() !== proxy)
    return `the entry's contract isn't the UptoProxy ${proxy}`;
  if (entry.rootInvocation().subInvocations().length > 0) return "the entry has sub-invocations";
  // The client's entry may carry `AddressV2` credentials (CAP-71), as `/verify` accepts (review
  // of #393, decision 4).
  const client = addressCredentials(clientEntry);
  const clientCall = rootCall(clientEntry);
  const approve = clientEntry.rootInvocation().subInvocations()[0]?.function();
  if (
    !client ||
    !clientCall ||
    Address.fromScAddress(clientCall.contractAddress()).toString() !== proxy ||
    clientCall.functionName().toString() !== "settle_upto" ||
    clientCall.args().length !== 7 ||
    approve?.switch() !==
      xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn() ||
    approve.contractFn().args().length !== 4
  )
    return "the client's entry isn't an address entry of settle_upto on the UptoProxy";
  const [token, to, receiverAuthorizer, max, paymentId, validAfter, deadline] = clientCall.args();
  const allowanceExpiration = approve.contractFn().args()[3]!;
  if (receiverAuthorizer!.toXDR("base64") !== new Address(signer).toScVal().toXDR("base64"))
    return `the client's receiver authorizer isn't ${signer}`;
  const args = call.args();
  if (args.length !== 10) return "the entry's settle_upto doesn't take 10 arguments";
  // `settleArgs`' order, each from the client's signed terms but the actual amount.
  const expected = [
    token,
    xdr.ScVal.scvAddress(client.address()),
    to,
    receiverAuthorizer,
    max,
    undefined,
    paymentId,
    validAfter,
    deadline,
    allowanceExpiration,
  ];
  for (const [index, want] of expected.entries())
    if (want && args[index]!.toXDR("base64") !== want.toXDR("base64"))
      return `the entry's settle_upto argument ${index} isn't the client's`;
  const [actual, maximum] = [args[5]!, max!];
  if (actual.switch() !== xdr.ScValType.scvI128() || maximum.switch() !== xdr.ScValType.scvI128())
    return "the entry's amounts aren't i128";
  const amount = scValToBigInt(actual);
  if (amount < 0n || amount > scValToBigInt(maximum))
    return `the entry's actual amount ${amount} isn't from 0 to the client's maximum`;
  if (!Number.isInteger(expirationLedger) || expirationLedger <= 0)
    return `the expiry ${expirationLedger} isn't a ledger`;
  if (expirationLedger > client.signatureExpirationLedger())
    return (
      `the expiry ${expirationLedger} is after the client's ` +
      `${client.signatureExpirationLedger()}`
    );
  return undefined;
}
