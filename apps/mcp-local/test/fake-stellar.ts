import type { CheckRpc } from "@rumblefishdev/stellar-x402/buyer";
import type { SchemeNetworkClient } from "@x402/core/types";
import { vi } from "vitest";

/**
 * The SDK builds upstream's scheme client and RPC client itself, so a test that imports this file
 * puts its own in their place: the scheme that "signs" and the RPC the chain is read from.
 */
export const fakes = {} as { scheme: SchemeNetworkClient; rpc: CheckRpc };
vi.mock("@x402/stellar/exact/client", () => ({
  ExactStellarScheme: class {
    scheme = "exact";
    createPaymentPayload: SchemeNetworkClient["createPaymentPayload"] = (...args) =>
      fakes.scheme.createPaymentPayload(...args);
  },
}));
vi.mock("@x402/stellar", async (importOriginal) => {
  const upstream = await importOriginal<typeof import("@x402/stellar")>();
  const getRpcClient: typeof upstream.getRpcClient = (...args) => {
    // Upstream still refuses a network it has no RPC for.
    upstream.getRpcClient(...args);
    return fakes.rpc as ReturnType<typeof upstream.getRpcClient>;
  };
  return { ...upstream, getRpcClient };
});
