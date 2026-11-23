/**
 * A v12 world for the web's tests: the bundled Robinhood testnet deployment with its accounts at v12 and two more
 * NVDA/USDG markets beside NVDA's 77% one, as mainnet has them: Galaxy's at 62.5% and Thesis's at 38.5% (same NVDA,
 * oracle and pool). In memory only; nothing is read.
 *
 * The bundled file already has v12 and both markets since the release; the kit uses its entries as they are and only
 * fills in what an older file lacks, so a market is never listed twice.
 */
import { deployments, getMarket, predictAccount, type AccountHolder, type SkateDeployment, type SkateMarket } from "@skate/sdk";
import { getAddress, type Hex } from "viem";

const base: SkateDeployment = deployments[46630]!;
const nvda = getMarket(base, "NVDA");
const has = (key: string) => base.markets.some((m) => m.key === key);

const curated = (key: string, curator: string, lltv: bigint, id: Hex): SkateMarket =>
  has(key)
    ? getMarket(base, key)
    : {
        ...nvda,
        key,
        curator,
        id,
        params: { ...nvda.params, lltv },
        // No trim contract of skate9's on a curator's market here.
        preLiquidation: null,
      };

export const galaxy = curated("NVDA-galaxy", "Galaxy", 625n * 10n ** 15n, "0xf5ff7d546af5e72f3912d2aa723088fd0bf66fddc158714995637714d9db6e4c");
export const thesis = curated("NVDA-thesis", "Thesis", 385n * 10n ** 15n, "0xaa5c15428a5532e10f6ef598ff1bfcaffe41f3c3b37247399adb35a1cb5702e2");

const atV12 = (base.accounts?.version ?? 0) >= 12;

/** The deployment at account v12 or later, with Galaxy's and Thesis's NVDA markets. */
export const dV12: SkateDeployment = {
  ...base,
  markets: [...base.markets, ...[galaxy, thesis].filter((m) => !base.markets.includes(m))],
  ...(!atV12 && {
    accounts: {
      factory: getAddress("0x00000000000000000000000000000000000f0012"),
      implementation: getAddress("0x00000000000000000000000000000000000a0012"),
      version: 12,
      moves: getAddress("0x00000000000000000000000000000000000b0012"),
    },
    previousAccounts: { ...base.accounts! },
  }),
};

export const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
/** The owner's current account (v12 or later), deployed. */
export const accountV12: AccountHolder = { kind: "account", address: predictAccount(dV12.accounts!, owner), deployed: true, version: dV12.accounts!.version };
/** The owner's account on the version before (v11), deployed. */
export const accountV11: AccountHolder = {
  kind: "account",
  address: predictAccount(dV12.previousAccounts!, owner),
  deployed: true,
  previous: true,
  version: dV12.previousAccounts!.version,
};
