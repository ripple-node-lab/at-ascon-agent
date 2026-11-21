import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.BAND_ADAPT = "1";

const { posture, volClass, ramp, noteObservation, _resetForTest } =
  await import("./epoch-adaptive.js");

const hist = (pxs: number[]) =>
  pxs.map((fairPriceUsdcPerWeth) => ({ fairPriceUsdcPerWeth }));

test("no ordinal -> identity posture", () => {
  const p = posture({ history: hist([100, 101, 100]) });
  assert.deepEqual(p, { minBpsMul: 1, sizeMul: 1 });
});

test("ramp: epoch 1 of 60 -> 0, epoch 60 -> 1", () => {
  assert.equal(ramp({ index: 1, count: 60 }), 0);
  assert.equal(ramp({ index: 60, count: 60 }), 1);
  assert.equal(ramp(undefined), null);
});

test("posture loosens edge and raises size as the epoch weight grows", () => {
  const early = posture({
    epoch: { index: 1, count: 60 },
    history: hist([100, 101, 100]),
  });
  const late = posture({
    epoch: { index: 60, count: 60 },
    history: hist([100, 101, 100]),
  });
  assert.ok(early.minBpsMul > 1, `early edge ${early.minBpsMul}`);
  assert.ok(late.minBpsMul < 1, `late edge ${late.minBpsMul}`);
  assert.ok(early.sizeMul < 1 && late.sizeMul > 1);
});

test("volClass: absent or short history degrades to normal", () => {
  // Hand-built observations (probes) omit obs.history — reading .length
  // unguarded threw a TypeError that the decide catch turned into an
  // `error:` noop, discarding a whole decision every SAMPLE_EVERY rounds.
  assert.equal(volClass(undefined), "normal");
  assert.equal(volClass(hist([100, 101])), "normal");
  // noteObservation must not throw either — the sample lands as "normal".
  noteObservation(30, { index: 1, count: 60 }, undefined, 0, 60);
  const p = posture({ epoch: { index: 1, count: 60 } });
  assert.deepEqual(p, { minBpsMul: 1.15, sizeMul: 0.8 });
});

test("volClass: flat history -> calm, wild swings -> volatile", () => {
  assert.equal(volClass(hist([100, 100, 100, 100])), "calm");
  assert.equal(
    volClass(hist([100, 104, 96, 103, 97, 104, 96, 103])),
    "volatile",
  );
  // A steady drift is directional, not volatile — constant log returns
  // have ~zero stddev around the mean even when each move is large.
  const drift = Array.from({ length: 8 }, (_, i) => 100 * 1.03 ** i);
  assert.equal(volClass(hist(drift)), "calm");
});

test("regime memory: a regime that never paid tightens the edge", () => {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-"));
  try {
    process.env.ERIS_AGENT_STATE_DIR = dir;
    _resetForTest();
    // Feed >MIN_SAMPLES observations of a never-paying regime.
    const h = hist([100, 100, 100, 100, 100]); // calm
    for (let r = 0; r < 25; r++)
      noteObservation(
        r * 15,
        { index: 1, count: 60 },
        h,
        10, // peak well under the band
        60,
      );
    const p = posture({
      epoch: { index: 30, count: 60 },
      history: h,
    });
    const base =
      1 + (0.5 * (30 - 1)) / (60 - 1); // w_s; mul = lerp(1.15,0.85,(w-1)/0.5)
    const expect = 1.15 + (0.85 - 1.15) * ((base - 1) / 0.5);
    assert.ok(
      Math.abs(p.minBpsMul - expect * 1.1) < 1e-9,
      `got ${p.minBpsMul}, want ~${expect * 1.1}`,
    );
  } finally {
    delete process.env.ERIS_AGENT_STATE_DIR;
    _resetForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state persists across a reload (same dir, new module state)", () => {
  const dir = mkdtempSync(join(tmpdir(), "adaptive-"));
  try {
    process.env.ERIS_AGENT_STATE_DIR = dir;
    _resetForTest();
    // writes are deferred WRITE_EVERY samples — push past one cycle
    for (let r = 0; r < 21; r++)
      noteObservation(r * 15, { index: 7, count: 60 }, hist([100]), 0, 60);
    const s = JSON.parse(
      readFileSync(join(dir, "epoch-adaptive.json"), "utf8"),
    );
    assert.deepEqual(s.epochsSeen, [7]);
  } finally {
    delete process.env.ERIS_AGENT_STATE_DIR;
    _resetForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});
