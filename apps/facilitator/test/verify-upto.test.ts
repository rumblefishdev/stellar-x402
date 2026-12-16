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
  clientInvocation,
  createCloseTimeReader,
  type UptoCheckDeps,
  type UptoTerms,
  type UptoVerifyDeps,
} from "../src/settlement/verify-upto.js";
import type { UptoSimulated } from "../src/settlement/simulate-upto.js";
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
}

/** The client's entry for `t`, signed as `@stellar/stellar-sdk`'s `authorizeEntry` signs one. */
async function entry(t: UptoTerms, signing: Signing = {}): Promise<xdr.SorobanAuthorizationEntry> {
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(t.from).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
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
    ext: new xdr.AccountEntryExt(0),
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
  } = {},
) {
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
    },
  };
  const check = (p: PaymentPayload, r: PaymentRequirements = requirements()) =>
    checkUpto(deps, p, r);
  return { check, nonceUsed, latest, deps, simulate };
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

  it("accepts a self-managed payment, as not delegated", async () => {
    const { check } = setup();
    const r = requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
    const signed = await entry(terms({ receiverAuthorizer: seller }));
    const { response, upto } = await check(payload(signed), r);
    expect(response.isValid).toBe(true);
    expect(upto?.delegated).toBe(false);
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
    it("runs last, with the entry, the terms and the mode", async () => {
      const { check, simulate } = setup();
      const signed = await entry(terms());
      await check(payload(signed));
      expect(simulate).toHaveBeenCalledOnce();
      const [payment] = simulate.mock.calls[0]!;
      expect(payment.delegated).toBe(true);
      expect(payment.entry.toXDR("base64")).toBe(signed.toXDR("base64"));
      expect(payment.terms).toMatchObject({
        from: client.publicKey(),
        to: payTo,
        maxAmount: 1000n,
      });
    });

    it("tells a self-managed payment's simulation it isn't delegated", async () => {
      const { check, simulate } = setup();
      const r = requirements({ extra: { areFeesSponsored: true, receiverAuthorizer: seller } });
      await check(payload(await entry(terms({ receiverAuthorizer: seller }))), r);
      expect(simulate.mock.calls[0]![0].delegated).toBe(false);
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

describe("createChecker's dispatch", () => {
  function deps(
    withUpto: boolean,
  ): VerifierDeps & { upstream: { verify: ReturnType<typeof vi.fn> } } {
    const rpc = { getLedgerEntries: vi.fn(async () => ({ entries: [], latestLedger: CURRENT })) };
    return {
      network,
      upstream: { verify: vi.fn(async () => ({ isValid: false, invalidReason: "upstream" })) },
      facilitator,
      channels: [channel],
      minValidityLedgers: 12,
      maxValidityLedgers: 66,
      latestLedger: async () => CURRENT,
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
          nonceUsed: async () => false,
          simulate: async () => ({ ok: true as const, minResourceFee: 22_895n }),
        },
      }),
    };
  }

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
