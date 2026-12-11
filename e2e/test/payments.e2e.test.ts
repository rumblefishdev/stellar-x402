import type { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { settle, verify } from "../src/facilitator.js";
import { signPayment, terms } from "../src/payment.js";
import { fundedAccount, mergeAway, transactionSucceeded, xlmBalance } from "../src/testnet.js";

/**
 * `exact` payments through the deployed facilitator's `/verify` and `/settle`. Fresh friendbot
 * accounts pay and receive testnet XLM; the facilitator sponsors the fees, so a balance moves by
 * the amount paid and nothing else. Each refusal is sent to `/settle` too, and must move nothing.
 */
describe("payments: exact on testnet", () => {
  let payer: Keypair;
  let payTo: Keypair;
  let other: Keypair;

  beforeAll(async () => {
    [payer, payTo, other] = await Promise.all([fundedAccount(), fundedAccount(), fundedAccount()]);
  });

  /** Runs `act` and checks that it moved nothing out of the payer's account. */
  async function costsNothing(act: () => Promise<void>) {
    const before = await xlmBalance(payer.publicKey());
    await act();
    expect(await xlmBalance(payer.publicKey())).toBe(before);
  }

  it("refuses a payment for less than the terms ask: wrong_amount", async () => {
    const signed = await signPayment(payer, terms(payTo.publicKey(), "1000"));
    const asked = terms(payTo.publicKey(), "2000");
    await costsNothing(async () => {
      const verified = await verify(signed, asked);
      expect(verified.status).toBe(200);
      expect(verified.body).toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_amount",
      });
      const settled = await settle(signed, asked);
      expect(settled.status).toBe(200);
      expect(settled.body).toMatchObject({
        success: false,
        errorReason: "invalid_exact_stellar_payload_wrong_amount",
      });
    });
  });

  it("refuses a payment to another account than the terms' payTo: wrong_recipient", async () => {
    const signed = await signPayment(payer, terms(other.publicKey()));
    const asked = terms(payTo.publicKey());
    await costsNothing(async () => {
      const verified = await verify(signed, asked);
      expect(verified.body).toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_recipient",
      });
      const settled = await settle(signed, asked);
      expect(settled.body).toMatchObject({
        success: false,
        errorReason: "invalid_exact_stellar_payload_wrong_recipient",
      });
    });
  });

  // XLM needs no trustline, so the SAC's error is not its missing-trustline one (#13), which is the
  // only one `trustline.ts` explains: the refusal stays upstream's `simulation_failed`.
  it("refuses a payment to a payTo that no longer exists: simulation_failed", async () => {
    const gone = await fundedAccount();
    const asked = terms(gone.publicKey());
    // Signed while payTo exists, so the client's simulation passes; then payTo goes away.
    const signed = await signPayment(payer, asked);
    await mergeAway(gone, other.publicKey());
    expect(await xlmBalance(gone.publicKey())).toBeUndefined();
    await costsNothing(async () => {
      const verified = await verify(signed, asked);
      expect(verified.body).toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_simulation_failed",
      });
      const settled = await settle(signed, asked);
      expect(settled.body).toMatchObject({
        success: false,
        errorReason: "invalid_exact_stellar_payload_simulation_failed",
      });
    });
  });

  it("verifies, settles and moves the amount, then answers a repeat with already_settled", async () => {
    const asked = terms(payTo.publicKey(), "1000");
    const signed = await signPayment(payer, asked);
    const [payerBefore, payToBefore] = await Promise.all([
      xlmBalance(payer.publicKey()),
      xlmBalance(payTo.publicKey()),
    ]);

    const verified = await verify(signed, asked);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ isValid: true, payer: payer.publicKey() });

    const settled = await settle(signed, asked);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      success: true,
      payer: payer.publicKey(),
      network: "stellar:testnet",
    });
    const hash = settled.body.transaction;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await transactionSucceeded(hash)).toBe(true);
    expect(await xlmBalance(payer.publicKey())).toBe(payerBefore! - 1000n);
    expect(await xlmBalance(payTo.publicKey())).toBe(payToBefore! + 1000n);

    // One payment unlocks one response (AD-6): the repeat names the same transaction, moves nothing.
    await costsNothing(async () => {
      const repeat = await settle(signed, asked);
      expect(repeat.status).toBe(200);
      expect(repeat.body).toMatchObject({
        success: false,
        errorReason: "settle_exact_stellar_already_settled",
        transaction: hash,
      });
    });
  });
});
