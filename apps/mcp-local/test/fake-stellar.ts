import type { CheckRpc } from "@stellar-x402/sdk/buyer";
import { vi } from "vitest";

/**
 * The SDK builds its RPC client itself, so a test that imports this file puts its own in its place:
 * `rpc` reads the chain and `simulate` answers whether a payment would succeed. Horizon is not
 * asked how fast ledgers close.
 */
export const fakes = {} as { rpc: CheckRpc; simulate: () => Promise<unknown> };
vi.mock("@x402/stellar", async (importOriginal) => {
  const upstream = await importOriginal<typeof import("@x402/stellar")>();
  const getRpcClient: typeof upstream.getRpcClient = (...args) => {
    // Upstream still refuses a network it has no RPC for.
    upstream.getRpcClient(...args);
    const client: unknown = { ...fakes.rpc, simulateTransaction: () => fakes.simulate() };
    return client as ReturnType<typeof upstream.getRpcClient>;
  };
  return { ...upstream, getRpcClient, getEstimatedLedgerCloseTimeSeconds: async () => 5 };
});
