import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { PaymentPayloadV2Schema } from "@stellar-x402/bazaar";
import { PaymentRequirementsV2Schema } from "@x402/core/schemas";
import type {
  SettleResponse as X402SettleResponse,
  VerifyResponse as X402VerifyResponse,
} from "@x402/core/types";
import { z } from "zod";

/**
 * The OpenAPI description of `/verify` and `/settle` (`app.ts`), and of the schemas the other
 * routes share with them. `scripts/openapi.ts` writes `openapi.json` from it. The document
 * describes the one public address, so the router's own 502 is listed too (ADR 0016).
 */

const ErrorBody = z
  .object({
    error: z.string().meta({
      description:
        "A stable code: `bad_request`, `missing_api_key`, `invalid_api_key`, `not_found`, `payload_too_large`, `unsupported_media_type`, `too_many_requests`, `internal_error`, `rpc_unavailable`, `store_unavailable`, `search_model_unavailable`, `facilitator_unavailable`, `no_lease` or `shutting_down`.",
      example: "bad_request",
    }),
    param: z.string().optional().meta({
      description: "The query parameter a `400` or `503` from `/discovery/*` is about.",
    }),
  })
  .meta({
    id: "Error",
    description:
      "Every answer that is not a `200`: a code, and for a bad query parameter its name.",
  });

/** A non-`200` answer: its description and an example of its `Error` body. */
export function errorResponse(description: string, example: z.infer<typeof ErrorBody>) {
  return { description, content: { "application/json": { schema: ErrorBody, example } } };
}

/*
 * The request bodies are the schemas `parsePaymentRequest` (`app.ts`) reads them with, and only the
 * texts are added here, but for `amount`'s digits and what `exact` puts in `payload`: a field that x402
 * adds or changes reaches the document by itself.
 */

/** The payment's `resource`, inside its `nullish()`. */
const resourceSchema = PaymentPayloadV2Schema.shape.resource.unwrap().unwrap();
const resourceFields = resourceSchema.shape;
const ResourceInfo = resourceSchema
  .extend({
    url: resourceFields.url.meta({
      description: "The resource's address.",
      example: "https://api.example.com/weather",
    }),
    description: resourceFields.description.meta({
      description:
        "What the resource does, in the seller's words. A catalog listing shows it, cut to 500 characters.",
      example: "Current temperature for a city",
    }),
    mimeType: resourceFields.mimeType.meta({
      description: "The media type of the resource's answer. A catalog listing shows it.",
      example: "application/json",
    }),
    serviceName: resourceFields.serviceName.meta({
      description:
        "The seller's name for its service. A catalog listing shows it when it is 1 to 32 printable ASCII characters, and leaves it out otherwise.",
    }),
    tags: resourceFields.tags.meta({
      description:
        "Short tags for the service. A catalog listing keeps up to 5, each 1 to 32 printable ASCII characters and none twice, and leaves the rest out.",
    }),
    iconUrl: resourceFields.iconUrl.meta({
      description:
        "The address of the service's icon. A catalog listing shows it when it is an `https` address on a public host name, at most 2048 characters, and leaves it out otherwise.",
    }),
  })
  .meta({
    id: "ResourceInfo",
    description: "The resource the payment is for, as the seller described it.",
  });

const requirementsFields = PaymentRequirementsV2Schema.shape;
export const PaymentRequirements = PaymentRequirementsV2Schema.extend({
  scheme: requirementsFields.scheme.meta({
    description: "The payment scheme. This facilitator settles `exact`.",
    example: "exact",
  }),
  network: requirementsFields.network.meta({
    description:
      "The network, as a CAIP-2 id: `stellar:testnet` or `stellar:pubnet`. `GET /supported` lists the ones this address serves.",
    example: "stellar:testnet",
  }),
  // The digits are `parsePaymentRequest`'s own check, on `paymentRequirements` alone: written twice.
  amount: requirementsFields.amount.regex(/^\d+$/).meta({
    description:
      "The price in the token's smallest unit, as digits. USDC has 7 decimals on Stellar, so `10000` is 0.001 USDC.",
    example: "10000",
  }),
  asset: requirementsFields.asset.meta({
    description:
      "The token's contract address (`C…`): a Stellar Asset Contract or another SEP-41 token.",
    example: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  }),
  payTo: requirementsFields.payTo.meta({
    description:
      "The seller's address, which receives the payment. For a classic asset it must hold a trustline to it.",
    example: "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3",
  }),
  maxTimeoutSeconds: requirementsFields.maxTimeoutSeconds.meta({
    description:
      "How long the buyer's signature may stay valid, in seconds. At most 300; a larger value is refused.",
    example: 300,
  }),
  extra: requirementsFields.extra.meta({
    description:
      "Scheme data. `areFeesSponsored: true` says the facilitator pays the network fee, as `GET /supported` advertises.",
    example: { areFeesSponsored: true },
  }),
}).meta({
  id: "PaymentRequirements",
  description:
    "What a payment must pay: one entry of the `accepts` list in the seller's `402` answer.",
});

/** `payload` is any object to x402's schema; this is what the `exact` scheme puts there. */
const StellarExactPayload = z
  .object({
    transaction: z.string().meta({
      description:
        "The transaction the buyer built, as base64 XDR: one call of the token's `transfer`, with the buyer's signed authorization entry. The facilitator rebuilds it on an account of its own and pays its fee.",
      example: "AAAAAgAAAAA...",
    }),
  })
  .meta({ id: "StellarExactPayload", description: "The `exact` scheme's payload on Stellar." });

const payloadFields = PaymentPayloadV2Schema.shape;
const PaymentPayload = PaymentPayloadV2Schema.extend({
  x402Version: payloadFields.x402Version.meta({
    description: "The protocol version the buyer paid under. Only `2` is accepted.",
    example: 2,
  }),
  resource: ResourceInfo.nullish(),
  accepted: PaymentRequirements,
  payload: StellarExactPayload,
  extensions: payloadFields.extensions.meta({
    description:
      "Extension data the buyer's client echoes from the seller's `402` answer. With a `bazaar` entry, a successful settlement lists the resource in the catalog.",
  }),
}).meta({
  id: "PaymentPayload",
  description:
    "What the buyer sent with its paid request, in the `PAYMENT-SIGNATURE` header: the requirement it chose and the transaction it signed. The seller passes it on unchanged.",
});

const PaymentRequest = z
  .object({
    x402Version: z.literal(2).meta({
      description: "The protocol version. Only `2` is accepted.",
      example: 2,
    }),
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  })
  .meta({
    id: "PaymentRequest",
    description:
      "The body of `/verify` and `/settle`: an x402 version 2 payment and the requirements it must meet.",
  });

/** The fields of an x402 answer, but for the two this facilitator never sends. */
type AnswerFields<Answer> = Record<
  Exclude<keyof Answer, "extensions" | "extensionResponses">,
  z.ZodType
>;

const VerifyResponse = z
  .object({
    isValid: z.boolean().meta({
      description: "Whether the payment meets the requirements and would settle now.",
      example: true,
    }),
    invalidReason: z.string().optional().meta({
      description:
        "Why the payment was refused, as a stable code: an `invalid_exact_stellar_*` reason, `invalid_network`, or a `settle_exact_stellar_breaker_open_*` reason while settlements of this payer, recipient or asset keep failing on chain. Absent when `isValid` is true.",
    }),
    invalidMessage: z.string().optional().meta({
      description:
        "The refusal in a sentence, for a person. Not stable: read `invalidReason` in code.",
    }),
    payer: z.string().optional().meta({
      description: "The buyer's address, when the payment names one.",
      example: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    }),
    extra: z
      .looseObject({
        reason: z.string().optional().meta({
          description:
            "Our own code next to upstream's standard `invalidReason`, when the payment uses one of the facilitator's accounts: `invalid_exact_stellar_payload_channel_account` (a channel account) or `invalid_exact_stellar_payload_facilitator_muxed` (the facilitator's address in muxed form).",
          example: "invalid_exact_stellar_payload_channel_account",
        }),
      })
      .optional()
      .meta({
        description:
          "Details that go with the reason. On a refusal, `expirationLedger`: the last ledger in which the buyer's signature is valid, after which a new payment may be signed. Absent for a network this address doesn't serve (`invalid_network`): nothing was checked or recorded.",
      }),
  } satisfies AnswerFields<X402VerifyResponse>)
  .meta({ id: "VerifyResponse", description: "The verdict of `/verify`." });
export type VerifyAnswer = z.infer<typeof VerifyResponse>;

const SettleResponse = z
  .object({
    success: z.boolean().meta({
      description:
        "Whether the payment is final on chain and this call is the one that gets its success. Answered `true` once per payment.",
      example: true,
    }),
    transaction: z.string().meta({
      description:
        "The hash of the transaction, 64 hex digits. Empty when nothing was sent. On a failure it is the last hash stored for the payment, which may never have reached the network.",
      example: "3f1c8a6d2b9e4f70a1c5d8e2b7f4a9c0d3e6f1a2b5c8d7e0f9a4b3c2d1e0f6a7",
    }),
    network: z.string().meta({
      description: "The network the payment was for.",
      example: "stellar:testnet",
    }),
    payer: z.string().optional().meta({
      description: "The buyer's address.",
      example: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    }),
    amount: z.string().optional().meta({
      description:
        'With `upto` only: the amount charged, in the token\'s smallest unit; `"0"` when nothing was sent.',
      example: "1500",
    }),
    errorReason: z.string().optional().meta({
      description:
        "Why the payment did not settle, as a stable code: `settlement_pending`, a `settle_exact_stellar_*` reason, one of the checks' `invalid_exact_stellar_*` reasons, `invalid_network` or `unexpected_settle_error`. Absent on success.",
    }),
    errorMessage: z.string().optional().meta({
      description:
        "The failure in a sentence, for a person. Not stable: read `errorReason` and `extra` in code.",
    }),
    extra: z
      .looseObject({
        retryable: z.boolean().optional().meta({
          description:
            "`true`: nothing was sent, so send the same payment again as it is. `false`: this payment ended, and a new one must be signed, but only once `expirationLedger` has closed.",
        }),
        expirationLedger: z.number().int().optional().meta({
          description:
            "The last ledger in which the buyer's signature is valid. Until it has closed, the payment can still land; a new payment signed before then could charge the buyer twice.",
        }),
        resetsAt: z.iso.datetime().optional().meta({
          description:
            "With `settle_exact_stellar_quota_exhausted` only: when the account's payments for the month come back, the start of the next calendar month in UTC, as RFC 3339 without fractional seconds.",
          example: "2026-12-01T00:00:00Z",
        }),
      })
      .optional()
      .meta({
        description:
          "What to do after a failed settlement. Absent on success. A refusal by the checks carries `expirationLedger` alone. Absent too for a network this address doesn't serve (`invalid_network`): nothing was checked or recorded.",
      }),
  } satisfies AnswerFields<X402SettleResponse>)
  .meta({ id: "SettleResponse", description: "The outcome of `/settle`." });
export type SettleAnswer = z.infer<typeof SettleResponse>;

/** The 400 of both routes: the body is not an x402 version 2 request. */
const BAD_REQUEST =
  "The body is not an x402 version 2 request: malformed JSON, a missing or mistyped field, an `amount` that is not digits, or a body nested too deeply";
/** body-parser's 413 and 415, the same on both routes. */
const PAYLOAD_TOO_LARGE = "The body is larger than 65,536 bytes";
const UNSUPPORTED_MEDIA_TYPE =
  "The body's charset or `Content-Encoding` is one the facilitator doesn't read. Send UTF-8 JSON, not compressed";
const TOO_MANY_REQUESTS =
  "The caller is over its budget for this route. `Retry-After` gives the seconds until the window ends; the other routes still answer";

/** The router's 502 on a route that only reads: it got no answer from the network's facilitator. */
export const FACILITATOR_UNAVAILABLE =
  "The network's facilitator gave no answer. Send the same request again";

export function register(registry: OpenAPIRegistry): void {
  registry.registerComponent("securitySchemes", "api_key", {
    type: "http",
    scheme: "bearer",
    description:
      "The seller's API key, `x402_` and 43 characters, sent as `Authorization: Bearer <key>`. Required on `/verify` and `/settle` for `stellar:pubnet`, and on `/settle` for a facilitator-delegated `upto` payment on any network; otherwise, for any other network, the header is not read. One active key per account, from the dashboard at `https://sorobanscan.com/api/dashboard/x402`. A revoked key stops working from the next request.",
  });

  registry.registerPath({
    method: "post",
    path: "/verify",
    tags: ["payments"],
    summary: "`POST /verify` — check a payment without settling it.",
    description:
      "Checks that the payment the buyer signed pays what the requirements ask: the scheme, the network, the asset, the amount, the recipient and the expiry of the buyer's signature, and that the transaction would succeed on chain. Nothing is sent to the network, and a valid payment can be verified any number of times.\n\nA refusal is recorded: the same payment never settles through this facilitator afterwards, even once it would pass, and sent again it gets the recorded answer without the checks. `extra.expirationLedger` is the last ledger in which the buyer's signature can still land, and the buyer signs a new payment only once that ledger has closed. Three refusals are not recorded: one while a breaker is open (`settle_exact_stellar_breaker_open_*`), one of a payload that names no payer and nonce, and one of a payment whose signature expires more than 720 ledgers (about an hour) ahead, whose `invalidMessage` says until which ledger the payment may still settle.\n\n`invalid_exact_stellar_pay_to_balance_missing`: `payTo` is a contract address (`C…`) that holds no balance of this token, a Stellar Asset Contract, yet, and the payment that would create one costs more in fees than the facilitator pays. The seller sends `payTo` a first amount of the token from its own account, once; the buyer then signs a new payment, after `extra.expirationLedger` has closed.\n\nEvery verdict is a `200`: read `isValid`, never the status. A refused payment carries `invalidReason`, a stable code, and often `invalidMessage`, a sentence for a person. A `503` gives no verdict: `rpc_unavailable` when no Stellar RPC judged the payment, `store_unavailable` when a refusal could not be recorded. The same request may be sent again after `Retry-After`.\n\nA request whose `paymentRequirements.network` is `stellar:pubnet` must carry an API key as `Authorization: Bearer <key>`. A request for any other network needs none, and its `Authorization` header is not read.\n\nEach caller may send 600 requests a minute. A caller is its IP address (an IPv6 one counts by its /56), or the API key's owner for `stellar:pubnet`. A seller's server calls this route for all of its buyers, so the budget is a budget per seller.",
    operationId: "verify",
    security: [{}, { api_key: [] }],
    request: {
      body: {
        required: true,
        description:
          "The payment the buyer sent and the requirements the seller set for the resource. At most 65,536 bytes, and not compressed: the network of a compressed body can't be read, so the default network answers it.",
        content: { "application/json": { schema: PaymentRequest } },
      },
    },
    responses: {
      200: {
        description: "The verdict, valid or not",
        content: { "application/json": { schema: VerifyResponse } },
      },
      400: errorResponse(BAD_REQUEST, { error: "bad_request" }),
      401: errorResponse(
        "A request for `stellar:pubnet` without an active API key: `missing_api_key` with no `Authorization` header, `invalid_api_key` for another scheme, a malformed key, an unknown key or a revoked one. Answered with `WWW-Authenticate: Bearer`. Nothing was checked, and the request counts in no rate limit",
        { error: "missing_api_key" },
      ),
      413: errorResponse(PAYLOAD_TOO_LARGE, { error: "payload_too_large" }),
      415: errorResponse(UNSUPPORTED_MEDIA_TYPE, { error: "unsupported_media_type" }),
      429: errorResponse(TOO_MANY_REQUESTS, { error: "too_many_requests" }),
      500: errorResponse("An error of the facilitator's. Send the same request again", {
        error: "internal_error",
      }),
      502: errorResponse(FACILITATOR_UNAVAILABLE, { error: "facilitator_unavailable" }),
      503: errorResponse(
        "No verdict. `rpc_unavailable`: no Stellar RPC judged the payment. `store_unavailable`: the refusal could not be recorded within 2 seconds, and answering it unrecorded would invite a second signature. Send the same request again after `Retry-After` (5 seconds)",
        { error: "rpc_unavailable" },
      ),
    },
  });

  registry.registerPath({
    method: "post",
    path: "/settle",
    tags: ["payments"],
    summary: "`POST /settle` — settle a payment on chain.",
    description:
      "Runs the checks of `/verify` again, then submits the buyer's signed transfer to Stellar and waits for it to be final. The facilitator pays the network fee.\n\nEvery outcome is a `200`: read `success`, never the status. `success: true` is answered once per payment. Every later call with the same payment gets `settle_exact_stellar_already_settled`, so one payment unlocks one response from the seller.\n\nWhen `success` is false, `errorReason` says what happened and `transaction` says whether anything reached the network:\n\n- `settlement_pending`: sent and not final yet, or not signed yet. Send the same request again, or look the hash up.\n- A reason with `extra.retryable: true`: nothing was sent. Send the same payment again, as it is, while the network's latest ledger is at most `extra.expirationLedger - 2`.\n- A reason with `extra.retryable: false` and `extra.expirationLedger`: the payment ended. The buyer signs a new payment only once that ledger has closed; before it, the first one could still land and charge the buyer twice.\n- `invalid_exact_stellar_*` and `invalid_network`: the checks refused the payment before anything was sent. The refusal is recorded as on `/verify`, so the same payment gets the same answer again: fix what the reason names, and the buyer signs a new payment once `extra.expirationLedger` has closed. `invalid_exact_stellar_pay_to_balance_missing` is one of them, as on `/verify`.\n\nOn `stellar:pubnet` every settlement counts in the account of the API key's owner, by its plan: payments in a calendar month (UTC), and fees in any 24 hours. A payment counts once the network has charged a fee for it, a failed one too, and while it is in flight. Three reasons come from the account, each with nothing sent, and each ends the payment as above:\n\n- `settle_exact_stellar_quota_exhausted`: the account has used its payments for the month. `extra.resetsAt` is the start of the next month, when they come back; the operator can raise the account's plan sooner.\n- `settle_exact_stellar_spend_limit_account`: the account's payments cost more than usual, and its fees for the last 24 hours are used up. They free up as the 24 hours roll.\n- `settle_exact_stellar_spend_limit_free`: the accounts on the free plan together have used their fees for the last 24 hours. An account on a raised plan still settles.\n\nThe buyer's payments count in the seller's account, since the seller's server calls `/settle` with its own key. `/verify` checks no quota, so past it a payment still verifies, and only `/settle` refuses it.\n\nA `503` (`no_lease` or `shutting_down`) means nothing was read or settled: send the same request again after `Retry-After`. After a `500`, send the same request again and never sign a new payment because of it, since the first one may still be settling.\n\nA settlement whose payment carries the `bazaar` extension lists the resource in the catalog that `GET /discovery/resources` serves. The answer's `EXTENSION-RESPONSES` header says whether the listing was accepted; a rejected listing never fails the settlement.\n\nA request whose `paymentRequirements.network` is `stellar:pubnet` must carry an API key as `Authorization: Bearer <key>`. A request for any other network needs none, and its `Authorization` header is not read, with one exception: a facilitator-delegated `upto` payment (its `extra.receiverAuthorizer` is the facilitator's) needs the key of its `payTo`'s owner on every network, since only the seller may set its amount.\n\nEach caller may send 600 requests a minute, counted as on `/verify`.",
    operationId: "settle",
    security: [{}, { api_key: [] }],
    request: {
      body: {
        required: true,
        description:
          "The same body as `/verify`: the payment the buyer sent and the requirements the seller set. At most 65,536 bytes, and not compressed.",
        content: { "application/json": { schema: PaymentRequest } },
      },
    },
    responses: {
      200: {
        description:
          "The outcome, settled or not. A settled payment that carried the `bazaar` extension also answers the header `EXTENSION-RESPONSES`, base64 of a JSON object that says whether the resource was listed",
        content: { "application/json": { schema: SettleResponse } },
      },
      400: errorResponse(BAD_REQUEST, { error: "bad_request" }),
      401: errorResponse(
        "A request for `stellar:pubnet`, or for a facilitator-delegated `upto` payment on any network, without an active API key: `missing_api_key` with no `Authorization` header, `invalid_api_key` for another scheme, a malformed key, an unknown key or a revoked one. Answered with `WWW-Authenticate: Bearer`. Nothing was settled, and the request counts in no rate limit",
        { error: "invalid_api_key" },
      ),
      413: errorResponse(PAYLOAD_TOO_LARGE, { error: "payload_too_large" }),
      415: errorResponse(UNSUPPORTED_MEDIA_TYPE, { error: "unsupported_media_type" }),
      429: errorResponse(TOO_MANY_REQUESTS, { error: "too_many_requests" }),
      500: errorResponse(
        "An error of the facilitator's. Send the same request again; never sign a new payment because of it. If the answer is then `settle_exact_stellar_already_settled`, the payment landed: its success was already answered, most likely in the answer you lost",
        { error: "internal_error" },
      ),
      502: errorResponse(
        "The network's facilitator gave no answer. The payment may have reached it and may still settle: send the same payment again, as it is, for the outcome. Don't have a new one signed. If the answer is then `settle_exact_stellar_already_settled`, the payment landed: its success was already answered, most likely in the answer you lost",
        { error: "facilitator_unavailable" },
      ),
      503: errorResponse(
        "This instance can't settle right now: `no_lease` or `shutting_down`. Nothing was read or settled: send the same request again after `Retry-After`",
        { error: "shutting_down" },
      ),
    },
  });
}
