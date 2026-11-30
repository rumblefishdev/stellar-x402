import { readFileSync } from "node:fs";
import { searchFields } from "@stellar-x402/bazaar";
import type { DiscoveryResource } from "@x402/extensions/bazaar";
import { expect, it } from "vitest";

/**
 * The 25 listings the search evaluation (0135) scores were written from the graded set's own
 * records: search must read the same words the graders read, none dropped and none added, or the
 * score measures the rewrite rather than the ranking.
 */
const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`live/search-eval/${name}`, import.meta.url), "utf8"));
const records: Record<string, string | string[]>[] = read("resources.json");
const listings: { id: string; resource: DiscoveryResource }[] = read("listings.json");

it("has a listing for each graded record", () => {
  expect(listings).toHaveLength(records.length);
});

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

it.each(records.map((record, i) => [record.id, record, listings[i]!] as const))(
  "%s: search reads the graded record's words, field by field",
  (id, record, listing) => {
    expect(listing.id).toBe(id);
    expect(listing.resource.resource).toBe(record.resource);
    const fields = searchFields(listing.resource);
    // The name also holds the URL's path words, which the record keeps in its URL.
    const name = `${record.serviceName ?? ""} ${record.toolName ?? ""} ${new URL(record.resource as string).pathname}`;
    expect(words(fields.name)).toEqual(words(name));
    expect(words(fields.tags)).toEqual(words((record.tags as string[]).join(" ")));
    expect(words(fields.description)).toEqual(words(record.description as string));
    // The parameters line opens with a label of its form, which no listing carries.
    const parameters = (record.parameters as string).replace(/^(Params|Body \(json\)|Input):/, "");
    expect(words(fields.parameters)).toEqual(words(parameters));
  },
);
