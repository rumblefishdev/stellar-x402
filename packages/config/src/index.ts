/** CAIP-2 identifiers of the Stellar networks the facilitator serves. */
export const STELLAR_NETWORKS = {
  testnet: "stellar:testnet",
  pubnet: "stellar:pubnet",
} as const;

/**
 * Whether a request for `network` must carry an API key: `stellar:pubnet` does, and every other
 * network, testnet first, takes none (ADR 0007's amendment of 2026-11-03). `network` is the
 * request's own `paymentRequirements.network`, unchecked, so it may be anything. The facilitator
 * checks the key by it, and the router passes the key on by it, so both follow one rule.
 */
export const requiresApiKey = (network: unknown): boolean => network === STELLAR_NETWORKS.pubnet;

export type StellarNetwork = (typeof STELLAR_NETWORKS)[keyof typeof STELLAR_NETWORKS];

export function isStellarNetwork(value: string): value is StellarNetwork {
  return Object.values<string>(STELLAR_NETWORKS).includes(value);
}

/**
 * The model search embeds with (ADR 0014), pinned by its revision. The search model's image
 * fetches its files at this revision, and the facilitator compares each vector's model with
 * `SEARCH_MODEL_ID`, so a vector of another model is embedded again.
 */
export const SEARCH_MODEL_REPO = "ibm-granite/granite-embedding-30m-english";
export const SEARCH_MODEL_REVISION = "9b5b096411652ec1189c68fcfb90d0a82c5b45af";
export const SEARCH_MODEL_ID = `${SEARCH_MODEL_REPO}@${SEARCH_MODEL_REVISION}`;
