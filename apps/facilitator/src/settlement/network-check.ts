import { rpc } from "@stellar/stellar-sdk";
import { redactUrls, rpcEndpointName } from "../logger.js";

/**
 * The startup check that no `RPC_URLS` entry that answers serves another network. An RPC of another
 * network answers every channel read with no entry, so once calls fail over to it the pool would
 * retire live channels as missing. One entry that answers is enough to start, since calls fail over
 * to it: returns the entries that didn't answer, whose network stays unchecked until the next start.
 * Throws when one serves another network or none answers. Both name an entry by its index, never its
 * URL (ADR 0011).
 */
export async function checkRpcNetworks(
  urls: readonly string[],
  passphrase: string,
): Promise<{ rpc: string; reason: string }[]> {
  const results = await Promise.allSettled(urls.map(servedPassphrase));
  const unanswered: { rpc: string; reason: string }[] = [];
  const foreign: string[] = [];
  results.forEach((result, i) => {
    const name = rpcEndpointName(urls[i]!, i);
    if (result.status === "rejected") {
      // `rpc.Server` throws a JSON-RPC error answer as the plain `{ code, message }` object.
      const reason =
        result.reason instanceof Error ? result.reason.message : JSON.stringify(result.reason);
      // The provider's own words, which can repeat the URL with its key.
      unanswered.push({ rpc: name, reason: redactUrls(reason, urls) });
    } else if (result.value !== passphrase) {
      foreign.push(`${name}: serves "${result.value}"`);
    }
  });
  if (foreign.length > 0 || unanswered.length === urls.length) {
    const silent = unanswered.map(({ rpc, reason }) => `${rpc}: ${reason}`);
    const failures = [...foreign, ...silent].join("; ");
    throw new Error(`RPC_URLS failed the network check, expected "${passphrase}": ${failures}`);
  }
  return unanswered;
}

async function servedPassphrase(url: string): Promise<string> {
  const server = new rpc.Server(url, { allowHttp: url.startsWith("http:") });
  // `rpc.Server` passes on whatever came with a 200, a maintenance page included.
  const network = (await server.getNetwork()) as { passphrase?: string } | null | undefined;
  if (!network?.passphrase) throw new Error("answered without a network");
  return network.passphrase;
}
