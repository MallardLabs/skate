/**
 * skate9 accounts: the offline account address, the transactions the app sends through an account, and the fee math
 * that must match SkateAccount on-chain.
 */
import { decodeFunctionData, getAddress, maxUint256, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { accountAbi, accountFactoryAbi } from "../src/abis";
import {
  accountOpenTx,
  accountReduceTx,
  accountRepayTx,
  borrowSharePrice,
  effectiveBorrowRate,
  feeOwed,
  predictAccount,
  type AccountHolder,
} from "../src/account";
import { poolKeyFor, type SkateDeployment, type SkateMarket } from "../src/deployments";

const USDG = getAddress("0x5000000000000000000000000000000000000005");
const NVDA = getAddress("0x0100000000000000000000000000000000000001");
const ROUTER = getAddress("0xc0000000000000000000000000000000000000c0");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const FACTORY = getAddress("0x35B185994F5Eb7892E8dd8f30C863bA21691f2f5");
const IMPLEMENTATION = getAddress("0xfCd293B135D41DC1aEC3144b580F4d597f2Fd8f3");
const ACCOUNT = getAddress("0xacc0000000000000000000000000000000000acc");

const market: SkateMarket = {
  symbol: "NVDA",
  id: `0x${"11".repeat(32)}`,
  params: { loanToken: USDG, collateralToken: NVDA, oracle: ZERO, irm: ZERO, lltv: 770000000000000000n },
  collateral: { address: NVDA, symbol: "NVDA", decimals: 18, feed: ZERO },
  loan: { address: USDG, symbol: "USDG", decimals: 6, feed: ZERO },
  pool: poolKeyFor(NVDA, USDG, 500, 10, ZERO),
};

const deployment: SkateDeployment = {
  chainId: 46630,
  deployedAtBlock: 1,
  morpho: ZERO,
  irm: ZERO,
  bundler3: ZERO,
  generalAdapter1: ZERO,
  uniswap: { poolManager: ZERO, v4Quoter: ZERO, universalRouter: ROUTER },
  marketMaker: null,
  usdg: USDG,
  accounts: { factory: FACTORY, implementation: IMPLEMENTATION },
  previousAccounts: null,
  markets: [market],
};

const deployed: AccountHolder = { kind: "account", address: ACCOUNT, deployed: true };
const fresh: AccountHolder = { kind: "account", address: ACCOUNT, deployed: false };

const openArgs = {
  equityCollateral: 0n,
  equityLoan: 1_000_000_000n,
  borrowAssets: 2_000_000_000n,
  minCollateralOut: 13n * 10n ** 18n,
  minPriceX36: 1n,
  deadline: 1_790_000_600n,
};

describe("account address", () => {
  it("matches the testnet factory's accountOf", () => {
    // cast call <factory> "accountOf(address)" 0x48b8…cF7 on Robinhood Chain testnet.
    const owner = getAddress("0x48b8dEC6329b6514a56BF98aC2188602D4709cF7");
    expect(predictAccount(deployment.accounts!, owner)).toBe(getAddress("0xAAF13d82D1a17470916802985E37Fb27D1C9c478"));
  });
});

describe("account transactions", () => {
  const open = (data: Hex) => decodeFunctionData({ abi: accountAbi, data });

  it("calls a deployed account directly, with the plan's limit as the oracle tolerance", () => {
    const tx = accountOpenTx({ deployment, market, account: deployed }, openArgs, 179.4);
    expect(tx.to).toBe(ACCOUNT);
    const { functionName, args } = open(tx.data);
    expect(functionName).toBe("open");
    const p = args![0] as { depositLoan: bigint; borrowAssets: bigint; maxOracleDeviationBps: number; swap: { target: string; prefund: boolean } };
    expect(p.depositLoan).toBe(openArgs.equityLoan);
    expect(p.borrowAssets).toBe(openArgs.borrowAssets);
    expect(p.maxOracleDeviationBps).toBe(180);
    // The market's own pool, paid up front, paying the account.
    expect(p.swap.target).toBe(ROUTER);
    expect(p.swap.prefund).toBe(true);
  });

  it("deploys the account in the same transaction on the first trade", () => {
    const tx = accountOpenTx({ deployment, market, account: fresh }, openArgs, 180);
    expect(tx.to).toBe(FACTORY);
    const outer = decodeFunctionData({ abi: accountFactoryAbi, data: tx.data });
    expect(outer.functionName).toBe("createAndCall");
    expect(open(outer.args![0] as Hex).functionName).toBe("open");
  });

  it("burns every share on a close, whatever the plan read", () => {
    const close = accountReduceTx(
      { deployment, market, account: deployed },
      { repayShares: 123n, collateralToSell: 10n ** 18n, minLoanOut: 2_000_000_000n, minPriceX36: 1n, deadline: 1n, withdrawRest: true },
      180,
    );
    const p = open(close.data).args![0] as { repayShares: bigint; withdrawRest: boolean };
    expect(p.repayShares).toBe(maxUint256);
    expect(p.withdrawRest).toBe(true);

    const partial = accountReduceTx(
      { deployment, market, account: deployed },
      { repayShares: 123n, collateralToSell: 10n ** 18n, minLoanOut: 2_000_000_000n, minPriceX36: 1n, deadline: 1n, withdrawRest: false },
      180,
    );
    expect((open(partial.data).args![0] as { repayShares: bigint }).repayShares).toBe(123n);
  });

  it("repays from the wallet with no swap", () => {
    const tx = accountRepayTx({ deployment, market, account: deployed }, { pull: 5n, repayShares: maxUint256, withdrawCollateral: maxUint256 });
    const { functionName, args } = open(tx.data);
    expect(functionName).toBe("repay");
    expect((args![0] as { pull: bigint }).pull).toBe(5n);
  });

  it("refuses a tolerance outside 0 to 100%", () => {
    expect(() => accountOpenTx({ deployment, market, account: deployed }, openArgs, 10_001)).toThrow(/tolerance/);
  });
});

describe("skate9 fee", () => {
  const state = { totalBorrowAssets: 1_000_000n * 10n ** 6n, totalBorrowShares: 1_000_000n * 10n ** 12n };

  it("is the fee share of the interest since the checkpoint, plus anything pending", () => {
    const before = borrowSharePrice(state);
    // 1% interest on the whole market since the checkpoint.
    const after = { ...state, totalBorrowAssets: (state.totalBorrowAssets * 101n) / 100n };
    const shares = 10_000n * 10n ** 12n; // a $10,000 position
    const owed = feeOwed({ state: after as never, skateFeeBps: 1_000 }, shares, { pendingFee: 7n, feeCheckpoint: before });
    // $100 of interest, 10% of it, plus the 7 units already pending.
    expect(Number(owed - 7n) / 1e6).toBeCloseTo(10, 3);
  });

  it("owes only what's pending before the first checkpoint", () => {
    expect(feeOwed({ state: state as never, skateFeeBps: 1_000 }, 10n ** 18n, { pendingFee: 3n, feeCheckpoint: 0n })).toBe(3n);
  });

  it("puts the share on top of the borrow rate", () => {
    expect(effectiveBorrowRate(0.063, 1_000)).toBeCloseTo(0.0693, 6);
    expect(effectiveBorrowRate(0.042, 100)).toBeCloseTo(0.04242, 6);
  });
});
