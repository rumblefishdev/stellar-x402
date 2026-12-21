import { describe, expect, it, vi } from "vitest";
import { checkRpcNetwork } from "../src/rpc-network.js";

/** What the RPC answers to getNetwork: a plain function, so a refusal is never left unhandled. */
let answer: () => Promise<{ passphrase: string }>;
const rpc = { getNetwork: () => answer() };
vi.mock("@x402/stellar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@x402/stellar")>()),
  getRpcClient: () => rpc,
}));

const MAINNET = "Public Global Stellar Network ; September 2015";
const TESTNET = "Test SDF Network ; September 2015";

describe("the RPC's network, read at start", () => {
  it("passes when it is the server's network", async () => {
    answer = async () => ({ passphrase: MAINNET });
    await expect(
      checkRpcNetwork("stellar:pubnet", "https://rpc.example.com/"),
    ).resolves.toBeUndefined();
  });

  it("refuses a testnet RPC on a mainnet server", async () => {
    answer = async () => ({ passphrase: TESTNET });
    await expect(checkRpcNetwork("stellar:pubnet", "https://rpc.example.com/")).rejects.toThrow(
      "STELLAR_X402_RPC_URL is an RPC of another network than stellar:pubnet",
    );
  });

  it("refuses an RPC it cannot read, without repeating its URL", async () => {
    const failure = Object.assign(
      new Error("request to https://rpc.example.com/api-key-123 failed"),
      {
        code: "ECONNREFUSED",
      },
    );
    answer = () => Promise.reject(failure);
    const refusal: unknown = await checkRpcNetwork(
      "stellar:pubnet",
      "https://rpc.example.com/api-key-123",
    ).catch((error: unknown) => error);
    expect(String(refusal)).toContain(
      "STELLAR_X402_RPC_URL cannot be read, so its network is unknown (ECONNREFUSED)",
    );
    expect(String(refusal)).not.toContain("api-key-123");
  });
});
