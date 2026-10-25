// nonce-alloc.ts — cross-process nonce allocator for senders sharing one EOA
// (issue #141).
//
// The at wallet is signed on by bot.ts (runtime/send.ts — upstream, keeps its
// own in-process counter) and by our owned standalone lanes
// (executor-runner on run-executor2, liquidation-watch, lp-lane when it falls
// back to the shared key). Two processes that both seed from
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
// that collision costs the loser one failed send whose reset rule resyncs
// it — self-healing, no stuck gap.
//
// Semantics:
//   alloc()  -> mkdir-locked max(file, pending); file := value+1
//   reset()  -> delete the file so the next alloc reseeds from pending —
//               call it when a send REJECTED (nothing consumed). Do NOT call
//               it when the send may have reached the node anyway; the
//               pending read covers that case.
//
// The lock is a mkdir spinlock with a staleness break — a crashed holder
// leaves its lock dir behind; a lock older than STALE_MS is removed and
// retaken. No dependency beyond node:fs.
import { mkdirSync, rmSync, readFileSync, writeFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const STALE_MS = 30_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type PendingReader = () => Promise<number>;

export function nonceAllocator(dir: string) {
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
        // live critical section (it only ever spans ~200ms of work).
        try {
          if (Date.now() - statSync(p).mtimeMs > STALE_MS) rmSync(p, { recursive: true });
        } catch { /* lock vanished between checks — just retry */ }
        await sleep(25);
      }
    }
  }
  const release = (addr: string) => {
    try {
      rmSync(lockPath(addr), { recursive: true });
    } catch { /* already gone */ }
  };

  async function alloc(addr: string, pending: PendingReader): Promise<number> {
    await acquire(addr);
    try {
      let next: number | null = null;
      try {
        const parsed = JSON.parse(readFileSync(filePath(addr), "utf8")) as { next?: unknown };
        if (typeof parsed.next === "number" && Number.isInteger(parsed.next) && parsed.next >= 0) {
          next = parsed.next;
        }
      } catch { /* missing/corrupt file reseeds from pending */ }
      const p = await pending();
      if (next === null || p > next) next = p;
      const tmp = `${filePath(addr)}.tmp`;
      writeFileSync(tmp, JSON.stringify({ next: next + 1 }));
      renameSync(tmp, filePath(addr));
      return next;
    } finally {
      release(addr);
    }
  }

  async function reset(addr: string): Promise<void> {
    await acquire(addr);
    try {
      try {
        rmSync(filePath(addr));
      } catch { /* already gone */ }
    } finally {
      release(addr);
    }
  }

  return { alloc, reset };
}

/** Env: NONCE_DIR enables the shared allocator (unset = per-process nonces). */
export function sharedNonceAllocator(): ReturnType<typeof nonceAllocator> | null {
  const dir = process.env.NONCE_DIR;
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  return nonceAllocator(dir);
}
