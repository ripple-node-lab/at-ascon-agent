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
// --dry prints the tx shape and exits before any network use — lets the
// ops test suite exercise arg/encoding without a chain.
const dry = process.argv.includes("--dry");
if (!to || (!value && !(token && amount))) {
  console.error(
    "send-alloc: need --to with --value <wei>, or --token/--to/--amount",
  );
  process.exit(1);
}
if (dry) {
  console.log(
    JSON.stringify(
      token
        ? { kind: "erc20", token, to, amount }
        : { kind: "eth", to, value },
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
]);
const txArgs = token
  ? {
      to: token,
      data: encodeFunctionData({
        abi: erc20,
        functionName: "transfer",
        args: [to, BigInt(amount!)],
      }),
    }
  : { to, value: BigInt(value!) };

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
  const msg = err instanceof Error ? err.message : String(err);
  // A DEFINITE pre-send rejection (nonce under-priced, rejected outright) can
  // be safely retried by the caller — release the nonce so a later alloc
  // re-offers it. Anything ambiguous (timeout, connection lost mid-flight)
  // may already be accepted: exiting 2 tells the caller NOT to resend the
  // same amount, and the nonce stays allocated (harmless — the counter is
  // monotonic and only released nonces are re-offered).
  const definite = /nonce too low|already known|replacement transaction|revert|rejected|denied|insufficient/i.test(
    msg,
  );
  if (definite) {
    if (allocator) await allocator.release(account.address, nonce);
    console.error(`send-alloc: send rejected (nonce ${nonce} released):`, err);
    process.exit(1);
  }
  console.error(
    `send-alloc: ambiguous send failure — tx MAY have been accepted (nonce ${nonce} kept):`,
    err,
  );
  process.exit(2);
}
