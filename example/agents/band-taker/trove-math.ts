// trove-math.ts — pure sizing/decision logic for the Liquity trove
// liquidation watcher. No RPC access; every input is a decoded bigint so the
// unit tests can pin the exact behaviour the live loop relies on.
// Run tests: node --import tsx --test example/agents/band-taker/trove-math.test.ts
//
// The rules mirror the vendored TroveManager.sol (liquity/dev, Liquity v1):
//
//   Normal mode (TCR >= CCR)
//     ICR < MCR → liquidatable. There is no owner-count guard in
//     _liquidateNormalMode — even the last remaining trove can die.
//
//   Recovery mode (TCR < CCR)
//     The last trove is protected (_liquidateRecoveryMode returns zeroVals
//     when TroveOwners.length <= 1). Otherwise, per trove:
//       ICR < MCR               → always liquidatable (≤100% pure-redistribute,
//                                 100–MCR% offset+redistribute — no SP needed)
//       MCR <= ICR < TCR        → capped liquidation, only while the trove's
//                                 entire debt fits the Stability Pool's
//                                 getMaxAmountToOffset (collateral seized is
//                                 capped at 110% of debt; the surplus waits in
//                                 collSurplusPool for the owner)
//       ICR >= TCR              → skipped
//     TCR is re-evaluated inside the liquidation sequence, so a batch can
//     shift the bound mid-transaction — the caller's TCR is the best
//     available estimate.
//
// Ratios are WAD-scaled (1e18 = 100%). MCR is typically 1.1e18, CCR 1.5e18.

export const RATIO_ONE = 10n ** 18n;
// Liquity's _computeCR returns type(uint256).max when debt == 0.
export const ICR_NO_DEBT = (1n << 256n) - 1n;

export interface TroveTarget {
  borrower: `0x${string}`;
  label: string;
}

export interface TroveRow {
  borrower: `0x${string}`;
  label: string;
  // Current ICR (coll*price/debt, pending redistribution rewards included —
  // identical to TroveManager.getCurrentICR at the same price).
  icr: bigint;
  collWei: bigint;
  debtWei: bigint; // getEntireDebtAndColl debt; <= 0 means closed/absent
}

export interface LiquitySystemState {
  mcr: bigint;
  ccr: bigint;
  // TCR evaluated at the same price the ICRs were computed against.
  tcr: bigint;
  // TCR < CCR — kept as an explicit field so the caller logs the transition
  // rather than recomputing it at every use site.
  recoveryMode: boolean;
  // StabilityPool.getMaxAmountToOffset() — the eUSD headroom for the
  // recovery-mode [MCR, TCR) capped liquidation.
  spOffsetEusdWei: bigint;
  // Active troves in the system (getTroveOwnersCount — also getSize on
  // sortedTroves; the count guards the recovery-mode last-trove rule).
  ownerCount: number;
}

export type LiquidationVerdict =
  | "liquidatable" // the contract will close this trove if called now
  | "no-debt" // closed/absent trove (getEntireDebtAndColl returned 0 debt)
  | "above-bound" // normal: icr >= mcr; recovery: icr >= tcr
  | "last-trove" // recovery mode never liquidates the final trove
  | "sp-capacity"; // recovery [mcr, tcr): debt exceeds SP offset capacity

// Liquity _computeCR: coll*price/debt; the max-uint sentinel when there is
// no debt. getCurrentICR applies pending rewards to both terms first — the
// caller feeds it getEntireDebtAndColl's (already rewarded) values, so the
// result here is identical.
export function computeIcr(
  collWei: bigint,
  debtWei: bigint,
  priceWei: bigint,
): bigint {
  if (debtWei <= 0n) return ICR_NO_DEBT;
  return (collWei * priceWei) / debtWei;
}

// TROVE_TARGETS: "auto" | JSON array (["0x…"] or [{borrower|user,label?}])
// | comma-separated addresses. "auto" resolves per block by walking the
// sortedTroves list from its tail (lowest NICR = most at-risk). The object
// form accepts `user` as the borrower key too — LIQ_WATCH_TARGETS uses that
// name and the two files are edited side by side.
export type TroveTargetsConfig =
  | { mode: "auto" }
  | { mode: "static"; targets: TroveTarget[] };

interface TroveTargetJson {
  borrower?: `0x${string}`;
  user?: `0x${string}`;
  label?: string;
}

export function parseTroveTargets(
  raw: string | undefined,
): TroveTargetsConfig {
  const label = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  if (!raw || raw.trim().toLowerCase() === "auto") return { mode: "auto" };
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as Array<string | TroveTargetJson>;
    return {
      mode: "static",
      targets: parsed.map((t) => {
        if (typeof t === "string") {
          return { borrower: t as `0x${string}`, label: label(t) };
        }
        const borrower = t.borrower ?? t.user;
        if (!borrower) {
          throw new Error(
            `TROVE_TARGETS entry needs borrower or user: ${JSON.stringify(t)}`,
          );
        }
        return { borrower, label: t.label ?? label(borrower) };
      }),
    };
  }
  return {
    mode: "static",
    targets: trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((a) => ({ borrower: a as `0x${string}`, label: label(a) })),
  };
}

// Per-trove liquidation decision for the current system state. See the file
// header for the full ruleset this encodes.
export function liquidationVerdict(
  row: Pick<TroveRow, "icr" | "debtWei">,
  sys: LiquitySystemState,
): LiquidationVerdict {
  if (row.debtWei <= 0n) return "no-debt";
  if (!sys.recoveryMode) {
    return row.icr < sys.mcr ? "liquidatable" : "above-bound";
  }
  // Recovery mode.
  if (sys.ownerCount <= 1) return "last-trove";
  if (row.icr < sys.mcr) return "liquidatable";
  if (row.icr < sys.tcr) {
    return row.debtWei <= sys.spOffsetEusdWei
      ? "liquidatable"
      : "sp-capacity";
  }
  return "above-bound";
}

export interface FireSelection {
  fire: TroveRow[];
  // Rows the contract itself will never liquidate this block, dropped by the
  // caller's exclusion set, or that fell off the per-tx batch cap — worth a
  // trove-skip log line each.
  skips: { row: TroveRow; reason: LiquidationVerdict | "self" | "batch-cap" }[];
}

// Split a block's rows into the fire list (verdict liquidatable, capped at
// maxFire for the gas bound — overflow retries next block) and the logged
// skips. `exclude` drops borrowers we must never fire on (our own EOA).
export function selectFireList(
  rows: TroveRow[],
  sys: LiquitySystemState,
  maxFire: number,
  exclude?: ReadonlySet<string>,
): FireSelection {
  const fire: TroveRow[] = [];
  const skips: FireSelection["skips"] = [];
  for (const row of rows) {
    if (exclude && exclude.has(row.borrower.toLowerCase())) {
      skips.push({ row, reason: "self" });
      continue;
    }
    const verdict = liquidationVerdict(row, sys);
    if (verdict === "liquidatable") {
      if (fire.length < maxFire) fire.push(row);
      else skips.push({ row, reason: "batch-cap" });
    } else {
      skips.push({ row, reason: verdict });
    }
  }
  return { fire, skips };
}

// The gas compensation the liquidator receives per trove: 0.5% of the
// trove's entire collateral (_getCollGasCompensation = coll / 200, computed
// before any recovery-mode cap) plus LUSD_GAS_COMPENSATION in eUSD (passed in
// — the deployment's constant, read once at startup; typically 200e18).
export function collGasCompensation(collWei: bigint): bigint {
  return collWei / 200n;
}

export function estPayout(
  rows: Pick<TroveRow, "collWei">[],
  eusdGasCompWei: bigint,
): { ethWei: bigint; eusdWei: bigint } {
  let eth = 0n;
  for (const r of rows) eth += collGasCompensation(r.collWei);
  return { ethWei: eth, eusdWei: eusdGasCompWei * BigInt(rows.length) };
}

// Compact ICR for the JSONL log: icr * 1e8 truncated, "-1" for the no-debt
// sentinel region so the field never carries a 77-digit value.
export function icrToLog(icr: bigint): string {
  if (icr >= ICR_NO_DEBT - 1n) return "-1";
  return (icr / 10n ** 10n).toString();
}

// Edge-triggered warn predicate: the trove is not liquidatable now but is
// inside the warn bound — in normal mode that means ICR in [MCR, warnIcr),
// in recovery mode ICR in [TCR, warnIcr). A sp-capacity row is already
// inside the recovery bound but blocked by the pool, so it also warns.
// A last-trove row warns like above-bound — only when actually underwater,
// not merely for sitting in a system whose remaining trove is protected.
export function icrWarns(
  row: Pick<TroveRow, "icr" | "debtWei">,
  sys: LiquitySystemState,
  warnIcr: bigint,
): boolean {
  if (row.debtWei <= 0n) return false;
  const verdict = liquidationVerdict(row, sys);
  if (verdict === "sp-capacity") return true;
  return (
    (verdict === "above-bound" || verdict === "last-trove") &&
    row.icr < warnIcr
  );
}

// Adaptive-sampling gate: while every cached trove's ICR — recomputed at the
// CURRENT price — sits at or above the slow band, the per-trove
// getEntireDebtAndColl pass is thinned to the heartbeat; the watcher only
// reads fetchPrice + getTroveOwnersCount + getTCR per block. A full sample
// happens the moment any of these holds:
//   minIcr < slowBand        price crashed or a trove drifted near the bound
//                            (ICR already encodes the price move)
//   tcrBelowCcr              TCR just crossed under CCR — entering recovery
//                            makes troves in [MCR, TCR) liquidatable, a set
//                            the normal-mode band cannot see
//   recoveryMode             still in recovery — complex verdicts, never thin
//   ownerCountChanged        a trove opened/closed — unseen entries may be
//                            liquidatable; the last-trove guard needs a
//                            fresh count in recovery mode anyway
//   enumerationCapped        auto enumeration covered only part of the
//                            owners list — off-list troves are invisible to
//                            the gate, so sampling stays per-block
//   cache empty while owners exist — nothing to gate on
// Self-inflicted ICR drops (owner borrows more / withdraws collateral inside
// a heartbeat window) are the one residual miss — bounded by slowEvery, same
// trade-off as liquidation-watch's LIQ_SLOW_EVERY.
export function gateNeedsSample(
  minIcr: bigint | undefined,
  slowBand: bigint,
  flags: {
    ownerCountChanged: boolean;
    recoveryMode: boolean;
    tcrBelowCcr: boolean;
    enumerationCapped: boolean;
    ownersPresent: boolean;
  },
): boolean {
  if (
    flags.recoveryMode ||
    flags.ownerCountChanged ||
    flags.tcrBelowCcr ||
    flags.enumerationCapped
  )
    return true;
  if (minIcr === undefined) return flags.ownersPresent;
  return minIcr < slowBand;
}
