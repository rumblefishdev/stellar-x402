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

/** Circle's testnet USDC issuer, the asset of the USDC SAC every deployed seller asks for. */
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/** The account's testnet USDC in atomic units (7 decimals); an error without a USDC trustline. */
export async function usdcBalance(account: string): Promise<bigint> {
  const { balances } = await horizon.loadAccount(account);
  const usdc = balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER,
  );
  if (!usdc) throw new Error(`${account} has no testnet USDC trustline`);
  const [whole, fraction = ""] = usdc.balance.split(".");
  return BigInt(whole!) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
}

/** How long Horizon may take to ingest a ledger the RPC already confirmed. */
const HORIZON_LAG_MS = 30_000;

/**
 * The transaction as Horizon records it. The facilitator answers `/settle` once the RPC has the
 * transaction, and Horizon can be a few seconds behind: a 404 is asked again until it isn't. Once
 * Horizon has it, its balances include it too, so read them after this.
 */
async function horizonTransaction(hash: string) {
  const deadline = Date.now() + HORIZON_LAG_MS;
  for (;;) {
    try {
      return await horizon.transactions().transaction(hash).call();
    } catch (error) {
      const notYet = (error as { response?: { status?: number } }).response?.status === 404;
      if (!notYet || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

/** The account that paid the transaction's fee: the fee bump's, when it has one. */
export async function feeAccount(hash: string): Promise<string> {
  return (await horizonTransaction(hash)).fee_account;
}

/**
 * Whether the transaction succeeded, once Horizon has it. Call it before reading the balances it
 * changed.
 */
export async function transactionSucceeded(hash: string): Promise<boolean> {
  return (await horizonTransaction(hash)).successful;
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
