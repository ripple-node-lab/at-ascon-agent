// send-alloc.ts — send a raw tx through the cross-process nonce allocator
// (nonce-alloc.ts, issue #141) so shell-side senders (lane-float-manager.sh)
// share the same counter file as the TS lanes and stop racing them on
// eth_getTransactionCount(pending).
//
// Usage (tsx):
//   AT_SEND_KEY=0x... NONCE_DIR=... node --import tsx send-alloc.ts \
//     --to 0x... --value <wei>                    # plain ETH transfer
//   AT_SEND_KEY=0x... NONCE_DIR=... node --import tsx send-alloc.ts \
//     --token 0x... --to 0x... --amount <units>   # ERC-20 transfer
//   AT_SEND_KEY=0x... NONCE_DIR=... node --import tsx send-alloc.ts \
//     --to 0x... --data 0x<calldata> [--value <wei>]  # arbitrary call
//
// Env: AT_SEND_KEY (sender private key, required), NONCE_DIR (allocator
// file dir — unset falls back to the pending count like cast send),
// ERIS_RPC_URL || RPC_URL, optional CF_ACCESS_CLIENT_ID/SECRET and
// ERIS_RPC_HEADERS for the gateway.
//
// Prints "SENT <hash>" on success; prints an error and exits 1 on failure
// (the nonce is released so a later alloc re-offers it).

import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sharedNonceAllocator } from "../../nonce-alloc.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const key = process.env.AT_SEND_KEY as `0x${string}` | undefined;
if (!key) {
  console.error("send-alloc: AT_SEND_KEY env is required");
  process.exit(1);
}
const to = arg("to") as Address | undefined;
const token = arg("token") as Address | undefined;
const value = arg("value");
const amount = arg("amount");
const data = arg("data") as Hex | undefined;
const gasOverride = arg("gas");
// The production gateway rate-limits eth_estimateGas aggressively. Plain ETH
// and ERC-20 transfers have stable, small gas costs, so use explicit limits by
// default there; arbitrary calldata still uses the estimator unless --gas is
// supplied.
const defaultGas = data ? undefined : token ? 100000n : 21000n;
const gasText = gasOverride ?? defaultGas?.toString();
// --dry prints the tx shape and exits before any network use — lets the
// ops test suite exercise arg/encoding without a chain.
const dry = process.argv.includes("--dry");
if (!to || (!value && !data && !(token && amount))) {
  console.error(
    "send-alloc: need --to with --value <wei>, --token/--to/--amount, " +
      "or --to/--data <calldata>",
  );
  process.exit(1);
}
if (dry) {
  console.log(
    JSON.stringify(
      data
        ? { kind: "call", to, data, value: value ?? "0", gas: gasText }
        : token
          ? { kind: "erc20", token, to, amount, gas: gasText }
          : { kind: "eth", to, value, gas: gasText },
    ),
  );
  process.exit(0);
}

const rpcUrl = process.env.ERIS_RPC_URL || process.env.RPC_URL;
if (!rpcUrl) {
  console.error("send-alloc: ERIS_RPC_URL or RPC_URL is required");
  process.exit(1);
}
const headers: Record<string, string> = {};
const cfId = process.env.CF_ACCESS_CLIENT_ID;
const cfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
if (cfId && cfSecret) {
  headers["CF-Access-Client-Id"] = cfId;
  headers["CF-Access-Client-Secret"] = cfSecret;
}
if (process.env.ERIS_RPC_HEADERS) {
  try {
    Object.assign(headers, JSON.parse(process.env.ERIS_RPC_HEADERS));
  } catch {
    /* malformed ERIS_RPC_HEADERS ignored, same as sdk chain.ts */
  }
}
const transport = http(rpcUrl, {
  timeout: 60_000,
  retryCount: 2,
  fetchOptions: Object.keys(headers).length ? { headers } : undefined,
  // The gateway 403s eth_fillTransaction (sdk chain.ts).
  methods: { exclude: ["eth_fillTransaction"] },
});
// Production may run a different chain id — override via CHAIN_ID.
const chainId = Number(process.env.CHAIN_ID || 31337);
const chain = {
  id: chainId,
  name: `ascon-${chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
} as const;
const account = privateKeyToAccount(key);
const pc = createPublicClient({ chain, transport });
const wc = createWalletClient({ chain, transport, account });
const allocator = sharedNonceAllocator();

const erc20 = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
]);
const txArgs = {
  ...(data
    ? { to, data, ...(value ? { value: BigInt(value) } : {}) }
    : token
      ? {
          to: token,
          data: encodeFunctionData({
            abi: erc20,
            functionName: "transfer",
            args: [to, BigInt(amount!)],
          }),
        }
      : { to, value: BigInt(value!) }),
  gas: gasText ? BigInt(gasText) : undefined,
};

// Explicit gas skips the estimator's implicit balance preflight. Keep the
// cheap token-balance check when it is readable, but do not turn a congested
// read into a new availability failure: the send path already handles rejected
// transactions and nonce release.
if (token) {
  let insufficient = false;
  let preflightTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const balance = await Promise.race([
      pc.readContract({
        address: token,
        abi: erc20,
        functionName: "balanceOf",
        args: [account.address],
      }),
      new Promise<never>((_, reject) => {
        preflightTimer = setTimeout(
          () => reject(new Error("balance preflight timeout")),
          2500,
        );
      }),
    ]);
    insufficient = balance < BigInt(amount!);
  } catch {
    /* best-effort preflight only */
  } finally {
    if (preflightTimer) clearTimeout(preflightTimer);
  }
  if (insufficient) {
    console.error("send-alloc: insufficient token balance");
    process.exit(1);
  }
}

const nonce = allocator
  ? await allocator.alloc(account.address, () =>
      pc.getTransactionCount({ address: account.address, blockTag: "pending" }),
    )
  : await pc.getTransactionCount({
      address: account.address,
      blockTag: "pending",
    });
try {
  const hash = await wc.sendTransaction({ ...txArgs, nonce });
  console.log(`SENT ${hash} nonce=${nonce}`);
} catch (err) {
  // Did the tx land anyway? Poll pending for a few seconds: if the account
  // nonce moved past ours, the send was accepted and this nonce is consumed
  // — keeping it allocated is correct (released nonces are re-offered, and
  // "already known"/"nonce too low" errors both mean it was). If the nonce
  // never moved, the send was genuinely rejected: release it so a later
  // alloc re-offers it — keeping it would strand a nonce gap that stalls
  // every subsequent send until the STUCK_MS recovery.
  let landed = false;
  for (let i = 0; i < 4 && !landed; i++) {
    if (i) await new Promise((r) => setTimeout(r, 2000));
    try {
      const pending = await pc.getTransactionCount({
        address: account.address,
        blockTag: "pending",
      });
      landed = pending > nonce;
    } catch {
      /* a failed read is inconclusive — retry */
    }
  }
  if (landed) {
    console.error(
      `send-alloc: tx accepted despite error (nonce ${nonce} kept):`,
      err instanceof Error ? err.message : err,
    );
    process.exit(2);
  }
  if (allocator) await allocator.release(account.address, nonce);
  console.error(`send-alloc: send rejected (nonce ${nonce} released):`, err);
  process.exit(1);
}
