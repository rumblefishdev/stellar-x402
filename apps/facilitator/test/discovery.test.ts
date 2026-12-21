import { Keypair } from "@stellar/stellar-sdk";
import { CATALOG_KEY_VERSION } from "@stellar-x402/bazaar";
import { STELLAR_NETWORKS, type StellarNetwork } from "@stellar-x402/config";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { withBazaar, type DiscoveryResourcesResponse } from "@x402/extensions/bazaar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { DISCOVERY_LIMIT, parseDiscoveryQuery } from "../src/http/discovery.js";
import { supportedResponse } from "../src/http/supported.js";
import { jsonLogger } from "../src/logger.js";
import { start, type Started } from "../src/start.js";
import { memoryMetrics } from "../src/metrics.js";
import type { Stores } from "../src/ports/index.js";
import type { Settle } from "../src/settlement/settle.js";
import type { Verify } from "../src/settlement/verify.js";
import { testDatabase } from "./database.js";
import { signerEnv } from "./fake-openbao.js";
import { noSearchModel } from "./vectors.js";

/** The network `parseConfig` defaults to: the one the route below settles on. */
const SERVED = STELLAR_NETWORKS.testnet;
/** The catalog holds both networks (0155), so it lists this one too, though nothing settles on it. */
const OTHER = STELLAR_NETWORKS.pubnet;

describe("parseDiscoveryQuery", () => {
  it.each([
    ["no params", {}, { kind: "query", limit: 20, offset: 0 }],
    ["limit=0, for the total alone", { limit: "0" }, { kind: "query", limit: 0 }],
    [
      "empty values, as absent",
      { type: "", payTo: "", network: "", limit: "", offset: "" },
      { kind: "query", query: { limit: 20, offset: 0 }, ignored: [] },
    ],
    ["limit and offset", { limit: "5", offset: "10" }, { kind: "query", limit: 5, offset: 10 }],
    ["a limit above the max, clamped", { limit: "101" }, { kind: "query", limit: 100 }],
    ["a limit of ten digits, clamped", { limit: "10000000000" }, { kind: "query", limit: 100 }],
    ["a limit of 256 digits, clamped", { limit: "9".repeat(256) }, { kind: "query", limit: 100 }],
    ["an offset past 100 000 entries", { offset: "100000" }, { kind: "query", offset: 100_000 }],
    ["the deepest offset, 1,000,000", { offset: "1000000" }, { kind: "query", offset: 1_000_000 }],
    [
      "another CAIP-2 network, as a filter that matches nothing",
      { network: "eip155:8453" },
      { kind: "query", query: { network: "eip155:8453", limit: 20, offset: 0 } },
    ],
    [
      "the other Stellar network, as a filter",
      { network: OTHER },
      { kind: "query", query: { network: OTHER, limit: 20, offset: 0 } },
    ],
    [
      "the network we settle on, as a filter",
      { network: SERVED },
      { kind: "query", query: { network: SERVED, limit: 20, offset: 0 } },
    ],
    [
      "a scheme, as a filter",
      { scheme: "exact" },
      { kind: "query", query: { scheme: "exact", limit: 20, offset: 0 } },
    ],
    [
      "another scheme, as a filter the store answers",
      { scheme: "deferred" },
      { kind: "query", query: { scheme: "deferred", limit: 20, offset: 0 } },
    ],
    [
      "the extension every entry has, as no filter",
      { extensions: "bazaar" },
      { kind: "query", query: { limit: 20, offset: 0 } },
    ],
    ["an extension we never catalog", { extensions: "sign-in-with-x" }, { kind: "empty" }],
    ["an unknown param", { foo: "1" }, { kind: "query", ignored: ["foo"] }],
    ["an unknown param in brackets", { "foo[]": "1" }, { kind: "query", ignored: ["foo[]"] }],
    ["a name a separator away", { pay_to: "GB" }, { kind: "query", ignored: ["pay_to"] }],
    ["a name a letter away", { types: "http" }, { kind: "query", ignored: ["types"] }],
  ])("accepts %s", (_name, raw, expected) => {
    expect(parseDiscoveryQuery(raw)).toMatchObject(expected);
  });

  it.each([
    ["a negative limit", { limit: "-1" }, "limit"],
    ["a non-numeric limit", { limit: "abc" }, "limit"],
    ["a fractional limit", { limit: "1.5" }, "limit"],
    ["an exponent", { limit: "1e3" }, "limit"],
    ["hex", { limit: "0x10" }, "limit"],
    ["a limit over 256 characters", { limit: "9".repeat(257) }, "limit"],
    ["a negative offset", { offset: "-1" }, "offset"],
    ["an offset past the cap of 1,000,000", { offset: "1000001" }, "offset"],
    ["a repeated param", { type: ["mcp", "http"] }, "type"],
    ["a known param in brackets", { "type[]": "http" }, "type[]"],
    ["an indexed known param", { "payTo[0]": "GB" }, "payTo[0]"],
    ["a known param in brackets, empty", { "type[]": "" }, "type[]"],
    ["a known param in another case", { payto: "GB" }, "payto"],
    ["a known param in capitals", { PAYTO: "GB" }, "PAYTO"],
    ["a known param capitalized", { Type: "http" }, "Type"],
    ["a known param with a trailing space", { "type ": "http" }, "type "],
    ["a known param with a leading space", { " type": "http" }, " type"],
    ["a known param capitalized, in brackets", { "Type[]": "http" }, "Type[]"],
    [
      "a long name in brackets, capped",
      { [`type[${"x".repeat(100)}]`]: "1" },
      `type[${"x".repeat(59)}`,
    ],
    ["a NUL", { payTo: "G\u0000B" }, "payTo"],
    ["a control character", { type: "http\n" }, "type"],
    ["a value over 256 characters", { extensions: "x".repeat(257) }, "extensions"],
    ["a network that isn't CAIP-2", { network: "pubnet" }, "network"],
  ])("refuses %s, naming the param", (_name, raw, param) => {
    expect(parseDiscoveryQuery(raw)).toEqual({ kind: "invalid", param });
  });

  it("hands the store only the filters that narrow the catalog, typed", () => {
    const parsed = parseDiscoveryQuery({
      type: "http",
      payTo: "GB",
      network: SERVED,
      extensions: "bazaar",
      scheme: "exact",
      foo: "1",
    });
    expect(parsed).toEqual({
      kind: "query",
      query: {
        type: "http",
        payTo: "GB",
        network: SERVED,
        scheme: "exact",
        limit: DISCOVERY_LIMIT.default,
        offset: 0,
      },
      limit: DISCOVERY_LIMIT.default,
      offset: 0,
      ignored: ["foo"],
    });
  });
});

const N = 30;
/** Entries on the other network, after the first N. */
const M = 4;

/**
 * Entry i, on the network we settle on for i < N and on the other one after, with
 * `extensions.bazaar`, as the cataloger writes them: mcp when i % 4 is 0, payTo GB when odd. The
 * last one offers `upto` too.
 */
async function seed(stores: Stores) {
  for (let i = 0; i < N + M; i++) {
    const network = i < N ? SERVED : OTHER;
    const payTo = i % 2 ? "GB" : "GA";
    const resourceUrl = `https://seller.example.com/${i}`;
    await stores.catalog.upsert({
      keyVersion: CATALOG_KEY_VERSION,
      ledger: 1,
      checkedAt: 1,
      key: { network, payTo, method: "GET", resourceUrl },
      resource: {
        resource: resourceUrl,
        type: i % 4 === 0 ? "mcp" : "http",
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network,
            asset: "CASSET",
            amount: "1",
            payTo,
            maxTimeoutSeconds: 60,
            extra: {},
          },
          ...(i === N + M - 1 ? [uptoOffer(network, payTo)] : []),
        ],
        lastUpdated: "2026-10-20T00:00:00.000Z",
        extensions: { bazaar: { info: { input: { type: "http" } } } },
      },
    });
  }
}

function uptoOffer(network: StellarNetwork, payTo: string) {
  return {
    scheme: "upto",
    network,
    asset: "CASSET",
    amount: "500",
    payTo,
    maxTimeoutSeconds: 60,
    extra: {},
  };
}

const matching = (match: (i: number) => boolean) =>
  Array.from({ length: N + M }, (_, i) => i).filter(match).length;

describe("GET /discovery/resources", () => {
  const db = testDatabase();
  const lines: string[] = [];
  const metrics = memoryMetrics();
  let stores: Stores;
  let app: Started;
  let url: string;

  beforeAll(async () => {
    const env = {
      ...signerEnv(Keypair.random().publicKey()),
      DATABASE_URL: db.urlFor(db.schema),
      CHANNELS: Keypair.random().publicKey(),
      CLIENT_IP: "socket",
      RPC_URLS: "http://127.0.0.1:9",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      // Every case calls from one address; rate-limit.test.ts covers the route's limit.
      RATE_LIMIT_DISCOVERY: "1000000",
    };
    const config = { ...parseConfig(env), port: 0, host: "127.0.0.1" };
    const logger = jsonLogger("debug", (line) => lines.push(line));
    stores = db.stores();
    await seed(stores);
    app = await start({
      config,
      embedder: noSearchModel,
      logger,
      metrics,
      stores,
      verify: vi.fn<Verify>(),
      settle: vi.fn<Settle>(),
      extensionResponses: () => undefined,
      supported: supportedResponse(config.network, Keypair.random().publicKey()),
    });
    url = `http://127.0.0.1:${app.port}`;
  });
  afterAll(() => app.close());
  beforeEach(() => {
    lines.length = 0;
  });

  const list = async (query = "") => {
    const response = await fetch(`${url}/discovery/resources${query ? `?${query}` : ""}`, {
      headers: { origin: "https://other.example" },
    });
    return { response, body: (await response.json()) as DiscoveryResourcesResponse };
  };

  it("answers with upstream's list types, the default page and no CORS headers", async () => {
    const { response, body } = await list();
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(body.x402Version).toBe(2);
    expect(body.pagination).toEqual({ limit: DISCOVERY_LIMIT.default, offset: 0, total: N + M });
    expect(body.items).toHaveLength(DISCOVERY_LIMIT.default);
    expect(body.items[0]).toMatchObject({
      resource: "https://seller.example.com/0",
      accepts: [{ scheme: "exact" }],
      extensions: { bazaar: { info: { input: { type: "http" } } } },
      lastUpdated: "2026-10-20T00:00:00.000Z",
    });
  });

  it.each([
    ["type=mcp", matching((i) => i % 4 === 0)],
    ["payTo=GB", matching((i) => i % 2 === 1)],
    [`network=${SERVED}`, N],
    [`network=${OTHER}`, M],
    ["extensions=bazaar", N + M],
    [
      `type=mcp&payTo=GA&network=${SERVED}&extensions=bazaar`,
      matching((i) => i < N && i % 4 === 0 && i % 2 === 0),
    ],
    ["extensions=sign-in-with-x", 0],
    ["scheme=exact", N + M],
    ["scheme=upto", 1],
    [`scheme=upto&network=${SERVED}`, 0],
    ["scheme=deferred", 0],
    ["network=eip155:8453", 0],
  ])("filters on %s", async (query, total) => {
    const { response, body } = await list(`${query}&limit=100`);
    expect(response.status).toBe(200);
    expect(body.pagination.total).toBe(total);
    expect(body.items).toHaveLength(total);
  });

  it("pages in a stable order, and keeps the total past the end", async () => {
    const first = await list("limit=7");
    const second = await list("limit=7&offset=7");
    const urls = [...first.body.items, ...second.body.items].map((item) => item.resource);
    expect(urls).toEqual(Array.from({ length: 14 }, (_, i) => `https://seller.example.com/${i}`));
    expect((await list("offset=500")).body).toMatchObject({
      items: [],
      pagination: { limit: 20, offset: 500, total: N + M },
    });
  });

  it("reads an empty value as absent, and limit=0 as the total alone", async () => {
    const { response, body } = await list("type=&payTo=&limit=0");
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ items: [], pagination: { limit: 0, offset: 0, total: N + M } });
  });

  it("clamps a limit above the max and reports the limit it used", async () => {
    expect((await list("limit=101")).body.pagination.limit).toBe(DISCOVERY_LIMIT.max);
  });

  it("answers 400 naming the param, before the store", async () => {
    const spy = vi.spyOn(stores.catalog, "list");
    for (const [query, param] of [
      ["limit=-1", "limit"],
      ["type=mcp&type=http", "type"],
      ["type[]=http", "type[]"],
      ["payto=GB", "payto"],
      ["payTo=G%00B", "payTo"],
    ]) {
      const { response, body } = await list(query);
      expect(response.status, query).toBe(400);
      expect(body, query).toEqual({ error: "bad_request", param });
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("ignores an unknown param, and logs and counts it", async () => {
    const before = metrics.value("discovery_unknown_params_total");
    const { response, body } = await list("foo=1");
    expect(response.status).toBe(200);
    expect(body.pagination.total).toBe(N + M);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "discovery_unknown_params", params: ["foo"] }),
    );
    expect(metrics.value("discovery_unknown_params_total")).toBe(before + 1);
  });

  it("logs at most 10 unknown names, each cut to 64 characters", async () => {
    const names = ["x".repeat(100), ...Array.from({ length: 10 }, (_, i) => `u${i}`)];
    await list(names.map((name) => `${name}=1`).join("&"));
    const logged = lines
      .map((line) => JSON.parse(line))
      .find((entry) => entry.event === "discovery_unknown_params");
    expect(logged.params).toEqual(["x".repeat(64), ...names.slice(1, 10)]);
  });

  it("answers a query nothing can match without the store", async () => {
    const spy = vi.spyOn(stores.catalog, "list");
    const { response, body } = await list("extensions=sign-in-with-x");
    expect(response.status).toBe(200);
    expect(body.items).toEqual([]);
    expect(body.pagination).toEqual({ limit: 20, offset: 0, total: 0 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("finds an entry by any scheme one of its offers accepts, with every offer (0178)", async () => {
    const spy = vi.spyOn(stores.catalog, "list");
    const { body } = await list("scheme=upto");
    expect(body.pagination).toEqual({ limit: 20, offset: 0, total: 1 });
    expect(body.items[0]).toMatchObject({
      resource: `https://seller.example.com/${N + M - 1}`,
      accepts: [{ scheme: "exact" }, { scheme: "upto" }],
    });
    // A scheme no offer names is the store's answer too, not the route's.
    expect((await list("scheme=deferred")).body.pagination.total).toBe(0);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it.each([
    ["SQL", "' OR '1'='1"],
    ["an array literal", "{exact,upto}"],
    ["a quoted array literal", '{"exact","upto"}'],
    ["LIKE wildcards", "ex%"],
    ["a regex", "^.*$"],
    ["a homoglyph", "ехасt"],
    ["a trailing space", "exact "],
    ["another case", "Exact"],
    ["256 characters", "e".repeat(256)],
  ])("matches a hostile scheme as one plain value: %s (0178)", async (_name, scheme) => {
    const { response, body } = await list(`scheme=${encodeURIComponent(scheme)}`);
    expect(response.status).toBe(200);
    expect(body.pagination.total).toBe(0);
  });

  it.each([
    ["257 characters", `scheme=${"e".repeat(257)}`, "scheme"],
    ["a repeated scheme", "scheme=exact&scheme=upto", "scheme"],
    ["a scheme in brackets", "scheme[]=exact", "scheme[]"],
    ["a NUL", "scheme=exact%00", "scheme"],
  ])("refuses %s naming the param, before the store (0178)", async (_name, query, param) => {
    const spy = vi.spyOn(stores.catalog, "list");
    const { response, body } = await list(query);
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: "bad_request", param });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("answers a store failure with the shared 500", async () => {
    const spy = vi.spyOn(stores.catalog, "list").mockRejectedValueOnce(new Error("store down"));
    const { response, body } = await list();
    expect(response.status).toBe(500);
    expect(body).toEqual({ error: "internal_error" });
    spy.mockRestore();
  });

  it("works with upstream's bazaar client, which throws on a 400", async () => {
    const client = withBazaar(new HTTPFacilitatorClient({ url }));
    const page = await client.extensions.bazaar.listResources({
      type: "mcp",
      limit: 3,
      scheme: "exact",
    });
    expect(page.pagination).toEqual({ limit: 3, offset: 0, total: matching((i) => i % 4 === 0) });
    const upto = await client.extensions.bazaar.listResources({ scheme: "upto" });
    expect(upto.items.map((item) => item.resource)).toEqual([
      `https://seller.example.com/${N + M - 1}`,
    ]);
    // It sends `?type=` for an empty string, and `limit: 0` is in its type.
    const count = await client.extensions.bazaar.listResources({ type: "", limit: 0 });
    expect(count).toMatchObject({ items: [], pagination: { limit: 0, total: N + M } });
    await expect(client.extensions.bazaar.listResources({ limit: -1 })).rejects.toThrow(/400/);
  });
});
