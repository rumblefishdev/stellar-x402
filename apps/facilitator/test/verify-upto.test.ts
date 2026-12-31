import {
  Address,
  Keypair,
  Networks,
  StrKey,
  authorizeEntry,
  hash,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { describe, expect, it, vi } from "vitest";
import { memoryMetrics } from "../src/metrics.js";
import type { IsNonceUsed } from "../src/settlement/nonce-used.js";
import { createChecker, type VerifierDeps } from "../src/settlement/verify.js";
import {
  UPTO_REASONS,
  UPTO_WINDOW_MARGIN_LEDGERS,
  checkUpto,
  countingOwner,
  clientInvocation,
  createCloseTimeReader,
  type UptoCheckDeps,
  type UptoTerms,
  type UptoVerifyDeps,
} from "../src/settlement/verify-upto.js";
import { settleArgs, type UptoSimulated } from "../src/settlement/simulate-upto.js";
import { createAssetKinds } from "../src/spend/asset-kinds.js";

const network = STELLAR_NETWORKS.testnet;
const proxy = StrKey.encodeContract(Buffer.alloc(32, 3));
const asset = StrKey.encodeContract(Buffer.alloc(32, 7));
const client = Keypair.random();
const payTo = Keypair.random().publicKey();
const facilitator = Keypair.random().publicKey();
const channel = Keypair.random().publicKey();
const seller = Keypair.random().publicKey();
const CURRENT = 1_000;
const NOW = 1_700_000_000n;
const CLOSE_SECONDS = 5;
const TIMEOUT = 300;
/** `ceil(TIMEOUT / CLOSE_SECONDS)`: the window in ledgers. */
const WINDOW = 60;

function requirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "upto",
    network,
    asset,
    amount: "1000",
    payTo,
    maxTimeoutSeconds: TIMEOUT,
    extra: { areFeesSponsored: true, receiverAuthorizer: facilitator },
    ...overrides,
  };
}

/** The terms a well-behaved client signs for `requirements()` at `NOW`. */
function terms(overrides: Partial<UptoTerms> = {}): UptoTerms {
  return {
    token: asset,
    from: client.publicKey(),
    to: payTo,
    receiverAuthorizer: facilitator,
    maxAmount: 1000n,
    paymentId: Buffer.alloc(32, 1),
    validAfter: NOW - 10n,
    deadline: NOW + BigInt(TIMEOUT),
    allowanceExpirationLedger: CURRENT + WINDOW,
    ...overrides,
  };
}

interface Signing {
  signer?: Keypair;
  /** The signature's expiry; the allowance's by default, as the spec requires. */
  signatureExpiration?: number;
  /** The contract the tree names; the canonical proxy by default. */
  contract?: string;
  /** The credentials' kind: SDK 17 records `addressV2` (CAP-71) by default. */
  kind?: "address" | "addressV2";
}

/** The client's entry for `t`, signed as `@stellar/stellar-sdk`'s `authorizeEntry` signs one. */
async function entry(t: UptoTerms, signing: Signing = {}): Promise<xdr.SorobanAuthorizationEntry> {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(t.from).toScAddress(),
    nonce: xdr.Int64.fromString("42"),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials:
      signing.kind === "addressV2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
    rootInvocation: clientInvocation(signing.contract ?? proxy, t),
  });
  return authorizeEntry(
    unsigned,
    signing.signer ?? client,
    signing.signatureExpiration ?? t.allowanceExpirationLedger,
    Networks.TESTNET,
  );
}

/**
 * The client's entry for `t` signed by every key in `keys`, in the given order: the host wants the
 * keys in ascending order, so `sorted: false` keeps a wrong order.
 */
function multiSigned(
  t: UptoTerms,
  keys: Keypair[],
  { sorted = true }: { sorted?: boolean } = {},
): xdr.SorobanAuthorizationEntry {
  const invocation = clientInvocation(proxy, t);
  const nonce = xdr.Int64.fromString("42");
  const payload = hash(
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        nonce,
        signatureExpirationLedger: t.allowanceExpirationLedger,
        invocation,
      }),
    ).toXDR(),
  );
  const ordered = sorted
    ? [...keys].sort((a, b) => Buffer.compare(a.rawPublicKey(), b.rawPublicKey()))
    : keys;
  const signatures = ordered.map((key) =>
    nativeToScVal(
      { public_key: key.rawPublicKey(), signature: key.sign(payload) },
      { type: { public_key: ["symbol", null], signature: ["symbol", null] } },
    ),
  );
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(t.from).toScAddress(),
        nonce,
        signatureExpirationLedger: t.allowanceExpirationLedger,
        signature: xdr.ScVal.scvVec(signatures),
      }),
    ),
    rootInvocation: invocation,
  });
}

/** A G account: its master key's weight, its medium threshold and its other signers. */
function account(
  key: Keypair,
  { master = 1, medium = 0, signers = [] as [Keypair, number][] } = {},
): xdr.AccountEntry {
  return new xdr.AccountEntry({
    accountId: key.xdrAccountId(),
    balance: xdr.Int64.fromString("100000000"),
    seqNum: xdr.Int64.fromString("1"),
    numSubEntries: signers.length,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([master, 0, medium, 0]),
    signers: signers.map(
      ([signer, weight]) =>
        new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(signer.rawPublicKey()), weight }),
    ),
    ext: xdr.AccountEntryExt.v0(),
  });
}

function payload(
  authorization: xdr.SorobanAuthorizationEntry | string,
  extra = {},
): PaymentPayload {
  return {
    x402Version: 2,
    accepted: requirements(),
    payload: {
      authorization:
        typeof authorization === "string" ? authorization : authorization.toXDR("base64"),
      ...extra,
    },
  };
}

function setup(
  overrides: {
    used?: boolean;
    latest?: number;
    now?: bigint;
    /** The payer's account; by default each one exists with its master key alone. */
    account?: xdr.AccountEntry | null;
    /** The simulation's verdict; a pass by default. */
    simulated?: UptoSimulated;
    /** The cap on a settlement's bound after the latest ledger; 66 by default. */
    maxValidityLedgers?: number;
    /** The owner whose link to the payTo counts; one by default, `null` for none. */
    owner?: string | null;
    /** The link's read throws this. */
    linkError?: Error;
  } = {},
) {
  const payToOwner = vi.fn<UptoVerifyDeps["payToOwner"]>(async () => {
    if (overrides.linkError) throw overrides.linkError;
    return overrides.owner === null ? undefined : (overrides.owner ?? "operator:seller");
  });
  const simulate = vi.fn<UptoVerifyDeps["simulate"]>(
    async () => overrides.simulated ?? { ok: true, minResourceFee: 22_895n },
  );
  const nonceUsed = vi.fn<IsNonceUsed>(async () => overrides.used ?? false);
  const latest = vi.fn(async () => ({
    sequence: overrides.latest ?? CURRENT,
    closeTime: Number(overrides.now ?? NOW),
  }));
  const deps: UptoCheckDeps = {
    network,
    facilitator,
    channels: [channel],
    maxValidityLedgers: overrides.maxValidityLedgers ?? 66,
    upto: {
      proxy,
      receiverAuthorizers: [facilitator],
      latest,
      ledgerCloseSeconds: async () => CLOSE_SECONDS,
      account: async (address) =>
        overrides.account === null
          ? undefined
          : (overrides.account ?? account(Keypair.fromPublicKey(address))),
      nonceUsed,
      simulate,
      payToOwner,
    },
  };
  const check = (p: PaymentPayload, r: PaymentRequirements = requirements()) =>
    checkUpto(deps, p, r);
  return { check, nonceUsed, latest, deps, simulate, payToOwner };
}

const refused = (invalidReason: string) =>
  expect.objectContaining({ isValid: false, invalidReason });

describe("checkUpto", () => {
  it("accepts a facilitator-delegated payment and returns what it read", async () => {
    const { check, nonceUsed } = setup();
    const signed = await entry(terms());
    const { response, upto } = await check(payload(signed));
    expect(response).toEqual({ isValid: true, payer: client.publicKey() });
    expect(upto).toMatchObject({
      payer: client.publicKey(),
      nonce: "42",
      delegated: true,
      currentLedger: CURRENT,
      terms: { from: client.publicKey(), to: payTo, maxAmount: 1000n },
    });
    expect(nonceUsed).toHaveBeenCalledWith(client.publicKey(), "42");
  });

  it.each(["address", "addressV2"] as const)(
    "accepts the client's own signature and refuses another key's, with %s credentials",
    async (kind) => {
      const { check } = setup();
      const signed = await entry(terms(), { kind });
      expect(signed.credentials.type).toBe(
        kind === "addressV2" ? "sorobanCredentialsAddressV2" : "sorobanCredentialsAddress",
      );
      await expect(check(payload(signed))).resolves.toMatchObject({
        response: { isValid: true, payer: client.publicKey() },
      });
      const forged = await entry(terms(), { kind, signer: Keypair.random() });
      await expect(check(payload(forged))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.missingSignature),
      });
    },
  );

  it("accepts a self-managed payment, as not delegated", async () => {
    const { check } = setup();
    const r = requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
    const signed = await entry(terms({ receiverAuthorizer: seller }));
    const { response, upto } = await check(payload(signed), r);
    expect(response.isValid).toBe(true);
    expect(upto?.delegated).toBe(false);
  });

  // Only the payTo's owner can settle a facilitator-delegated payment, so one with no link that
  // counts is refused before the seller serves (review of #393, decision 1).
  describe("the payTo's owner link (ADR 0018)", () => {
    it("refuses a delegated payment whose payTo has no link that counts, before the simulation", async () => {
      const { check, payToOwner, simulate } = setup({ owner: null });
      await expect(check(payload(await entry(terms())))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.payToNotLinked),
      });
      expect(payToOwner).toHaveBeenCalledWith(requirements().payTo);
      expect(simulate).not.toHaveBeenCalled();
    });

    it("doesn't read the link for a self-managed payment: the seller's own signature is the proof", async () => {
      const { check, payToOwner } = setup({ owner: null });
      const r = requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
      const { response } = await check(
        payload(await entry(terms({ receiverAuthorizer: seller }))),
        r,
      );
      expect(response.isValid).toBe(true);
      expect(payToOwner).not.toHaveBeenCalled();
    });

    it("doesn't read the link at /settle, whose owner check runs before the checks", async () => {
      const { deps, payToOwner } = setup({ owner: null });
      const { response } = await checkUpto(
        deps,
        payload(await entry(terms())),
        requirements({ amount: "300" }),
        "settle",
      );
      expect(response.isValid).toBe(true);
      expect(payToOwner).not.toHaveBeenCalled();
    });

    it("gives no verdict when the link can't be read: the error goes to the route's 503", async () => {
      const down = new Error("link store down");
      const { check } = setup({ linkError: down });
      await expect(check(payload(await entry(terms())))).rejects.toBe(down);
    });
  });

  describe("countingOwner", () => {
    it.each([
      ["an operator's link on testnet", "operator", STELLAR_NETWORKS.testnet, "operator:seller"],
      ["an operator's link on pubnet", "operator", STELLAR_NETWORKS.pubnet, undefined],
      ["a proven link on pubnet", "sep53", STELLAR_NETWORKS.pubnet, "operator:seller"],
      // A contract payTo's proof counts as an account's does, on both networks (slice 5 PR 2).
      [
        "a contract's proven link on pubnet",
        "c_verifier",
        STELLAR_NETWORKS.pubnet,
        "operator:seller",
      ],
      [
        "a contract's proven link on testnet",
        "c_verifier",
        STELLAR_NETWORKS.testnet,
        "operator:seller",
      ],
    ])("judges %s", (_name, proof, net, owner) => {
      expect(countingOwner({ owner: "operator:seller", proof }, net)).toBe(owner);
    });

    it("finds no owner without a link", () => {
      expect(countingOwner(undefined, STELLAR_NETWORKS.testnet)).toBeUndefined();
    });
  });

  describe("protocol", () => {
    it("refuses another network", async () => {
      const { check } = setup();
      const signed = await entry(terms());
      const r = requirements({ network: STELLAR_NETWORKS.pubnet });
      await expect(check(payload(signed), r)).resolves.toMatchObject({
        response: refused("invalid_network"),
      });
    });

    it("refuses x402Version 1", async () => {
      const { check } = setup();
      const p = { ...payload(await entry(terms())), x402Version: 1 };
      await expect(check(p)).resolves.toMatchObject({ response: refused(UPTO_REASONS.malformed) });
    });

    it("refuses a zero maximum", async () => {
      const { check } = setup();
      const p = payload(await entry(terms({ maxAmount: 0n })));
      await expect(check(p, requirements({ amount: "0" }))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.malformed),
      });
    });

    // The schema lets each through, and each would throw deeper in: a 500 instead of a refusal.
    it.each([
      ["a maximum past i128", { amount: (1n << 127n).toString() }],
      ["a fractional maxTimeoutSeconds", { maxTimeoutSeconds: 0.5 }],
      ["an asset that isn't a contract", { asset: "USDC" }],
      ["an account as the asset", { asset: payTo }],
      ["a payTo that isn't an address", { payTo: "0xabc" }],
    ] as const)("refuses %s as malformed", async (_, override) => {
      const { check, nonceUsed } = setup();
      const r = requirements(override as Partial<PaymentRequirements>);
      await expect(check(payload(await entry(terms())), r)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.malformed),
      });
      expect(nonceUsed).not.toHaveBeenCalled();
    });

    it("refuses requirements whose fees aren't sponsored", async () => {
      const { check } = setup();
      const r = requirements({ extra: { receiverAuthorizer: facilitator } });
      await expect(check(payload(await entry(terms())), r)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.malformed),
      });
    });

    it("refuses a receiverAuthorization at /verify", async () => {
      const { check } = setup();
      const signed = await entry(terms());
      const p = payload(signed, { receiverAuthorization: signed.toXDR("base64") });
      await expect(check(p)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.receiverAuthorization),
      });
    });
  });

  describe("the authorization entry", () => {
    it("refuses an authorization that isn't one entry", async () => {
      const { check } = setup();
      const signed = (await entry(terms())).toXDR();
      const twice = Buffer.concat([signed, signed]).toString("base64");
      for (const authorization of ["", "not base64 xdr", twice]) {
        await expect(check(payload(authorization))).resolves.toMatchObject({
          response: refused(UPTO_REASONS.malformed),
        });
      }
    });

    it("refuses source-account credentials", async () => {
      const { check } = setup();
      const sourceAccount = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: clientInvocation(proxy, terms()),
      });
      await expect(check(payload(sourceAccount))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.unsupportedCredential),
      });
    });

    it("refuses a tree rooted at another contract", async () => {
      const { check } = setup();
      const other = StrKey.encodeContract(Buffer.alloc(32, 4));
      await expect(
        check(payload(await entry(terms(), { contract: other }))),
      ).resolves.toMatchObject({ response: refused(UPTO_REASONS.wrongContract) });
    });

    it("refuses a tree that differs from the requirements", async () => {
      const { check } = setup();
      for (const t of [
        terms({ maxAmount: 999n }),
        terms({ to: seller }),
        terms({ receiverAuthorizer: seller }),
        terms({ token: StrKey.encodeContract(Buffer.alloc(32, 8)) }),
      ]) {
        await expect(check(payload(await entry(t)))).resolves.toMatchObject({
          response: refused(UPTO_REASONS.authMismatch),
        });
      }
    });

    it("refuses an entry signed by another key", async () => {
      const { check } = setup();
      const forged = await entry(terms(), { signer: Keypair.random() });
      await expect(check(payload(forged))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.missingSignature),
      });
    });

    it("refuses a payer whose account doesn't exist", async () => {
      const { check } = setup({ account: null });
      await expect(check(payload(await entry(terms())))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.missingSignature),
      });
    });

    it("accepts a multisig account's signers that reach its medium threshold", async () => {
      const [a, b] = [Keypair.random(), Keypair.random()];
      const multisig = account(client, {
        master: 0,
        medium: 3,
        signers: [
          [a, 2],
          [b, 1],
        ],
      });
      const { check } = setup({ account: multisig });
      const both = multiSigned(terms(), [a, b]);
      await expect(check(payload(both))).resolves.toMatchObject({
        response: { isValid: true },
      });
    });

    it("refuses signers below the medium threshold, or the master key at weight 0", async () => {
      const [a, b] = [Keypair.random(), Keypair.random()];
      const multisig = account(client, {
        master: 0,
        medium: 3,
        signers: [
          [a, 2],
          [b, 1],
        ],
      });
      const { check } = setup({ account: multisig });
      for (const keys of [[a], [client]]) {
        await expect(check(payload(multiSigned(terms(), keys)))).resolves.toMatchObject({
          response: refused(UPTO_REASONS.missingSignature),
        });
      }
    });

    it("refuses keys out of order, as the host does", async () => {
      const [a, b] = [Keypair.random(), Keypair.random()];
      const multisig = account(client, {
        master: 0,
        medium: 3,
        signers: [
          [a, 2],
          [b, 1],
        ],
      });
      const { check } = setup({ account: multisig });
      const [low, high] = [a, b].sort((x, y) => Buffer.compare(x.rawPublicKey(), y.rawPublicKey()));
      const reversed = multiSigned(terms(), [high!, low!], { sorted: false });
      await expect(check(payload(reversed))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.missingSignature),
      });
    });

    it("refuses an unsigned entry", async () => {
      const { check } = setup();
      const unsigned = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: new Address(client.publicKey()).toScAddress(),
            nonce: xdr.Int64.fromString("42"),
            signatureExpirationLedger: CURRENT + WINDOW,
            signature: xdr.ScVal.scvVec([]),
          }),
        ),
        rootInvocation: clientInvocation(proxy, terms()),
      });
      await expect(check(payload(unsigned))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.missingSignature),
      });
    });
  });

  describe("time bounds", () => {
    // Ported from the e2e suite: "facilitator refuses a signature expiry that differs".
    it("refuses a signature expiry that differs from the allowance", async () => {
      const { check } = setup();
      const signed = await entry(terms(), { signatureExpiration: CURRENT + WINDOW + 1 });
      await expect(check(payload(signed))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.tooFar),
      });
    });

    // Ported from the e2e suite: "facilitator refuses an allowance that outlives the window".
    it("refuses an allowance that outlives the window, past the margin", async () => {
      const { check } = setup();
      const edge = CURRENT + WINDOW + UPTO_WINDOW_MARGIN_LEDGERS;
      const ok = await entry(terms({ allowanceExpirationLedger: edge }));
      expect((await check(payload(ok))).response.isValid).toBe(true);
      const far = await entry(terms({ allowanceExpirationLedger: edge + 1 }));
      await expect(check(payload(far))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.tooFar),
      });
    });

    // Ported from the e2e suite: the allowance that ends before the deadline.
    it("refuses an allowance that ends before the deadline, past the margin", async () => {
      const { check } = setup();
      const edge = CURRENT + WINDOW - UPTO_WINDOW_MARGIN_LEDGERS;
      const ok = await entry(terms({ allowanceExpirationLedger: edge }));
      expect((await check(payload(ok))).response.isValid).toBe(true);
      const short = await entry(terms({ allowanceExpirationLedger: edge - 1 }));
      await expect(check(payload(short))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.tooFar),
      });
    });

    it("refuses a payment before valid_after", async () => {
      const { check } = setup();
      const signed = await entry(terms({ validAfter: NOW + 1n }));
      await expect(check(payload(signed))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.notYetValid),
      });
    });

    it("refuses a payment past its deadline or its allowance", async () => {
      const late = setup({ now: NOW + BigInt(TIMEOUT) + 1n });
      await expect(late.check(payload(await entry(terms())))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.expired),
      });
      const after = setup({ latest: CURRENT + WINDOW + 1 });
      await expect(after.check(payload(await entry(terms())))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.expired),
      });
    });

    it("refuses a deadline more than maxTimeoutSeconds away", async () => {
      const { check } = setup();
      const signed = await entry(terms({ deadline: NOW + BigInt(TIMEOUT) + 1n }));
      await expect(check(payload(signed))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.tooFar),
      });
    });

    it("refuses a maxTimeoutSeconds past the contract's cap", async () => {
      const { check } = setup();
      const signed = await entry(terms());
      const r = requirements({ maxTimeoutSeconds: 17_281 * CLOSE_SECONDS });
      await expect(check(payload(signed), r)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.tooFar),
      });
    });
  });

  describe("the facilitator's safety", () => {
    it("refuses the facilitator, a channel or the receiver authorizer as the payer", async () => {
      for (const account of [Keypair.random(), Keypair.random()]) {
        const { check, deps } = setup();
        deps.upto = { ...deps.upto, receiverAuthorizers: [facilitator, account.publicKey()] };
        const signed = await entry(terms({ from: account.publicKey() }), { signer: account });
        await expect(check(payload(signed))).resolves.toMatchObject({
          response: refused(UPTO_REASONS.facilitatorIsPayer),
        });
      }
      // The fee account's key isn't the test's; the safety check comes before the signature's.
      const asFacilitator = await entry(terms({ from: facilitator }), { signer: Keypair.random() });
      await expect(setup().check(payload(asFacilitator))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.facilitatorIsPayer),
      });
      const self = Keypair.random();
      const { check } = setup();
      const r = requirements({
        extra: { areFeesSponsored: true, receiverAuthorizer: self.publicKey() },
      });
      const signed = await entry(
        terms({ from: self.publicKey(), receiverAuthorizer: self.publicKey() }),
        { signer: self },
      );
      await expect(check(payload(signed), r)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.facilitatorIsPayer),
      });
    });

    it("refuses a channel account as the payer", async () => {
      const { check, deps } = setup();
      const key = Keypair.random();
      deps.channels = [key.publicKey()];
      const signed = await entry(terms({ from: key.publicKey() }), { signer: key });
      await expect(check(payload(signed))).resolves.toMatchObject({
        response: refused(UPTO_REASONS.facilitatorIsPayer),
      });
    });

    it("refuses the proxy or the payer as payTo", async () => {
      const { check } = setup();
      for (const to of [proxy, client.publicKey()]) {
        const signed = await entry(terms({ to }));
        await expect(check(payload(signed), requirements({ payTo: to }))).resolves.toMatchObject({
          response: refused(UPTO_REASONS.invalidRecipient),
        });
      }
    });
  });

  it("refuses a nonce already used on chain", async () => {
    const { check, simulate } = setup({ used: true });
    await expect(check(payload(await entry(terms())))).resolves.toMatchObject({
      response: refused(UPTO_REASONS.nonceUsed),
    });
    expect(simulate).not.toHaveBeenCalled();
  });

  describe("the simulation", () => {
    it("runs last, with the entry and the terms", async () => {
      const { check, simulate } = setup();
      const signed = await entry(terms());
      await check(payload(signed));
      expect(simulate).toHaveBeenCalledOnce();
      const [payment] = simulate.mock.calls[0]!;
      expect(payment.entry.toXDR("base64")).toBe(signed.toXDR("base64"));
      expect(payment.terms).toMatchObject({
        from: client.publicKey(),
        to: payTo,
        maxAmount: 1000n,
      });
    });

    it("gives a self-managed payment's simulation the seller as the receiver authorizer", async () => {
      const { check, simulate } = setup();
      const r = requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
      await check(payload(await entry(terms({ receiverAuthorizer: seller }))), r);
      // The simulation picks its draft by the receiver authorizer's kind (simulate-upto.ts).
      expect(simulate.mock.calls[0]![0].terms.receiverAuthorizer).toBe(seller);
    });

    it("answers the simulation's refusal, with the payer", async () => {
      const { check } = setup({
        simulated: {
          ok: false,
          invalidReason: "invalid_upto_stellar_payload_unexpected_balance_change",
          invalidMessage: "a third balance changes",
        },
      });
      const { response, upto } = await check(payload(await entry(terms())));
      expect(response).toEqual({
        isValid: false,
        invalidReason: "invalid_upto_stellar_payload_unexpected_balance_change",
        invalidMessage: "a third balance changes",
        payer: client.publicKey(),
      });
      expect(upto).toBeUndefined();
    });

    it("isn't reached when an earlier check refuses", async () => {
      const { check, simulate } = setup({ account: null });
      await check(payload(await entry(terms())));
      expect(simulate).not.toHaveBeenCalled();
    });
  });

  it("gives no verdict when the nonce can't be read", async () => {
    const { check, nonceUsed } = setup();
    const down = new Error("rpc down");
    nonceUsed.mockRejectedValueOnce(down);
    await expect(check(payload(await entry(terms())))).rejects.toBe(down);
  });
});

/** The seller's entry for `settle_upto` with `actual` (its signature is the simulation's). */
const receiver = (
  t: UptoTerms,
  actual: bigint,
  {
    who = seller,
    expiry = t.allowanceExpirationLedger,
    subInvocations = [] as xdr.SorobanAuthorizedInvocation[],
  } = {},
) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(who).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: expiry,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(proxy).toScAddress(),
          functionName: "settle_upto",
          args: settleArgs(t, actual),
        }),
      ),
      subInvocations,
    }),
  });

describe("checkUpto at /settle (0015 slices 3 and 4)", () => {
  const sellerTerms = (overrides: Partial<UptoTerms> = {}) =>
    terms({ receiverAuthorizer: seller, ...overrides });
  /** The settlement's requirements: `amount` is now the actual charge. */
  const settling = (amount: string) =>
    requirements({ amount, extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
  const settle = async (
    deps: UptoCheckDeps,
    t: UptoTerms,
    amount: string,
    receiverEntry?: xdr.SorobanAuthorizationEntry,
  ) =>
    checkUpto(
      deps,
      payload(
        await entry(t),
        receiverEntry ? { receiverAuthorization: receiverEntry.toXDR("base64") } : {},
      ),
      settling(amount),
      "settle",
    );

  it("checks the signed maximum, not the actual amount, and simulates at the actual one", async () => {
    const { deps, simulate } = setup();
    const t = sellerTerms();
    const seller300 = receiver(t, 300n);
    const { response, upto } = await settle(deps, t, "300", seller300);
    expect(response).toEqual({ isValid: true, payer: client.publicKey() });
    expect(upto).toMatchObject({
      actual: 300n,
      delegated: false,
      maxLedger: t.allowanceExpirationLedger,
      terms: { maxAmount: 1000n },
    });
    expect(upto?.receiver?.toXDR("base64")).toBe(seller300.toXDR("base64"));
    const [payment] = simulate.mock.calls[0]!;
    expect(payment.settle?.actual).toBe(300n);
    expect(payment.settle?.receiver?.toXDR("base64")).toBe(seller300.toXDR("base64"));
    expect(payment.terms.maxAmount).toBe(1000n);
  });

  it("accepts the whole maximum and a zero amount", async () => {
    const { deps } = setup();
    const t = sellerTerms();
    for (const actual of [1000n, 0n]) {
      const { response, upto } = await settle(deps, t, actual.toString(), receiver(t, actual));
      expect(response.isValid).toBe(true);
      expect(upto?.actual).toBe(actual);
    }
  });

  it("refuses an actual amount above the signed maximum, before any read", async () => {
    const { deps, nonceUsed, simulate } = setup();
    const t = sellerTerms();
    await expect(settle(deps, t, "1001", receiver(t, 1001n))).resolves.toMatchObject({
      response: refused(UPTO_REASONS.settlementExceedsAmount),
    });
    expect(nonceUsed).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it.each(["-1", "1.5", "", "01"])("refuses %j as the actual amount", async (amount) => {
    const { deps } = setup();
    const t = sellerTerms();
    await expect(settle(deps, t, amount, receiver(t, 1n))).resolves.toMatchObject({
      response: refused(UPTO_REASONS.malformed),
    });
  });

  it("still refuses requirements that differ from what the client signed", async () => {
    const { deps } = setup();
    const t = sellerTerms();
    const other = Keypair.random().publicKey();
    const p = payload(await entry(t), { receiverAuthorization: receiver(t, 1n).toXDR("base64") });
    await expect(
      checkUpto(deps, p, { ...settling("1"), payTo: other }, "settle"),
    ).resolves.toMatchObject({ response: refused(UPTO_REASONS.authMismatch) });
  });

  it("refuses a missing or wrong receiver authorization, without simulating", async () => {
    const t = sellerTerms();
    const nested = clientInvocation(proxy, t);
    const wrong: [string, xdr.SorobanAuthorizationEntry | undefined][] = [
      ["missing", undefined],
      ["another amount", receiver(t, 299n)],
      ["another address", receiver(t, 300n, { who: Keypair.random().publicKey() })],
      ["a sub-invocation", receiver(t, 300n, { subInvocations: [nested] })],
      [
        "source-account credentials",
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: receiver(t, 300n).rootInvocation,
        }),
      ],
    ];
    for (const [, entryOfSeller] of wrong) {
      const { deps, simulate } = setup();
      await expect(settle(deps, t, "300", entryOfSeller)).resolves.toMatchObject({
        response: refused(UPTO_REASONS.receiverAuthorization),
      });
      expect(simulate).not.toHaveBeenCalled();
    }
  });

  it("refuses a receiver authorization that outlives the client's allowance", async () => {
    const { deps } = setup();
    const t = sellerTerms();
    const late = receiver(t, 300n, { expiry: t.allowanceExpirationLedger + 1 });
    await expect(settle(deps, t, "300", late)).resolves.toMatchObject({
      response: refused(UPTO_REASONS.receiverAuthorization),
    });
  });

  it("bounds the settlement by the seller's entry when it expires first (AD-22)", async () => {
    const { deps } = setup();
    const t = sellerTerms();
    const early = receiver(t, 300n, { expiry: t.allowanceExpirationLedger - 10 });
    const { upto } = await settle(deps, t, "300", early);
    expect(upto?.maxLedger).toBe(t.allowanceExpirationLedger - 10);
  });

  it("caps the bound at the latest ledger plus maxValidityLedgers, not the seller's expiry (ADR 0017)", async () => {
    // A seller may sign up to the allowance, a day at most; the transaction stays capped like
    // exact's, so one that never lands can't hold its channel that long (review of #391).
    const { deps } = setup({ maxValidityLedgers: 10 });
    const t = sellerTerms();
    const { response, upto } = await settle(deps, t, "300", receiver(t, 300n));
    expect(response.isValid).toBe(true);
    expect(upto?.maxLedger).toBe(CURRENT + 10);
  });

  it("refuses a deadline fewer than 2 ledgers' seconds away, at /settle and /verify, before the simulation", async () => {
    // Sent that close, it would land after the deadline and fail on chain, the fee paid.
    const { deps, simulate } = setup();
    const minSeconds = BigInt(2 * CLOSE_SECONDS);
    const short = sellerTerms({ deadline: NOW + minSeconds - 1n });
    await expect(settle(deps, short, "300", receiver(short, 300n))).resolves.toMatchObject({
      response: refused(UPTO_REASONS.expired),
    });
    expect(simulate).not.toHaveBeenCalled();
    // /verify refuses it too: the client picks the deadline, and the seller would serve a payment
    // /settle must refuse (second review of #391).
    await expect(
      checkUpto(
        deps,
        payload(await entry(short)),
        requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } }),
      ),
    ).resolves.toMatchObject({ response: refused(UPTO_REASONS.expired) });
    expect(simulate).not.toHaveBeenCalled();
    const edge = sellerTerms({ deadline: NOW + minSeconds });
    const { response } = await settle(deps, edge, "300", receiver(edge, 300n));
    expect(response.isValid).toBe(true);
  });

  it("refuses a seller entry with fewer than 2 ledgers left, before the simulation (AD-22)", async () => {
    const { deps, simulate } = setup();
    const t = sellerTerms();
    await expect(
      settle(deps, t, "300", receiver(t, 300n, { expiry: CURRENT + 1 })),
    ).resolves.toMatchObject({
      response: refused(UPTO_REASONS.receiverAuthorization),
    });
    expect(simulate).not.toHaveBeenCalled();
    // Two ledgers left is the pool's floor, so it passes.
    const { upto } = await settle(deps, t, "300", receiver(t, 300n, { expiry: CURRENT + 2 }));
    expect(upto?.maxLedger).toBe(CURRENT + 2);
  });

  it("answers the settle simulation's refusal", async () => {
    const { deps } = setup({
      simulated: {
        ok: false,
        invalidReason: "invalid_upto_stellar_payload_missing_payer_signature",
        invalidMessage: "the host refuses an authorization of the payment",
      },
    });
    const t = sellerTerms();
    await expect(settle(deps, t, "300", receiver(t, 300n))).resolves.toMatchObject({
      response: refused("invalid_upto_stellar_payload_missing_payer_signature"),
    });
  });

  it("checks a facilitator-delegated payment with no seller entry, simulating at the actual amount (slice 4)", async () => {
    const { deps, simulate } = setup();
    const t = terms();
    const { response, upto } = await checkUpto(
      deps,
      payload(await entry(t)),
      requirements({ amount: "300" }),
      "settle",
    );
    expect(response).toEqual({ isValid: true, payer: client.publicKey() });
    // The bound is the client's: the settler signs the fee account's entry after the claim.
    expect(upto).toMatchObject({
      actual: 300n,
      delegated: true,
      maxLedger: t.allowanceExpirationLedger,
    });
    expect(upto?.receiver).toBeUndefined();
    const [payment] = simulate.mock.calls[0]!;
    expect(payment.settle).toEqual({ actual: 300n });
  });

  it("refuses a facilitator-delegated payment that brings a receiver entry: the facilitator signs its own", async () => {
    const { deps, simulate } = setup();
    const t = terms();
    const p = payload(await entry(t), {
      receiverAuthorization: receiver(t, 300n, { who: t.receiverAuthorizer }).toXDR("base64"),
    });
    await expect(
      checkUpto(deps, p, requirements({ amount: "300" }), "settle"),
    ).resolves.toMatchObject({
      response: refused("invalid_upto_stellar_payload_receiver_authorization"),
    });
    expect(simulate).not.toHaveBeenCalled();
  });
});

describe("createChecker's dispatch", () => {
  function deps(
    withUpto: boolean,
  ): VerifierDeps & { upstream: { verify: ReturnType<typeof vi.fn> } } {
    const rpc = { getLedgerEntries: vi.fn(async () => ({ entries: [], latestLedger: CURRENT })) };
    return {
      network,
      upstream: {
        verify: vi.fn(async () => ({
          answer: { isValid: false, invalidReason: "upstream" },
          currentLedger: CURRENT,
        })),
      },
      facilitator,
      channels: [channel],
      minValidityLedgers: 12,
      maxValidityLedgers: 66,
      missingTrustline: async () => undefined,
      nonceUsed: async () => false,
      metrics: memoryMetrics().for({ network }),
      logger: { warn: () => {} },
      assets: createAssetKinds({
        rpc: rpc as never,
        known: [],
        network,
        logger: { warn: () => {} },
      }),
      rpc: rpc as never,
      ...(withUpto && {
        upto: {
          proxy,
          receiverAuthorizers: [facilitator],
          latest: async () => ({ sequence: CURRENT, closeTime: Number(NOW) }),
          ledgerCloseSeconds: async () => CLOSE_SECONDS,
          account: async (address: string) => account(Keypair.fromPublicKey(address)),
          payToOwner: async () => "operator:seller",
          nonceUsed: async () => false,
          simulate: async () => ({ ok: true as const, minResourceFee: 22_895n }),
        },
      }),
    };
  }

  it("passes /settle's phase to upto's checks, which take the actual amount and the seller's entry", async () => {
    // Dropped here, every real upto /settle would run /verify's rules and be refused.
    const d = deps(true);
    const t = terms({ receiverAuthorizer: seller });
    const sellerEntry = receiver(t, 300n);
    const { response, upto } = await createChecker(d)(
      payload(await entry(t), { receiverAuthorization: sellerEntry.toXDR("base64") }),
      requirements({
        amount: "300",
        extra: { areFeesSponsored: true, receiverAuthorizer: seller },
      }),
      undefined,
      "settle",
    );
    expect(response.isValid).toBe(true);
    expect(upto?.actual).toBe(300n);
    expect(upto?.receiver?.toXDR("base64")).toBe(sellerEntry.toXDR("base64"));
  });

  it("sends upto to its own checks while UPTO_VERIFY is on", async () => {
    const d = deps(true);
    const { response, upto, verified } = await createChecker(d)(
      payload(await entry(terms())),
      requirements(),
    );
    expect(response.isValid).toBe(true);
    expect(upto?.payer).toBe(client.publicKey());
    expect(verified).toBeUndefined();
    expect(d.upstream.verify).not.toHaveBeenCalled();
  });

  it("leaves upto on the exact path, refused as before, while it is off", async () => {
    const d = deps(false);
    const { response, upto } = await createChecker(d)(
      payload(await entry(terms())),
      requirements(),
    );
    expect(response.isValid).toBe(false);
    expect(upto).toBeUndefined();
  });
});

describe("createCloseTimeReader", () => {
  const timing = (ms: number) => ({
    entries: [
      {
        val: xdr.LedgerEntryData.configSetting(
          xdr.ConfigSettingEntry.configSettingScpTiming(
            new xdr.ConfigSettingScpTiming({
              ledgerTargetCloseTimeMilliseconds: ms,
              nominationTimeoutInitialMilliseconds: 1000,
              nominationTimeoutIncrementMilliseconds: 1000,
              ballotTimeoutInitialMilliseconds: 1000,
              ballotTimeoutIncrementMilliseconds: 1000,
            }),
          ),
        ),
      },
    ],
  });

  it("reads the network's target close time and keeps it for the TTL", async () => {
    let clock = 0;
    const rpc = { getLedgerEntries: vi.fn(async () => timing(5000)) };
    const read = createCloseTimeReader(rpc as never, 1_000, () => clock);
    await expect(read()).resolves.toBe(5);
    clock = 999;
    await expect(read()).resolves.toBe(5);
    expect(rpc.getLedgerEntries).toHaveBeenCalledTimes(1);
    clock = 1_000;
    rpc.getLedgerEntries.mockResolvedValueOnce(timing(4000));
    await expect(read()).resolves.toBe(4);
  });

  it("throws when the setting is missing, so the payment gets no verdict", async () => {
    const rpc = { getLedgerEntries: vi.fn(async () => ({ entries: [] })) };
    await expect(createCloseTimeReader(rpc as never)()).rejects.toThrow(/SCP timing/);
  });
});
