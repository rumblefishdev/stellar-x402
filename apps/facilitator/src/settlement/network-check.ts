import { rpc } from "@stellar/stellar-sdk";
import { rpcEndpointName } from "../logger.js";

/**
 * The startup check that no `RPC_URLS` entry serves another network. An RPC of another network
 * answers every channel read with no entry, so once calls fail over to it the pool would retire
 * live channels as missing. One entry that answers is enough to start, since calls fail over to
 * it: returns the entries that didn't answer. Throws when one serves another network or none
 * answers. Both name an entry by its index, never its URL (ADR 0011).
 */
export async function checkRpcNetworks(
  urls: readonly string[],
  passphrase: string,
): Promise<string[]> {
  const results = await Promise.allSettled(
    urls.map((url) => new rpc.Server(url, { allowHttp: url.startsWith("http:") }).getNetwork()),
  );
  const unanswered: string[] = [];
  const foreign: string[] = [];
  results.forEach((result, i) => {
    const name = rpcEndpointName(urls[i]!, i);
    if (result.status === "rejected") {
      // `rpc.Server` throws a JSON-RPC error answer as the plain `{ code, message }` object.
      const reason =
        result.reason instanceof Error ? result.reason.message : JSON.stringify(result.reason);
      unanswered.push(`${name}: ${reason}`);
    } else if (result.value.passphrase !== passphrase) {
      foreign.push(`${name}: serves "${result.value.passphrase}"`);
    }
  });
  if (foreign.length > 0 || unanswered.length === urls.length) {
    const failures = [...foreign, ...unanswered].join("; ");
    throw new Error(`RPC_URLS failed the network check, expected "${passphrase}": ${failures}`);
  }
  return unanswered;
}
