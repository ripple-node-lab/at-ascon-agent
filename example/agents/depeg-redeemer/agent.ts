/**
 * depeg-redeemer: a measurement instrument for the eUSD dislocation (E8).
 *
 * One strategy, one instrument: the atomic buy->redeem->unwind loop in
 * contracts/AtomicRedeem.sol. An Aave flash loan funds the eUSD purchase, the
 * redemption pays ETH (wrapped and unwound to USDC on twocrypto), and the whole
 * loop is inside one transaction so a bad fill reverts instead of realizing a
 * loss.
 *
 * What differs from ascon-arb's atomic path is what gets measured. ascon-arb fires
 * a fixed size (min(marketCap, $400k)) with `usdcMinOut = owed + $50`, a bound the
 * unwind leg cannot deliver once own-redemption fee bump plus unwind impact exceed
 * the pool discount — in the 45k reference run 13,948 of 13,952 submissions failed
 * pre-send with "Slippage". Here the size and the bound are derived from executable
 * depth quoted on-chain this block:
 *
 *   - a ladder of candidate flash sizes is priced: get_dy on the eUSD/USDC pool for
 *     the buy leg, the Liquity fee (redemptionRateWithDecay + this loop's own
 *     baseRate bump, eusdOut/(2*supply) — the fee is taken after the bump, verified
 *     in the vendored TroveManager) for the redeem leg, and get_dy on the
 *     WETH/USDC twocrypto pool for the unwind at the estimated ETH out;
 *   - profit(S) = unwindOut(S) - (S + flash premium); the run fires at the size
 *     maximizing quoted profit, with usdcMinOut = owed + a small profit floor —
 *     a window that closed or a same-block competing redemption reverts at gas cost
 *     rather than filling below the bound;
 *   - leftover eUSD from a truncated redemption (helper refunds unspent remainder)
 *     exits through whichever door pays more next decide: the pool sell, or a
 *     direct liquityRedeem when the effective fee beats the sell price.
 *
 * Env knobs (DR_*) exist so a roster can retune without code edits; defaults are
 * the measured configuration.
 */
import { encodeFunctionData } from "viem";
import type { Address } from "viem";
import type { AgentAction, AgentContext, AgentObservation, LiquityObservation } from "@eris/sdk";
import { AAVE, CURVE, LIQUITY, TOKENS } from "@eris/sdk/constants.js";
import {
  curveStableSwapNgAbi,
  curveTricryptoAbi,
  erc20Abi,
} from "@eris/sdk/abis.js";
import {
  artifactAbi,
  currentNonce,
  deployAction,
  findDeployedContracts,
} from "../lib/deployContract.js";

const num = (v: string | undefined, d: number): number => {
  const n = v === undefined ? d : Number(v);
  return Number.isFinite(n) ? n : d;
};

const WAD = 10n ** 18n;
const BETA = 2n; // Liquity baseRate bump divisor
const DR_ON = process.env.DR_ATOMIC !== "0";

// Candidate flash sizes (USDC) priced each decide. The ladder exists to measure
// executable depth, not just to find one workable size — quoted profit vs size is
// logged per round in signals qP_<size>.
const PROBE_SIZES_USD: number[] = (
  process.env.DR_PROBE_SIZES_USD ?? "500,1500,3500,7000,14000,28000,56000,112000"
)
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const MAX_FLASH_USDC = num(process.env.DR_MAX_FLASH_USDC, 200_000);
const MIN_PROFIT_USD = num(process.env.DR_MIN_PROFIT_USD, 15); // firing floor and usdcMinOut floor
const EUSD_BUY_SLIPPAGE_BPS = num(process.env.DR_EUSD_SLIPPAGE_BPS, 50);
const EDGE_GATE_BPS = num(process.env.DR_EDGE_GATE_BPS, 20); // below discount-rate gap, no size can profit
const POOL_SHARE_CAP_BPS = num(process.env.DR_POOL_SHARE_BPS, 6000); // cap probe size at 60% of the pool's eUSD leg
const MAX_ITER = 30n;
const DEPLOY_SCAN_ROUNDS = 12;
const DEPLOY_MAX_ATTEMPTS = 2;
const RESIDUAL_MIN_EUSD_WEI = BigInt(Math.floor(num(process.env.DR_RESIDUAL_MIN_EUSD, 200))) * WAD;
const SELL_SLIPPAGE_BPS = num(process.env.DR_SELL_SLIPPAGE_BPS, 150);
const SUPPLY_CACHE_ROUNDS = 25;

let atomicAddr: Address | null = null;
let atomicDeploySent = false;
let atomicDeployAttempts = 0;
let atomicNonceFrom = 0;
let atomicScanLeft = 0;
let flashPremiumBps = 9n; // Aave V3 default; read from the pool once the contract is live
let supplyCachedRound = -1;
let supplyWeiCache = 0n;
let fires = 0;

const minBI = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const usdUnits = (usd: number): bigint => BigInt(Math.floor(usd * 1e6));

async function eusdSupply(
  obs: AgentObservation,
  ctx: AgentContext,
): Promise<bigint | null> {
  if (!ctx.publicClient || !LIQUITY || !LIQUITY.eusd) return null;
  if (obs.round - supplyCachedRound < SUPPLY_CACHE_ROUNDS && supplyWeiCache > 0n) {
    return supplyWeiCache;
  }
  try {
    supplyWeiCache = (await ctx.publicClient.readContract({
      address: LIQUITY.eusd as Address,
      abi: erc20Abi,
      functionName: "totalSupply",
    })) as bigint;
    supplyCachedRound = obs.round;
    return supplyWeiCache;
  } catch {
    return null;
  }
}

async function probeSize(
  ctx: AgentContext,
  sizeUnits: bigint,
  rateWad: bigint,
  priceWad: bigint,
  supplyWei: bigint,
): Promise<{
  size: bigint;
  eusdOut: bigint;
  feeWad: bigint;
  ethWei: bigint;
  unwindOut: bigint;
  owed: bigint;
  profit: bigint;
} | null> {
  const client = ctx.publicClient;
  const pool = LIQUITY?.eusdUsdcPool;
  if (!client || !pool || !CURVE?.pool) return null;
  try {
    const eusdOut = (await client.readContract({
      address: pool,
      abi: curveStableSwapNgAbi,
      functionName: "get_dy",
      args: [BigInt(LIQUITY?.usdcIndex ?? 1), BigInt(LIQUITY?.eusdIndex ?? 0), sizeUnits],
    })) as bigint;
    // The fee charged includes this redemption's own bump: _updateBaseRateFromRedemption
    // runs before _getRedemptionFee inside the same tx (TroveManager, BETA=2).
    const ownBumpWad = supplyWei > 0n ? (eusdOut * WAD) / supplyWei / BETA : 0n;
    const feeWad = minBI(rateWad + ownBumpWad, WAD);
    // eUSD (18dp) * (1 - fee) / price(USD per ETH, 18dp) -> ETH wei
    const ethWei = (eusdOut * (WAD - feeWad)) / priceWad;
    const unwindOut = (await client.readContract({
      address: CURVE.pool as Address,
      abi: curveTricryptoAbi,
      functionName: "get_dy",
      args: [BigInt(CURVE.wethIndex), BigInt(CURVE.usdtIndex), ethWei],
    })) as bigint;
    // +2bps premium headroom mirrors the contract's own bound: a premium read that
    // landed low must not let a fill through below real repayment.
    const owed = sizeUnits + (sizeUnits * (flashPremiumBps + 2n)) / 10_000n;
    return { size: sizeUnits, eusdOut, feeWad, ethWei, unwindOut, owed, profit: unwindOut - owed };
  } catch {
    return null; // a size that fails to quote is a size that fails on-chain — exclude it
  }
}

export async function decide(
  obs: AgentObservation,
  ctx: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  const l: LiquityObservation | undefined = obs.protocols.liquity;
  const signals: Record<string, number> = {};
  const fee = obs.limits.defaultPriorityFeePerGasWei;
  const endgame = obs.blocksRemaining !== undefined && obs.blocksRemaining < 1;

  const hold = (reason: string): null => {
    signals.drFires = fires;
    ctx.log({ round: obs.round, signals, reason });
    return null;
  };

  if (!l) return hold("liquity venue not enabled");
  signals.drDiscountBps = l.discountBps;
  signals.drRateBps = l.redemptionRateBps;
  signals.drBaseRateBps = l.baseRateBps;
  signals.drEdgeBps = l.redemptionEdgeBps;

  const eusdBal = BigInt(l.eusdBalanceWei);

  // ---- 0) residual eUSD exit: a truncated atomic redemption leaves unspent eUSD swept
  //    to the wallet. Exit through the better door — a direct redeem when par-minus-fee
  //    beats the pool's sell price, the pool otherwise.
  if (eusdBal >= RESIDUAL_MIN_EUSD_WEI && !endgame) {
    const supply = await eusdSupply(obs, ctx);
    const ownBumpBps = supply && supply > 0n ? Number((eusdBal * 10_000n) / supply / BETA) : 0;
    const effFeeBps = l.redemptionRateBps + ownBumpBps;
    const sellPrice = l.marketSellPriceUsdc ?? 0;
    const sellDiscountBps = sellPrice > 0 ? (1 - sellPrice) * 10_000 : Number.MAX_SAFE_INTEGER;
    if (LIQUITY?.redemptionHelper && effFeeBps < sellDiscountBps) {
      const maxFeeBps = Math.ceil(effFeeBps * 1.25 + 25);
      const reason = `residual eUSD redeem ${(Number(eusdBal) / 1e18).toFixed(0)} (fee cap ${maxFeeBps}bps)`;
      const action = {
        type: "liquityRedeem",
        amountEusdWei: eusdBal.toString(),
        maxFeeBps,
        maxIterations: 0,
        maxPriorityFeePerGasWei: fee,
      };
      ctx.log({ round: obs.round, action: action as unknown as AgentAction, signals, reason });
      return action as Record<string, unknown>;
    }
    if (l.marketQuoted && sellPrice > 0) {
      const reason = `residual eUSD sell ${(Number(eusdBal) / 1e18).toFixed(0)} at ${(sellDiscountBps).toFixed(1)}bps under par`;
      const action = {
        type: "liquitySwapEusd",
        tokenIn: "EUSD",
        amountIn: eusdBal.toString(),
        slippageBps: SELL_SLIPPAGE_BPS,
        maxPriorityFeePerGasWei: fee,
      };
      ctx.log({ round: obs.round, action: action as unknown as AgentAction, signals, reason });
      return action as Record<string, unknown>;
    }
    return hold("residual eUSD but no usable exit (helper or pool quote missing)");
  }

  const edge = l.discountBps - l.redemptionRateBps;

  // ---- 1) AtomicRedeem deploy, lazy on first plausible edge (same machinery as ascon-arb:
  //    the runtime owns the nonce, so the address is found by scanning, not assumed).
  if (DR_ON && !atomicAddr && LIQUITY?.eusdUsdcPool && LIQUITY?.redemptionHelper) {
    if (!atomicDeploySent && atomicDeployAttempts < DEPLOY_MAX_ATTEMPTS && edge > EDGE_GATE_BPS && !endgame) {
      const client = ctx.publicClient;
      if (client) atomicNonceFrom = await currentNonce(client, ctx.address as Address);
      atomicDeploySent = true;
      atomicDeployAttempts++;
      atomicScanLeft = DEPLOY_SCAN_ROUNDS;
      ctx.log({
        round: obs.round,
        signals,
        reason: "deploy AtomicRedeem (eUSD loop in one flash-borrowed tx)",
      });
      return deployAction("AtomicRedeem", [
      AAVE.Pool,
      LIQUITY.eusdUsdcPool,
      LIQUITY.usdcIndex ?? 1,
      LIQUITY.eusdIndex ?? 0,
      CURVE.pool,
      CURVE.wethIndex,
      CURVE.usdtIndex,
      LIQUITY.redemptionHelper,
      LIQUITY.eusd,
      TOKENS.USDC.address,
      TOKENS.WETH.address,
    ]);
    }
    if (atomicDeploySent && atomicScanLeft > 0 && ctx.publicClient) {
      atomicScanLeft--;
      const now = await currentNonce(ctx.publicClient, ctx.address as Address);
      const found = await findDeployedContracts(ctx.publicClient, ctx.address as Address, {
        fromNonce: atomicNonceFrom,
        toNonce: now,
      });
      if (found.length > 0) {
        atomicAddr = found[0];
        ctx.log({ round: obs.round, signals, reason: `atomic redeem contract live at ${atomicAddr}` });
        try {
          flashPremiumBps = (await ctx.publicClient.readContract({
            address: AAVE.Pool as Address,
            abi: [
              {
                type: "function",
                name: "FLASHLOAN_PREMIUM_TOTAL",
                stateMutability: "view",
                inputs: [],
                outputs: [{ type: "uint128" }],
              },
            ],
            functionName: "FLASHLOAN_PREMIUM_TOTAL",
          })) as bigint;
        } catch {
          /* keep the 9bps default */
        }
      } else if (atomicScanLeft === 0) {
        atomicDeploySent = false; // deploy lost — allow one retry
      }
    }
    return hold(
      atomicDeploySent
        ? "atomic deploy pending confirmation"
        : `waiting for edge (discount-rate ${edge.toFixed(1)}bps < ${EDGE_GATE_BPS})`,
    );
  }

  // ---- 2) atomic loop: quote the ladder on-chain, fire at argmax quoted profit.
  if (!atomicAddr || !ctx.publicClient || !LIQUITY?.eusdUsdcPool) {
    return hold("atomic contract not live");
  }
  if (endgame) return hold("endgame: tx would land after last block");
  if (!l.marketQuoted) return hold("eUSD pool not quoting");
  if (!obs.fairPriceUsdcPerWeth || obs.fairPriceUsdcPerWeth <= 0) return hold("no fair price");

  const supply = await eusdSupply(obs, ctx);
  if (!supply || supply <= 0n) return hold("eUSD supply read failed");
  signals.drSupplyKEusd = Number(supply / 10n ** 21n);

  const rateWad = BigInt(Math.round(l.redemptionRateBps * 1e14));
  const priceWad = BigInt(Math.round(obs.fairPriceUsdcPerWeth * 1e6)) * 10n ** 12n;
  const poolEusdWei = l.poolReserves ? BigInt(l.poolReserves.eusd) : 0n;
  const shareCapUnits = (poolEusdWei * BigInt(POOL_SHARE_CAP_BPS)) / 10_000n / 10n ** 12n;
  const capUnits = minBI(usdUnits(MAX_FLASH_USDC), shareCapUnits > 0n ? shareCapUnits : usdUnits(MAX_FLASH_USDC));

  const sizes = PROBE_SIZES_USD.map(usdUnits).filter((s) => s <= capUnits);
  if (sizes.length === 0) return hold("no probe size under caps");

  const quotes = (
    await Promise.all(sizes.map((s) => probeSize(ctx, s, rateWad, priceWad, supply)))
  ).filter((q): q is NonNullable<typeof q> => q !== null);
  if (quotes.length === 0) return hold("all leg quotes failed");

  let best = quotes[0];
  for (const q of quotes) {
    if (q.profit > best.profit) best = q;
    signals[`qP_${(Number(q.size) / 1e6).toFixed(0)}`] = Number(q.profit) / 1e6;
  }
  signals.drBestSizeUsd = Number(best.size) / 1e6;
  signals.drBestQuotedProfitUsd = Number(best.profit) / 1e6;
  signals.drBestFeeBps = Number(best.feeWad) / 1e14;

  const floorUnits = usdUnits(MIN_PROFIT_USD);
  if (best.profit < floorUnits) {
    return hold(
      `hold: max quoted profit $${(Number(best.profit) / 1e6).toFixed(2)} at $${(Number(best.size) / 1e6).toFixed(0)} < floor $${MIN_PROFIT_USD} (fee ${(Number(best.feeWad) / 1e14).toFixed(1)}bps, edge ${edge.toFixed(1)}bps)`,
    );
  }

  const eusdMinDy = (best.eusdOut * (10_000n - BigInt(Math.floor(EUSD_BUY_SLIPPAGE_BPS)))) / 10_000n;
  const usdcMinOut = best.owed + floorUnits;
  fires++;
  signals.drFires = fires;
  const reason = `atomic redeem flash $${(Number(best.size) / 1e6).toFixed(0)} quoted +$${(Number(best.profit) / 1e6).toFixed(2)} (edge ${edge.toFixed(1)}bps, est fee ${(Number(best.feeWad) / 1e14).toFixed(1)}bps)`;
  const action: Record<string, unknown> = {
    type: "rawTx",
    tx: {
      to: atomicAddr,
      data: encodeFunctionData({
        abi: artifactAbi("AtomicRedeem"),
        functionName: "run",
        args: [
          best.size,
          {
            eusdMinDy,
            maxIterations: MAX_ITER,
            usdcMinOut,
            profitTo: ctx.address,
          },
        ],
      }),
    },
    maxPriorityFeePerGasWei: fee,
  };
  ctx.log({ round: obs.round, action: action as unknown as AgentAction, signals, reason });
  return action;
}
