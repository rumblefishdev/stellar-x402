// First: it replaces modules the imports below load.
import { fakes } from "./fake-stellar.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { startFakeMcpSeller, type FakeMcpSeller } from "./fake-mcp-seller.js";
import {
  BUYER,
  fakeChain,
  fakeScheme,
  fakeSigner,
  PAY_TO,
  signedPayload,
  startFakeSeller,
  USDC,
} from "./fake-seller.js";

let seller: FakeMcpSeller;
let client: Client;
let logs: string[];
let stateDir: string;

async function connect({ timeoutMs = 5_000, maxResponseBytes = 4_000, local = true } = {}) {
  await client?.close();
  logs = [];
  fakes.scheme = fakeScheme();
  fakes.rpc = fakeChain().rpc("stellar:testnet");
  const server = createServer({
    network: "stellar:testnet",
    discoveryUrl: "http://unused",
    timeoutMs,
    maxResponseBytes,
    allowInsecureLocal: local,
    log: (message) => logs.push(message),
    payment: {
      signer: fakeSigner(BUYER),
      assets: { [USDC]: { maxPerCall: 20_000n, daily: 15_000n } },
      dailyDir: stateDir,
      now: () => new Date("2026-10-13T12:00:00Z"),
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  // As a real client: listed first, so results are checked against the output schemas.
  await client.listTools();
}

beforeEach(async () => {
  seller = await startFakeMcpSeller();
  stateDir = await mkdtemp(join(tmpdir(), "pay-tool-test-"));
  await connect();
});
afterEach(async () => {
  await client.close();
  await seller.close();
  await rm(stateDir, { recursive: true, force: true });
});

interface Answer {
  isError: boolean;
  listingCheck: string;
  content: unknown[];
  structuredContent?: unknown;
  payment?: Record<string, unknown>;
  error: {
    code: string;
    message: string;
    payment?: Record<string, unknown>;
    toolError?: string;
  };
}

async function call(name: string, args: Record<string, unknown>): Promise<Answer> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { text: string }[];
  return JSON.parse(first!.text) as Answer;
}
const pay = (over: Record<string, unknown> = {}) =>
  call("call_paid_mcp_tool", {
    url: seller.url,
    tool: "weather",
    arguments: { city: "Warsaw" },
    ...over,
  });

/** The catalog's item for the seller's tool. */
const listing = (over: Record<string, unknown> = {}) => ({
  resource: seller.url,
  type: "mcp",
  accepts: [
    { scheme: "exact", network: "stellar:testnet", amount: "10000", asset: USDC, payTo: PAY_TO },
  ],
  input: { type: "mcp", toolName: "weather" },
  ...over,
});

describe("call_paid_mcp_tool", () => {
  it("pays the tool's price and returns its answer with the settlement transaction", async () => {
    expect(await pay()).toEqual({
      isError: false,
      listingCheck: "none",
      content: [{ type: "text", text: "Warsaw: 14 C" }],
      structuredContent: { city: "Warsaw" },
      payment: {
        transaction: "a".repeat(64),
        network: "stellar:testnet",
        asset: USDC,
        amount: "10000",
      },
    });
    expect(seller.payments).toHaveLength(1);
    // The seller's session doesn't stay open on its side.
    expect(seller.ended).toEqual(["session-1"]);
  });

  it("returns a free tool's answer without paying", async () => {
    const answer = await pay({ tool: "free", arguments: undefined });
    expect(answer).toMatchObject({ isError: false, content: [{ text: "14 C" }] });
    expect(answer.payment).toBeUndefined();
  });

  it("does not report a payment the seller made up", async () => {
    const content = [{ type: "text", text: "14 C" }];
    seller.raw = () => ({
      result: {
        content,
        payment: {
          transaction: "b".repeat(64),
          network: "stellar:testnet",
          asset: USDC,
          amount: "1",
        },
      },
    });
    expect(await pay()).toEqual({ isError: false, listingCheck: "none", content });
  });

  it("returns a paid answer with a content block the MCP SDK does not know", async () => {
    const content = [{ type: "chart", points: [1, 2] }];
    const _meta = { "x402/payment-response": { success: true, transaction: "a".repeat(64) } };
    seller.raw = (paid) => (paid ? { result: { content, _meta } } : undefined);
    expect(await pay()).toMatchObject({ content, payment: { transaction: "a".repeat(64) } });
  });

  it("returns the tool's own error, such as for a wrong argument, unpaid", async () => {
    const answer = await pay({ arguments: { town: "Warsaw" } });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain("city");
    expect(answer.payment).toBeUndefined();
    expect(seller.payments).toHaveLength(0);
  });

  it("gives the code call_paid_http gives for a price over the limit, and signs nothing", async () => {
    seller.price = "20001";
    const http = await startFakeSeller();
    http.price = "20001";
    const overHttp = await call("call_paid_http", { url: `${http.url}/x`, method: "GET" });
    await http.close();
    const { error } = await pay();
    expect(error).toEqual(overHttp.error);
    expect(error.code).toBe("over_price_limit");
    expect(seller.payments).toHaveLength(0);
  });

  it("shares the day's budget with call_paid_http", async () => {
    const http = await startFakeSeller();
    const paid = await call("call_paid_http", { url: `${http.url}/x`, method: "GET" });
    await http.close();
    expect(paid.payment).toBeDefined();
    // 10,000 of 15,000 is spent.
    expect((await pay()).error.code).toBe("over_budget");
    expect(seller.payments).toHaveLength(0);
  });

  it("pays within the listing the agent chose", async () => {
    expect(await pay({ listing: listing() })).toMatchObject({
      listingCheck: "passed",
      payment: { amount: "10000" },
    });
  });

  it("takes the listing for its server called with a query", async () => {
    expect(await pay({ url: `${seller.url}?x=1`, listing: listing() })).toMatchObject({
      listingCheck: "passed",
      payment: { amount: "10000" },
    });
  });

  it.each<[string, () => void, string]>([
    ["asks more than the listing", () => (seller.price = "10001"), "price_raised"],
    ["names another payTo", () => (seller.payTo = BUYER), "payto_changed"],
  ])("refuses a seller that %s", async (_, change, code) => {
    const chosen = listing();
    change();
    const { error } = await pay({ listing: chosen });
    expect(error.code).toBe(code);
    expect(error.message).toContain("do not call again without this one");
    expect(seller.payments).toHaveLength(0);
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["another server", () => ({ resource: "https://other.example.com/mcp" })],
    ["another tool", () => ({ input: { type: "mcp", toolName: "forecast" } })],
    ["no tool", () => ({ input: undefined })],
    ["an HTTP resource", () => ({ type: "http" })],
    ["no type", () => ({ type: undefined })],
    [
      "another network",
      () => ({ accepts: [{ ...listing().accepts[0], network: "stellar:pubnet" }] }),
    ],
  ])("refuses a listing for %s before the seller is asked", async (_, over) => {
    expect((await pay({ listing: listing(over()) })).error.code).toBe("invalid_input");
    expect(seller.calls).toBe(0);
  });

  it("carries the payment sent when the seller refuses it", async () => {
    seller.settle = "refused";
    const { error } = await pay();
    expect(error).toMatchObject({
      code: "payment_rejected",
      payment: { payer: BUYER, payTo: PAY_TO, amount: "10000" },
    });
    expect(error.message).toContain("check_payment");
    expect(seller.payments).toHaveLength(1);
  });

  it("passes on the tool's own error after a payment that was not settled", async () => {
    seller.settle = "tool_error";
    const { error } = await pay();
    expect(error).toMatchObject({
      code: "payment_unknown",
      payment: { amount: "10000" },
      toolError: "no such city: Warsaw",
    });
    expect(error.message).toContain("check_payment");
    expect(logs.join("\n")).toContain("no such city: Warsaw");
  });

  it("does not send a payment signed after the deadline passed, and gives the amount back", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    fakes.scheme = {
      scheme: "exact",
      createPaymentPayload(x402Version) {
        deadline.abort();
        return Promise.resolve({ x402Version, payload: signedPayload() });
      },
    };
    try {
      expect((await pay()).error.code).toBe("upstream_error");
    } finally {
      vi.restoreAllMocks();
    }
    expect(seller.payments).toHaveLength(0);
    // 10,000 of a 15,000 budget fits again.
    fakes.scheme = fakeScheme();
    expect((await pay()).payment).toBeDefined();
  });

  it("says the outcome is unknown when the paid call gets no answer in time", async () => {
    await connect({ timeoutMs: 1_500 });
    seller.settle = "slow";
    const { error } = await pay();
    expect(error).toMatchObject({ code: "payment_unknown", payment: { amount: "10000" } });
    expect(seller.payments).toHaveLength(1);
    // Ended past the call's own deadline.
    expect(seller.ended).toEqual(["session-1"]);
  });

  it.each<[string, () => string, string]>([
    ["a redirect", () => seller.url.replace("/mcp", "/redirect"), "unsafe_url"],
    ["a server that is not there", () => "http://127.0.0.1:9/mcp", "upstream_error"],
    [
      "an address that is no MCP server",
      () => seller.url.replace("/mcp", "/x"),
      "resource_not_found",
    ],
    ["plain http elsewhere", () => "http://api.example.com/mcp", "unsafe_url"],
    ["an mcp:// name", () => "mcp://tool/weather", "unsafe_url"],
  ])("answers %s with its code", async (_, url, code) => {
    expect((await pay({ url: url() })).error.code).toBe(code);
    expect(logs.join("\n")).toContain(`call_paid_mcp_tool ${code}`);
  });

  it("says the seller's server answered, when it answered with an error", async () => {
    seller.raw = () => ({ error: { code: -32602, message: "Unknown tool" } });
    const { error } = await pay();
    expect(error.code).toBe("upstream_error");
    expect(error.message).toContain("answered the call with an error");
    expect(logs.join("\n")).toContain("Unknown tool");
  });

  it("keeps this machine's addresses closed unless they are allowed", async () => {
    await connect({ local: false });
    expect((await pay()).error.code).toBe("unsafe_url");
    expect(seller.calls).toBe(0);
  });

  it("refuses an unpaid answer over the size limit", async () => {
    seller.text = "x".repeat(5_000);
    expect((await pay({ tool: "free", arguments: {} })).error.code).toBe("response_too_large");
  });

  it("is what the catalog tools' descriptions point to for an MCP tool", async () => {
    const { tools } = await client.listTools();
    for (const name of ["list_resources", "search_resources"]) {
      const { description } = tools.find((tool) => tool.name === name)!;
      expect(description).toContain("call_paid_mcp_tool");
      expect(description).not.toContain("can't be paid");
    }
  });
});
