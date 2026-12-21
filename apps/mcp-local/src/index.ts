#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { type CliConfig, loadConfig } from "./config.js";
import { checkRpcNetwork } from "./rpc-network.js";

// stdout carries the MCP protocol, so everything else goes to stderr.
const log = (message: string) => console.error(`stellar-x402-mcp: ${message}`);

let config: CliConfig;
try {
  config = loadConfig(process.env);
  if (config.payment)
    await checkRpcNetwork(config.network, config.payment.rpcUrl, config.timeoutMs);
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
await createServer({ ...config, log }).connect(new StdioServerTransport());
log(
  config.payment
    ? `paying from ${config.payment.signer.address} on ${config.network}; catalog ${config.discoveryUrl}`
    : `browsing ${config.network} only (no STELLAR_X402_SECRET_KEY); catalog ${config.discoveryUrl}`,
);
