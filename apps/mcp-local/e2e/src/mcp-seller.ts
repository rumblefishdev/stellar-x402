import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createFacilitatorConfig } from "@rumblefishdev/stellar-x402/seller";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { createPaymentWrapper } from "@x402/mcp";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { z } from "zod";

/** The tool the seller sells, for 0.001 USDC a call. */
export const TOOL = "get_weather";

/**
 * An MCP server on this machine that sells one tool with upstream's own payment wrapper
 * (`@x402/mcp`), paid through `facilitatorUrl`. The buyer's side under test shares no code with it.
 */
export async function startPaidMcpSeller(payTo: string, facilitatorUrl: string, apiKey: string) {
  const resourceServer = new x402ResourceServer(
    new HTTPFacilitatorClient(createFacilitatorConfig({ url: facilitatorUrl, apiKey })),
  )
    .register("stellar:testnet", new ExactStellarScheme())
    .registerExtension(bazaarResourceServerExtension);
  await resourceServer.initialize();
  const accepts = await resourceServer.buildPaymentRequirements({
    scheme: "exact",
    network: "stellar:testnet",
    payTo,
    price: "$0.001",
  });

  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const paid = createPaymentWrapper(resourceServer, {
        accepts,
        resource: { url, description: "Current temperature for a city", mimeType: "text/plain" },
        extensions: declareDiscoveryExtension({
          toolName: TOOL,
          description: "Current temperature for a city",
          transport: "streamable-http",
          inputSchema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
          example: { city: "Warsaw" },
        }),
      });
      const mcp = new McpServer({ name: "paid-weather", version: "0.0.0" });
      mcp.registerTool(
        TOOL,
        { inputSchema: { city: z.string() } },
        paid(async ({ city }) => ({
          content: [{ type: "text", text: `${String(city)}: 14 C` }],
        })),
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      res.on("close", () => void transport.close());
      await transport.handleRequest(req, res, JSON.parse(raw));
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return {
    url,
    stop() {
      server.close();
      server.closeAllConnections();
    },
  };
}
