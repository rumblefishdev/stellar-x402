import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import type { Network } from "@x402/core/types";
import { getRpcClient } from "@x402/stellar";
import type { SentPayment } from "./sent.js";

/** What `checkPayment` reads from a network's RPC: an `rpc.Server` has it. */
export type CheckRpc = Pick<rpc.Server, "getLedgerEntries" | "getTransactions">;

/**
 * What the chain says about a sent payment, read at `latestLedger`:
 *
 * - `settled`: the payer's nonce is used, so the payment landed, in `ledger`. `transaction` is the
 *   transaction that carried it, whoever sent it, or null when the RPC no longer has that ledger
 *   or none of its transactions carries this nonce. `ledger` is null from an RPC that does not
 *   say which ledger wrote the entry.
 * - `pending`: the nonce is unused and the payment can still land, up to `expirationLedger`.
 *   `seconds` estimates when that ledger has closed; ask again then.
 * - `not_settled`: the nonce is unused and the payment can no longer land. Final.
 * - `unknown`: the nonce is unused, but so long after signing that a used nonce's entry could have
 *   expired too: the chain can no longer tell.
 */
export type PaymentCheck =
  | { status: "settled"; latestLedger: number; ledger: number | null; transaction: string | null }
  | { status: "pending"; latestLedger: number; expirationLedger: number; seconds: number }
  | { status: "not_settled"; latestLedger: number }
  | { status: "unknown"; latestLedger: number };

export interface CheckPaymentOptions {
  /** The RPC of the payment's network; by default upstream's client, which has no mainnet URL. */
  rpc?: (network: string) => CheckRpc;
}

/** A ledger's time as the project estimates it (0073's `LEDGER_SECONDS_ESTIMATE`). */
const LEDGER_SECONDS = 6;
/** Pages of `getTransactions` read for one ledger before giving up on finding the payment's. */
const MAX_PAGES = 10;
const PAGE = 200;

/** The temporary entry the host writes when the payer's nonce is used (`consume_nonce`). */
function nonceKey(payment: SentPayment): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(payment.payer).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(payment.nonce) }),
      ),
      durability: xdr.ContractDataDurability.temporary(),
    }),
  );
}

/** The network's state-archival settings, which hold the minimum life of a temporary entry. */
const ARCHIVAL_KEY = xdr.LedgerKey.configSetting(
  new xdr.LedgerKeyConfigSetting({
    configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
  }),
);

/** Whether a transaction envelope carries an auth entry signed by `payer` with `nonce`. */
function carries(envelope: xdr.TransactionEnvelope, payer: string, nonce: string): boolean {
  let tx: xdr.Transaction | undefined;
  switch (envelope.switch()) {
    case xdr.EnvelopeType.envelopeTypeTx():
      tx = envelope.v1().tx();
      break;
    case xdr.EnvelopeType.envelopeTypeTxFeeBump():
      tx = envelope.feeBump().tx().innerTx().v1().tx();
      break;
    default:
      return false;
  }
  return tx.operations().some((op) => {
    if (op.body().switch() !== xdr.OperationType.invokeHostFunction()) return false;
    return op
      .body()
      .invokeHostFunctionOp()
      .auth()
      .some((entry) => {
        const credentials = entry.credentials();
        if (credentials.switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
          return false;
        }
        const address = credentials.address();
        return (
          address.nonce().toString() === nonce &&
          Address.fromScAddress(address.address()).toString() === payer
        );
      });
  });
}

/** The successful transaction in `ledger` that used the payer's nonce, if the RPC still has it. */
async function findTransaction(
  server: CheckRpc,
  ledger: number,
  payment: SentPayment,
): Promise<string | null> {
  let page;
  try {
    page = await server.getTransactions({ startLedger: ledger, pagination: { limit: PAGE } });
    for (let pages = 1; ; pages += 1) {
      for (const tx of page.transactions) {
        if (tx.ledger !== ledger) return null;
        if (
          tx.status === rpc.Api.GetTransactionStatus.SUCCESS &&
          carries(tx.envelopeXdr, payment.payer, payment.nonce)
        ) {
          return tx.txHash;
        }
      }
      if (page.transactions.length < PAGE || pages >= MAX_PAGES) return null;
      page = await server.getTransactions({ pagination: { cursor: page.cursor, limit: PAGE } });
    }
  } catch {
    // A ledger past the RPC's history, or a failed read: the payment landed all the same.
    return null;
  }
}

/**
 * Asks the chain what became of a payment that left: the `payment` a `payment_unknown` or
 * `payment_rejected` carries. The payer's nonce entry and the network's minimum life of a temporary
 * entry are read in one RPC answer, so both are as of the same ledger. A failed read throws.
 */
export async function checkPayment(
  payment: SentPayment,
  options: CheckPaymentOptions = {},
): Promise<PaymentCheck> {
  const server = (options.rpc ?? ((network) => getRpcClient(network as Network)))(payment.network);
  const { entries, latestLedger } = await server.getLedgerEntries(nonceKey(payment), ARCHIVAL_KEY);
  const used = entries.find((entry) => entry.key.switch() === xdr.LedgerEntryType.contractData());
  const archival = entries.find(
    (entry) => entry.key.switch() === xdr.LedgerEntryType.configSetting(),
  );

  if (used) {
    // An entry from an RPC that leaves out the ledger that wrote it can't lead to the transaction.
    const ledger = used.lastModifiedLedgerSeq;
    if (ledger === undefined) {
      return { status: "settled", latestLedger, ledger: null, transaction: null };
    }
    return {
      status: "settled",
      latestLedger,
      ledger,
      transaction: await findTransaction(server, ledger, payment),
    };
  }
  // A signature is refused only in a ledger above its expiry (`rs-soroban-env`).
  if (latestLedger <= payment.expirationLedger) {
    return {
      status: "pending",
      latestLedger,
      expirationLedger: payment.expirationLedger,
      seconds: (payment.expirationLedger + 1 - latestLedger) * LEDGER_SECONDS,
    };
  }
  if (!archival) throw new Error("The network's state-archival settings could not be read.");
  const minTtl = archival.val.configSetting().stateArchivalSettings().minTemporaryTtl();
  // The payment could only land after `signedLedger`, and its entry would live `minTtl` ledgers
  // from there: until then, no entry means it never landed.
  return latestLedger < payment.signedLedger + minTtl
    ? { status: "not_settled", latestLedger }
    : { status: "unknown", latestLedger };
}
