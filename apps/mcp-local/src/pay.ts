import { LIMITS } from "@stellar-x402/bazaar";
import {
  createPayingFetch,
  PaymentError,
  type BudgetStore,
  type BuyerRpc,
  type CheckRpc,
} from "@stellar-x402/sdk/buyer";
import { x402Client, x402HTTPClient, type SchemeRegistration } from "@x402/core/client";
import { z } from "zod";
import { checkUrl, guardedFetch, type SellerLimits } from "@stellar-x402/seller-fetch";
import { asToolError, ToolError } from "./results.js";
import { countDaily, refundDaily } from "./daily.js";
import { LISTING, quotedOffers, type Listing } from "./listing.js";

/** The call_paid_http tool's input and output, as server.ts registers it. */
export const CALL_PAID_HTTP_INPUT = z
  .object({
    url: z
      .string()
      .describe("Resource URL with its query, e.g. https://api.example.com/x?city=Warsaw"),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    body: z.string().optional().describe("JSON request body"),
    listing: LISTING.optional(),
  })
  .strict();

export const CALL_PAID_HTTP_OUTPUT = {
  status: z.number(),
  listingCheck: z
    .enum(["passed", "none"])
    .describe(
      "passed: the listing was for this call, and any payment was held to it; none: no " +
        "listing, so only the limits held",
    ),
  contentType: z.string().nullable(),
  body: z.string(),
  payment: z
    .object({
      transaction: z
        .string()
        .nullable()
        .describe("Null when the seller sent no settlement it could show"),
      network: z.string(),
      asset: z.string(),
      amount: z.string().describe("Paid, in the asset's smallest unit"),
    })
    .optional(),
};

export interface PaymentConfig {
  /** Scheme clients holding the buyer's key; the CLI registers `ExactStellarScheme` for testnet only. */
  schemes: SchemeRegistration[];
  /** The buyer's public address, the address those schemes sign for; it keys the daily record. */
  payer: string;
  /**
   * Per asset contract, in atomic units: the largest price one call may pay and the budget for one
   * UTC day, shared by every process using `dailyDir`.
   */
  assets: Record<string, { maxPerCall: bigint; daily: bigint }>;
  /** The directory holding `spent.sqlite`, the database of what was spent per day. */
  dailyDir: string;
  /** The clock that decides the day; tests set it, the server uses the system's. */
  now?: () => Date;
  /**
   * A network's RPC: its latest ledger before signing, and what `check_payment` reads. Tests set it;
   * by default the SDK's.
   */
  rpc?: (network: string) => BuyerRpc & CheckRpc;
}

export interface PaidResponse {
  status: number;
  /**
   * `passed`: the listing was for this call, and a payment, if the seller asked for one, was held
   * to it (a seller that answers without a 402 is paid nothing, so nothing was compared);
   * `none`: no listing came with the call.
   */
  listingCheck: "passed" | "none";
  contentType: string | null;
  body: string;
  /**
   * Present when a payment was sent. `transaction` is null when the seller answered without a
   * settlement it could show: the response is still what was paid for.
   */
  payment?: { transaction: string | null; network: string; asset: string; amount: string };
}

/** The daily database failed under the SDK's budget: told from a signing failure by this class. */
class DailyDatabaseError extends Error {}

/** The daily database could not be read or written, so how much is left today is unknown: pay nothing. */
function dailyDatabaseFailed(error: unknown): ToolError {
  return new ToolError(
    "payment_failed",
    "The daily budget database cannot be read or written, so nothing is paid.",
    String(error),
  );
}

/**
 * The SDK's budget store over the daily database (`daily.ts`), which every server process of the
 * buyer shares. The day's spending is read and the amount recorded in one transaction, so processes
 * paying at the same moment never pass the day together.
 */
function dailyBudget(dir: string, log: (message: string) => void): BudgetStore {
  return {
    count(entry, amount, daily) {
      try {
        return countDaily(dir, entry, amount, daily);
      } catch (error) {
        throw new DailyDatabaseError(String(error), { cause: error });
      }
    },
    giveBack(entry, amount) {
      try {
        refundDaily(dir, entry, amount);
      } catch (refundError) {
        // The amount stays counted for today: too strict, never too loose.
        log(
          `call_paid_http: could not give back ${amount} to the daily budget (${String(refundError)})`,
        );
      }
    },
  };
}

/** The refusals of a seller whose live terms are not the listing's the agent passed. */
const LISTING_REFUSALS: ReadonlySet<string> = new Set([
  "payto_changed",
  "price_raised",
  "terms_changed",
]);

/** What an agent does with a payment that left and may have settled. */
const CHECK_IT =
  "Do not pay again for the same thing before check_payment, with this error's payment, says " +
  "not_settled.";

/**
 * An agent told no by the listing would most often call again without it, and pay the very terms
 * it was refused: the message says not to.
 */
const NOT_WITHOUT_LISTING =
  "Nothing was signed. Choose another listing; do not call again without this one, which would " +
  "pay the seller's new terms.";

/**
 * The tool error for what the SDK's paying fetch threw, or `undefined` when it is not the SDK's: a
 * seller-fetch refusal before any payment passes through it unchanged. The code and the message
 * are the SDK's; what a seller or a library wrote (`cause`) goes to the log only.
 */
function paymentToolError(error: unknown, deadline: AbortSignal): ToolError | undefined {
  // A payment signed after the deadline is never sent: the SDK gives the amount back and throws
  // the deadline's own reason. A refusal, not a payment of unknown outcome.
  if (deadline.aborted && error === deadline.reason) {
    return new ToolError(
      "upstream_error",
      "The time limit passed before the payment was sent; nothing was sent.",
    );
  }
  if (!(error instanceof PaymentError)) return undefined;
  if (LISTING_REFUSALS.has(error.code)) {
    return new ToolError(error.code, `${error.message} ${NOT_WITHOUT_LISTING}`);
  }
  const { cause, payment } = error;
  if (cause instanceof DailyDatabaseError) return dailyDatabaseFailed(cause.cause);
  const message = payment ? `${error.message} ${CHECK_IT}` : error.message;
  if (cause === undefined) return new ToolError(error.code, message, undefined, payment);
  const below = asToolError(cause);
  const detail =
    typeof cause === "string"
      ? cause
      : below
        ? `${below.code}: ${below.detail ?? below.message}`
        : String(cause);
  return new ToolError(error.code, message, detail, payment);
}

export async function callPaidHttp(
  request: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    body?: string;
    listing?: Listing;
  },
  config: PaymentConfig,
  limits: SellerLimits,
  log: (message: string) => void,
): Promise<PaidResponse> {
  const url = checkUrl(request.url, limits.allowInsecureLocal);
  // A GET carries no body: fetch would throw, and the mistake is the agent's input, not the seller.
  if (request.method === "GET" && request.body !== undefined) {
    throw new ToolError("invalid_input", "A GET request cannot carry a body.");
  }
  const quoted = request.listing && quotedOffers(request.listing, url.href, request.method);
  const listingCheck = quoted ? "passed" : "none";

  // One deadline for the call's requests, the unpaid one and the paid retry. Signing is not cut off:
  // a signature that comes after the deadline is never sent, and the amount goes back.
  const deadline = AbortSignal.timeout(limits.timeoutMs);
  // The limits, the daily budget and the payment itself are the SDK's (`@stellar-x402/sdk/buyer`),
  // over this server's guarded fetch and its daily database.
  const pay = createPayingFetch({
    schemes: config.schemes,
    payer: config.payer,
    assets: config.assets,
    budget: dailyBudget(config.dailyDir, log),
    now: config.now,
    rpc: config.rpc,
    quoted,
    fetch: guardedFetch(limits, deadline),
  });
  let response;
  try {
    response = await pay(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: deadline,
    });
  } catch (error) {
    throw paymentToolError(error, deadline) ?? error;
  }

  const body = await response.text();
  const contentType = response.headers.get("content-type")?.slice(0, LIMITS.mimeTypeChars) ?? null;
  const { payment } = response;
  if (!payment) {
    if (response.ok) return { status: response.status, listingCheck, contentType, body };
    if (response.status === 404) {
      throw new ToolError("resource_not_found", "The seller has no resource at this URL.");
    }
    throw new ToolError("upstream_error", `The seller answered ${response.status}.`);
  }
  if (payment.transaction === null) {
    // The answer is what was paid for; the log says why it carries no transaction.
    if (response.headers.has("PAYMENT-RESPONSE")) {
      try {
        new x402HTTPClient(new x402Client()).getPaymentSettleResponse((name) =>
          response.headers.get(name),
        );
      } catch (error) {
        log(`call_paid_http: ${url} sent a settlement that cannot be read (${String(error)})`);
      }
    }
    log(`call_paid_http: paid ${url} but the seller sent no settlement it could show`);
  }
  return { status: response.status, listingCheck, contentType, body, payment };
}
