import { readFileSync } from "node:fs";
import { createRouter, log } from "./router.js";

/**
 * Each network's facilitator on the server's Docker network (ADR 0016). A network goes in only
 * once its facilitator answers: `/supported` is a 503 for every network until each has answered
 * once since the router's start.
 */
const NETWORKS = {
  "stellar:testnet": "http://facilitator-testnet:4021",
  "stellar:pubnet": "http://facilitator-pubnet:4021",
};
/**
 * Where `/discovery/*` without a network goes and whose readiness `/health` reports. Testnet until a
 * later change of its own makes it pubnet (task 0171).
 */
const DEFAULT_NETWORK = "stellar:testnet";
/** The port the tunnel forwards the facilitator's hostname to (ADR 0011). */
const PORT = 4021;
/**
 * The name or address to listen on. On the server it is the router's name on the tunnel's network
 * alone: the router shares a network with each facilitator to reach it, and a facilitator must not
 * be able to call the router there as a client would (ADR 0016). Unset, every interface.
 */
const HOST = process.env.LISTEN_HOST;

/**
 * The address's OpenAPI document, `apps/router/openapi.json`, which the Dockerfile copies
 * beside `dist/`. Read once: it changes only with a new image.
 */
const OPENAPI = readFileSync(new URL("../openapi.json", import.meta.url));

const { server, stop, readSupported } = createRouter({
  networks: NETWORKS,
  defaultNetwork: DEFAULT_NETWORK,
  openapi: OPENAPI,
});
server.listen(PORT, HOST, () => log("info", "listening", { port: PORT, host: HOST }));
void readSupported();

// A stop as a facilitator's: a new settle gets 503, the settles in flight get their answers.
process.once("SIGTERM", () => void stop());
