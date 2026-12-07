import { Contract } from "@stellar/stellar-sdk";
import { describe, expect, test, vi } from "vitest";
import {
  METRIC,
  NAMESPACE,
  SELLERS_ENV,
  UNIT,
  instanceKey,
  readSeller,
  runSellers,
  sellersFromEnv,
} from "../lambdas/sellers-probe/probe.mjs";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const PAY_TO = "GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN";
const OTHER = "GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFVC";
const URL_PRICE = "https://prices-api.sorobanscan.com/x402/v1/assets/native/price";
const TEMPLATE = "https://prices-api.sorobanscan.com/x402/v1/assets/:/price";

const PRICES = { name: "prices", url: URL_PRICE, payTo: PAY_TO };
const SELLERS = {
  network: "stellar:testnet",
  catalogUrl: "https://x402-facilitator.sorobanscan.com",
  horizonUrl: "https://horizon-testnet.stellar.org",
  rpcUrl: "https://soroban-testnet.stellar.org",
  asset: { contract: USDC, code: "USDC", issuer: ISSUER },
  targets: [PRICES],
};

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
const offer = (over: Record<string, unknown> = {}) => ({
  scheme: "exact",
  network: "stellar:testnet",
  amount: "10000",
  asset: USDC,
  payTo: PAY_TO,
  ...over,
});
const required = (accepts: unknown[]) =>
  Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString("base64");
const paymentRequired = (accepts: unknown[] = [offer()]) =>
  new Response('{"error":"Payment required"}', {
    status: 402,
    headers: { "payment-required": required(accepts) },
  });
const item = (over: Record<string, unknown> = {}) => ({
  type: "http",
  resource: TEMPLATE,
  accepts: [offer()],
  extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
  ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const account = (balances: unknown[]) => json({ id: PAY_TO, balances });
const TRUSTLINE = {
  asset_type: "credit_alphanum4",
  asset_code: "USDC",
  asset_issuer: ISSUER,
  balance: "0.0450000",
  is_authorized: true,
};

const rpc = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });
const INSTANCE = { key: "AAAABg==", xdr: "AAAABg==", lastModifiedLedgerSeq: 1 };

/** A world where the seller is payable; each test breaks one answer. */
function world(
  over: { seller?: Response; catalog?: Response; horizon?: Response; rpc?: Response } = {},
) {
  const calls: string[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push(url);
    if (url === "https://soroban-testnet.stellar.org") {
      const body = JSON.parse(String(init.body)) as { method: string; params: { keys: string[] } };
      if (body.method !== "getLedgerEntries" || body.params.keys[0] !== instanceKey(USDC))
        throw new Error(`unexpected RPC call: ${String(init.body)}`);
      return over.rpc ?? rpc({ entries: [INSTANCE], latestLedger: 2 });
    }
    if (url === URL_PRICE) return over.seller ?? paymentRequired();
    if (url.startsWith("https://x402-facilitator.sorobanscan.com/discovery/resources?"))
      return over.catalog ?? json({ items: [item()] });
    if (url === `https://horizon-testnet.stellar.org/accounts/${PAY_TO}`)
      return over.horizon ?? account([TRUSTLINE, { asset_type: "native", balance: "9999" }]);
    throw new Error(`unexpected request: ${url}`);
  };
  return { fetch, calls };
}
const read = (over: Parameters<typeof world>[0] = {}) =>
  readSeller({ target: PRICES, sellers: SELLERS, fetch: world(over).fetch });

describe("readSeller", () => {
  test("passes a seller whose 402, listing and payTo account agree", async () => {
    const { fetch, calls } = world();
    expect(await readSeller({ target: PRICES, sellers: SELLERS, fetch })).toEqual({
      ok: true,
      reason: "payable",
    });
    expect(calls[1]).toBe(
      "https://x402-facilitator.sorobanscan.com/discovery/resources" +
        `?type=http&network=stellar%3Atestnet&payTo=${PAY_TO}&limit=100`,
    );
  });

  test.each<[string, Response, RegExp]>([
    ["a 200 without payment", json({ price: "0.27" }), /seller: status 200/],
    ["a 503", json({}, 503), /seller: status 503/],
    ["a redirect", new Response("", { status: 302 }), /seller: status 302/],
    ["a 402 with no header", new Response("{}", { status: 402 }), /no PAYMENT-REQUIRED header/],
    [
      "a header that isn't base64 JSON",
      new Response("", { status: 402, headers: { "payment-required": "%%%" } }),
      /PAYMENT-REQUIRED does not decode/,
    ],
    [
      "a header without offers",
      new Response("", { status: 402, headers: { "payment-required": required([]) } }),
      /no exact offer in USDC on stellar:testnet/,
    ],
    ["only pubnet", paymentRequired([offer({ network: "stellar:pubnet" })]), /no exact offer/],
    ["only upto", paymentRequired([offer({ scheme: "upto" })]), /no exact offer/],
    ["another asset", paymentRequired([offer({ asset: "CAAA" })]), /no exact offer/],
    ["another payTo", paymentRequired([offer({ payTo: OTHER })]), /402 names payTo GAE63ENK/],
    ["an amount that isn't a number", paymentRequired([offer({ amount: "0.001" })]), /amount/],
  ])("fails on %s", async (_, seller, reason) => {
    const reading = await read({ seller });
    expect(reading.ok).toBe(false);
    expect(reading.reason).toMatch(reason);
  });

  test.each<[string, Response, RegExp]>([
    ["a catalog that answers 500", json({}, 500), /catalog: status 500/],
    ["a page without items", json({ resources: [] }), /catalog: no items/],
    ["no listing for the payTo", json({ items: [] }), /catalog: not listed/],
    [
      "a listing of another route",
      json({ items: [item({ resource: TEMPLATE.replace("price", "ohlcv") })] }),
      /not listed/,
    ],
    [
      "a template with more segments",
      json({ items: [item({ resource: `${TEMPLATE}/:` })] }),
      /not listed/,
    ],
    [
      "a listing on another host",
      json({ items: [item({ resource: TEMPLATE.replace("prices-api", "evil") })] }),
      /not listed/,
    ],
    [
      "a listing for POST",
      json({ items: [item({ extensions: { bazaar: { info: { input: { method: "POST" } } } } })] }),
      /not listed/,
    ],
    ["a listing without a method", json({ items: [item({ extensions: {} })] }), /not listed/],
    ["an MCP listing", json({ items: [item({ type: "mcp" })] }), /not listed/],
    [
      "a listing that offers another asset",
      json({ items: [item({ accepts: [offer({ asset: "CAAA" })] })] }),
      /lists no exact offer/,
    ],
    [
      "a listing whose offer names another payTo",
      json({ items: [item({ accepts: [offer({ payTo: OTHER })] })] }),
      /lists no exact offer in USDC to GCH5WHIR/,
    ],
    [
      "a listing below the 402's price",
      json({ items: [item({ accepts: [offer({ amount: "9999" })] })] }),
      /lists 9999, the 402 asks 10000/,
    ],
  ])("fails on %s", async (_, catalog, reason) => {
    const reading = await read({ catalog });
    expect(reading.ok).toBe(false);
    expect(reading.reason).toMatch(reason);
  });

  test("passes a 402 below the listed price, and the listing as a concrete URL", async () => {
    const catalog = json({
      items: [item({ resource: URL_PRICE, accepts: [offer({ amount: "20000" })] })],
    });
    expect((await read({ catalog })).ok).toBe(true);
  });

  test.each<[string, Response, RegExp]>([
    [
      "a payTo account that is gone",
      json({ status: 404 }, 404),
      /payTo account does not exist.*testnet reset/,
    ],
    ["an account without the trustline", account([{ asset_type: "native" }]), /no USDC trustline/],
    [
      "a trustline to another issuer",
      account([{ ...TRUSTLINE, asset_issuer: OTHER }]),
      /no USDC trustline/,
    ],
    [
      "a trustline that is not authorized",
      account([{ ...TRUSTLINE, is_authorized: false }]),
      /not authorized/,
    ],
    ["Horizon down", json({}, 503), /horizon: status 503/],
    ["an answer without balances", json({}), /no USDC trustline/],
  ])("fails on %s", async (_, horizon, reason) => {
    const reading = await read({ horizon });
    expect(reading.ok).toBe(false);
    expect(reading.reason).toMatch(reason);
  });

  test.each<[string, Response, RegExp]>([
    [
      "a contract that is gone",
      rpc({ entries: [], latestLedger: 2 }),
      /contract: USDC's contract C\S+ does not exist.*testnet reset/,
    ],
    ["RPC down", json({}, 503), /contract: status 503/],
    [
      "an RPC error",
      json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "invalid key" } }),
      /contract: error "invalid key"/,
    ],
    ["an answer without entries", rpc({}), /contract: no entries/],
  ])("fails on %s", async (_, answer, reason) => {
    const reading = await read({ rpc: answer });
    expect(reading.ok).toBe(false);
    expect(reading.reason).toMatch(reason);
  });

  test("asks RPC for the contract's instance as the Stellar SDK names it", () => {
    expect(instanceKey(USDC)).toBe(new Contract(USDC).getFootprint().toXDR("base64"));
    expect(() => instanceKey("not-an-address")).toThrow(/not a contract address/);
    expect(() => instanceKey(PAY_TO.slice(0, 20))).toThrow(/not a contract address/);
  });

  test("reads a thrown request as a failure, naming the step", async () => {
    const fetch: Fetch = async (url) => {
      if (url === URL_PRICE) return paymentRequired();
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect(await readSeller({ target: PRICES, sellers: SELLERS, fetch })).toEqual({
      ok: false,
      reason: "catalog: TimeoutError: The operation was aborted due to timeout",
    });
  });

  test("asks without a payment, follows no redirect and gives up in time", async () => {
    const inits: RequestInit[] = [];
    const { fetch } = world();
    await readSeller({
      target: PRICES,
      sellers: SELLERS,
      fetch: (url, init) => (inits.push(init), fetch(url, init)),
    });
    expect(inits).toHaveLength(4);
    for (const init of inits) {
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(init.headers).toLowerCase()).not.toContain("payment");
    }
  });
});

type Point = { Namespace: string; MetricData: { MetricName: string; Value: 0 | 1 }[] };

describe("runSellers", () => {
  const second = {
    name: "sorobanscan",
    url: "https://api-testnet.sorobanscan.com/x",
    payTo: OTHER,
  };
  const at = new Date("2026-11-30T12:00:00Z");

  test("publishes 1 when every seller is payable, stamped at the run's start", async () => {
    const publish = vi.fn<(input: Point) => Promise<undefined>>(async () => undefined);
    const log = vi.fn<(line: Record<string, unknown>) => void>();
    const result = await runSellers({
      sellers: SELLERS,
      fetch: world().fetch,
      publish,
      log,
      now: () => at,
    });
    expect(result.ready).toBe(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      Namespace: NAMESPACE,
      MetricData: [{ MetricName: METRIC, Value: 1, Unit: UNIT, Timestamp: at }],
    });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      msg: "sellers_probe",
      seller: "prices",
      url: URL_PRICE,
      ok: true,
      reason: "payable",
    });
  });

  test("publishes 0 when one of two fails, and logs each with its reason", async () => {
    const publish = vi.fn<(input: Point) => Promise<undefined>>(async () => undefined);
    const log = vi.fn<(line: Record<string, unknown>) => void>();
    const { fetch } = world();
    const result = await runSellers({
      sellers: { ...SELLERS, targets: [PRICES, second] },
      fetch: async (url, init) => (url === second.url ? json({}, 500) : fetch(url, init)),
      publish,
      log,
      now: () => at,
    });
    expect(result.ready).toBe(0);
    expect(publish.mock.calls[0]?.[0].MetricData[0]?.Value).toBe(0);
    expect(log.mock.calls.map(([line]) => [line["seller"], line["ok"], line["reason"]])).toEqual([
      ["prices", true, "payable"],
      ["sorobanscan", false, "seller: status 500"],
    ]);
  });

  test("fails the run when the point can't be published", async () => {
    await expect(
      runSellers({
        sellers: SELLERS,
        fetch: world().fetch,
        publish: async () => {
          throw new Error("AccessDenied");
        },
        log: () => undefined,
      }),
    ).rejects.toThrow("AccessDenied");
  });
});

describe("sellersFromEnv", () => {
  const env = (value: unknown) => ({ [SELLERS_ENV]: JSON.stringify(value) });

  test("reads back what the stack writes", () => {
    expect(sellersFromEnv(env(SELLERS))).toEqual(SELLERS);
  });

  test.each<[string, Record<string, string | undefined>, RegExp]>([
    ["no variable", {}, /SELLERS is not set/],
    ["not JSON", { [SELLERS_ENV]: "{" }, /JSON/],
    ["no targets", env({ ...SELLERS, targets: [] }), /targets/],
    [
      "a target without a payTo",
      env({ ...SELLERS, targets: [{ name: "a", url: URL_PRICE }] }),
      /payTo/,
    ],
    ["an http catalog", env({ ...SELLERS, catalogUrl: "http://catalog" }), /catalogUrl/],
    ["no RPC", env({ ...SELLERS, rpcUrl: undefined }), /rpcUrl/],
    ["an http seller", env({ ...SELLERS, targets: [{ ...PRICES, url: "http://x/y" }] }), /url/],
    [
      "no asset issuer",
      env({ ...SELLERS, asset: { contract: USDC, code: "USDC" } }),
      /asset\.issuer/,
    ],
    ["no network", env({ ...SELLERS, network: undefined }), /network/],
  ])("refuses %s", (_, vars, message) => {
    expect(() => sellersFromEnv(vars)).toThrow(message);
  });
});
