import { checkPayment, type CheckRpc, type PaymentCheck } from "@stellar-x402/sdk/buyer";
import { z } from "zod";
import { ToolError } from "./results.js";

const LEDGER = z.number().int().min(0).max(0xffff_ffff);

/** The check_payment tool's input: the `payment` of a `payment_unknown` or `payment_rejected`. */
export const CHECK_PAYMENT_INPUT = z
  .object({
    payment: z
      .object({
        network: z.string(),
        // An account or a contract: the auth entry's address, as the SDK reads it.
        payer: z.string().regex(/^[GC][A-Z2-7]{55}$/),
        payTo: z.string(),
        asset: z.string(),
        amount: z.string(),
        nonce: z
          .string()
          .regex(/^-?[0-9]{1,19}$/)
          .refine((nonce) => {
            const value = BigInt(nonce);
            return value >= -(2n ** 63n) && value < 2n ** 63n;
          }, "not a 64-bit integer"),
        signedLedger: LEDGER,
        expirationLedger: LEDGER,
      })
      .strict()
      .describe("The payment object from the payment_unknown or payment_rejected error, as it is"),
  })
  .strict();

export const CHECK_PAYMENT_OUTPUT = {
  status: z
    .enum(["settled", "pending", "not_settled", "unknown"])
    .describe(
      "settled: paid; pending: may still be paid, ask again after seconds; not_settled: never " +
        "paid, final; unknown: too long ago for the chain to tell",
    ),
  latestLedger: z.number().describe("The ledger the chain was read at"),
  ledger: z.number().nullable().optional().describe("settled: the ledger the payment landed in"),
  transaction: z
    .string()
    .nullable()
    .optional()
    .describe("settled: the transaction hash, null when the RPC no longer has it"),
  expirationLedger: z.number().optional().describe("pending: the last ledger it can land in"),
  seconds: z.number().optional().describe("pending: about when to ask again"),
};

/**
 * What the chain says about a payment this server sent, read through `rpc` within `timeoutMs`. A
 * network this server does not pay on is `invalid_input`; a read that fails or takes too long is
 * `upstream_error`, and the agent may ask again.
 */
export async function checkSentPayment(
  payment: z.infer<typeof CHECK_PAYMENT_INPUT>["payment"],
  networks: readonly string[],
  rpc: ((network: string) => CheckRpc) | undefined,
  timeoutMs: number,
): Promise<PaymentCheck> {
  if (!networks.includes(payment.network)) {
    throw new ToolError(
      "invalid_input",
      `This server pays on ${networks.join(", ")} only, not on ${payment.network}.`,
    );
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([checkPayment(payment, { rpc }), timeout]);
  } catch (error) {
    throw new ToolError(
      "upstream_error",
      "The network could not be read; nothing is known yet. Ask again.",
      String(error),
    );
  } finally {
    clearTimeout(timer);
  }
}
