import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFacilitator } from "../src/facilitator.js";

const servers: http.Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close().closeAllConnections();
});

interface Answer {
  status?: number;
  body: unknown;
}

/** A facilitator answering `/supported` and `/health`; a string body is sent as it is. */
async function startFake(supported: Answer, health: Answer): Promise<string> {
  const server = http.createServer((req, res) => {
    const answers: Record<string, Answer> = { "/supported": supported, "/health": health };
    const { status = 200, body } = answers[req.url!] ?? { status: 404, body: "not found" };
    res.writeHead(status);
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const single = { body: { signers: { "stellar:*": ["GTESTNET"] } } };

describe("readFacilitator", () => {
  // The gate pays on testnet, so behind a router it reads testnet's part, whatever is on top.
  it.each([200, 503])(
    "reads testnet's signers and commit behind a router whose default is pubnet, /health %i",
    async (status) => {
      const url = await startFake(
        { body: { signers: { "stellar:testnet": ["GTESTNET"], "stellar:pubnet": ["GPUBNET"] } } },
        {
          status,
          body: {
            ready: status === 200,
            network: "stellar:pubnet",
            commit: "c0de9b",
            networks: {
              "stellar:testnet": { ready: true, commit: "c0de7e" },
              "stellar:pubnet": { ready: status === 200, commit: "c0de9b" },
            },
          },
        },
      );
      expect(await readFacilitator(url)).toEqual({ signers: ["GTESTNET"], commit: "c0de7e" });
    },
  );

  it("has no commit, never the default network's, when testnet's names none behind a router", async () => {
    const url = await startFake(
      { body: { signers: { "stellar:testnet": ["GTESTNET"], "stellar:pubnet": ["GPUBNET"] } } },
      {
        body: {
          network: "stellar:pubnet",
          commit: "c0de9b",
          networks: {
            "stellar:testnet": { ready: false, error: "unreachable" },
            "stellar:pubnet": { ready: true, commit: "c0de9b" },
          },
        },
      },
    );
    expect(await readFacilitator(url)).toEqual({ signers: ["GTESTNET"], commit: null });
  });

  it("reads a single facilitator's signers and commit", async () => {
    const url = await startFake(single, { body: { ready: true, commit: "c0de7e" } });
    expect(await readFacilitator(url)).toEqual({ signers: ["GTESTNET"], commit: "c0de7e" });
  });

  it.each<[string, Answer]>([
    ["names no commit", { body: { ready: true } }],
    ["isn't JSON", { body: "<html>ok</html>" }],
    ["doesn't exist", { status: 404, body: "not found" }],
  ])("has no commit when /health %s", async (_name, health) => {
    const url = await startFake(single, health);
    expect(await readFacilitator(url)).toEqual({ signers: ["GTESTNET"], commit: null });
  });

  it("says why there is no commit when /health isn't JSON", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = await startFake(single, { status: 502, body: "<html>Bad gateway</html>" });
    await readFacilitator(url);
    expect(warn).toHaveBeenCalledWith(
      `GET ${url}/health answered 502, not JSON: no commit recorded`,
    );
    warn.mockRestore();
  });

  it("rejects a /supported that isn't OK, naming the status", async () => {
    const url = await startFake(
      { status: 503, body: { error: "facilitator_unavailable" } },
      { body: {} },
    );
    await expect(readFacilitator(url)).rejects.toThrow("503");
  });

  it.each([{}, { "eip155:*": ["0xabc"] }])(
    "rejects a /supported with no Stellar signer: %j",
    async (signers) => {
      const url = await startFake({ body: { signers } }, { body: {} });
      await expect(readFacilitator(url)).rejects.toThrow(/\bno\b.*signer/i);
    },
  );
});
