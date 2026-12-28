import { rpc } from "@stellar/stellar-sdk";
import type { SorobanRpc } from "./types.js";

/** `getHealth` as the RPC answers it; the SDK's own type leaves the close time out. */
type Health = rpc.Api.GetHealthResponse & { latestLedgerCloseTime: string };

/**
 * The RPC at `url` (http URLs allowed for local nodes). Its latest ledger comes from `getHealth`,
 * which names the same ledger and close time in about 200 bytes. The RPC's own `getLatestLedger`
 * also sends everything that ledger holds, up to 2 MB on mainnet, and 384 of mainnet's 385
 * switches to another RPC in five days were that call (0214). An RPC that is itself too far behind
 * the network answers `getHealth` with an error.
 */
export function rpcServer(url: string): SorobanRpc {
  const server = new rpc.Server(url, { allowHttp: url.startsWith("http:") });
  return Object.assign(server, {
    getLatestLedger: async () => {
      const health = (await server.getHealth()) as Health;
      return { sequence: health.latestLedger, closeTime: health.latestLedgerCloseTime };
    },
  });
}
