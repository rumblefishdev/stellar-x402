import { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";

/** The networks this example sells and buys on, by their CAIP-2 ids. */
export type Network = "stellar:testnet" | "stellar:pubnet";

/** Each network's name in a message, its USDC contract, and its name on stellar.expert. */
export const NETWORKS: Record<Network, { name: string; usdc: string; explorer: string }> = {
  "stellar:testnet": { name: "testnet", usdc: USDC_TESTNET_ADDRESS, explorer: "testnet" },
  // Circle's USDC: real money.
  "stellar:pubnet": { name: "mainnet", usdc: USDC_PUBNET_ADDRESS, explorer: "public" },
};
