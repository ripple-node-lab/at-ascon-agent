// nonce-alloc.ts — cross-process nonce allocator for senders sharing one EOA
// (issue #141).
//
// The at wallet is signed on by bot.ts (runtime/send.ts — upstream, keeps its
// own in-process counter) and by our owned standalone lanes
// (executor-runner on run-executor2, liquidation-watch, lp-lane when it falls
// back to the shared key, trove-watch). Two processes that both seed from
// eth_getTransactionCount("pending") draw the SAME nonce whenever one's tx
// has not reached the node yet — the loser gets "nonce too low" / a dropped
// replacement, and on a congested epoch a lost liquidation or forward is
// real money.
//
// bot.ts cannot use this file, but OUR senders racing each other is the
// common case: every alloc goes through a mkdir-locked counter file so two
// of our processes can never be handed the same number, and the counter
// is reconciled with `pending` on every alloc — a send bot.ts landed (or a
// lost-response send of ours that did reach the node) is seen there. A bot
// send that is allocated-but-not-yet-in-pool can still collide with us;
// that collision costs the loser one failed send whose release rule resyncs
// it — self-healing, no stuck gap.
//
// Semantics:
//   alloc()          -> pending is read BEFORE the lock (a slow RPC read
//                       inside the lock could outlive the staleness break
//                       and hand two holders the same counter). Under the
//                       lock: n = max(file.next, pending); file.next = n+1.
//   release(addr, n) -> call it when the send of n REJECTED (nothing
//                       consumed). n joins file.retries so the NEXT alloc
//                       re-offers it — deleting the whole counter would
//                       drop other processes' in-flight reservations and
//                       reissue their nonces. Do NOT call it when the send
//                       may have reached the node anyway; the pending read
//                       covers that case.
//
// Crash gap: a process that allocs n then dies before sending leaves a hole
// (file.next says n+1, pending stays at n forever — later sends queue
// behind the missing n). Depth alone cannot identify the hole — a burst of
// allocs while sends are still in flight shows the same lead. What does is
// TIME: pending is monotone, so a lead that survives STUCK_MS (300s —
// longer than any real send response) while pending never moved cannot be
// in-flight sends. alloc()
// records lastPending/stuckSince in the file and reseeds to pending once
// the stuck window passes, replaying the hole.
//
// The lock is a mkdir spinlock with a staleness break — a crashed holder
// leaves its lock dir behind; a lock older than STALE_MS is removed and
// retaken. It only ever spans the file read+write (~1ms): the pending RPC
// read deliberately happens outside it.
import { mkdirSync, rmSync, readFileSync, writeFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const STALE_MS = 30_000;
// Wall-clock bound for the crash-gap reseed. Must outlive the slowest
// real in-flight window: a send whose RPC response is still pending while
// no nonce has landed looks IDENTICAL to a crash hole — reseeding then
// reissues a nonce the node may already hold, and both transactions race
// (review BUG). Sends answer in seconds even under congestion; a hole
// replays 5 minutes late and everything queued behind it lands then —
// bounded recovery, near-zero false-positive probability.
const STUCK_MS = Number(process.env.NONCE_STUCK_MS ?? 300_000) || 300_000;
const MAX_RETRIES = 64;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type PendingReader = () => Promise<number>;

interface NonceFile {
  next: number;
  retries: number[];
  lastPending: number;
  stuckSince: number;
}

function parseFile(raw: string): NonceFile | null {
  try {
    const parsed = JSON.parse(raw) as {
      next?: unknown;
      retries?: unknown;
      lastPending?: unknown;
      stuckSince?: unknown;
    };
    if (
      typeof parsed.next === "number" &&
      Number.isInteger(parsed.next) &&
      parsed.next >= 0
    ) {
      const retries = Array.isArray(parsed.retries)
        ? parsed.retries.filter(
            (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0,
          )
        : [];
      return {
        next: parsed.next,
        retries,
        lastPending: typeof parsed.lastPending === "number" ? parsed.lastPending : 0,
        stuckSince: typeof parsed.stuckSince === "number" ? parsed.stuckSince : 0,
      };
    }
  } catch { /* falls through */ }
  return null;
}

export function nonceAllocator(
  dir: string,
  // Positive values amortize the pending read: the mkdir-locked file is already
  // authoritative between cooperating senders, so latency-critical callers can
  // reconcile with the chain only once per refresh window instead of paying one
  // RPC round trip for every send. Zero preserves the original read-per-alloc
  // behavior. The first allocation in each process still reads pending.
  pendingRefreshMs = Number(process.env.NONCE_PENDING_REFRESH_MS ?? "0") || 0,
) {
  const lockPath = (addr: string) => join(dir, `nonce-${addr.toLowerCase()}.lock`);
  const filePath = (addr: string) => join(dir, `nonce-${addr.toLowerCase()}.json`);

  async function acquire(addr: string): Promise<void> {
    const p = lockPath(addr);
    for (;;) {
      try {
        mkdirSync(p);
        return;
      } catch {
        // Break a dead holder's lock: a dir older than STALE_MS cannot be a
        // live critical section (it only ever spans the file ops below).
        try {
          if (Date.now() - statSync(p).mtimeMs > STALE_MS) rmSync(p, { recursive: true });
        } catch { /* lock vanished between checks — just retry */ }
        await sleep(25);
      }
    }
  }
  const unlock = (addr: string) => {
    try {
      rmSync(lockPath(addr), { recursive: true });
    } catch { /* already gone */ }
  };

  const read = (addr: string): NonceFile | null => {
    try {
      return parseFile(readFileSync(filePath(addr), "utf8"));
    } catch {
      return null;
    }
  };
  const write = (addr: string, f: NonceFile) => {
    const tmp = `${filePath(addr)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(f));
    renameSync(tmp, filePath(addr));
  };

  const lastPendingRead = new Map<string, number>();

  async function alloc(addr: string, pending: PendingReader): Promise<number> {
    // Read pending before taking the lock: an RPC read inside the lock can
    // outlive STALE_MS, the waiting process then breaks a LIVE lock and two
    // holders draw the same number (review BUG #3). pending read here can
    // only be stale-low — a send landing in between raises it, and the file
    // counter stays >= the value we read for every one of OUR reservations.
    const refreshDue =
      read(addr) === null ||
      pendingRefreshMs <= 0 ||
      Date.now() - (lastPendingRead.get(addr) ?? 0) > pendingRefreshMs;
    const pr = refreshDue ? await pending() : null;
    if (pr !== null) lastPendingRead.set(addr, Date.now());
    await acquire(addr);
    try {
      const existing = read(addr);
      if (existing === null && pr === null) {
        throw new Error("nonce counter missing before the first pending read");
      }
      let f =
        existing ??
        { next: pr!, retries: [], lastPending: pr!, stuckSince: 0 };
      // Crash-gap bookkeeping: pending is monotone, so a lead over pending
      // that survives STUCK_MS cannot be in-flight sends — reseed to replay
      // the hole (review BUG #1). A moving pending proves liveness and
      // resets the stuck clock.
      if (pr !== null) {
        // A read below lastPending can be either a real chain rewind or merely
        // a stale RPC response racing another lane's fresher read. Never reseed
        // on one low read: treat it like any other lead and require the stuck
        // window. A genuine rewind stays low and is replayed after STUCK_MS;
        // a stale read is corrected as soon as a fresh pending value arrives.
        if (pr > f.lastPending) {
          f.lastPending = pr;
          f.stuckSince = 0;
        }
        if (f.next - pr > 0) {
          if (f.stuckSince === 0) f.stuckSince = Date.now();
          else if (Date.now() - f.stuckSince > STUCK_MS) {
            // Retried high nonces must not jump ahead of the reseeded low
            // sequence: spending 99 while pending is 20 only recreates the gap.
            f = { next: pr, retries: [], lastPending: pr, stuckSince: 0 };
          }
        } else {
          f.stuckSince = 0;
        }
        f.retries = f.retries.filter((n) => n >= pr);
        f.retries.sort((a, b) => a - b);
      }
      let n: number;
      if (f.retries.length > 0) {
        n = f.retries.shift()!;
      } else {
        n = Math.max(f.next, pr ?? 0);
        f.next = n + 1;
      }
      write(addr, f);
      return n;
    } finally {
      unlock(addr);
    }
  }

  // A send that was rejected before consuming its nonce: re-offer that exact
  // number on the next alloc. Whole-file deletion is wrong here — another
  // process's in-flight reservations live in the same counter (review BUG #2).
  async function release(addr: string, nonce: number): Promise<void> {
    await acquire(addr);
    try {
      const f = read(addr);
      if (f === null) return; // nothing allocated from this file — no-op
      if (nonce < f.next && !f.retries.includes(nonce) && f.retries.length < MAX_RETRIES) {
        f.retries.push(nonce);
        write(addr, f);
      }
    } finally {
      unlock(addr);
    }
  }

  return { alloc, release };
}

/** Env: NONCE_DIR enables the shared allocator (unset = per-process nonces). */
export function sharedNonceAllocator(): ReturnType<typeof nonceAllocator> | null {
  const dir = process.env.NONCE_DIR;
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  return nonceAllocator(dir);
}
