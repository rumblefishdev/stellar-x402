import { FallbackRpc } from "@stellar-x402/signer-pool";
import { rpc as stellarRpc } from "@stellar/stellar-sdk";
import { getNetworkPassphrase } from "@x402/stellar";
import { setTimeout as sleep } from "node:timers/promises";
import { openBaoClient, transitPublicKey, transitSignature } from "../adapters/openbao-transit.js";
import { parseMoveKeyConfig } from "../config.js";
import { rpcEndpointName } from "../logger.js";
import { checkRpcNetworks } from "../settlement/network-check.js";
import { runMoveKey } from "./run.js";

/** Reads stdin to its end: the root token, piped in (decision 19). */
async function readStdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

/**
 * `node dist/move-key.js`, run in a one-off container of the facilitator's image, where the
 * OpenBao socket and the network's env are (task 0099 decision 15). It wires the real RPC and
 * Transit into {@link runMoveKey}.
 */
export async function moveKeyMain(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const config = parseMoveKeyConfig(env);
  // An RPC of another network would read accounts that aren't ours and refuse the send.
  await checkRpcNetworks(config.rpcUrls, getNetworkPassphrase(config.network));
  const rpc = new FallbackRpc(
    config.rpcUrls.map((url, i) => ({
      name: rpcEndpointName(url, i),
      rpc: new stellarRpc.Server(url, { allowHttp: url.startsWith("http:") }),
    })),
  );
  const client = openBaoClient(config.openBao.socketPath);
  try {
    await runMoveKey(argv, config, {
      rpc,
      transit: {
        publicKey: (key, token) => transitPublicKey(client, key, 1, token),
        sign: (signer, hash) => transitSignature(client, signer, hash),
      },
      readToken: readStdin,
      sleep: (ms) => sleep(ms),
      now: Date.now,
      write: (line) => void process.stdout.write(`${line}\n`),
    });
  } finally {
    await client.close();
  }
}
