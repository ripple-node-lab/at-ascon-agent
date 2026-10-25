import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pendingLegsWriter,
  readPendingLegs,
} from "./pending-legs.js";

const mkpath = () => join(mkdtempSync(join(tmpdir(), "plegs-")), "legs.json");

test("record then read sums committed outflows per symbol", async () => {
  const p = mkpath();
  const w = pendingLegsWriter(p)!;
  assert.notEqual(w, null);
  await w.record("0xaaa", 100, { USDC: 4000n, WETH: 2n });
  await w.record("0xbbb", 101, { USDC: 500n });
  const got = readPendingLegs(102, p);
  assert.equal(got.get("USDC"), 4500n);
  assert.equal(got.get("WETH"), 2n);
});

test("settle removes the leg regardless of receipt status", async () => {
  const p = mkpath();
  const w = pendingLegsWriter(p)!;
  await w.record("0xaaa", 100, { USDC: 4000n });
  await w.settle("0xaaa");
  assert.equal(readPendingLegs(100, p).size, 0);
});

test("TTL drops legs older than the window", async () => {
  const p = mkpath();
  const w = pendingLegsWriter(p)!;
  await w.record("0xold", 10, { USDC: 100n });
  await w.record("0xnew", 100, { USDC: 200n });
  const got = readPendingLegs(100, p); // TTL 30: block 10 expired at >40
  assert.equal(got.get("USDC"), 200n);
});

test("two writers never lose each other's legs (mkdir lock)", async () => {
  const p = mkpath();
  const w1 = pendingLegsWriter(p)!;
  const w2 = pendingLegsWriter(p)!;
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      (i % 2 ? w1 : w2).record(`0x${i}`, 50, { USDC: BigInt(i) }),
    ),
  );
  const got = readPendingLegs(50, p);
  assert.equal(got.get("USDC"), 45n);
});

test("missing and corrupt files read as empty", () => {
  const p = mkpath();
  assert.equal(readPendingLegs(10, p).size, 0);
  writeFileSync(p, "{bad json");
  assert.equal(readPendingLegs(10, p).size, 0);
});

test("empty path disables the writer and the reader", () => {
  assert.equal(pendingLegsWriter(""), null);
  assert.equal(readPendingLegs(10, "").size, 0);
});
