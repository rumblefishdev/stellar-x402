import type { FallbackRpc } from "@stellar-x402/signer-pool";
import type { StellarNetwork } from "@stellar-x402/config";
import type { Logger } from "./logger.js";
import { failureReason } from "./settlement/upstream.js";
import { unrefTimers, type Scheduler } from "./timers.js";

/** How often the tracker asks every RPC for its latest ledger by default. */
export const RPC_STALL_POLL_MS = 30_000;

export interface RpcStallTracker {
  /** Asks now, then every `RPC_STALL_POLL_MS` until `stop()`. A second call does nothing. */
  start(): void;
  /** Ends the ticks; a check still under way lands unrecorded. */
  stop(): void;
  /** Seconds since the newest ledger last changed, taken at the call (0027 AD-5). */
  stalledSeconds(): number;
  /** Whether any RPC gave a fresh ledger in the last check; false before the first one ends. */
  answering(): boolean;
  /** How many RPCs gave no fresh ledger in the last check; `undefined` before the first one ends. */
  endpointsDown(): number | undefined;
}

/**
 * Asks every RPC for its latest ledger every `RPC_STALL_POLL_MS`, also the ones calls don't go to,
 * so a dead spare shows before it is needed (0049). Three values come from it: `ready` on
 * `/health`, `rpc_endpoints_down` and `rpc_stalled_seconds`, the time since the newest ledger last
 * changed (0027 AD-5). That age is `now − lastChangeAt` at the read, so frozen RPCs, failing checks
 * or a dead poller all show as a rising value; before the first fresh ledger it counts from
 * `start()`. Logs `rpc_endpoint_down` (warn, with a URL-free `reason`) when an RPC stops giving a
 * fresh ledger and `rpc_endpoint_up` (info) when it gives one again. A tick that finds a check still
 * under way is skipped, so checks never stack.
 */
export function createRpcStallTracker(deps: {
  rpc: Pick<FallbackRpc, "checkAll">;
  network: StellarNetwork;
  logger: Pick<Logger, "warn" | "info">;
  now: () => number;
  schedule?: Scheduler;
}): RpcStallTracker {
  const { rpc, network, logger, now } = deps;
  const schedule = deps.schedule ?? unrefTimers;
  /** The names of the RPCs that gave no fresh ledger in the last check. */
  const down = new Set<string>();
  let newest: number | undefined;
  let lastChangeAt = now();
  let checked = false;
  let answering = false;
  let checking = false;
  let running = false;
  let timer: unknown;

  async function check() {
    const checks = await rpc.checkAll();
    if (!running) return;
    const sequences: number[] = [];
    for (const endpoint of checks) {
      const fields = { component: "rpc", network, rpc: endpoint.name };
      if ("error" in endpoint) {
        if (!down.has(endpoint.name))
          logger.warn("rpc_endpoint_down", { ...fields, reason: failureReason(endpoint) });
        down.add(endpoint.name);
      } else {
        if (down.delete(endpoint.name)) logger.info("rpc_endpoint_up", fields);
        sequences.push(endpoint.sequence);
      }
    }
    checked = true;
    answering = sequences.length > 0;
    if (!answering) return;
    // Any change counts, a drop too: testnet's reset starts again from a low ledger.
    const latest = Math.max(...sequences);
    if (latest !== newest) lastChangeAt = now();
    newest = latest;
  }

  function tick() {
    if (!running) return;
    timer = schedule.setTimeout(tick, RPC_STALL_POLL_MS);
    if (checking) return;
    checking = true;
    void check().finally(() => {
      checking = false;
    });
  }

  return {
    start() {
      if (running) return;
      running = true;
      lastChangeAt = now();
      tick();
    },
    stop() {
      running = false;
      if (timer !== undefined) schedule.clearTimeout(timer);
      timer = undefined;
    },
    stalledSeconds: () => Math.max(0, (now() - lastChangeAt) / 1000),
    answering: () => answering,
    endpointsDown: () => (checked ? down.size : undefined),
  };
}
