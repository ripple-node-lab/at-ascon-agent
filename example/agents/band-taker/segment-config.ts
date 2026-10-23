// segment-config.ts — the band-taker's segment/feed/stable contract maps and
// the parsers behind the ARB_VENUES / EDGE_FEEDS / STABLE_CONFIG env overrides.
//
// Extracted from executor-runner.ts so the defaults are importable by tests
// (executor-runner runs main() at module load). The parsers replace bare
// `JSON.parse(...) as T` casts: a malformed env JSON used to compile-fine and
// only blow up deep inside a quote wave; it now fails at startup with the env
// var name in the error.
import { isAddress, type Address, type Hex } from "viem";

export type Venue =
  | {
      id: string;
      kind: "uniswapV3";
      router: Address;
      quoter: Address;
      fee: number;
    }
  | {
      id: string;
      kind: "curveTwocrypto";
      pool: Address;
      usdcIndex: number;
      baseIndex: number;
    }
  | {
      id: string;
      kind: "balancerV2";
      vault: Address;
      queries: Address;
      poolId: Hex;
    };

export interface ArbMarket {
  base: string;
  baseToken: Address;
  venues: Venue[];
}

export interface SegmentConfig {
  usdc: Address;
  markets: ArbMarket[];
}

export interface StableConfig {
  eusdPool: Address;
  eusdIndex: number;
  usdcIndex: number;
  eusd: Address;
  troveManager: Address;
  priceFeed: Address; // Liquity oracle, USD per ETH 18dp
  redemptionHelper: Address;
  aavePool: Address;
  lstVault: Address; // doubles as the LST share token (wstETH model)
  lstPool: Address;
  lstPoolWethIndex: number;
  lstPoolLstIndex: number;
  // Optional — only the EUSD_MINT lane reads them (openTrove goes to
  // borrowerOperations, insert hints come from sortedTroves). Absent from a
  // STABLE_CONFIG override, the lane stays off even when EUSD_MINT_ENABLED=1.
  borrowerOperations?: Address;
  sortedTroves?: Address;
}

// Current devnet segment (run 2026-10-05T13-03-18-334Z). All venues verified
// read-only on-chain at block ~30.1k: curve index order from coins() is
// [USDC, base] on both twocrypto pools, balancer poolIds resolve via
// vault.getPool/getPoolTokens.
export const DEFAULT_SEGMENT: SegmentConfig = {
  usdc: "0x04370d7F67549867eB93427B453FF5F6ceb0A27A",
  markets: [
    {
      base: "WETH",
      baseToken: "0x4806ddDB48da9285EED230C907075861a50A75f4",
      venues: [
        {
          id: "uniswap-weth",
          kind: "uniswapV3",
          router: "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f",
          quoter: "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8",
          fee: 3000,
        },
        {
          id: "curve-weth",
          kind: "curveTwocrypto",
          pool: "0x276BB5F80718eE31A29e75c7247ff455e719565A",
          usdcIndex: 0,
          baseIndex: 1,
        },
        {
          id: "balancer-weth",
          kind: "balancerV2",
          vault: "0x648Bff5787113E9930b9d033A65F0522b52486Bd",
          queries: "0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE",
          poolId:
            "0x238a6a17807cfd8a5ccb231e43f8cc446ecb679d000200000000000000000000",
        },
      ],
    },
    {
      base: "WBTC",
      baseToken: "0x1645E05b9061D79D47f208D1f3A6E8DA20800e07",
      venues: [
        {
          id: "uniswap-wbtc",
          kind: "uniswapV3",
          router: "0x0f958dC97eabC0774006E45781dCbCEaCBCBdF2f",
          quoter: "0x9B7e0263A354329AA97eAc09A6843EC3191d93E8",
          fee: 3000,
        },
        {
          id: "curve-wbtc",
          kind: "curveTwocrypto",
          pool: "0x9515781BA89F19875BC514838684ff48A0d8C872",
          usdcIndex: 0,
          baseIndex: 1,
        },
        {
          id: "balancer-wbtc",
          kind: "balancerV2",
          vault: "0x648Bff5787113E9930b9d033A65F0522b52486Bd",
          queries: "0x16fBf19Bb2429D2D93CB22646A7401E0D67b15eE",
          poolId:
            "0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001",
        },
      ],
    },
  ],
};

// Operator-deployed fair feeds (see executor-runner.ts header).
// latestAnswer/latestRoundData answer the scoring fair price directly, so a
// venue quote below it is immediately bookable alpha.
export const DEFAULT_FEEDS: Record<string, Address> = {
  WETH: "0xac9839ca382fda9a7d0aa84f1a97e98345def33c",
  WBTC: "0x4abd96f80ebba1d633b91ad8f679f715439ca7e2",
};

// Contract map for the stable legs (STABLE_CONFIG overrides it whole). All
// addresses verified read-only on the live devnet, block ~30.1k (run
// 2026-10-05T13-03-18-334Z): the two stableswap pools take int128 indices (the
// uint256 selector reverts), eUSD index 0 / USDC index 1 on the eUSD pool,
// WETH index 0 / LST index 1 on the LST pool.
export const DEFAULT_STABLE: StableConfig = {
  eusdPool: "0x7c4a04d249D48f09861C18c491F83E7f40553De9",
  eusdIndex: 0,
  usdcIndex: 1,
  eusd: "0x1473b34f6feDBe32818Af2b61736F4dc347465e5",
  troveManager: "0x580a815b04ebfb9CC2d5840046d0b31f3BEc469d",
  priceFeed: "0x1ea9Fa5faf998C144d86bd1436E433E5ebe3c348",
  redemptionHelper: "0xd34B0AaE77a55F6F58AD76292Ff7B1Dd0C0226C8",
  aavePool: "0x2978556fFBF5946f3A6e08174FCB29939206157F",
  lstVault: "0x1917f4727A7Cc440B0AB2ac55A87c0Bd4A0C265c",
  lstPool: "0x31125021cdB3978C3d60e546Ad4C36c7BCDDA3E3",
  lstPoolWethIndex: 0,
  lstPoolLstIndex: 1,
  borrowerOperations: "0xA2a8d1cFf69ea6279199C678C1977d8c5F882650",
  sortedTroves: "0x2026283B8acB4419e325e639841B23c0dBb7153E",
};

// ---- env-JSON parsers ------------------------------------------------------
// Each throws `Error` prefixed with `<envName>:` so a bad override names its
// variable in the crash log. Unknown extra keys are tolerated (forward-compat
// with fields a newer runner might add).

function fail(envName: string, why: string): never {
  throw new Error(`${envName}: ${why}`);
}

function asRecord(v: unknown, envName: string, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    fail(envName, `${what} must be an object`);
  }
  return v as Record<string, unknown>;
}

function asAddress(v: unknown, envName: string, what: string): Address {
  if (typeof v !== "string" || !isAddress(v)) {
    fail(envName, `${what} must be an address`);
  }
  return v as Address;
}

function asHex32(v: unknown, envName: string, what: string): Hex {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) {
    fail(envName, `${what} must be a 32-byte hex`);
  }
  return v as Hex;
}

function asUint(v: unknown, envName: string, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    fail(envName, `${what} must be a non-negative integer`);
  }
  return v;
}

function asVenue(v: unknown, envName: string): Venue {
  const o = asRecord(v, envName, "venue");
  const id = typeof o.id === "string" && o.id !== "" ? o.id : null;
  if (id === null) fail(envName, `venue needs a non-empty id`);
  if (o.kind === "uniswapV3") {
    return {
      id,
      kind: "uniswapV3",
      router: asAddress(o.router, envName, `${id}.router`),
      quoter: asAddress(o.quoter, envName, `${id}.quoter`),
      fee: asUint(o.fee, envName, `${id}.fee`),
    };
  }
  if (o.kind === "curveTwocrypto") {
    const usdcIndex = asUint(o.usdcIndex, envName, `${id}.usdcIndex`);
    const baseIndex = asUint(o.baseIndex, envName, `${id}.baseIndex`);
    if (usdcIndex === baseIndex) {
      fail(envName, `${id}: usdcIndex === baseIndex`);
    }
    return {
      id,
      kind: "curveTwocrypto",
      pool: asAddress(o.pool, envName, `${id}.pool`),
      usdcIndex,
      baseIndex,
    };
  }
  if (o.kind === "balancerV2") {
    return {
      id,
      kind: "balancerV2",
      vault: asAddress(o.vault, envName, `${id}.vault`),
      queries: asAddress(o.queries, envName, `${id}.queries`),
      poolId: asHex32(o.poolId, envName, `${id}.poolId`),
    };
  }
  fail(envName, `venue ${id} has unknown kind ${JSON.stringify(o.kind)}`);
}

export function parseSegmentConfig(raw: string, envName = "ARB_VENUES"): SegmentConfig {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    fail(envName, "not valid JSON");
  }
  const o = asRecord(v, envName, "segment");
  const usdc = asAddress(o.usdc, envName, "usdc");
  if (!Array.isArray(o.markets) || o.markets.length === 0) {
    fail(envName, "markets must be a non-empty array");
  }
  const seenBases = new Set<string>();
  const seenIds = new Set<string>();
  const markets: ArbMarket[] = o.markets.map((mv) => {
    const m = asRecord(mv, envName, "market");
    const base =
      typeof m.base === "string" && m.base !== "" ? m.base : null;
    if (base === null) fail(envName, `market needs a non-empty base`);
    if (seenBases.has(base)) fail(envName, `duplicate market ${base}`);
    seenBases.add(base);
    if (!Array.isArray(m.venues) || m.venues.length === 0) {
      fail(envName, `market ${base} has no venues`);
    }
    const venues = m.venues.map((vv) => {
      const venue = asVenue(vv, envName);
      if (seenIds.has(venue.id)) {
        fail(envName, `duplicate venue id ${venue.id}`);
      }
      seenIds.add(venue.id);
      return venue;
    });
    return { base, baseToken: asAddress(m.baseToken, envName, `${base}.baseToken`), venues };
  });
  return { usdc, markets };
}

export function parseFeedsConfig(
  raw: string,
  envName = "EDGE_FEEDS",
): Record<string, Address> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    fail(envName, "not valid JSON");
  }
  const o = asRecord(v, envName, "feeds");
  const out: Record<string, Address> = {};
  for (const [base, addr] of Object.entries(o)) {
    out[base] = asAddress(addr, envName, `${base} feed`);
  }
  return out;
}

export function parseStableConfig(raw: string, envName = "STABLE_CONFIG"): StableConfig {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    fail(envName, "not valid JSON");
  }
  const o = asRecord(v, envName, "stable config");
  const cfg: StableConfig = {
    eusdPool: asAddress(o.eusdPool, envName, "eusdPool"),
    eusdIndex: asUint(o.eusdIndex, envName, "eusdIndex"),
    usdcIndex: asUint(o.usdcIndex, envName, "usdcIndex"),
    eusd: asAddress(o.eusd, envName, "eusd"),
    troveManager: asAddress(o.troveManager, envName, "troveManager"),
    priceFeed: asAddress(o.priceFeed, envName, "priceFeed"),
    redemptionHelper: asAddress(o.redemptionHelper, envName, "redemptionHelper"),
    aavePool: asAddress(o.aavePool, envName, "aavePool"),
    lstVault: asAddress(o.lstVault, envName, "lstVault"),
    lstPool: asAddress(o.lstPool, envName, "lstPool"),
    lstPoolWethIndex: asUint(o.lstPoolWethIndex, envName, "lstPoolWethIndex"),
    lstPoolLstIndex: asUint(o.lstPoolLstIndex, envName, "lstPoolLstIndex"),
    ...(o.borrowerOperations !== undefined
      ? {
          borrowerOperations: asAddress(
            o.borrowerOperations,
            envName,
            "borrowerOperations",
          ),
        }
      : {}),
    ...(o.sortedTroves !== undefined
      ? { sortedTroves: asAddress(o.sortedTroves, envName, "sortedTroves") }
      : {}),
  };
  if (cfg.eusdIndex === cfg.usdcIndex) {
    fail(envName, "eusdIndex === usdcIndex on the eUSD pool");
  }
  if (cfg.lstPoolWethIndex === cfg.lstPoolLstIndex) {
    fail(envName, "lstPoolWethIndex === lstPoolLstIndex on the LST pool");
  }
  return cfg;
}
