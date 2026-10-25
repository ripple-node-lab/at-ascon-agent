#!/usr/bin/env bash
# gen-lane-env.sh — emit the deployment-pinned lane envs for a manifest.
#
# Every run-* script's contract defaults point at the CURRENT devnet
# deployment; on a new deployment (production epoch or a devnet segment
# rotation) hand-editing them is how lanes end up reading a dead address.
# The run manifest carries every address the lanes need, so pin instead:
#
#   source /home/ubuntu/.ascon/.env            # RPC/auth already lives here
#   eval "$(./gen-lane-env.sh ~/.ascon/manifest.json)"   # or >> .env for watchdog lanes
#
# Prints `export KEY='value'` lines on stdout — export so `eval` puts them
# in child processes' env (unexported vars never reach the lanes), and
# single-quote-escaped so `eval` cannot execute a tampered manifest's
# values. Missing manifest sections warn on stderr and emit nothing.
# Pure python3 — no RPC, no secrets.
set -u
MANIFEST="${1:-${ERIS_MANIFEST:-$HOME/.ascon/manifest.json}}"

python3 - "$MANIFEST" <<'PY'
import json, sys

path = sys.argv[1]
try:
    m = json.load(open(path))
except Exception as e:
    print(f"gen-lane-env: cannot read {path}: {e}", file=sys.stderr)
    sys.exit(1)

out = {}
warn = []

def get(*keys):
    cur = m
    for k in keys:
        if not isinstance(cur, dict) or k not in cur:
            return None
        cur = cur[k]
    return cur

# Aave (liquidation-watch)
for env, keys in [
    ("LIQ_POOL_ADDR", ("contracts", "aave", "Pool")),
    ("LIQ_POOL_DATA_PROVIDER", ("contracts", "aave", "PoolDataProvider")),
    ("LIQ_ORACLE_ADDR", ("contracts", "aave", "AaveOracle")),
]:
    v = get(*keys)
    if v:
        out[env] = v
    else:
        warn.append(".".join(keys))

# Debt asset: the 6-decimal stable (USDC). The debt leg repays in USDC
# today; a deployment without a USDC token entry is not one this lane
# can serve, so warn loudly rather than guess.
debt = get("tokens", "USDC", "address")
if debt:
    out["LIQ_DEBT_ASSET"] = debt
else:
    warn.append("tokens.USDC.address")

# Collateral preference: LST vault token first (higher bonus), then WETH.
colls = []
lst_tok = get("contracts", "lst", "lstToken")
weth = get("tokens", "WETH", "address")
for a in (lst_tok, weth):
    if a and a not in colls:
        colls.append(a)
if colls:
    out["LIQ_COLLATERALS"] = json.dumps(colls)
else:
    warn.append("contracts.lst.lstToken/tokens.WETH")

# Liquity (trove-watch)
for env, keys in [
    ("TROVE_MGR", ("contracts", "liquity", "troveManager")),
    ("TROVE_FEED", ("contracts", "liquity", "priceFeed")),
    ("TROVE_SP", ("contracts", "liquity", "stabilityPool")),
    ("TROVE_SORTED", ("contracts", "liquity", "sortedTroves")),
]:
    v = get(*keys)
    if v:
        out[env] = v
    else:
        warn.append(".".join(keys))

# RPC endpoint for this chain (same key the lanes already read).
rpc = get("chain", "rpcUrl")
if rpc:
    out["RPC_URL"] = rpc

# Token pins for the sweep/float scripts — their defaults point at the
# current devnet deployment, so a new chain needs these emitted.
for sym in ("USDC", "WETH"):
    a = get("tokens", sym, "address")
    if a:
        out[f"{sym}_ADDRESS"] = a

# Non-USDC/WETH holdings a lane can end a period with (WBTC lane, LST carry):
# the forward sweep sends them in full — lane-held balances are unscored.
extra = []
toks = m.get("tokens")
if isinstance(toks, dict):
    for sym, tok in toks.items():
        if sym in ("USDC", "WETH"):
            continue
        a = tok.get("address") if isinstance(tok, dict) else None
        if a:
            extra.append(f"{sym}:{a}")
lst_addr = get("contracts", "lst", "lstToken")
if lst_addr and not any(e.endswith(lst_addr) for e in extra):
    extra.append(f"LST:{lst_addr}")
if extra:
    out["SWEEP_EXTRA_TOKENS"] = " ".join(extra)

# Period extent for the float manager: the manifest's period.startBlock +
# period.blocks is the block the run's last boundary lands on — the value
# lanes must forward their balances by (production scores the final
# boundary only). Emitted as integers; 0/unset disables forwarding.
start = get("period", "startBlock")
blocks = get("period", "blocks")
if isinstance(start, int) and isinstance(blocks, int):
    out["PERIOD_START_BLOCK"] = str(start)
    out["PERIOD_END_BLOCK"] = str(start + blocks)

# A period can instead end on its wall clock (endsAt, or startedAt+seconds) —
# emit the unix timestamp so the forward window opens on time too. A zero-
# second (block-limited) period must NOT emit it: end==start would open the
# forward window immediately and the lanes would never get funded.
from datetime import datetime, timezone
started_ts = None
started = get("period", "startedAt")
if isinstance(started, str):
    try:
        started_ts = int(datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp())
    except ValueError:
        warn.append("period.startedAt (unparseable)")
end_ts = None
ends_at = get("period", "endsAt")
if isinstance(ends_at, str):
    try:
        end_ts = int(datetime.fromisoformat(ends_at.replace("Z", "+00:00")).timestamp())
    except ValueError:
        warn.append("period.endsAt (unparseable)")
elif started_ts is not None:
    secs = get("period", "seconds")
    if isinstance(secs, (int, float)) and secs > 0:
        end_ts = started_ts + int(secs)
if end_ts is not None and (started_ts is None or end_ts > started_ts):
    out["PERIOD_END_TS"] = str(end_ts)

for k, v in out.items():
    # eval-safe: single-quote the value (a manifest value containing $() or
    # backticks would otherwise execute under the operator's eval), and
    # export so the vars reach the lanes' child processes — `eval` on a bare
    # KEY=value only sets a shell var that children never see.
    print(f"export {k}='{v.replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'")
if warn:
    print("gen-lane-env: missing in manifest: " + ", ".join(warn), file=sys.stderr)
PY
