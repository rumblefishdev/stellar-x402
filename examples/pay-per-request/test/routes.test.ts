// The route table the buyer pays from: a wrong price, path, encoding, default or method here
// would only show in a paid run against testnet.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The table is tested at the public addresses, whatever this shell points the buyer at.
delete process.env.PRICES_API_URL;
delete process.env.SOROBANSCAN_API_URL;
const { PAYMENT, ROUTES, SERVICES } = await import("../src/routes.js");
type RouteName = keyof typeof ROUTES;

const USDC = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ENCODED = "USDC%3AGA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const HASH = "a".repeat(64);
const CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

describe("the route table", () => {
  it("has the six routes at their prices, as the catalog lists them", () => {
    expect(
      Object.entries(ROUTES).map(([name, r]) => [name, r.service, r.price, r.listing]),
    ).toEqual([
      ["prices.price", "prices", 10_000n, "/x402/v1/assets/:/price"],
      ["prices.ohlcv", "prices", 50_000n, "/x402/v1/assets/:/ohlcv"],
      ["prices.batch", "prices", 50_000n, "/x402/v1/prices/batch"],
      ["sorobanscan.transaction", "sorobanscan", 10_000n, "/x402/v1/transactions/:"],
      ["sorobanscan.events", "sorobanscan", 10_000n, "/x402/v1/contracts/:/events"],
      ["sorobanscan.interface", "sorobanscan", 10_000n, "/x402/v1/contracts/:/interface"],
    ]);
  });

  it("sells at the two public addresses", () => {
    expect(SERVICES).toEqual({
      prices: "https://prices-api.sorobanscan.com",
      sorobanscan: "https://api-testnet.sorobanscan.com",
    });
  });
});

it("pays Prices API with mainnet USDC and SorobanScan with testnet USDC", () => {
  expect(PAYMENT).toEqual({
    prices: {
      network: "stellar:pubnet",
      asset: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
      explorer: "public",
    },
    sorobanscan: {
      network: "stellar:testnet",
      asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      explorer: "testnet",
    },
  });
});

describe("a route's request", () => {
  it.each<[RouteName, string[], string]>([
    ["prices.price", [], "/x402/v1/assets/native/price"],
    ["prices.price", [USDC], `/x402/v1/assets/${ENCODED}/price`],
    ["prices.ohlcv", [], "/x402/v1/assets/native/ohlcv?timeframe=24h"],
    ["prices.ohlcv", [USDC, "1h"], `/x402/v1/assets/${ENCODED}/ohlcv?timeframe=1h`],
    ["sorobanscan.transaction", [HASH], `/x402/v1/transactions/${HASH}`],
    ["sorobanscan.events", [CONTRACT], `/x402/v1/contracts/${CONTRACT}/events`],
    ["sorobanscan.interface", [CONTRACT], `/x402/v1/contracts/${CONTRACT}/interface`],
  ])("%s %j is a GET of %s", (route, args, path) => {
    // No `init`: the fetch's default method, GET, with no body.
    expect(ROUTES[route].request(args)).toEqual({ path });
  });

  it.each<[string[], string[]]>([
    [[], ["native"]],
    [
      ["native", USDC],
      ["native", USDC],
    ],
  ])("prices.batch %j posts the assets as JSON", (args, assets) => {
    const { path, init } = ROUTES["prices.batch"].request(args);
    expect(path).toBe("/x402/v1/prices/batch");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    // An asset id goes into the body as it is: only a path segment is percent-encoded.
    expect(JSON.parse(init.body)).toEqual({ assets });
  });

  it("stays under its listing, a `:` standing for one path segment", () => {
    const args: Record<RouteName, string[]> = {
      "prices.price": [USDC],
      "prices.ohlcv": [USDC, "1h"],
      "prices.batch": [USDC],
      "sorobanscan.transaction": [HASH],
      "sorobanscan.events": [CONTRACT],
      "sorobanscan.interface": [CONTRACT],
    };
    for (const [name, route] of Object.entries(ROUTES)) {
      const called = new URL(route.request(args[name as RouteName]).path, "https://seller.example");
      const listed = new RegExp(`^${route.listing.replaceAll(":", "[^/]+")}$`);
      expect(called.pathname, name).toMatch(listed);
    }
  });
});

describe("the README's table of routes", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  // | `prices.price` | `GET  prices-api.sorobanscan.com/x402/v1/assets/{asset}/price` | 0.001 |
  const rows = [
    ...readme.matchAll(/^\| `([a-z.]+)` +\| `(GET|POST) +([^/`]+)(\/[^`]+)` +\| ([0-9.]+) +\|$/gm),
  ].map(([, name, method, host, path, usdc]) => ({ name, method, host, path, usdc }));

  it("names every route, with the method, address, path and price of the table", () => {
    expect(rows.map((row) => row.name)).toEqual(Object.keys(ROUTES));
    for (const row of rows) {
      const route = ROUTES[row.name as RouteName];
      const { init } = route.request([]) as { init?: { method?: string } };
      expect(row.method, row.name).toBe(init?.method ?? "GET");
      expect(`https://${row.host}`, row.name).toBe(SERVICES[route.service]);
      expect(row.path?.replaceAll(/\{[a-z_]+\}/g, ":"), row.name).toBe(route.listing);
      // USDC has 7 decimals.
      expect(BigInt(Math.round(Number(row.usdc) * 1e7)), row.name).toBe(route.price);
    }
  });
});
