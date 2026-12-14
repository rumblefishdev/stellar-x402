import type { SupportedResponse } from "@x402/core/types";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { call, DEPLOYED_FACILITATOR_URL, FACILITATOR_URL } from "../src/facilitator.js";
import { terms } from "../src/payment.js";

describe("service: what the facilitator answers before any payment", () => {
  it("lists exact on testnet with the Bazaar extension and one signer", async () => {
    const { status, body } = await call<SupportedResponse>("/supported");
    expect(status).toBe(200);
    expect(body.kinds).toContainEqual(
      expect.objectContaining({ x402Version: 2, scheme: "exact", network: "stellar:testnet" }),
    );
    expect(body.extensions).toContain("bazaar");
    expect(body.signers["stellar:*"]).toHaveLength(1);
  });

  it("is ready, signs and names its build", async () => {
    const { status, body } = await call<Record<string, unknown>>("/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ready: true, signer: "ok", listed: true });
    // `GIT_COMMIT` is set by the deployed image only: a local facilitator names no commit.
    if (FACILITATOR_URL === DEPLOYED_FACILITATOR_URL) expect(body.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("answers an unknown route with 404 not_found", async () => {
    const { status, body } = await call("/no-such-route");
    expect(status).toBe(404);
    expect(body).toEqual({ error: "not_found" });
  });

  it("refuses a /verify body that isn't JSON with 400 bad_request", async () => {
    const { status, body } = await call("/verify", { rawBody: "{not json" });
    expect(status).toBe(400);
    expect(body).toEqual({ error: "bad_request" });
  });

  it("refuses a /verify body that isn't an x402 v2 request with 400 bad_request", async () => {
    const { status, body } = await call("/verify", { body: { x402Version: 1 } });
    expect(status).toBe(400);
    expect(body).toEqual({ error: "bad_request" });
  });

  it("refuses a pubnet /settle without an API key with 401 missing_api_key", async () => {
    const requirements = { ...terms(Keypair.random().publicKey()), network: "stellar:pubnet" };
    const { status, body, headers } = await call("/settle", {
      body: { x402Version: 2, paymentPayload: {}, paymentRequirements: requirements },
    });
    expect(status).toBe(401);
    expect(body).toEqual({ error: "missing_api_key" });
    expect(headers.get("www-authenticate")).toBe("Bearer");
  });

  it("refuses a pubnet /verify with an unknown API key with 401 invalid_api_key", async () => {
    const requirements = { ...terms(Keypair.random().publicKey()), network: "stellar:pubnet" };
    const { status, body, headers } = await call("/verify", {
      body: { x402Version: 2, paymentPayload: {}, paymentRequirements: requirements },
      headers: { authorization: "Bearer e2e-not-a-key" },
    });
    expect(status).toBe(401);
    expect(body).toEqual({ error: "invalid_api_key" });
    expect(headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  });
});
