import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  VERIFIER_TTL_INTERVAL_MS,
  VERIFIER_TTL_LOW_LEDGERS,
  createVerifierTtlWatch,
  verifierLiveUntil,
} from "../src/links/verifier-ttl.js";

const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 1));
const WASM = Buffer.alloc(32, 4);
const LATEST = 1_000_000;

/** The verifier's instance entry, running `WASM`. */
const instanceData = () =>
  xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(VERIFIER).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(WASM),
          storage: null,
        }),
      ),
    }),
  );

/** A ledger read answering the instance live until `instance` and its code until `code`. */
function ledger(instance: number | undefined, code: number | undefined) {
  return vi.fn(async (key: xdr.LedgerKey) => {
    const until = key.switch() === xdr.LedgerEntryType.contractCode() ? code : instance;
    return {
      latestLedger: LATEST,
      entries:
        until === undefined
          ? []
          : [{ key, val: instanceData(), liveUntilLedgerSeq: until, lastModifiedLedgerSeq: 1 }],
    };
  });
}

const logger = () => ({ warn: vi.fn(), info: vi.fn() });

describe("the link verifier's TTL (slice 5 PR 2, decision 6)", () => {
  it("is the lower of its instance's and its code's, since either archived stops every proof", async () => {
    const read = ledger(LATEST + 500, LATEST + 300);
    expect(await verifierLiveUntil(read as never, VERIFIER)).toEqual({
      liveUntil: LATEST + 300,
      latestLedger: LATEST,
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("is unknown when the instance or the code can't be found", async () => {
    expect((await verifierLiveUntil(ledger(undefined, LATEST) as never, VERIFIER)).liveUntil).toBe(
      undefined,
    );
    expect((await verifierLiveUntil(ledger(LATEST, undefined) as never, VERIFIER)).liveUntil).toBe(
      undefined,
    );
  });

  it("warns link_verifier_ttl_low under 30 days left, and logs the reading otherwise", async () => {
    const low = logger();
    await createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: ledger(LATEST + VERIFIER_TTL_LOW_LEDGERS - 1, LATEST * 2) as never,
      logger: low,
    }).check();
    expect(low.warn).toHaveBeenCalledWith("link_verifier_ttl_low", {
      verifier: VERIFIER,
      liveUntil: LATEST + VERIFIER_TTL_LOW_LEDGERS - 1,
      latestLedger: LATEST,
      ledgersLeft: VERIFIER_TTL_LOW_LEDGERS - 1,
    });

    const fine = logger();
    await createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: ledger(LATEST + VERIFIER_TTL_LOW_LEDGERS, LATEST * 2) as never,
      logger: fine,
    }).check();
    expect(fine.warn).not.toHaveBeenCalled();
    expect(fine.info).toHaveBeenCalledWith(
      "link_verifier_ttl",
      expect.objectContaining({ ledgersLeft: VERIFIER_TTL_LOW_LEDGERS }),
    );
  });

  it("keeps the last reading's ledgers left for the gauge, none before the first", async () => {
    const watch = createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: ledger(LATEST + 700, LATEST + 900) as never,
      logger: logger(),
    });
    expect(watch.ledgersLeft()).toBeUndefined();
    await watch.check();
    expect(watch.ledgersLeft()).toBe(700);
  });

  it("clears the gauge's value when a later read fails, so it goes missing rather than stale", async () => {
    const good = ledger(LATEST + 700, LATEST + 900);
    let up = true;
    const watch = createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: vi.fn(async (key: xdr.LedgerKey) =>
        up ? good(key) : Promise.reject(new Error("down")),
      ) as never,
      logger: logger(),
    });
    await watch.check();
    expect(watch.ledgersLeft()).toBe(700);
    up = false;
    await watch.check();
    expect(watch.ledgersLeft()).toBeUndefined();
  });

  it("warns with no ledgers left when the verifier can't be found", async () => {
    const log = logger();
    await createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: ledger(undefined, undefined) as never,
      logger: log,
    }).check();
    expect(log.warn).toHaveBeenCalledWith(
      "link_verifier_ttl_low",
      expect.objectContaining({ liveUntil: undefined, ledgersLeft: 0 }),
    );
  });

  it("logs a read the RPC didn't answer apart, and doesn't throw", async () => {
    const log = logger();
    const error = new Error("down");
    await createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: vi.fn(async () => Promise.reject(error)) as never,
      logger: log,
    }).check();
    expect(log.warn).toHaveBeenCalledWith("link_verifier_ttl_unread", {
      verifier: VERIFIER,
      error,
    });
  });

  it("reads at start, then once a day, until closed", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const schedule = {
      setTimeout: vi.fn((fn: () => void, ms: number) => timers.push({ fn, ms })),
      clearTimeout: vi.fn(),
    };
    const read = ledger(LATEST * 2, LATEST * 2);
    const watch = createVerifierTtlWatch({
      verifier: VERIFIER,
      getLedgerEntries: read as never,
      logger: logger(),
      schedule,
    });
    watch.start();
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    expect(read).toHaveBeenCalledTimes(2);
    expect(timers[0]!.ms).toBe(VERIFIER_TTL_INTERVAL_MS);
    expect(VERIFIER_TTL_INTERVAL_MS).toBe(86_400_000);

    timers[0]!.fn();
    await vi.waitFor(() => expect(timers).toHaveLength(2));
    expect(read).toHaveBeenCalledTimes(4);

    watch.close();
    expect(schedule.clearTimeout).toHaveBeenCalledWith(2);
  });
});
