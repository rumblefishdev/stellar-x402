import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { z } from "zod";
import { parseConfig } from "../src/config.js";
import { createApp, type AppDeps } from "../src/http/app.js";
import { memoryMetrics } from "../src/metrics.js";
import { signerEnv } from "./fake-openbao.js";

const document = JSON.parse(
  readFileSync(new URL("../../router/openapi.json", import.meta.url), "utf8"),
) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> };
};

it("openapi.json describes every route of the app, and no other", () => {
  // Only the routes are read, so what their handlers need is left out.
  const app = createApp({
    config: parseConfig({
      ...signerEnv(Keypair.random().publicKey()),
      CHANNELS: Keypair.random().publicKey(),
      CLIENT_IP: "socket",
      DATABASE_URL: "postgres://unused",
      RPC_URLS: "https://rpc.example",
      SEARCH_MODEL_URL: "http://search-model:8080",
    }),
    metrics: memoryMetrics(),
    stores: {},
    // `/links/*` is served only with link deps (0015 slice 5).
    links: {},
  } as unknown as AppDeps);
  const routes = app.router.stack.flatMap(({ route }) =>
    route ? route.stack.map(({ method }) => `${method} ${route.path}`) : [],
  );
  const described = Object.entries(document.paths).flatMap(([path, operations]) =>
    Object.keys(operations).map((method) => `${method} ${path}`),
  );
  expect(described.sort()).toEqual([...new Set(routes)].sort());
});

it("openapi.json's payment request takes exact's payload and upto's, each with what it requires (0015)", () => {
  const $defs = JSON.parse(
    JSON.stringify(document.components.schemas).replaceAll("#/components/schemas/", "#/$defs/"),
  ) as Record<string, never>;
  const request = z.fromJSONSchema({ $ref: "#/$defs/PaymentRequest", $defs });
  const accepts = (scheme: string, payload: Record<string, unknown>) => {
    const requirements = {
      scheme,
      network: "stellar:testnet",
      amount: "1000",
      asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      payTo: Keypair.random().publicKey(),
      maxTimeoutSeconds: 60,
      extra: {
        areFeesSponsored: true,
        ...(scheme === "upto" && { receiverAuthorizer: Keypair.random().publicKey() }),
      },
    };
    return request.safeParse({
      x402Version: 2,
      paymentPayload: { x402Version: 2, accepted: requirements, payload },
      paymentRequirements: requirements,
    }).success;
  };
  expect(accepts("exact", { transaction: "AAAA" })).toBe(true);
  // `/verify` and facilitator-delegated `/settle`, then self-managed `/settle`.
  expect(accepts("upto", { authorization: "AAAA" })).toBe(true);
  expect(accepts("upto", { authorization: "AAAA", receiverAuthorization: "AAAA" })).toBe(true);
  expect(accepts("upto", { receiverAuthorization: "AAAA" })).toBe(false);
  expect(accepts("exact", {})).toBe(false);
});
