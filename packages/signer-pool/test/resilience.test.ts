import { Address, FeeBumpTransaction, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  FallbackRpc,
  NoChannelsError,
  QueueTimeoutError,
  RpcTimeoutError,
  RpcUnavailableError,
  SettlementSubmitter,
  SimulationCheckError,
  checkFacilitatorBalance,
  readAccountEntry,
  type FallbackRpcOptions,
  type SorobanRpc,
  type SubmitterEvent,
  type SubmitterOptions,
} from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, accountEntry, channels, facilitator, ledgerEntries } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";

const call = () => ({
  func: xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 7))).toScAddress(),
      functionName: "settle_upto",
      args: [],
    }),
  ),
  auth: [],
});

function setup(opts: Partial<SubmitterOptions> = {}, n = 1) {
  const fake = new FakeRpc(
    Object.fromEntries([
      [facilitator.publicKey(), 500n],
      ...channels.map((c, i) => [c, BigInt(1000 * (i + 1))]),
    ]),
  );
  const events: SubmitterEvent[] = [];
  const submitter = new SettlementSubmitter({
    rpc: fake,
    networkPassphrase: PASSPHRASE,
    signer: keypairSigner(facilitator),
    channels: channels.slice(0, n),
    inclusionFee: 100,
    now: () => fake.closeTime * 1000,
    sleep: async () => {},
    onEvent: (e) => events.push(e),
    ...opts,
  });
  return { fake, submitter, events };
}

const innerSeq = (fake: FakeRpc) =>
  (fake.sent.at(-1) as FeeBumpTransaction).innerTransaction.sequence;

describe("uncertain sends", () => {
  it("resends after a thrown send and reports success", async () => {
    const { fake, submitter } = setup();
    fake.sendScript.push("THROW");
    const sent: string[] = [];
    const res = await submitter.submit(call(), { onSent: (h) => sent.push(h) });
    expect(res.status).toBe("success");
    expect(sent).toEqual([res.hash]);
    expect(fake.calls.sendTransaction).toBe(2);
  });

  it("settles by hash when a lost reply's transaction already landed (resend gets txBadSeq)", async () => {
    const { fake, submitter } = setup();
    fake.sendScript.push("ACCEPT_THEN_THROW");
    const res = await submitter.submit(call());
    // The resend saw txBadSeq because the first attempt was applied; that is not a rejection.
    expect(res).toMatchObject({ status: "success", feeCharged: 41000n });
    expect(fake.sequences.get(channels[0]!)).toBe(1001n);
    await submitter.submit(call());
    expect(innerSeq(fake)).toBe("1002");
  });

  it("expires when every send fails, then re-reads the sequence", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20 });
    fake.sendScript.push(...Array<"THROW">(10).fill("THROW"));
    const res = await submitter.submit(call());
    expect(res.status).toBe("expired");
    const reads = fake.calls.getLedgerEntries!;
    fake.sendScript = [];
    const next = await submitter.submit(call());
    expect(next.status).toBe("success");
    expect(fake.calls.getLedgerEntries).toBe(reads + 1);
  });

  it("rebuilds once after a plain txBadSeq, and rejects if it repeats", async () => {
    const { fake, submitter } = setup();
    fake.sequences.set(channels[0]!, 7000n);
    await submitter.submit(call()); // primes the cache, lands at 7001
    fake.sequences.set(channels[0]!, 9000n);
    const res = await submitter.submit(call());
    expect(res.status).toBe("success");
    expect(innerSeq(fake)).toBe("9001");

    // A reader that keeps returning a stale sequence: the rebuild is rejected too.
    fake.sequences.set(channels[0]!, 12_000n);
    Object.assign(fake, {
      getLedgerEntries: async (key: xdr.LedgerKey) => ({
        entries: [accountEntry(key.account().accountId(), 1n)],
        latestLedger: fake.ledger,
      }),
    });
    const again = await submitter.submit(call());
    expect(again).toMatchObject({ status: "rejected", errorCode: "txBadSeq" });
    expect(submitter.stats().sequenceResyncs).toBe(2);
  });
});

describe("sequence reads", () => {
  /** Makes the first `n` account reads answer no entry, as the public RPC seemed to under load. */
  const failReads = (fake: FakeRpc, n: number) => {
    const getLedgerEntries = fake.getLedgerEntries.bind(fake);
    Object.assign(fake, {
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        if (n-- > 0) return { entries: [], latestLedger: fake.ledger };
        return getLedgerEntries(key);
      },
    });
  };

  it("retries a failed sequence read on the next ledger", async () => {
    const { fake, submitter, events } = setup();
    failReads(fake, 2);
    const res = await submitter.submit(call());
    expect(res.status).toBe("success");
    expect(innerSeq(fake)).toBe("1001");
    expect(events.filter((e) => e.type === "read-retry")).toHaveLength(2);
    expect(submitter.stats().readRetries).toBe(2);
  });

  it("refuses without sending once the time bound passes, and quarantines a missing channel", async () => {
    const { fake, submitter, events } = setup({ timeoutSeconds: 20 }, 2);
    failReads(fake, Infinity);
    await expect(submitter.submit(call())).rejects.toThrow("Account not found");
    expect(fake.calls.sendTransaction ?? 0).toBe(0);
    expect(submitter.stats()).toMatchObject({
      readRetries: 2, // each retry waits for a ledger after the current one: 2 polls, 10 s
      refused: { other: 1 },
      quarantined: 1,
      channels: 1,
      busy: 0,
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "channel-quarantined", channel: channels[0] }),
    );
  });

  it("keeps the channel when reads fail for another reason", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20 });
    Object.assign(fake, {
      getLedgerEntries: async () => Promise.reject(new Error("fetch failed")),
    });
    await expect(submitter.submit(call())).rejects.toThrow("fetch failed");
    expect(submitter.stats()).toMatchObject({ quarantined: 0, channels: 1, busy: 0 });
  });

  it("stops failed reads at the caller's deadline, with the read's error, and keeps the channel (0056)", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 60 });
    // A real outage: ledger polls fail too (time still passes), so the wait between reads ends on
    // its deadline, not on a new ledger.
    const closeLedger = fake.getLatestLedger.bind(fake);
    Object.assign(fake, {
      getLedgerEntries: async () => Promise.reject(new Error("fetch failed")),
      getLatestLedger: async () => {
        await closeLedger();
        throw new Error("fetch failed");
      },
    });
    const deadline = fake.closeTime * 1000 + 10_000;
    await expect(submitter.submit(call(), { deadline })).rejects.toThrow("fetch failed");
    // Within a ledger of the deadline, not the 60 s window.
    expect(fake.closeTime * 1000).toBeGreaterThanOrEqual(deadline);
    expect(fake.closeTime * 1000).toBeLessThanOrEqual(deadline + fake.ledgerSeconds * 1000);
    expect(fake.calls.sendTransaction ?? 0).toBe(0);
    expect(submitter.stats()).toMatchObject({ quarantined: 0, channels: 1, busy: 0 });
  });

  it("still retires a channel with no entry after timeoutSeconds, past the caller's deadline (0056)", async () => {
    const { fake, submitter, events } = setup({ timeoutSeconds: 60 });
    failReads(fake, Infinity);
    const start = fake.closeTime * 1000;
    await expect(submitter.submit(call(), { deadline: start + 10_000 })).rejects.toThrow(
      "Account not found",
    );
    expect(fake.closeTime * 1000).toBeGreaterThanOrEqual(start + 60_000);
    expect(submitter.stats()).toMatchObject({ quarantined: 1, channels: 0 });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "channel-quarantined", channel: channels[0] }),
    );
  });

  it("keeps reading to timeoutSeconds after one 'no entry', even when later reads fail (0056)", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 60 });
    let reads = 0;
    Object.assign(fake, {
      getLedgerEntries: async () => {
        if (reads++ === 0) return { entries: [], latestLedger: fake.ledger };
        throw new Error("fetch failed");
      },
    });
    const start = fake.closeTime * 1000;
    await expect(submitter.submit(call(), { deadline: start + 10_000 })).rejects.toThrow(
      "fetch failed",
    );
    // The "no entry" answer sticks: the 502s past the deadline don't end the window early.
    expect(fake.closeTime * 1000).toBeGreaterThanOrEqual(start + 60_000);
    // The last read failed rather than answering "no entry", so the channel stays.
    expect(submitter.stats()).toMatchObject({ quarantined: 0, channels: 1, busy: 0 });
  });

  it("fails waiting calls once the last channel is quarantined", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20 });
    failReads(fake, Infinity);
    const [first, second] = await Promise.allSettled([
      submitter.submit(call()),
      submitter.submit(call()),
    ]);
    expect(first.status === "rejected" && first.reason).toBeInstanceOf(Error);
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(NoChannelsError);
    expect(submitter.stats().refused).toMatchObject({ other: 1, "no-channels": 1 });
  });
});

describe("uncertain sends, any error", () => {
  it("confirms by hash when a resend after a lost reply gets txTooLate", async () => {
    const { fake, submitter } = setup();
    fake.sendScript.push("ACCEPT_THEN_THROW", "ERROR_TOO_LATE");
    const res = await submitter.submit(call());
    expect(res.status).toBe("success"); // the first attempt landed; not "rejected"
    expect(fake.sequences.get(channels[0]!)).toBe(1001n);
    // The cached sequence followed the landing, so the next call is not txBadSeq.
    expect((await submitter.submit(call())).status).toBe("success");
    expect(innerSeq(fake)).toBe("1002");
  });

  it("does not resend past the time bound after TRY_AGAIN_LATER", async () => {
    // Bound 15 s; sends at +0 and +10 get TRY_AGAIN_LATER, and the next wait ends past +15. A
    // resend then would get txTooLate from the network.
    const { fake, submitter } = setup({ timeoutSeconds: 15 });
    fake.sendScript.push("TRY_AGAIN_LATER", "TRY_AGAIN_LATER");
    const res = await submitter.submit(call());
    expect(res.status).toBe("expired"); // not "rejected" with txTooLate
    expect(fake.calls.sendTransaction).toBe(2);
    expect(fake.sequences.get(channels[0]!)).toBe(1000n);
  });
});

describe("unreachable RPC", () => {
  /** Setup with a clock that also advances on every sleep, so waits end when no ledger closes. */
  const setupVirtual = (opts: Partial<SubmitterOptions> = {}) => {
    const live = { fake: undefined as unknown as FakeRpc, extra: 0 };
    const ctx = setup({
      now: () => live.fake.closeTime * 1000 + live.extra,
      sleep: async (ms) => {
        live.extra += ms;
      },
      timeoutSeconds: 20,
      confirmGraceSeconds: 10,
      ...opts,
    });
    live.fake = ctx.fake;
    return ctx;
  };
  /** Makes `method` on the fake fail while `down.on` is true. */
  const outage = (fake: FakeRpc, method: "getTransaction" | "getLatestLedger") => {
    const down = { on: true };
    const original = (fake[method] as (...a: unknown[]) => Promise<unknown>).bind(fake);
    Object.assign(fake, {
      [method]: async (...a: unknown[]) =>
        down.on ? Promise.reject(new Error("fetch failed")) : original(...a),
    });
    return down;
  };

  it("reports pending when status checks keep failing, then resolves and frees the channel", async () => {
    const { fake, submitter, events } = setupVirtual();
    const down = outage(fake, "getTransaction");
    const res = await submitter.submit(call());
    expect(res.status).toBe("pending");
    expect(res.hash).toBeDefined();
    expect(submitter.pool.busy).toBe(1); // held until the outcome is known

    down.on = false;
    await vi.waitFor(() => expect(events.some((e) => e.type === "resolved")).toBe(true));
    expect(events.find((e) => e.type === "resolved")).toMatchObject({
      result: { status: "success", hash: res.hash },
    });
    expect(submitter.stats()).toMatchObject({ busy: 0, resolved: { success: 1 } });
    expect((await submitter.submit(call())).status).toBe("success");
    expect(innerSeq(fake)).toBe("1002");
  });

  it("emits no resolved event when the late confirmation ends pending too (0088)", async () => {
    const { fake, submitter, events } = setupVirtual();
    fake.stalled = true;
    // A node without the history: it can't say the transaction didn't land.
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      return { ...res, oldestLedger: res.latestLedger } as typeof res;
    };
    const down = outage(fake, "getTransaction");
    const res = await submitter.submit(call());
    expect(res.status).toBe("pending");
    expect(submitter.pool.busy).toBe(1);

    down.on = false;
    await vi.waitFor(() => expect(submitter.pool.busy).toBe(0));
    expect(events.some((e) => e.type === "resolved")).toBe(false);
    expect(submitter.stats().resolved.pending).toBe(0);
  });

  it("returns when no ledger can be read at all", async () => {
    const { fake, submitter } = setupVirtual();
    const down = outage(fake, "getLatestLedger");
    const res = await submitter.submit(call());
    expect(res.status).toBe("pending");
    expect(submitter.pool.busy).toBe(1);
    down.on = false;
    await vi.waitFor(() => expect(submitter.pool.busy).toBe(0));
  });
});

describe("deadline and hooks", () => {
  it("refuses a call still waiting for a channel at its deadline", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20 });
    fake.stalled = true; // the first call holds the only channel until it expires
    const [first, second] = await Promise.allSettled([
      submitter.submit(call()),
      submitter.submit(call(), { deadline: fake.closeTime * 1000 + 10_000 }),
    ]);
    expect(first).toMatchObject({ status: "fulfilled", value: { status: "expired" } });
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(QueueTimeoutError);
    expect(submitter.stats().refused["queue-timeout"]).toBe(1);
    expect(fake.sent).toHaveLength(1);
  });

  it("refuses a queued call at its deadline without pipelining too", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20, pipeline: false });
    fake.stalled = true;
    const [, second] = await Promise.allSettled([
      submitter.submit(call()),
      submitter.submit(call(), { deadline: fake.closeTime * 1000 + 10_000 }),
    ]);
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(QueueTimeoutError);
    expect(fake.sent).toHaveLength(1);
  });

  it("calls onSigned with the hash before the first send, even when the send is uncertain", async () => {
    const { fake, submitter } = setup();
    fake.sendScript.push("ACCEPT_THEN_THROW", "ERROR_TOO_LATE");
    const signed: [string, number][] = [];
    const sent: string[] = [];
    const res = await submitter.submit(call(), {
      onSigned: (h) => void signed.push([h, fake.calls.sendTransaction ?? 0]),
      onSent: (h) => sent.push(h),
    });
    expect(res.status).toBe("success");
    expect(signed).toEqual([[res.hash, 0]]);
    expect(sent).toEqual([]); // never acknowledged as accepted
  });
});

describe("events and stats", () => {
  it("emits sent, retry, final and refused events and folds them into stats", async () => {
    const { fake, submitter, events } = setup({ maxFeeStroops: 50_000 }, 2);
    fake.sendScript.push("TRY_AGAIN_LATER");
    await Promise.all([submitter.submit(call()), submitter.submit(call())]);
    fake.failOnChain = true;
    await submitter.submit(call());
    fake.failOnChain = false;
    fake.resourceFee = 60_000;
    await expect(submitter.submit(call())).rejects.toThrow();
    fake.resourceFee = 40_000;
    await expect(
      submitter.submit(call(), {
        checkSimulation: () => {
          throw new Error("bad balance change");
        },
      }),
    ).rejects.toBeInstanceOf(SimulationCheckError);

    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "sent")).toHaveLength(3);
    expect(types.filter((t) => t === "send-retry")).toHaveLength(1);
    expect(types.filter((t) => t === "final")).toHaveLength(3);

    const stats = submitter.stats();
    expect(stats).toMatchObject({
      channels: 2,
      busy: 0,
      queued: 0,
      byStatus: { success: 2, failed: 1, rejected: 0, expired: 0 },
      refused: { "fee-limit": 1, check: 1, simulation: 0, other: 0 },
      errorCodes: { txFailed: 1 },
      sendRetries: 1,
      feesChargedStroops: 123000n,
    });
    expect(Object.values(stats.landingsByLedger).reduce((a, b) => a + b, 0)).toBe(3);
  });

  it("counts refused simulations", async () => {
    const { fake, submitter } = setup();
    fake.simulation = "error";
    await expect(submitter.submit(call())).rejects.toThrow("boom");
    expect(submitter.stats().refused).toMatchObject({ simulation: 1, other: 0 });
  });

  it("keeps settling when a listener throws", async () => {
    const { submitter } = setup({
      onEvent: () => {
        throw new Error("listener bug");
      },
    });
    expect((await submitter.submit(call())).status).toBe("success");
  });
});

/** An endpoint whose every method fails, hangs or answers, as configured. */
function endpoint(behaviour: "ok" | "fail" | "hang", calls: string[] = []): SorobanRpc {
  const answer = (name: string, value: unknown) => () => {
    calls.push(name);
    if (behaviour === "fail") return Promise.reject(new Error(`${name} failed`));
    if (behaviour === "hang") return new Promise(() => {});
    return Promise.resolve(value);
  };
  return {
    getLedgerEntries: answer("getLedgerEntries", "entries"),
    simulateTransaction: answer("simulateTransaction", "sim"),
    sendTransaction: answer("sendTransaction", "sent"),
    getTransaction: answer("getTransaction", "tx"),
    getLatestLedger: answer("getLatestLedger", { sequence: 1 }),
  } as unknown as SorobanRpc;
}

describe("FallbackRpc", () => {
  it("moves to the next endpoint on failure and stays there", async () => {
    const a: string[] = [];
    const b: string[] = [];
    const switches: string[] = [];
    const rpc = new FallbackRpc(
      [
        { name: "a", rpc: endpoint("fail", a) },
        { name: "b", rpc: endpoint("ok", b) },
      ],
      { onSwitch: (from, to) => switches.push(`${from}->${to}`) },
    );
    expect(await rpc.getLatestLedger()).toEqual({ sequence: 1 });
    expect(rpc.active).toBe("b");
    await rpc.getTransaction("h");
    expect(a).toEqual(["getLatestLedger"]);
    expect(b).toEqual(["getLatestLedger", "getTransaction"]);
    expect(switches).toEqual(["a->b"]);
  });

  it("treats a timeout as a failure", async () => {
    const rpc = new FallbackRpc(
      [
        { name: "slow", rpc: endpoint("hang") },
        { name: "fast", rpc: endpoint("ok") },
      ],
      { timeoutMs: 10 },
    );
    expect(await rpc.getLedgerEntries()).toBe("entries");
    expect(rpc.active).toBe("fast");
  });

  it("throws RpcUnavailableError with the first error and keeps the active endpoint when all fail", async () => {
    const rpc = new FallbackRpc([
      { name: "a", rpc: endpoint("fail") },
      { name: "b", rpc: endpoint("fail") },
    ]);
    const error = await rpc.getLedgerEntries().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).cause).toEqual(new Error("getLedgerEntries failed"));
    expect(rpc.active).toBe("a");
  });

  it("passes a not-found answer on as an answer: the endpoint answered", async () => {
    const missing = {
      getLedgerEntries: async () => ledgerEntries(),
    } as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: missing },
      { name: "b", rpc: missing },
    ]);
    expect(await readAccountEntry(rpc, channels[0]!)).toBeUndefined();
    expect(rpc.active).toBe("a");
  });

  it("never asks the next endpoint after one answered that the account does not exist", async () => {
    const asked: string[] = [];
    const answering = (name: string, entry?: xdr.AccountEntry) =>
      ({
        getLedgerEntries: async () => {
          asked.push(name);
          return ledgerEntries(entry);
        },
      }) as unknown as SorobanRpc;
    const found = accountEntry(Keypair.fromPublicKey(channels[0]!).xdrAccountId(), 1n).val;
    const rpc = new FallbackRpc([
      { name: "a", rpc: answering("a") },
      { name: "b", rpc: answering("b", found.account()) },
    ]);
    expect(await readAccountEntry(rpc, channels[0]!)).toBeUndefined();
    expect(asked).toEqual(["a"]);
  });

  it("names a JSON-RPC error answer when every endpoint gave one", async () => {
    const failing = {
      getLedgerEntries: async () => {
        throw { code: -32603, message: "could not query captive core" };
      },
    } as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: failing },
      { name: "b", rpc: failing },
    ]);
    const error = await rpc.getLedgerEntries().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).message).toContain('"code":-32603');
  });

  it("never retries sendTransaction itself, but moves on for the next call", async () => {
    const b: string[] = [];
    const rpc = new FallbackRpc([
      { name: "a", rpc: endpoint("fail") },
      { name: "b", rpc: endpoint("ok", b) },
    ]);
    await expect(
      rpc.sendTransaction(undefined as unknown as Parameters<SorobanRpc["sendTransaction"]>[0]),
    ).rejects.toThrow("sendTransaction failed");
    expect(b).toEqual([]);
    expect(rpc.active).toBe("b");
  });

  it("wraps around to the first endpoint", async () => {
    const state = { a: "fail", b: "fail", c: "ok" };
    const ep = (k: keyof typeof state) =>
      ({
        getLatestLedger: async () => {
          if (state[k] === "fail") throw new Error(`${k} failed`);
          return { sequence: k.charCodeAt(0) };
        },
      }) as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: ep("a") },
      { name: "b", rpc: ep("b") },
      { name: "c", rpc: ep("c") },
    ]);
    await rpc.getLatestLedger();
    expect(rpc.active).toBe("c");
    Object.assign(state, { a: "ok", c: "fail" });
    expect(await rpc.getLatestLedger()).toEqual({ sequence: "a".charCodeAt(0) });
    expect(rpc.active).toBe("a");
  });

  it("reports timeouts as RpcTimeoutError, the cause once every endpoint timed out", async () => {
    const rpc = new FallbackRpc([{ name: "slow", rpc: endpoint("hang") }], { timeoutMs: 5 });
    const error = await rpc.getLatestLedger().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(RpcTimeoutError);
  });
});

/** An endpoint whose behaviour and latest ledger a test changes while it runs. */
function switchable(state: { mode: "ok" | "fail" | "hang"; ledger: number }): SorobanRpc {
  const run = <T>(value: () => T) =>
    state.mode === "fail"
      ? Promise.reject(new Error("down"))
      : state.mode === "hang"
        ? new Promise<never>(() => {})
        : Promise.resolve(value());
  return {
    ...endpoint("ok"),
    getLatestLedger: () => run(() => ({ sequence: state.ledger })),
    getLedgerEntries: () => run(() => "entries"),
    sendTransaction: () => run(() => "sent"),
  } as unknown as SorobanRpc;
}

describe("FallbackRpc's shared active endpoint", () => {
  const pair = (opts: FallbackRpcOptions = {}) => {
    const a = { mode: "ok" as "ok" | "fail" | "hang", ledger: 100 };
    const b = { mode: "ok" as "ok" | "fail" | "hang", ledger: 100 };
    const switches: string[] = [];
    const rpc = new FallbackRpc(
      [
        { name: "a", rpc: switchable(a) },
        { name: "b", rpc: switchable(b) },
      ],
      {
        timeoutMs: 20,
        onSwitch: (from, to, _error, by) => switches.push(`${from}->${to} by ${by}`),
        ...opts,
      },
    );
    return { rpc, a, b, switches };
  };

  it("moves every caller on a failure another caller reports, once", async () => {
    const { rpc, switches } = pair();
    const { index, token } = rpc.begin();
    expect(index).toBe(0);
    const next = rpc.markFailed(0, token, new Error("timeout"), "verify");
    expect(next).toBeDefined();
    expect(rpc.begin().index).toBe(1);
    // A second report from a call that began before the move changes nothing.
    expect(rpc.markFailed(0, token, new Error("timeout"), "verify")).toBeUndefined();
    expect(switches).toEqual(["a->b by verify"]);
    // The next read starts on the new endpoint, and the reporter's next failure moves on again.
    expect(rpc.markFailed(1, next!, new Error("timeout"), "verify")).toBeDefined();
    expect(rpc.active).toBe("a");
    // Back on `a` (A → B → A): a report from the first call names `a` again, with its old token.
    expect(rpc.markFailed(0, token, new Error("timeout"), "verify")).toBeUndefined();
    expect(rpc.active).toBe("a");
  });

  it("ignores a report for an endpoint calls aren't on, and never moves a single endpoint", async () => {
    const { rpc, switches } = pair();
    const { token } = rpc.begin();
    expect(rpc.markFailed(1, token, new Error("x"), "verify")).toBeUndefined();
    expect(rpc.active).toBe("a");
    const single = new FallbackRpc([{ name: "only", rpc: endpoint("ok") }]);
    expect(single.markFailed(0, single.begin().token, new Error("x"), "verify")).toBeUndefined();
    expect(switches).toEqual([]);
  });

  it("starts a read on the endpoint another caller moved to: the hung one costs one timeout", async () => {
    const { rpc, a, switches } = pair();
    a.mode = "hang";
    rpc.markFailed(0, rpc.begin().token, new Error("timeout"), "verify");
    const started = Date.now();
    expect(await rpc.getLatestLedger()).toEqual({ sequence: 100 });
    expect(Date.now() - started).toBeLessThan(20);
    expect(switches).toEqual(["a->b by verify"]);
  });

  it("doesn't switch for a call whose answer comes after another one switched (A → B → A)", async () => {
    let release!: () => void;
    const slowB = new Promise<void>((resolve) => (release = resolve));
    const switches: string[] = [];
    const rpc = new FallbackRpc(
      [
        { name: "a", rpc: endpoint("fail") },
        {
          name: "b",
          rpc: {
            ...endpoint("ok"),
            getLatestLedger: async () => {
              await slowB;
              return { sequence: 2 };
            },
          } as unknown as SorobanRpc,
        },
      ],
      {
        timeoutMs: 1_000,
        onSwitch: (from, to, _e, by) => switches.push(`${from}->${to} by ${by}`),
      },
    );
    // The read fails on `a` and waits on `b`; meanwhile a caller moves A → B, then B → A.
    const pending = rpc.getLatestLedger();
    const next = rpc.markFailed(0, rpc.begin().token, new Error("timeout"), "verify")!;
    rpc.markFailed(1, next, new Error("timeout"), "verify");
    release();
    expect(await pending).toEqual({ sequence: 2 });
    expect(rpc.active).toBe("a");
    expect(switches).toEqual(["a->b by verify", "b->a by verify"]);
  });

  it("names the method whose call failed in onSwitch", async () => {
    const { rpc, a, switches } = pair();
    a.mode = "fail";
    await rpc.getLedgerEntries();
    expect(switches).toEqual(["a->b by getLedgerEntries"]);
  });

  it("keeps the answer when onSwitch throws", async () => {
    const { rpc, a } = pair({
      onSwitch: () => {
        throw new Error("logger down");
      },
    });
    a.mode = "fail";
    expect(await rpc.getLatestLedger()).toEqual({ sequence: 100 });
    expect(rpc.active).toBe("b");
  });

  describe("failback", () => {
    const withClock = (extra: FallbackRpcOptions = {}) => {
      const clock = { t: 0 };
      const failbacks: string[] = [];
      const probeFailures: unknown[] = [];
      const setup = pair({
        failback: { intervalMs: 1_000 },
        now: () => clock.t,
        onFailback: (from, to, lag) => failbacks.push(`${from}->${to} lag ${lag}`),
        onProbeFailed: (name, failure) => probeFailures.push({ name, ...failure }),
        ...extra,
      });
      // Calls leave `a` at t = 0.
      setup.rpc.markFailed(0, setup.rpc.begin().token, new Error("timeout"), "verify");
      return { ...setup, clock, failbacks, probeFailures };
    };

    it("never probes without the option: calls stay where they moved", async () => {
      const { rpc } = pair();
      rpc.markFailed(0, rpc.begin().token, new Error("timeout"), "verify");
      rpc.begin();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(rpc.active).toBe("b");
    });

    it("returns to a healthy first endpoint once a probe is due, never before", async () => {
      const { rpc, clock, failbacks } = withClock();
      clock.t = 999;
      rpc.begin();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(rpc.active).toBe("b");
      clock.t = 1_000;
      rpc.begin();
      await vi.waitFor(() => expect(rpc.active).toBe("a"));
      expect(failbacks).toEqual(["b->a lag 0"]);
      // A late report from before the return changes nothing.
      expect(rpc.markFailed(1, 1, new Error("x"), "verify")).toBeUndefined();
    });

    it("stays off a first endpoint that is down, or trails by more than maxLagLedgers", async () => {
      const { rpc, a, b, clock, probeFailures } = withClock();
      a.mode = "fail";
      clock.t = 1_000;
      rpc.begin();
      await vi.waitFor(() => expect(probeFailures).toHaveLength(1));
      expect(probeFailures[0]).toMatchObject({ name: "a", error: new Error("down") });
      a.mode = "ok";
      a.ledger = 100;
      b.ledger = 103;
      clock.t = 2_000;
      rpc.begin();
      await vi.waitFor(() => expect(probeFailures).toHaveLength(2));
      expect(probeFailures[1]).toEqual({ name: "a", lagLedgers: 3 });
      expect(rpc.active).toBe("b");
    });

    it("counts a first endpoint whose probe hangs past timeoutMs as down, and probes again later", async () => {
      const { rpc, a, clock, probeFailures } = withClock();
      a.mode = "hang";
      clock.t = 1_000;
      rpc.begin();
      await vi.waitFor(() => expect(probeFailures).toHaveLength(1));
      expect(probeFailures[0]).toMatchObject({ name: "a", error: expect.any(RpcTimeoutError) });
      a.mode = "ok";
      clock.t = 2_000;
      rpc.begin();
      await vi.waitFor(() => expect(rpc.active).toBe("a"));
    });

    it("never returns to the first endpoint on a failure of the last one: it probes at once", async () => {
      // The A1 case: `a` is dead, calls moved to `b`, and then `b` fails too.
      const { rpc, a, b, switches, probeFailures } = withClock();
      a.mode = "fail";
      b.mode = "fail";
      expect(rpc.markFailed(1, rpc.begin().token, new Error("timeout"), "verify")).toBeUndefined();
      expect(rpc.active).toBe("b");
      await vi.waitFor(() => expect(probeFailures).toHaveLength(1));
      await expect(rpc.sendTransaction({} as never)).rejects.toThrow("down");
      expect(rpc.active).toBe("b");
      expect(switches).toEqual(["a->b by verify"]);
    });

    it("moves a failure of the last endpoint to the next fallback, skipping the first", async () => {
      const switches: string[] = [];
      const rpc = new FallbackRpc(
        ["a", "b", "c"].map((name) => ({ name, rpc: endpoint("ok") })),
        {
          failback: { intervalMs: 1_000 },
          now: () => 0,
          onSwitch: (from, to) => switches.push(`${from}->${to}`),
        },
      );
      const t1 = rpc.markFailed(0, rpc.begin().token, new Error("x"), "verify")!;
      const t2 = rpc.markFailed(1, t1, new Error("x"), "verify")!;
      expect(rpc.markFailed(2, t2, new Error("x"), "verify")).toBeDefined();
      expect(switches).toEqual(["a->b", "b->c", "c->b"]);
    });

    // `b` fails one entries read, which wraps around to `a`; its ledger reads still answer.
    const blip = (aLedger: number, intervalMs = 1_000) => {
      const clock = { t: 0 };
      const switches: string[] = [];
      const failbacks: string[] = [];
      const probeFailures: unknown[] = [];
      const ep = (name: string, ledger: number, entries: () => Promise<unknown>) =>
        ({
          ...endpoint("ok"),
          getLatestLedger: async () => ({ sequence: ledger }),
          getLedgerEntries: entries,
        }) as unknown as SorobanRpc;
      const rpc = new FallbackRpc(
        [
          { name: "a", rpc: ep("a", aLedger, async () => "entries from a") },
          { name: "b", rpc: ep("b", 100, () => Promise.reject(new Error("blip"))) },
        ],
        {
          failback: { intervalMs },
          now: () => clock.t,
          onSwitch: (from, to, _e, by) => switches.push(`${from}->${to} by ${by}`),
          onFailback: (from, to, lag) => failbacks.push(`${from}->${to} lag ${lag}`),
          onProbeFailed: (name, failure) => probeFailures.push({ name, ...failure }),
        },
      );
      rpc.markFailed(0, rpc.begin().token, new Error("timeout"), "verify");
      return { rpc, clock, switches, failbacks, probeFailures };
    };

    it("keeps calls off a first endpoint that answers a wrapped-around read: it probes at once", async () => {
      // `a` came back 50 ledgers behind; its answer to the read must not bring calls back.
      const { rpc, switches, failbacks, probeFailures } = blip(50);
      expect(await rpc.getLedgerEntries()).toBe("entries from a");
      expect(rpc.active).toBe("b");
      await vi.waitFor(() => expect(probeFailures).toEqual([{ name: "a", lagLedgers: 50 }]));
      expect(rpc.active).toBe("b");
      expect(switches).toEqual(["a->b by verify"]);
      expect(failbacks).toEqual([]);
    });

    it("returns to a first endpoint that answers a wrapped-around read once its probe finds it caught up", async () => {
      const { rpc, switches, failbacks, probeFailures } = blip(99);
      expect(await rpc.getLedgerEntries()).toBe("entries from a");
      await vi.waitFor(() => expect(failbacks).toEqual(["b->a lag 1"]));
      expect(rpc.active).toBe("a");
      expect(switches).toEqual(["a->b by verify"]);
      expect(probeFailures).toEqual([]);
    });

    it("starts one probe per 5 s for reads that keep failing on the active endpoint", async () => {
      const { rpc, clock, probeFailures } = blip(50, 60_000);
      await rpc.getLedgerEntries();
      await vi.waitFor(() => expect(probeFailures).toHaveLength(1));
      clock.t = 4_999;
      await rpc.getLedgerEntries();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(probeFailures).toHaveLength(1);
      clock.t = 5_000;
      await rpc.getLedgerEntries();
      await vi.waitFor(() => expect(probeFailures).toHaveLength(2));
      expect(rpc.active).toBe("b");
    });

    it("moves a read that fails on the last endpoint to the next fallback, though the first answers", async () => {
      const switches: string[] = [];
      const entries = (from: string) => async () => `entries from ${from}`;
      const ep = (getLedgerEntries: () => Promise<unknown>) =>
        ({ ...endpoint("ok"), getLedgerEntries }) as unknown as SorobanRpc;
      const rpc = new FallbackRpc(
        [
          { name: "a", rpc: ep(entries("a")) },
          { name: "b", rpc: ep(entries("b")) },
          { name: "c", rpc: ep(() => Promise.reject(new Error("blip"))) },
        ],
        {
          failback: { intervalMs: 60_000 },
          now: () => 0,
          onSwitch: (from, to, _e, by) => switches.push(`${from}->${to} by ${by}`),
        },
      );
      const t1 = rpc.markFailed(0, rpc.begin().token, new Error("x"), "verify")!;
      rpc.markFailed(1, t1, new Error("x"), "verify");
      // `c` fails, and the read wraps around to `a` before it reaches `b`.
      expect(await rpc.getLedgerEntries()).toBe("entries from a");
      expect(rpc.active).toBe("b");
      expect(switches).toEqual(["a->b by verify", "b->c by verify", "c->b by getLedgerEntries"]);
    });

    it("probes, not moves, when a read from the first fallback failed on every fallback", async () => {
      // Adam's case on PR #62: calls on `b`, `b` and `c` down, `a` up. Moving to `c`, which
      // failed in the same read, would bounce calls between `b` and `c` until the 60 s probe.
      const switches: string[] = [];
      const failbacks: string[] = [];
      const rpc = new FallbackRpc(
        [
          { name: "a", rpc: endpoint("ok") },
          { name: "b", rpc: endpoint("fail") },
          { name: "c", rpc: endpoint("fail") },
        ],
        {
          failback: { intervalMs: 60_000 },
          now: () => 0,
          onSwitch: (from, to, _e, by) => switches.push(`${from}->${to} by ${by}`),
          onFailback: (from, to, lag) => failbacks.push(`${from}->${to} lag ${lag}`),
        },
      );
      rpc.markFailed(0, rpc.begin().token, new Error("x"), "verify");
      expect(await rpc.getLedgerEntries()).toBe("entries");
      // `b` can't read its own ledger, so the probe returns calls to `a` (0045 decision 11).
      await vi.waitFor(() => expect(failbacks).toEqual(["b->a lag 0"]));
      expect(rpc.active).toBe("a");
      expect(switches).toEqual(["a->b by verify"]);
    });

    it("returns to a healthy first endpoint when the active one can't read its ledger", async () => {
      const { rpc, b, clock, failbacks } = withClock();
      b.mode = "fail";
      clock.t = 1_000;
      rpc.begin();
      await vi.waitFor(() => expect(failbacks).toEqual(["b->a lag 0"]));
    });

    it("drops a probe's answer when calls switched while it ran", async () => {
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      const clock = { t: 0 };
      const failbacks: string[] = [];
      const rpc = new FallbackRpc(
        [
          {
            name: "a",
            rpc: {
              ...endpoint("ok"),
              getLatestLedger: async () => {
                await slow;
                return { sequence: 1 };
              },
            } as unknown as SorobanRpc,
          },
          { name: "b", rpc: endpoint("ok") },
          { name: "c", rpc: endpoint("ok") },
        ],
        {
          timeoutMs: 1_000,
          failback: { intervalMs: 1_000 },
          now: () => clock.t,
          onFailback: (from, to) => failbacks.push(`${from}->${to}`),
        },
      );
      rpc.markFailed(0, rpc.begin().token, new Error("x"), "verify");
      clock.t = 1_000;
      // The probe starts and waits for `a`; meanwhile a caller moves B → C.
      const { token } = rpc.begin();
      rpc.markFailed(1, token, new Error("x"), "verify");
      release();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(failbacks).toEqual([]);
      expect(rpc.active).toBe("c");
    });

    it("runs one probe at a time, and keeps its time across a switch between the others", async () => {
      const calls: string[] = [];
      const clock = { t: 0 };
      const ledgerOf = (name: string, mode: "ok" | "hang") =>
        ({
          ...endpoint("ok"),
          getLatestLedger: () => {
            calls.push(name);
            return mode === "hang" ? new Promise(() => {}) : Promise.resolve({ sequence: 1 });
          },
        }) as unknown as SorobanRpc;
      const rpc = new FallbackRpc(
        [
          { name: "a", rpc: ledgerOf("a", "hang") },
          { name: "b", rpc: ledgerOf("b", "ok") },
          { name: "c", rpc: ledgerOf("c", "ok") },
        ],
        { timeoutMs: 1_000, failback: { intervalMs: 1_000 }, now: () => clock.t },
      );
      const t0 = rpc.markFailed(0, rpc.begin().token, new Error("x"), "verify")!;
      clock.t = 500;
      // b → c doesn't restart the probe's clock: it is still due at 1 000.
      rpc.markFailed(1, t0, new Error("x"), "verify");
      clock.t = 1_000;
      rpc.begin();
      // The first probe still waits for `a` when the next one would be due.
      clock.t = 2_000;
      rpc.begin();
      expect(calls).toEqual(["a", "c"]);
    });
  });
});

describe("checkFacilitatorBalance", () => {
  function entry(
    balance: bigint,
    subEntries: number,
    ext?: { selling: bigint; sponsoring?: number; sponsored?: number },
  ) {
    return {
      balance: () => xdr.Int64.fromString(balance.toString()),
      numSubEntries: () => subEntries,
      ext: () =>
        ext
          ? {
              switch: () => 1,
              v1: () => ({
                liabilities: () => ({
                  selling: () => xdr.Int64.fromString(ext.selling.toString()),
                }),
                ext: () =>
                  ext.sponsoring !== undefined
                    ? {
                        switch: () => 2,
                        v2: () => ({
                          numSponsoring: () => ext.sponsoring,
                          numSponsored: () => ext.sponsored ?? 0,
                        }),
                      }
                    : { switch: () => 0 },
              }),
            }
          : { switch: () => 0 },
    } as unknown as xdr.AccountEntry;
  }
  const addr = Keypair.random().publicKey();

  it("subtracts the reserve and estimates settlements left", async () => {
    const r = await checkFacilitatorBalance(
      { getLedgerEntries: async () => ledgerEntries(entry(2_000_000_000n, 0)) },
      addr,
    );
    expect(r.reserveStroops).toBe(10_000_000n);
    expect(r.spendableStroops).toBe(1_990_000_000n);
    expect(r.settlementsLeft).toBe(44_222);
    expect(r.low).toBe(false);
  });

  it("counts sub-entries, sponsorships and selling liabilities, and flags a low balance", async () => {
    const r = await checkFacilitatorBalance(
      {
        getLedgerEntries: async () =>
          ledgerEntries(
            entry(600_000_000n, 2, { selling: 100_000_000n, sponsoring: 3, sponsored: 1 }),
          ),
      },
      addr,
      { minSpendableStroops: 500_000_000n },
    );
    expect(r.reserveStroops).toBe(30_000_000n); // (2 + 2 + 3 - 1) x 0.5 XLM
    expect(r.spendableStroops).toBe(470_000_000n);
    expect(r.low).toBe(true);
  });
});
