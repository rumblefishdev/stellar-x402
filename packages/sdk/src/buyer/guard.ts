import { Address, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Network } from "@x402/core/types";
import { getNetworkPassphrase } from "@x402/stellar";

/** The transfer a payment makes: the chosen offer's terms, and the account that pays them. */
export interface OwnTransfer {
  network: Network;
  /** The asset contract. */
  asset: string;
  payer: string;
  payTo: string;
  amount: bigint;
}

/**
 * Whether what a signer was asked to sign is this transfer, on its network, with no other call
 * under it. The auth entry comes from the RPC's simulation, so an RPC that lies can ask for any
 * transfer of the payer's. Only the nonce, the expiry and the kind of address credentials are taken
 * from what was asked: none of them changes what is paid. The newer kind (CAP-71) also signs the
 * payer's address, so that is compared too.
 */
export function asksForTransfer(preimage: string, transfer: OwnTransfer): boolean {
  const asked = askedAuthorization(preimage);
  if (!asked) return false;
  const payer = new Address(transfer.payer).toScAddress();
  const terms = {
    networkId: hash(Buffer.from(getNetworkPassphrase(transfer.network))),
    nonce: asked.nonce,
    signatureExpirationLedger: asked.signatureExpirationLedger,
    invocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(transfer.asset).toScAddress(),
          functionName: "transfer",
          args: [
            nativeToScVal(transfer.payer, { type: "address" }),
            nativeToScVal(transfer.payTo, { type: "address" }),
            nativeToScVal(transfer.amount, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  };
  const expected =
    asked instanceof xdr.HashIdPreimageSorobanAuthorizationWithAddress
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({ ...terms, address: payer }),
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization(terms),
        );
  return expected.toXDR("base64") === preimage;
}

/** The last ledger the signature asked for would be valid in. */
export function askedExpiry(preimage: string): number {
  const asked = askedAuthorization(preimage);
  if (!asked) throw new TypeError("not a Soroban authorization");
  return asked.signatureExpirationLedger;
}

/** The authorization a preimage is for, with either kind of address credentials. */
function askedAuthorization(preimage: string) {
  const asked = xdr.HashIdPreimage.fromXDR(preimage, "base64");
  switch (asked.type) {
    case "envelopeTypeSorobanAuthorization":
      return asked.sorobanAuthorization;
    case "envelopeTypeSorobanAuthorizationWithAddress":
      return asked.sorobanAuthorizationWithAddress;
    default:
      return undefined;
  }
}
