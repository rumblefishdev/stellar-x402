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
 * transfer of the payer's. Only the nonce and the expiry are taken from what was asked: neither
 * changes what is paid.
 */
export function asksForTransfer(preimage: string, transfer: OwnTransfer): boolean {
  const asked = xdr.HashIdPreimage.fromXDR(preimage, "base64");
  if (asked.switch() !== xdr.EnvelopeType.envelopeTypeSorobanAuthorization()) return false;
  const expected = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(getNetworkPassphrase(transfer.network))),
      nonce: asked.sorobanAuthorization().nonce(),
      signatureExpirationLedger: asked.sorobanAuthorization().signatureExpirationLedger(),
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
    }),
  );
  return expected.toXDR("base64") === preimage;
}

/** The last ledger the signature asked for would be valid in. */
export function askedExpiry(preimage: string): number {
  return xdr.HashIdPreimage.fromXDR(preimage, "base64")
    .sorobanAuthorization()
    .signatureExpirationLedger();
}
