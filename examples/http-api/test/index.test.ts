import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PAY_TO = "GAS7JQRKLXPO5L7OFYDEILAM6AZGPHFJKQ2UJV7TAT5BNXPCXX54L5IF";
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

let facilitator: Server;
let facilitatorUrl: string;
const sellers: ChildProcess[] = [];

/** Testnet USDC's asset contract instance, as the RPC holds it. */
const USDC_INSTANCE = xdr.LedgerEntryData.contractData(
  new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: new Address(USDC_TESTNET_ADDRESS).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        storage: [
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("METADATA"),
            val: nativeToScVal({
              decimal: 7,
              name: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
              symbol: "USDC",
            }),
          }),
        ],
      }),
    ),
  }),
).toXDR("base64");

/**
 * A Stellar RPC's `getLedgerEntries` over a ledger that holds USDC's contract and no account: the
 * seller's `payTo` does not exist there.
 */
function answerRpc(body: string): unknown {
  const { id, params } = JSON.parse(body) as { id: number; params: { keys: string[] } };
  const entries = params.keys
    .filter((key) => xdr.LedgerKey.fromXDR(key, "base64").type === "contractData")
    .map((key) => ({ key, xdr: USDC_INSTANCE, lastModifiedLedgerSeq: 1 }));
  return { jsonrpc: "2.0", id, result: { entries, latestLedger: 1 } };
}

beforeAll(async () => {
  // Answers `/supported` as in app.test.ts: all the seller needs to answer a 402. `/rpc` stands in
  // for the Stellar RPC the start checks `payTo`'s trustline on; `/hang` for one that takes the
  // request and never answers.
  facilitator = createServer((req, res) => {
    if (req.url === "/hang") return;
    if (req.url === "/rpc") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(answerRpc(body)));
      });
      return;
    }
    if (req.url !== "/supported") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        kinds: ["stellar:pubnet", "stellar:testnet"].map((network) => ({
          x402Version: 2,
          scheme: "exact",
          network,
          extra: { areFeesSponsored: true },
        })),
        extensions: [],
        signers: {},
      }),
    );
  });
  await new Promise<void>((resolve) => facilitator.listen(0, "127.0.0.1", resolve));
  facilitatorUrl = `http://127.0.0.1:${(facilitator.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const seller of sellers) {
    if (seller.exitCode !== null) continue;
    const exit = once(seller, "exit");
    seller.kill("SIGTERM");
    await exit;
  }
  facilitator.closeAllConnections();
  facilitator.close();
});

/**
 * Starts the seller with its trustline checked on `rpcPath`, on 127.0.0.1 unless `listenHost` says
 * otherwise (`null`: unset); resolves once it listens.
 */
async function startSeller(
  rpcPath: string,
  listenHost: string | null = "127.0.0.1",
  settings: Record<string, string> = {},
): Promise<{ host: string; port: string; warnings: string; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: PACKAGE,
    env: {
      PATH: process.env.PATH!,
      SELLER_ADDRESS: PAY_TO,
      PORT: "0",
      ...(listenHost !== null && { LISTEN_HOST: listenHost }),
      FACILITATOR_URL: facilitatorUrl,
      STELLAR_RPC_URL: `${facilitatorUrl}${rpcPath}`,
      ...settings,
    },
  });
  sellers.push(child);
  let warnings = "";
  let output = "";
  const [host, port] = await new Promise<[string, string]>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      // seller.ts reads the port the same way, slash included: stdout can arrive cut mid-number.
      const listening = /Paid weather API on http:\/\/(.+?):(\d+)\//.exec(output);
      if (listening) resolve([listening[1]!, listening[2]!]);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      warnings += chunk.toString();
    });
    child.on("exit", (code) => reject(new Error(`example seller exited ${code}: ${output}`)));
  });
  return { host, port, warnings, output };
}

describe("src/index.ts", () => {
  // The mcp-local e2e (apps/mcp-local/e2e/src/seller.ts) starts the seller on PORT=0 and
  // LISTEN_HOST=127.0.0.1 and reads the port from its start line; this test keeps that line usable.
  it("names the port it bound with PORT=0, and answers a 402 there", async () => {
    // No RPC answers there: the trustline can't be checked, and the seller starts anyway.
    const { host, port, warnings } = await startSeller("/no-rpc");
    expect(host).toBe("127.0.0.1");
    expect(port).not.toBe("0");
    expect(warnings).toContain("Could not check SELLER_ADDRESS's USDC trustline");
    const response = await fetch(`http://127.0.0.1:${port}/weather?city=Warsaw`);
    expect(response.status).toBe(402);
    // Starting through tsx takes seconds on a busy runner, as the facilitator's start tests allow.
  }, 20_000);

  it("starts with a warning when the RPC takes the request and never answers", async () => {
    // The check's 10 s limit cuts the one request it waits on, the contract's.
    const { port, warnings } = await startSeller("/hang");
    expect(warnings).toMatch(
      /Could not check SELLER_ADDRESS's USDC trustline \(the RPC didn't answer: .*timeout/,
    );
    const response = await fetch(`http://127.0.0.1:${port}/weather?city=Warsaw`);
    expect(response.status).toBe(402);
  }, 30_000);

  it("listens on LISTEN_HOST alone, so no one else takes its port (0181)", async () => {
    const { port } = await startSeller("/no-rpc");
    // On every interface, macOS lets another process bind 127.0.0.1 on the same port and hands it
    // the client's connections (0175). Linux refuses this bind beside one on every interface too.
    const other = createServer().listen(Number(port), "127.0.0.1");
    const [result] = await Promise.race([
      once(other, "error").then(([e]) => [(e as NodeJS.ErrnoException).code]),
      once(other, "listening").then(() => ["listening"]),
    ]);
    await new Promise((resolve) => other.close(resolve));
    expect(result).toBe("EADDRINUSE");
    // Both systems: a listener on every interface would answer on ::1.
    await expect(fetch(`http://[::1]:${port}/weather?city=Warsaw`)).rejects.toThrow();
  }, 20_000);

  it("listens on every interface with LISTEN_HOST unset (0181)", async () => {
    // Nothing connects: the port is on every interface, where 0175's hijack can reach it.
    const { host } = await startSeller("/no-rpc", null);
    expect(host).toBe("localhost");
  }, 20_000);

  // Mainnet's RPC is https only, so no stand-in answers: the trustline can't be checked here.
  const MAINNET = {
    STELLAR_NETWORK: "stellar:pubnet",
    X402_API_KEY: "x402_key",
    STELLAR_RPC_URL: "https://127.0.0.1:1",
  };

  it("sells on mainnet from settings alone, and says so", async () => {
    const { port, output } = await startSeller("/no-rpc", "127.0.0.1", MAINNET);
    expect(output).toContain(`paying ${PAY_TO} in mainnet USDC`);
    const response = await fetch(`http://127.0.0.1:${port}/weather?city=Warsaw`);
    const { accepts } = decodePaymentRequiredHeader(response.headers.get("payment-required")!);
    expect(accepts.map((offer) => offer.network)).toEqual(["stellar:pubnet"]);
  }, 20_000);

  it("a buyer on testnet pays nothing to a seller on mainnet", async () => {
    const { port } = await startSeller("/no-rpc", "127.0.0.1", MAINNET);
    const buyer = spawn(process.execPath, ["--import", "tsx", "src/buy.ts"], {
      cwd: PACKAGE,
      env: {
        PATH: process.env.PATH!,
        BUYER_SECRET: Keypair.random().secret(),
        SELLER_URL: `http://127.0.0.1:${port}/weather?city=Warsaw`,
      },
    });
    let output = "";
    buyer.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    buyer.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const [code] = (await once(buyer, "close")) as [number];
    expect(code).toBe(1);
    expect(output).toContain("nothing paid");
    expect(output).toContain("unsupported_payment");
  }, 20_000);

  it("stops before listening when SELLER_ADDRESS can't receive USDC", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: PACKAGE,
      env: {
        PATH: process.env.PATH!,
        SELLER_ADDRESS: PAY_TO,
        PORT: "0",
        FACILITATOR_URL: facilitatorUrl,
        STELLAR_RPC_URL: `${facilitatorUrl}/rpc`,
      },
    });
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const [code] = (await once(child, "exit")) as [number];
    expect(code).toBe(1);
    expect(output).toContain(
      `SELLER_ADDRESS ${PAY_TO} can't receive testnet USDC (the account does not exist)`,
    );
    expect(output).not.toContain("Paid weather API on");
  }, 20_000);
});
