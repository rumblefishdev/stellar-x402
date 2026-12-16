import {
  Account,
  Address,
  authorizeInvocation,
  BASE_FEE,
  contract,
  nativeToScVal,
  Operation,
  type rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { Network } from "@x402/core/types";
import {
  getNetworkPassphrase,
  handleSimulationResult,
  type ClientStellarSigner,
} from "@x402/stellar";

/** The transfer a payment makes: the chosen offer's terms. */
export interface Transfer {
  network: Network;
  /** The asset contract. */
  asset: string;
  payTo: string;
  amount: bigint;
  /** The last ledger the payer's signature is valid in. */
  expirationLedger: number;
}

/**
 * The transaction of an `exact` payment, as base64 XDR, and the nonce the chain will know it by.
 *
 * The entry the payer signs is made here, from the transfer alone. The RPC is asked only whether
 * the transfer would succeed, before anything is signed: it can't change what is signed, and it
 * never gets a signed payment it could submit itself. The facilitator simulates the signed one, and
 * takes the fee and the resources from that.
 */
export async function signTransfer(
  server: rpc.Server,
  signer: ClientStellarSigner,
  transfer: Transfer,
): Promise<{ transaction: string; nonce: string }> {
  const { network, asset, payTo, amount, expirationLedger } = transfer;
  const payer = signer.address;
  const networkPassphrase = getNetworkPassphrase(network);
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(asset).toScAddress(),
    functionName: "transfer",
    args: [
      nativeToScVal(payer, { type: "address" }),
      nativeToScVal(payTo, { type: "address" }),
      nativeToScVal(amount, { type: "i128" }),
    ],
  });
  // No account of the payer's is the source: the facilitator sends the transaction from its own.
  const transactionWith = (
    auth: xdr.SorobanAuthorizationEntry[],
    sorobanData?: xdr.SorobanTransactionData,
  ) =>
    new TransactionBuilder(new Account(contract.NULL_ACCOUNT, "0"), {
      fee: BASE_FEE,
      networkPassphrase,
      sorobanData,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
          auth,
        }),
      )
      .setTimeout(0)
      .build();

  // Throws for any answer but a success, and names what the asset contract refuses: a missing
  // trustline or a balance too low.
  const simulation = await server.simulateTransaction(transactionWith([]));
  handleSimulationResult(simulation, { payer, payee: payTo, asset });
  const { transactionData } = simulation as rpc.Api.SimulateTransactionSuccessResponse;

  const entry = await authorizeInvocation({
    signer: async (preimage) => {
      const { signedAuthEntry, error } = await signer.signAuthEntry(preimage.toXDR("base64"), {
        networkPassphrase,
        address: payer,
      });
      if (error) throw new Error(`The signer refused: ${error.message}`);
      return Buffer.from(signedAuthEntry, "base64");
    },
    publicKey: payer,
    validUntilLedgerSeq: expirationLedger,
    invocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
    networkPassphrase,
  });
  return {
    // With the simulation's Soroban data: when the fee is too high, our facilitator reads from it
    // which archived entries to restore (0066).
    transaction: transactionWith([entry], transactionData.build()).toXDR(),
    nonce: entry.credentials().address().nonce().toString(),
  };
}
