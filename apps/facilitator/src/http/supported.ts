import type { Network, SupportedResponse } from "@x402/core/types";

/**
 * The `GET /supported` answer (AD-13): `exact` on the network, with fees sponsored, which the
 * Stellar client requires; the Bazaar extension; and the facilitator key as the only signer. The
 * channels sign through that key, so they are never listed (ADR 0005).
 *
 * `upto` is listed only where this process judges it (`UPTO_VERIFY`), so what it advertises is what
 * it accepts (task 0015). Its `receiverAuthorizer` is the fee account: a seller that puts it in its
 * offer gets facilitator-delegated mode (the spec's "Receiver Authorizer Modes", ADR 0017).
 */
export function supportedResponse(
  network: Network,
  facilitator: string,
  { upto = false }: { upto?: boolean } = {},
): SupportedResponse {
  return {
    kinds: [
      { x402Version: 2, scheme: "exact", network, extra: { areFeesSponsored: true } },
      ...(upto
        ? [
            {
              x402Version: 2,
              scheme: "upto",
              network,
              extra: { areFeesSponsored: true, receiverAuthorizer: facilitator },
            },
          ]
        : []),
    ],
    extensions: ["bazaar"],
    signers: { "stellar:*": [facilitator] },
  };
}
