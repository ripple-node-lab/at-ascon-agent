// deploy-gas.ts — explicit gas limit shared by contract deployments.
//
// The devnet RPC's estimateGas under-reports deploy txs: AtomicRedeem was
// estimated at 593,389 but the deploy actually consumed 1,123,469 gas and
// reverted with "gas required exceeds allowance" (~1.9x short, so an
// estimate-plus-margin fix could still fail). Both runner deploy paths and
// ops/deploy-redeem.ts pass this explicit limit instead; the devnet block gas
// limit is 320M, so 4M costs nothing but headroom.
export const DEPLOY_GAS_LIMIT = 4_000_000n;
