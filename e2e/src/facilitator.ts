import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";

/** The deployed testnet facilitator. */
export const DEPLOYED_FACILITATOR_URL = "https://x402-facilitator.sorobanscan.com";

/**
 * The facilitator under test: the deployed testnet one unless `E2E_FACILITATOR_URL` names another.
 * An empty value counts as unset.
 */
export const FACILITATOR_URL = (
  process.env.E2E_FACILITATOR_URL || DEPLOYED_FACILITATOR_URL
).replace(/\/$/, "");

/**
 * The API key `/verify` and `/settle` need. Read from the shell only, so a key for the deployed
 * facilitator doesn't follow `E2E_FACILITATOR_URL` to another one by itself.
 */
const apiKey = process.env.E2E_API_KEY;
const keyHeader: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};

/** An HTTP answer: its status and its body, parsed when it is JSON. */
export interface Answer<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

/** Sends one request to the facilitator and reads the answer, whatever its status. */
export async function call<T = unknown>(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Answer<T>> {
  const hasBody = init.body !== undefined || init.rawBody !== undefined;
  const response = await fetch(`${FACILITATOR_URL}${path}`, {
    method: init.method ?? (hasBody ? "POST" : "GET"),
    headers: { ...(hasBody && { "content-type": "application/json" }), ...init.headers },
    body: init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the text itself is the body.
  }
  return { status: response.status, body: body as T, headers: response.headers };
}

/** The request body `/verify` and `/settle` take. */
function paymentRequest(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) {
  return { x402Version: 2, paymentPayload, paymentRequirements };
}

export const verify = (payload: PaymentPayload, requirements: PaymentRequirements) =>
  call<VerifyResponse>("/verify", {
    body: paymentRequest(payload, requirements),
    headers: keyHeader,
  });

export const settle = (payload: PaymentPayload, requirements: PaymentRequirements) =>
  call<SettleResponse>("/settle", {
    body: paymentRequest(payload, requirements),
    headers: keyHeader,
  });
