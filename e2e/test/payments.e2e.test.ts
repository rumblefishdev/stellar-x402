import { Keypair } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { beforeAll, describe, expect, it } from "vitest";
import { usdcBuyer } from "../src/buyer.js";
import { call, settle, verify } from "../src/facilitator.js";
import { signPayment, terms } from "../src/payment.js";
import {
  frontRun,
  fundedAccount,
  horizonCaughtUp,
  mergeAway,
  transactionSucceeded,
  trustUsdc,
  untrustUsdc,
  USDC_SAC_TESTNET,
  usdcBalance,
  xlmBalance,
} from "../src/testnet.js";

/**
 * `exact` payments through the deployed facilitator's `/verify` and `/settle`. Fresh friendbot
 * accounts pay and receive testnet XLM; the facilitator sponsors the fees, so a balance moves by
 * the amount paid and nothing else. Each refusal is sent to `/settle` too, and must move nothing.
 */
describe("payments: exact on testnet", () => {
  let payer: Keypair;
  let payTo: Keypair;
  let other: Keypair;
  let runner: Keypair;

  beforeAll(async () => {
    // Deploy production pays only through the commit it has just deployed.
    if (process.env.E2E_COMMIT) {
      const health = await call<{ networks: Record<string, { commit?: string }> }>("/health");
      const running = health.body.networks["stellar:testnet"]?.commit;
      expect(running, "the commit testnet runs").toBe(process.env.E2E_COMMIT);
    }
    [payer, payTo, other, runner] = await Promise.all([
      fundedAccount(),
      fundedAccount(),
      fundedAccount(),
      fundedAccount(),
    ]);
  });

  /**
   * Runs `act` and checks that it moved nothing out of the payer's account. Both reads wait for
   * Horizon to reach the RPC's ledger, so neither sees a ledger the facilitator is already past.
   */
  async function costsNothing(act: () => Promise<void>) {
    await horizonCaughtUp();
    const before = await xlmBalance(payer.publicKey());
    await act();
    await horizonCaughtUp();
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
    await horizonCaughtUp();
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

    await costsNothing(async () => {
      // One payment unlocks one response (AD-6): the repeat names the same transaction.
      const repeat = await settle(signed, asked);
      expect(repeat.status).toBe(200);
      expect(repeat.body).toMatchObject({
        success: false,
        errorReason: "settle_exact_stellar_already_settled",
        transaction: hash,
      });
      // The same payload under other terms: its nonce is spent, by the transaction it names.
      const other = { ...asked, extra: { ...asked.extra, merchant: "another" } };
      const reused = await settle({ ...signed, accepted: other }, other);
      expect(reused.body).toMatchObject({
        success: false,
        errorReason: "settle_exact_stellar_nonce_already_used",
        transaction: hash,
      });
      // And the settled payment no longer verifies: its nonce is used on chain.
      const again = await verify(signed, asked);
      expect(again.body).toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_nonce_consumed_elsewhere",
      });
    });
  });

  it("settles one payment sent to /settle twice at once in one transaction", async () => {
    const asked = terms(payTo.publicKey(), "1000");
    const signed = await signPayment(payer, asked);
    await horizonCaughtUp();
    const [payerBefore, payToBefore] = await Promise.all([
      xlmBalance(payer.publicKey()),
      xlmBalance(payTo.publicKey()),
    ]);

    const answers = await Promise.all([settle(signed, asked), settle(signed, asked)]);
    const bodies = answers.map((answer) => answer.body);
    expect(bodies.filter((body) => body.success)).toHaveLength(1);
    expect(bodies.filter((body) => !body.success)).toEqual([
      expect.objectContaining({ errorReason: "settle_exact_stellar_already_settled" }),
    ]);
    expect(bodies[0]!.transaction).toBe(bodies[1]!.transaction);
    expect(await transactionSucceeded(bodies[0]!.transaction)).toBe(true);
    expect(await xlmBalance(payer.publicKey())).toBe(payerBefore! - 1000n);
    expect(await xlmBalance(payTo.publicKey())).toBe(payToBefore! + 1000n);
  });

  it("takes a made-up API key on testnet as no key: the payment verifies and settles", async () => {
    const asked = terms(payTo.publicKey(), "1000");
    const signed = await signPayment(payer, asked);
    const key = { authorization: "Bearer e2e-not-a-key" };
    const verified = await verify(signed, asked, key);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ isValid: true, payer: payer.publicKey() });

    await horizonCaughtUp();
    const [payerBefore, payToBefore] = await Promise.all([
      xlmBalance(payer.publicKey()),
      xlmBalance(payTo.publicKey()),
    ]);
    const settled = await settle(signed, asked, key);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ success: true, payer: payer.publicKey() });
    expect(await transactionSucceeded(settled.body.transaction)).toBe(true);
    expect(await xlmBalance(payer.publicKey())).toBe(payerBefore! - 1000n);
    expect(await xlmBalance(payTo.publicKey())).toBe(payToBefore! + 1000n);
  });

  it("refuses a payment another transaction landed first: nonce_consumed_elsewhere", async () => {
    const asked = terms(payTo.publicKey());
    const signed = await signPayment(payer, asked);
    // The front-run pays the amount itself; after it, neither route may move anything more. Wait
    // for Horizon to hold it, so the balance read before the routes already includes it.
    expect(await transactionSucceeded(await frontRun(signed, runner))).toBe(true);
    await costsNothing(async () => {
      const verified = await verify(signed, asked);
      expect(verified.body).toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_nonce_consumed_elsewhere",
      });
      const settled = await settle(signed, asked);
      expect(settled.body).toMatchObject({
        success: false,
        errorReason: "invalid_exact_stellar_payload_nonce_consumed_elsewhere",
      });
    });
  });
});

/**
 * A USDC `payTo` that loses its trustline after the payments are signed, then is merged away: the
 * cases XLM can't show (decision 4), refused with the facilitator's own reason. The payer is the
 * e2e run's USDC buyer (`usdcBuyer`); both payments are refused, so its USDC doesn't move.
 */
describe("payments: a USDC payTo without its trustline", () => {
  let buyer: { publicKey: string; secret: string };
  let seller: Keypair;
  let asked: PaymentRequirements;
  /** Two payments, signed while the trustline is there, so the client's simulation passes. */
  let signed: PaymentPayload[];

  beforeAll(async () => {
    buyer = usdcBuyer();
    expect(
      await usdcBalance(buyer.publicKey),
      "the e2e buyer in .env.e2e-testnet needs testnet USDC (https://faucet.circle.com)",
    ).toBeGreaterThan(0n);
    const payer = Keypair.fromSecret(buyer.secret);
    seller = await fundedAccount();
    await trustUsdc(seller);
    asked = terms(seller.publicKey(), "1", USDC_SAC_TESTNET);
    signed = [await signPayment(payer, asked), await signPayment(payer, asked)];
    await untrustUsdc(seller);
  });

  /** Sends the payment to both routes: refused with payto_trustline_missing, nothing moved. */
  async function refusedForTrustline(payment: PaymentPayload) {
    await horizonCaughtUp();
    const before = await usdcBalance(buyer.publicKey);
    const verified = await verify(payment, asked);
    expect(verified.body).toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_stellar_payto_trustline_missing",
    });
    const settled = await settle(payment, asked);
    expect(settled.body).toMatchObject({
      success: false,
      errorReason: "invalid_exact_stellar_payto_trustline_missing",
    });
    await horizonCaughtUp();
    expect(await usdcBalance(buyer.publicKey)).toBe(before);
  }

  it("refuses it with payto_trustline_missing, and moves nothing", async () => {
    await refusedForTrustline(signed[0]!);
  });

  // XLM to a merged account answers upstream's simulation_failed; USDC names the trustline.
  it("refuses it with payto_trustline_missing once payTo is merged away, and moves nothing", async () => {
    await mergeAway(seller, (await fundedAccount()).publicKey());
    expect(await xlmBalance(seller.publicKey())).toBeUndefined();
    await refusedForTrustline(signed[1]!);
  });
});
