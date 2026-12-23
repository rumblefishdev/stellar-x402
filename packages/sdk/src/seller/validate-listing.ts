import { listingFromSeller, PaymentRequiredV2Schema } from "@stellar-x402/bazaar";
import type { PaymentRequired } from "@x402/core/types";
import type { DiscoveryResource } from "@x402/extensions/bazaar";

/**
 * Why the catalog would not list the route. The developer guide's "Troubleshooting" says how to fix
 * those the facilitator also sends with a settlement; the others:
 *
 * - `unreadable_402`: the terms don't have the shape of x402 version 2.
 * - `no_listing`: the terms have no `extensions.bazaar`.
 * - `other_pay_to`: no offer in the terms is on `network` and to `payTo`.
 * - `invalid_offer`: such an offer lacks a field or has a wrong one.
 */
export type ListingRefusal =
  | "unreadable_402"
  | "no_listing"
  | "other_pay_to"
  | "invalid_offer"
  | "invalid_extension"
  | "invalid_info"
  | "invalid_resource_url"
  | "resource_not_public"
  | "too_large"
  | "schema_too_complex"
  | "unsupported_version"
  | "internal_error";

export type ListingCheck =
  | {
      ok: true;
      /** The entry as the catalog would keep it: read its `resource`, the URL buyers will call. */
      listing: Omit<DiscoveryResource, "lastUpdated">;
      /** Fields of your offers that x402 doesn't have, which the catalog leaves out. */
      droppedFields: number;
      /** Your `routeTemplate` breaks the catalog's rules or doesn't match the URL, so it is unused. */
      routeTemplateIgnored: boolean;
    }
  | { ok: false; reason: ListingRefusal; detail?: string };

export interface ValidateListingOptions {
  /** The network you sell on, such as `stellar:testnet`. */
  network: string;
  /** The account you are paid at. */
  payTo: string;
  /** Also accept a local or private host, to check a server on your machine. The catalog doesn't. */
  listLocal?: boolean;
}

/**
 * Checks a route's 402 terms with the catalog's own rules, before anyone pays:
 *
 * ```ts
 * const response = await fetch("https://api.example.com/weather?city=Warsaw");
 * const terms = decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED") ?? "");
 * const check = validateListing(terms, { network: "stellar:testnet", payTo });
 * if (!check.ok) console.warn(`would not be listed: ${check.reason} ${check.detail ?? ""}`);
 * ```
 *
 * `paymentRequired` is the decoded terms (`decodePaymentRequiredHeader` from `@x402/core/http`). The
 * listing's URL is the terms' own `resource.url`, as in the catalog, since buyers send it back with
 * the payment: behind a proxy it can differ from the URL you called. Nothing is sent or paid, so
 * this doesn't show that the facilitator can reach the route.
 */
export function validateListing(
  paymentRequired: unknown,
  { network, payTo, listLocal }: ValidateListingOptions,
): ListingCheck {
  const parsed = PaymentRequiredV2Schema.safeParse(paymentRequired);
  if (!parsed.success) return { ok: false, reason: "unreadable_402", detail: parsed.error.message };
  // The terms as sent, not as parsed: the facilitator, too, only checks them with the schema.
  const terms = paymentRequired as PaymentRequired;
  const result = listingFromSeller(
    terms,
    { url: terms.resource.url, network, payTo },
    { listLocal },
  );
  if (!result.ok) {
    const { reason, detail } = result;
    return { ok: false, reason, ...(detail === undefined ? {} : { detail }) };
  }
  const { entry, droppedFields, routeTemplateIgnored } = result;
  return { ok: true, listing: entry.resource, droppedFields, routeTemplateIgnored };
}
