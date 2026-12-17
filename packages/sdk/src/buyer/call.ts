import { x402Client } from "@x402/core/client";
import {
  getRpcClient,
  InsufficientBalanceError,
  STELLAR_ASSET_ADDRESS_REGEX,
  STELLAR_DESTINATION_ADDRESS_REGEX,
  TrustlineMissingError,
  USDC_PUBNET_ADDRESS,
  USDC_TESTNET_ADDRESS,
  type ClientStellarSigner,
} from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { utcDay, type BudgetEntry, type BudgetStore } from "./budget.js";
import { PaymentError } from "./errors.js";
import { askedExpiry, asksForTransfer } from "./guard.js";
import { MAX_AUTHORIZATION_LEDGERS } from "./sent.js";

/** The networks a buyer can pay on, by their CAIP-2 ids. */
export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

/** What one asset may cost, in its atomic units: 10000 is 0.001 USDC. */
export interface AssetLimits {
  /** The largest price one call may pay. */
  maxPerCall: bigint;
  /** The most one UTC day may spend, kept in `BuyerConfig.budget`. Without it, no daily budget. */
  daily?: bigint;
}

export interface BuyerConfig {
  /**
   * Holds the buyer's key, such as `createEd25519Signer(secret, network)`. Its `address` pays and
   * keys the budget. It is asked to sign only the transfer of the offer chosen.
   */
  signer: ClientStellarSigner;
  /** The one network this buyer pays on: a seller's offer on another is never paid. */
  network: StellarNetwork;
  /**
   * The network's Soroban RPC. By default the public one on testnet; mainnet has no default, so
   * name one there.
   */
  rpcUrl?: string;
  /** The assets that may be paid in, by contract address; an offer in any other is refused. */
  assets: Record<string, AssetLimits>;
  /** Where the day's spending is kept. Required as soon as an asset has a `daily` budget. */
  budget?: BudgetStore;
  /** The clock that decides the day; tests set it. */
  now?: () => Date;
  /**
   * The terms the caller saw before calling, such as a catalog listing's `accepts`. With them, a
   * seller's offer is paid only when it names a quoted `payTo` for its network and asks at most the
   * quoted amount for the same scheme, network and asset; a lower price passes. An empty list
   * refuses every offer. Without them, any offer within the limits is paid.
   */
  quoted?: readonly QuotedOffer[];
}

/** One offer the caller saw before calling: a catalog listing's `accepts` entry. */
export interface QuotedOffer {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  /** In the asset's atomic units. */
  amount: string;
}

/** Why a seller's offer is not one the caller was quoted, or `undefined` when it is. */
function unquoted(
  offer: { scheme: string; network: string; asset: string; payTo: string; amount: string },
  quoted: readonly QuotedOffer[],
): "payto_changed" | "price_raised" | "terms_changed" | undefined {
  const onNetwork = quoted.filter((quote) => quote.network === offer.network);
  // A listing is keyed by network and payTo: another account on the same network is another seller.
  if (onNetwork.length > 0 && !onNetwork.some((quote) => quote.payTo === offer.payTo)) {
    return "payto_changed";
  }
  const same = onNetwork.filter(
    (quote) =>
      quote.payTo === offer.payTo && quote.scheme === offer.scheme && quote.asset === offer.asset,
  );
  if (same.length === 0) return "terms_changed";
  // Both whole numbers of atomic units: a price that isn't one is left to the policy's own check.
  if (!/^[0-9]+$/.test(offer.amount)) return undefined;
  const price = BigInt(offer.amount);
  return same.some((quote) => /^[0-9]+$/.test(quote.amount) && price <= BigInt(quote.amount))
    ? undefined
    : "price_raised";
}

/**
 * The price refused as `price_raised`: what the offer asks, and the most a quote for its terms
 * allows. Both are whole numbers of atomic units, so the message carries no seller text.
 */
function raisedPrice(
  offer: { scheme: string; network: string; asset: string; payTo: string; amount: string },
  quoted: readonly QuotedOffer[],
): string | undefined {
  const listed = quoted
    .filter(
      (quote) =>
        quote.network === offer.network &&
        quote.payTo === offer.payTo &&
        quote.scheme === offer.scheme &&
        quote.asset === offer.asset &&
        /^[0-9]+$/.test(quote.amount),
    )
    .map((quote) => BigInt(quote.amount))
    .reduce<bigint | undefined>(
      (most, amount) => (most === undefined || amount > most ? amount : most),
      undefined,
    );
  // A quote that isn't a whole number allows nothing, and has no amount to name.
  if (listed === undefined) return undefined;
  return (
    `The seller asks ${BigInt(offer.amount)} atomic units, more than the listing's ${listed}, ` +
    "in the same asset."
  );
}

/** The refusal for the first reason, in this order, that stopped every offer. */
const UNQUOTED_REFUSALS = {
  payto_changed: "The seller names another account to pay than the listing does.",
  price_raised: "The seller asks more than the listing's price.",
  terms_changed: "The seller asks for a scheme, network or asset the listing does not offer.",
} as const;

/**
 * The longest a seller may keep a signed payment valid: 300 s is the `@x402/express` default. A
 * longer one could be settled long after the caller got its answer.
 */
export const MAX_AUTHORIZATION_SECONDS = 300;

/** The offer the client was asked to sign; `countedIn` is where its amount was counted, if it was. */
export interface PaidOffer {
  network: string;
  asset: string;
  payTo: string;
  amount: bigint;
  countedIn?: BudgetEntry;
  /** The latest ledger read before signing. */
  signedLedger: number;
}

/** One call's client and what happened on it. */
export interface PaymentCall {
  client: x402Client;
  /** The offer chosen, once the client was asked to sign it. */
  paid(): PaidOffer | undefined;
  /** Why there is no payment to send: the client refused every offer, or signing failed. */
  failure(): PaymentError | undefined;
  /** Returns the counted amount to the budget: for a payment never sent to the seller. */
  giveBack(): Promise<void>;
}

/**
 * A config that could not hold its limits, or that has no RPC to read its network from, is refused
 * when the helper is made, not at a payment.
 */
export function checkConfig(config: BuyerConfig): void {
  try {
    getRpcClient(config.network, { url: config.rpcUrl });
  } catch (error) {
    throw new Error(
      `A buyer on ${config.network} cannot read its network: pass \`rpcUrl\`, the URL of a Soroban ` +
        `RPC of that network. (${String(error)})`,
      { cause: error },
    );
  }
  for (const [asset, { maxPerCall, daily }] of Object.entries(config.assets)) {
    if (maxPerCall < 0n || (daily !== undefined && daily < 0n)) {
      throw new Error(`The limits of ${asset} must not be negative.`);
    }
    // A budget kept nowhere would start from zero with every process and hold nothing.
    if (daily !== undefined && !config.budget) {
      throw new Error(
        `${asset} has a daily budget and no store to keep it in: pass \`budget\`, such as ` +
          "memoryBudget() for one process.",
      );
    }
  }
}

/**
 * The classic assets behind upstream's default asset contracts, as `changeTrust` takes them: a
 * contract's id is a hash, so it can't be read back from the id. `buyer.test.ts` checks each
 * against its id.
 */
export const CLASSIC_ASSETS: Readonly<Record<string, string>> = {
  [USDC_TESTNET_ADDRESS]: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  [USDC_PUBNET_ADDRESS]: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

/** An asset contract as a message names it: the classic asset too, when it is a known one. */
function assetName(asset: string): string {
  const classic = CLASSIC_ASSETS[asset];
  return classic ? `${classic} (the asset contract ${asset})` : `the asset contract ${asset}`;
}

/**
 * The error for a payment that could not be signed. `@x402/stellar` simulates before it signs and
 * names what the asset contract refused: a missing trustline, the payer's or the seller's, or a
 * balance too low. Any other failure, and a simulation it could not name, is `payment_failed`.
 */
function signingFailure(error: Error, payer: string, payTo: string | undefined): PaymentError {
  if (error instanceof InsufficientBalanceError) {
    return new PaymentError("insufficient_funds", "The payer does not hold enough of the asset.", {
      cause: error,
    });
  }
  // The account and the asset go into the message an agent may read, so only in an address's
  // shape: upstream takes them from the simulation, but another scheme could put any text there.
  if (
    error instanceof TrustlineMissingError &&
    STELLAR_DESTINATION_ADDRESS_REGEX.test(error.account) &&
    STELLAR_ASSET_ADDRESS_REGEX.test(error.asset)
  ) {
    const named = { cause: error, account: error.account, asset: error.asset };
    const asset = assetName(error.asset);
    // The asset contract stops at its first failure, the payer's side first, so a payer without a
    // trustline says nothing about the seller's.
    if (error.account === payer) {
      return new PaymentError(
        "payer_trustline_missing",
        `The payer ${error.account} has no trustline to ${asset} and must add one before it can ` +
          "pay. The seller's account was not checked. Nothing was sent.",
        named,
      );
    }
    // As the facilitator's refusal says: the SAC reports an account that doesn't exist the same way.
    if (error.account === payTo) {
      return new PaymentError(
        "payto_trustline_missing",
        `The seller's account ${error.account} has no trustline to ${asset}: the account must ` +
          "exist and hold one, and only the seller can add it. Nothing was sent.",
        named,
      );
    }
  }
  return new PaymentError("payment_failed", "The payment could not be created.", { cause: error });
}

/**
 * A client for one call, with the limits on it. One client per call, so its hooks know which
 * payment is this call's: upstream's hooks cannot tell one call's from another's on a shared
 * client, and its refusals carry no code.
 */
export function startCall(config: BuyerConfig): PaymentCall {
  const now = config.now ?? (() => new Date());
  let refusal: PaymentError | undefined;
  let paid: PaidOffer | undefined;
  let signingError: Error | undefined;

  // The RPC's simulation says what to sign, so nothing is signed but one transfer of the offer
  // chosen. A second entry is refused too, the same transfer included: it could pay twice.
  let signed = false;
  const signer: ClientStellarSigner = {
    address: config.signer.address,
    signAuthEntry: async (preimage, options) => {
      // The offer chosen, set by the hook below before anything is signed.
      const { asset, payTo, amount, signedLedger } = paid!;
      const payer = config.signer.address;
      const transfer = { network: config.network, asset, payer, payTo, amount };
      if (signed || !asksForTransfer(preimage, transfer)) {
        refusal = new PaymentError(
          "unexpected_authorization",
          "The RPC asked for another signature than the one for this payment's transfer. Nothing " +
            "was sent. Use another RPC.",
        );
        throw refusal;
      }
      // Upstream counts the seller's seconds in ledgers from its own estimate and from the ledger
      // the RPC names, so the expiry is checked too (0043).
      const expirationLedger = askedExpiry(preimage);
      if (expirationLedger - signedLedger > MAX_AUTHORIZATION_LEDGERS) {
        refusal = new PaymentError(
          "unsupported_payment",
          `The payment would be valid for more than ${MAX_AUTHORIZATION_LEDGERS} ledgers; ` +
            "nothing was signed.",
          { cause: `expires in ledger ${expirationLedger}, signed after ${signedLedger}` },
        );
        throw refusal;
      }
      signed = true;
      return config.signer.signAuthEntry(preimage, options);
    },
  };
  const scheme = new ExactStellarScheme(signer, { url: config.rpcUrl });
  // Upstream's own spend controls are off: these limits are in atomic units per asset and name
  // why they refused.
  const client = x402Client.fromConfig({
    schemes: [{ network: config.network, client: scheme }],
    spendControls: false,
  });

  const giveBack = async () => {
    if (!paid?.countedIn || !config.budget) return;
    try {
      await config.budget.giveBack(paid.countedIn, paid.amount);
    } catch {
      // The amount stays counted for the day: too strict, never too loose.
    }
  };

  // With quoted terms, first keep only the seller's offers they allow, refusing with payto_changed,
  // price_raised or terms_changed when none is left. Of those, keep the ones in an allowed asset,
  // at a price above zero, with a short enough authorization and within the per-call limit; the
  // library pays the first one left, and the daily budget is counted when it is chosen.
  client.registerPolicy((_version, sellerOffers) => {
    let offers = sellerOffers;
    if (config.quoted) {
      const quoted = config.quoted;
      const reasons = new Set(offers.map((offer) => unquoted(offer, quoted)));
      offers = offers.filter((offer) => unquoted(offer, quoted) === undefined);
      if (offers.length === 0) {
        const code = (Object.keys(UNQUOTED_REFUSALS) as (keyof typeof UNQUOTED_REFUSALS)[]).find(
          (reason) => reasons.has(reason),
        )!;
        // The first offer refused for the code names its amounts; a raised price is the one
        // refusal an agent may weigh, so it says by how much.
        const raised =
          code === "price_raised" &&
          sellerOffers.find((offer) => unquoted(offer, quoted) === "price_raised");
        refusal = new PaymentError(
          code,
          (raised && raisedPrice(raised, quoted)) || UNQUOTED_REFUSALS[code],
        );
        return [];
      }
    }
    const allowed = offers.filter((offer) => Object.hasOwn(config.assets, offer.asset));
    // A zero or negative price would be counted before the library refuses to sign it, and a
    // negative count raises the day's budget until it is given back.
    const priced = allowed.filter((offer) => /^[1-9][0-9]*$/.test(offer.amount));
    const shortLived = priced.filter(
      (offer) => offer.maxTimeoutSeconds <= MAX_AUTHORIZATION_SECONDS,
    );
    const affordable = shortLived.filter(
      (offer) => BigInt(offer.amount) <= config.assets[offer.asset]!.maxPerCall,
    );
    if (allowed.length === 0) {
      refusal = new PaymentError("asset_not_allowed", "The seller asks for an asset not allowed.");
    } else if (priced.length === 0) {
      refusal = new PaymentError(
        "unsupported_payment",
        "The seller's price is not a whole number of atomic units above zero.",
      );
    } else if (shortLived.length === 0) {
      refusal = new PaymentError(
        "unsupported_payment",
        `The seller wants the payment valid for more than ${MAX_AUTHORIZATION_SECONDS} s.`,
      );
    } else if (affordable.length === 0) {
      refusal = new PaymentError("over_price_limit", "The price is over the per-call limit.");
    }
    return affordable;
  });
  client.onBeforePaymentCreation(async ({ selectedRequirements: offer }) => {
    // Read before anything is counted: the payment cannot land in this ledger or before it, which
    // bounds how long a missing nonce says it never will (0043).
    let signedLedger: number;
    try {
      const rpc = getRpcClient(config.network, { url: config.rpcUrl });
      signedLedger = (await rpc.getLatestLedger()).sequence;
    } catch (error) {
      refusal = new PaymentError(
        "payment_failed",
        "The network's latest ledger cannot be read, so nothing is signed.",
        { cause: error },
      );
      return { abort: true, reason: refusal.code };
    }
    const amount = BigInt(offer.amount);
    const daily = config.assets[offer.asset]!.daily;
    let countedIn: BudgetEntry | undefined;
    if (daily !== undefined && config.budget) {
      // The day's spending is read and the amount counted in one step, so callers paying at the
      // same moment never pass the day together. Once sent the amount is never given back, so a
      // seller cannot return it to the budget by claiming the payment failed.
      countedIn = { day: utcDay(now()), payer: config.signer.address, asset: offer.asset };
      let counted = false;
      try {
        counted = await config.budget.count(countedIn, amount, daily);
      } catch (error) {
        // How much is left today is unknown: pay nothing.
        refusal = new PaymentError(
          "payment_failed",
          "The budget store cannot be read or written, so nothing is paid.",
          { cause: error },
        );
      }
      if (!counted) {
        refusal ??= new PaymentError("over_budget", "The payment would exceed the daily budget.");
        return { abort: true, reason: refusal.code };
      }
    }
    paid = {
      network: offer.network,
      asset: offer.asset,
      payTo: offer.payTo,
      amount,
      countedIn,
      signedLedger,
    };
  });
  // Nothing was sent: signing failed (a payer without the trustline or the funds fails here, in
  // simulation), so the amount goes back to the budget.
  client.onPaymentCreationFailure(async ({ error }) => {
    signingError = error;
    await giveBack();
  });

  return {
    client,
    paid: () => paid,
    failure: () =>
      refusal ?? (signingError && signingFailure(signingError, config.signer.address, paid?.payTo)),
    giveBack,
  };
}
