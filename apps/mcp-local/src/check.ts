import {
  checkPayment,
  MAX_AUTHORIZATION_LEDGERS,
  type PaymentCheck,
  type StellarNetwork,
} from "@rumblefishdev/stellar-x402/buyer";
import { StrKey } from "@stellar/stellar-sdk";
import { getRpcClient } from "@x402/stellar";
import { z } from "zod";
import { ToolError } from "./results.js";

const LEDGER = z.number().int().min(0).max(0xffff_ffff);

/** The check_payment tool's input: the `payment` of a `payment_unknown` or `payment_rejected`. */
export const CHECK_PAYMENT_INPUT = z
  .object({
    payment: z
      .object({
        network: z.string(),
        // An account or a contract: the auth entry's address, as the SDK reads it. The checksum
        // too: a mistyped one would fail in the read as an error to ask again about.
        payer: z
          .string()
          .refine(
            (payer) => StrKey.isValidEd25519PublicKey(payer) || StrKey.isValidContract(payer),
            "not a G… account or C… contract address",
          ),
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
      // A pair the SDK could not have produced, such as a mistyped signedLedger, would stretch
      // the window in which a missing nonce reads as not_settled.
      .refine(
        ({ signedLedger, expirationLedger }) =>
          signedLedger < expirationLedger &&
          expirationLedger <= signedLedger + MAX_AUTHORIZATION_LEDGERS,
        `expirationLedger must be above signedLedger, by at most ${MAX_AUTHORIZATION_LEDGERS}`,
      )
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
    .describe(
      "settled: the transaction hash, null when the RPC no longer keeps that ledger or it could " +
        "not be found in it",
    ),
  expirationLedger: z.number().optional().describe("pending: the last ledger it can land in"),
  seconds: z.number().optional().describe("pending: about when to ask again"),
};

/**
 * What the chain says about a payment this server sent, read within `timeoutMs`. A network this
 * server does not pay on is `invalid_input`; a read that fails or takes too long is
 * `upstream_error`, and the agent may ask again.
 */
export async function checkSentPayment(
  payment: z.infer<typeof CHECK_PAYMENT_INPUT>["payment"],
  network: StellarNetwork,
  rpcUrl: string | undefined,
  timeoutMs: number,
): Promise<PaymentCheck> {
  if (payment.network !== network) {
    throw new ToolError(
      "invalid_input",
      `This server pays on ${network} only, not on ${payment.network}.`,
    );
  }
  const rpc = () => getRpcClient(network, { url: rpcUrl });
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
