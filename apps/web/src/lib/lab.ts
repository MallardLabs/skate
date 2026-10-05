import { robinhoodTestnet, type SkateDeployment } from "@skate/sdk";
import type { Address, Hex } from "viem";
import labJson from "../../../../contracts/deployments/46630.lab.json?raw";

/**
 * Dev-only: the isolated LAB liquidation-lab market (contracts/script/DeployLiquidationLab.s.sol), merged into the
 * testnet deployment so a position can be opened in the browser and then pushed into liquidation from the CLI
 * (`pnpm --filter @skate/sdk lab:price`). Only reached when ENABLE_LAB, which production builds compile to false.
 */
export function withLab(deployments: Record<number, SkateDeployment>): Record<number, SkateDeployment> {
  const base = deployments[robinhoodTestnet.id];
  if (!base) return deployments;
  // lltv is a uint256 and wider than a double; quote big integers before parsing.
  const lab = JSON.parse(labJson.replace(/:\s*(\d{16,})/g, ': "$1"'));
  const loan = base.markets[0]!.loan;
  const market = {
    symbol: lab.symbol as string,
    id: lab.id as Hex,
    params: {
      loanToken: base.usdg,
      collateralToken: lab.collateralToken as Address,
      oracle: lab.oracle as Address,
      irm: base.irm,
      lltv: BigInt(lab.lltv),
    },
    collateral: {
      address: lab.collateralToken as Address,
      symbol: lab.symbol as string,
      decimals: Number(lab.collateralDecimals),
      feed: lab.feed as Address,
    },
    loan,
  };
  return { ...deployments, [base.chainId]: { ...base, markets: [...base.markets, market] } };
}
