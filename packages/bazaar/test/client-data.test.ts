import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { normalize } from "../src/normalize.js";
import { holdsEmail, validate } from "../src/validate.js";

const requirements = {
  scheme: "exact",
  network: "stellar:testnet",
  asset: "C",
  amount: "1",
  payTo: "G",
  maxTimeoutSeconds: 60,
  extra: {},
} as PaymentRequirements;
const pay = (url: string, routeTemplate?: string) =>
  ({
    x402Version: 2,
    resource: { url },
    extensions: {
      bazaar: {
        info: { input: { type: "http", method: "GET" } },
        ...(routeTemplate && { routeTemplate }),
      },
    },
  }) as unknown as PaymentPayload;

// What a listing keeps of a client's URL (0112).
describe("an e-mail in an untemplated URL", () => {
  it.each([
    "/screen/email/jan@x.pl",
    "/screen/email/jan%40x.pl",
    "/u/jan.kowalski+tag@firma.com.pl/report",
    "/u/JAN%40X.PL",
    "/mail=jan@x.pl",
  ])("finds one in %s", (path) => expect(holdsEmail(path)).toBe(true));
  it.each([
    "/@user",
    "/@scope/pkg",
    "/npm/pkg@1.2.3",
    "/npm/pkg@1.2.3-beta",
    "/pkg@latest",
    "/v1/forecast",
    "/u/84051712345",
    "/bad%E0%A4%A",
    "/a@b",
  ])("finds none in %s", (path) => expect(holdsEmail(path)).toBe(false));

  it("refuses an untemplated URL with an e-mail, and lists the same route with a template", () => {
    expect(
      validate(pay("https://s.example.com/screen/email/jan@x.pl"), requirements),
    ).toMatchObject({ ok: false, reason: "email_in_url" });
    expect(
      validate(pay("https://s.example.com/screen/email/jan%40x.pl"), requirements),
    ).toMatchObject({ ok: false, reason: "email_in_url" });
    expect(
      validate(
        pay("https://s.example.com/screen/email/jan@x.pl", "/screen/email/:email"),
        requirements,
      ),
    ).toMatchObject({ ok: true });
    // A template that doesn't match the path is ignored, so the URL is its own listing again.
    expect(
      validate(pay("https://s.example.com/screen/email/jan@x.pl", "/other/:x"), requirements),
    ).toMatchObject({ ok: false, reason: "email_in_url" });
    // The query never reaches a listing.
    expect(
      validate(pay("https://s.example.com/report?email=jan@x.pl"), requirements),
    ).toMatchObject({ ok: true });
  });
  it("names no address in its detail", () => {
    const result = validate(pay("https://s.example.com/u/jan@x.pl"), requirements);
    expect(JSON.stringify(result)).not.toContain("jan@");
  });
});

const templated = (email: string) =>
  ({
    x402Version: 2,
    resource: { url: `https://s.example.com/screen/email/${email}` },
    extensions: {
      bazaar: {
        info: { input: { type: "http", method: "GET", pathParams: { email } } },
        routeTemplate: "/screen/email/:email",
        schema: {
          type: "object",
          properties: {
            input: {
              type: "object",
              properties: { pathParams: { type: "object" } },
              required: ["type", "method", "pathParams"],
            },
          },
        },
      },
    },
  }) as unknown as PaymentPayload;

const listed = (payload: PaymentPayload) => {
  const result = validate(payload, requirements);
  if (!result?.ok) throw new Error(result?.reason ?? "no bazaar");
  return result;
};

describe("a client's values in a listing", () => {
  it("drops the caller's path values and the schema's demand for them", () => {
    const result = listed(templated("jan@x.pl"));
    // `discoveryInfo` keeps them: the check asks the seller with the paid URL, and it is never stored.
    expect(JSON.stringify(result.discovered.extensions)).not.toContain("jan@x.pl");
    const block = (result.discovered as unknown as { extensions: { bazaar: unknown } }).extensions
      .bazaar as {
      info: { input: object };
      schema: { properties: { input: { required: string[] } } };
    };
    expect(block.info.input).toEqual({ type: "http", method: "GET" });
    expect(block.schema.properties.input.required).toEqual(["type", "method"]);
  });

  it("lists an offer with the schema's fields only", () => {
    const result = listed(templated("jan@x.pl"));
    const withUrl = { ...requirements, resource: "https://s.example.com/screen/email/jan@x.pl" };
    const { resource } = normalize(result, withUrl as PaymentRequirements);
    expect(resource.accepts).toEqual([requirements]);
  });
});
