// segment-config.test.ts — structural tests for the band-taker's
// segment/feed/stable defaults (segment-config.ts) and the parsers behind the
// ARB_VENUES / EDGE_FEEDS / STABLE_CONFIG env overrides, plus a drift guard
// that keeps ops/segment-env.md's paste block equal to the code defaults.
//
// The defaults are the fallback every env-unset run lands on, so the suite
// pins the invariants the runner depends on: per-kind field completeness,
// checksummed addresses, distinct venue ids/poolIds, disjoint pool index
// pairs, and >=2 venues per market (EDGE_EXIT_GATE can never fire a buy leg
// on a 1-venue market — the state this PR fixed).
//
// Run: node --import tsx --test example/agents/band-taker/segment-config.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, type Address } from "viem";
import {
  DEFAULT_FEEDS,
  DEFAULT_SEGMENT,
  DEFAULT_STABLE,
  parseFeedsConfig,
  parseSegmentConfig,
  parseStableConfig,
  type SegmentConfig,
  type StableConfig,
  type Venue,
} from "./segment-config.js";

const BAND_TAKER_DIR = dirname(fileURLToPath(import.meta.url));

function* segmentAddresses(seg: SegmentConfig): Generator<[string, Address]> {
  yield ["usdc", seg.usdc];
  for (const m of seg.markets) {
    yield [`${m.base}.baseToken`, m.baseToken];
    for (const v of m.venues) {
      if (v.kind === "uniswapV3") {
        yield [`${v.id}.router`, v.router];
        yield [`${v.id}.quoter`, v.quoter];
      } else if (v.kind === "curveTwocrypto") {
        yield [`${v.id}.pool`, v.pool];
      } else {
        yield [`${v.id}.vault`, v.vault];
        yield [`${v.id}.queries`, v.queries];
      }
    }
  }
}

// EIP-55 form check: an address is well-formed when it is either fully
// checksummed or all-lowercase (checksum-less). What must be caught is the
// mixed-case typo — a hand-edited constant that LOOKS checksummed but isn't.
function isWellFormedAddress(addr: string): boolean {
  if (!isAddress(addr)) return false;
  return addr === getAddress(addr) || addr === addr.toLowerCase();
}

const STABLE_ADDR_KEYS = [
  "eusdPool",
  "eusd",
  "troveManager",
  "priceFeed",
  "redemptionHelper",
  "aavePool",
  "lstVault",
  "lstPool",
] as const;

function stableAddresses(cfg: StableConfig): [string, Address][] {
  return STABLE_ADDR_KEYS.map((k) => [k, cfg[k]]);
}

// ---- default segment shape -------------------------------------------------

test("DEFAULT_SEGMENT: WBTC market has all 3 venue kinds", () => {
  const wbtc = DEFAULT_SEGMENT.markets.find((m) => m.base === "WBTC");
  assert.ok(wbtc, "no WBTC market");
  assert.equal(wbtc.venues.length, 3);
  assert.deepEqual(
    wbtc.venues.map((v) => [v.id, v.kind]),
    [
      ["uniswap-wbtc", "uniswapV3"],
      ["curve-wbtc", "curveTwocrypto"],
      ["balancer-wbtc", "balancerV2"],
    ],
  );
});

test("DEFAULT_SEGMENT: WETH market has all 3 venue kinds", () => {
  const weth = DEFAULT_SEGMENT.markets.find((m) => m.base === "WETH");
  assert.ok(weth, "no WETH market");
  assert.deepEqual(
    weth.venues.map((v) => v.kind),
    ["uniswapV3", "curveTwocrypto", "balancerV2"],
  );
});

test("DEFAULT_SEGMENT: every market has >=2 venues (EDGE_EXIT_GATE can fire)", () => {
  // The exit gate requires a resale quote across every venue on the market —
  // a 1-venue market can never pass it for a buy leg. Pin the floor so a
  // future rotation cannot silently reintroduce an unfireable market.
  for (const m of DEFAULT_SEGMENT.markets) {
    assert.ok(
      m.venues.length >= 2,
      `market ${m.base} has ${m.venues.length} venue(s)`,
    );
  }
});

test("DEFAULT_SEGMENT: venue ids and market bases are unique", () => {
  const ids = DEFAULT_SEGMENT.markets.flatMap((m) => m.venues.map((v) => v.id));
  assert.equal(new Set(ids).size, ids.length);
  const bases = DEFAULT_SEGMENT.markets.map((m) => m.base);
  assert.equal(new Set(bases).size, bases.length);
});

test("stableAddresses: tuple map carries the address", () => {
  // Regression for the uniqueness guard below: it dedupes the mapped
  // addresses, not the (always-distinct) [key, addr] tuple objects.
  assert.equal(stableAddresses(DEFAULT_STABLE).length, STABLE_ADDR_KEYS.length);
  assert.equal(stableAddresses(DEFAULT_STABLE)[0][0], "eusdPool");
  assert.equal(stableAddresses(DEFAULT_STABLE)[0][1], DEFAULT_STABLE.eusdPool);
});

test("DEFAULT_SEGMENT: every address field is well-formed", () => {
  for (const [what, addr] of segmentAddresses(DEFAULT_SEGMENT)) {
    assert.ok(isWellFormedAddress(addr), `${what}: bad form: ${addr}`);
  }
});

test("DEFAULT_SEGMENT: uniswap venues use a known fee tier", () => {
  const tiers = new Set([100, 500, 3000, 10000]);
  for (const m of DEFAULT_SEGMENT.markets) {
    for (const v of m.venues) {
      if (v.kind === "uniswapV3") {
        assert.ok(tiers.has(v.fee), `${v.id}: fee ${v.fee}`);
      }
    }
  }
});

test("DEFAULT_SEGMENT: curve venues have disjoint int indices in {0,1}", () => {
  for (const m of DEFAULT_SEGMENT.markets) {
    for (const v of m.venues) {
      if (v.kind === "curveTwocrypto") {
        assert.notEqual(v.usdcIndex, v.baseIndex, v.id);
        for (const i of [v.usdcIndex, v.baseIndex]) {
          assert.ok(Number.isInteger(i) && i >= 0 && i <= 1, `${v.id}: ${i}`);
        }
      }
    }
  }
});

test("DEFAULT_SEGMENT: balancer poolIds are bytes32, unique, distinct pools", () => {
  const bal = DEFAULT_SEGMENT.markets.flatMap((m) =>
    m.venues.filter((v) => v.kind === "balancerV2"),
  );
  assert.equal(bal.length, 2);
  const poolIds = bal.map((v) => (v as Extract<Venue, { kind: "balancerV2" }>).poolId);
  assert.equal(new Set(poolIds).size, poolIds.length);
  // poolId = 20-byte pool address || 2-byte specialization || 10-byte nonce.
  // Both pools must embed different pool addresses — a copy-paste poolId
  // pointing two markets at the same pool swaps the wrong tokens.
  const poolAddrs = poolIds.map((p) => p.slice(0, 42));
  assert.equal(new Set(poolAddrs).size, poolAddrs.length);
  // Both verified Weighted pools (specialization 2, bytes 20-21).
  for (const p of poolIds) {
    assert.equal(p.slice(42, 46), "0002", `poolId ${p} not a Weighted pool`);
  }
});

test("DEFAULT_SEGMENT: baseToken != usdc and differs per market", () => {
  const seen = new Set<Address>();
  for (const m of DEFAULT_SEGMENT.markets) {
    assert.notEqual(
      m.baseToken.toLowerCase(),
      DEFAULT_SEGMENT.usdc.toLowerCase(),
      `${m.base}.baseToken == usdc`,
    );
    assert.ok(!seen.has(m.baseToken), `duplicate baseToken ${m.baseToken}`);
    seen.add(m.baseToken);
  }
});

test("DEFAULT_FEEDS: covers every market base exactly, distinct addresses", () => {
  const bases = DEFAULT_SEGMENT.markets.map((m) => m.base).sort();
  assert.deepEqual(Object.keys(DEFAULT_FEEDS).sort(), bases);
  const addrs = Object.values(DEFAULT_FEEDS);
  for (const a of addrs) {
    assert.ok(isWellFormedAddress(a), `bad form: ${a}`);
  }
  assert.equal(new Set(addrs).size, addrs.length);
});

test("DEFAULT_STABLE: well-formed addresses, disjoint index pairs", () => {
  for (const [k, a] of stableAddresses(DEFAULT_STABLE)) {
    assert.ok(isWellFormedAddress(a), `${k}: bad form: ${a}`);
  }
  assert.notEqual(DEFAULT_STABLE.eusdIndex, DEFAULT_STABLE.usdcIndex);
  assert.notEqual(
    DEFAULT_STABLE.lstPoolWethIndex,
    DEFAULT_STABLE.lstPoolLstIndex,
  );
  // No two stable legs may share a contract.
  const stableAddrs = stableAddresses(DEFAULT_STABLE).map(([, a]) => a);
  assert.equal(new Set(stableAddrs).size, STABLE_ADDR_KEYS.length);
});

// ---- parsers: round-trip ---------------------------------------------------

test("parseSegmentConfig: round-trips DEFAULT_SEGMENT", () => {
  assert.deepEqual(
    parseSegmentConfig(JSON.stringify(DEFAULT_SEGMENT)),
    DEFAULT_SEGMENT,
  );
});

test("parseFeedsConfig: round-trips DEFAULT_FEEDS", () => {
  assert.deepEqual(parseFeedsConfig(JSON.stringify(DEFAULT_FEEDS)), DEFAULT_FEEDS);
});

test("parseStableConfig: round-trips DEFAULT_STABLE", () => {
  assert.deepEqual(
    parseStableConfig(JSON.stringify(DEFAULT_STABLE)),
    DEFAULT_STABLE,
  );
});

test("parsers: errors are prefixed with the env var name", () => {
  for (const [fn, raw] of [
    [parseSegmentConfig, "nope"],
    [parseFeedsConfig, "["],
    [parseStableConfig, "{}"],
  ] as const) {
    assert.throws(() => fn(raw), /[A-Z_]+: /);
    assert.throws(() => fn(raw, "MY_ENV"), /MY_ENV: /);
  }
});

test("parsers: unknown extra keys are tolerated", () => {
  const seg = JSON.parse(JSON.stringify(DEFAULT_SEGMENT)) as Record<
    string,
    unknown
  >;
  seg.futureField = { nested: 1 };
  assert.deepEqual(parseSegmentConfig(JSON.stringify(seg)), {
    ...DEFAULT_SEGMENT,
    // extra key is dropped — the parser returns a normalized object
  });
  const stable = JSON.parse(JSON.stringify(DEFAULT_STABLE)) as Record<
    string,
    unknown
  >;
  stable.futureField = "x";
  assert.deepEqual(parseStableConfig(JSON.stringify(stable)), DEFAULT_STABLE);
});

// ---- parsers: rejection matrix ---------------------------------------------
// Every case must throw; the malformed env JSON used to pass the `as` cast and
// only fail deep inside a quote wave.

const SEGMENT_REJECTIONS: [string, (s: SegmentConfig) => unknown][] = [
  ["non-object root", () => 42],
  ["missing usdc", (s) => ({ ...s, usdc: undefined })],
  [
    "usdc not an address",
    (s) => ({ ...s, usdc: "0x04370d7F67549867eB93427B453FF5F6ceb0A27" }),
  ],
  ["markets not an array", (s) => ({ ...s, markets: {} })],
  ["empty markets", (s) => ({ ...s, markets: [] })],
  [
    "market without base",
    (s) => ({ ...s, markets: [{ ...s.markets[0], base: "" }] }),
  ],
  [
    "duplicate market base",
    (s) => ({ ...s, markets: [s.markets[0], s.markets[0]] }),
  ],
  [
    "market without venues",
    (s) => ({ ...s, markets: [{ ...s.markets[0], venues: [] }] }),
  ],
  [
    "venue without id",
    (s) => ({
      ...s,
      markets: [
        { ...s.markets[0], venues: [{ ...s.markets[0].venues[0], id: "" }] },
      ],
    }),
  ],
  [
    "unknown venue kind",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[0], kind: "sushiswap" }],
        },
      ],
    }),
  ],
  [
    "uniswap venue missing quoter",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[0], quoter: undefined }],
        },
      ],
    }),
  ],
  [
    "uniswap venue with non-integer fee",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[0], fee: 2.5 }],
        },
      ],
    }),
  ],
  [
    "curve venue missing pool",
    (s) => ({
      ...s,
      markets: [
        { ...s.markets[0], venues: [{ ...s.markets[0].venues[1], pool: "0x1" }] },
      ],
    }),
  ],
  [
    "curve venue with equal indices",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[1], baseIndex: 0 }],
        },
      ],
    }),
  ],
  [
    "curve venue with negative index",
    (s) => ({
      ...s,
      markets: [
        { ...s.markets[0], venues: [{ ...s.markets[0].venues[1], usdcIndex: -1 }] },
      ],
    }),
  ],
  [
    "balancer venue with short poolId",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[2], poolId: "0x238a6a17" }],
        },
      ],
    }),
  ],
  [
    "balancer venue missing vault",
    (s) => ({
      ...s,
      markets: [
        {
          ...s.markets[0],
          venues: [{ ...s.markets[0].venues[2], vault: null }],
        },
      ],
    }),
  ],
  [
    "duplicate venue id across markets",
    (s) => ({
      ...s,
      markets: [
        s.markets[0],
        {
          ...s.markets[1],
          venues: [{ ...s.markets[1].venues[0], id: "uniswap-weth" }],
        },
      ],
    }),
  ],
  [
    "bad baseToken",
    (s) => ({
      ...s,
      markets: [{ ...s.markets[0], baseToken: "WETH" }],
    }),
  ],
];

// Top-level test() per case — t.test() subtests registered without await are
// cancelled once the parent returns on Node 24 (CI), so they must not nest.
for (const [name, mutate] of SEGMENT_REJECTIONS) {
  test(`parseSegmentConfig rejects: ${name}`, () => {
    const bad = JSON.stringify(mutate(DEFAULT_SEGMENT));
    assert.throws(() => parseSegmentConfig(bad), /ARB_VENUES: /);
  });
}

test("parseFeedsConfig: rejects non-object / non-address values", () => {
  assert.throws(() => parseFeedsConfig("[1,2]"), /EDGE_FEEDS: /);
  assert.throws(
    () => parseFeedsConfig('{"WETH":"not-an-address"}'),
    /EDGE_FEEDS: /,
  );
  assert.throws(() => parseFeedsConfig('{"WETH":3}'), /EDGE_FEEDS: /);
});

test("parseStableConfig: rejects missing keys, bad addresses, equal indices", () => {
  for (const key of STABLE_ADDR_KEYS) {
    const bad = { ...DEFAULT_STABLE, [key]: "0x1234" };
    assert.throws(
      () => parseStableConfig(JSON.stringify(bad)),
      /STABLE_CONFIG: /,
      `${key} non-address accepted`,
    );
    const missing = { ...DEFAULT_STABLE, [key]: undefined };
    assert.throws(
      () => parseStableConfig(JSON.stringify(missing)),
      /STABLE_CONFIG: /,
      `${key} dropped`,
    );
  }
  assert.throws(
    () =>
      parseStableConfig(
        JSON.stringify({ ...DEFAULT_STABLE, usdcIndex: DEFAULT_STABLE.eusdIndex }),
      ),
    /STABLE_CONFIG: /,
  );
  assert.throws(
    () =>
      parseStableConfig(
        JSON.stringify({
          ...DEFAULT_STABLE,
          lstPoolLstIndex: DEFAULT_STABLE.lstPoolWethIndex,
        }),
      ),
    /STABLE_CONFIG: /,
  );
  assert.throws(
    () => parseStableConfig(JSON.stringify({ ...DEFAULT_STABLE, eusdIndex: 0.5 })),
    /STABLE_CONFIG: /,
  );
});

// ---- ops/segment-env.md drift guard ----------------------------------------
// The doc's bash block is what ops pastes into ~/.ascon/run-executor2.sh —
// if it drifts from the code defaults, the env wins silently and the tested
// defaults stop describing the run.

function docEnvVars(): Record<string, string> {
  const doc = readFileSync(join(BAND_TAKER_DIR, "ops", "segment-env.md"), "utf8");
  const blocks = doc.matchAll(/```bash\n([\s\S]*?)```/g);
  const out: Record<string, string> = {};
  let found = false;
  for (const m of blocks) {
    found = true;
    for (const line of m[1].split("\n")) {
      const kv =
        line.match(/^([A-Z_]+)='(.*)'$/) ?? line.match(/^([A-Z_]+)=(\S+)$/);
      if (kv) out[kv[1]] = kv[2];
    }
  }
  assert.ok(found, "segment-env.md has no bash block");
  return out;
}

test("segment-env.md: env block has all four config vars + deploy addrs", () => {
  const vars = docEnvVars();
  for (const k of [
    "ARB_VENUES",
    "EDGE_FEEDS",
    "STABLE_CONFIG",
    "GMX_WATCH_ADDRS",
    "ARB_EXECUTOR_ADDRESS",
    "ATOMIC_REDEEM_ADDRESS",
  ]) {
    assert.ok(vars[k], `segment-env.md missing ${k}`);
  }
});

test("segment-env.md: ARB_VENUES equals DEFAULT_SEGMENT", () => {
  assert.deepEqual(parseSegmentConfig(docEnvVars().ARB_VENUES), DEFAULT_SEGMENT);
});

test("segment-env.md: EDGE_FEEDS equals DEFAULT_FEEDS", () => {
  assert.deepEqual(parseFeedsConfig(docEnvVars().EDGE_FEEDS), DEFAULT_FEEDS);
});

test("segment-env.md: STABLE_CONFIG equals DEFAULT_STABLE", () => {
  assert.deepEqual(parseStableConfig(docEnvVars().STABLE_CONFIG), DEFAULT_STABLE);
});

test("segment-env.md: deploy addresses well-formed; GMX json parses", () => {
  const vars = docEnvVars();
  for (const k of ["ARB_EXECUTOR_ADDRESS", "ATOMIC_REDEEM_ADDRESS"]) {
    assert.ok(isWellFormedAddress(vars[k]), `${k}: ${vars[k]}`);
  }
  const gmx = JSON.parse(vars.GMX_WATCH_ADDRS) as Record<string, unknown>;
  for (const k of [
    "dataStore",
    "reader",
    "market",
    "indexToken",
    "longToken",
    "shortToken",
    "mockOracle",
    "feed",
    "flowAccount",
  ]) {
    assert.ok(typeof gmx[k] === "string" && gmx[k], `GMX_WATCH_ADDRS missing ${k}`);
  }
});

test("segment-env.md: venue ids in the doc match the code defaults", () => {
  // A doc that validates structurally but lists different venue ids would
  // paste cleanly and run a different segment than the tested one.
  const doc = parseSegmentConfig(docEnvVars().ARB_VENUES);
  const docIds = doc.markets.flatMap((m) => m.venues.map((v) => v.id)).sort();
  const defIds = DEFAULT_SEGMENT.markets
    .flatMap((m) => m.venues.map((v) => v.id))
    .sort();
  assert.deepEqual(docIds, defIds);
});
