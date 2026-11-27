// Dependent two-leg quote batching for the flash ladder.
//
// The runtime below is solc 0.8.20 / optimizer 200 / evm paris output for this exact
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
  "0x608060405234801561001057600080fd5b506004361061002b5760003560e01c806377fbcd3b14610030575b600080fd5b61004361003e36600461039d565b61005b565b6040516100529392919061044d565b60405180910390f35b60608080838067ffffffffffffffff811115610079576100796104bb565b6040519080825280602002602001820160405280156100a2578160200160208202803683370190505b5093508067ffffffffffffffff8111156100be576100be6104bb565b6040519080825280602002602001820160405280156100e7578160200160208202803683370190505b5092508067ffffffffffffffff811115610103576101036104bb565b60405190808252806020026020018201604052801561012c578160200160208202803683370190505b50915060005b81811015610394573687878381811061014d5761014d6104d1565b905060200281019061015f91906104e7565b90506000806101716020840184610507565b6001600160a01b03166101876020850185610537565b604051610195929190610585565b6000604051808303816000865af19150503d80600081146101d2576040519150601f19603f3d011682016040523d82523d6000602084013e6101d7565b606091505b50915091508115806101ea575060208151105b156101f757505050610384565b60006020820151905080888681518110610213576102136104d1565b6020908102919091010152600061271061023160a0870135826105ab565b61023b90846105c4565b61024591906105db565b905060006102566060870187610537565b8080601f016020809104026020016040519081016040528093929190818152602001838380828437600092018290525060808b013580860160200188905294955092508291506102ae905060608a0160408b01610507565b6001600160a01b0316846040516102c591906105fd565b6000604051808303816000865af19150503d8060008114610302576040519150601f19603f3d011682016040523d82523d6000602084013e610307565b606091505b509150915081158061031a575060208151105b1561032d57505050505050505050610384565b600060208201519050808d8c81518110610349576103496104d1565b60200260200101818152505060018f8c81518110610369576103696104d1565b91151560209283029190910190910152505050505050505050505b61038d8161062c565b9050610132565b50509250925092565b600080602083850312156103b057600080fd5b823567ffffffffffffffff808211156103c857600080fd5b818501915085601f8301126103dc57600080fd5b8135818111156103eb57600080fd5b8660208260051b850101111561040057600080fd5b60209290920196919550909350505050565b600081518084526020808501945080840160005b8381101561044257815187529582019590820190600101610426565b509495945050505050565b606080825284519082018190526000906020906080840190828801845b8281101561048857815115158452928401929084019060010161046a565b5050508381038285015261049c8187610412565b91505082810360408401526104b18185610412565b9695505050505050565b634e487b7160e01b600052604160045260246000fd5b634e487b7160e01b600052603260045260246000fd5b6000823560be198336030181126104fd57600080fd5b9190910192915050565b60006020828403121561051957600080fd5b81356001600160a01b038116811461053057600080fd5b9392505050565b6000808335601e1984360301811261054e57600080fd5b83018035915067ffffffffffffffff82111561056957600080fd5b60200191503681900382131561057e57600080fd5b9250929050565b8183823760009101908152919050565b634e487b7160e01b600052601160045260246000fd5b818103818111156105be576105be610595565b92915050565b80820281158282048414176105be576105be610595565b6000826105f857634e487b7160e01b600052601260045260246000fd5b500490565b6000825160005b8181101561061e5760208186018101518583015201610604565b506000920191825250919050565b60006001820161063e5761063e610595565b506001019056fea2646970667358221220aba852a5f3e8e15f265e907c844acadecdf1d005ef5b8664c6e3514d64be02f864736f6c63430008140033" as Hex;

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
