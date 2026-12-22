/**
 * Pays one paid route and prints the answer: Prices API with mainnet USDC (real money),
 * SorobanScan with testnet USDC.
 *
 *   BUYER_SECRET=S… MAINNET_RPC_URL=https://… pnpm buy prices.price native
 *   BUYER_SECRET=S… MAINNET_RPC_URL=https://… pnpm buy prices.ohlcv native 24h
 *   BUYER_SECRET=S… MAINNET_RPC_URL=https://… pnpm buy prices.batch native USDC:GA5Z…
 *   BUYER_SECRET=S… pnpm buy sorobanscan.transaction <hash>
 *   BUYER_SECRET=S… pnpm buy sorobanscan.events <contract id>
 *   BUYER_SECRET=S… pnpm buy sorobanscan.interface <contract id>
 *
 * PRICES_API_URL and SOROBANSCAN_API_URL point it at another deployment of a service.
 */
import { buy, PAYMENT, ROUTES, type RouteName } from "./routes.js";

const [route, ...args] = process.argv.slice(2);
if (route === undefined || !Object.hasOwn(ROUTES, route)) {
  console.error(`usage: pnpm buy <${Object.keys(ROUTES).join("|")}> [arguments]`);
  process.exit(2);
}
// An empty path segment still answers 402, and a payment for it would be refused after it was sent.
if (route.startsWith("sorobanscan.") && !args[0]) {
  const what = route === "sorobanscan.transaction" ? "a transaction hash" : "a contract id";
  console.error(`${route} needs ${what}`);
  process.exit(2);
}
const secret = process.env.BUYER_SECRET;
if (!secret) {
  console.error("BUYER_SECRET is required: an account holding USDC on the route's network");
  process.exit(2);
}
const { network, explorer } = PAYMENT[ROUTES[route as RouteName].service];
// The payment library refuses http, and a user name or password in the URL, with an error that
// quotes the URL.
if (
  network === "stellar:pubnet" &&
  !/^https:\/\/[^/?#@]+([/?#]|$)/.test(process.env.MAINNET_RPC_URL ?? "")
) {
  console.error(
    "MAINNET_RPC_URL is required: the https URL of a mainnet Soroban RPC, with no user name or password",
  );
  process.exit(2);
}

const bought = await buy(route as RouteName, args, secret);
if (bought.payment) {
  console.log(`${bought.status} ${bought.url}`);
  console.log(bought.body?.slice(0, 600));
  console.log(`paid         ${bought.payment.amount} (atomic units) of ${bought.payment.asset}`);
  // The SDK holds a transaction only when the seller's answer named a settlement's hash.
  console.log(
    bought.payment.transaction
      ? `transaction  https://stellar.expert/explorer/${explorer}/tx/${bought.payment.transaction}`
      : "transaction  none named: the seller's answer carried no settlement hash",
  );
} else if (bought.error) {
  const outcome = {
    none: "nothing paid",
    not_settled: "the seller refused the payment",
    unknown: "outcome unknown, the payment may have settled",
  }[bought.error.paid];
  console.log(`${bought.url}\n${outcome}: ${bought.error.code} (${bought.error.cause})`);
  process.exitCode = 1;
} else {
  console.log(`${bought.status} ${bought.url}\nnothing paid: the seller asked for no payment`);
  console.log(bought.body?.slice(0, 600));
  process.exitCode = 1;
}
