// pending-legs.ts — cross-process in-flight spend coordination (issue #59).
//
// bot.ts's decide() reserves its own sends in the in-process pendingSends
// ledger, but the executor-runner (and liq-watch) send from the same at EOA
// with no visibility: a runner leg sent-but-not-yet-landed commits inventory
// the bot can double-spend into a revert, and a leg landing mid-block shifts
// the residual the next decision sizes from.
//
// Writers append each sent leg's committed outflows to a small JSON file
// keyed by tx hash, and mark it settled when the receipt lands (landed or
// reverted — either way the spend is resolved). A settled entry keeps
// reserving for SETTLE_GRACE_BLOCKS: the receipt lands BEFORE the bot's
// next observation includes the spend, so deleting at receipt would expose
// exactly the double-spend window the ledger exists to close. Entries are
// dropped at read time when older than TTL_BLOCKS (a writer that dies
// mid-flight never reserves forever), when their settled grace has passed,
// or when they are FUTURE-dated — a chain reset (new epoch/period) rolls
// the block number back, and last-period entries must not lock funds in
// the fresh world.
//
// The file carries NO money math beyond what each leg's own send site
// already computed: outs maps an agent-side symbol (USDC, WETH, EUSD, WBTC,
// LST) to the committed spend in native units, recorded BEFORE the tx is
// broadcast so a slow land still reads as reserved.

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PENDING_LEGS_PATH = process.env.PENDING_LEGS_PATH ?? "";
const TTL_BLOCKS = Number(process.env.PENDING_LEGS_TTL_BLOCKS ?? 30) || 30;
// Blocks a landed leg stays reserved after its receipt — covers the bot's
// observation lag (its next obs still shows the pre-spend balance).
const SETTLE_GRACE_BLOCKS =
  Number(process.env.PENDING_LEGS_SETTLE_GRACE ?? 3) || 3;
// A leg recorded a few blocks AHEAD of the block the reader is deciding on
// is real spend (the writer is a block ahead of a lagging decide()); only a
// gap larger than this slack means a reset chain's leftovers.
const FUTURE_SLACK = Number(process.env.PENDING_LEGS_FUTURE_SLACK ?? 10) || 10;

export interface PendingLeg {
  tx: string; // send hash — the settle key
  block: number; // chain block the leg was sent on
  outs: Record<string, string>; // symbol -> committed spend (native units, decimal string)
  settled?: number; // block the receipt landed on — grace countdown start
}

// Same mkdir spinlock as nonce-alloc: atomic across processes, staleness
// bound so a crashed writer can't hold it forever.
const LOCK_STALE_MS = 30_000;

async function lockPath(path: string, fn: () => void): Promise<void> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock vanished between mkdir and stat — retry.
        continue;
      }
      if (Date.now() > deadline) return; // never wedge a send path on I/O
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  try {
    fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function readLegs(path: string): PendingLeg[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const legs = (parsed as { legs?: unknown }).legs;
    if (!Array.isArray(legs)) return [];
    return legs.filter(
      (l): l is PendingLeg =>
        typeof l === "object" && l !== null &&
        typeof (l as PendingLeg).tx === "string" &&
        typeof (l as PendingLeg).block === "number" &&
        typeof (l as PendingLeg).outs === "object",
    );
  } catch {
    return [];
  }
}

// An entry reserves until its TTL expires — or, once its receipt has
// landed, until the observation-lag grace has passed. Entries a few blocks
// in the future are real in-flight spend (writer ahead of a lagging
// decide()); entries FAR in the future are leftovers from a reset chain.
function legLive(leg: PendingLeg, block: number): boolean {
  if (leg.block - block > FUTURE_SLACK || block - leg.block > TTL_BLOCKS)
    return false;
  if (leg.settled !== undefined && block - leg.settled > SETTLE_GRACE_BLOCKS)
    return false;
  return true;
}

function writeLegs(path: string, legs: PendingLeg[]): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ legs }));
  renameSync(tmp, path);
}

export interface PendingLegsWriter {
  record(tx: string, block: number, outs: Record<string, bigint>): Promise<void>;
  settle(tx: string, block: number): Promise<void>;
}

// Writer: null when PENDING_LEGS_PATH is unset — every caller keeps its
// exact prior behavior absent the env.
export function pendingLegsWriter(path: string = PENDING_LEGS_PATH): PendingLegsWriter | null {
  if (path === "") return null;
  mkdirSync(join(path, ".."), { recursive: true });
  return {
    async record(tx, block, outs) {
      await lockPath(path, () => {
        const legs = readLegs(path).filter(
          (l) => l.tx !== tx && legLive(l, block),
        );
        const strOuts: Record<string, string> = {};
        for (const [sym, amt] of Object.entries(outs)) {
          if (amt > 0n) strOuts[sym] = amt.toString();
        }
        if (Object.keys(strOuts).length === 0) return;
        legs.push({ tx, block, outs: strOuts });
        writeLegs(path, legs);
      });
    },
    async settle(tx, block) {
      await lockPath(path, () => {
        const legs = readLegs(path);
        let changed = false;
        for (const l of legs) {
          if (l.tx === tx && l.settled === undefined) {
            l.settled = block;
            changed = true;
          }
        }
        if (changed) writeFileSyncSafe(path, legs);
      });
    },
  };
}

function writeFileSyncSafe(path: string, legs: PendingLeg[]): void {
  try {
    writeLegs(path, legs);
  } catch {
    // A failed mark leaves the entry to expire by TTL — never throw.
  }
}

// Reader (decide() side): committed outflows still live at this block,
// summed per symbol. Missing/corrupt file -> empty.
export function readPendingLegs(
  block: number,
  path: string = PENDING_LEGS_PATH,
): Map<string, bigint> {
  const out = new Map<string, bigint>();
  if (path === "") return out;
  for (const leg of readLegs(path)) {
    if (!legLive(leg, block)) continue;
    for (const [sym, amt] of Object.entries(leg.outs)) {
      try {
        out.set(sym, (out.get(sym) ?? 0n) + BigInt(amt));
      } catch {
        // A malformed amount contributes nothing.
      }
    }
  }
  return out;
}
