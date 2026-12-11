import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** The built MCP CLI, as an MCP client such as Claude Desktop starts it (`pnpm e2e` builds it). */
const CLI = fileURLToPath(new URL("../../apps/mcp-local/dist/index.js", import.meta.url));

/** A tool's answer: whether it is an error, and its text parsed as JSON. */
export interface ToolAnswer<T = Record<string, unknown>> {
  isError: boolean;
  value: T & { error?: { code: string; message: string } };
}

export interface McpServer {
  tools(): Promise<string[]>;
  call<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer<T>>;
  close(): Promise<void>;
}

/**
 * Starts the CLI over stdio with only the given settings, plus PATH and HOME: a stray
 * `STELLAR_X402_` variable from the shell would stop its start.
 */
export async function startMcp(env: Record<string, string>): Promise<McpServer> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "stellar-x402-e2e", version: "0.0.0" });
  await client.connect(transport);
  return {
    async tools() {
      return (await client.listTools()).tools.map((tool) => tool.name);
    },
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: 90_000,
      });
      const content = result.content as { type: string; text?: string }[];
      const text = content.find((block) => block.type === "text")?.text ?? "";
      return { isError: result.isError === true, value: JSON.parse(text) };
    },
    close: () => client.close(),
  };
}

/**
 * The testnet buyer that holds USDC, from `.env.e2e-testnet` at the repo root (git-ignored) or the
 * file `E2E_ENV_FILE` names: the same buyer `apps/mcp-local/e2e` pays with. Friendbot gives XLM
 * only, and every deployed seller asks for USDC.
 */
export function usdcBuyer(): { publicKey: string; secret: string } {
  const file =
    process.env.E2E_ENV_FILE ?? fileURLToPath(new URL("../../.env.e2e-testnet", import.meta.url));
  const values = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!);
  }
  const publicKey = values.get("E2E_BUYER_PUBLIC");
  const secret = values.get("E2E_BUYER_SECRET");
  if (!publicKey || !secret)
    throw new Error(`E2E_BUYER_PUBLIC or E2E_BUYER_SECRET is missing from ${file}`);
  return { publicKey, secret };
}
