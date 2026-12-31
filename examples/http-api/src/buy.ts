/**
 * Pays the example seller's route once and prints the answer and the transaction.
 *
 *   BUYER_SECRET=S… pnpm buy                                          # testnet
 *   STELLAR_NETWORK=stellar:pubnet STELLAR_RPC_URL=https://… \
 *     BUYER_SECRET=S… pnpm buy                                        # mainnet: real money
 *
 * SELLER_URL is the route with its query, `http://localhost:4021/weather?city=Warsaw` by default.
 */
import { createPayingFetch, PaymentError } from "@stellar-x402/sdk/buyer";
import { createEd25519Signer } from "@x402/stellar";
import { loadBuyerConfig } from "./config.js";
import { NETWORKS } from "./network.js";

/** The route's price, 0.001 USDC in atomic units: a seller that asks for more gets no payment. */
const PRICE = 10_000n;

const { network, secret, rpcUrl, url } = loadBuyerConfig(process.env);
const { name, usdc, explorer } = NETWORKS[network];
const pay = createPayingFetch({
  signer: createEd25519Signer(secret, network),
  network,
  rpcUrl,
  assets: { [usdc]: { maxPerCall: PRICE } },
});

try {
  const response = await pay(url);
  console.log(`${response.status} ${await response.text()}`);
  if (response.payment) {
    const { amount, transaction } = response.payment;
    console.log(`paid         ${amount} atomic units of ${name} USDC`);
    console.log(
      transaction
        ? `transaction  https://stellar.expert/explorer/${explorer}/tx/${transaction}`
        : "transaction  none named: the seller's answer carried no settlement hash",
    );
  } else {
    console.log("nothing paid: the seller asked for no payment");
    process.exitCode = 1;
  }
} catch (error) {
  if (!(error instanceof PaymentError)) throw error;
  const outcome = {
    none: "nothing paid",
    not_settled: "the seller refused the payment",
    unknown: "outcome unknown, the payment may have settled",
  }[error.paid];
  console.error(`${outcome}: ${error.message} (${error.code}: ${String(error.cause)})`);
  process.exitCode = 1;
}
