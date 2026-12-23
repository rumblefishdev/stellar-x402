import { x402HTTPClient } from "@x402/core/client";
import { MAX_CONTROL_PLANE_RESPONSE_BYTES, readLimitedText } from "@x402/core/http";
import { checkConfig, startCall, type BuyerConfig } from "./call.js";
import {
  cannotPay,
  outcomeUnknown,
  paymentFor,
  sellerRefused,
  settlementFailed,
  signPayment,
  transactionHash,
  type Payment,
} from "./pay.js";
import { readPaymentTerms } from "./terms.js";

export interface PayingFetchConfig extends BuyerConfig {
  /**
   * The fetch every request goes through, the unpaid one and the paid retry; the global one by
   * default. A caller that fetches URLs it did not choose passes a guarded one here.
   */
  fetch?: typeof fetch;
}

/** The seller's answer; `payment` is present when a payment was sent for it. */
export type PaidResponse = Response & { payment?: Payment };

/** The headers that carry a signed payment, in x402 v2 and v1. */
const PAYMENT_HEADERS = ["PAYMENT-SIGNATURE", "X-PAYMENT"];

/**
 * A `fetch` that pays a seller's 402 within the config's limits and returns the seller's answer.
 * A payment that is refused or fails is a `PaymentError`; an answer without a payment, a 404 or a
 * 500 among them, is returned as it is, and a failure of the underlying fetch before any payment
 * was sent is thrown as it is. A request that already carries a payment header is a `TypeError`,
 * thrown before anything is counted.
 *
 * A request's `signal` is honored before the payment leaves: a payment signed after it aborted is
 * never sent, its amount goes back to the budget, and the signal's reason is thrown.
 */
export function createPayingFetch(
  config: PayingFetchConfig,
): (...args: Parameters<typeof fetch>) => Promise<PaidResponse> {
  checkConfig(config);
  const baseFetch = config.fetch ?? globalThis.fetch;

  return async (input, init) => {
    const request = new Request(input, init);
    // A payment header of the caller's own would be sent with the unpaid request and overwritten
    // on the paid one: refused here, before anything is counted.
    if (PAYMENT_HEADERS.some((name) => request.headers.has(name))) {
      throw new TypeError(
        "The request already carries a payment header (PAYMENT-SIGNATURE or X-PAYMENT); this " +
          "fetch makes the payment itself.",
      );
    }
    // The paid retry is this request again, so its body is kept before the first send uses it.
    const retry = request.clone();
    // The caller's own signal, not a request's copy of it: a clone's signal follows the original
    // only loosely.
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const call = startCall(config);
    const http = new x402HTTPClient(call.client);

    // Nothing is signed yet: a failure of the fetch is the caller's to read, as it is.
    const unpaid = await baseFetch(request);
    if (unpaid.status !== 402) return unpaid;

    // The terms are in a header. The body is read to its end all the same, so that the connection
    // can be used again; one too large is thrown as it is, as the fetch's other failures before
    // paying.
    await readLimitedText(unpaid, MAX_CONTROL_PLANE_RESPONSE_BYTES);
    const terms = readPaymentTerms(unpaid);

    const { payload, paid, sent } = await signPayment(call, terms);
    let paymentHeaders;
    try {
      paymentHeaders = http.encodePaymentSignatureHeader(payload);
    } catch (error) {
      // Signed, never sent: an x402 version this library cannot put in a header.
      await call.giveBack();
      throw cannotPay(error);
    }
    for (const [name, value] of Object.entries(paymentHeaders)) retry.headers.set(name, value);
    retry.headers.set("Access-Control-Expose-Headers", "PAYMENT-RESPONSE,X-PAYMENT-RESPONSE");

    // Past the caller's deadline the request would be cut off before it connects: nothing is
    // sent, so the amount goes back and this is not a payment of unknown outcome.
    if (signal?.aborted) {
      await call.giveBack();
      throw signal.reason;
    }
    let response: Response;
    try {
      response = await baseFetch(retry);
    } catch (error) {
      throw outcomeUnknown(error, sent);
    }

    // A 402 again is read now, within the same bound as the first, for the cause of a refusal.
    let refusedBody = "";
    if (response.status === 402) {
      try {
        refusedBody = await readLimitedText(response, MAX_CONTROL_PLANE_RESPONSE_BYTES);
      } catch (error) {
        throw outcomeUnknown(error, sent);
      }
      response = new Response(refusedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    let settle;
    // Why a `PAYMENT-RESPONSE` could not be read, for the cause of an answer without a settlement.
    let unreadable = "";
    try {
      settle = http.getPaymentSettleResponse((name) => response.headers.get(name));
    } catch (error) {
      if (response.headers.has("PAYMENT-RESPONSE")) unreadable = `, unreadable: ${String(error)}`;
      // A seller that answers 402 again without a settlement refused the payment before settling it.
      if (response.status === 402) {
        throw sellerRefused(refusedBody, sent);
      }
    }
    if (settle && !settle.success) throw settlementFailed(settle, sent);
    const transaction = transactionHash(settle?.transaction);
    if (transaction === null && !response.ok) {
      throw outcomeUnknown(`status ${response.status} without a settlement${unreadable}`, sent);
    }
    return Object.assign(response, { payment: paymentFor(paid, transaction) });
  };
}
