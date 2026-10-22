// agent-fuel.ts — pure fuel-guard math for the in-bundle self-rescue.
//
// The decide-side counterpart of executor-runner's MIN_ETH_WEI / MIN_ETH_REFUEL
// ops guard. The submitted bundle has no direct send path — fuel management
// must happen through actions decide() returns — so this module answers two
// questions from observation balances only (zero added RPC reads):
//
//   suppress  — is the native-ETH balance below the floor? While it is, every
//               discretionary action (taker bundles, LP mint/collect) is
//               withheld so the agent cannot fee-burn its way to a bricked EOA.
//   unwrapWei — how much WETH to burn back to native ETH via a rawTx
//               WETH.withdraw, the one WETH->ETH conversion needing no
//               liquidity, allowance or counterparty (same reasoning as the
//               runner's refuel). min(deficit-to-target, wethWei).
//
// The action vocabulary (sdk ACTION_TYPES_BY_PROTOCOL) has no named unwrap
// action; decide() emits it as a rawTx — a supported AgentAction type already
// used by sibling agents for venue calls adapters don't own.
//
// Stateless per-decide evaluation: the only inputs are the observation's own
// balances. The emit cooldown lives in agent.ts (module-level, like
// baseFloor/pendingSends), not here.

export type FuelGuardInput = {
  ethWei: bigint; // obs.balances.ethWei
  wethWei: bigint; // obs.balances.wethWei
  floorWei: bigint; // AGENT_FUEL_FLOOR_WEI
  targetWei: bigint; // AGENT_FUEL_TARGET_WEI (never below floor)
};

export type FuelGuardResult = {
  // True whenever ethWei < floorWei: withhold every other action this decide.
  suppress: boolean;
  // Present only when an unwrap can move the balance toward the target.
  unwrapWei?: bigint;
};

export function fuelGuard(input: FuelGuardInput): FuelGuardResult {
  const { ethWei, wethWei, floorWei } = input;
  // A target below the floor would unwrap past the trigger and instantly
  // re-trigger — clamp it the same way the runner clamps
  // MIN_ETH_REFUEL_TARGET_WEI to >= MIN_ETH_WEI.
  const targetWei = input.targetWei > floorWei ? input.targetWei : floorWei;
  if (ethWei >= floorWei) return { suppress: false };
  const deficit = targetWei - ethWei;
  const unwrapWei = wethWei < deficit ? wethWei : deficit;
  return unwrapWei > 0n ? { suppress: true, unwrapWei } : { suppress: true };
}

// WETH9.withdraw(uint256) calldata: selector 0x2e1a7d4d + uint256 arg.
// Hand-encoded so the module stays dependency-free (agent.ts supplies the
// WETH address from the sdk token registry).
export function fuelUnwrapData(unwrapWei: bigint): string {
  return `0x2e1a7d4d${unwrapWei.toString(16).padStart(64, "0")}`;
}
