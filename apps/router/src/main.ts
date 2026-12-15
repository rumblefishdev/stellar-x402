import { createRouter, log } from "./router.js";

/**
 * Each network's facilitator on the server's Docker network (ADR 0016). Testnet's only until task
 * 0171 starts mainnet's and adds `"stellar:pubnet": "http://facilitator-pubnet:4021"`; until then
 * a mainnet request gets the router's own `invalid_network`, as any network it doesn't serve.
 */
const NETWORKS = {
  "stellar:testnet": "http://facilitator-testnet:4021",
};
/** Where `/discovery/*` without a network goes and whose readiness `/health` reports: 0171 makes it pubnet. */
const DEFAULT_NETWORK = "stellar:testnet";
/** The port the tunnel forwards the facilitator's hostname to (ADR 0011). */
const PORT = 4021;
/**
 * The name or address to listen on. On the server it is the router's name on the tunnel's network
 * alone: the router shares a network with each facilitator to reach it, and a facilitator must not
 * be able to call the router there as a client would (ADR 0016). Unset, every interface.
 */
const HOST = process.env.LISTEN_HOST;

const { server, stop } = createRouter({ networks: NETWORKS, defaultNetwork: DEFAULT_NETWORK });
server.listen(PORT, HOST, () => log("info", "listening", { port: PORT, host: HOST }));

// A stop as a facilitator's: a new settle gets 503, the settles in flight get their answers.
process.once("SIGTERM", () => void stop());
