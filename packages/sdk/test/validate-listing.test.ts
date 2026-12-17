import { listingFromSeller } from "@stellar-x402/bazaar";
import type { PaymentRequired } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { validateListing } from "../src/seller/index.js";

const network = "stellar:testnet";
const payTo = "GBZCV3TO3LAOXERAHHTCGBUEFNPULWLRWW5QBNM6J54ID5ZURJTDMEML";
const url = "https://api.example.com/weather";
const offer = {
  scheme: "exact",
  network,
  asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  amount: "10000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const input = { type: "http", method: "GET", queryParams: { city: "Warsaw" } };
const listed = { bazaar: { info: { input } } };

/** A seller's decoded 402 terms, with what a case changes. */
const terms = (over: Record<string, unknown> = {}) => ({
  x402Version: 2,
  resource: { url, description: "Weather for a city", mimeType: "application/json" },
  accepts: [offer],
  extensions: listed,
  ...over,
});
const check = (paymentRequired: unknown) => validateListing(paymentRequired, { network, payTo });

describe("validateListing", () => {
  it("shows the entry the catalog would keep", () => {
    expect(check(terms())).toEqual({
      ok: true,
      listing: {
        resource: url,
        type: "http",
        x402Version: 2,
        description: "Weather for a city",
        mimeType: "application/json",
        accepts: [offer],
        extensions: listed,
      },
      droppedFields: 0,
      routeTemplateIgnored: false,
    });
  });

  it("says when the catalog drops a field of an offer or the route template", () => {
    const answer = check(
      terms({
        accepts: [{ ...offer, note: "mine" }],
        extensions: { bazaar: { ...listed.bazaar, routeTemplate: "/elsewhere/:id" } },
      }),
    );
    expect(answer).toMatchObject({ ok: true, droppedFields: 1, routeTemplateIgnored: true });
  });

  // The same terms go through the catalog's own function, so the reasons can't drift apart.
  it.each<[string, Record<string, unknown>, string]>([
    ["no bazaar block", { extensions: {} }, "no_listing"],
    ["a block that is not an object", { extensions: { bazaar: "x" } }, "invalid_extension"],
    [
      "no method",
      { extensions: { bazaar: { info: { input: { type: "http" } } } } },
      "invalid_info",
    ],
    [
      "a block over 32 KiB",
      { extensions: { bazaar: { info: { input }, more: "x".repeat(33 * 1024) } } },
      "too_large",
    ],
    ["no offer to payTo", { accepts: [{ ...offer, payTo: "GOTHER" }] }, "other_pay_to"],
    [
      "no offer on the network",
      { accepts: [{ ...offer, network: "stellar:pubnet" }] },
      "other_pay_to",
    ],
    [
      "an internal host behind a proxy",
      { resource: { url: "http://10.0.0.5/weather" } },
      "resource_not_public",
    ],
    [
      "a URL with a password",
      { resource: { url: "https://a:b@api.example.com/" } },
      "invalid_resource_url",
    ],
    [
      "an e-mail in the path without a template",
      { resource: { url: "https://api.example.com/screen/jan@x.pl" } },
      "email_in_url",
    ],
  ])("refuses %s for the catalog's reason", (_, over, reason) => {
    const paymentRequired = terms(over);
    expect(check(paymentRequired)).toMatchObject({ ok: false, reason });
    const inCatalog = listingFromSeller(paymentRequired as unknown as PaymentRequired, {
      url: (paymentRequired.resource as { url: string }).url,
      network,
      payTo,
    });
    expect(inCatalog).toMatchObject({ ok: false, reason });
  });

  // The facilitator refuses this URL only when it asks the seller, after the payment.
  it.each([false, true])(
    "refuses a public http URL as not_https, a proxy's scheme left in the terms (listLocal %s)",
    (listLocal) => {
      const paymentRequired = terms({ resource: { url: "http://api.example.com/weather" } });
      expect(validateListing(paymentRequired, { network, payTo, listLocal })).toEqual({
        ok: false,
        reason: "not_https",
        detail: "http://api.example.com/weather",
      });
    },
  );

  it("says in detail what is too large, and which field of an offer is missing", () => {
    expect(check(terms({ accepts: Array(9).fill(offer) }))).toEqual({
      ok: false,
      reason: "too_large",
      detail: "accepts",
    });
    expect(check(terms({ accepts: [{ ...offer, amount: undefined }] }))).toMatchObject({
      detail: expect.stringContaining("amount"),
    });
  });

  it.each([
    ["nothing", undefined],
    ["text", "402"],
    ["no resource", terms({ resource: undefined })],
    ["an offer without an amount", terms({ accepts: [{ ...offer, amount: undefined }] })],
    [
      "a malformed offer on another network",
      terms({ accepts: [offer, { ...offer, network: "eip155:8453", amount: undefined }] }),
    ],
    ["version 1", terms({ x402Version: 1 })],
  ])("answers unreadable_402 for %s, as the facilitator's own check does", (_, paymentRequired) => {
    expect(check(paymentRequired)).toMatchObject({ ok: false, reason: "unreadable_402" });
  });

  it("keeps a listing whose service name breaks its limit, without the name", () => {
    const answer = check(terms({ resource: { url, serviceName: "n".repeat(500) } }));
    expect(answer).toMatchObject({ ok: true, listing: { resource: url } });
    expect(answer.ok && answer.listing).not.toHaveProperty("serviceName");
  });

  it("checks a server on this machine with listLocal, which the catalog would refuse", () => {
    const local = terms({ resource: { url: "http://localhost:4021/weather" } });
    expect(check(local)).toMatchObject({ ok: false, reason: "resource_not_public" });
    expect(validateListing(local, { network, payTo, listLocal: true })).toMatchObject({ ok: true });
  });
});
