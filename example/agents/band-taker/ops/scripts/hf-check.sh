#!/usr/bin/env bash
# hf-check.sh — poll Aave getUserAccountData for all participant EOAs.
# Prints: hf=∞ (no debt) | hf=<min>/<name> | LIQ-NEAR name@<hf> for HF<1.3
# Read-only eth_call, one batched JSON-RPC request (gateway allows <=60).
# Addresses are deployment-specific (current segment's participant EOAs; see ops/README.md).
set -u
RPC="https://ascon-rpc.nyx.foundation/"
POOL="0x2978556fFBF5946f3A6e08174FCB29939206157F"
EOAS=(
  "noop:0x26e7895DB9e3B121DD9E93b3c486E71413d3EE05"
  "corki:0x7B4113C716F658c295Bd240b892c9F424EA1bCa6"
  "onebridge-core:0x4C8a28910Ec182906cA53857F2a4FcaE85D9AE11"
  "tokui-arb-v15:0xF1532686CB19637D4c9F6E41a4D871574778A459"
  "teemo:0x589051f1c3a49012F0ae195573713C9312E9A182"
  "noah:0xcA341CE4902756bF9e96e145014DD0aB36A0Fe8E"
  "curiosity_bot:0x2682CEFfb66396681563EE8283F4B354b57cdE13"
  "multi-arb:0xF7fD7ffF0eFe6BbA2FeD8fD12aEB697CCc2bceAa"
  "clean-arb:0x594583f647A47582E102B92e163D913EDEE2d6Ea"
  "peg-arb:0xD0aD9a726D0a970Ad87A331f0E6cb4A5EBf5d0CA"
  "levered-long:0x3217c04A88f0d7b1B170FE0ae20c107F6A72aB74"
  "basis-arb:0x4A7A8fb60C92FCd4C7C5814Dc8Edc5C247d57882"
  "venue-arb:0x3dF7cf0b3AbD42BA54f107E19625332a7aaE719b"
  "random:0xC0338eEBEA42e72C768daEbD58e61aAb52826B2E"
  "jk:0x6F5A43Bf036f3760A88d216cdC1ec91261DFe1cE"
  "suzu19:0x29046535397D7a81c384d40A9BCdD62A3cD172ce"
  "shoheyhey53:0x2633DdCB442B0Ef8a782f3b8CdF4B226a39626bB"
  "sophie555-safe:0xd8119D87C70484dD6F9737c4a4158C3252513A27"
  "devbuilds:0xC664a8Ecd8c55f21DD86d6Fa5638B51De3287198"
  "ops-canary:0xf698d63D2d7fa008fa4BdD287CA9E0B7a7eb4033"
  "lst-carry:0xf59CD6bFAf32495f6E359B31b3243579e84586dA"
  "aobathree-practice:0x506B31f7A0e206A867E3C70505c72dA8ABFd86B9"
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
names="""noop corki onebridge-core tokui-arb-v15 teemo noah curiosity_bot multi-arb clean-arb peg-arb levered-long basis-arb venue-arb random jk suzu19 shoheyhey53 sophie555-safe devbuilds ops-canary lst-carry aobathree-practice""".split()
try:
    rs=json.loads(sys.stdin.read())
    if isinstance(rs,dict): rs=[rs]
    rs.sort(key=lambda r:r.get("id",0))
    out=[]; err=0
    for i,r in enumerate(rs):
        res=r.get("result")
        # a failed/absent call is NOT zero debt — the worst HF could hide in it
        if res is None: err+=1; continue
        # tuple: collateral,debt,availBor,liqTh,ltv,HF (last word)
        hf=int(res[-64:],16)/1e18 if len(res)>=66 else 0.0
        debt=int(res[66:130],16) if len(res)>=130 else 0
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
