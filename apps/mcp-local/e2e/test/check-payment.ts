import type { ServerResponse } from "node:http";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { describe, it } from "vitest";
import { code, startServer } from "../src/cli.js";
import { answer402, startFakeSeller, withOffers } from "../src/fakes.js";
import { row } from "../src/results.js";
import { facilitator, httpArgs, keys, paying, terms } from "./context.js";

// Task 0043: what check_payment says about a payment call_paid_http sent and could not confirm,
// read from testnet. E-27's payment is never forwarded, so no money moves; E-28's fake seller
// settles it through this run's facilitator and then fails, so 0.001 USDC moves.

interface Check {
  status: string;
  latestLedger: number;
  ledger?: number | null;
  transaction?: string | null;
  seconds?: number;
}

/** A 402 whose payment is valid 15 s, so its expiry comes within a few ledgers. */
const short = {
  unpaid: (res: ServerResponse, t: PaymentRequired) =>
    answer402(withOffers(t, { maxTimeoutSeconds: 15 }))(res),
};

describe("check_payment (0043)", () => {
  it("E-27 a payment never forwarded reads pending, then not_settled once it expired", async () => {
    const fake = await startFakeSeller(terms, {
      "/boom": { ...short, paid: (res) => res.writeHead(500).end() },
    });
    const server = await startServer(paying());
    const answer = await server.call("call_paid_http", httpArgs(`${fake.url}/boom`));
    const payment =
      answer.value?.error && (answer.value.error as { payment?: Record<string, unknown> }).payment;
    const signed = fake.requests.find((r) => r.paid)?.signed;
    row(
      "E-27",
      "payment_unknown carries the payment: the buyer, the signed expiry, the nonce",
      ["payment_unknown", keys.buyerPublic, signed?.expirationLedger, true],
      [code(answer), payment?.payer, payment?.expirationLedger, typeof payment?.nonce === "string"],
    );
    const check = async () => {
      const result = await server.call("check_payment", { payment });
      return result.value as unknown as Check;
    };
    const first = await check();
    row(
      "E-27",
      "right after: pending, with seconds to wait",
      ["pending", true],
      [first.status, (first.seconds ?? 0) > 0],
    );
    let last = first;
    const until = Date.now() + 120_000;
    while (last.status === "pending" && Date.now() < until) {
      await new Promise((done) => setTimeout(done, Math.min((last.seconds ?? 5) * 1000, 10_000)));
      last = await check();
    }
    row(
      "E-27",
      `once its expiry ledger ${String(payment?.expirationLedger)} closed: not_settled`,
      ["not_settled", true],
      [last.status, last.latestLedger >= Number(payment?.expirationLedger)],
    );
    await server.close();
    await fake.close();
  });

  it("E-28 a payment settled behind a failing seller reads settled, with the facilitator's hash", async () => {
    let settled: { success?: boolean; transaction?: string } = {};
    const fake = await startFakeSeller(terms, {
      "/settle-then-fail": {
        paid: async (res, header) => {
          const paymentPayload = decodePaymentSignatureHeader(header) as PaymentPayload;
          const response = await fetch(`${facilitator.url}/settle`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${facilitator.apiKey}`,
            },
            body: JSON.stringify({
              x402Version: 2,
              paymentPayload,
              paymentRequirements: paymentPayload.accepted,
            }),
          });
          settled = (await response.json()) as typeof settled;
          // Settled, and the buyer is told nothing about it.
          res.writeHead(500).end();
        },
      },
    });
    const server = await startServer(paying());
    const answer = await server.call("call_paid_http", httpArgs(`${fake.url}/settle-then-fail`));
    const payment =
      answer.value?.error && (answer.value.error as { payment?: Record<string, unknown> }).payment;
    row(
      "E-28",
      "the facilitator settled it; the buyer got payment_unknown with the payment",
      [true, "payment_unknown", true],
      [settled.success, code(answer), payment !== undefined],
    );
    const result = (await server.call("check_payment", { payment })).value as unknown as Check;
    row(
      "E-28",
      "check_payment: settled, with the hash the facilitator answered",
      ["settled", settled.transaction, true],
      [result.status, result.transaction, typeof result.ledger === "number"],
    );
    await server.close();
    await fake.close();
  });
});
