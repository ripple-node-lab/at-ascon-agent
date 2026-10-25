import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nonceAllocator } from "./nonce-alloc.js";

const ADDR = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba";
const dir = () => mkdtempSync(join(tmpdir(), "nonce-alloc-"));

test("alloc seeds from pending when no file exists", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  let p = 41;
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(p)), 41);
  // Second alloc increments the file without re-reading pending backwards.
  p = 41;
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(p)), 42);
});

test("the file counter wins until pending overtakes it", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  await a.alloc(ADDR, () => Promise.resolve(10)); // file -> 11
  // A send that reached the node despite a lost response raised pending.
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(15)), 15);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(15)), 16);
  // A crash restart reseeds from the file, never repeats 16.
  const b = nonceAllocator(d);
  assert.equal(await b.alloc(ADDR, () => Promise.resolve(15)), 17);
});

test("two allocators (two processes) never draw the same nonce", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  const b = nonceAllocator(d);
  const pending = () => Promise.resolve(5);
  const got = await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).alloc(ADDR, pending)),
  );
  assert.equal(new Set(got).size, 20);
  assert.deepEqual([...got].sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => 5 + i));
});

test("reset deletes the counter so the next alloc reseeds from pending", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  await a.alloc(ADDR, () => Promise.resolve(7)); // file -> 8
  await a.reset(ADDR);
  // After reset the allocator trusts pending again — a rejected send that
  // consumed nothing must be re-offered (3), not skipped (8).
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(3)), 3);
});

test("corrupt counter file reseeds from pending", async () => {
  const d = dir();
  writeFileSync(join(d, `nonce-${ADDR.toLowerCase()}.json`), "not json{");
  const a = nonceAllocator(d);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(9)), 9);
});

test("a stale lock dir is broken and retaken", async () => {
  const d = dir();
  const lock = join(d, `nonce-${ADDR.toLowerCase()}.lock`);
  mkdirSync(lock);
  // Back-date the lock past STALE_MS so the allocator breaks it.
  const old = new Date(Date.now() - 60_000);
  const { utimesSync } = await import("node:fs");
  utimesSync(lock, old, old);
  const a = nonceAllocator(d);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(1)), 1);
  // And the lock was released again afterwards.
  assert.throws(() => readFileSync(join(lock, "x"), "utf8"));
});
