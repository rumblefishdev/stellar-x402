/** The facilitator under test, as its public address describes it. */
export interface Facilitator {
  /** The testnet accounts that may pay a settlement's fee. */
  signers: string[];
  /** The commit of the build that settles on testnet; null when `/health` names none. */
  commit: string | null;
}

/**
 * Reads the facilitator's signers and commit. The gate pays on testnet, so behind our router, which
 * answers for every network (ADR 0016), it takes testnet's. A single facilitator lists its signers
 * under `stellar:*` and its commit on top of `/health`.
 */
export async function readFacilitator(url: string): Promise<Facilitator> {
  const supported = await fetch(`${url}/supported`);
  if (!supported.ok) throw new Error(`GET ${url}/supported answered ${supported.status}`);
  const { signers = {} } = (await supported.json()) as { signers?: Record<string, string[]> };
  const testnetSigners = signers["stellar:testnet"] ?? signers["stellar:*"] ?? [];
  if (testnetSigners.length === 0) {
    throw new Error(`${url}/supported lists no testnet signers: ${JSON.stringify(signers)}`);
  }

  const answer = await fetch(`${url}/health`);
  const health = parseHealth(await answer.text(), `GET ${url}/health answered ${answer.status}`);
  // Behind the router the commit on top is the default network's, maybe another build than
  // testnet's, so one that testnet doesn't name stays unknown.
  const commit = health.networks ? health.networks["stellar:testnet"]?.commit : health.commit;
  return { signers: testnetSigners, commit: commit ?? null };
}

interface Health {
  commit?: string;
  networks?: Record<string, { commit?: string }>;
}

/** Whatever the status: the router answers 503 while its default network isn't ready. */
function parseHealth(body: string, answered: string): Health {
  try {
    return JSON.parse(body) as Health;
  } catch {
    // A public facilitator may have no /health, or a page there: it names no commit, and the
    // run says why its record has none.
    console.warn(`${answered}, not JSON: no commit recorded`);
    return {};
  }
}
