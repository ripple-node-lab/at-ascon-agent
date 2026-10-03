#!/usr/bin/env bash
# Prints "icr=<pct>%/n=<troves>/speth=<eth>" for the devnet Liquity deployment.
# icr is the genesis trove's ICR at the oracle price; liquidatable below 110%.
# Addresses are deployment-specific (current segment; see ops/README.md).
RPC="https://ascon-rpc.nyx.foundation/"
TM="0xf23A44330fBAC38373a8D746D95c7d9569b31D18"
PF="0x0Ef27DF1F5d7B8Dfde6E92bc34f8b59C4D7f52DA"
ST="0x8e93c8c066842818D10AB518A224e729308ae2B4"
SP="0xcB6AC54Fa67cab9040168456c062A0B47a084F67"
GEN="0x3d05E3979a2dB7E8980B3A5Aa0D535c442676fBF"

call() { # $1=to $2=data
  curl -s --max-time 6 "$RPC" -H 'content-type: application/json' \
    -H "X-ASCON-Key: ${ASCON_RPC_KEY:-}" \
    -H "CF-Access-Client-Id: ${ASCON_CF_ACCESS_CLIENT_ID:-}" \
    -H "CF-Access-Client-Secret: ${ASCON_CF_ACCESS_CLIENT_SECRET:-}" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"$1\",\"data\":\"$2\"},\"latest\"]}"
}

price_r=$(call "$PF" 0x0fdb11cf)
price_pad=$(echo "$price_r" | python3 -c "import sys,json;h=json.load(sys.stdin).get('result','0x0');print(format(int(h,16),'064x'))" 2>/dev/null)
price_pad=${price_pad:-0000000000000000000000000000000000000000000000000000000000000000}
gen_pad=$(python3 -c "print('${GEN#0x}'.lower().rjust(64,'0'))")

icr_hex=$(call "$TM" "0xd293c710${gen_pad}${price_pad}" | python3 -c "import sys,json;print(json.load(sys.stdin).get('result','0x0'))" 2>/dev/null)
size_hex=$(call "$ST" 0xde8fa431 | python3 -c "import sys,json;print(json.load(sys.stdin).get('result','0x0'))" 2>/dev/null)
speth_hex=$(call "$SP" 0x14f6c3be | python3 -c "import sys,json;print(json.load(sys.stdin).get('result','0x0'))" 2>/dev/null)

python3 -c "
icr=int('${icr_hex:-0x0}',16); n=int('${size_hex:-0x0}',16); eth=int('${speth_hex:-0x0}',16)
print(f'icr={icr/1e16:.0f}%/n={n}/speth={eth/1e18:.3f}')" 2>/dev/null || echo 'icr=?'
