// Unit tests for lst-carry-math.ts — the headroom sizing and net-of-gas
// spread gate behind the LST carry-entry leg in executor-runner.ts.
// Run: node --import tsx --test example/agents/band-taker/lst-carry-math.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  lstCarryEntryOk,
  lstCarryHeadroom,
  lstCarryNetSpreadBps,
  lstCarryWethBound,
} from "./lst-carry-math.js";
import { WAD } from "./stable-math.js";

// Live-devnet reference values (run 2026-10-05T13-03-18-334Z): vault rate
// ~1.0043 WETH/LST, WETH ~$3,000, pool buy-side discount ~20bps at <=1 WETH.
const RATE = 1_004_348_000_000_000_000n;
const USD8 = 10n ** 8n;

test("lstCarryHeadroom: cap minus held, floored at zero", () => {
  const cap = 2n * WAD;
  assert.equal(lstCarryHeadroom(0n, cap), cap);
  assert.equal(lstCarryHeadroom(5n * 10n ** 17n, cap), 15n * 10n ** 17n);
  assert.equal(lstCarryHeadroom(cap, cap), 0n);
  assert.equal(lstCarryHeadroom(cap + 1n, cap), 0n);
  assert.equal(lstCarryHeadroom(1n, 0n), 0n);
});

test("lstCarryWethBound: headroom at par, capped by the leg's input bound", () => {
  // 2-unit headroom at rate 1.004348 -> ~2.0087 WETH at par.
  const headroom = 2n * WAD;
  const atPar = lstCarryWethBound(headroom, RATE, 100n * WAD);
  assert.equal(atPar, (headroom * RATE) / WAD);
  // The per-entry cap binds first.
  assert.equal(lstCarryWethBound(headroom, RATE, WAD), WAD);
  // Zero headroom or a zero cap -> no input.
  assert.equal(lstCarryWethBound(0n, RATE, WAD), 0n);
  assert.equal(lstCarryWethBound(headroom, RATE, 0n), 0n);
  // Rate below par lowers the bound (shares are worth less than WETH).
  const sub = lstCarryWethBound(headroom, 9n * 10n ** 17n, 100n * WAD);
  assert.equal(sub, (headroom * 9n * 10n ** 17n) / WAD);
});

test("lstCarryNetSpreadBps: net-of-gas edge over notional, in bps", () => {
  // 1-WETH notional at $3,000 = $3000e8; a 20bps gross edge = $6e8; gas $0.10.
  const notional = 3_000n * USD8;
  const edge = 6n * USD8;
  const gas = 10_000_000n; // $0.10
  // (6 - 0.1) / 3000 * 10000 = 19.67 -> 19 bps (bigint floor).
  assert.equal(lstCarryNetSpreadBps(edge, gas, notional), 19n);
  // Gas above the edge -> negative.
  assert.ok(lstCarryNetSpreadBps(edge, edge * 2n, notional) < 0n);
  // Zero gas -> the gross spread exactly.
  assert.equal(lstCarryNetSpreadBps(edge, 0n, notional), 20n);
  // Degenerate notional -> 0, never a divide-by-zero.
  assert.equal(lstCarryNetSpreadBps(edge, 0n, 0n), 0n);
  // Negative edge -> negative spread.
  assert.ok(lstCarryNetSpreadBps(-USD8, 0n, notional) < 0n);
});

test("lstCarryEntryOk: both the spread floor and the net floor must clear", () => {
  const notional = 3_000n * USD8; // ~1 WETH
  const edge = 6n * USD8; // 20bps gross
  const gas = 10_000_000n; // $0.10
  // 19.67bps net spread >= 10, net $5.90 >= $1 -> enter.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: edge,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    true,
  );
  // Spread gate fails: a 10bps gross minus $0.10 gas = 9.67bps < 10.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 3n * USD8,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 10n,
      minNetUsd8: USD8,
    }),
    false,
  );
  // Net floor fails even while the spread gate clears: $1.10 gross on $2,000
  // minus $0.20 gas = $0.90 net < $1 floor, yet 4.5bps spread >= 3.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: 110_000_000n, // $1.10
      gasUsd8: 20_000_000n, // $0.20
      notionalUsd8: 2_000n * USD8,
      minSpreadBps: 3n,
      minNetUsd8: USD8,
    }),
    false,
  );
  // Gas eats the whole edge -> negative net fails even at spread 0.
  assert.equal(
    lstCarryEntryOk({
      edgeUsd8: gas - 1n,
      gasUsd8: gas,
      notionalUsd8: notional,
      minSpreadBps: 0n,
      minNetUsd8: 1n,
    }),
    false,
  );
});
