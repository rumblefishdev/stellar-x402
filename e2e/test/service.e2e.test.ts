import type { SupportedResponse } from "@x402/core/types";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { call, DEPLOYED_FACILITATOR_URL, FACILITATOR_URL } from "../src/facilitator.js";
import { terms } from "../src/payment.js";

const DEPLOYED = FACILITATOR_URL === DEPLOYED_FACILITATOR_URL;
// A facilitator checks a pubnet payment's key before anything else. The router lists each network's
// signers under its own id, and refuses a payment for a network it doesn't serve itself, before any
// key is checked: until mainnet is switched on (0171), pubnet is such a network.
const { body: supported } = await call<SupportedResponse>("/supported");
const PUBNET_UNSERVED =
  "stellar:testnet" in supported.signers && !("stellar:pubnet" in supported.signers);

describe("service: what the facilitator answers before any payment", () => {
  it("lists exact on testnet with the Bazaar extension and one signer", async () => {
    const { status, body } = await call<SupportedResponse>("/supported");
    expect(status).toBe(200);
    expect(body.kinds).toContainEqual(
      expect.objectContaining({ x402Version: 2, scheme: "exact", network: "stellar:testnet" }),
    );
    expect(body.extensions).toContain("bazaar");
    // The router names each network's signers; a single facilitator has them under `stellar:*`.
    expect(body.signers["stellar:testnet"] ?? body.signers["stellar:*"]).toHaveLength(1);
  });

  it("is ready, signs and names its build", async () => {
    const { status, body } = await call<Record<string, unknown>>("/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ready: true, signer: "ok", listed: true });
    // `GIT_COMMIT` is set by the deployed image only: a local facilitator names no commit.
    if (DEPLOYED) expect(body.commit).toMatch(/^[0-9a-f]{40}$/);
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

  it("refuses a keyless testnet /settle with 401 missing_api_key", async () => {
    const { status, body, headers } = await call("/settle", {
      body: {
        x402Version: 2,
        paymentPayload: {},
        paymentRequirements: terms(Keypair.random().publicKey()),
      },
    });
    expect(status).toBe(401);
    expect(body).toEqual({ error: "missing_api_key" });
    expect(headers.get("www-authenticate")).toBe("Bearer");
  });

  it("refuses an unknown key on a testnet /verify with 401 invalid_api_key", async () => {
    const { status, body, headers } = await call("/verify", {
      body: {
        x402Version: 2,
        paymentPayload: {},
        paymentRequirements: terms(Keypair.random().publicKey()),
      },
      headers: { authorization: "Bearer e2e-not-a-key" },
    });
    expect(status).toBe(401);
    expect(body).toEqual({ error: "invalid_api_key" });
    expect(headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  });

  it.runIf(PUBNET_UNSERVED)("refuses a pubnet payment with invalid_network", async () => {
    const requirements = { ...terms(Keypair.random().publicKey()), network: "stellar:pubnet" };
    const request = {
      body: { x402Version: 2, paymentPayload: {}, paymentRequirements: requirements },
    };
    const verify = await call("/verify", request);
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ isValid: false, invalidReason: "invalid_network" });
    const settle = await call("/settle", request);
    expect(settle.status).toBe(200);
    expect(settle.body).toMatchObject({
      success: false,
      errorReason: "invalid_network",
      transaction: "",
      network: "stellar:pubnet",
    });
  });

  it.skipIf(PUBNET_UNSERVED)(
    "refuses a keyless pubnet /settle with 401 missing_api_key",
    async () => {
      const requirements = { ...terms(Keypair.random().publicKey()), network: "stellar:pubnet" };
      const { status, body, headers } = await call("/settle", {
        body: { x402Version: 2, paymentPayload: {}, paymentRequirements: requirements },
      });
      expect(status).toBe(401);
      expect(body).toEqual({ error: "missing_api_key" });
      expect(headers.get("www-authenticate")).toBe("Bearer");
    },
  );

  it.skipIf(PUBNET_UNSERVED)(
    "refuses an unknown key on a pubnet /verify with 401 invalid_api_key",
    async () => {
      const requirements = { ...terms(Keypair.random().publicKey()), network: "stellar:pubnet" };
      const { status, body, headers } = await call("/verify", {
        body: { x402Version: 2, paymentPayload: {}, paymentRequirements: requirements },
        headers: { authorization: "Bearer e2e-not-a-key" },
      });
      expect(status).toBe(401);
      expect(body).toEqual({ error: "invalid_api_key" });
      expect(headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    },
  );
});
