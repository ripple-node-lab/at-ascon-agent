// Fee affordability for the band-taker submit path.
//
// The agent's bundle txs go through runtime/send.ts, which calls eth_estimateGas
// with the bid's fee fields attached (maxFeePerGas = maxPriorityFeePerGas = the
// action's bid). This devnet's node applies the geth/reth affordability rule to
// the estimate: the simulation gas cap is floor(spendableWei / maxFeePerGas),
// and when the call needs more than that it aborts pre-execution with
// "Out of gas: gas required exceeds allowance: <cap>". The mempool admission
// check applies the same arithmetic to the real send (gas * fee <= balance),
// so a bid the wallet cannot fund is a guaranteed pre-broadcast failure at one
// of the two gates -- dead work, never a trade: zero gas spent, zero fills.
//
// The wallet's gas refill targets ~0.0036 ETH (24 x a 1.5M-gas tx priced at the
// 0.1-gwei default tip), while a single venue swap at a 3-5 gwei bid needs
// ~0.7-1.5e15 wei of headroom. Signing the cap from a wallet sized for the
// default tip is what turned every estimate into a phantom out-of-gas.
//
// The fix below keeps the profit-share bid but clamps it to what the current
// balance can actually fund for the bundle's worst-case gas: the estimate's
// affordability cap (balance / fee) then always clears the legs' gas need, and
// the combined upfront cost of both legs stays inside the balance. When the
// balance cannot cover even the default fee for the bundle, the caller should
// emit nothing -- an unaffordable submission is pure dead work.
//
// reserveGas covers: both bundle legs, send.ts's ~1.3x estimate buffer
// (ERIS_DIRECT_GAS_BUFFER_BPS default 13000), and slack for the other senders
// sharing the key (the executor runner submits on the same EOA). It is a gas
// budget, not a fee: affordableFeeWei = ethWei / reserveGas.
//
// baseFeeWei: send.ts signs maxFeePerGas = maxPriorityFeePerGas =
// min(baseFee + bid, cap) (sdk/src/feeRule.ts participantFees), and the node's
// estimate/mempool bounds apply to that signed fee, not the bare bid. When
// the protocol cap already sits inside the affordability bound every bid
// funds at the cap regardless of baseFee; otherwise the bid itself must stay
// under bound - baseFee. Callers that cannot observe the base fee pass an
// assumed value (agent.ts passes ASSUMED_BASE_FEE_WEI); omitting it assumes 0.

export type BandFeeDecision =
  | { ok: true; feeWei: bigint }
  | { ok: false; reason: string };

export function bandFeeWei(opts: {
  // the bid the strategy wants (before affordability), in wei/gas
  wantWei: bigint;
  // protocol floor: obs.limits.defaultPriorityFeePerGasWei
  minFeeWei: bigint;
  // the upper bound the strategy already computed (thin/fat cap)
  capWei: bigint;
  // wallet native balance for the current observation block
  ethWei: bigint;
  // gas the whole bundle may burn incl. buffer + shared-sender slack
  reserveGas: bigint;
  // assumed block base fee for the send (default 0); see the header comment
  baseFeeWei?: bigint;
}): BandFeeDecision {
  const { wantWei, minFeeWei, capWei, ethWei, reserveGas } = opts;
  const baseFeeWei = opts.baseFeeWei ?? 0n;
  // fee at which gas*fee would consume the entire balance: the estimate cap
  // (balance / fee) then equals exactly reserveGas.
  const signedBound =
    ethWei > 0n && reserveGas > 0n ? ethWei / reserveGas : 0n;
  // signed fee = min(baseFee + bid, cap). When cap <= signedBound the cap
  // binds the signed fee no matter what baseFee does, so the bid's own bound
  // is still cap; below it, baseFee consumes part of the bound first.
  const hardCap =
    capWei <= signedBound ? capWei : signedBound - baseFeeWei;
  if (hardCap < minFeeWei) {
    // Even the protocol's default fee cannot fund the bundle's gas budget out
    // of this balance -- every emit would die at the estimate gate.
    return {
      ok: false,
      reason: `eth ${ethWei} below gas reserve (${reserveGas} gas x ${minFeeWei} wei fee)`,
    };
  }
  const feeWei = wantWei < minFeeWei ? minFeeWei : wantWei > hardCap ? hardCap : wantWei;
  return { ok: true, feeWei };
}

// Competition-aware bidding (sdk AgentObservation.competition). Blocks order
// by signed fee: paying more than the rivals' top bid + a small margin buys
// no ordering but burns gas. Scale the want down to ~overbidBps over the
// observed competitor max; when nobody bid last block there is nothing to
// shave against, so the profit-share bid stands. Never raises the bid above
// what the edge itself justifies — an overpriced auction is lost on purpose.
export function competitionBidWei(opts: {
  wantWei: bigint;
  competitorMaxWei: bigint;
  overbidBps: bigint;
}): bigint {
  const { wantWei, competitorMaxWei, overbidBps } = opts;
  if (competitorMaxWei <= 0n) return wantWei;
  const target =
    competitorMaxWei + (competitorMaxWei * overbidBps) / 10_000n + 1n;
  return target < wantWei ? target : wantWei;
}
