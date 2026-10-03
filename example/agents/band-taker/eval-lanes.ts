// Concurrency machinery for the per-block eval pipeline in executor-runner.ts,
// extracted to a module so it can be unit-tested (same pattern as edge-math.ts).
//
// - EvalLanes: parallel read waves that keep the JSONL event stream in serial
//   order — each unit's logLine output buffers in a lane carried by
//   AsyncLocalStorage and lanes flush in unit order after the wave.
// - makeRpcLimiter: bounds in-flight requests on a rate-limited gateway.
// - parseEvalConcurrency: env parsing that cannot produce NaN/zero/negative.
// - BalanceCache: ≤ttl-blocks-old owner base-token balances (the sleeve only
//   moves on our own fills, so the per-block reads reuse a recent value).
// - attempt: try/catch as a value, for Promise.all read waves that handle
//   per-call failures after the wave resolves.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Address } from "viem";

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
export function makeRpcLimiter(
  concurrency: number,
): <T>(call: () => Promise<T>) => Promise<T> {
  let inFlight = 0;
  const waiters: (() => void)[] = [];
  return async function withRpcSlot<T>(call: () => Promise<T>): Promise<T> {
    while (inFlight >= concurrency) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    inFlight++;
    try {
      return await call();
    } finally {
      inFlight--;
      waiters.shift()?.();
    }
  };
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

// Owner base-token balance cache: returns a value up to ttlBlocks old (the
// EDGE_MAX_BASE_USD inventory cap is coarse, it does not need a same-block
// reading). Callers invalidate() after any of our own sends — a confirmed send
// can move a sleeve. A failed read never poisons the cache (set runs only on
// success), so the next call retries the read.
export class BalanceCache {
  private readonly cache = new Map<
    Address,
    { value: bigint; atBlock: bigint }
  >();

  constructor(
    private readonly ttlBlocks: bigint,
    private readonly read: (token: Address) => Promise<bigint>,
  ) {}

  async balanceOf(token: Address, blockNumber: bigint): Promise<bigint> {
    const hit = this.cache.get(token);
    if (hit && blockNumber - hit.atBlock < this.ttlBlocks) {
      return hit.value;
    }
    const value = await this.read(token);
    this.cache.set(token, { value, atBlock: blockNumber });
    return value;
  }

  invalidate(): void {
    this.cache.clear();
  }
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
