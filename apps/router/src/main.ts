import { createRouter } from "./router.js";

/**
 * Each network's facilitator on the server's Docker network (ADR 0016). Mainnet's answers once
 * task 0171 starts it; until then a mainnet request gets a 502.
 */
const NETWORKS = {
  "stellar:testnet": "http://facilitator-testnet:4021",
  "stellar:pubnet": "http://facilitator-pubnet:4021",
};
/** Where `/discovery/*` without a network goes and whose readiness `/health` reports: 0171 makes it pubnet. */
const DEFAULT_NETWORK = "stellar:testnet";
/** The port the tunnel forwards the facilitator's hostname to (ADR 0011). */
const PORT = 4021;

const server = createRouter({ networks: NETWORKS, defaultNetwork: DEFAULT_NETWORK });
server.listen(PORT, () => {
  process.stderr.write(`${JSON.stringify({ event: "listening", port: PORT })}\n`);
});

// A stop lets the requests in flight finish, settles included, and takes no new ones.
process.once("SIGTERM", () => {
  server.close();
  server.closeIdleConnections();
});
