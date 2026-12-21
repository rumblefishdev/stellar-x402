import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createApp, type AppDeps } from "../src/http/app.js";
import { memoryMetrics } from "../src/metrics.js";
import { signerEnv } from "./fake-openbao.js";

/** The address's document, which the router's `scripts/openapi.ts` writes from `src/http/*.openapi.ts`. */
const document = JSON.parse(
  readFileSync(new URL("../../router/openapi.json", import.meta.url), "utf8"),
) as {
  paths: Record<string, Record<string, unknown>>;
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
  } as unknown as AppDeps);
  const routes = app.router.stack.flatMap(({ route }) =>
    route ? route.stack.map(({ method }) => `${method} ${route.path}`) : [],
  );
  const described = Object.entries(document.paths).flatMap(([path, operations]) =>
    Object.keys(operations).map((method) => `${method} ${path}`),
  );
  expect(described.sort()).toEqual([...new Set(routes)].sort());
});
