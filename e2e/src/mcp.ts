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
 * `STELLAR_X402_` variable from the shell would stop its start. Its stderr is read as it comes,
 * so a chatty server never blocks on a full pipe, and a failed start or call carries it: the CLI
 * says there which setting stopped it, and it never writes the key.
 */
export async function startMcp(env: Record<string, string>): Promise<McpServer> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
    stderr: "pipe",
  });
  let stderr = "";
  let ended = false;
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  transport.stderr?.on("end", () => {
    ended = true;
  });
  /** Resolves once stderr ended, or after `ms`: a dying server's last line can come after. */
  const stderrDone = (ms: number) =>
    new Promise<void>((resolve) => {
      if (ended || !transport.stderr) return resolve();
      const timer = setTimeout(resolve, ms);
      transport.stderr.once("end", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  /**
   * Runs `step`, and adds to any error it throws what the server wrote to stderr meanwhile.
   */
  const withStderr = async <T>(step: () => Promise<T>): Promise<T> => {
    const from = stderr.length;
    try {
      return await step();
    } catch (error) {
      await stderrDone(500);
      const said = stderr.slice(from).trim();
      if (!said) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}; the MCP server wrote: ${said.slice(-2_000)}`, {
        cause: error,
      });
    }
  };
  const client = new Client({ name: "stellar-x402-e2e", version: "0.0.0" });
  await withStderr(() => client.connect(transport));
  return {
    tools: () => withStderr(async () => (await client.listTools()).tools.map((tool) => tool.name)),
    call: <T>(name: string, args: Record<string, unknown>) =>
      withStderr(async (): Promise<ToolAnswer<T>> => {
        const result = await client.callTool({ name, arguments: args }, undefined, {
          timeout: 90_000,
        });
        const content = result.content as { type: string; text?: string }[];
        const text = content.find((block) => block.type === "text")?.text ?? "";
        return {
          isError: result.isError === true,
          value: parseAnswer(text) as ToolAnswer<T>["value"],
        };
      }),
    close: () => client.close(),
  };
}

/**
 * A tool's text as JSON. The SDK answers an unknown tool or input that fails the schema in plain
 * text: that comes back as an error with code `not_json`, so the test shows what was said.
 */
function parseAnswer(text: string) {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: { code: "not_json", message: text } };
  }
}
