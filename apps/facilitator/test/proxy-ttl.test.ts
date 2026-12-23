import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, test } from "vitest";
import {
  createProxyTtl,
  PROXY_TTL_POLL_MS,
  PROXY_TTL_UNREAD_FAILURES,
} from "../src/settlement/proxy-ttl.js";
import type { Scheduler } from "../src/timers.js";
import { PROXY, PROXY_WASM_HASH, proxyAnswer } from "./proxy-entries.js";

// `upto_proxy_ttl_ledgers` (task 0109): the ledgers left before the UptoProxy's instance or code
// is archived, read every hour and counted down between reads.

/** An RPC whose proxy entries live until `instance` and `code` (absent when `undefined`). */
function fakeRpc(state: { instance?: number; code?: number; latest: number; fail?: boolean }) {
  const keys: xdr.LedgerKey[] = [];
  const rpc = {
    keys,
    getLedgerEntries: async (key: xdr.LedgerKey) => {
      keys.push(key);
      if (state.fail) throw new Error("rpc down");
      return proxyAnswer(key, state);
    },
  };
  return rpc as typeof rpc & Parameters<typeof createProxyTtl>[0]["rpc"];
}

function setup(state: Parameters<typeof fakeRpc>[0]) {
  let clock = 1_000_000;
  const warnings: string[] = [];
  const rpc = fakeRpc(state);
  const reader = createProxyTtl({
    rpc,
    proxy: PROXY,
    logger: { warn: (msg) => void warnings.push(msg) },
    now: () => clock,
  });
  return { reader, rpc, warnings, advance: (ms: number) => void (clock += ms) };
}

describe("upto_proxy_ttl_ledgers", () => {
  test("is the lower of the instance's and the code's TTL, from the latest ledger", async () => {
    const { reader, rpc } = setup({ instance: 1_500_000, code: 1_200_000, latest: 1_000_000 });
    expect(reader.ledgersLeft()).toBeUndefined();
    await reader.runOnce();
    expect(reader.ledgersLeft()).toBe(200_000);
    // The code's key is the one the instance names.
    expect(
      xdr.expectUnionVariant(rpc.keys[1]!, "contractCode").contractCode.hash.toBytes(),
    ).toEqual(PROXY_WASM_HASH);
  });

  test("counts down 1 ledger per 5 s between reads", async () => {
    const { reader, advance } = setup({ instance: 1_500_000, code: 1_500_000, latest: 1_000_000 });
    await reader.runOnce();
    advance(60 * 60_000);
    expect(reader.ledgersLeft()).toBe(500_000 - 720);
  });

  test("keeps counting down from the last good read when a read fails", async () => {
    const state = { instance: 1_500_000, code: 1_500_000, latest: 1_000_000, fail: false };
    const { reader, warnings, advance } = setup(state);
    await reader.runOnce();
    state.fail = true;
    advance(24 * 60 * 60_000);
    await reader.runOnce();
    expect(reader.ledgersLeft()).toBe(500_000 - 17_280);
    expect(warnings).toEqual(["upto_proxy_ttl_read_failed"]);
  });

  test("is 0 after 3 failed reads with no good one since the start, so a firing alarm stays on", async () => {
    const state = { instance: 1_500_000, code: 1_500_000, latest: 1_000_000, fail: true };
    const { reader, warnings } = setup(state);
    for (let i = 1; i < PROXY_TTL_UNREAD_FAILURES; i++) {
      await reader.runOnce();
      expect(reader.ledgersLeft()).toBeUndefined();
    }
    await reader.runOnce();
    expect(reader.ledgersLeft()).toBe(0);
    expect(warnings).toHaveLength(PROXY_TTL_UNREAD_FAILURES);
    // The first good read serves the real value.
    state.fail = false;
    await reader.runOnce();
    expect(reader.ledgersLeft()).toBe(500_000);
  });

  test("is 0 when the instance or the code is gone, as after a testnet reset", async () => {
    for (const state of [{ code: 1_500_000 }, { instance: 1_500_000 }]) {
      const { reader } = setup({ ...state, latest: 1_000_000 });
      await reader.runOnce();
      expect(reader.ledgersLeft()).toBe(0);
    }
  });

  test("is never below 0", async () => {
    const { reader, advance } = setup({ instance: 1_000_100, code: 1_000_100, latest: 1_000_000 });
    await reader.runOnce();
    advance(60 * 60_000);
    expect(reader.ledgersLeft()).toBe(0);
  });

  test("reads at start, then every hour until stopped", async () => {
    const timers = new Map<number, () => void>();
    const ms: number[] = [];
    let next = 0;
    const schedule: Scheduler = {
      setTimeout(fn, delay) {
        ms.push(delay);
        timers.set(++next, fn);
        return next;
      },
      clearTimeout: (handle) => void timers.delete(handle as number),
    };
    const rpc = fakeRpc({ instance: 1_500_000, code: 1_500_000, latest: 1_000_000 });
    const reader = createProxyTtl({
      rpc,
      proxy: PROXY,
      logger: { warn: () => {} },
      now: () => 0,
      schedule,
    });
    /** Lets the reads under way land. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const fire = () => {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
    };
    reader.start();
    reader.start();
    await settle();
    // One read at start (the instance, then the code), and the next one an hour out.
    expect(rpc.keys.length).toBe(2);
    expect(ms).toEqual([PROXY_TTL_POLL_MS]);

    // The hour's callback reads again and schedules the hour after.
    fire();
    await settle();
    expect(rpc.keys.length).toBe(4);
    expect(ms).toEqual([PROXY_TTL_POLL_MS, PROXY_TTL_POLL_MS]);

    // A callback that fires after stop() reads nothing and schedules nothing.
    const late = [...timers.values()];
    reader.stop();
    expect(timers.size).toBe(0);
    for (const fn of late) fn();
    await settle();
    expect(rpc.keys.length).toBe(4);
    expect(timers.size).toBe(0);
  });
});
