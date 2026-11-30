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

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

it.each(records.map((record, i) => [record.id, record, listings[i]!] as const))(
  "%s: search reads exactly the words of the graded record",
  (id, record, listing) => {
    expect(listing.id).toBe(id);
    // The parameters line opens with a label of its form, which no listing carries.
    const parameters = (record.parameters as string).replace(/^(Params|Body \(json\)|Input):/, "");
    const graded = words(
      [record.serviceName, record.toolName, record.tags, record.description, parameters]
        .flat()
        .filter((part) => part !== undefined)
        .join(" "),
    );
    const fields = searchFields(listing.resource);
    // The URL's path words are the listing's own; the record holds its URL apart.
    const path = words(new URL(listing.resource.resource).pathname);
    const searched = words(
      [fields.name, fields.tags, fields.description, fields.parameters].join(" "),
    );
    expect([...graded].filter((word) => !searched.has(word))).toEqual([]);
    expect([...searched].filter((word) => !graded.has(word) && !path.has(word))).toEqual([]);
  },
);
