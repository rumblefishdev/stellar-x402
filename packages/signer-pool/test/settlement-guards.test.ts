import {
  Address,
  FeeBumpTransaction,
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  NOT_FOUND_MARGIN_LEDGERS,
  LedgerBoundError,
  SettlementSubmitter,
  SignedHookError,
  SigningError,
  SimulationError,
  SourceAccountAuthError,
  attemptsOf,
  type SubmitterOptions,
  type TransactionSigner,
} from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, channels, facilitator } from "./fake-rpc.js";

// The two library changes the T1 facilitator needs (task 0016): an awaited `onSigned`, so the
// hash is stored before anything is sent (AD-16), and `maxLedger`, so no transaction outlives
// the client's authorization (AD-22).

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
  const inner = keypairSigner(facilitator);
  const signer = {
    address: inner.address,
    signs: 0,
    signTransaction(xdr: string, o: { networkPassphrase: string }) {
      this.signs++;
      return inner.signTransaction(xdr, o);
    },
  } satisfies TransactionSigner & { signs: number };
  const submitter = new SettlementSubmitter({
    rpc: fake,
    networkPassphrase: PASSPHRASE,
    signer,
    channels: channels.slice(0, n),
    inclusionFee: 100,
    now: () => fake.closeTime * 1000,
    sleep: async () => {},
    ...opts,
  });
  return { fake, submitter, signer };
}

const inner = (fake: FakeRpc, i = -1) => (fake.sent.at(i) as FeeBumpTransaction).innerTransaction;

/** An auth entry for a `drain` call with `credentials`. */
const authEntry = (credentials: xdr.SorobanCredentials) =>
  new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(
            StrKey.encodeContract(Buffer.alloc(32, 9)),
          ).toScAddress(),
          functionName: "drain",
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });

/** Address credentials for a random account; `v2` for CAP-71's `AddressV2`. */
const addressCredentials = (v2 = false) => {
  const credentials = new xdr.SorobanAddressCredentials({
    address: Address.fromString(Keypair.random().publicKey()).toScAddress(),
    nonce: xdr.Int64.fromString("1"),
    signatureExpirationLedger: 1_000,
    signature: xdr.ScVal.scvVoid(),
  });
  return v2
    ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
    : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials);
};

describe("source-account auth", () => {
  it("refuses a call whose auth would authorize as the channel, before taking a channel", async () => {
    const { fake, submitter, signer } = setup();
    const entry = authEntry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount());
    await expect(submitter.submit({ ...call(), auth: [entry] })).rejects.toBeInstanceOf(
      SourceAccountAuthError,
    );
    expect(signer.signs).toBe(0);
    expect(fake.sent).toHaveLength(0);
    expect(submitter.stats()).toMatchObject({ busy: 0, refused: { check: 1 } });
  });

  it("refuses a source-account entry behind address entries", async () => {
    const { fake, submitter } = setup();
    const auth = [
      authEntry(addressCredentials()),
      authEntry(addressCredentials(true)),
      authEntry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount()),
    ];
    await expect(submitter.submit({ ...call(), auth })).rejects.toBeInstanceOf(
      SourceAccountAuthError,
    );
    expect(fake.sent).toHaveLength(0);
  });

  it("submits Address and AddressV2 entries", async () => {
    const { fake, submitter } = setup();
    const auth = [authEntry(addressCredentials()), authEntry(addressCredentials(true))];
    await expect(submitter.submit({ ...call(), auth })).resolves.toMatchObject({
      status: "success",
    });
    expect(fake.sent).toHaveLength(1);
  });
});

describe("onSigned", () => {
  it("is awaited before the first send", async () => {
    const { fake, submitter } = setup();
    const log: string[] = [];
    const res = await submitter.submit(call(), {
      onSigned: async (hash) => {
        await new Promise((r) => setTimeout(r, 5));
        log.push(`stored ${hash} after ${fake.calls.sendTransaction ?? 0} sends`);
      },
    });
    expect(res.status).toBe("success");
    expect(log).toEqual([`stored ${res.hash} after 0 sends`]);
  });

  it("is given the envelope's bounds and channel, so a stored hash can be resolved after a crash", async () => {
    const { fake, submitter } = setup();
    const maxLedger = fake.ledger + 10;
    const given: unknown[] = [];
    await submitter.submit(call(), { maxLedger, onSigned: (_, bounds) => void given.push(bounds) });
    // A ledger-bounded envelope has no time bound (0073 decision 1). The channel comes too, so a
    // new process keeps off it while the hash may still land (0090).
    expect(given).toEqual([{ maxLedger, channel: inner(fake).source }]);

    // Without a ledger bound only the time bound is given.
    given.length = 0;
    await submitter.submit(call(), { onSigned: (_, bounds) => void given.push(bounds) });
    expect(given).toEqual([
      { maxTime: Number(inner(fake).timeBounds?.maxTime), channel: inner(fake).source },
    ]);
  });

  it("sends nothing and frees the channel when it rejects", async () => {
    const { fake, submitter } = setup();
    const failure = new Error("store down");
    const error = await submitter
      .submit(call(), { onSigned: () => Promise.reject(failure) })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignedHookError);
    expect((error as SignedHookError).cause).toBe(failure);
    expect(fake.calls.sendTransaction).toBeUndefined();
    expect(submitter.stats()).toMatchObject({ busy: 0, refused: { "on-signed": 1 } });

    // The channel is back in the pool with its sequence untouched.
    const res = await submitter.submit(call());
    expect(res.status).toBe("success");
    expect(inner(fake).sequence).toBe("1001");
  });

  it("treats a hook that throws synchronously the same way", async () => {
    const { fake, submitter } = setup();
    await expect(
      submitter.submit(call(), {
        onSigned: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toBeInstanceOf(SignedHookError);
    expect(fake.sent).toHaveLength(0);
  });

  it("is awaited again for the rebuild after a txBadSeq, and a rejection stops the rebuild", async () => {
    const { fake, submitter } = setup();
    await submitter.submit(call()); // primes the cached sequence: lands at 1001
    fake.sequences.set(channels[0]!, 9000n);

    const hashes: string[] = [];
    const res = await submitter.submit(call(), { onSigned: (h) => void hashes.push(h) });
    expect(res.status).toBe("success");
    expect(hashes).toHaveLength(2);
    expect(hashes[1]).toBe(res.hash);
    expect(hashes[0]).not.toBe(hashes[1]);

    expect(res.attempts).toEqual([
      { hash: hashes[0], sent: "yes" }, // refused with txBadSeq
      { hash: hashes[1], sent: "yes" },
    ]);

    fake.sequences.set(channels[0]!, 12_000n);
    const before = fake.sent.length;
    const stored: string[] = [];
    const error = await submitter
      .submit(call(), {
        onSigned: async (h) => {
          stored.push(h);
          if (stored.length === 2) throw new Error("store down");
        },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignedHookError);
    expect(fake.sent.length - before).toBe(1); // the first envelope only, rejected as txBadSeq
    // The rejection says one envelope reached the network and the rebuild's did not.
    expect(attemptsOf(error)).toEqual([
      { hash: stored[0], sent: "yes" },
      { hash: stored[1], sent: "no" },
    ]);
  });

  it("gives up on a hook that never settles at the time bound, and sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fake, submitter } = setup({ timeoutSeconds: 30, onSignedTimeoutMs: 60_000 });
      const error = submitter
        .submit(call(), { onSigned: () => new Promise<void>(() => {}) })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await error).toBeInstanceOf(SignedHookError);
      expect((await error) as SignedHookError).toHaveProperty(
        "message",
        expect.stringMatching(/time bound/),
      );
      expect(attemptsOf(await error)).toEqual([{ hash: expect.any(String), sent: "no" }]);
      expect(fake.sent).toHaveLength(0);
      expect(submitter.stats()).toMatchObject({ busy: 0, refused: { "on-signed": 1 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a hook that never settles at the ledger bound, long before the time bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fake, submitter } = setup({ timeoutSeconds: 600, onSignedTimeoutMs: 60_000 });
      const maxLedger = fake.ledger + 3;
      const error = submitter
        .submit(call(), { maxLedger, onSigned: () => new Promise<void>(() => {}) })
        .catch((e: unknown) => e);
      // One poll interval in, the wait follows the ledger clock to the bound.
      await vi.advanceTimersByTimeAsync(1000);
      const e = await error;
      expect(e).toBeInstanceOf(SignedHookError);
      expect((e as SignedHookError).message).toMatch(/ledger bound/);
      expect(fake.ledger).toBe(maxLedger);
      expect(fake.sent).toHaveLength(0);
      expect(submitter.stats()).toMatchObject({ busy: 0, refused: { "on-signed": 1 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops watching the ledger at the bound's estimated time when ledgers are slow (0073)", async () => {
    // 8 s ledgers: the estimated time of the bound passes with ledgers left. The watcher stops
    // polling there, so the hook's own timeout answers, and the ledger reads stop.
    const { fake, submitter } = setup({ pollIntervalMs: 1, onSignedTimeoutMs: 300 });
    const maxLedger = fake.ledger + 20;
    let reads = 0;
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      reads++;
      fake.closeTime += 3;
      return close();
    };
    const error = await submitter
      .submit(call(), { maxLedger, onSigned: () => new Promise<void>(() => {}) })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignedHookError);
    expect((error as SignedHookError).message).toMatch(/did not finish in 300 ms/);
    expect(fake.ledger).toBeLessThan(maxLedger);
    expect(reads).toBeLessThan(30);
    expect(fake.sent).toHaveLength(0);
  }, 5_000);

  it("gives up on a hook that never settles after onSignedTimeoutMs, 5 s by default", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fake, submitter } = setup({ timeoutSeconds: 600 });
      const error = submitter
        .submit(call(), { onSigned: () => new Promise<void>(() => {}) })
        .catch((e: unknown) => e);
      let done = false;
      void error.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await error).toBeInstanceOf(SignedHookError);
      expect((await error) as SignedHookError).toHaveProperty(
        "message",
        expect.stringMatching(/5000 ms/),
      );
      expect(fake.sent).toHaveLength(0);
      expect(submitter.stats()).toMatchObject({ busy: 0, refused: { "on-signed": 1 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an onSignedTimeoutMs that is not above 0", () => {
    for (const onSignedTimeoutMs of [0, -1, Number.NaN])
      expect(() => setup({ onSignedTimeoutMs })).toThrow(/onSignedTimeoutMs/);
  });

  it("reports expired, sending nothing, when the time bound passes while it runs", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 60 });
    const res = await submitter.submit(call(), {
      onSigned: () => void (fake.closeTime += 120),
    });
    expect(res.status).toBe("expired");
    expect(fake.sent).toHaveLength(0);
  });

  it("rejects a pipelined call's send and hands the channel on at the right sequence", async () => {
    const events: string[] = [];
    const { fake, submitter } = setup({
      onEvent: (e) => {
        if (e.type === "prepared-ahead") events.push(`prepared-ahead used=${e.used}`);
      },
    });
    // One channel: the second call is prepared ahead while the first is pending, then its hook
    // rejects. The third must get the channel only after that, at the sequence after the first.
    const first = submitter.submit(call());
    const second = submitter
      .submit(call(), { onSigned: () => Promise.reject(new Error("store down")) })
      .catch((e: unknown) => e);
    const third = submitter.submit(call());
    expect((await first).status).toBe("success");
    expect(await second).toBeInstanceOf(SignedHookError);
    expect((await third).status).toBe("success");
    expect(events).toEqual(["prepared-ahead used=true"]);
    expect(fake.sent.map((t) => (t as FeeBumpTransaction).innerTransaction.sequence)).toEqual([
      "1001",
      "1002",
    ]);
    expect(submitter.stats()).toMatchObject({ busy: 0, queued: 0, refused: { "on-signed": 1 } });
  });
});

describe("maxLedger", () => {
  it("bounds the transaction to the last ledger it may land in", async () => {
    const { fake, submitter } = setup();
    const maxLedger = fake.ledger + 10;
    const res = await submitter.submit(call(), { maxLedger });
    expect(res.status).toBe("success");
    // A ledger bound's maxLedger is exclusive.
    expect(inner(fake).ledgerBounds).toEqual({ minLedger: 0, maxLedger: maxLedger + 1 });
    // No time bound may end it before its authorization expires (0073 decision 1).
    expect(Number(inner(fake).timeBounds?.maxTime)).toBe(0);
  });

  it(
    "confirms a ledger-bounded envelope past 60 s and calls it expired only after its ledger bound (0073)",
    { timeout: 5_000 },
    async () => {
      // 5 s ledgers: 30 ledgers is 150 s, well past the 60 s a time bound would allow.
      const { fake, submitter } = setup();
      fake.stalled = true;
      const start = { time: fake.closeTime };
      const maxLedger = fake.ledger + 30;
      const res = await submitter.submit(call(), { maxLedger });
      expect(res.status).toBe("expired");
      expect(fake.ledger).toBeGreaterThanOrEqual(maxLedger);
      expect(fake.closeTime - start.time).toBeGreaterThan(60);
      // The channel is back once it can no longer land.
      expect(submitter.stats()).toMatchObject({ busy: 0 });
    },
  );

  it("answers success for a ledger-bounded envelope that lands after 60 s (0073)", async () => {
    const { fake, submitter } = setup();
    fake.stalled = true;
    const start = fake.closeTime;
    const close = fake.getLatestLedger.bind(fake);
    Object.assign(fake, {
      getLatestLedger: async () => {
        if (fake.closeTime - start >= 120) fake.stalled = false; // lands at about 2 minutes
        return close();
      },
    });
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 60 });
    expect(res.status).toBe("success");
    expect(fake.closeTime - start).toBeGreaterThan(60);
  });

  it("answers pending at about ledgers left × 6 s plus grace, counted from the simulation's ledger (0073)", async () => {
    // A real network's ledger sequence, and a clock that never polled: counting from it would
    // put the answer months ahead. No ledger closes, as time passes, so nothing confirms.
    const { fake, submitter } = setup();
    fake.ledger = 5_434_800;
    fake.stalled = true;
    const start = fake.closeTime;
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.closeTime += fake.ledgerSeconds;
      return { sequence: fake.ledger } as rpc.Api.GetLatestLedgerResponse;
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 60 });
    expect(res.status).toBe("pending");
    const waited = fake.closeTime - start;
    // Ledgers close again, so the confirmation that runs on can end (expired).
    fake.getLatestLedger = close;
    expect(waited).toBeGreaterThanOrEqual(60 * 6 + 30);
    expect(waited).toBeLessThan(60 * 6 + 30 + 30);
  }, 5_000);

  it.each([
    ["the caller's maxTime, before the ledger bound's time", 600, 60],
    ["the ledger bound's time, before the caller's maxTime", 10, 600],
  ])(
    "answers pending at the earlier bound, %s, plus grace (second review of #391)",
    async (_, ledgersLeft, maxTimeIn) => {
      // No ledger closes, as time passes, so nothing confirms: the answer comes at the time
      // bound the waits use, the earlier of the two.
      const { fake, submitter } = setup();
      fake.stalled = true;
      const start = fake.closeTime;
      const close = fake.getLatestLedger.bind(fake);
      fake.getLatestLedger = async () => {
        fake.closeTime += fake.ledgerSeconds;
        return { sequence: fake.ledger } as rpc.Api.GetLatestLedgerResponse;
      };
      const res = await submitter.submit(call(), {
        maxLedger: fake.ledger + ledgersLeft,
        maxTime: start + maxTimeIn,
      });
      expect(res.status).toBe("pending");
      const waited = fake.closeTime - start;
      fake.getLatestLedger = close;
      // 60 s either way: 10 ledgers at 6 s, or the maxTime.
      expect(waited).toBeGreaterThanOrEqual(60 + 30);
      expect(waited).toBeLessThan(60 + 30 + 30);
    },
    5_000,
  );

  it("ends a resend's wait for a ledger-bounded envelope when the RPC stops answering (0073)", async () => {
    // TRY_AGAIN_LATER, then no ledger read ever answers: the wait for the next ledger has no
    // time bound to end it, so it ends at about when the ledger bound would pass.
    const { fake, submitter } = setup();
    fake.sendScript.push("TRY_AGAIN_LATER");
    const start = fake.closeTime;
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.closeTime += fake.ledgerSeconds;
      throw new Error("rpc down");
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 20 });
    const waited = fake.closeTime - start;
    // The RPC answers again, so the confirmation that runs on can end.
    fake.getLatestLedger = close;
    expect(res.status).toBe("pending");
    expect(waited).toBeLessThan(20 * 6 + 30 + 30);
  }, 5_000);

  it("doesn't take NOT_FOUND inside the margin past maxTime as expired: it may have landed (0088)", async () => {
    const { fake, submitter } = setup();
    let maxTime = Infinity;
    // The network includes it only in the last ledger that closes by maxTime.
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.stalled = fake.closeTime + 2 * fake.ledgerSeconds <= maxTime;
      return close();
    };
    const missed: number[] = [];
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      // Up to three ledgers past maxTime, at 5 s each.
      if (res.latestLedgerCloseTime > maxTime + 3 * fake.ledgerSeconds) return res;
      if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return res;
      missed.push(res.latestLedgerCloseTime);
      return {
        ...res,
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      } as unknown as rpc.Api.GetTransactionResponse;
    };
    const res = await submitter.submit(call(), {
      onSigned: (_hash, bounds) => void (maxTime = bounds.maxTime!),
    });
    expect(missed.some((closeTime) => closeTime > maxTime)).toBe(true);
    expect(res.status).toBe("success");
  });

  it("carries a caller's maxTime next to its maxLedger, and gives onSigned both (0015)", async () => {
    // upto's deadline: past it the payload can't land anywhere, so the envelope may end there.
    const { fake, submitter } = setup();
    const maxLedger = fake.ledger + 10;
    const maxTime = fake.closeTime + 20;
    const given: unknown[] = [];
    const res = await submitter.submit(call(), {
      maxLedger,
      maxTime,
      onSigned: (_, bounds) => void given.push(bounds),
    });
    expect(res.status).toBe("success");
    expect(inner(fake).ledgerBounds).toEqual({ minLedger: 0, maxLedger: maxLedger + 1 });
    expect(Number(inner(fake).timeBounds?.maxTime)).toBe(maxTime);
    expect(given).toEqual([{ maxTime, maxLedger, channel: inner(fake).source }]);
  });

  it("reports expired, sending nothing more, once a caller's maxTime passes before its maxLedger", async () => {
    const { fake, submitter } = setup();
    const maxTime = fake.closeTime + 5;
    const res = await submitter.submit(call(), {
      maxLedger: fake.ledger + 30,
      maxTime,
      // The store write takes past the time bound: the envelope could only get txTooLate.
      onSigned: () => void (fake.closeTime += 10),
    });
    expect(res.status).toBe("expired");
    expect(fake.sent).toHaveLength(0);
  });

  it("keeps the earlier of a caller's maxTime and its own timeout without a ledger bound", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 60 });
    // Read before each call: ledgers close while it confirms.
    const early = fake.closeTime + 20;
    await submitter.submit(call(), { maxTime: early });
    expect(Number(inner(fake).timeBounds?.maxTime)).toBe(early);
    const builtAt = fake.closeTime;
    await submitter.submit(call(), { maxTime: builtAt + 600 });
    expect(Number(inner(fake).timeBounds?.maxTime)).toBe(builtAt + 60);
  });

  it.each([0, -1, 1.5, Number.NaN])("throws a RangeError for maxTime %s", async (maxTime) => {
    const { submitter } = setup();
    await expect(submitter.submit(call(), { maxTime })).rejects.toBeInstanceOf(RangeError);
  });

  it("keeps the time bound for a call without a ledger bound", async () => {
    const { fake, submitter } = setup();
    await submitter.submit(call());
    expect(Number(inner(fake).timeBounds?.maxTime)).toBeGreaterThan(0);
  });

  it("leaves the ledger bound off when the caller sets none", async () => {
    const { fake, submitter } = setup();
    await submitter.submit(call());
    expect(inner(fake).ledgerBounds).toBeUndefined();
  });

  it("refuses before signing a call that can't land by maxLedger", async () => {
    const { fake, submitter, signer } = setup();
    // The simulation sees ledger 100, so the earliest the call can land is 101.
    await expect(submitter.submit(call(), { maxLedger: fake.ledger })).rejects.toBeInstanceOf(
      LedgerBoundError,
    );
    // 101 is its last ledger: one spare ledger is kept, so that is refused too.
    await expect(submitter.submit(call(), { maxLedger: fake.ledger + 1 })).rejects.toBeInstanceOf(
      LedgerBoundError,
    );
    expect(signer.signs).toBe(0);
    expect(fake.sent).toHaveLength(0);
    expect(submitter.stats()).toMatchObject({ busy: 0, refused: { "ledger-bound": 2 } });

    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 2 });
    expect(res.status).toBe("success");
  });

  it("names a failed simulation at the bound a LedgerBoundError, and one before it a SimulationError", async () => {
    // An entry signed to expire with maxLedger is refused by the host once that ledger is near:
    // the bound, which the caller may reopen, not a final simulation failure (0015).
    const { fake, submitter, signer } = setup();
    fake.simulation = "error";
    await expect(submitter.submit(call(), { maxLedger: fake.ledger + 1 })).rejects.toBeInstanceOf(
      LedgerBoundError,
    );
    await expect(submitter.submit(call(), { maxLedger: fake.ledger + 2 })).rejects.toBeInstanceOf(
      SimulationError,
    );
    expect(signer.signs).toBe(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("reports expired once the ledger bound passes, before the time bound", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    const start = fake.ledger;
    const reads: number[] = [];
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      // Our fee bump's reads only: one by the inner hash follows the last (0087).
      const first = fake.sent[0];
      if (first && hash === Buffer.from(first.hash()).toString("hex")) reads.push(res.latestLedger);
      return res;
    };
    const res = await submitter.submit(call(), { maxLedger: start + 3 });
    expect(res.status).toBe("expired");
    // 600 s is 120 ledgers at 5 s; the first read the margin past the ledger bound ended the wait.
    expect(reads.at(-1)).toBe(start + 3 + NOT_FOUND_MARGIN_LEDGERS);

    // The sequence was not used, so the channel is reused at the same number.
    fake.stalled = false;
    const next = await submitter.submit(call());
    expect(next.status).toBe("success");
    expect(inner(fake).sequence).toBe("1001");
  });

  it("waits for a transaction that lands in exactly maxLedger", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    const maxLedger = fake.ledger + 3;
    // The network includes nothing before maxLedger, and closes maxLedger only once the
    // submitter has seen the transaction still missing in the ledger before it.
    let missingBefore = false;
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      if (res.latestLedger === maxLedger - 1) missingBefore = true;
      return res;
    };
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      if (fake.ledger === maxLedger - 1 && !missingBefore)
        return {
          id: String(fake.ledger),
          sequence: fake.ledger,
          protocolVersion: "29",
          closeTime: String(fake.closeTime),
        } as rpc.Api.GetLatestLedgerResponse;
      fake.stalled = fake.ledger + 1 < maxLedger;
      return close();
    };
    const res = await submitter.submit(call(), { maxLedger });
    expect(missingBefore).toBe(true);
    expect(res).toMatchObject({ status: "success", ledger: maxLedger });
  });

  it("doesn't take NOT_FOUND inside the margin as expired: it may have landed in maxLedger (0088)", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    const maxLedger = fake.ledger + 3;
    // The network includes it only in maxLedger.
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      // A ledger closes only once the reads and sends of the last one are done, as 5 s would.
      await new Promise((resolve) => setImmediate(resolve));
      fake.stalled = fake.ledger + 1 < maxLedger;
      return close();
    };
    // stellar-rpc reads the transaction, then the ledger range, with no snapshot between them.
    const missed: number[] = [];
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      if (res.latestLedger < maxLedger || res.latestLedger >= maxLedger + NOT_FOUND_MARGIN_LEDGERS)
        return res;
      missed.push(res.latestLedger);
      return { ...res, status: rpc.Api.GetTransactionStatus.NOT_FOUND } as typeof res;
    };
    const res = await submitter.submit(call(), { maxLedger });
    expect(missed).toEqual([maxLedger, maxLedger + 1, maxLedger + 2]);
    expect(res).toMatchObject({ status: "success", ledger: maxLedger });
  });

  it.each([
    ["reaches the envelope's ledger: expired", 0, "expired"],
    ["starts after the envelope's ledger: pending", 1, "pending"],
  ])("answers NOT_FOUND past the bound when the history %s (0088)", async (_, past, status) => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    let simLedger = 0;
    const simulate = fake.simulateTransaction.bind(fake);
    fake.simulateTransaction = async (...a) => {
      const res = await simulate(...a);
      simLedger = res.latestLedger;
      return res;
    };
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      return { ...res, oldestLedger: simLedger + past } as typeof res;
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(res.status).toBe(status);
  });

  it("frees the channel with its sequence read again after NOT_FOUND from a node without the history (0088)", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      const res = await getTransaction(hash);
      return { ...res, oldestLedger: res.latestLedger } as typeof res;
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(res.status).toBe("pending");

    // It may have landed, so the channel comes back with its sequence read again.
    fake.getTransaction = getTransaction;
    fake.stalled = false;
    const reads = fake.calls.getLedgerEntries ?? 0;
    expect((await submitter.submit(call())).status).toBe("success");
    expect(fake.calls.getLedgerEntries).toBeGreaterThan(reads);
  });

  it("stops resending once the ledger bound closes", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    const maxLedger = fake.ledger + 3;
    fake.sendScript = Array(20).fill("TRY_AGAIN_LATER");
    const sentAt: number[] = [];
    const send = fake.sendTransaction.bind(fake);
    fake.sendTransaction = (tx) => {
      sentAt.push(fake.ledger);
      return send(tx);
    };
    const res = await submitter.submit(call(), { maxLedger });
    expect(res.status).toBe("expired");
    expect(res.errorCode).toBeUndefined(); // ended by the submitter, not by a txTooLate
    expect(res.attempts).toEqual([{ hash: res.hash, sent: "no" }]); // never taken
    // Retried on new ledgers, and never once the clock reached the bound.
    expect(sentAt.length).toBeGreaterThan(1);
    expect(sentAt.every((l) => l < maxLedger)).toBe(true);
  });

  it("stops resending at the ledger bound's estimated time when ledgers are slow (0073 decision 11)", async () => {
    // 8 s ledgers against the 6 s estimate: the resends stop with ledgers still left, and the
    // envelope the network never took ends at its ledger bound.
    const { fake, submitter } = setup();
    const maxLedger = fake.ledger + 20;
    fake.sendScript = Array(40).fill("TRY_AGAIN_LATER");
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.closeTime += 3;
      return close();
    };
    const sentAt: number[] = [];
    const send = fake.sendTransaction.bind(fake);
    fake.sendTransaction = (tx) => {
      sentAt.push(fake.ledger);
      return send(tx);
    };
    const res = await submitter.submit(call(), { maxLedger });
    expect(res.status).toBe("pending");
    expect(Math.max(...sentAt)).toBeLessThan(maxLedger - 1);
    expect(res.attempts).toEqual([{ hash: res.hash, sent: "no" }]);
  }, 5_000);

  it("stops resending when the RPC stops answering after TRY_AGAIN_LATER (0073)", async () => {
    // No ledger read answers, so no ledger ever passes the bound: only the estimated time ends
    // the resends, and without it the loop would send on as fast as it can.
    const { fake, submitter } = setup();
    fake.sendScript = Array(1000).fill("TRY_AGAIN_LATER");
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.closeTime += fake.ledgerSeconds;
      throw new Error("rpc down");
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 20 });
    fake.getLatestLedger = close;
    expect(res.status).toBe("pending");
    expect(fake.sendScript.length).toBeGreaterThan(1000 - 25);
  }, 5_000);

  it("stops resending at the ledger bound's time when the RPC stops answering, with a later maxTime too (second review of #391)", async () => {
    // upto's envelope has both bounds. The ledger bound's estimated time still ends the resends;
    // without it the loop would send on until the maxTime.
    const { fake, submitter } = setup();
    fake.sendScript = Array(1000).fill("TRY_AGAIN_LATER");
    const start = fake.closeTime;
    const close = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      fake.closeTime += fake.ledgerSeconds;
      throw new Error("rpc down");
    };
    const res = await submitter.submit(call(), {
      maxLedger: fake.ledger + 20,
      maxTime: start + 600,
    });
    fake.getLatestLedger = close;
    expect(res.status).toBe("pending");
    expect(fake.sendScript.length).toBeGreaterThan(1000 - 25);
  }, 5_000);

  it("marks an attempt whose sends all threw as unknown", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.sendScript = Array(20).fill("THROW");
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(res.status).toBe("expired"); // confirmed by hash: it never landed
    expect(res.attempts).toEqual([{ hash: res.hash, sent: "unknown" }]);
  });

  it("refuses a pipelined envelope with no spare ledger left, without simulating again", async () => {
    const events: string[] = [];
    const { fake, submitter } = setup({
      onEvent: (e) => {
        if (e.type === "prepared-ahead") events.push(`prepared-ahead used=${e.used}`);
      },
    });
    // One channel: the second call is prepared while the first is pending, which the fake
    // includes in ledger 101 (the prepared envelope is simulated there). Its last ledger is 105,
    // and the clock is at 104 when it is checked: no spare ledger, so it isn't sent.
    const first = submitter.submit(call());
    const second = submitter
      .submit(call(), { maxLedger: fake.ledger + 5 })
      .catch((e: unknown) => e);
    expect((await first).status).toBe("success");
    expect(await second).toBeInstanceOf(LedgerBoundError);
    expect(attemptsOf(await second)).toEqual([]); // signed ahead, but never sent
    expect(events).toEqual(["prepared-ahead used=false"]);
    expect(fake.sent).toHaveLength(1);
    expect(fake.calls.simulateTransaction).toBe(2); // the first call and the one prepared ahead
  });

  it("reports expired, not rejected, when the ledger bound passes between signing and sending", async () => {
    const { fake, submitter } = setup();
    // The simulation sees 100, so 102 leaves a spare ledger; the hook lets three ledgers close
    // behind the clock's back.
    const res = await submitter.submit(call(), {
      maxLedger: fake.ledger + 2,
      onSigned: async () => {
        for (let i = 0; i < 3; i++) await fake.getLatestLedger();
      },
    });
    expect(res).toMatchObject({ status: "expired", errorCode: "txTooLate" });
    expect(fake.sent).toHaveLength(1); // the network refused it with txTooLate

    // Nothing was applied, so the channel is reused at the same sequence.
    const next = await submitter.submit(call());
    expect(next.status).toBe("success");
    expect(inner(fake).sequence).toBe("1001");
  });

  it.each([Number.NaN, 1.5, 0, -1, 2 ** 32 - 1])("throws for maxLedger %s", async (maxLedger) => {
    const { fake, submitter } = setup();
    await expect(submitter.submit(call(), { maxLedger })).rejects.toBeInstanceOf(RangeError);
    expect(fake.calls.simulateTransaction).toBeUndefined();
    expect(submitter.stats()).toMatchObject({ busy: 0 });
  });
});

describe("a signer that fails", () => {
  // A remote signer (OpenBao, 0036) may be sealed or unreachable: the call is refused with the
  // envelope it failed on, nothing is sent, and the channel goes back to the pool.
  it.each([
    [1, "transaction"],
    [2, "fee-bump"],
  ] as const)("names signature %i as the %s stage", async (failing, stage) => {
    const { fake, submitter, signer } = setup();
    const sign = signer.signTransaction.bind(signer);
    signer.signTransaction = async (xdr, o) => {
      if (signer.signs + 1 === failing) throw new Error("OpenBao is sealed");
      return sign(xdr, o);
    };
    const error = await submitter.submit(call()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SigningError);
    expect(error).toMatchObject({ stage, message: "OpenBao is sealed" });
    expect(fake.sent).toHaveLength(0);
    expect(submitter.stats()).toMatchObject({ busy: 0, refused: { signing: 1 } });
  });
});

describe("our inner transaction under another envelope (0087)", () => {
  const rival = Keypair.random();

  /**
   * A stalled network, so our fee bump never lands; `landed` decides what a read by the inner
   * hash finds once ours is past its bound. Each read's hash is recorded.
   */
  function stalledWith(
    landed: (ours: FeeBumpTransaction) => FeeBumpTransaction | Transaction | undefined,
    opts: { throwsFirst?: boolean; status?: "SUCCESS" | "FAILED" } = {},
  ) {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    const reads: string[] = [];
    let throws = opts.throwsFirst ? 1 : 0;
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      reads.push(hash);
      const ours = fake.sent.at(-1) as FeeBumpTransaction | undefined;
      if (!ours || hash !== Buffer.from(ours.innerTransaction.hash()).toString("hex"))
        return getTransaction(hash);
      if (throws-- > 0) throw new Error("fetch failed");
      const tx = landed(ours);
      const res = await getTransaction(hash);
      if (!tx) return res;
      const failed = opts.status === "FAILED";
      return {
        ...res,
        status: failed ? rpc.Api.GetTransactionStatus.FAILED : rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: fake.ledger - 1,
        envelopeXdr: tx.toEnvelope(),
        resultXdr: xdr.TransactionResult.fromXDR(
          new xdr.TransactionResult({
            feeCharged: xdr.Int64.fromString("410000"),
            result: failed
              ? xdr.TransactionResultResult.txFailed([])
              : xdr.TransactionResultResult.txSuccess([]),
            ext: xdr.TransactionResultExt.v0(),
          }).toXDR(),
        ),
      } as rpc.Api.GetTransactionResponse;
    };
    return { fake, submitter, reads };
  }

  /** Someone else's fee bump of our inner transaction, at ten times our fee. */
  const rewrap = (ours: FeeBumpTransaction) => {
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      rival,
      String(Number(ours.fee) * 10),
      ours.innerTransaction,
      PASSPHRASE,
    );
    bump.sign(rival);
    return bump;
  };

  it("hands onSigned the inner transaction's hash", async () => {
    const { fake, submitter } = setup();
    const given: (string | undefined)[] = [];
    await submitter.submit(call(), { onSigned: (_, __, inner) => void given.push(inner) });
    const sent = fake.sent[0] as FeeBumpTransaction;
    expect(given).toEqual([Buffer.from(sent.innerTransaction.hash()).toString("hex")]);
  });

  it("ends success under the hash that landed, charged nothing, when another fee bump carried it", async () => {
    const { fake, submitter } = stalledWith(rewrap);
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    const ours = fake.sent[0] as FeeBumpTransaction;
    const theirs = Buffer.from(rewrap(ours).hash()).toString("hex");
    expect(res).toMatchObject({
      status: "success",
      hash: theirs,
      feeCharged: 0n,
      rewrap: { of: Buffer.from(ours.hash()).toString("hex"), feeSource: rival.publicKey() },
    });
    // Our own envelope stays the attempt: it is what `onSigned` stored.
    expect(res.attempts.at(-1)?.hash).toBe(Buffer.from(ours.hash()).toString("hex"));
  });

  // Without `channel.sequence = txSequence` in confirm()'s rewrap branch, the next call builds on
  // the sequence the rewrap used up, is refused with txBadSeq and lands only after a rebuild
  // (0123, P6).
  it("moves the channel's sequence past a rewrap, so the next call lands on its first envelope", async () => {
    const { fake, submitter } = stalledWith(rewrap);
    const first = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(first.status).toBe("success");
    // On the network the rewrap applied our inner transaction, so the channel's sequence moved.
    const used = BigInt(inner(fake).sequence);
    fake.sequences.set(channels[0]!, used);
    fake.stalled = false;
    const before = fake.sent.length;
    const second = await submitter.submit(call());
    expect(second.status).toBe("success");
    expect(fake.sent.length - before).toBe(1);
    expect(inner(fake).sequence).toBe(String(used + 1n));
  });

  it("reads the inner hash only once ours can no longer land, and still expires when it isn't there", async () => {
    const { fake, submitter, reads } = stalledWith(() => undefined);
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(res.status).toBe("expired");
    const ours = fake.sent[0] as FeeBumpTransaction;
    const inner = Buffer.from(ours.innerTransaction.hash()).toString("hex");
    // Every read before the last pair asked for our fee bump; the inner hash only at the end.
    expect(reads.filter((h) => h === inner)).toHaveLength(1);
    expect(reads.at(-1)).toBe(inner);
    expect(res.rewrap).toBeUndefined();
  });

  it("reads again on the next ledger when the read by inner hash fails", async () => {
    const { fake, submitter } = stalledWith(rewrap, { throwsFirst: true });
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(res.status).toBe("success");
  });

  it("lands our own fee bump found by the inner hash as ours: no rewrap, its fee kept", async () => {
    const { fake, submitter } = stalledWith((ours) => ours);
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    const ours = fake.sent[0] as FeeBumpTransaction;
    expect(res).toMatchObject({
      status: "success",
      hash: Buffer.from(ours.hash()).toString("hex"),
      feeCharged: 410000n,
    });
    expect(res.rewrap).toBeUndefined();
  });

  it("waits a ledger when the inner read comes from a node behind the bound", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    const maxLedger = fake.ledger + 3;
    const getTransaction = fake.getTransaction.bind(fake);
    let behind = true;
    fake.getTransaction = async (hash) => {
      const ours = fake.sent.at(-1) as FeeBumpTransaction | undefined;
      const res = await getTransaction(hash);
      if (!ours || hash !== Buffer.from(ours.innerTransaction.hash()).toString("hex")) return res;
      if (behind) {
        behind = false;
        // A node that hasn't reached the bound yet: its NOT_FOUND says nothing.
        return { ...res, latestLedger: maxLedger - 1 } as typeof res;
      }
      const bump = rewrap(ours);
      return {
        ...res,
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: maxLedger,
        envelopeXdr: bump.toEnvelope(),
        resultXdr: new xdr.TransactionResult({
          feeCharged: xdr.Int64.fromString("410000"),
          result: xdr.TransactionResultResult.txSuccess([]),
          ext: xdr.TransactionResultExt.v0(),
        }),
      } as rpc.Api.GetTransactionResponse;
    };
    const res = await submitter.submit(call(), { maxLedger });
    expect(res).toMatchObject({ status: "success", feeCharged: 0n });
    expect(behind).toBe(false);
  });

  it("ends pending when the inner read comes from a node whose history starts after the envelope", async () => {
    const { fake, submitter } = setup({ timeoutSeconds: 600 });
    fake.stalled = true;
    let simLedger = 0;
    const simulate = fake.simulateTransaction.bind(fake);
    fake.simulateTransaction = async (...a) => {
      const res = await simulate(...a);
      simLedger = res.latestLedger;
      return res;
    };
    const getTransaction = fake.getTransaction.bind(fake);
    let innerReads = 0;
    fake.getTransaction = async (hash) => {
      const ours = fake.sent.at(-1) as FeeBumpTransaction | undefined;
      const res = await getTransaction(hash);
      if (!ours || hash !== Buffer.from(ours.innerTransaction.hash()).toString("hex")) return res;
      innerReads += 1;
      // Another node than the first read's (a `FallbackRpc` switch): past the bound, but its
      // history starts after the envelope was built, so its NOT_FOUND can't rule a rewrap out.
      return { ...res, oldestLedger: simLedger + 1 } as typeof res;
    };
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    expect(innerReads).toBe(1);
    expect(res.status).toBe("pending");
    expect(res.rewrap).toBeUndefined();
  });

  it("ends failed under their hash when their fee bump landed and failed", async () => {
    const { fake, submitter } = stalledWith(rewrap, { status: "FAILED" });
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    const ours = fake.sent[0] as FeeBumpTransaction;
    expect(res).toMatchObject({
      status: "failed",
      hash: Buffer.from(rewrap(ours).hash()).toString("hex"),
      feeCharged: 0n,
      errorCode: "txFailed",
      rewrap: { of: Buffer.from(ours.hash()).toString("hex"), feeSource: rival.publicKey() },
    });
  });

  it("keeps the fee charged when the inner transaction landed bare: the channel paid it", async () => {
    const { fake, submitter } = stalledWith((ours) => ours.innerTransaction);
    const res = await submitter.submit(call(), { maxLedger: fake.ledger + 3 });
    const ours = fake.sent[0] as FeeBumpTransaction;
    expect(res).toMatchObject({
      status: "success",
      hash: Buffer.from(ours.innerTransaction.hash()).toString("hex"),
      feeCharged: 410000n,
      rewrap: {
        of: Buffer.from(ours.hash()).toString("hex"),
        feeSource: ours.innerTransaction.source,
      },
    });
  });
});
