import {
  Address,
  Networks,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  DEFAULT_PUBNET_HORIZON_URL,
  DEFAULT_TESTNET_HORIZON_URL,
  DEFAULT_TESTNET_RPC_URL,
} from "@x402/stellar";

// A Stellar network at the wire: the RPC and the Horizon a buyer's client reads before it signs.
// The Stellar SDK sends both through the global `fetch`, so a test puts this one in its place:
//
//   const network = fakeNetwork();
//   vi.stubGlobal("fetch", network.fetch);

export interface FakeNetworkSettings {
  /** The network it stands for; default testnet. Decides the passphrase and Horizon's address. */
  network: "stellar:testnet" | "stellar:pubnet";
  /** The only RPC address that answers; default testnet's public one. Mainnet has none: set it. */
  rpcUrl: string;
  /** The latest closed ledger; default 1000. */
  latestLedger: number;
  /**
   * The auth entries the recording simulation answers with, made from the simulated call and a
   * nonce not used before; default `honestEntries`.
   */
  authEntries: (call: xdr.InvokeContractArgs, nonce: bigint) => xdr.SorobanAuthorizationEntry[];
  /** What the asset contract refuses the transfer with, its diagnostic event's data; default none. */
  refusal?: xdr.ScVal[];
}

export interface NetworkRequest {
  /** The JSON-RPC method, or `GET /ledgers` for Horizon's list. */
  method: string;
  host: string;
  /** The transaction the request carried, decoded; only `simulateTransaction` has one. */
  transaction?: Transaction;
}

interface RpcCall {
  id: number;
  method: string;
  params: { transaction: string };
}

/** The settings can be changed between two requests: each answer reads them anew. */
export interface FakeNetwork extends FakeNetworkSettings {
  /** Every request received, in order, a refused one included. */
  requests: NetworkRequest[];
  fetch: typeof fetch;
}

/** A network that answers honestly unless a setting says otherwise. */
export function fakeNetwork(settings: Partial<FakeNetworkSettings> = {}): FakeNetwork {
  let lastNonce = 0n;
  const state: FakeNetwork = {
    network: "stellar:testnet",
    rpcUrl: DEFAULT_TESTNET_RPC_URL,
    latestLedger: 1000,
    authEntries: honestEntries,
    ...settings,
    requests: [],
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);

      const horizon =
        state.network === "stellar:pubnet"
          ? DEFAULT_PUBNET_HORIZON_URL
          : DEFAULT_TESTNET_HORIZON_URL;
      if (url.origin === horizon && url.pathname === "/ledgers") {
        state.requests.push({ method: "GET /ledgers", host: url.host });
        return Response.json(ledgersPage(state, Number(url.searchParams.get("limit"))));
      }
      if (url.href !== new URL(state.rpcUrl).href) {
        state.requests.push({ method: request.method, host: url.host });
        throw new Error(`fake network: no answer for ${request.method} ${url.href}`);
      }

      const { id, method, params } = (await request.json()) as RpcCall;
      if (method === "getLatestLedger") {
        state.requests.push({ method, host: url.host });
        return Response.json({ jsonrpc: "2.0", id, result: latestLedger(state) });
      }
      if (method === "simulateTransaction") {
        const passphrase = state.network === "stellar:pubnet" ? Networks.PUBLIC : Networks.TESTNET;
        const transaction = TransactionBuilder.fromXDR(params.transaction, passphrase);
        if (!(transaction instanceof Transaction))
          throw new Error("fake network: a fee bump cannot be simulated");
        state.requests.push({ method, host: url.host, transaction });
        lastNonce += 1n;
        const result = simulation(state, transaction, lastNonce);
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      state.requests.push({ method, host: url.host });
      throw new Error(`fake network: no answer for the RPC method ${method}`);
    },
  };
  return state;
}

/** What an honest RPC records for `transfer(from, to, amount)`: one entry, `from` allows the call. */
export function honestEntries(
  call: xdr.InvokeContractArgs,
  nonce: bigint,
  kind?: CredentialKind,
): xdr.SorobanAuthorizationEntry[] {
  const from = Address.fromScVal(call.args[0]!).toString();
  return [unsignedEntry(from, nonce, invocationOf(call), kind)];
}

/**
 * The two kinds of address credentials (CAP-71). An RPC records `addressV2` when it is asked to,
 * as stellar-sdk 17 does, and `address` when it doesn't know the question.
 */
export type CredentialKind = "address" | "addressV2";

/** An entry as a recording simulation answers it: the signature and its expiry left empty. */
export function unsignedEntry(
  account: string,
  nonce: bigint,
  rootInvocation: xdr.SorobanAuthorizedInvocation,
  kind: CredentialKind = "addressV2",
  signature: xdr.ScVal = xdr.ScVal.scvVoid(),
): xdr.SorobanAuthorizationEntry {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(account).toScAddress(),
    nonce,
    signatureExpirationLedger: 0,
    signature,
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      kind === "addressV2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
    rootInvocation,
  });
}

/** The permission to make `call`, and the calls under it. */
export function invocationOf(
  call: xdr.InvokeContractArgs,
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
    subInvocations,
  });
}

/** The auth entries of a transaction's one contract call. */
export function authEntriesOf(transaction: Transaction): xdr.SorobanAuthorizationEntry[] {
  return contractCall(transaction).auth ?? [];
}

function contractCall(transaction: Transaction) {
  const [operation] = transaction.operations;
  if (transaction.operations.length !== 1 || operation?.type !== "invokeHostFunction")
    throw new Error("fake network: expected a transaction with one contract call");
  return operation;
}

/** Without entries a simulation records the ones needed; with them it checks and returns them. */
function simulation(state: FakeNetwork, transaction: Transaction, nonce: bigint) {
  if (state.refusal) {
    return {
      latestLedger: state.latestLedger,
      error: "HostError: Error(Contract, #0)",
      events: [diagnosticError(state.refusal).toXDR("base64")],
    };
  }
  const given = authEntriesOf(transaction);
  const entries =
    given.length > 0
      ? given
      : state.authEntries(
          xdr.expectUnionVariant(contractCall(transaction).func, "hostFunctionTypeInvokeContract")
            .invokeContract,
          nonce,
        );
  return {
    latestLedger: state.latestLedger,
    minResourceFee: "100",
    transactionData: new SorobanDataBuilder().build().toXDR("base64"),
    results: [
      {
        auth: entries.map((entry) => entry.toXDR("base64")),
        xdr: xdr.ScVal.scvVoid().toXDR("base64"),
      },
    ],
  };
}

/** The event an RPC answers beside a refused simulation's error. */
function diagnosticError(data: xdr.ScVal[]): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error")],
          data: xdr.ScVal.scvVec(data),
        }),
      ),
    }),
  });
}

/** The Stellar SDK decodes the ledger's header and meta: zeros of these lengths are both, empty. */
function latestLedger(state: FakeNetwork) {
  return {
    id: "0".repeat(64),
    sequence: state.latestLedger,
    protocolVersion: 25,
    closeTime: "0",
    headerXdr: Buffer.alloc(324).toString("base64"),
    metadataXdr: Buffer.alloc(412).toString("base64"),
  };
}

/** Horizon's newest ledgers, newest first, 5 seconds apart. */
function ledgersPage(state: FakeNetwork, limit: number) {
  const newest = Date.parse("2026-01-01T00:00:00Z");
  const records = Array.from({ length: limit }, (_, age) => ({
    sequence: state.latestLedger - age,
    closed_at: new Date(newest - age * 5000).toISOString(),
    _links: {},
  }));
  return { _links: {}, _embedded: { records } };
}
