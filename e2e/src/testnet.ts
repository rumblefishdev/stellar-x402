import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  rpc,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { PaymentPayload } from "@x402/core/types";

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
    return units(balances.find((b) => b.asset_type === "native")!.balance);
  } catch (error) {
    if ((error as { response?: { status?: number } }).response?.status === 404) return undefined;
    throw error;
  }
}

/** Circle's testnet USDC issuer, the asset of the USDC SAC every deployed seller asks for. */
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = new Asset("USDC", USDC_ISSUER);
/** Testnet USDC's Stellar Asset Contract. */
export const USDC_SAC_TESTNET = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

const soroban = new rpc.Server("https://soroban-testnet.stellar.org");

/** Submits one classic operation from `account`, signed by it, through Horizon. */
async function submit(account: Keypair, operation: ReturnType<typeof Operation.changeTrust>) {
  const source = await horizon.loadAccount(account.publicKey());
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  tx.sign(account);
  return (await horizon.submitTransaction(tx)).hash;
}

/** Opens a USDC trustline on `account`, so it can receive testnet USDC. */
export const trustUsdc = (account: Keypair) =>
  submit(account, Operation.changeTrust({ asset: USDC }));

/** Removes `account`'s USDC trustline; it must hold no USDC. */
export const untrustUsdc = (account: Keypair) =>
  submit(account, Operation.changeTrust({ asset: USDC, limit: "0" }));

/**
 * Lands the payment's own operation and signed auth entry in a transaction of `runner`'s, before
 * any facilitator sends it, as a front-runner who copied the payload would. Its payer's nonce is
 * then used, and the payment can't land again. Returns the hash, once the transaction succeeded.
 */
export async function frontRun(payload: PaymentPayload, runner: Keypair): Promise<string> {
  const inner = TransactionBuilder.fromXDR(
    (payload.payload as { transaction: string }).transaction,
    Networks.TESTNET,
  ) as Transaction;
  const op = inner.operations[0] as Operation.InvokeHostFunction;
  const built = new TransactionBuilder(await soroban.getAccount(runner.publicKey()), {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: op.func, auth: op.auth ?? [] }))
    .setTimeout(120)
    .build();
  const tx = await soroban.prepareTransaction(built);
  tx.sign(runner);
  const sent = await soroban.sendTransaction(tx);
  if (sent.status !== "PENDING") {
    const reason = sent.errorResult?.result().switch().name ?? "";
    throw new Error(`the RPC refused the front-run ${sent.hash}: ${sent.status} ${reason}`);
  }
  const landed = await soroban.pollTransaction(sent.hash, { attempts: 40 });
  if (landed.status !== "SUCCESS") throw new Error(`the front-run ${sent.hash} ${landed.status}`);
  return sent.hash;
}

/** The account's testnet USDC in atomic units (7 decimals); an error without a USDC trustline. */
export async function usdcBalance(account: string): Promise<bigint> {
  const { balances } = await horizon.loadAccount(account);
  const usdc = balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER,
  );
  if (!usdc) throw new Error(`${account} has no testnet USDC trustline`);
  return units(usdc.balance);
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

/**
 * Waits until Horizon has ingested the ledger after the one the RPC is on now, since the
 * facilitator may confirm through its other RPC, which can be a ledger ahead of this one. A refused
 * `/settle` gives no transaction to wait for, so a check that nothing moved reads the balance after
 * this, once anything that landed by then is in it.
 */
export async function horizonCaughtUp(): Promise<void> {
  const { sequence } = await soroban.getLatestLedger();
  const deadline = Date.now() + HORIZON_LAG_MS;
  for (;;) {
    const { records } = await horizon.ledgers().order("desc").limit(1).call();
    if ((records[0]?.sequence ?? 0) >= sequence + 1) return;
    if (Date.now() > deadline) throw new Error(`Horizon hasn't reached ledger ${sequence + 1}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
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

/**
 * The amounts the transaction credited, as Horizon's effects record them: a Stellar Asset Contract
 * transfer to an account shows as `account_credited`. Read them to see who received a payment
 * when the receiver's balance may move for other reasons too.
 */
export async function credits(
  hash: string,
): Promise<{ account: string; asset: string; amount: bigint }[]> {
  await horizonTransaction(hash);
  const { records } = await horizon.effects().forTransaction(hash).limit(200).call();
  return records
    .filter((effect) => effect.type === "account_credited")
    .map((effect) => {
      const credited = effect as unknown as {
        account: string;
        amount: string;
        asset_type: string;
        asset_code?: string;
        asset_issuer?: string;
      };
      const asset =
        credited.asset_type === "native"
          ? "native"
          : `${credited.asset_code}:${credited.asset_issuer}`;
      return { account: credited.account, asset, amount: units(credited.amount) };
    });
}

/** A Horizon amount ("0.0010000") in atomic units (7 decimals). */
function units(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
}

/** Testnet USDC as Horizon names an asset in an effect: its code and issuer. */
export const USDC_ASSET = `USDC:${USDC_ISSUER}`;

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
