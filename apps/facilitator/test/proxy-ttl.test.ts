import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, test } from "vitest";
import { createProxyTtl, PROXY_TTL_POLL_MS } from "../src/settlement/proxy-ttl.js";
import type { Scheduler } from "../src/timers.js";

// `upto_proxy_ttl_ledgers` (task 0109): the ledgers left before the UptoProxy's instance or code
// is archived, read every hour and counted down between reads.

const PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const HASH = Buffer.alloc(32, 7);

function instanceEntry(liveUntilLedgerSeq: number) {
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(PROXY).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(HASH),
          storage: null,
        }),
      ),
    }),
  );
  return { val, liveUntilLedgerSeq };
}

/** An RPC whose proxy entries live until `instance` and `code` (absent when `undefined`). */
function fakeRpc(state: { instance?: number; code?: number; latest: number; fail?: boolean }) {
  const keys: xdr.LedgerKey[] = [];
  const rpc = {
    keys,
    getLedgerEntries: async (key: xdr.LedgerKey) => {
      keys.push(key);
      if (state.fail) throw new Error("rpc down");
      const isCode = key.switch().name === "contractCode";
      const until = isCode ? state.code : state.instance;
      const entries =
        until === undefined ? [] : [isCode ? { liveUntilLedgerSeq: until } : instanceEntry(until)];
      return { entries, latestLedger: state.latest };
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
    expect(rpc.keys[1]!.contractCode().hash()).toEqual(HASH);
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
    reader.start();
    reader.start();
    expect(rpc.keys.length).toBe(1);
    expect(ms).toEqual([PROXY_TTL_POLL_MS]);
    reader.stop();
    expect(timers.size).toBe(0);
  });
});
