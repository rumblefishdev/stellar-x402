import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

/**
 * The OpenAPI description of what only the router answers (`router.ts`): `/supported` and
 * `/health` merged for every network, and its own 502 on the routes it forwards. The facilitator
 * describes the rest beside its own routes (`apps/facilitator/src/http/*.openapi.ts`), and
 * `scripts/openapi.ts` writes the document from both.
 */

/** The facilitator's `Error` schema, which the facilitator's registrations add to the document. */
const ERROR = { $ref: "#/components/schemas/Error" };

/** The router's own 500 (`router.ts`), which can answer on any path it serves itself. */
const ROUTER_ERROR = {
  description: "An error of the router's. Ask again",
  content: { "application/json": { schema: ERROR, example: { error: "internal_error" } } },
};

/**
 * The router's 502 when the network's facilitator gives no answer, by the forwarded route. A
 * `/settle` may have reached the facilitator before its answer was lost, hence its longer advice.
 */
const FACILITATOR_UNAVAILABLE: Record<string, string> = {
  "/verify": "The network's facilitator gave no answer. Send the same request again",
  "/settle":
    "The network's facilitator gave no answer. The payment may have reached it and may still settle: send the same payment again, as it is, for the outcome. Don't have a new one signed. If the answer is then `settle_exact_stellar_already_settled`, the payment landed: its success was already answered, most likely in the answer you lost",
  "/discovery/resources": "The network's facilitator gave no answer. Send the same request again",
  "/discovery/search": "The network's facilitator gave no answer. Send the same request again",
};

const SupportedKind = z
  .object({
    x402Version: z.number().int().meta({
      description: "The protocol version: `2`.",
      example: 2,
    }),
    scheme: z.string().meta({ description: "The payment scheme: `exact`.", example: "exact" }),
    network: z.string().meta({
      description:
        "The network this kind is for, as a CAIP-2 id: `stellar:testnet` or `stellar:pubnet`.",
      example: "stellar:testnet",
    }),
    extra: z
      .record(z.string(), z.unknown())
      .optional()
      .meta({
        description: "Scheme data. `areFeesSponsored: true`: the facilitator pays the network fee.",
        example: { areFeesSponsored: true },
      }),
  })
  .meta({
    id: "SupportedKind",
    description:
      "One thing this address verifies and settles: a protocol version, a scheme and a network.",
  });

const SupportedResponse = z
  .object({
    kinds: z.array(SupportedKind).meta({
      description: "One entry per version, scheme and network.",
    }),
    extensions: z.array(z.string()).meta({
      description: "The extensions this address understands.",
      example: ["bazaar"],
    }),
    signers: z.record(z.string(), z.array(z.string())).meta({
      description:
        "The accounts that sign and pay the fees, by network id. A facilitator that runs alone, for one network, lists its address under `stellar:*`.",
      example: {
        "stellar:testnet": ["GDV2PC2U7QGHWHOFNA34XRGIINFTZDPMJSJOTVNQ72UIBL6IY2KESBWP"],
        "stellar:pubnet": ["GDEBVX3RMCI7FIYNJWICZOUIMGUWX5D2OHWVEFZBUB6PWYNX7H3D3ICK"],
      },
    }),
  })
  .meta({ id: "SupportedResponse", description: "What this address verifies and settles." });

/** The fields one network's `/health` answers, which the top level repeats for the default one. */
const ready = z.boolean().meta({
  description:
    "Whether `/settle` serves: the instance may send transactions and isn't shutting down.",
  example: true,
});
const signer = z.enum(["unchecked", "ok", "failed"]).optional().meta({
  description: "Whether the instance's signing key works, from its last signature.",
  example: "ok",
});
const listed = z.boolean().optional().meta({
  description: "Whether the instance has read its open settlements since it started.",
  example: true,
});
const commit = z.string().optional().meta({
  description: "The build that answers, as a git commit.",
  example: "7a5ce70d939fe39e4c651e97ff4efdf896165b13",
});

const NetworkHealth = z
  .object({
    ready,
    signer,
    listed,
    commit,
    error: z.string().optional().meta({
      description:
        "`unreachable`: the network's facilitator gave no answer, and `signer`, `listed` and `commit` are absent.",
      example: "unreachable",
    }),
  })
  .meta({
    id: "NetworkHealth",
    description:
      "One network's status: whether `/settle` serves, whether its signing key works, and which build answers.",
  });

const HealthStatus = z
  .object({
    ready,
    signer,
    listed,
    commit,
    error: z.string().optional().meta({
      description:
        "`unreachable`: the default network's facilitator gave no answer, and `signer`, `listed` and `commit` are absent.",
    }),
    network: z.string().meta({
      description:
        "The default network, whose status the top level repeats and whose catalog `/discovery/*` reads without a `network`.",
      example: "stellar:testnet",
    }),
    networks: z.record(z.string(), NetworkHealth).meta({
      description: "Each network's status, by its CAIP-2 id.",
      example: {
        "stellar:testnet": {
          ready: true,
          signer: "ok",
          listed: true,
          commit: "7a5ce70d939fe39e4c651e97ff4efdf896165b13",
        },
        "stellar:pubnet": {
          ready: true,
          signer: "ok",
          listed: true,
          commit: "7a5ce70d939fe39e4c651e97ff4efdf896165b13",
        },
      },
    }),
  })
  .meta({
    id: "HealthStatus",
    description: "The status of every network, and the default network's on top.",
  });

/** Registers the router's own answers. Called after the facilitator's, whose routes it extends. */
export function register(registry: OpenAPIRegistry): void {
  for (const [path, description] of Object.entries(FACILITATOR_UNAVAILABLE)) {
    const definition = registry.definitions.find(
      (definition) => definition.type === "route" && definition.route.path === path,
    );
    if (definition?.type !== "route")
      throw new Error(`the router forwards ${path}, and no registration describes it`);
    definition.route.responses[502] = {
      description,
      content: {
        "application/json": { schema: ERROR, example: { error: "facilitator_unavailable" } },
      },
    };
  }

  registry.registerPath({
    method: "get",
    path: "/supported",
    tags: ["ops"],
    summary: "`GET /supported` — what can be settled here.",
    description:
      "The x402 versions, schemes and networks this address verifies and settles, the extensions it understands and the addresses it signs with, for every network together. A seller's x402 client reads it once, when it starts. No API key and no rate limit.",
    operationId: "supported",
    security: [{}],
    responses: {
      200: {
        description: "What this address supports",
        content: { "application/json": { schema: SupportedResponse } },
      },
      503: {
        description:
          "One network's facilitator gave no answer, so the list would be short of it. Ask again after `Retry-After` (5 seconds)",
        content: {
          "application/json": { schema: ERROR, example: { error: "facilitator_unavailable" } },
        },
      },
      500: ROUTER_ERROR,
    },
  });

  registry.registerPath({
    method: "get",
    path: "/health",
    tags: ["ops"],
    summary: "`GET /health` — whether payments settle right now.",
    description:
      "`networks` holds each network's own status. The top level repeats the status of one of them, the default network, which `network` names; the status code follows that one too. So read `networks` for the network you use. No API key and no rate limit.",
    operationId: "health",
    security: [{}],
    responses: {
      200: {
        description: "The default network is ready",
        content: { "application/json": { schema: HealthStatus } },
      },
      503: {
        description:
          "The default network is not ready: it is starting, stopping or gives no answer. Another network may still be ready",
        content: {
          "application/json": {
            schema: HealthStatus,
            example: {
              ready: false,
              error: "unreachable",
              network: "stellar:testnet",
              networks: {
                "stellar:testnet": { ready: false, error: "unreachable" },
                "stellar:pubnet": {
                  ready: true,
                  signer: "ok",
                  listed: true,
                  commit: "7a5ce70d939fe39e4c651e97ff4efdf896165b13",
                },
              },
            },
          },
        },
      },
      500: ROUTER_ERROR,
    },
  });
}
