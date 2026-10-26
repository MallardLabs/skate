/**
 * Exits that need no sale through the account (B:I-11, B:M-2). A frozen account (the issuer froze its USDG) can't
 * pull or receive USDG, but anyone may repay its Morpho debt directly, and a withdraw-only repay then sends the
 * collateral to the owner. When a sale is refused (the oracle frozen far above the market), the owner can take out
 * collateral that keeps the position under a target LTV, sell it from the wallet, and repay.
 */
import { decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbiV8, morphoAbi, tokenAbi } from "../src/abis";
import { accountRepayTx, accountWithdrawTx, frozenAccountExitTxs } from "../src/account";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";
import { collateralValue, toSharesDown, WAD } from "../src/math";
import { planWithdraw, tradeFee } from "../src/plan";
import { usdToOraclePrice } from "../src/position";
import type { MarketSnapshot } from "../src/reads";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const MORPHO = getAddress("0xb0b0000000000000000000000000000000000b0b");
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
const deployment = {
  morpho: MORPHO,
  uniswap: { universalRouter: ZERO },
  accounts: { factory: ZERO, implementation: ZERO, version: 8 },
  previousAccounts: null,
} as unknown as SkateDeployment;
const P = usdToOraclePrice(market, 178);
const state = { totalSupplyAssets: 10n ** 13n, totalSupplyShares: 10n ** 19n, totalBorrowAssets: 3_600n * 10n ** 6n, totalBorrowShares: 3_600n * 10n ** 12n, lastUpdate: 0n, fee: 0n };
const snap = { market, state, oraclePrice: P, tradeFeeBps: 10, accountVersion: 8 } as unknown as MarketSnapshot;
const debt = 3_600n * 10n ** 6n;
const position = { collateral: 30n * 10n ** 18n, debt, borrowShares: toSharesDown(debt, state.totalBorrowAssets, state.totalBorrowShares) };
const ctx = { deployment, market, account: { kind: "account", address: ACCOUNT, deployed: true } as const };
const repayArgs = (data: Hex) => decodeFunctionData({ abi: accountAbiV8, data }).args![0] as { pull: bigint; repayShares: bigint; withdrawCollateral: bigint };

describe("withdrawing under a target LTV", () => {
  it("takes the most collateral that keeps the position at or under the target", () => {
    const target = 700_000_000_000_000_000n;
    const plan = planWithdraw({ snap, position, targetLtv: target, tradeFeeBps: 10 });
    const w = plan.args.withdrawCollateral;
    const ltvAfter = (x: bigint) => (debt * 10_005n * WAD) / 10_000n / collateralValue(position.collateral - x, P);
    expect(w).toBeGreaterThan(0n);
    expect(ltvAfter(w)).toBeLessThanOrEqual(target);
    expect(ltvAfter(w + 10n ** 12n)).toBeGreaterThan(target);
    expect(plan.args.pull).toBe(0n);
    expect(plan.args.repayShares).toBe(0n);
    expect(plan.returned).toBe(w - tradeFee(w, 10));
    expect(plan.preview.metrics.ltv).toBeLessThanOrEqual(0.7);
    expect(repayArgs(accountRepayTx(ctx, plan.args).data).withdrawCollateral).toBe(w);
  });

  it("takes nothing when the position is already past the target, and refuses a target at or past the LLTV", () => {
    expect(() => planWithdraw({ snap, position, targetLtv: 400_000_000_000_000_000n })).toThrow(/Nothing to withdraw/);
    expect(() => planWithdraw({ snap, position, targetLtv: market.params.lltv })).toThrow(/target LTV/);
  });

  it("keeps the position clear of the trim line", () => {
    // NVDA trims from 74% (LLTV 77%): a round that lands in the band gets trimmed for a 1-2% fee within a minute.
    const trims = { address: ZERO, preLltv: 740_000_000_000_000_000n, preLCF1: 0n, preLCF2: 0n, preLIF1: 0n, preLIF2: 0n };
    const trimmed = { ...snap, trims } as MarketSnapshot;
    expect(() => planWithdraw({ snap: trimmed, position, targetLtv: 750_000_000_000_000_000n })).toThrow(/trim/);
    expect(() => planWithdraw({ snap: trimmed, position, targetLtv: 735_000_000_000_000_000n })).toThrow(/trim/);
    const plan = planWithdraw({ snap: trimmed, position, targetLtv: 734_000_000_000_000_000n });
    expect(plan.preview.metrics.ltv).toBeLessThanOrEqual(0.734);
    // Trims that couldn't be read could start anywhere up to the LLTV.
    const unknown = { ...snap, trims: null, trimsUnknown: true } as MarketSnapshot;
    expect(() => planWithdraw({ snap: unknown, position, targetLtv: 700_000_000_000_000_000n })).toThrow(/trims/);
    // With no debt there's nothing to trim.
    const free = planWithdraw({ snap: unknown, position: { collateral: 5n, debt: 0n, borrowShares: 0n }, targetLtv: 700_000_000_000_000_000n });
    expect(free.args.withdrawCollateral).toBe(maxUint256);
  });

  it("takes everything once there's no debt", () => {
    const plan = planWithdraw({ snap, position: { collateral: 5n, debt: 0n, borrowShares: 0n }, targetLtv: 500_000_000_000_000_000n });
    expect(plan.args.withdrawCollateral).toBe(maxUint256);
    expect(plan.closes).toBe(true);
  });
});

describe("a frozen account's exit", () => {
  it("withdraws with no repay and no pull", () => {
    const p = repayArgs(accountWithdrawTx(ctx, maxUint256).data);
    expect(p).toMatchObject({ pull: 0n, repayShares: 0n, withdrawCollateral: maxUint256 });
  });

  it("repays on Morpho for the account from the wallet, then takes the collateral back", () => {
    const [approve, repay, withdraw] = frozenAccountExitTxs(ctx, snap, position);
    expect(approve!.to).toBe(USDG);
    const a = decodeFunctionData({ abi: tokenAbi, data: approve!.data });
    expect(a.functionName).toBe("approve");
    expect(a.args).toEqual([MORPHO, (debt * 10_005n + 9_999n) / 10_000n]);
    expect(repay!.to).toBe(MORPHO);
    const r = decodeFunctionData({ abi: morphoAbi, data: repay!.data });
    expect(r.functionName).toBe("repay");
    expect(r.args!.slice(1)).toEqual([0n, position.borrowShares, ACCOUNT, "0x"]);
    expect(withdraw!.to).toBe(ACCOUNT);
    expect(repayArgs(withdraw!.data)).toMatchObject({ pull: 0n, repayShares: 0n, withdrawCollateral: maxUint256 });
  });
});
