import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nonceAllocator } from "./nonce-alloc.js";

const ADDR = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba";
const dir = () => mkdtempSync(join(tmpdir(), "nonce-alloc-"));

test("alloc seeds from pending when no file exists", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(41)), 41);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(41)), 42);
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
  // pending mirrors the counter file (every issued send has "landed"), so
  // the file lead stays at 1 and never trips the crash-gap reseed.
  const pending = () => {
    try {
      const f = JSON.parse(
        readFileSync(join(d, `nonce-${ADDR.toLowerCase()}.json`), "utf8"),
      );
      return Promise.resolve(typeof f.next === "number" ? f.next - 1 : 5);
    } catch {
      return Promise.resolve(5);
    }
  };
  const got = await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).alloc(ADDR, pending)),
  );
  assert.equal(new Set(got).size, 20);
  assert.deepEqual([...got].sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => 5 + i));
});

test("release re-offers the rejected nonce without dropping other reservations", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  // Process A allocs 7, another process allocs 8 and 9 (in flight).
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(7)), 7);
  const b = nonceAllocator(d);
  assert.equal(await b.alloc(ADDR, () => Promise.resolve(7)), 8);
  assert.equal(await b.alloc(ADDR, () => Promise.resolve(7)), 9);
  // A's send of 7 rejected — consumed nothing. Next alloc re-offers 7 while
  // 8 and 9 stay reserved for B (whole-file reset would reissue 8).
  await a.release(ADDR, 7);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(7)), 7);
  assert.equal(await b.alloc(ADDR, () => Promise.resolve(7)), 10);
});

test("a stale pending read inside alloc cannot reissue a landed nonce", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  await a.alloc(ADDR, () => Promise.resolve(4)); // 4 sent, lands
  // pending caught up: 5 is used, 6 is next.
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(6)), 6);
});

test("a crash gap stuck past STUCK_MS reseeds the counter to pending", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  // The crashed-sender hole: the counter ran ahead while pending has been
  // flat longer than STUCK_MS (300s default — the seed back-dates it).
  writeFileSync(
    join(d, `nonce-${ADDR.toLowerCase()}.json`),
    JSON.stringify({
      next: 30,
      retries: [],
      lastPending: 10,
      stuckSince: Date.now() - 400_000,
    }),
  );
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(10)), 10);
});

test("a fresh lead is in-flight sends, not a crash gap — no reseed", async () => {
  const d = dir();
  const a = nonceAllocator(d);
  // Counter ahead of pending but the stuck clock has not elapsed.
  writeFileSync(
    join(d, `nonce-${ADDR.toLowerCase()}.json`),
    JSON.stringify({ next: 20, retries: [], lastPending: 10, stuckSince: Date.now() }),
  );
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(10)), 20);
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
  utimesSync(lock, old, old);
  const a = nonceAllocator(d);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(1)), 1);
});

test("one low pending read does not reseed; a sustained rewind does", async () => {
  const d = dir();
  const file = join(d, `nonce-${ADDR.toLowerCase()}.json`);
  writeFileSync(
    file,
    JSON.stringify({ next: 100, retries: [98, 99], lastPending: 90, stuckSince: 0 }),
  );
  const a = nonceAllocator(d);
  // A stale RPC response can lag another lane's fresher read. Treating that
  // one low value as a chain rewind would reissue already-reserved nonces.
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(20)), 98);

  // If the low value truly persists past the crash-gap window — the devnet
  // snapshot-restore case — the next alloc replays from the rewound chain.
  const f = JSON.parse(readFileSync(file, "utf8"));
  f.stuckSince = Date.now() - 400_000;
  writeFileSync(file, JSON.stringify(f));
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(20)), 20);
  assert.equal(await a.alloc(ADDR, () => Promise.resolve(21)), 21);
});

test("positive refresh amortizes pending reads but rereads a missing counter", async () => {
  const d = dir();
  let pendingValue = 5;
  let reads = 0;
  const pending = () => {
    reads += 1;
    return Promise.resolve(pendingValue);
  };
  const a = nonceAllocator(d, 60_000);
  assert.equal(await a.alloc(ADDR, pending), 5);
  assert.equal(await a.alloc(ADDR, pending), 6);
  assert.equal(reads, 1);

  rmSync(join(d, `nonce-${ADDR.toLowerCase()}.json`));
  pendingValue = 20;
  assert.equal(await a.alloc(ADDR, pending), 20);
  assert.equal(reads, 2);
});
