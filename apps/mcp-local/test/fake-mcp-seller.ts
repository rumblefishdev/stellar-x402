import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { PAY_TO, USDC } from "./fake-seller.js";

/** An MCP server on this machine selling one tool, `weather`; `free` is a tool it doesn't charge for. */
export interface FakeMcpSeller {
  /** `http://127.0.0.1:<port>/mcp`. */
  url: string;
  price: string;
  payTo: string;
  /**
   * Answers a paid call: settled, refused with the terms again, no answer in time, or the tool's own
   * error, which upstream's wrapper doesn't settle.
   */
  settle: "success" | "refused" | "slow" | "tool_error";
  /** The `result` or `error` a `tools/call` gets as it is, where the MCP SDK's server would not send it. */
  raw?: (paid: boolean) => Record<string, unknown> | undefined;
  /** The answer's text. */
  text: string;
  /** Payments received, in order. */
  payments: unknown[];
  /** `tools/call` requests received. */
  calls: number;
  /** Session ids ended with a `DELETE`. */
  ended: string[];
  close(): Promise<void>;
}

export async function startFakeMcpSeller(): Promise<FakeMcpSeller> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/redirect") {
        res.writeHead(307, { location: "https://elsewhere.example.com/mcp" }).end();
        return;
      }
      if (path !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("mcp-session-id", "session-1");
      if (req.method === "DELETE") {
        seller.ended.push(String(req.headers["mcp-session-id"]));
        res.writeHead(200).end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw) as {
        id?: number;
        method: string;
        params?: { _meta?: Record<string, unknown> };
      };
      if (body.method === "tools/call") {
        seller.calls += 1;
        const answer = seller.raw?.(body.params?._meta?.["x402/payment"] !== undefined);
        if (answer) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }));
          return;
        }
      }

      const mcp = new McpServer({ name: "seller", version: "0.0.0" });
      mcp.registerTool("free", { inputSchema: {} }, () => ({
        content: [{ type: "text", text: seller.text }],
      }));
      mcp.registerTool(
        "weather",
        { inputSchema: { city: z.string() } },
        async ({ city }, { _meta }): Promise<CallToolResult> => {
          const payment = _meta?.["x402/payment"];
          if (payment) seller.payments.push(payment);
          if (payment && seller.settle === "slow") await new Promise(() => {});
          if (!payment || seller.settle === "refused") {
            const terms = {
              x402Version: 2,
              error: "Payment required to access this tool",
              resource: { url: seller.url, description: "Weather" },
              accepts: [
                {
                  scheme: "exact",
                  network: "stellar:testnet",
                  amount: seller.price,
                  asset: USDC,
                  payTo: seller.payTo,
                  maxTimeoutSeconds: 60,
                  extra: { areFeesSponsored: true },
                },
              ],
            };
            return {
              isError: true,
              structuredContent: terms,
              content: [{ type: "text", text: JSON.stringify(terms) }],
            };
          }
          if (seller.settle === "tool_error") {
            return { isError: true, content: [{ type: "text", text: `no such city: ${city}` }] };
          }
          return {
            content: [{ type: "text", text: `${city}: ${seller.text}` }],
            structuredContent: { city },
            _meta: {
              "x402/payment-response": {
                success: true,
                transaction: "a".repeat(64),
                network: "stellar:testnet",
              },
            },
          };
        },
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      res.on("close", () => void transport.close());
      await transport.handleRequest(req, res, body);
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const seller: FakeMcpSeller = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    price: "10000",
    payTo: PAY_TO,
    settle: "success",
    text: "14 C",
    payments: [],
    calls: 0,
    ended: [],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return seller;
}
