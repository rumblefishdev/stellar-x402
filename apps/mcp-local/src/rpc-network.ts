import type { StellarNetwork } from "@stellar-x402/config";
import { getNetworkPassphrase, getRpcClient } from "@x402/stellar";

/**
 * Refuses an RPC of another network than the server's: a mainnet server given a testnet URL would
 * fail every payment and read check_payment's answers from the wrong chain.
 */
export async function checkRpcNetwork(network: StellarNetwork, rpcUrl: string | undefined) {
  let passphrase: string;
  try {
    ({ passphrase } = await getRpcClient(network, { url: rpcUrl }).getNetwork());
  } catch (error) {
    // Only the error's code: its message could quote the URL, which may carry an API key.
    const code = (error as { code?: string }).code ?? (error as Error).name;
    // The cause is not attached either: the log prints it whole.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`STELLAR_X402_RPC_URL cannot be read, so its network is unknown (${code}).`);
  }
  if (passphrase !== getNetworkPassphrase(network)) {
    throw new Error(`STELLAR_X402_RPC_URL is an RPC of another network than ${network}.`);
  }
}
