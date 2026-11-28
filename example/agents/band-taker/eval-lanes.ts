// Concurrency machinery for the per-block eval pipeline in executor-runner.ts,
// extracted to a module so it can be unit-tested (same pattern as edge-math.ts).
//
// - EvalLanes: parallel read waves that keep the JSONL event stream in serial
//   order — each unit's logLine output buffers in a lane carried by
//   AsyncLocalStorage and lanes flush in unit order after the wave.
// - makeRpcLimiter: bounds in-flight requests on a rate-limited gateway, with
//   a reserved high-priority slot so sends are not queued behind read waves.
// - parseEvalConcurrency: env parsing that cannot produce NaN/zero/negative.
// - attempt: try/catch as a value, for Promise.all read waves that handle
//   per-call failures after the wave resolves.

import { AsyncLocalStorage } from "node:async_hooks";

export class EvalLanes {
  private readonly lanes = new AsyncLocalStorage<string[]>();

  constructor(private readonly emit: (line: string) => void) {}

  // Inside a lane the line buffers; at top level it emits directly. Because a
  // nested wave flushes through writeLine, its lines land in the enclosing
  // lane — lanes nest without reaching the file out of order.
  writeLine(line: string): void {
    const lane = this.lanes.getStore();
    if (lane) {
      lane.push(line);
      return;
    }
    this.emit(line);
  }

  // Run one unit inside a caller-owned lane — for waves whose units handle
  // rejection individually and flush their lane arrays themselves.
  runInLane<T>(lane: string[], unit: () => Promise<T>): Promise<T> {
    return this.lanes.run(lane, unit);
  }

  // Run units concurrently and flush each unit's buffered lines in unit
  // order — the log stream is identical to awaiting them serially. A rejected
  // unit still leaves the lines it produced; units behind it flush too (they
  // already ran — Promise.all cannot unstart them), which differs from the
  // serial loop only when a unit throws, a path that cannot happen for read
  // failures (those are captured per unit before reaching the wave).
  async run<T>(units: (() => Promise<T>)[]): Promise<T[]> {
    const lanes = units.map(() => [] as string[]);
    try {
      return await Promise.all(
        units.map((unit, i) => this.runInLane(lanes[i], unit)),
      );
    } finally {
      for (const lane of lanes) for (const line of lane) this.writeLine(line);
    }
  }
}

// Bound concurrent calls against a rate-limited RPC. The returned wrapper
// holds its slot for the whole call — including any retries inside it — so a
// retrying call cannot pile extra requests onto the window it was charged for.
//
// minGapMs adds a minimum interval between dispatches: block-head waves fire
// ~30 requests in the same tick otherwise, which is what the shared key's
// rate limiter counts as a burst. Dispatch claims serialize through a promise
// chain so the gap check + slot increment cannot interleave between racers.
export function makeRpcLimiter(
  concurrency: number,
  minGapMs = 0,
  highPriorityReserve = 0,
): <T>(call: () => Promise<T>, priority?: number) => Promise<T> {
  let inFlight = 0;
  let lastDispatch = 0;
  let sequence = 0;
  let pumping = false;
  type Waiter = {
    priority: number;
    sequence: number;
    resolve: () => void;
  };
  const waiters: Waiter[] = [];
  // Normal reads leave the reserved slots unused. A rare send can therefore
  // enter immediately instead of queueing behind a whole block-head read wave;
  // total in-flight work still never exceeds concurrency.
  const normalCap = Math.max(
    1,
    concurrency - Math.max(0, Math.floor(highPriorityReserve)),
  );
  const capFor = (priority: number) =>
    priority > 0 ? concurrency : normalCap;
  const dispatchableIndex = (): number => {
    let best = -1;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (inFlight >= capFor(w.priority)) continue;
      if (
        best < 0 ||
        w.priority > waiters[best].priority ||
        (w.priority === waiters[best].priority &&
          w.sequence < waiters[best].sequence)
      ) {
        best = i;
      }
    }
    return best;
  };
  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        if (dispatchableIndex() < 0) break;
        if (minGapMs > 0) {
          const wait = lastDispatch + minGapMs - Date.now();
          if (wait > 0) {
            await new Promise((r) => setTimeout(r, wait));
          }
        }
        const i = dispatchableIndex();
        if (i < 0) continue;
        const [w] = waiters.splice(i, 1);
        inFlight++;
        lastDispatch = Date.now();
        w.resolve();
      }
    } finally {
      pumping = false;
      // A release can race the pump's exit while the pump is still marked
      // active. Re-check once here so that release cannot strand a waiter.
      if (waiters.length > 0 && dispatchableIndex() >= 0) void pump();
    }
  };
  return async function withRpcSlot<T>(
    call: () => Promise<T>,
    priority = 0,
  ): Promise<T> {
    await new Promise<void>((resolve) => {
      waiters.push({ priority, sequence: sequence++, resolve });
      void pump();
    });
    try {
      return await call();
    } finally {
      inFlight--;
      void pump();
    }
  };
}

// The Cloudflare-fronted gateway's rate-limit rejections — HTTP 429 and the
// "Request exceeds defined limit" (-32005) RPC error — plus viem's wrapped
// phrasing. String(err) flattens the viem cause chain into one matchable blob.
export function isRateLimitError(err: unknown): boolean {
  return /429|too many requests|rate.?limit|exceeds?( the)?( defined)?( rate)? limit/i.test(
    String(err),
  );
}

// Marker attached by the executor transport when ITS deadline/caller signal
// aborted a request. Matching arbitrary error text is too broad: an upstream
// gateway message may merely contain the word "abort".
const evalRpcAbortMarker = Symbol("evalRpcAbort");

export function markAbortLikeError(err: unknown): void {
  if (!err || typeof err !== "object") return;
  try {
    Object.defineProperty(err, evalRpcAbortMarker, { value: true });
  } catch {
    // Non-extensible errors cannot carry the marker; name/cause detection
    // below still covers the DOMException-shaped direct aborts.
  }
}

// Abort failures mean the caller already spent its freshness budget. Retrying
// or falling back after one of these usually multiplies the stall instead of
// recovering a transient quote error. viem often wraps transport errors, so
// walk the cause chain for either the transport marker or a DOMException
// whose type is exactly AbortError — never a loose substring match.
export function isAbortLikeError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const e = cur as { [evalRpcAbortMarker]?: unknown; name?: unknown; cause?: unknown };
    if (e[evalRpcAbortMarker] === true || e.name === "AbortError") return true;
    cur = e.cause;
  }
  return false;
}

// eth_send* can carry a transaction the gateway may already have forwarded
// before the 429 — never retry those from inside a wave.
export function isIdempotentRpcMethod(method: string | undefined): boolean {
  return method !== "eth_sendRawTransaction" && method !== "eth_sendTransaction";
}

// Exponential backoff bounded at the top end — attempt i waits ~150*2^i + up
// to 100ms jitter, so a whole retry budget stays under a second.
export function rateLimitBackoffMs(attempt: number): number {
  return 150 * 2 ** attempt + Math.floor(Math.random() * 100);
}

// Bounded retry for rate-limit rejections, designed to run INSIDE a limiter
// slot: the backoff sleep holds the slot, so a retrying wave self-paces
// instead of stacking extra load. Non-idempotent methods run once, errors
// that aren't rate-limit-shaped throw immediately, and the retry count is a
// hard bound — retries never become unbounded.
export async function runWithRateLimitRetry<T>(
  call: () => Promise<T>,
  opts: { method?: string; retries?: number } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  if (!isIdempotentRpcMethod(opts.method)) return call();
  let err: unknown;
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (e) {
      err = e;
      if (i >= retries || !isRateLimitError(e)) break;
      await new Promise((r) => setTimeout(r, rateLimitBackoffMs(i)));
    }
  }
  throw err;
}

// ARB_EVAL_CONCURRENCY: any non-finite or non-positive value falls back to the
// default — Math.max(1, NaN) is NaN and 'inFlight >= NaN' is always false,
// which would silently drop the cap and restore the burst this exists to
// prevent.
export function parseEvalConcurrency(raw: string | undefined): number {
  const trimmed = (raw ?? "").trim();
  const n = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(n)) return 6;
  return Math.max(1, Math.floor(n));
}

export type ReadOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; err: unknown };

export async function attempt<T>(p: Promise<T>): Promise<ReadOutcome<T>> {
  try {
    return { ok: true, value: await p };
  } catch (err) {
    return { ok: false, err };
  }
}
