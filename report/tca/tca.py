#!/usr/bin/env python3
"""Transaction-cost analysis (Implementation-Shortfall style) for one eris backtest run.

Requires the run's anvil still alive (`npm run backtest ... --keep-anvil`, RPC :8547).

Per agent tx block:
  realized  = Σ Δtoken × fair(fill block)  + native ETH flow × fair_WETH(fill)   [gas excluded]
  paper     = same Δtoken valued at fair(decision block)
  delay     = paper − realized            (fair drift between decide and mine, quantities fixed)
  gas       = Σ gasUsed × effectiveGasPrice × fair_WETH(fill)
  net       = realized − gas
  expected  = decision-layer estimate from decide signals (gapBps/spreadBps × notional) where present
  IS        = expected − net              (only where expected exists)

Wallet deltas on the agent's own tx blocks come from balanceOf/eth_getBalance diffs (exact, includes
WETH wrap). ERC20 Transfer logs whose counterparty is a GMX contract are split out and attributed to
the GMX gap cycle, so keeper-executed fills that land in a later block (or in the same block as an
unrelated own tx) are not mis-attributed. Native ETH deltas on blocks without an own tx are treated as
GMX execution-fee refunds while a gap cycle is open. Fair prices per block are read from the on-chain
Aave oracle (== observation.fairPriceUsdcPerWeth the agent saw). Reconciliation: Σ flows valued at the
run's alphaRefFair − gas should equal summary.json alphaByAgent.

Position modules (SP underwrite, GMX gap) are meaningful only as lifecycle nets, not per leg.
"""
from __future__ import annotations

import csv
import json
import sys
import urllib.request
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

RPC = "http://127.0.0.1:8547"
TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
DECIMALS = {"WETH": 18, "USDC": 6, "WBTC": 8, "DAI": 18, "EUSD": 18, "LST": 18}
RECON_TOL = 0.002  # |Σ flows @ ref − gas − alpha| / |alpha| accepted before the report is flagged


def rpc(method: str, params: list):
    req = urllib.request.Request(
        RPC,
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        out = json.loads(r.read())
    if "error" in out:
        raise RuntimeError(f"{method}: {out['error']}")
    return out["result"]


def hexint(x: str) -> int:
    return int(x, 16)


def classify(reason: str, signals: dict) -> str:
    r = reason.lower()
    if "gap gmx" in r:
        return "gap(GMX)"
    if r.startswith("sell ") and "premium" in r:
        return "eusd-premium-sell"
    if "atomic redeem contract live" in r or "deploy atomicredeem" in r:
        return "atomic-deploy"
    if "atomic redeem" in r:
        return "atomic-redeem"
    if r.startswith("redeem eusd") or "unwind redemption" in r or "wrap surplus" in r or r.startswith("buy eusd"):
        return "redemption"
    if "sp" in r and ("park" in r or "underwrite" in r or "acquire eusd for sp" in r or "exit sp" in r or "claim sp" in r or "liquidate blocker" in r):
        return "sp-underwrite"
    if r.startswith("liquidate ") and "hf=" in r:
        return "aave-liquidation"
    if "liquity liquidate" in r:
        return "liquity-liquidation"
    if r.startswith("vuln") or "vulnerability" in r:
        return "vuln"
    if r.startswith("sell ") or r.startswith("buy "):
        return "peg"
    if "single-leg" in r or "2-leg" in r or "acquire inventory" in r:
        return "defense-sell" if signals.get("defense") == 1 else "venue-arb"
    return "other"


@dataclass
class Trade:
    agent: str
    decision_round: int
    fill_block: int
    hashes: list[str]
    status: str
    module: str
    reason: str
    signals: dict
    action: dict
    flows: dict = field(default_factory=lambda: defaultdict(int))  # token -> raw units (signed)
    eth_flow_wei: int = 0
    gas_wei: int = 0

    def value(self, fair: dict) -> float:
        v = 0.0
        for tok, raw in self.flows.items():
            v += raw / 10 ** DECIMALS[tok] * fair_of(fair, tok)
        v += self.eth_flow_wei / 1e18 * fair["WETH"]
        return v


def fair_of(fair: dict, tok: str) -> float:
    if tok in ("USDC", "DAI", "EUSD"):
        return 1.0
    if tok == "LST":
        return fair["WETH"]
    return fair[tok]


def load_run(run: Path, tokens: dict[str, str], aave_oracle: str, from_block: int, to_block: int):
    """Per-block fair from the on-chain Aave oracle (8 dp) over the scorer's window — market.jsonl only
    has epoch snapshots. Cross-checked against events.jsonl liquity_block.priceUsd when Liquity ran."""
    liq_price = {}
    for l in (run / "events.jsonl").open():
        if '"liquity_block"' in l:
            d = json.loads(l)
            liq_price[int(d["blockNumber"])] = d["priceUsd"]
    market: dict[int, dict] = {}
    head = hexint(rpc("eth_blockNumber", []))
    if to_block > head:
        print(f"WARN anvil head {head} < scorer toBlock {to_block}; clipping", file=sys.stderr)
    for b in range(from_block - 2, min(to_block, head) + 1):
        fair = {}
        for sym in ("WETH", "WBTC"):
            data = "0xb3596f07" + tokens[sym][2:].rjust(64, "0")
            fair[sym] = hexint(rpc("eth_call", [{"to": aave_oracle, "data": data}, hex(b)])) / 1e8
        market[b] = fair
    # liquity_block(b) is labelled one block behind the oracle it reports; observation.fairPriceUsdcPerWeth
    # at round b equals the oracle at block b (verified on run 2026-09-27T02-28-02-803Z).
    bad = [b for b in liq_price if b + 1 in market and abs(market[b + 1]["WETH"] / liq_price[b] - 1) > 1e-6]
    if not liq_price:
        print("WARN no liquity_block events; oracle fair not cross-checked", file=sys.stderr)
    if bad:
        print(f"WARN oracle/liquity WETH fair mismatch on {len(bad)} blocks e.g. {bad[:3]}", file=sys.stderr)
    txs = list(csv.DictReader((run / "blocks.csv").open()))
    return market, txs


def balance_of(token: str, address: str, block: int) -> int:
    data = "0x70a08231" + address[2:].rjust(64, "0")
    return hexint(rpc("eth_call", [{"to": token, "data": data}, hex(block)]))


def load_agent(run: Path, agent: str):
    decisions: dict[int, dict] = {}
    submitted: dict[str, dict] = {}
    presend_failed: list[dict] = []
    address = None
    for line in (run / "agents" / f"{agent}.jsonl").open():
        d = json.loads(line)
        if d.get("event") == "runtime_start":
            address = d["address"].lower()
        elif d.get("event") == "submitted":
            submitted[d["hash"].lower()] = d
        elif d.get("event") == "submit_failed":
            presend_failed.append(d)
        elif "round" in d and isinstance(d.get("action"), dict) and d["action"].get("type") != "noop":
            if "signals" in d or d["round"] not in decisions:
                decisions[d["round"]] = d
    return address, decisions, submitted, presend_failed


def erc20_flows(address: str, tokens: dict[str, str], from_block: int, to_block: int):
    """block -> list of (token, signed raw delta, counterparty) for `address`."""
    out: dict[int, list[tuple[str, int, str]]] = defaultdict(list)
    padded = "0x" + address[2:].rjust(64, "0")
    for sym, addr in tokens.items():
        for topics in ([TRANSFER_TOPIC, padded], [TRANSFER_TOPIC, None, padded]):
            logs = rpc("eth_getLogs", [{"address": addr, "fromBlock": hex(from_block), "toBlock": hex(to_block), "topics": topics}])
            for lg in logs:
                amt = hexint(lg["data"])
                blk = hexint(lg["blockNumber"])
                frm = "0x" + lg["topics"][1][-40:]
                to = "0x" + lg["topics"][2][-40:]
                if frm == address and to == address:
                    continue
                out[blk].append((sym, amt if to == address else -amt, frm if to == address else to))
    return out


def main(run_dir: str, agents: list[str], rpc_url: str, out_md: str | None):
    global RPC
    RPC = rpc_url
    run = Path(run_dir)
    manifest = json.load(open(run.parent.parent / "backtest" / "state" / "manifest.json"))["deployments"]
    tokens = {k: v.lower() for k, v in manifest["tokens"].items() if k in DECIMALS}
    tokens["EUSD"] = manifest["protocols"]["liquity"]["eusd"].lower()
    tokens["LST"] = manifest["protocols"]["lst"]["lstToken"].lower()
    gmx = manifest["protocols"]["gmxV2"]
    gmx_addrs = {v.lower() for k, v in gmx.items() if isinstance(v, str) and v.startswith("0x")}
    gmx_addrs |= {m["marketToken"].lower() for m in gmx.get("markets", [])}
    summary = json.load(open(run / "summary.json"))["valueSeries"]
    # scorer window: alpha = V(toBlock) − V(fromBlock), so flows in (fromBlock, toBlock] are in scope
    from_block, to_block = int(summary["fromBlock"]) + 1, int(summary["toBlock"])
    market, txs = load_run(run, tokens, manifest["protocols"]["aaveV3"]["aaveOracle"], from_block, to_block)
    to_block = max(b for b in market)
    stable_dev = (summary.get("markMedian") or {}).get("maxDeviationBps") or {}

    report_lines = [f"# TCA — run `{run.name}` (scorer window blocks {from_block - 1}→{to_block})", "",
                    "fair per block: on-chain Aave oracle; wallet deltas: balanceOf diffs on own-tx blocks; GMX-counterparty Transfer logs split out to gap(GMX).",
                    f"stables (USDC/DAI/eUSD) valued at par; the scorer marks them at market — max stable mark deviation this run: {stable_dev} bps (bounds the par-mark error on held stable balances).", ""]
    all_rows = []
    for agent in agents:
        address, decisions, submitted, presend_failed = load_agent(run, agent)
        if not address:
            print(f"{agent}: no runtime_start", file=sys.stderr)
            continue
        own = [t for t in txs if t["ownerId"] == agent and from_block <= int(t["blockNumber"]) <= to_block]
        by_block: dict[int, list[dict]] = defaultdict(list)
        for t in own:
            by_block[int(t["blockNumber"])].append(t)
        flows = erc20_flows(address, tokens, from_block, to_block)

        eth_bal = {b: hexint(rpc("eth_getBalance", [address, hex(b)])) for b in range(from_block - 1, to_block + 1)}
        eth_delta = {b: eth_bal[b] - eth_bal[b - 1] for b in range(from_block, to_block + 1)}
        trades: list[Trade] = []
        gap_open = False              # a GMX cycle has an unsettled order or an open position
        gap_order_round: int | None = None   # decision round of the latest GMX order (keeper rows inherit it)
        gap_exit_pending = False
        gap_fee_wei = 0               # execution fee escrowed by the latest GMX order, refunded by the keeper
        for blk in sorted(set(by_block) | set(flows) | {b for b, d in eth_delta.items() if d}):
            gmx_leg = [(s, a) for (s, a, cp) in flows.get(blk, []) if cp in gmx_addrs]
            other_async = [(s, a) for (s, a, cp) in flows.get(blk, []) if cp not in gmx_addrs]
            own_tr: Trade | None = None
            if blk in by_block:
                mined = by_block[blk]
                sub = submitted.get(mined[0]["hash"].lower())
                r_d = sub["blockSeen"] if sub else int(mined[0]["round"])
                dec = decisions.get(r_d, {})
                reason = dec.get("reason") or (dec.get("action") or {}).get("reason") or ""
                signals = dec.get("signals") or {}
                module = classify(reason, signals)
                statuses = {t["status"] == "success" for t in mined}
                status = "success" if statuses == {True} else "reverted" if statuses == {False} else "mixed"
                if len(mined) > 1:
                    # balanceOf diffs are per block, so same-block own txs cannot be separated per tx
                    rounds = {submitted[t["hash"].lower()]["blockSeen"] for t in mined if t["hash"].lower() in submitted}
                    if len(rounds) > 1:
                        module = "mixed"
                    print(f"WARN {agent} block {blk}: {len(mined)} own txs mined together (rounds {sorted(rounds)}); flows attributed jointly as '{module}'", file=sys.stderr)
                own_tr = Trade(agent, r_d, blk, [t["hash"] for t in mined], status, module, reason, signals, dec.get("action") or {})
                gas = 0
                for t in mined:
                    rc = rpc("eth_getTransactionReceipt", [t["hash"]])
                    gas += hexint(rc["gasUsed"]) * hexint(rc["effectiveGasPrice"])
                own_tr.gas_wei = gas
                own_tr.eth_flow_wei = eth_delta[blk] + gas
                for sym, addr in tokens.items():
                    d = balance_of(addr, address, blk) - balance_of(addr, address, blk - 1)
                    if d:
                        own_tr.flows[sym] += d
                for s, a in gmx_leg:
                    own_tr.flows[s] -= a
                if module == "gap(GMX)":
                    gap_open = True
                    gap_order_round = r_d
                    gap_exit_pending = "exit" in reason.lower()
                    gap_fee_wei = -own_tr.eth_flow_wei if own_tr.eth_flow_wei < 0 else 0
                    for s, a in gmx_leg:
                        own_tr.flows[s] += a
                    gmx_leg = []
                elif gap_open and gap_fee_wei and own_tr.eth_flow_wei == gap_fee_wei:
                    # keeper refund of the escrowed execution fee landed in the same block as an unrelated own tx
                    own_tr.eth_flow_wei = 0
                    gmx_leg = list(gmx_leg) + [("__ETH__", gap_fee_wei)]
                trades.append(own_tr)
            else:
                # no own tx: native ETH change is a GMX execution-fee refund when a gap cycle is open
                eth_async = eth_delta.get(blk, 0)
                if eth_async and gap_open:
                    gmx_leg = list(gmx_leg) + [("__ETH__", eth_async)]
                    eth_async = 0
                if other_async or eth_async:
                    tr = Trade(agent, blk, blk, [], "async", "async-inflow", "inflow without own tx", {}, {})
                    for s, a in other_async:
                        tr.flows[s] += a
                    tr.eth_flow_wei = eth_async
                    trades.append(tr)
            if gmx_leg:
                tr = Trade(agent, gap_order_round or blk, blk, [], "keeper", "gap(GMX)", "GMX keeper settlement", {}, {})
                for s, a in gmx_leg:
                    if s == "__ETH__":
                        tr.eth_flow_wei += a
                    else:
                        tr.flows[s] += a
                trades.append(tr)
                if any(s != "__ETH__" for s, _ in gmx_leg) and gap_exit_pending:
                    gap_open = False
                    gap_exit_pending = False
                if any(s == "__ETH__" for s, _ in gmx_leg):
                    gap_fee_wei = 0

        agg: dict[str, dict] = defaultdict(lambda: defaultdict(float))
        for tr in trades:
            f_fill = market[tr.fill_block]
            f_dec = market.get(tr.decision_round, f_fill)
            realized = tr.value(f_fill)
            paper = tr.value(f_dec)
            gas_usd = tr.gas_wei / 1e18 * f_fill["WETH"]
            expected = None
            amt_in = tr.action.get("amountIn")
            tok_in = tr.action.get("tokenIn")
            if tr.module in ("venue-arb", "defense-sell") and amt_in and tok_in:
                notional = int(amt_in) / 10 ** DECIMALS[tok_in] * fair_of(f_dec, tok_in)
                bps = tr.signals.get("spreadBps") or tr.signals.get("gapBps")
                if bps is not None:
                    expected = notional * bps / 1e4
            a = agg[tr.module]
            a["n"] += 1
            a["reverted"] += tr.status == "reverted"
            a["realized"] += realized
            a["delay"] += paper - realized
            a["gas"] += gas_usd
            a["net"] += realized - gas_usd
            if expected is not None:
                a["expected"] += expected
                a["n_expected"] += 1
                a["net_with_expected"] += realized - gas_usd
            all_rows.append({
                "agent": agent, "module": tr.module, "decision_round": tr.decision_round, "fill_block": tr.fill_block,
                "status": tr.status, "realized_usd": round(realized, 2), "paper_usd": round(paper, 2),
                "delay_usd": round(paper - realized, 2), "gas_usd": round(gas_usd, 2), "net_usd": round(realized - gas_usd, 2),
                "expected_usd": None if expected is None else round(expected, 2),
                "fair_dec": f_dec["WETH"], "fair_fill": f_fill["WETH"],
                "flows": {k: v / 10 ** DECIMALS[k] for k, v in tr.flows.items()}, "eth_flow": tr.eth_flow_wei / 1e18,
                "reason": tr.reason, "hashes": tr.hashes,
            })
        agg["presend-rejected"]["n"] += len(presend_failed)

        ref = {"WETH": summary["alphaRefFairUsdcPerWeth"]}
        ref["WBTC"] = ref["WETH"] * market[to_block]["WBTC"] / market[to_block]["WETH"]
        recon = sum(tr.value(ref) - tr.gas_wei / 1e18 * market[tr.fill_block]["WETH"] for tr in trades)
        alpha = summary["alphaByAgent"].get(agent)
        recon_ok = abs(recon - alpha) <= RECON_TOL * max(abs(alpha), 1.0)
        if not recon_ok:
            print(f"WARN {agent}: reconciliation Δ {recon - alpha:.0f} exceeds {RECON_TOL:.1%} of alpha {alpha:.0f}", file=sys.stderr)

        report_lines += [f"## {agent} ({address})", "",
                         f"mined tx blocks: {len(by_block)} · reverted: {sum(1 for t in own if t['status'] != 'success')} · pre-send rejections: {len(presend_failed)}", "",
                         f"reconciliation: Σ flows @ alphaRefFair − gas = {recon:.0f} vs summary alpha {alpha:.0f} (Δ {recon - alpha:.0f}, {'within' if recon_ok else '**EXCEEDS**'} {RECON_TOL:.1%})", "",
                         "| module | n | rev | realized $ | delay $ | gas $ | net $ | expected $ (n) | IS = exp−net $ |", "|---|--:|--:|--:|--:|--:|--:|--:|--:|"]
        tot = defaultdict(float)
        for m, a in sorted(agg.items(), key=lambda kv: -kv[1]["net"]):
            exp = f"{a['expected']:.0f} ({int(a['n_expected'])})" if a.get("n_expected") else ""
            is_ = f"{a['expected'] - a['net_with_expected']:.0f}" if a.get("n_expected") else ""
            report_lines.append(f"| {m} | {int(a['n'])} | {int(a['reverted'])} | {a['realized']:.0f} | {a['delay']:.0f} | {a['gas']:.2f} | {a['net']:.0f} | {exp} | {is_} |")
            for k in ("realized", "delay", "gas", "net"):
                tot[k] += a[k]
        report_lines.append(f"| **total** | | | {tot['realized']:.0f} | {tot['delay']:.0f} | {tot['gas']:.2f} | {tot['net']:.0f} | | |")
        report_lines.append("")

    md = "\n".join(report_lines)
    print(md)
    if out_md:
        Path(out_md).write_text(md)
        Path(out_md).with_suffix(".trades.json").write_text(json.dumps(all_rows, indent=1))


if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("run_dir")
    p.add_argument("--agents", default="ascon-arb,ascon-hedge")
    p.add_argument("--rpc", default=RPC)
    p.add_argument("--out")
    a = p.parse_args()
    main(a.run_dir, a.agents.split(","), a.rpc, a.out)
