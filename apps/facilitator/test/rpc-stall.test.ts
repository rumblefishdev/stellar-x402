import { describe, expect, test } from "vitest";
import { RpcTimeoutError } from "@stellar-x402/signer-pool";
import type { Scheduler } from "../src/timers.js";
import { createRpcStallTracker } from "../src/rpc-stall.js";

// `rpc_stalled_seconds` (0027 AD-5): the time since the ledger sequence last changed, read at the
// gauge's read, so a dead poller or endpoint shows as a rising value.

/** Timers that fire only when the test says so; `ms` records each delay asked for. */
function fakeScheduler() {
  const timers = new Map<number, () => void>();
  const ms: number[] = [];
  let next = 0;
  const schedule: Scheduler = {
    setTimeout(fn, delay) {
      ms.push(delay);
      timers.set(++next, fn);
      return next;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  /** Fires every timer due now, as the next tick would. */
  const tick = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const fn of due) fn();
  };
  return { schedule, tick, ms, pending: () => timers.size };
}

/** Two RPCs as the tracker asks them: each one's ledger, or `undefined` while it gives none. */
function fakeRpc() {
  const rpc = {
    ledgers: [100, 100] as (number | undefined)[],
    checks: 0,
    /** While set, each check waits for it. */
    held: undefined as Promise<void> | undefined,
    async checkAll() {
      rpc.checks++;
      if (rpc.held) await rpc.held;
      return rpc.ledgers.map((sequence, i) => {
        const name = `rpc-${i}`;
        return sequence === undefined
          ? { name, error: new RpcTimeoutError("no answer") }
          : { name, sequence };
      });
    },
  };
  return rpc;
}

/** Lets every settled read's continuation run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(start = 0) {
  const clock = { now: start };
  const rpc = fakeRpc();
  const timers = fakeScheduler();
  const logs: unknown[] = [];
  const tracker = createRpcStallTracker({
    rpc,
    network: "stellar:testnet",
    logger: {
      warn: (event, fields) => logs.push([event, fields]),
      info: (event, fields) => logs.push([event, fields]),
    },
    now: () => clock.now,
    schedule: timers.schedule,
  });
  /** Moves the clock on by `ms`, fires the tick and lets its read land. */
  const step = async (ms = 30_000) => {
    clock.now += ms;
    timers.tick();
    await settle();
  };
  return { clock, rpc, timers, tracker, step, logs };
}

describe("createRpcStallTracker", () => {
  test("age rises from the last sequence change; a new sequence resets it", async () => {
    const { clock, rpc, timers, tracker, step } = setup();
    tracker.start();
    await settle();
    expect(rpc.checks).toBe(1);
    expect(tracker.stalledSeconds()).toBe(0);
    // Every 30 s by default.
    expect(timers.ms).toEqual([30_000]);

    await step();
    expect(tracker.stalledSeconds()).toBe(30);
    await step();
    expect(tracker.stalledSeconds()).toBe(60);
    // Read at the gauge's read, between ticks too.
    clock.now += 5_000;
    expect(tracker.stalledSeconds()).toBe(65);

    rpc.ledgers = [101, 101];
    await step(25_000);
    expect(rpc.checks).toBe(4);
    expect(tracker.stalledSeconds()).toBe(0);
    clock.now += 10_000;
    expect(tracker.stalledSeconds()).toBe(10);
    tracker.stop();
  });

  test("the newest ledger of any RPC counts, so one that moves is no stall", async () => {
    const { rpc, tracker, step } = setup();
    tracker.start();
    await settle();
    rpc.ledgers = [100, 105];
    await step();
    expect(tracker.stalledSeconds()).toBe(0);
    rpc.ledgers = [undefined, 110];
    await step();
    expect(tracker.stalledSeconds()).toBe(0);

    // Testnet's reset: the ledger drops, and counts from there.
    rpc.ledgers = [50, 50];
    await step();
    expect(tracker.stalledSeconds()).toBe(0);
    await step();
    expect(tracker.stalledSeconds()).toBe(30);
    tracker.stop();
  });

  test("counts the RPCs that gave no fresh ledger, and logs each one's change once", async () => {
    const { rpc, tracker, step, logs } = setup();
    expect(tracker.endpointsDown()).toBeUndefined();
    tracker.start();
    await settle();
    expect(tracker.endpointsDown()).toBe(0);
    expect(logs).toEqual([]);

    const fields = { component: "rpc", network: "stellar:testnet", rpc: "rpc-1" };
    rpc.ledgers = [101, undefined];
    await step();
    await step();
    expect(tracker.endpointsDown()).toBe(1);
    expect(tracker.answering()).toBe(true);
    expect(logs).toEqual([["rpc_endpoint_down", { ...fields, reason: "timeout" }]]);

    rpc.ledgers = [undefined, undefined];
    await step();
    expect(tracker.endpointsDown()).toBe(2);
    expect(tracker.answering()).toBe(false);

    rpc.ledgers = [undefined, 103];
    await step();
    expect(tracker.endpointsDown()).toBe(1);
    expect(logs.at(-1)).toEqual(["rpc_endpoint_up", fields]);
    tracker.stop();
  });

  test("failed reads leave the age rising", async () => {
    // Created at 1 000, started at 5 000: before a good read the age counts from start().
    const { clock, rpc, tracker, step } = setup(1_000);
    rpc.ledgers = [undefined, undefined];
    clock.now = 5_000;
    tracker.start();
    await settle();
    expect(tracker.stalledSeconds()).toBe(0);
    await step();
    expect(tracker.stalledSeconds()).toBe(30);
    await step();
    expect(tracker.stalledSeconds()).toBe(60);

    rpc.ledgers = [100, 100];
    await step();
    expect(tracker.stalledSeconds()).toBe(0);

    // After a good read, failures keep the age rising from the last change.
    rpc.ledgers = [undefined, undefined];
    await step();
    await step();
    expect(tracker.stalledSeconds()).toBe(60);
    tracker.stop();
  });

  test("answering: whether the last read succeeded, false until the first one does", async () => {
    const { rpc, tracker, step } = setup();
    expect(tracker.answering()).toBe(false);
    rpc.ledgers = [undefined, undefined];
    tracker.start();
    await settle();
    expect(tracker.answering()).toBe(false);

    rpc.ledgers = [100, 100];
    await step();
    expect(tracker.answering()).toBe(true);
    rpc.ledgers = [undefined, undefined];
    await step();
    expect(tracker.answering()).toBe(false);
    rpc.ledgers = [100, 100];
    await step();
    expect(tracker.answering()).toBe(true);
    tracker.stop();
  });

  test("a read still pending skips the next tick, so reads never stack", async () => {
    const { rpc, timers, tracker, step } = setup();
    let release!: () => void;
    rpc.held = new Promise((resolve) => (release = resolve));
    tracker.start();
    await settle();
    expect(rpc.checks).toBe(1);
    await step();
    await step();
    // Still one read in flight, and the ticks keep coming.
    expect(rpc.checks).toBe(1);
    expect(timers.pending()).toBe(1);
    expect(tracker.stalledSeconds()).toBe(60);

    rpc.held = undefined;
    release();
    await settle();
    // The read that landed is the first good one: the baseline starts at its landing.
    expect(tracker.stalledSeconds()).toBe(0);
    await step();
    expect(rpc.checks).toBe(2);
    tracker.stop();
  });

  test("stop() ends the ticks; a read landing after it changes nothing", async () => {
    const { clock, rpc, timers, tracker, step } = setup();
    tracker.start();
    await settle();
    await step();
    expect(tracker.stalledSeconds()).toBe(30);

    let release!: () => void;
    rpc.held = new Promise((resolve) => (release = resolve));
    rpc.ledgers = [101, 101];
    await step();
    tracker.stop();
    expect(timers.pending()).toBe(0);
    rpc.held = undefined;
    release();
    await settle();
    expect(tracker.stalledSeconds()).toBe(60);

    clock.now += 60_000;
    timers.tick();
    await settle();
    expect(rpc.checks).toBe(3);
  });
});
