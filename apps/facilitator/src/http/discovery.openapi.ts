import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import type { ListedResource } from "../ports/index.js";
import { FACILITATOR_UNAVAILABLE, PaymentRequirements, errorResponse } from "./app.openapi.js";
import { DISCOVERY_LIMIT, MAX_OFFSET, MAX_VALUE_LENGTH, type QUERY } from "./discovery.js";

/**
 * The OpenAPI description of `GET /discovery/resources` (`discovery.ts`). The route's `QUERY`
 * reads every value as the text of a query string, while the document gives `limit` and `offset` as
 * the numbers they mean, so the parameters are described here: `satisfies` holds them to `QUERY`'s
 * names, and the limits are the route's own.
 */

/** The filters `/discovery/search` takes too, as `discovery.ts`'s `QUERY` and search's share them. */
export const FILTERS = {
  type: z
    .string()
    .max(MAX_VALUE_LENGTH)
    .optional()
    .meta({ param: { description: "The kind of resource, such as `http`.", example: "http" } }),
  payTo: z
    .string()
    .max(MAX_VALUE_LENGTH)
    .optional()
    .meta({
      param: {
        description: "The address a resource is paid to: every resource of one seller.",
        example: "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
      },
    }),
  network: z
    .string()
    .max(MAX_VALUE_LENGTH)
    .optional()
    .meta({
      param: {
        description:
          "The network whose catalog to read, as a CAIP-2 id: `stellar:pubnet` or `stellar:testnet`. Anything that isn't a CAIP-2 id is a `400`.",
        example: "stellar:testnet",
      },
    }),
  scheme: z
    .string()
    .max(MAX_VALUE_LENGTH)
    .optional()
    .meta({
      param: {
        description:
          "A payment scheme one of the entry's offers accepts, such as `exact` or `upto`.",
        example: "exact",
      },
    }),
  extensions: z
    .string()
    .max(MAX_VALUE_LENGTH)
    .optional()
    .meta({
      param: {
        description: "The extension an entry carries. Every entry has `bazaar`.",
        example: "bazaar",
      },
    }),
};

export const DiscoveryResource = z
  .object({
    type: z.string().meta({ description: "The kind of resource.", example: "http" }),
    resource: z.string().meta({
      description:
        "The resource's address: request it, and it answers `402` with the same requirements.",
      example: "https://api.example.com/weather",
    }),
    x402Version: z.number().int().meta({
      description: "The protocol version the resource is paid under: `2`.",
      example: 2,
    }),
    accepts: z.array(PaymentRequirements).meta({
      description:
        "What the resource asks for: the network, the asset, the price and the recipient, as last paid or as its `402` offered when the entry was seeded.",
    }),
    description: z.string().optional().meta({
      description: "What the resource does, in the seller's words.",
      example: "Current temperature for a city",
    }),
    mimeType: z.string().optional().meta({
      description: "The media type of the resource's answer.",
      example: "application/json",
    }),
    serviceName: z.string().optional().meta({
      description: "The seller's name for its service: 1 to 32 printable ASCII characters.",
      example: "Example Weather",
    }),
    tags: z
      .array(z.string())
      .optional()
      .meta({
        description:
          "The seller's tags for the service: at most 5, each 1 to 32 printable ASCII characters.",
        example: ["weather", "forecast"],
      }),
    iconUrl: z.string().optional().meta({
      description: "The address of the service's icon: an `https` address on a public host name.",
      example: "https://api.example.com/icon.png",
    }),
    curated: z.boolean().meta({
      description:
        "Whether the seller proved that `payTo` is its own: the host's `stellar.toml` lists the account, and the account's `home_domain` names the host. A proof counts for 30 days.",
      example: false,
    }),
    lastUpdated: z.iso.datetime().meta({
      description: "When a settlement or the seed last added or refreshed the entry.",
      example: "2026-11-12T15:02:50.313Z",
    }),
    extensions: z
      .record(z.string(), z.unknown())
      .optional()
      .meta({
        description:
          "The seller's `bazaar` declaration: `info` holds an example of the resource's input and output, and `schema` a JSON Schema of them, so an agent can build a request without reading any other documentation.",
        example: {
          bazaar: {
            info: {
              input: { type: "http", method: "GET", queryParams: { city: "Warsaw" } },
              output: { type: "json", example: { city: "Warsaw", tempC: 14 } },
            },
          },
        },
      }),
  } satisfies Record<keyof ListedResource, z.ZodType>)
  .meta({
    id: "DiscoveryResource",
    description: "A paid resource: where it is, what it costs and how to call it.",
  });

const Pagination = z
  .object({
    limit: z.number().int().meta({ description: "The limit used, after clamping.", example: 20 }),
    offset: z.number().int().meta({
      description:
        "The offset used: how many matching entries the page skipped. `0` unless the request gave one.",
      example: 0,
    }),
    total: z.number().int().meta({
      description: "How many entries the filters match, on every page together.",
      example: 1,
    }),
  })
  .meta({
    id: "Pagination",
    description: "Where the page is among the entries the filters match.",
  });

const DiscoveryResourcesResponse = z
  .object({
    x402Version: z.number().int().meta({
      description: "The protocol version of the answer: `2`.",
      example: 2,
    }),
    items: z.array(DiscoveryResource).meta({
      description:
        "The page's entries, in the order they were first listed. An entry that is refreshed keeps its place, so paging doesn't shift.",
    }),
    pagination: Pagination,
  })
  .meta({ id: "DiscoveryResourcesResponse", description: "One page of the catalog." });
export type DiscoveryAnswer = z.infer<typeof DiscoveryResourcesResponse>;

export function register(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: "get",
    path: "/discovery/resources",
    tags: ["discovery"],
    summary: "`GET /discovery/resources` — list the paid resources in the Bazaar.",
    description:
      "The catalog of paid resources on Stellar, one entry per resource, in a stable order with no ranking. An entry is added or refreshed when a payment that carries the `bazaar` extension settles through this facilitator. The operator may also seed the catalog with listings read from the sellers' own `402` answers, which pass the same checks; nothing was paid through this facilitator for those. Each network has a catalog of its own: name it in `network`. Without `network` the answer covers only the network `GET /health` names in its own `network` field. Only resource URLs a buyer can reach are listed: `https` or `http` with a public DNS name.\n\nThe filters combine. A well-formed `network` that isn't Stellar's, such as `eip155:8453`, and any `extensions` but `bazaar` give an empty page, not an error. `scheme` keeps the entries with an offer in that scheme, and each comes with all its offers; a scheme no offer names gives an empty page. An empty value counts as absent, and a parameter the route doesn't know is ignored.\n\nNo API key. Each IP address may send 120 requests a minute to `/discovery`.",
    operationId: "discoveryResources",
    security: [{}],
    request: {
      query: z.object({
        ...FILTERS,
        limit: z
          .number()
          .int()
          .min(0)
          .default(DISCOVERY_LIMIT.default)
          .meta({
            param: {
              description: `How many entries a page holds: ${DISCOVERY_LIMIT.default} by default, at most ${DISCOVERY_LIMIT.max}. A larger value is clamped, and \`pagination.limit\` echoes the one used. \`0\` gives \`total\` alone.`,
              example: 20,
            },
          }),
        offset: z
          .number()
          .int()
          .min(0)
          .max(MAX_OFFSET)
          .default(0)
          .meta({
            param: {
              description: `How many entries to skip: at most ${MAX_OFFSET.toLocaleString("en-US")}.`,
              example: 0,
            },
          }),
      } satisfies Record<keyof typeof QUERY.shape, z.ZodType>),
    },
    responses: {
      200: {
        description: "One page of the catalog",
        content: { "application/json": { schema: DiscoveryResourcesResponse } },
      },
      400: errorResponse(
        `A parameter is malformed, and \`param\` names it: \`limit\` or \`offset\` not plain digits, \`offset\` above ${MAX_OFFSET.toLocaleString("en-US")}, a repeated parameter, a value over ${MAX_VALUE_LENGTH} characters or with a control character, a \`network\` that isn't CAIP-2, or a known name written otherwise (\`type[]\`, \`payto\`)`,
        { error: "bad_request", param: "limit" },
      ),
      429: errorResponse(
        "The caller is over its budget for `/discovery`. `Retry-After` gives the seconds until the window ends",
        { error: "too_many_requests" },
      ),
      500: errorResponse("An error of the facilitator's", { error: "internal_error" }),
      502: errorResponse(FACILITATOR_UNAVAILABLE, { error: "facilitator_unavailable" }),
    },
  });
}
