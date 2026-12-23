import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  createPayingToolCall,
  PaymentError,
  type StellarNetwork,
} from "@rumblefishdev/stellar-x402/buyer";
import {
  checkUrl,
  guardedFetch,
  SellerFetchError,
  type SellerLimits,
} from "@stellar-x402/seller-fetch";
import { z } from "zod";
import { LISTING, quotedToolOffers, type Listing } from "./listing.js";
import {
  dailyBudget,
  LISTING_CHECK,
  PAYMENT,
  paymentToolError,
  type PaidResponse,
  type PaymentConfig,
} from "./pay.js";
import { ToolError } from "./results.js";

/** The call_paid_mcp_tool tool's input and output, as server.ts registers it. */
export const CALL_PAID_MCP_TOOL_INPUT = z
  .object({
    url: z.string().describe("The seller's MCP server: the listing's resource"),
    tool: z.string().min(1).describe("The tool's name: the listing's input.toolName"),
    arguments: z.record(z.unknown()).optional().describe("The tool's arguments"),
    listing: LISTING.optional(),
  })
  .strict();

export const CALL_PAID_MCP_TOOL_OUTPUT = {
  isError: z.boolean().describe("The seller's tool answered with an error; content says which"),
  listingCheck: LISTING_CHECK,
  content: z.array(z.unknown()).describe("The tool's answer, as MCP content"),
  structuredContent: z.record(z.unknown()).optional(),
  payment: PAYMENT.optional(),
};

export interface PaidToolAnswer {
  isError: boolean;
  listingCheck: PaidResponse["listingCheck"];
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  payment?: PaidResponse["payment"];
}

/**
 * A tool's answer, its content blocks of any kind: the MCP SDK's own schema refuses one it doesn't
 * know, which would lose an answer already paid for.
 */
const TOOL_RESULT = z.object({
  content: z.array(z.unknown()).default([]),
  structuredContent: z.record(z.unknown()).optional(),
  isError: z.boolean().optional(),
  _meta: z.record(z.unknown()).optional(),
});

/**
 * How long ending the seller's session may take, past the call's own deadline: the facilitator's
 * bound for the same request (`seller-check.ts`).
 */
const SESSION_END_MS = 2_000;

/**
 * Calls a tool on a seller's MCP server (Streamable HTTP) and pays what it asks, with the limits,
 * budget, codes and address guard of `callPaidHttp`.
 */
export async function callPaidMcpTool(
  request: { url: string; tool: string; arguments?: Record<string, unknown>; listing?: Listing },
  network: StellarNetwork,
  config: PaymentConfig,
  limits: SellerLimits,
  log: (message: string) => void,
): Promise<PaidToolAnswer> {
  const url = checkUrl(request.url, limits.allowInsecureLocal);
  const quoted =
    request.listing && quotedToolOffers(request.listing, url.href, request.tool, network);

  // One deadline for connecting, the unpaid call and the paid one, as for an HTTP resource.
  const deadline = AbortSignal.timeout(limits.timeoutMs);
  let fetch = guardedFetch(limits, deadline);
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => fetch(input, init),
  });
  const mcp = new Client({ name: "stellar-x402-mcp", version: "0.0.0" });
  // The deadline ends a wait for an answer too; the SDK's own 60 s must not end it first.
  const options = { signal: deadline, timeout: limits.timeoutMs + 1_000 };
  const pay = createPayingToolCall({
    signer: config.signer,
    network,
    rpcUrl: config.rpcUrl,
    assets: config.assets,
    budget: dailyBudget("call_paid_mcp_tool", config.dailyDir, log),
    now: config.now,
    quoted,
    // A plain request, not the SDK's `callTool()`: that one can refuse an answer already paid for,
    // over an output schema.
    callTool: (params) => mcp.request({ method: "tools/call", params }, TOOL_RESULT, options),
  });
  try {
    await mcp.connect(transport, options);
    const result = await pay(
      { name: request.tool, arguments: request.arguments ?? {} },
      { signal: deadline },
    );
    const { payment } = result;
    if (payment?.transaction === null)
      log(`call_paid_mcp_tool: paid ${url} but the seller sent no settlement it could show`);
    return {
      isError: result.isError ?? false,
      listingCheck: quoted ? "passed" : "none",
      content: result.content,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      ...(payment ? { payment } : {}),
    };
  } catch (error) {
    if (error instanceof PaymentError) throw paymentToolError(error, deadline) ?? error;
    if (error instanceof SellerFetchError || error instanceof ToolError) throw error;
    // Before any payment: whatever failed after one is a `PaymentError`.
    if (error instanceof StreamableHTTPError && error.code === 404) {
      throw new ToolError("resource_not_found", "The seller has no MCP server at this URL.");
    }
    throw new ToolError(
      "upstream_error",
      deadline.aborted
        ? "The time limit passed before a payment was sent; nothing was sent."
        : error instanceof McpError
          ? "The seller's MCP server answered the call with an error."
          : "The seller's MCP server did not answer the call.",
      String(error),
    );
  } finally {
    // `close()` only aborts this side's requests; a server with sessions keeps this one until the
    // DELETE. Its own deadline, since the call may have ended because the call's passed.
    fetch = guardedFetch(limits, AbortSignal.timeout(SESSION_END_MS));
    await transport.terminateSession().catch((error: unknown) => {
      log(`call_paid_mcp_tool: the session on ${url} was not ended (${String(error)})`);
    });
    await mcp.close();
  }
}
