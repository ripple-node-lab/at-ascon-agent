// Dependent two-leg quote batching for the flash ladder.
//
// The runtime below is solc 0.8.20 / optimizer 200 output for this exact
// aggregator source, injected through the same state-override pattern as
// eval-batch.ts:
//
// // SPDX-License-Identifier: MIT
// pragma solidity 0.8.20;
//
// contract FlashQuoteBatch {
//     struct Chain {
//         address buyTarget;
//         bytes buyData;
//         address sellTarget;
//         bytes sellData;
//         uint256 sellAmountOffset;
//         uint256 slippageBps;
//     }
//
//     function run(Chain[] calldata chains)
//         external
//         returns (
//             bool[] memory oks,
//             uint256[] memory baseOuts,
//             uint256[] memory usdcOuts
//         )
//     {
//         uint256 n = chains.length;
//         oks = new bool[](n);
//         baseOuts = new uint256[](n);
//         usdcOuts = new uint256[](n);
//         for (uint256 i = 0; i < n; ++i) {
//             Chain calldata c = chains[i];
//             (bool buyOk, bytes memory buyRet) = c.buyTarget.call(c.buyData);
//             if (!buyOk || buyRet.length < 32) continue;
//             uint256 baseOut;
//             assembly {
//                 baseOut := mload(add(buyRet, 32))
//             }
//             baseOuts[i] = baseOut;
//             uint256 sellIn = (baseOut * (10_000 - c.slippageBps)) / 10_000;
//             bytes memory sellData = c.sellData;
//             uint256 offset = c.sellAmountOffset;
//             assembly {
//                 mstore(add(add(sellData, 32), offset), sellIn)
//             }
//             (bool sellOk, bytes memory sellRet) = c.sellTarget.call(sellData);
//             if (!sellOk || sellRet.length < 32) continue;
//             uint256 usdcOut;
//             assembly {
//                 usdcOut := mload(add(sellRet, 32))
//             }
//             usdcOuts[i] = usdcOut;
//             oks[i] = true;
//         }
//     }
// }
//
// Collapsing buy->dependent-sell into one eth_call removes one gateway round
// trip per ladder block. The venue calldata is still built by quoteSpec in
// executor-runner.ts; only the amount word of the sell calldata is overwritten
// inside the temporary contract. Every sub-call sees the same block state.
import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import type { ReadOutcome } from "./eval-lanes.js";

export const FLASH_QUOTE_BATCH_ADDR =
  "0x0000000000000000000000000000000000f1a5c1" as Address;

export const FLASH_QUOTE_BATCH_RUNTIME =
  "0x608060405234801561000f575f80fd5b5060043610610029575f3560e01c806377fbcd3b1461002d575b5f80fd5b61004061003b36600461038b565b610058565b60405161004f93929190610433565b60405180910390f35b60608080838067ffffffffffffffff811115610076576100766104a0565b60405190808252806020026020018201604052801561009f578160200160208202803683370190505b5093508067ffffffffffffffff8111156100bb576100bb6104a0565b6040519080825280602002602001820160405280156100e4578160200160208202803683370190505b5092508067ffffffffffffffff811115610100576101006104a0565b604051908082528060200260200182016040528015610129578160200160208202803683370190505b5091505f5b818110156103825736878783818110610149576101496104b4565b905060200281019061015b91906104c8565b90505f8061016c60208401846104e6565b6001600160a01b03166101826020850185610513565b60405161019092919061055d565b5f604051808303815f865af19150503d805f81146101c9576040519150601f19603f3d011682016040523d82523d5f602084013e6101ce565b606091505b50915091508115806101e1575060208151105b156101ee57505050610372565b5f6020820151905080888681518110610209576102096104b4565b60209081029190910101525f61271061022660a087013582610580565b6102309084610599565b61023a91906105b0565b90505f61024a6060870187610513565b8080601f0160208091040260200160405190810160405280939291908181526020018383808284375f92018290525060808b013580860160200188905294955092508291506102a1905060608a0160408b016104e6565b6001600160a01b0316846040516102b891906105cf565b5f604051808303815f865af19150503d805f81146102f1576040519150601f19603f3d011682016040523d82523d5f602084013e6102f6565b606091505b5091509150811580610309575060208151105b1561031c57505050505050505050610372565b5f60208201519050808d8c81518110610337576103376104b4565b60200260200101818152505060018f8c81518110610357576103576104b4565b91151560209283029190910190910152505050505050505050505b61037b816105fb565b905061012e565b50509250925092565b5f806020838503121561039c575f80fd5b823567ffffffffffffffff808211156103b3575f80fd5b818501915085601f8301126103c6575f80fd5b8135818111156103d4575f80fd5b8660208260051b85010111156103e8575f80fd5b60209290920196919550909350505050565b5f8151808452602080850194508084015f5b838110156104285781518752958201959082019060010161040c565b509495945050505050565b606080825284519082018190525f906020906080840190828801845b8281101561046d57815115158452928401929084019060010161044f565b5050508381038285015261048181876103fa565b915050828103604084015261049681856103fa565b9695505050505050565b634e487b7160e01b5f52604160045260245ffd5b634e487b7160e01b5f52603260045260245ffd5b5f823560be198336030181126104dc575f80fd5b9190910192915050565b5f602082840312156104f6575f80fd5b81356001600160a01b038116811461050c575f80fd5b9392505050565b5f808335601e19843603018112610528575f80fd5b83018035915067ffffffffffffffff821115610542575f80fd5b602001915036819003821315610556575f80fd5b9250929050565b818382375f9101908152919050565b634e487b7160e01b5f52601160045260245ffd5b818103818111156105935761059361056c565b92915050565b80820281158282048414176105935761059361056c565b5f826105ca57634e487b7160e01b5f52601260045260245ffd5b500490565b5f82515f5b818110156105ee57602081860181015185830152016105d4565b505f920191825250919050565b5f6001820161060c5761060c61056c565b506001019056fea2646970667358221220370bdb4ba01304c2c7f04511d44d7e447c466fff17f4d1de04b6d8c1795e8ee564736f6c63430008140033" as Hex;

const flashQuoteBatchAbi = parseAbi([
  "function run((address buyTarget, bytes buyData, address sellTarget, bytes sellData, uint256 sellAmountOffset, uint256 slippageBps)[] chains) returns (bool[] oks, uint256[] baseOuts, uint256[] usdcOuts)",
]);

export interface FlashQuoteChain {
  buyTarget: Address;
  buyData: Hex;
  sellTarget: Address;
  sellData: Hex;
  sellAmountOffset: bigint;
}

export interface FlashQuoteResult {
  baseOut: bigint;
  usdcOut: bigint;
}

export interface FlashQuoteBatchCaller {
  call(args: {
    to: Address;
    data: Hex;
    stateOverride?: { address: Address; code: Hex }[];
    blockNumber?: bigint;
  }): Promise<{ data?: Hex | undefined }>;
}

export async function runFlashQuoteBatch(
  pc: FlashQuoteBatchCaller,
  chains: readonly FlashQuoteChain[],
  slippageBps: bigint,
  blockNumber?: bigint,
): Promise<ReadOutcome<FlashQuoteResult>[]> {
  if (chains.length === 0) return [];
  try {
    const res = await pc.call({
      to: FLASH_QUOTE_BATCH_ADDR,
      data: encodeFunctionData({
        abi: flashQuoteBatchAbi,
        functionName: "run",
        args: [
          chains.map((c) => ({
            buyTarget: c.buyTarget,
            buyData: c.buyData,
            sellTarget: c.sellTarget,
            sellData: c.sellData,
            sellAmountOffset: c.sellAmountOffset,
            slippageBps,
          })),
        ],
      }),
      stateOverride: [
        { address: FLASH_QUOTE_BATCH_ADDR, code: FLASH_QUOTE_BATCH_RUNTIME },
      ],
      blockNumber,
    });
    const [oks, baseOuts, usdcOuts] = decodeFunctionResult({
      abi: flashQuoteBatchAbi,
      functionName: "run",
      data: res.data ?? "0x",
    }) as unknown as [readonly boolean[], readonly bigint[], readonly bigint[]];
    if (
      oks.length !== chains.length ||
      baseOuts.length !== chains.length ||
      usdcOuts.length !== chains.length
    ) {
      const err = new Error("flash quote batch length mismatch");
      return chains.map(() => ({ ok: false as const, err }));
    }
    return chains.map((_, i) =>
      oks[i]
        ? {
            ok: true as const,
            value: { baseOut: baseOuts[i], usdcOut: usdcOuts[i] },
          }
        : {
            ok: false as const,
            err: new Error("flash quote chain reverted"),
          },
    );
  } catch (err) {
    return chains.map(() => ({ ok: false as const, err }));
  }
}
