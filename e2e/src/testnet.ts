import {
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

/** Testnet accounts and balances, through friendbot and Horizon. */

export const NETWORK = "stellar:testnet";
/** The native asset's Stellar Asset Contract on testnet: every account holds XLM, no trustline. */
export const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

/** A fresh testnet account, funded by friendbot with 10,000 XLM. */
export async function fundedAccount(): Promise<Keypair> {
  const key = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${key.publicKey()}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`friendbot answered ${response.status}`);
  return key;
}

/** The account's XLM in stroops, or `undefined` when the account doesn't exist. */
export async function xlmBalance(account: string): Promise<bigint | undefined> {
  try {
    const { balances } = await horizon.loadAccount(account);
    const native = balances.find((b) => b.asset_type === "native")!.balance;
    const [whole, fraction = ""] = native.split(".");
    return BigInt(whole!) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
  } catch (error) {
    if ((error as { response?: { status?: number } }).response?.status === 404) return undefined;
    throw error;
  }
}

/** Whether Horizon knows the transaction and it succeeded. */
export async function transactionSucceeded(hash: string): Promise<boolean> {
  const record = await horizon.transactions().transaction(hash).call();
  return record.successful;
}

/** Merges `account` into `into`: the account no longer exists, and can receive nothing. */
export async function mergeAway(account: Keypair, into: string): Promise<string> {
  const source = await horizon.loadAccount(account.publicKey());
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.accountMerge({ destination: into }))
    .setTimeout(60)
    .build();
  tx.sign(account);
  const result = await horizon.submitTransaction(tx);
  return result.hash;
}
