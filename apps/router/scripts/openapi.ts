import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OpenAPIRegistry, OpenApiGeneratorV31 } from "@asteasolutions/zod-to-openapi";
import { register as registerApp } from "../../facilitator/src/http/app.openapi.js";
import { register as registerDiscovery } from "../../facilitator/src/http/discovery.openapi.js";
import { register as registerSearch } from "../../facilitator/src/http/search.openapi.js";
import { register as registerRouter } from "../src/router.openapi.js";

/**
 * The OpenAPI document of the facilitator's one public address, which the router answers at
 * `/openapi.json`: the facilitator's routes and the router's own answers, each described beside
 * the code that answers it. `pnpm -C apps/router openapi` writes it to `openapi.json`.
 */
export function generateOpenApi(): object {
  const registry = new OpenAPIRegistry();
  registerApp(registry);
  registerDiscovery(registry);
  registerSearch(registry);
  // Last: the router adds its own answers to the routes the facilitator registered.
  registerRouter(registry);
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: {
      title: "x402 Facilitator for Stellar",
      version: "1.0.0",
      description:
        "The facilitator a seller's server calls to check an x402 payment on Stellar and to settle it on chain, and the catalog (the Bazaar) that buyers and AI agents read to find paid resources. It speaks x402 version 2 with the `exact` scheme. The facilitator pays the network fee of every settlement, so neither the buyer nor the seller needs XLM for it. `POST /verify` and `POST /settle` are called server to server: they send no CORS headers, so a browser page can't call them. `GET /supported` says which networks it serves. One address serves them all: `/verify` and `/settle` go to the network the payment requirements name. This document is served at `GET /openapi.json`. Amounts are strings of digits in the token's smallest unit, never JSON numbers, so no precision is lost in transport.",
    },
    servers: [{ url: "https://x402-facilitator.sorobanscan.com" }],
    tags: [
      { name: "payments", description: "Check a payment, then settle it on chain" },
      {
        name: "discovery",
        description:
          "The Bazaar: the catalog of paid resources that settled through this facilitator",
      },
      { name: "ops", description: "What this address supports, and whether it is up" },
    ],
    security: [{}],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const document = `${JSON.stringify(generateOpenApi(), null, 2)}\n`;
  writeFileSync(new URL("../openapi.json", import.meta.url), document);
}
