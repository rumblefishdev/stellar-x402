import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Networks } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rpcEndpointName } from "../src/logger.js";
import { checkRpcNetworks } from "../src/settlement/network-check.js";
import { rpcStub } from "./rpc-stub.js";

describe("checkRpcNetworks", () => {
  let testnet: Awaited<ReturnType<typeof rpcStub>>;
  let pubnet: Awaited<ReturnType<typeof rpcStub>>;
  beforeAll(async () => {
    testnet = await rpcStub({});
    pubnet = await rpcStub({}, Networks.PUBLIC);
  });
  afterAll(async () => {
    await testnet.close();
    await pubnet.close();
  });

  it("passes when every entry serves the network", async () => {
    await expect(checkRpcNetworks([testnet.url, testnet.url], Networks.TESTNET)).resolves.toEqual(
      [],
    );
  });

  it("passes when one entry answers, and returns the silent ones by name", async () => {
    const dead = await rpcStub({});
    await dead.close();
    const unanswered = await checkRpcNetworks([dead.url, testnet.url], Networks.TESTNET);
    expect(unanswered).toEqual([
      { rpc: rpcEndpointName(dead.url, 0), error: expect.any(Error) as Error },
    ]);
  });

  it.each(["{}", "<html>maintenance</html>", "", '{"jsonrpc":"2.0","id":1,"result":{}}'])(
    "counts an answer without a network as silent: %j",
    async (body) => {
      const broken = await answering(body);
      try {
        const unanswered = await checkRpcNetworks([broken.url, testnet.url], Networks.TESTNET);
        expect(unanswered.map(({ rpc }) => rpc)).toEqual([rpcEndpointName(broken.url, 0)]);
      } finally {
        broken.close();
      }
    },
  );

  it("fails when no entry answers, and names each", async () => {
    const dead = await rpcStub({});
    await dead.close();
    const error = await checkRpcNetworks([dead.url, dead.url], Networks.TESTNET).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toContain(`${rpcEndpointName(dead.url, 0)}: `);
    expect((error as Error).message).toContain(`${rpcEndpointName(dead.url, 1)}: `);
  });

  it("fails on another network's entry while a second entry is silent", async () => {
    const dead = await rpcStub({});
    await dead.close();
    await expect(
      checkRpcNetworks([testnet.url, dead.url, pubnet.url], Networks.TESTNET),
    ).rejects.toThrow(`${rpcEndpointName(pubnet.url, 2)}: serves "${Networks.PUBLIC}"`);
  });

  it("names the entry that serves another network, and only that one", async () => {
    const error = await checkRpcNetworks([testnet.url, pubnet.url], Networks.TESTNET).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toContain(
      `${rpcEndpointName(pubnet.url, 1)}: serves "${Networks.PUBLIC}"`,
    );
    expect((error as Error).message).not.toContain(rpcEndpointName(testnet.url, 0));
  });

  it("names a JSON-RPC error answer by its code and message", async () => {
    const error = { code: -32601, message: "method not found" };
    const broken = await answering(JSON.stringify({ jsonrpc: "2.0", id: 1, error }));
    try {
      await expect(checkRpcNetworks([broken.url], Networks.TESTNET)).rejects.toThrow(
        `${rpcEndpointName(broken.url, 0)}: {"code":-32601,"message":"method not found"}`,
      );
    } finally {
      broken.close();
    }
  });
});

/** A server that answers every request with `body`. */
async function answering(body: string) {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => server.close() };
}
