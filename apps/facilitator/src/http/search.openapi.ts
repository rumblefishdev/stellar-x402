import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import type { SearchDiscoveryResourcesResponse as X402SearchResponse } from "@x402/extensions/bazaar";
import { z } from "zod";
import { FACILITATOR_UNAVAILABLE, errorResponse } from "./app.openapi.js";
import { DISCOVERY_LIMIT } from "./discovery.js";
import { DiscoveryResource, FILTERS } from "./discovery.openapi.js";
import { MAX_CURSOR_LENGTH, MAX_QUERY_LENGTH, type QUERY } from "./search.js";

/**
 * The OpenAPI description of `GET /discovery/search` (`search.ts`). The parameters are held
 * to the route's `QUERY` as `discovery.openapi.ts` says.
 */

const SearchDiscoveryResourcesResponse = z
  .object({
    x402Version: z.number().int().meta({
      description: "The protocol version of the answer: `2`.",
      example: 2,
    }),
    resources: z.array(DiscoveryResource).meta({
      description: "The page's results, the best match first.",
    }),
    partialResults: z.boolean().meta({
      description:
        "`true` when resources that match by meaning may be missing: search ranked by words alone, or a new entry isn't ready for search by meaning yet.",
      example: false,
    }),
    pagination: z
      .object({
        limit: z.number().int().meta({
          description: "How many results this page holds.",
          example: 20,
        }),
        cursor: z.string().nullable().meta({
          description: "Send it back as `cursor` for the next page. `null` on the last page.",
        }),
      } satisfies Record<keyof NonNullable<X402SearchResponse["pagination"]>, z.ZodType>)
      .meta({ description: "The page's size and where the next one starts." }),
  } satisfies Record<keyof X402SearchResponse, z.ZodType>)
  .meta({ id: "SearchDiscoveryResourcesResponse", description: "One page of search results." });
export type SearchAnswer = z.infer<typeof SearchDiscoveryResourcesResponse>;

export function register(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: "get",
    path: "/discovery/search",
    tags: ["discovery"],
    summary: "`GET /discovery/search` — find paid resources by what they do.",
    description:
      "Searches the same catalog as `/discovery/resources` with a need written in plain words, the best match first. Meaning and words decide the order; how many wallets paid for a resource in the last 30 days, and whether its seller proved its `payTo` (`curated`), move it only a few places.\n\nEach network has a catalog of its own: name it in `network`. Without `network` the answer covers only the network `GET /health` names in its own `network` field. The filters combine, and they work as on `/discovery/resources`.\n\nThe answer has no total. While `pagination.cursor` is not null there are more results: send it back as `cursor` with the same query and filters.\n\nNo API key. It shares its rate limit with `/discovery/resources`.",
    operationId: "discoverySearch",
    security: [{}],
    request: {
      query: z.object({
        query: z
          .string()
          .max(MAX_QUERY_LENGTH)
          .meta({
            param: {
              description: `What the resource should do, in words: at most ${MAX_QUERY_LENGTH.toLocaleString("en-US")} characters, and more than spaces.`,
              example: "weather forecast for a city",
            },
          }),
        ...FILTERS,
        limit: z
          .number()
          .int()
          .min(0)
          .default(DISCOVERY_LIMIT.default)
          .meta({
            param: {
              description: `How many results a page holds: ${DISCOVERY_LIMIT.default} by default, from 1 to ${DISCOVERY_LIMIT.max}. A value outside is clamped.`,
              example: 20,
            },
          }),
        cursor: z
          .string()
          .max(MAX_CURSOR_LENGTH)
          .optional()
          .meta({
            param: {
              description:
                "Where the next page starts: `pagination.cursor` of the page before, as it is.",
            },
          }),
      } satisfies Record<keyof typeof QUERY.shape, z.ZodType>),
    },
    responses: {
      200: {
        description: "One page of results",
        content: { "application/json": { schema: SearchDiscoveryResourcesResponse } },
      },
      400: errorResponse(
        "A parameter is missing or malformed, and `param` names it: no `query`, a value that is too long, repeated or holds a control character, `limit` not plain digits, a `network` that isn't CAIP-2, a known name written otherwise (`type[]`, `payto`), or a `cursor` that isn't one or that a different ranking wrote. After a refused `cursor`, search again without it",
        { error: "bad_request", param: "query" },
      ),
      429: errorResponse(
        "The caller is over its budget for `/discovery`. `Retry-After` gives the seconds until the window ends",
        { error: "too_many_requests" },
      ),
      500: errorResponse("An error of the facilitator's", { error: "internal_error" }),
      502: errorResponse(FACILITATOR_UNAVAILABLE, { error: "facilitator_unavailable" }),
      503: errorResponse(
        "Search ranks by words alone for now, and the `cursor` comes from a page ranked by meaning. Send the same request again after `Retry-After` (5 seconds)",
        { error: "search_model_unavailable", param: "cursor" },
      ),
    },
  });
}
