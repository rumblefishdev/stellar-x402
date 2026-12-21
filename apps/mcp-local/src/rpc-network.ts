import type { StellarNetwork } from "@stellar-x402/config";
import { getNetworkPassphrase, getRpcClient } from "@x402/stellar";

/**
 * Refuses an RPC of another network than the server's: a mainnet server given a testnet URL would
 * fail every payment and read check_payment's answers from the wrong chain.
 */
export async function checkRpcNetwork(
  network: StellarNetwork,
  rpcUrl: string | undefined,
  timeoutMs: number,
) {
  // The library waits without a limit, and an MCP client gives up on a silent server after 60 s.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  });
  let passphrase: string;
  try {
    const read = getRpcClient(network, { url: rpcUrl }).getNetwork();
    ({ passphrase } = await Promise.race([read, timeout]));
  } catch (error) {
    // Only a code, never the error's message: it could quote the URL, which may carry an API key.
    // fetch puts the network's code (ECONNREFUSED, ENOTFOUND) on its cause.
    const failure = error as Error & { cause?: { code?: string } };
    let reason = failure.cause?.code ?? failure.name;
    if (failure.message.startsWith("no answer in")) reason = failure.message;
    // The cause is not attached either: the log prints it whole.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`STELLAR_X402_RPC_URL cannot be read, so its network is unknown (${reason}).`);
  } finally {
    clearTimeout(timer);
  }
  if (passphrase !== getNetworkPassphrase(network)) {
    throw new Error(`STELLAR_X402_RPC_URL is an RPC of another network than ${network}.`);
  }
}
