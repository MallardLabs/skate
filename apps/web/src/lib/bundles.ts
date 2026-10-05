import { generalAdapter1Abi, type Call, type SkateMarket, type SkateDeployment } from "@skate/sdk";
import { encodeFunctionData, type Address, type Hex } from "viem";

const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;
const call = (to: Address, data: Hex): Call => ({ to, data, value: 0n, skipRevert: false, callbackHash: ZERO_HASH });

/**
 * Plain collateral top-up (no borrow, no swap): pull the asset into GeneralAdapter1 and supply it on the user's behalf.
 * Lowers leverage. Supplying collateral for someone doesn't need Morpho authorization, only the ERC-20 approval.
 */
export function buildSupplyCollateralBundle(d: SkateDeployment, m: SkateMarket, user: Address, amount: bigint): Call[] {
  return [
    call(
      d.generalAdapter1,
      encodeFunctionData({
        abi: generalAdapter1Abi,
        functionName: "erc20TransferFrom",
        args: [m.collateral.address, d.generalAdapter1, amount],
      }),
    ),
    call(
      d.generalAdapter1,
      encodeFunctionData({
        abi: generalAdapter1Abi,
        functionName: "morphoSupplyCollateral",
        args: [m.params, amount, user, "0x"],
      }),
    ),
  ];
}
