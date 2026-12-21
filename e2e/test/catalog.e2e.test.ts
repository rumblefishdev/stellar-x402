import type { DiscoveryResourcesResponse } from "@x402/extensions/bazaar";
import { beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/facilitator.js";

/** A listing as both routes return it: its URL and its offers. */
interface Listing {
  resource: string;
  accepts: { scheme: string; network: string; payTo: string }[];
}

interface SearchAnswer {
  x402Version: number;
  resources: Listing[];
  partialResults: boolean;
  pagination: { limit: number; cursor: string | null };
}

/** Both name testnet: a request that names no network gets the router's default one (ADR 0016). */
const list = (query: string) =>
  call<DiscoveryResourcesResponse & { items: Listing[] }>(
    `/discovery/resources?network=stellar:testnet&${query}`,
  );
const search = (query: string) =>
  call<SearchAnswer>(`/discovery/search?network=stellar:testnet&${query}`);

/** What a refused query answers: a 400 that names the parameter. */
async function refused(path: string, param: string) {
  const { status, body } = await call(path);
  expect(status, path).toBe(400);
  expect(body, path).toEqual({ error: "bad_request", param });
}

/**
 * The deployed catalog through `/discovery/resources` and `/discovery/search`. It reads only: the
 * catalog's contents change as sellers settle, so the checks hold for any catalog with a few
 * listings, not for given ones.
 */
describe("catalog: listing", () => {
  let first: Listing;

  beforeAll(async () => {
    const { body } = await list("limit=1");
    expect(body.items, "the deployed catalog has no listing to check against").toHaveLength(1);
    first = body.items[0]!;
  });

  it("answers a default page of testnet listings", async () => {
    const { status, body } = await list("");
    expect(status).toBe(200);
    expect(body.x402Version).toBe(2);
    expect(body.pagination).toMatchObject({ limit: 20, offset: 0 });
    expect(body.items.length).toBeLessThanOrEqual(20);
    expect(body.pagination.total).toBeGreaterThanOrEqual(body.items.length);
    for (const item of body.items) {
      // Any scheme: a listing keeps every offer of the seller's 402, and one may offer `upto` alone.
      expect(item.accepts.length).toBeGreaterThan(0);
      for (const offer of item.accepts) {
        expect(offer).toMatchObject({ network: "stellar:testnet" });
      }
    }
  });

  it("pages with limit and offset, and clamps a limit above 100", async () => {
    // Two pages of 2 must be the first 4 in order. A seller settling between the reads shifts
    // them, so a read that disagrees with the page of 4 is read again.
    const names = (a: { body: { items: { resource: string }[] } }) =>
      a.body.items.map((i) => i.resource);
    let pages: string[][] = [];
    let total = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const [one, two, four] = await Promise.all([
        list("limit=2&offset=0"),
        list("limit=2&offset=2"),
        list("limit=4&offset=0"),
      ]);
      pages = [[...names(one), ...names(two)], names(four)];
      total = four.body.pagination.total;
      if (pages[0]!.join() === pages[1]!.join()) break;
    }
    // At least 3, or the second page is empty and offset is never exercised.
    expect(total, "the deployed catalog needs 3 listings to check paging").toBeGreaterThanOrEqual(
      3,
    );
    expect(pages[1]).toHaveLength(Math.min(4, total));
    expect(pages[0]).toEqual(pages[1]);
    const clamped = await list("limit=5000");
    expect(clamped.status).toBe(200);
    expect(clamped.body.pagination.limit).toBe(100);
  });

  it("filters by payTo, and by a scheme one of the entry's offers accepts (0178)", async () => {
    const payTo = first.accepts[0]!.payTo;
    const { body } = await list(`payTo=${payTo}`);
    expect(body.items.length).toBeGreaterThan(0);
    for (const item of body.items) {
      expect(item.accepts.some((offer) => offer.payTo === payTo)).toBe(true);
    }
    // The deployed catalog may or may not hold an `upto` offer: whatever it finds offers one.
    const upto = await list("scheme=upto");
    expect(upto.status).toBe(200);
    for (const item of upto.body.items) {
      expect(item.accepts.some((offer) => offer.scheme === "upto")).toBe(true);
    }
    const unknown = await list("scheme=e2e-no-such-scheme");
    expect(unknown.status).toBe(200);
    expect(unknown.body.items).toEqual([]);
    expect(unknown.body.pagination.total).toBe(0);
  });

  it("refuses a malformed limit, an offset past the cap, a malformed network, a misspelled filter", async () => {
    await refused("/discovery/resources?limit=abc", "limit");
    await refused("/discovery/resources?limit=0x10", "limit");
    await refused("/discovery/resources?offset=1000001", "offset");
    await refused("/discovery/resources?network=stellar", "network");
    await refused("/discovery/resources?payto=GABC", "payto");
    await refused("/discovery/resources?type=a&type=b", "type");
  });
});

describe("catalog: search", () => {
  it("ranks listings for a query by meaning and words, and pages on with its cursor", async () => {
    const { status, body } = await search("query=price%20of%20an%20asset&limit=1");
    expect(status).toBe(200);
    expect(body.x402Version).toBe(2);
    // false: the search model answered, so matches by meaning were looked for too.
    expect(body.partialResults).toBe(false);
    expect(body.resources).toHaveLength(1);
    const cursor = body.pagination.cursor;
    expect(cursor).toEqual(expect.any(String));

    const next = await search(`query=price%20of%20an%20asset&limit=1&cursor=${cursor}`);
    expect(next.status).toBe(200);
    // The first page gave a cursor, so there is a next result.
    expect(next.body.resources.length).toBeGreaterThan(0);
    for (const listing of next.body.resources) {
      expect(listing.resource).not.toBe(body.resources[0]!.resource);
    }
  });

  it("finds only listings with an offer in the scheme asked for (0178)", async () => {
    const upto = await search("query=weather&scheme=upto");
    expect(upto.status).toBe(200);
    for (const listing of upto.body.resources) {
      expect(listing.accepts.some((offer) => offer.scheme === "upto")).toBe(true);
    }
    // The store answers a scheme no offer names, so the page is a store's page, not `limit: 0`.
    const unknown = await search("query=weather&scheme=e2e-no-such-scheme");
    expect(unknown.status).toBe(200);
    expect(unknown.body.resources).toEqual([]);
    expect(unknown.body.pagination.cursor).toBeNull();
  });

  it("refuses a missing or blank query, a query too long, a malformed cursor and a misspelled parameter", async () => {
    await refused("/discovery/search", "query");
    await refused("/discovery/search?query=%20%20", "query");
    await refused(`/discovery/search?query=${"a".repeat(2001)}`, "query");
    await refused("/discovery/search?query=weather&cursor=not-a-cursor", "cursor");
    await refused("/discovery/search?query=weather&Limit=5", "Limit");
  });

  it("refuses a well-formed cursor from another ranking", async () => {
    // A real cursor, rewritten as if words alone had ranked its page: it parses, but its rank has
    // another scale than the fused ranking the server uses (ADR 0014).
    const { body } = await search("query=price%20of%20an%20asset&limit=1");
    expect(body.partialResults, "the search model must answer to rank fused").toBe(false);
    const cursor = body.pagination.cursor;
    expect(cursor).toEqual(expect.any(String));
    const position = JSON.parse(Buffer.from(cursor!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(position).toMatchObject({ ranking: "fused" });
    const words = Buffer.from(
      JSON.stringify({ ...position, ranking: "words", model: undefined }),
    ).toString("base64url");
    await refused(`/discovery/search?query=price%20of%20an%20asset&cursor=${words}`, "cursor");
  });
});
