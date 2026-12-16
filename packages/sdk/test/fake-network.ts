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
  /** Seconds between two ledgers in Horizon's list; default 5. */
  ledgerSeconds: number;
  /**
   * The auth entries the recording simulation answers with, made from the simulated call and a
   * nonce not used before; default `honestEntries`.
   */
  authEntries: (call: xdr.InvokeContractArgs, nonce: bigint) => xdr.SorobanAuthorizationEntry[];
  /** When set, every simulation fails with this text, e.g. `HostError: Error(Contract, #10)`. */
  simulationError: string | undefined;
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
    ledgerSeconds: 5,
    authEntries: honestEntries,
    simulationError: undefined,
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
): xdr.SorobanAuthorizationEntry[] {
  const from = Address.fromScVal(call.args()[0]!).toString();
  return [unsignedEntry(from, nonce, invocationOf(call))];
}

/** An entry as a recording simulation answers it: the signature and its expiry left empty. */
export function unsignedEntry(
  account: string,
  nonce: bigint,
  rootInvocation: xdr.SorobanAuthorizedInvocation,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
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
  if (state.simulationError !== undefined)
    return { latestLedger: state.latestLedger, error: state.simulationError };
  const given = authEntriesOf(transaction);
  const entries =
    given.length > 0
      ? given
      : state.authEntries(contractCall(transaction).func.invokeContract(), nonce);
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

/** The Stellar SDK decodes the ledger's header and meta, so both are real XDR, empty inside. */
function latestLedger(state: FakeNetwork) {
  const none = Buffer.alloc(32);
  const header = new xdr.LedgerHeader({
    ledgerVersion: 25,
    previousLedgerHash: none,
    scpValue: new xdr.StellarValue({
      txSetHash: none,
      closeTime: xdr.Uint64.fromString("0"),
      upgrades: [],
      ext: xdr.StellarValueExt.stellarValueBasic(),
    }),
    txSetResultHash: none,
    bucketListHash: none,
    ledgerSeq: state.latestLedger,
    totalCoins: xdr.Int64.fromString("0"),
    feePool: xdr.Int64.fromString("0"),
    inflationSeq: 0,
    idPool: xdr.Uint64.fromString("0"),
    baseFee: 100,
    baseReserve: 5_000_000,
    maxTxSetSize: 100,
    skipList: [none, none, none, none],
    ext: new xdr.LedgerHeaderExt(0),
  });
  const meta = new xdr.LedgerCloseMeta(
    0,
    new xdr.LedgerCloseMetaV0({
      ledgerHeader: new xdr.LedgerHeaderHistoryEntry({
        hash: none,
        header,
        ext: new xdr.LedgerHeaderHistoryEntryExt(0),
      }),
      txSet: new xdr.TransactionSet({ previousLedgerHash: none, txes: [] }),
      txProcessing: [],
      upgradesProcessing: [],
      scpInfo: [],
    }),
  );
  return {
    id: none.toString("hex"),
    sequence: state.latestLedger,
    protocolVersion: 25,
    closeTime: "0",
    headerXdr: header.toXDR("base64"),
    metadataXdr: meta.toXDR("base64"),
  };
}

/** Horizon's newest ledgers, newest first, `ledgerSeconds` apart. */
function ledgersPage(state: FakeNetwork, limit: number) {
  const newest = Date.parse("2026-01-01T00:00:00Z");
  const records = Array.from({ length: limit }, (_, age) => ({
    sequence: state.latestLedger - age,
    closed_at: new Date(newest - age * state.ledgerSeconds * 1000).toISOString(),
    _links: {},
  }));
  return { _links: {}, _embedded: { records } };
}
