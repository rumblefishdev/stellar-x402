import { rpcServer } from "./rpc-server.js";
import type { SorobanRpc } from "./types.js";

export interface RpcEndpoint {
  /** A label for logs and events, e.g. the provider's name or URL. */
  name: string;
  rpc: SorobanRpc;
}

export interface FallbackRpcOptions {
  /** A call that takes longer counts as a failure of that endpoint. */
  timeoutMs?: number;
  /**
   * The same for the plain reads: the latest ledger, ledger entries and a transaction's status.
   * `timeoutMs` when unset.
   */
  readTimeoutMs?: number;
  /**
   * How long an endpoint may take before the next one is asked too, while the first may still
   * answer. Unset, the next one is asked only once an endpoint failed.
   */
  askNextAfterMs?: number;
  /**
   * A `getLatestLedger` answer whose ledger closed longer ago than this counts as a failure of that
   * endpoint: a frozen one keeps answering, so nothing else moves calls off it. Compared with this
   * machine's clock. Unset, the age is not checked.
   */
  maxLedgerAgeSeconds?: number;
  /**
   * Called when calls move to another endpoint. `error` is how the one they were on failed, or
   * `undefined` when it was only slower than `to`. `by` is the method or caller that saw it.
   */
  onSwitch?: (from: string, to: string, error: unknown, by: string) => void;
  /**
   * Called for each endpoint that failed a send or gave it no answer in time, also when another one
   * took the envelope. A send moves no calls, so {@link onSwitch} never tells of it.
   */
  onSendFailure?: (endpoint: string, error: unknown) => void;
  now?: () => number;
}

/** What one endpoint answered when every one was asked for its latest ledger. */
export type EndpointCheck = { name: string; sequence: number } | EndpointFailure;

/** How one endpoint failed one call. */
export interface EndpointFailure {
  name: string;
  error: unknown;
}

/**
 * How many ledgers behind the newest one seen an answer may be: 15 s at 5 s a ledger. Healthy
 * endpoints trailed by at most one (129 samples of each public RPC, 2026-11-23).
 */
const MAX_LEDGERS_BEHIND = 3;

export class RpcTimeoutError extends Error {
  override readonly name = "RpcTimeoutError";
}

/** An endpoint answered from a ledger too old to count: it is frozen or far behind. */
export class StaleLedgerError extends Error {
  override readonly name = "StaleLedgerError";
}

/**
 * Every endpoint failed one call: refused the connection, answered an error status or a stale
 * ledger, or timed out. `cause` is the first failure, and `failures` are all of them, in the order
 * they came.
 */
export class RpcUnavailableError extends Error {
  override readonly name = "RpcUnavailableError";
  readonly failures: readonly EndpointFailure[];

  constructor(
    message: string,
    options: { cause?: unknown; failures?: readonly EndpointFailure[] } = {},
  ) {
    super(message, { cause: options.cause });
    this.failures = options.failures ?? [];
  }
}

/** What one asked endpoint ended with. */
type Outcome<T> = { index: number; answer: T } | { index: number; error: unknown };

/** The first answer, and what the other asked endpoints had done by then. */
interface First<T> {
  index: number;
  answer: T;
  failures: (EndpointFailure & { index: number })[];
  /** What those that had not answered yet will do. */
  silent: Promise<Outcome<T>>[];
}

/**
 * A {@link SorobanRpc} over several endpoints. A call goes to one of them; when that one takes
 * longer than `askNextAfterMs`, the next one is asked too, and when it fails, at once. The first
 * answer is the result. If every endpoint fails, an {@link RpcUnavailableError} is thrown.
 *
 * It remembers two things. One is the endpoint calls start on, the first one to begin with: a read
 * moves it to the endpoint that answered first, so a hung, slow or frozen endpoint costs one read
 * `askNextAfterMs`, and the next reads nothing. The other is the newest ledger any answer to a call
 * named: an answer read from a ledger over `MAX_LEDGERS_BEHIND` older is a failure of its endpoint,
 * since old state can refuse a good payment. An account that doesn't exist is an answer, not a
 * failure: `getLedgerEntries` returns no entry (see `readAccountEntry`).
 *
 * `sendTransaction` may reach several endpoints, because the network applies one signed envelope at
 * most once. Its answer is `uncertain` when another endpoint may have taken the envelope too. When
 * the first one to answer didn't take it, the other endpoints already asked are heard as well: one
 * that took the envelope wins, then one that refused it. A send says nothing about an endpoint's
 * reads, so it moves no calls.
 *
 * A response from a lagging endpoint is still correct for the submitter: `NOT_FOUND` carries that
 * endpoint's own latest ledger and close time, so lag cannot report a transaction as expired too
 * early. An endpoint near a bound can miss one that landed in its last ledger, so the submitter
 * trusts `NOT_FOUND` only a margin past either bound, which relies on this class's timeout (0088).
 */
export class FallbackRpc implements SorobanRpc {
  /** The endpoint calls start on. */
  private current = 0;
  /** How many times calls moved. */
  private moves = 0;
  /** The newest ledger any answer to a call named. */
  private newest = 0;
  private readonly timeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly endpoints: readonly RpcEndpoint[],
    private readonly opts: FallbackRpcOptions = {},
  ) {
    if (endpoints.length === 0) throw new Error("FallbackRpc needs at least one endpoint");
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.readTimeoutMs = opts.readTimeoutMs ?? this.timeoutMs;
    this.now = opts.now ?? Date.now;
  }

  /** One endpoint per URL, using {@link rpcServer}. */
  static fromUrls(urls: readonly string[], opts?: FallbackRpcOptions): FallbackRpc {
    return new FallbackRpc(
      urls.map((url) => ({ name: url, rpc: rpcServer(url) })),
      opts,
    );
  }

  /** Name of the endpoint calls start on now. */
  get active(): string {
    return this.endpoints[this.current]!.name;
  }

  getLedgerEntries: SorobanRpc["getLedgerEntries"] = (...a) =>
    this.firstAnswer("getLedgerEntries", this.readTimeoutMs, async (i) =>
      this.notOld(await this.endpoints[i]!.rpc.getLedgerEntries(...a)),
    );
  simulateTransaction: SorobanRpc["simulateTransaction"] = (...a) =>
    this.firstAnswer("simulateTransaction", this.timeoutMs, async (i) =>
      this.notOld(await this.endpoints[i]!.rpc.simulateTransaction(...a)),
    );
  getTransaction: SorobanRpc["getTransaction"] = (...a) =>
    this.firstAnswer("getTransaction", this.readTimeoutMs, async (i) =>
      this.notOld(await this.endpoints[i]!.rpc.getTransaction(...a)),
    );
  getLatestLedger: SorobanRpc["getLatestLedger"] = () =>
    this.firstAnswer("getLatestLedger", this.readTimeoutMs, (i) => this.freshLedger(i));

  sendTransaction: SorobanRpc["sendTransaction"] = async (tx, after) => {
    const previous = this.endpoints.findIndex(({ name }) => name === after);
    const start = previous === -1 ? this.current : previous + 1;
    const first = await this.askInTurn(
      start,
      this.timeoutMs,
      async (i) => this.notOld(await this.endpoints[i]!.rpc.sendTransaction(tx)),
      this.opts.onSendFailure,
    );
    const { failures, silent } = first;
    const tookIt = ({ answer: { status } }: { answer: { status: string } }) =>
      status === "PENDING" || status === "DUPLICATE";

    // Not taken, but a slower endpoint may have taken it: wait until each one answers, or times out.
    // A refusal counts before TRY_AGAIN_LATER, which only says that this endpoint didn't take it.
    const late = tookIt(first) ? [] : await Promise.all(silent);
    const answers = [first, ...late.filter((outcome) => "answer" in outcome)];
    const { index, answer } =
      answers.find(tookIt) ?? answers.find(({ answer }) => answer.status === "ERROR") ?? first;
    const uncertain = failures.length > 0 || answers.length < 1 + silent.length;
    return { ...answer, endpoint: this.endpoints[index]!.name, uncertain };
  };

  /**
   * One read: `ask` gets an endpoint's index and must be safe to run on several at once. Later calls
   * start on the endpoint that answered. `by` names the call in `onSwitch`. A caller that reaches
   * the endpoints another way, in the same order, asks through this too, so one outage moves every
   * call.
   */
  async firstAnswer<T>(
    by: string,
    timeoutMs: number,
    ask: (index: number) => Promise<T>,
  ): Promise<T> {
    const start = this.current;
    const moves = this.moves;
    const { index, answer, failures } = await this.askInTurn(start, timeoutMs, ask);
    // Not when another call moved calls meanwhile: its answer is as good, and newer.
    if (this.moves === moves) {
      const failure = failures.find((f) => f.index === start);
      this.switchTo(index, failure?.error, by);
    }
    return answer;
  }

  /**
   * Asks the endpoints one after another from `start`, as the class describes, until one answers.
   * `timeoutMs` bounds each endpoint, not the whole call. `onFailure` hears of every endpoint that
   * fails, also after another one answered.
   */
  private async askInTurn<T>(
    start: number,
    timeoutMs: number,
    ask: (index: number) => Promise<T>,
    onFailure?: (endpoint: string, error: unknown) => void,
  ): Promise<First<T>> {
    const toAsk = this.endpoints.map((_, i) => (start + i) % this.endpoints.length);
    const asked = new Map<number, Promise<Outcome<T>>>();
    const failures: First<T>["failures"] = [];

    while (toAsk.length > 0 || asked.size > 0) {
      const next = toAsk.shift();
      if (next !== undefined) {
        asked.set(
          next,
          withTimeout(ask(next), timeoutMs).then(
            (answer) => ({ index: next, answer }),
            (error: unknown) => {
              try {
                onFailure?.(this.endpoints[next]!.name, error);
              } catch {
                // The hook only logs; one that throws must not hide the endpoint's own error.
              }
              return { index: next, error };
            },
          ),
        );
      }
      const first = Promise.race(asked.values());
      const outcome =
        toAsk.length > 0 ? await within(first, this.opts.askNextAfterMs ?? timeoutMs) : await first;
      if (outcome === "late") continue;
      asked.delete(outcome.index);
      if ("error" in outcome) {
        failures.push({ ...outcome, name: this.endpoints[outcome.index]!.name });
        continue;
      }
      return { ...outcome, failures, silent: [...asked.values()] };
    }

    const cause = failures[0]!.error;
    // `rpc.Server` throws a JSON-RPC error answer as the plain `{ code, message }` object.
    const message = cause instanceof Error ? cause.message : JSON.stringify(cause);
    throw new RpcUnavailableError(`every RPC endpoint failed: ${message}`, {
      cause,
      failures: failures.map(({ name, error }) => ({ name, error })),
    });
  }

  /** `answer`, unless it was read from a ledger too far behind the newest one seen. */
  private notOld<T extends { latestLedger: number }>(answer: T): T {
    const { latestLedger } = answer;
    // Not `<`: an answer that names no ledger is refused too.
    if (!(latestLedger >= this.newest - MAX_LEDGERS_BEHIND))
      throw new StaleLedgerError(
        `answered from ledger ${latestLedger} when ${this.newest} was known`,
      );
    this.newest = Math.max(this.newest, latestLedger);
    return answer;
  }

  /**
   * Asks every endpoint for its latest ledger at once, each within `readTimeoutMs`; a stale one is a
   * failure. Moves no calls, so what it hears doesn't count as the newest ledger seen either.
   */
  checkAll(): Promise<EndpointCheck[]> {
    return Promise.all(
      this.endpoints.map(async ({ name }, i) => {
        try {
          const { sequence } = await withTimeout(this.recentLedger(i), this.readTimeoutMs);
          return { name, sequence };
        } catch (error) {
          return { name, error };
        }
      }),
    );
  }

  /** Endpoint `index`'s latest ledger; throws when it is too old to count. */
  async freshLedger(index: number): ReturnType<SorobanRpc["getLatestLedger"]> {
    const latest = await this.recentLedger(index);
    this.notOld({ latestLedger: latest.sequence });
    return latest;
  }

  /** Endpoint `index`'s latest ledger; throws when it is older than `maxLedgerAgeSeconds`. */
  private async recentLedger(index: number): ReturnType<SorobanRpc["getLatestLedger"]> {
    const latest = await this.endpoints[index]!.rpc.getLatestLedger();
    const { maxLedgerAgeSeconds } = this.opts;
    if (maxLedgerAgeSeconds === undefined) return latest;
    const age = this.now() / 1000 - Number(latest.closeTime);
    // Not `>`: an answer without a readable close time (NaN) is refused too.
    if (!(age <= maxLedgerAgeSeconds))
      throw new StaleLedgerError(`the latest ledger closed ${Math.round(age)} s ago`);
    return latest;
  }

  private switchTo(index: number, error: unknown, by: string): void {
    if (index === this.current) return;
    const from = this.active;
    this.current = index;
    this.moves += 1;
    try {
      this.opts.onSwitch?.(from, this.active, error, by);
    } catch {
      // The hook only logs; one that throws must not turn an answer into a failure.
    }
  }
}

/** `p`, or an {@link RpcTimeoutError} after `timeoutMs`. */
async function withTimeout<T>(p: Promise<T>, timeoutMs: number): Promise<T> {
  const answer = await within(p, timeoutMs);
  if (answer === "late") throw new RpcTimeoutError(`no answer within ${timeoutMs} ms`);
  return answer;
}

/** `p`, or `"late"` after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
