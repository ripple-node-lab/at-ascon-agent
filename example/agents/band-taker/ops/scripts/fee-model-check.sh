#!/usr/bin/env bash
# fee-model-check.sh — verify the chain's fee-charging model before relying
# on the bid math. Uses the explorer API (like rival-fee-check.sh), NOT the
# RPC gateway — a one-off audit must not fight the lanes for rate limit.
#
#   whole-bid  every sampled tx pays its full maxFeePerGas (competition
#              devnet: blocks sort by maxFeePerGas and charge it whole —
#              flat priority bids pay their full bid)
#   clearing   sampled txs pay less than maxFeePerGas (EIP-1559 market
#              clearing: effective = baseFee + min(tip, cap) — a flat bid
#              overpays vs the clearing price)
#
# Prints: fee-model=whole-bid n=N | fee-model=clearing n=N |
#         fee-model=mixed whole=W clearing=C | fee-model=?
# arg1 = blocks to walk back (default 5), arg2 = max txs to sample
# (default 30). Explorer URL is deployment-specific (ops/README.md).
set -uo pipefail
EXPL="${ASCON_EXPLORER_URL:-https://ascon-explorer.nyx.foundation}"
NBLOCKS="${1:-5}"
MAXTX="${2:-30}"

latest=$(curl -s --max-time 15 "$EXPL/api/v2/blocks?type=block" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['items'][0]['height'])" 2>/dev/null)
[ -z "${latest:-}" ] && { echo 'fee-model=?'; exit 0; }

fetch() {  # retry once on empty/invalid body
  local out
  out=$(curl -s --max-time 15 "$EXPL/api/v2/blocks/$1/transactions")
  if ! printf '%s' "$out" | python3 -c "import sys,json;json.loads(sys.stdin.read())" 2>/dev/null; then
    sleep 1
    out=$(curl -s --max-time 15 "$EXPL/api/v2/blocks/$1/transactions")
  fi
  printf '%s\n' "$out"
  sleep 0.3
}

for b in $(seq "$latest" -1 $((latest-NBLOCKS+1))); do
  fetch "$b"
done | MAXTX="$MAXTX" python3 -c '
import sys, json, os
strong = weak = clearing = 0
n_seen = 0
cap = int(os.environ["MAXTX"])
for line in sys.stdin:
    try: items = json.loads(line).get("items", [])
    except Exception: continue
    for t in items:
        if n_seen >= cap: break
        mf = t.get("max_fee_per_gas")
        tip = t.get("max_priority_fee_per_gas")
        eff = t.get("gas_price")  # effective gas price paid
        if mf is None or eff is None: continue
        n_seen += 1
        try:
            mf, eff = int(mf), int(eff)
            tip = int(tip) if tip is not None else None
        except Exception:
            continue
        if eff < mf:
            clearing += 1
        elif tip is not None and tip < mf:
            # eff == mf while tip < mf — EIP-1559 can never produce this
            # (it would charge baseFee+min(tip, cap-baseFee) < mf), so the
            # chain billed the whole bid. Strong evidence.
            strong += 1
        else:
            # eff == mf with tip == mf (or unknown tip): consistent with
            # whole-bid, but a clearing chain can also produce it.
            weak += 1
n = strong + weak + clearing
if n == 0: print("fee-model=?")
elif clearing > 0 and (strong + weak) > 0:
    print(f"fee-model=mixed whole={strong+weak} clearing={clearing}")
elif clearing > 0: print(f"fee-model=clearing n={n}")
elif strong > 0: print(f"fee-model=whole-bid n={n} strong={strong}")
else: print(f"fee-model=whole-bid n={n} strong=0 (weak evidence only)")
'
