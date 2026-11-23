/**
 * Account v11 (2026-10-29 final F-20): every version gate in the SDK treats 11 as at least 10. v11 keeps v9's account
 * and factory ABIs (it adds checkFill to the factory), rounds the fee up, carries the LTV ceiling, and deploys through
 * createAndCall like any current version.
 */
import { decodeFunctionData, getAddress, maxUint256 } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi, accountAbiFor, accountAbiV9, accountFactoryAbiFor, accountFactoryAbiV9, liveOrdersAbiFor } from "../src/abis";
import { accountMigrateTx, accountOpenTx, encodeOpen, holderVersion, openVersion, type AccountHolder } from "../src/account";
import { getDeployment, getMarket, poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { feeRoundsUp, tradeFee } from "../src/plan";
import { readMarketSnapshot } from "../src/reads";
import { stubClient } from "./stubClient";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const FACTORY = getAddress("0xfac0000000000000000000000000000000000fac");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");
const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770_000_000_000_000_000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
  vault: false,
};
const d11: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: getAddress("0xc0000000000000000000000000000000000000c0") },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: FACTORY, implementation: ZERO, version: 11 },
  previousAccounts: { factory: ZERO, implementation: ZERO, version: 10 },
  olderAccounts: [],
  vaultRouter: null,
  markets: [market],
};

describe("v11 through every version gate", () => {
  it("picks v9's account and factory ABIs, with checkFill", () => {
    expect(accountAbiFor(11)).toBe(accountAbiV9);
    expect(accountFactoryAbiFor(11)).toBe(accountFactoryAbiV9);
    expect(accountFactoryAbiV9.some((x) => x.type === "function" && x.name === "checkFill")).toBe(true);
    expect(liveOrdersAbiFor(11)).toEqual(liveOrdersAbiFor(10));
  });

  it("rounds the fee up", () => {
    expect(feeRoundsUp(11)).toBe(true);
    expect(tradeFee(1n, 10, feeRoundsUp(11))).toBe(1n);
  });

  it("carries the LTV ceiling and deploys a new account through the factory", () => {
    const a = { equityCollateral: 0n, equityLoan: 10n ** 9n, borrowAssets: 10n ** 9n, minCollateralOut: 1n, minPriceX36: 1n, deadline: 1n, routeIn: 2n * 10n ** 9n - 2_000_000n, maxFeeBps: 10 };
    const leg = { target: ZERO, spender: ZERO, prefund: true, data: "0x" as const };
    expect(() => encodeOpen(11, market, a, 50, leg)).toThrow(/LTV ceiling/);
    const open = encodeOpen(11, market, { ...a, maxLtv: 700_000_000_000_000_000n }, 50, leg);
    expect(decodeFunctionData({ abi: accountAbi, data: open }).functionName).toBe("open");
    const fresh: AccountHolder = { kind: "account", address: ACCOUNT, deployed: false, version: 11 };
    expect(openVersion(d11, fresh, true)).toBe(11);
    const tx = accountOpenTx({ deployment: d11, market, account: fresh }, { ...a, minPriceX36: 1n, deadline: maxUint256, maxLtv: 700_000_000_000_000_000n }, 50);
    expect(tx.to).toBe(FACTORY);
    expect(holderVersion(d11, { kind: "account", address: ACCOUNT, deployed: true, previous: true })).toBe(10);
  });

  it("moves in with the fee cap, and reads a v11 guard's session flags", async () => {
    const move = accountMigrateTx({ deployment: d11, market, account: { kind: "account", address: ACCOUNT, deployed: true, version: 11 } }, ACCOUNT, undefined, undefined, 10);
    expect(decodeFunctionData({ abi: accountAbi, data: move.data }).args).toHaveLength(5);
    const real = getDeployment(46630);
    const d = { ...real, accounts: { ...real.accounts!, version: 11 } };
    const guardOf = { maxAge: [360_000, 0, 93_600, 0], maxPremiumBps: 300, minChunk: 10n ** 8n, poolId: `0x${"11".repeat(32)}`, session: true, pauseProbe: true };
    const snap = await readMarketSnapshot(stubClient({ guardOf }).client, d, getMarket(real, "NVDA"));
    expect(snap.accountVersion).toBe(11);
    expect(snap.guard).toMatchObject({ session: true, pauseProbe: true });
  });
});
