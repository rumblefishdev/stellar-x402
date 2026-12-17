/** Testnet's text under mainnet's names: the same file or line, as mainnet's unit should have it. */
export const renamed = (text: string) =>
  text
    .replaceAll("x402-production", "x402-pubnet")
    .replaceAll("testnet", "pubnet")
    .replaceAll("TESTNET", "PUBNET");
