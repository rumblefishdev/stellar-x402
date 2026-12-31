import type { AddressInfo } from "node:net";
import { checkTrustline } from "@rumblefishdev/stellar-x402/seller";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const { payTo, facilitatorUrl, apiKey, rpcUrl, port, host } = loadConfig(process.env);

// A payTo without the USDC trustline can't be paid, and nothing would say so: a buyer's client
// finds it before signing and sends nothing, so the seller sees only unpaid requests. Checked before
// the first one, without signing anything.
const trustline = await checkTrustline({
  account: payTo,
  asset: USDC_TESTNET_ADDRESS,
  network: "stellar:testnet",
  rpcUrl,
});
if (trustline.status === "missing") {
  console.error(
    `SELLER_ADDRESS ${payTo} can't receive testnet USDC (${trustline.reason}): add the trustline ` +
      `to ${trustline.classicAsset} from that account, then start again.`,
  );
  process.exit(1);
}
if (trustline.status === "unknown") {
  console.warn(`Could not check SELLER_ADDRESS's USDC trustline (${trustline.reason}); starting.`);
}

// Unset, `host` leaves the server on every interface.
const server = createApp({ payTo, facilitatorUrl, apiKey }).listen(
  { port, host },
  (error?: Error) => {
    // Express hands a failed start (such as a port in use) to this callback, not to a throw.
    if (error) throw error;
    // The bound port, not the configured one: PORT=0 leaves the choice to the system.
    const bound = server.address() as AddressInfo;
    console.log(
      `Paid weather API on http://${urlHost(bound)}:${bound.port}/weather?city=Warsaw, paying ${payTo}`,
    );
  },
);

/** `localhost` on every interface, otherwise the bound address, an IPv6 one in brackets. */
function urlHost({ address, family }: AddressInfo): string {
  if (address === "::" || address === "0.0.0.0") return "localhost";
  return family === "IPv6" ? `[${address}]` : address;
}
