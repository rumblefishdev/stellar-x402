import { describe, expect, it } from "vitest";
import { PaymentError, readPaymentTerms } from "../src/buyer/index.js";

const offer = {
  scheme: "exact",
  network: "stellar:testnet",
  asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  amount: "10000",
  payTo: "GBZCV3TO3LAOXERAHHTCGBUEFNPULWLRWW5QBNM6J54ID5ZURJTDMEML",
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const resource = { url: "https://api.example.com/weather", description: "Weather" };
const terms = (over: Record<string, unknown> = {}) => ({
  x402Version: 2,
  resource,
  accepts: [offer],
  extensions: { bazaar: { info: {} } },
  ...over,
});
const answer = (header?: string) =>
  new Response(null, { status: 402, headers: header ? { "payment-required": header } : {} });
const read = (value: unknown) =>
  readPaymentTerms(answer(Buffer.from(JSON.stringify(value)).toString("base64")));

describe("readPaymentTerms", () => {
  it("returns good terms as the seller sent them, unknown fields included", () => {
    const sent = terms({
      note: 1,
      accepts: [{ ...offer, note: 2 }],
      resource: { ...resource, note: 3 },
    });
    expect(read(sent)).toEqual(sent);
  });

  it("keeps the service name and tags that only break the Bazaar's limits", () => {
    const described = {
      ...resource,
      serviceName: "n".repeat(50),
      tags: ["a", "b", "c", "d", "e", "f"],
    };
    expect(read(terms({ resource: described })).resource).toEqual(described);
  });

  it("leaves out optional fields of a wrong type", () => {
    const sent = terms({
      error: 402,
      extensions: "none",
      resource: { ...resource, mimeType: 1, serviceName: {}, tags: "weather", iconUrl: null },
    });
    expect(read(sent)).toEqual({ x402Version: 2, resource, accepts: [offer] });
  });

  it.each([
    ["missing", undefined],
    ["text", "https://api.example.com/weather"],
    ["without a URL", { description: "Weather" }],
  ])("reads terms whose resource is %s, without it", (_, bad) => {
    expect(read(terms({ resource: bad }))).not.toHaveProperty("resource");
  });

  it("leaves out an offer that isn't one and keeps the others", () => {
    const accepts = [null, { ...offer, network: "eip155:8453", amount: undefined }, offer];
    expect(read(terms({ accepts })).accepts).toEqual([offer]);
  });

  it.each([
    ["another version", terms({ x402Version: 1 })],
    ["no offers", terms({ accepts: [] })],
    ["offers that are not a list", terms({ accepts: offer })],
    ["only broken offers", terms({ accepts: [{ ...offer, payTo: "" }] })],
    ["an empty object", {}],
  ])("refuses terms with %s", (_, sent) => {
    expect(() => read(sent)).toThrow(expect.objectContaining({ code: "unsupported_payment" }));
  });

  it("refuses an answer without a readable header", () => {
    for (const header of [undefined, "not base64!", Buffer.from("[").toString("base64")])
      expect(() => readPaymentTerms(answer(header))).toThrow(PaymentError);
  });
});
