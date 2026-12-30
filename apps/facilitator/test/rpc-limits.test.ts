import { RpcUnavailableError, type SorobanRpc } from "@stellar-x402/signer-pool";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { buildRpc } from "../src/rpc.js";

/** The limits `main()` gives its RPC client (0049), over a first URL under test and a healthy one, unless `second` says else. */
function client(first: Partial<SorobanRpc>, second: Partial<SorobanRpc> = {}) {
  const healthy = {
    getLatestLedger: async () => ({ sequence: 200, closeTime: String(Date.now() / 1000) }),
    getLedgerEntries: async () => ({ entries: [], latestLedger: 200 }),
    simulateTransaction: async () => ({ latestLedger: 200 }),
    ...second,
  };
  const config = {
    network: "stellar:testnet",
    rpcUrls: ["https://first.test", "https://second.test"],
  } as unknown as Config;
  const logger = { warn: vi.fn() };
  const rpc = buildRpc(
    config,
    logger,
    (url) => (url === "https://first.test" ? first : healthy) as unknown as SorobanRpc,
  );
  return { rpc, logger };
}

const hang = () => new Promise<never>(() => {});

describe("the RPC limits main() sets", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    [15, 100],
    [16, 200],
  ])("a latest ledger %d s old: the answer is ledger %d", async (age, sequence) => {
    const closeTime = String(Date.now() / 1000 - age);
    const { rpc, logger } = client({
      getLatestLedger: async () => ({ sequence: 100, closeTime }) as never,
    });
    expect((await rpc.getLatestLedger()).sequence).toBe(sequence);
    expect(logger.warn.mock.calls.map(([event, fields]) => [event, fields.reason])).toEqual(
      age > 15 ? [["rpc_failover", "error:StaleLedgerError"]] : [],
    );
  });

  it.each(["getLatestLedger", "getLedgerEntries", "simulateTransaction"] as const)(
    "%s that hangs is asked on the second URL after 500 ms",
    async (method) => {
      const { rpc, logger } = client({ [method]: hang });
      let answered = false;
      const call = (rpc[method] as () => Promise<unknown>)().then(() => (answered = true));
      await vi.advanceTimersByTimeAsync(499);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await call;
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        "rpc_failover",
        expect.objectContaining({ by: method, reason: "slow" }),
      );
    },
  );

  it.each([
    [
      "answers 429",
      async () => Promise.reject(Object.assign(new Error("x"), { response: { status: 429 } })),
      "http:429",
    ],
    ["hangs", hang, "timeout"],
  ])(
    "logs the first URL when it %s on a send that the second one takes",
    async (_, sendTransaction, reason) => {
      const taken = async () => ({ status: "PENDING", latestLedger: 200 }) as never;
      const { rpc, logger } = client({ sendTransaction }, { sendTransaction: taken });
      const sent = rpc.sendTransaction({} as never);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await sent).toMatchObject({ status: "PENDING" });
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith("rpc_send_failed", {
        component: "rpc",
        network: "stellar:testnet",
        rpc: expect.stringMatching(/^RPC_URLS\[0\]#/),
        reason,
      });
    },
  );

  it.each([
    ["getLedgerEntries", 5_000],
    ["simulateTransaction", 10_000],
  ] as const)("%s that hangs on a URL is given up there after %d ms", async (method, ms) => {
    const { rpc } = client({ [method]: hang }, { [method]: hang });
    let error: unknown;
    const call = (rpc[method] as () => Promise<unknown>)().catch((e: unknown) => (error = e));
    // The second URL is asked 500 ms after the first.
    await vi.advanceTimersByTimeAsync(ms + 499);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(error).toBeInstanceOf(RpcUnavailableError);
  });
});
