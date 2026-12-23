import { createPayingFetch, PaymentError, type Paid } from "@rumblefishdev/stellar-x402/buyer";
import { createEd25519Signer, USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";

/** The two services that sell data per request, by their public address. */
export const SERVICES = {
  prices: process.env.PRICES_API_URL ?? "https://prices-api.sorobanscan.com",
  sorobanscan: process.env.SOROBANSCAN_API_URL ?? "https://api-testnet.sorobanscan.com",
} as const;

/**
 * What each service takes, and its network's name on stellar.expert. Prices API takes mainnet
 * USDC, which is real money.
 */
export const PAYMENT = {
  prices: { network: "stellar:pubnet", asset: USDC_PUBNET_ADDRESS, explorer: "public" },
  sorobanscan: { network: "stellar:testnet", asset: USDC_TESTNET_ADDRESS, explorer: "testnet" },
} as const;

interface Route {
  service: keyof typeof SERVICES;
  /** The price of one request, in USDC atomic units (7 decimals). */
  price: bigint;
  /** The route as the catalog lists it: the parameters' names erased. */
  listing: string;
  /** The request for the command line's arguments. */
  request: (args: string[]) => { path: string; init?: RequestInit };
}

const get = (path: string) => ({ path });
const segment = encodeURIComponent;

/** The six paid routes. Each has a twin under `/v1/` that asks for an API key. */
export const ROUTES = {
  "prices.price": {
    service: "prices",
    price: 10_000n,
    listing: "/x402/v1/assets/:/price",
    request: ([asset = "native"]) => get(`/x402/v1/assets/${segment(asset)}/price`),
  },
  "prices.ohlcv": {
    service: "prices",
    price: 50_000n,
    listing: "/x402/v1/assets/:/ohlcv",
    request: ([asset = "native", timeframe = "24h"]) =>
      get(`/x402/v1/assets/${segment(asset)}/ohlcv?timeframe=${segment(timeframe)}`),
  },
  "prices.batch": {
    service: "prices",
    price: 50_000n,
    listing: "/x402/v1/prices/batch",
    request: (assets) => ({
      path: "/x402/v1/prices/batch",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ assets: assets.length > 0 ? assets : ["native"] }),
      },
    }),
  },
  "sorobanscan.transaction": {
    service: "sorobanscan",
    price: 10_000n,
    listing: "/x402/v1/transactions/:",
    request: ([hash = ""]) => get(`/x402/v1/transactions/${segment(hash)}`),
  },
  "sorobanscan.events": {
    service: "sorobanscan",
    price: 10_000n,
    listing: "/x402/v1/contracts/:/events",
    request: ([contract = ""]) => get(`/x402/v1/contracts/${segment(contract)}/events`),
  },
  "sorobanscan.interface": {
    service: "sorobanscan",
    price: 10_000n,
    listing: "/x402/v1/contracts/:/interface",
    request: ([contract = ""]) => get(`/x402/v1/contracts/${segment(contract)}/interface`),
  },
} as const satisfies Record<string, Route>;
export type RouteName = keyof typeof ROUTES;

/** A paid request's answer and its settlement, or why there is none. */
export interface Bought {
  url: string;
  status?: number;
  body?: string;
  payment?: { transaction: string | null; network: string; asset: string; amount: string };
  /**
   * The buyer's SDK's error; `paid` says whether money may have moved. The SDK reports any answer
   * of 400 or above to a sent payment as `payment_unknown`, `paid: "unknown"`: these sellers
   * settle only an answer below 400, but a gateway's 504 can come while the settlement goes on.
   */
  error?: { code: string; paid: Paid; cause: string };
}

/**
 * Pays `route` once with `secret`'s account and returns the answer. The buyer never pays more
 * than the route's price: a seller that asks for more gets no payment.
 */
export async function buy(route: RouteName, args: string[], secret: string): Promise<Bought> {
  const { service, price, request } = ROUTES[route] as Route;
  const { network, asset } = PAYMENT[service];
  const signer = createEd25519Signer(secret, network);
  const pay = createPayingFetch({
    signer,
    network,
    // Mainnet has no default RPC.
    rpcUrl: network === "stellar:pubnet" ? process.env.MAINNET_RPC_URL : undefined,
    assets: { [asset]: { maxPerCall: price } },
  });
  const { path, init } = request(args);
  const url = new URL(path, SERVICES[service]).toString();
  try {
    const response = await pay(url, init);
    return { url, status: response.status, body: await response.text(), payment: response.payment };
  } catch (error) {
    if (!(error instanceof PaymentError)) throw error;
    return {
      url,
      error: { code: error.code, paid: error.paid, cause: String(error.cause ?? error.message) },
    };
  }
}
