import { Address, FeeBumpTransaction, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  NoChannelsError,
  QueueTimeoutError,
  SettlementSubmitter,
  SimulationCheckError,
  checkFacilitatorBalance,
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

  it("expires when every send fails, and reads the sequence again", async () => {
    const { fake, submitter, events } = setup({ timeoutSeconds: 20 });
    fake.sendScript.push(...Array<"THROW">(10).fill("THROW"));
    const res = await submitter.submit(call());
    expect(res.status).toBe("expired");
    expect(fake.calls.getLedgerEntries).toBe(2);
    expect(events.map(({ type }) => type)).not.toContain("sequence-resync");
    fake.sendScript = [];
    const next = await submitter.submit(call());
    expect(next.status).toBe("success");
    expect(fake.calls.getLedgerEntries).toBe(2);
  });

  it.each([
    { reads: "succeeds", failures: 0, answer: "expired" },
    // The payment stays `pending` meanwhile, so the use can't go unseen.
    { reads: "fails twice", failures: 2, answer: "pending" },
  ])(
    "reports a number used after the network took ours, when the account's read $reads",
    async (row) => {
      const { fake, submitter, events } = setup({ timeoutSeconds: 20 });
      fake.stalled = true; // the other transaction lands, ours never does
      const send = fake.sendTransaction.bind(fake);
      const read = fake.getLedgerEntries.bind(fake);
      let failures = row.failures;
      fake.sendTransaction = async (tx) => {
        const answer = await send(tx);
        fake.sequences.set(channels[0]!, 1001n);
        Object.assign(fake, {
          getLedgerEntries: async (key: xdr.LedgerKey) => {
            if (failures-- > 0) throw new Error("down");
            return read(key);
          },
        });
        return answer;
      };
      const res = await submitter.submit(call());
      expect(res.status).toBe(row.answer);
      await vi.waitFor(() =>
        expect(events.filter(({ type }) => type === "sequence-resync")).toEqual([
          {
            type: "sequence-resync",
            channel: channels[0],
            hash: res.hash,
            sequence: 1001n,
            accountSequence: 1001n,
          },
        ]),
      );
      // The next payment goes on from the account's number, so one use is reported once.
      fake.stalled = false;
      expect((await submitter.submit(call())).status).toBe("success");
      expect(submitter.stats().sequenceResyncs).toBe(1);
    },
  );

  it("rebuilds once when the channel's number was used, and rejects if the next one was too", async () => {
    const { fake, submitter } = setup();
    fake.sequences.set(channels[0]!, 7000n);
    await submitter.submit(call()); // primes the cache, lands at 7001
    fake.sequences.set(channels[0]!, 9000n);
    const res = await submitter.submit(call());
    expect(res.status).toBe("success");
    expect(innerSeq(fake)).toBe("9001");

    // Another sender takes each number just before the pool sends with it.
    const send = fake.sendTransaction.bind(fake);
    fake.sendTransaction = async (tx) => {
      fake.sequences.set(channels[0]!, fake.sequences.get(channels[0]!)! + 1n);
      return send(tx);
    };
    const again = await submitter.submit(call());
    expect(again).toMatchObject({ status: "rejected", errorCode: "txBadSeq" });
    expect(submitter.stats().sequenceResyncs).toBe(3);
  });

  it("finds out that the number was used once an RPC that is behind catches up", async () => {
    const { fake, submitter, events } = setup();
    await submitter.submit(call()); // lands at 1001
    fake.sequences.set(channels[0]!, 9000n);
    const read = fake.getLedgerEntries.bind(fake);
    let reads = 0;
    Object.assign(fake, {
      getLedgerEntries: async (key: xdr.LedgerKey) => {
        if (reads++ > 0) return read(key);
        const { accountId } = xdr.expectUnionVariant(key, "account").account;
        return { entries: [accountEntry(accountId, 1001n)], latestLedger: fake.ledger };
      },
    });
    const before = fake.sent.length;
    expect((await submitter.submit(call())).status).toBe("success");
    const numbers = fake.sent
      .slice(before)
      .map((tx) => (tx as FeeBumpTransaction).innerTransaction);
    expect(numbers.map(({ sequence }) => sequence)).toEqual(["1002", "1002", "9001"]);
    expect(events.filter(({ type }) => type === "sequence-resync")).toMatchObject([
      { sequence: 1002n, accountSequence: 9000n },
    ]);
  });

  it("fails with the read's error when the account can't be read, and the next payment tells", async () => {
    const { fake, submitter, events } = setup();
    await submitter.submit(call());
    fake.sequences.set(channels[0]!, 9000n);
    const read = fake.getLedgerEntries.bind(fake);
    Object.assign(fake, { getLedgerEntries: async () => Promise.reject(new Error("down")) });
    await expect(submitter.submit(call())).rejects.toThrow("down");
    Object.assign(fake, { getLedgerEntries: read });
    expect((await submitter.submit(call())).status).toBe("success");
    expect(events.filter(({ type }) => type === "sequence-resync")).toMatchObject([
      { sequence: 1002n, accountSequence: 9000n },
    ]);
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
    // The first call's envelope, sent again after each ledger without it, and none of the second's.
    expect(new Set(fake.sent.map((tx) => tx.toXDR())).size).toBe(1);
  });

  it("refuses a queued call at its deadline without pipelining too", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 20, pipeline: false });
    fake.stalled = true;
    const [, second] = await Promise.allSettled([
      submitter.submit(call()),
      submitter.submit(call(), { deadline: fake.closeTime * 1000 + 10_000 }),
    ]);
    expect(second.status === "rejected" && second.reason).toBeInstanceOf(QueueTimeoutError);
    // The first call's envelope, sent again after each ledger without it, and none of the second's.
    expect(new Set(fake.sent.map((tx) => tx.toXDR())).size).toBe(1);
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

describe("checkFacilitatorBalance", () => {
  function entry(
    balance: bigint,
    subEntries: number,
    ext?: { selling: bigint; sponsoring?: number; sponsored?: number },
  ) {
    return {
      balance,
      numSubEntries: subEntries,
      ext: ext
        ? {
            type: "v1",
            v1: {
              liabilities: { selling: ext.selling },
              ext:
                ext.sponsoring !== undefined
                  ? {
                      type: "v2",
                      v2: {
                        numSponsoring: ext.sponsoring,
                        numSponsored: ext.sponsored ?? 0,
                      },
                    }
                  : { type: "v0" },
            },
          }
        : { type: "v0" },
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
