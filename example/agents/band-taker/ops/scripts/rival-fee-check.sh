#!/usr/bin/env bash
# Sample rival priority-fee bids on recent devnet blocks.
# Prints: blocks=B rivals n=N p50=..g p90=..g max=..g | ours n=.. p50=..g
# Explorer URL and agent EOA are deployment-specific (see ops/README.md).
set -uo pipefail
EXPL="https://ascon-explorer.nyx.foundation"
AT=0x813fdd41688a057c77ebd1c5a09fe93d53fdd4ba
NBLOCKS="${1:-20}"

latest=$(curl -s --max-time 15 "$EXPL/api/v2/blocks?type=block" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['items'][0]['height'])")

fetch() {  # retry once on empty/invalid body
  local out
  out=$(curl -s --max-time 15 "$EXPL/api/v2/blocks/$1/transactions")
  if ! printf '%s' "$out" | python3 -c "import sys,json;json.loads(sys.stdin.read())" 2>/dev/null; then
    sleep 1
    out=$(curl -s --max-time 15 "$EXPL/api/v2/blocks/$1/transactions")
  fi
  printf '%s\n' "$out"
  sleep 0.2
}

for b in $(seq "$latest" -1 $((latest-NBLOCKS+1))); do
  fetch "$b"
done | python3 -c "
import sys,json
at='$AT'; bids=[]; mine=[]; blocks=0
for line in sys.stdin:
    try: items=json.loads(line).get('items',[])
    except Exception: continue
    blocks+=1
    for t in items:
        frm=(t.get('from') or {}).get('hash','').lower()
        pf=t.get('max_priority_fee_per_gas') or t.get('gas_price')
        try: g=int(pf)/1e9
        except Exception: continue
        if g>5.05: continue  # actors bidding above the 5 gwei participant cap are operator/flow, not rivals
        if frm==at: mine.append(g)
        else: bids.append(g)
def pct(v,p):
    if not v: return 0.0
    s=sorted(v); return s[min(len(s)-1,int(len(s)*p))]
print('blocks=%d rivals n=%d p50=%.2fg p90=%.2fg max=%.2fg | ours n=%d p50=%.2fg'
      % (blocks,len(bids),pct(bids,.5),pct(bids,.9),max(bids) if bids else 0,len(mine),pct(mine,.5)))"
