/**
 * Pays one paid route of Prices API or SorobanScan with testnet USDC and prints the answer.
 *
 *   BUYER_SECRET=S… pnpm buy prices.price native
 *   BUYER_SECRET=S… pnpm buy prices.ohlcv native 24h
 *   BUYER_SECRET=S… pnpm buy prices.batch native USDC:GA5Z…
 *   BUYER_SECRET=S… pnpm buy sorobanscan.transaction <hash>
 *   BUYER_SECRET=S… pnpm buy sorobanscan.events <contract id>
 *   BUYER_SECRET=S… pnpm buy sorobanscan.interface <contract id>
 *
 * PRICES_API_URL and SOROBANSCAN_API_URL point it at another deployment of a service.
 */
import { buy, ROUTES, type RouteName } from "./routes.js";

const [route, ...args] = process.argv.slice(2);
if (route === undefined || !(route in ROUTES)) {
  console.error(`usage: pnpm buy <${Object.keys(ROUTES).join("|")}> [arguments]`);
  process.exit(2);
}
const secret = process.env.BUYER_SECRET;
if (!secret) {
  console.error("BUYER_SECRET is required: a testnet account holding USDC");
  process.exit(2);
}

const bought = await buy(route as RouteName, args, secret);
if (bought.payment) {
  console.log(`${bought.status} ${bought.url}`);
  console.log(bought.body?.slice(0, 600));
  console.log(`paid         ${bought.payment.amount} (atomic units) of ${bought.payment.asset}`);
  console.log(
    `transaction  https://stellar.expert/explorer/testnet/tx/${bought.payment.transaction}`,
  );
} else {
  console.log(`${bought.url}\nno settlement: ${bought.error?.code} (${bought.error?.cause})`);
  process.exitCode = 1;
}
