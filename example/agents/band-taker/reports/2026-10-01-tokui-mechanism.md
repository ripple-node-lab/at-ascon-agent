# tokui-arb-v15 contract analysis (bytecode + behavior tests)

Compiled from on-chain recon of tokui's system on the s03 devnet. Source is NOT verified on the explorer — all findings below are from bytecode scan + eth_call behavior probes + tx/calldata decode.

## Architecture: 3 parts

- **EOA** `0xF1532686CB19637D4c9F6E41a4D871574778A459` — runner EOA; sends txs to executor; also sends direct venue probes (curve/uniswap/balancer swaps directly).
- **Executor** `0xd346588ea1E82549e4ce8561c55Dff4fB6Fc171D` — 6,308-byte runtime code, single entry 0x7a7c1383.
- **Lender proxy** `0xEC3998B353F49Ab7600a13eCea82DfdC4E7E56a1` — 2,333-byte stub with DELEGATECALL×3 and admin facade selectors (implementation() 0x5c60da1b, admin() 0xf851a440, upgradeTo 0x3659cfe6, upgradeToAndCall 0x4f1ef286) — upgradeable proxy, admin is not the tokui EOA (admin calls revert even when impersonating tokui). Implementation address is not in the standard EIP-1967/PROXIABLE slots (all storage slots 0-15 empty except slot0=1). Closed funding source — loans only ever happen inside executor's txs.

## Executor constructor args (decoded from deploy tx 0x4693a1f2…)

In order:
1. `0x2978556fFBF5946f3A6e08174FCB29939206157F` — Aave Pool (flash-loan-capable — executor keeps Aave as an option)
2. `0x0f958dC97eabC0774006E45781dcbceacbcbdf2f` — Uniswap swapRouter
3. `0x648Bff5787113E9930b9d033A65F0522b52486Bd` — Balancer vault
4. `0x04370d7F67549867eB93427B453FF5F6ceb0A27A` — USDC
5. `0x4806ddDB48da9285EED230C907075861a50A75f4` — WETH
6. `0x1645E05b9061D79D47f208D1f3A6E8DA20800e07` — WBTC
7. `0x238a6a17807cfd8a5ccb231e43f8cc446ecb679d000200000000000000000000` — Balancer WETH/USDC poolId
8. `0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001` — Balancer WBTC/USDC poolId (WBTC balancer pool!)
9. `0x6339E9CeFeE6fFeef31A385d9f21E943C2BE5dAA` — Curve WETH/USDC pool
10. `0x4C82Ef3334b24Fe9a3e94fa957fC9281780eD7A5` — Curve WBTC/USDC pool ← resolves the "unidentified" WBTC venue: **it's a Curve-style `exchange(i,j,dx,min_dy)` pool** (selector 0x5b41b908; tokui EOA probes it directly too)
11-12. `0xbb8`, `0xbb8` = 3000, 3000 (uni fee tiers)
13-16. `1, 0, 1, 0` — per-pool direction/order flags (probably token0/token1 ordering for curve pools)

## execute() calldata shape (from real tx)

`0x7a7c1383` + `execute(uint256 X, bytes plan)`:
- word0: `0x12a05f200` = 5e9 (5 gwei — likely gas/perfee budget param, also embedded in plan)
- word1: offset 0x40 → `bytes` len 0xc0 (192B) = 6 words: `{0, 1, 0, 0, 0x12a05f200, <profitRecipient address>}` — an opaque execution plan struct; contains the profit recipient.

No arbitrary calls[] interface — the venue set is FIXED in storage (constructor); each call passes size/direction params. Their contract does NOT expose arbitrary-call execution.

## Access control — behavior probes (eth_call, read-only)

- Replay real calldata `from` tokui EOA → `execution reverted: "Too little received"` (passes auth; dies on minOut/price check — prices moved since the tx)
- Same calldata `from` our EOA / random → `execution reverted: "profit recipient must call"` — **gate = caller must equal the profitRecipient in the plan**
- No PUSH20 hardcoded addresses anywhere (all addresses in storage/calldata)
- Contract holds zero balances between txs (full sweep every tx)

## Vulnerability verdict: nothing exploitable found

- No unauthenticated profit extraction (recipient==caller gate)
- No residual funds, no arbitrary-call surface, atomic revert on bad fills
- Lender is a closed, admin-gated proxy — outsiders can't borrow (only called inside executor txs)
- Design lessons worth mirroring in OUR executor: (a) gate execute() by `msg.sender == owner` (simpler than tokui's recipient==caller); (b) assert min-profit in quote token inside the tx; (c) sweep 100% every tx; (d) keep venue set constructor-pinned but allow param-driven direction/size.

## WBTC balancer poolId (NEW — needed by our runner)

`0xba3a907b7b11b7758c70f742ef3a175afe69bcda000200000000000000000001` for vault `0x648Bff5787113E9930b9d033A65F0522b52486Bd`. WBTC curve pool `0x4C82Ef3334b24Fe9a3e94fa957fC9281780eD7A5` uses `exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy)` — tokui EOA calls 0x5b41b908 on it directly.

## Files attached

- `tokui_code.txt` — executor runtime bytecode (hex, 6,308 bytes)
- `lender_code.txt` — lender proxy runtime bytecode (hex, 2,333 bytes)
- `tokui_calldata.txt` — one real execute() calldata blob
