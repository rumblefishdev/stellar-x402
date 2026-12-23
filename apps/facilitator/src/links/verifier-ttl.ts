import { Address, xdr } from "@stellar/stellar-sdk";
import type { FallbackRpc } from "@stellar-x402/signer-pool";
import type { Logger } from "../logger.js";
import { unrefTimers, type Scheduler } from "../timers.js";

/** How often the verifier's TTL is read (decision 6): the alarm fires 30 days ahead. */
export const VERIFIER_TTL_INTERVAL_MS = 24 * 60 * 60_000;

/** Under this many ledgers left, about 30 days at 5 s a ledger, the watch warns (decision 6). */
export const VERIFIER_TTL_LOW_LEDGERS = 30 * 17_280;

type LedgerEntries = FallbackRpc["getLedgerEntries"];

/** A contract's instance key. */
export function instanceKey(contract: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * The last ledger the verifier stays live: the lower of its instance's and its code's, since a
 * proof needs both. A simulation restores an archived one itself, so proofs go on unless the RPC
 * asks for a restore by hand. `undefined` when the instance can't be read, archived or never
 * deployed. Also the latest ledger, which the RPC answered with.
 */
export async function verifierLiveUntil(
  getLedgerEntries: LedgerEntries,
  verifier: string,
): Promise<{ liveUntil: number | undefined; latestLedger: number }> {
  const instance = await getLedgerEntries(instanceKey(verifier));
  const entry = instance.entries[0];
  if (!entry || entry.liveUntilLedgerSeq === undefined)
    return { liveUntil: undefined, latestLedger: instance.latestLedger };
  const { val } = xdr.expectUnionVariant(entry.val, "contractData").contractData;
  const { executable } = xdr.expectUnionVariant(val, "scvContractInstance").instance;
  if (executable.type !== "contractExecutableWasm")
    return { liveUntil: entry.liveUntilLedgerSeq, latestLedger: instance.latestLedger };
  const code = await getLedgerEntries(
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: executable.wasmHash })),
  );
  const codeUntil = code.entries[0]?.liveUntilLedgerSeq;
  return {
    liveUntil: codeUntil === undefined ? undefined : Math.min(entry.liveUntilLedgerSeq, codeUntil),
    latestLedger: code.latestLedger,
  };
}

/**
 * Reads the verifier's TTL at start and every {@link VERIFIER_TTL_INTERVAL_MS} (task 0015 slice 5
 * PR 2, decision 6). The facilitator only simulates the verifier, so no sent transaction renews
 * it: under {@link VERIFIER_TTL_LOW_LEDGERS} left, or when it can't be found, it logs
 * `link_verifier_ttl_low` (warn), and each reading sets the `link_verifier_ttl_ledgers` gauge
 * (decision 9; its alarm is task 0202, not built yet). The runbook renews it. A read the RPC
 * didn't answer logs `link_verifier_ttl_unread`, clears the gauge's value and waits for the next
 * one.
 */
export function createVerifierTtlWatch(deps: {
  verifier: string;
  getLedgerEntries: LedgerEntries;
  logger: Pick<Logger, "warn" | "info">;
  schedule?: Scheduler;
  intervalMs?: number;
}): {
  start(): void;
  check(): Promise<void>;
  close(): void;
  /** The last reading's ledgers left, for the `link_verifier_ttl_ledgers` gauge; none before one. */
  ledgersLeft(): number | undefined;
} {
  const schedule = deps.schedule ?? unrefTimers;
  const intervalMs = deps.intervalMs ?? VERIFIER_TTL_INTERVAL_MS;
  let handle: unknown;
  let closed = false;
  let lastLedgersLeft: number | undefined;

  const check = async () => {
    try {
      const { liveUntil, latestLedger } = await verifierLiveUntil(
        deps.getLedgerEntries,
        deps.verifier,
      );
      const ledgersLeft = liveUntil === undefined ? 0 : Math.max(0, liveUntil - latestLedger);
      lastLedgersLeft = ledgersLeft;
      const fields = { verifier: deps.verifier, liveUntil, latestLedger, ledgersLeft };
      if (ledgersLeft < VERIFIER_TTL_LOW_LEDGERS) deps.logger.warn("link_verifier_ttl_low", fields);
      else deps.logger.info("link_verifier_ttl", fields);
    } catch (error) {
      // No reading, no sample: the gauge goes missing rather than repeat an old healthy value.
      lastLedgersLeft = undefined;
      deps.logger.warn("link_verifier_ttl_unread", { verifier: deps.verifier, error });
    }
  };

  const loop = () => {
    if (closed) return;
    handle = schedule.setTimeout(() => {
      void check().finally(loop);
    }, intervalMs);
  };

  return {
    start() {
      void check().finally(loop);
    },
    check,
    ledgersLeft: () => lastLedgersLeft,
    close() {
      closed = true;
      if (handle !== undefined) schedule.clearTimeout(handle);
    },
  };
}
