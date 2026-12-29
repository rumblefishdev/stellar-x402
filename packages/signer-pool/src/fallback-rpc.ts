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
   * endpoint: a frozen one keeps answering, so nothing else moves calls off it. Any answer from an
   * endpoint other than the one calls start on is checked the same way. Compared with this
   * machine's clock. Unset, no answer is checked.
   */
  maxLedgerAgeSeconds?: number;
  /**
   * Called when calls move to another endpoint. `error` is how the one they were on failed, or
   * `undefined` when it was only slower than `to`. `by` is the method or caller that saw it.
   */
  onSwitch?: (from: string, to: string, error: unknown, by: string) => void;
  now?: () => number;
}

/** What one endpoint answered when every one was asked for its latest ledger. */
export type EndpointCheck = { name: string; sequence: number } | EndpointFailure;

/** How one endpoint failed one call. */
export interface EndpointFailure {
  name: string;
  error: unknown;
}

export class RpcTimeoutError extends Error {
  override readonly name = "RpcTimeoutError";
}

/** An endpoint answered with a latest ledger older than `maxLedgerAgeSeconds`: it is frozen. */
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

/**
 * A {@link SorobanRpc} over several endpoints. It remembers one thing: the endpoint calls start on,
 * the first one to begin with. A read goes there; when that endpoint takes longer than
 * `askNextAfterMs`, the next one is asked too, and when it fails, at once. The first answer is the
 * result, and later calls start on the endpoint that gave it. With `maxLedgerAgeSeconds`, the next
 * one's answer counts only while its latest ledger is fresh. So a hung, slow or frozen endpoint
 * costs one call `askNextAfterMs`, and the next calls nothing. If every endpoint fails, calls stay
 * where they were and an {@link RpcUnavailableError} is thrown. An account that doesn't exist is an
 * answer, not a failure: `getLedgerEntries` returns no entry (see `readAccountEntry`).
 *
 * `sendTransaction` goes to one endpoint only, because a failed send may still have reached the
 * network. It moves later calls and rethrows, and the submitter decides how to resend (it resends
 * the same envelope and settles uncertainty by hash).
 *
 * A response from a lagging endpoint is still correct for the submitter: `NOT_FOUND` carries that
 * endpoint's own latest ledger and close time, so lag cannot report a transaction as expired too
 * early. An endpoint near a bound can miss one that landed in its last ledger, so the submitter
 * trusts `NOT_FOUND` only a margin past either bound, which relies on this class's timeout (0088).
 */
export class FallbackRpc implements SorobanRpc {
  /** The endpoint calls start on. */
  private current = 0;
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
    this.firstAnswer("getLedgerEntries", this.readTimeoutMs, (i) =>
      this.endpoints[i]!.rpc.getLedgerEntries(...a),
    );
  simulateTransaction: SorobanRpc["simulateTransaction"] = (...a) =>
    this.firstAnswer("simulateTransaction", this.timeoutMs, (i) =>
      this.endpoints[i]!.rpc.simulateTransaction(...a),
    );
  getTransaction: SorobanRpc["getTransaction"] = (...a) =>
    this.firstAnswer("getTransaction", this.readTimeoutMs, (i) =>
      this.endpoints[i]!.rpc.getTransaction(...a),
    );
  getLatestLedger: SorobanRpc["getLatestLedger"] = () =>
    this.firstAnswer("getLatestLedger", this.readTimeoutMs, (i) => this.freshLedger(i));

  sendTransaction: SorobanRpc["sendTransaction"] = async (tx, avoid) => {
    const after = (index: number) => (index + 1) % this.endpoints.length;
    const start = this.current;
    const to = this.endpoints[start]!.name === avoid ? after(start) : start;
    const { name, rpc } = this.endpoints[to]!;
    try {
      const answer = await withTimeout(rpc.sendTransaction(tx), this.timeoutMs);
      return { ...answer, endpoint: name };
    } catch (error) {
      if (this.current === to) this.switchTo(after(to), error, "sendTransaction");
      throw error;
    }
  };

  /**
   * Asks the endpoints for one answer as the class describes: `ask` gets an endpoint's index and
   * must be safe to run on several at once. `timeoutMs` bounds each endpoint, not the whole call.
   * `by` names the call in `onSwitch`. A caller that reaches the endpoints another way, in the same
   * order, asks through this too, so one outage moves every call.
   */
  async firstAnswer<T>(
    by: string,
    timeoutMs: number,
    ask: (index: number) => Promise<T>,
  ): Promise<T> {
    const start = this.current;
    const toAsk = this.endpoints.map((_, i) => (start + i) % this.endpoints.length);
    const asked = new Map<number, Promise<Outcome<T>>>();
    const failures: (EndpointFailure & { index: number })[] = [];

    while (toAsk.length > 0 || asked.size > 0) {
      const next = toAsk.shift();
      if (next !== undefined) {
        asked.set(
          next,
          withTimeout(next === start ? ask(next) : this.askSpare(next, ask), timeoutMs).then(
            (answer) => ({ index: next, answer }),
            (error: unknown) => ({ index: next, error }),
          ),
        );
      }
      const first = Promise.race(asked.values());
      const outcome =
        toAsk.length > 0 ? await within(first, this.opts.askNextAfterMs ?? timeoutMs) : await first;
      if (outcome === "late") continue;
      if ("error" in outcome) {
        asked.delete(outcome.index);
        failures.push({ ...outcome, name: this.endpoints[outcome.index]!.name });
        continue;
      }
      // Not when another call moved calls meanwhile: its answer is as good, and newer.
      if (this.current === start) {
        const failure = failures.find(({ index }) => index === start);
        this.switchTo(outcome.index, failure?.error, by);
      }
      return outcome.answer;
    }

    const cause = failures[0]!.error;
    // `rpc.Server` throws a JSON-RPC error answer as the plain `{ code, message }` object.
    const message = cause instanceof Error ? cause.message : JSON.stringify(cause);
    throw new RpcUnavailableError(`every RPC endpoint failed: ${message}`, {
      cause,
      failures: failures.map(({ name, error }) => ({ name, error })),
    });
  }

  /**
   * `ask`'s answer from an endpoint calls don't start on. It counts only with a fresh latest ledger,
   * read at the same time: a frozen endpoint answers from an old one.
   */
  private async askSpare<T>(index: number, ask: (index: number) => Promise<T>): Promise<T> {
    if (this.opts.maxLedgerAgeSeconds === undefined) return ask(index);
    const [answer] = await Promise.all([ask(index), this.freshLedger(index)]);
    return answer;
  }

  /**
   * Asks every endpoint for its latest ledger at once, each within `readTimeoutMs`; a stale one is a
   * failure. Moves no calls.
   */
  checkAll(): Promise<EndpointCheck[]> {
    return Promise.all(
      this.endpoints.map(async ({ name }, i) => {
        try {
          const { sequence } = await withTimeout(this.freshLedger(i), this.readTimeoutMs);
          return { name, sequence };
        } catch (error) {
          return { name, error };
        }
      }),
    );
  }

  /** Endpoint `index`'s latest ledger; throws when it is older than `maxLedgerAgeSeconds`. */
  async freshLedger(index: number): ReturnType<SorobanRpc["getLatestLedger"]> {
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
