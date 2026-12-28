import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { rpcServer } from "../src/index.js";

let server: Server | undefined;
afterEach(() => server?.close());

/** An RPC that answers every call with `reply`, and the methods it was asked for. */
async function rpcAnswering(reply: object) {
  const methods: string[] = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      methods.push(method);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { rpc: rpcServer(`http://127.0.0.1:${port}`), methods };
}

it("reads the latest ledger and its close time from getHealth alone", async () => {
  // A mainnet RPC's answer, 2026-12-28.
  const { rpc, methods } = await rpcAnswering({
    result: {
      status: "healthy",
      latestLedger: 66232191,
      latestLedgerCloseTime: "1798452439",
      oldestLedger: 66111232,
      oldestLedgerCloseTime: "1797847545",
      ledgerRetentionWindow: 120960,
    },
  });
  expect(await rpc.getLatestLedger()).toEqual({ sequence: 66232191, closeTime: "1798452439" });
  expect(methods).toEqual(["getHealth"]);
});

it("fails the read when the RPC says it is behind the network", async () => {
  const error = {
    code: -32603,
    message: "latency (40s) since last known ledger closed is too high",
  };
  const { rpc } = await rpcAnswering({ error });
  await expect(rpc.getLatestLedger()).rejects.toEqual(error);
});
