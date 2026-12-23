import { decodePaymentRequiredHeader } from "@x402/core/http";
import { PaymentRequirementsV2Schema } from "@x402/core/schemas";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { PaymentError } from "./errors.js";

/** A seller's 402 terms. `resource` is absent when the seller's own can't be read. */
export type PaymentTerms = Omit<PaymentRequired, "resource"> &
  Partial<Pick<PaymentRequired, "resource">>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unreadable(cause: string): PaymentError {
  return new PaymentError(
    "unsupported_payment",
    "The seller's 402 carries no payment terms that can be read.",
    { cause },
  );
}

/** The seller's description of the resource without the fields of a wrong type. */
function readResource(resource: unknown): PaymentRequired["resource"] | undefined {
  if (!isRecord(resource) || typeof resource.url !== "string" || !resource.url) return undefined;
  const kept = { ...resource };
  for (const name of ["description", "mimeType", "serviceName", "iconUrl"])
    if (typeof kept[name] !== "string") delete kept[name];
  if (!Array.isArray(kept.tags) || !kept.tags.every((tag) => typeof tag === "string"))
    delete kept.tags;
  return kept as unknown as PaymentRequired["resource"];
}

/**
 * The payment terms in a seller's 402 answer: what `createPayingFetch` pays from, so a caller that
 * shows them before a payment shows what a payment would see. Only what paying needs is required,
 * x402 version 2 and one whole offer. A field that only describes the resource never hides a
 * payable offer: one of a wrong type is left out, as is a broken offer. The rest is as the seller
 * sent it, text of any length included: data, never instructions, for an agent that reads it.
 *
 * Terms without such an offer are a `PaymentError` with the code `unsupported_payment`.
 */
export function readPaymentTerms(response: Pick<Response, "headers">): PaymentTerms {
  let terms: unknown;
  try {
    terms = decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED") ?? "");
  } catch (error) {
    throw unreadable(String(error));
  }
  return parsePaymentTerms(terms);
}

/** The same reading of terms that came decoded, as an MCP tool sends them. */
export function parsePaymentTerms(terms: unknown): PaymentTerms {
  if (!isRecord(terms) || terms.x402Version !== 2) throw unreadable("not x402 version 2");
  const offers: unknown[] = Array.isArray(terms.accepts) ? terms.accepts : [];
  // Each offer as sent, not as parsed: the seller compares the paid one with its own.
  const accepts = offers.filter(
    (offer): offer is PaymentRequirements => PaymentRequirementsV2Schema.safeParse(offer).success,
  );
  if (accepts.length === 0) throw unreadable("no whole offer in accepts");

  const { error, resource: described, extensions, ...rest } = terms;
  const resource = readResource(described);
  return {
    ...rest,
    x402Version: 2,
    accepts,
    ...(typeof error === "string" ? { error } : {}),
    ...(resource ? { resource } : {}),
    ...(isRecord(extensions) ? { extensions } : {}),
  };
}
