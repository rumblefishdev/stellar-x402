import { checkConfig, startCall, type BuyerConfig } from "./call.js";
import {
  outcomeUnknown,
  paymentFor,
  sellerRefused,
  settlementFailed,
  signPayment,
  transactionHash,
  type Payment,
} from "./pay.js";
import { isRecord, parsePaymentTerms } from "./terms.js";

/** Where x402's MCP transport carries a payment and its settlement, in `_meta`. */
const PAYMENT_META = "x402/payment";
const SETTLEMENT_META = "x402/payment-response";

/** The JSON-RPC error codes some sellers send the terms with, instead of an error result. */
const PAYMENT_REQUIRED_CODES: readonly unknown[] = [402, -32042];

/** A `tools/call`, as an MCP client takes it. */
export interface ToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** What of a tool's result is read here; the rest is returned as it came. */
export interface ToolCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface PayingToolCallConfig<Result extends ToolCallResult> extends BuyerConfig {
  /**
   * Calls the seller's tool, such as `(call) => client.callTool(call)` of an MCP client connected
   * to it. The unpaid call and the paid one go through it.
   */
  callTool: (call: ToolCall) => Promise<Result>;
}

/** Whether a value is a seller's 402 terms, readable or not. */
function isTerms(value: unknown): boolean {
  return isRecord(value) && "x402Version" in value && "accepts" in value;
}

/** The terms in an error result: in `structuredContent`, or as JSON in its first text. */
function termsInResult(result: ToolCallResult): unknown {
  if (!result.isError) return undefined;
  if (isTerms(result.structuredContent)) return result.structuredContent;
  const first: unknown = Array.isArray(result.content) ? result.content[0] : undefined;
  if (!isRecord(first) || first.type !== "text" || typeof first.text !== "string") return undefined;
  try {
    const terms: unknown = JSON.parse(first.text);
    return isTerms(terms) ? terms : undefined;
  } catch {
    return undefined; // The tool's own error text.
  }
}

/** The terms in a JSON-RPC error's data, directly or under `x402`. */
function termsInError(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, data } = error as { code?: unknown; data?: unknown };
  if (!PAYMENT_REQUIRED_CODES.includes(code) || !isRecord(data)) return undefined;
  return [data, data.x402].find(isTerms);
}

/**
 * Pays a seller's MCP tool as `createPayingFetch` pays an HTTP route: the same limits, budget,
 * `quoted` terms and errors. The tool is called unpaid; when it answers with payment terms, one
 * payment is signed and the same call is sent once more with it. The result comes back as the
 * seller sent it, with `payment` when one was sent. A tool's own error (`isError`) before a payment
 * is returned, not thrown, and so is one that was settled.
 *
 * A payment that is refused or fails is a `PaymentError`; what `callTool` throws before a payment
 * was sent is thrown as it is. A payment signed after `signal` aborted is never sent: its amount
 * goes back to the budget, and the signal's reason is thrown.
 */
export function createPayingToolCall<Result extends ToolCallResult>(
  config: PayingToolCallConfig<Result>,
): (call: ToolCall, options?: { signal?: AbortSignal }) => Promise<Result & { payment?: Payment }> {
  checkConfig(config);
  const { callTool } = config;

  return async (toolCall, { signal } = {}) => {
    if (toolCall._meta && PAYMENT_META in toolCall._meta) {
      throw new TypeError(
        `The call already carries a payment (_meta["${PAYMENT_META}"]); this makes the payment ` +
          "itself.",
      );
    }
    let terms: unknown;
    try {
      const unpaid = await callTool(toolCall);
      terms = termsInResult(unpaid);
      if (terms === undefined) return unpaid;
    } catch (error) {
      terms = termsInError(error);
      if (terms === undefined) throw error;
    }

    // One payment per `startCall`: a second one refused on it would give the first one's amount
    // back to the budget, though it was sent.
    const call = startCall(config);
    const { payload, paid, sent } = await signPayment(call, parsePaymentTerms(terms));
    if (signal?.aborted) {
      await call.giveBack();
      throw signal.reason;
    }

    let result: Result;
    try {
      result = await callTool({
        ...toolCall,
        _meta: { ...toolCall._meta, [PAYMENT_META]: payload },
      });
    } catch (error) {
      const again = termsInError(error);
      throw again === undefined
        ? outcomeUnknown(error, sent)
        : sellerRefused(JSON.stringify(again), sent);
    }
    const settlement = result._meta?.[SETTLEMENT_META];
    const settle = isRecord(settlement) ? settlement : undefined;
    if (settle?.success === false) throw settlementFailed(settle, sent);
    const transaction = settle?.success === true ? transactionHash(settle.transaction) : null;
    if (transaction === null) {
      const again = termsInResult(result);
      if (again !== undefined) throw sellerRefused(JSON.stringify(again), sent);
      if (result.isError) throw outcomeUnknown("a tool error without a settlement", sent);
    }
    return { ...result, payment: paymentFor(paid, transaction) };
  };
}
