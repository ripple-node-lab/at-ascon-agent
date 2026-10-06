#!/usr/bin/env bash
# hf-check.sh — poll Aave getUserAccountData for all participant EOAs.
# Prints: hf=∞ (no debt) | hf=<min>/<name> | LIQ-NEAR name@<hf> for HF<1.3
# Read-only eth_call, one batched JSON-RPC request (gateway allows <=60).
# Addresses are deployment-specific (current segment's participant EOAs; see ops/README.md).
set -u
RPC="https://ascon-rpc.nyx.foundation/"
POOL="0x2978556fFBF5946f3A6e08174FCB29939206157F"
EOAS=(
  "noop:0xF0fb18a926C2c4A0Aeb1a9DE59cb10Fc2Abb7B8c"
  "random:0x8Ddc697308a433dE459E9dfd2b04823e087da6bE"
  "venue-arb:0x58DE1aD1e90e941C5C93a4b4C29c40fB5cBecb2c"
  "clean-arb:0xe98f0FEAe176609E42A694AAd962C615a6396eeA"
  "multi-arb:0xB2358a8Ae606543D91341eCE82b75FB24526Cde3"
  "peg-arb:0xD097192e62800AB8aafDf368DE21b73AE839D2cA"
  "lst-carry:0xc2be9bCD220ac9BDbE7867815F6C51C39Ca24AA5"
  "basis-arb:0xFF7a5C9f5E4839a124c63c844aD66BF434552cFC"
  "levered-long:0x1D918037e75F177574F237a7C067cbf930019b7d"
  "ops-canary:0xf698d63D2d7fa008fa4BdD287CA9E0B7a7eb4033"
  "curiosity_bot:0x2682CEFfb66396681563EE8283F4B354b57cdE13"
  "teemo:0x589051f1c3a49012F0ae195573713C9312E9A182"
  "corki:0x7B4113C716F658c295Bd240b892c9F424EA1bCa6"
  "noah:0xcA341CE4902756bF9e96e145014DD0aB36A0Fe8E"
  "devbuilds:0xC664a8Ecd8c55f21DD86d6Fa5638B51De3287198"
  "at:0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba"
  "onebridge-core:0x4C8a28910Ec182906cA53857F2a4FcaE85D9AE11"
  "jk:0x6F5A43Bf036f3760A88d216cdC1ec91261DFe1cE"
  "sophie555-safe:0xd8119D87C70484dD6F9737c4a4158C3252513A27"
  "tokui-arb-v15:0xF1532686CB19637D4c9F6E41a4D871574778A459"
  "suzu19:0x29046535397D7a81c384d40A9BCdD62A3cD172ce"
  "shoheyhey53:0x2633DdCB442B0Ef8a782f3b8CdF4B226a39626bB"
  "aobathree-practice:0x506B31f7A0e206A867E3C70505c72dA8ABFd86B9"
  "guarded-spot-py:0xF76609500F454605c4DCa7eA2a0A67005D97133A"
  "masa-ascon:0xFe80ebdD383Ae8a789276d3220066B62940f7865"
  "nitorikumi:0x04d15670B375377654c649A5A7139F3b4A17fC02"
  "toyosawa:0xC3842c27D98CBAC7E806a82fe8C5D5276B9F733a"
  "nnnky_:0x11E87c619c5612Bb71227cff3de8d279DA915c0C"
)
REQ=$(POOL="$POOL" EOAS_STR="${EOAS[*]}" python3 -c '
import json,os
pool=os.environ["POOL"]; eoas=[e.split(":",1) for e in os.environ["EOAS_STR"].split()]
reqs=[{"jsonrpc":"2.0","id":i,"method":"eth_call","params":[{"to":pool,"data":"0xbf92857c"+addr[2:].lower().rjust(64,"0")},"latest"]} for i,(_,addr) in enumerate(eoas)]
print(json.dumps(reqs))
')
for attempt in 1 2 3 4 5; do
OUT=$(curl -s --max-time 10 "$RPC" -H 'content-type: application/json' \
  -H "X-ASCON-Key: ${ASCON_RPC_KEY:-}" \
  -H "CF-Access-Client-Id: ${ASCON_CF_ACCESS_CLIENT_ID:-}" \
  -H "CF-Access-Client-Secret: ${ASCON_CF_ACCESS_CLIENT_SECRET:-}" \
  -d "$REQ" | python3 -c '
import sys,json
names="""noop random venue-arb clean-arb multi-arb peg-arb lst-carry basis-arb levered-long ops-canary curiosity_bot teemo corki noah devbuilds at onebridge-core jk sophie555-safe tokui-arb-v15 suzu19 shoheyhey53 aobathree-practice guarded-spot-py masa-ascon nitorikumi toyosawa nnnky_""".split()
try:
    rs=json.loads(sys.stdin.read())
    if isinstance(rs,dict): rs=[rs]
    rs.sort(key=lambda r:r.get("id",0))
    out=[]; err=0
    for i,r in enumerate(rs):
        res=r.get("result")
        # a failed/absent/malformed call is NOT zero debt — the worst HF
        # could hide in it. A real getUserAccountData reply is exactly 386
        # chars ("0x" + 6 words); anything shorter is truncated garbage —
        # its tail bytes would parse into a wrong HF.
        if res is None or len(res) < 386: err+=1; continue
        # tuple: collateral,debt,availBor,liqTh,ltv,HF (last word)
        hf=int(res[-64:],16)/1e18
        debt=int(res[66:130],16)
        nm=names[i] if i<len(names) else f"#{i}"
        if debt==0: continue
        out.append((nm,hf))
    if not out and err:
        print(f"hf=? (errors {err}/{len(rs)})")
    elif not out:
        print("hf=∞")
    else:
        # surface the worst *known* HF even when some calls failed — a partial
        # batch must not hide a live LIQ-NEAR (err= flags the blind spots)
        worst=min(out,key=lambda x:x[1])
        tag="LIQ-NEAR " if worst[1]<1.3 else ""
        errnote=f" err={err}/{len(rs)}" if err else ""
        print(f"hf={worst[1]:.3f}/{worst[0]}" + (f" {tag}" if tag else "") + f" (borrowers={len(out)}{errnote})")
except Exception as e:
    print("hf=?")
')
case "$OUT" in
  hf=\?*) [ "$attempt" -lt 5 ] && sleep $((attempt*5)) || { echo "$OUT"; break; } ;;
  *) echo "$OUT"; break ;;
esac
done
