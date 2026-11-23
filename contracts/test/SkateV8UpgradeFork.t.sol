// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IMorpho, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateSystem} from "../script/SkateSystem.sol";
import {SkateAccount, Swap, SignedAuthorization} from "../src/SkateAccount.sol";
import {SkateAccountCore} from "../src/SkateAccountCore.sol";
import {SkateAccountMoves} from "../src/SkateAccountMoves.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";
import {SkateBundles} from "./SkateBundles.sol";

/// @notice v8 against the live testnet deployment, on a fork, deployed the way the v8 release does it: a new vault
/// router swapped in on the current factory (script/DeployVaultRouter.s.sol), then script/DeployAccounts.s.sol with
/// REDEPLOY and RETIRE_PREVIOUS: users move from the current `accountFactory` (v7.1, where the demo wallet's positions
/// are), which is retired, trim contracts are reused, and the new factory is v7.1's successor. Once v7.1's successor
/// delay has passed, the demo wallet's live positions move into its v8 account free of charge, each in its own later
/// transaction (interest accrues in between, as it does for real); its spUSDG loop then closes with the whole balance
/// through the new vault router; and a new account opens and closes against the live feeds, pools, price guard and
/// pool check, paying skate9's trade fee.
/// @dev Skipped unless RH_TESTNET_RPC_URL is set: RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test
contract SkateV8UpgradeForkTest is Test, SkateSystem {
    using MorphoBalancesLib for IMorpho;

    /// @dev The demo-day wallet, which holds positions in its v7.1 account.
    address internal constant DEMO = 0x3E46C71047cBF23143F03FE2fEDEB6633015A713;

    Deployment internal d;
    SkateAccountFactory internal v71;

    function setUp() public {
        string memory rpc = vm.envOr("RH_TESTNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        string memory json = vm.readFile("deployments/46630.json");
        Deployment memory dep = loadDeployment(json);
        dep.markets = loadMarkets(json, dep);
        SkateAccountFactory old = dep.accountFactory;
        address deployer = old.owner();

        vm.startPrank(deployer);
        // DeployVaultRouter: the new router (whole-balance closes) replaces the old one on the current factory.
        SkateVaultRouter oldRouter = dep.vaultRouter;
        dep.vaultRouter = new SkateVaultRouter();
        old.setRouter(address(dep.vaultRouter), true);
        if (address(oldRouter) != address(0)) old.setRouter(address(oldRouter), false);
        // DeployAccounts with REDEPLOY and RETIRE_PREVIOUS.
        dep.previousAccountFactory = old;
        replacedAccountFactory = old;
        deployAccountFactory(
            dep, deployer, deployer, vm.parseJsonAddress(json, ".keeper"), old.PRE_LIQUIDATION_FACTORY()
        );
        dep.accountFactory.setPredecessor(address(old), true);
        old.setSuccessor(address(dep.accountFactory));
        for (uint256 i; i < dep.markets.length; ++i) {
            old.setMarket(dep.markets[i].params, false, 0);
        }
        vm.stopPrank();
        v71 = old;
        _store(dep);
    }

    function test_fork_v71PositionsMoveToV8Free() public {
        address next = _moveAll();
        assertGt(_held(next), 0, "the v8 account holds the positions");
    }

    function test_fork_vaultLoopClosesWithTheWholeBalance() public {
        address acct = _moveAll();
        MarketDeployment memory m = _market("spUSDG");
        Position memory held = d.morpho.position(m.id, acct);
        if (held.collateral == 0) {
            emit log("demo wallet has no spUSDG loop: nothing to close");
            return;
        }
        // Signed for every share, whatever lands first: the account sells all it holds (max) and the router redeems
        // all it was paid (max), so a trim in between can't make the close revert.
        uint256 debt = d.morpho.expectedBorrowAssets(m.params, acct);
        uint256 u0 = IERC20(address(d.usdg)).balanceOf(DEMO);
        vm.prank(DEMO);
        SkateAccount(acct)
            .reduce(
                SkateAccount.ReduceParams({
                    market: m.params,
                    repayShares: type(uint256).max,
                    collateralToSell: type(uint256).max,
                    minLoanOut: debt,
                    maxOracleDeviationBps: 100,
                    withdrawRest: false,
                    deadline: block.timestamp + 600,
                    swap: Swap({
                        target: address(d.vaultRouter),
                        spender: address(0),
                        prefund: true,
                        data: abi.encodeCall(
                            SkateVaultRouter.redeem, (IERC4626(m.params.collateralToken), acct, type(uint256).max, debt)
                        )
                    })
                })
            );
        assertEq(d.morpho.position(m.id, acct).collateral, 0, "closed");
        assertEq(d.morpho.position(m.id, acct).borrowShares, 0);
        assertGt(IERC20(address(d.usdg)).balanceOf(DEMO), u0, "the equity came back in USDG");
        assertEq(IERC20(address(d.usdg)).balanceOf(address(d.vaultRouter)), 0, "the router keeps nothing");
        assertEq(IERC20(m.params.collateralToken).balanceOf(address(d.vaultRouter)), 0);
    }

    function test_fork_v8OpenAndCloseChargeTheFee() public {
        MarketDeployment memory m = _market("NVDA");
        SkateAccountFactory v8 = d.accountFactory;
        // The new factory's fees, like every increase, apply FEE_DELAY after they're set (v9).
        vm.warp(block.timestamp + v8.FEE_DELAY());
        address acct = v8.accountOf(DEMO);
        address recipient = v8.feeRecipient();
        uint256 feeBps = v8.feeBps(m.id);
        assertEq(feeBps, LONG_FEE_BPS);
        IERC20 usdg = IERC20(address(d.usdg));
        IERC20 nvda = IERC20(address(m.token));

        // Open: the fee is its share of the borrow, paid in USDG in the same transaction.
        uint256 u0 = usdg.balanceOf(recipient);
        uint256 borrow = _open(v8, m);
        assertEq(usdg.balanceOf(recipient) - u0, (borrow * feeBps + 9_999) / 10_000, "open pays its fee");
        assertGt((borrow * feeBps + 9_999) / 10_000, 0);
        assertEq(usdg.balanceOf(acct), 0);

        // Close with a sale: the fee on its proceeds in USDG, and on the NVDA kept, in NVDA.
        uint256 debt = d.morpho.expectedBorrowAssets(m.params, acct);
        uint256 sell = debt * 1e36 / IOracle(m.oracle).price() * 104 / 100;
        u0 = usdg.balanceOf(recipient);
        uint256 n0 = nvda.balanceOf(recipient);
        uint256 du0 = usdg.balanceOf(DEMO);
        uint256 dn0 = nvda.balanceOf(DEMO);
        uint256 c0 = d.morpho.position(m.id, acct).collateral;
        vm.prank(DEMO);
        uint256 repaid = SkateAccount(acct)
            .reduce(
                SkateAccount.ReduceParams({
                    market: m.params,
                    repayShares: type(uint256).max,
                    collateralToSell: sell,
                    minLoanOut: debt + 1,
                    maxOracleDeviationBps: 500,
                    withdrawRest: true,
                    deadline: block.timestamp + 600,
                    swap: _swap(m, address(nvda), acct)
                })
            );
        assertEq(d.morpho.position(m.id, acct).collateral, 0);
        assertEq(d.morpho.position(m.id, acct).borrowShares, 0);

        uint256 keptFee = nvda.balanceOf(recipient) - n0;
        uint256 kept = nvda.balanceOf(DEMO) - dn0 + keptFee;
        assertEq(keptFee, (kept * feeBps + 9_999) / 10_000, "withdrawal pays its fee");
        assertGt(keptFee, 0);
        // The sale's fee is on its proceeds or the oracle value of what it sold, whichever is more.
        uint256 saleFee = usdg.balanceOf(recipient) - u0;
        uint256 received = usdg.balanceOf(DEMO) - du0 + saleFee + repaid;
        (uint256 fair,) = v8.swapBounds(m.params, c0 - kept, true, 0, 0);
        assertEq(saleFee, ((received > fair ? received : fair) * feeBps + 9_999) / 10_000, "sale pays its fee");
        assertGt(saleFee, 0);
        assertEq(usdg.balanceOf(acct), 0);
        assertEq(nvda.balanceOf(acct), 0);
    }

    /* HELPERS */

    /// @dev Move every position the demo wallet's v7.1 account holds into its v8 account, each in a later transaction,
    /// checking each move is free and carries the same collateral and debt. Returns the v8 account.
    function _moveAll() internal returns (address next) {
        SkateAccountFactory v8 = d.accountFactory;
        address oldAcct = v71.accountOf(DEMO);
        uint256 held = _held(oldAcct);
        if (held == 0) {
            // Nothing on v7.1 any more: open one there first (before it was retired), so the move has something.
            emit log("demo wallet has no v7.1 positions: opening one on NVDA first");
            MarketDeployment memory nvda = _market("NVDA");
            vm.prank(v71.owner());
            v71.setMarket(nvda.params, true, uint16(LONG_FEE_BPS));
            _open(v71, nvda);
            vm.prank(v71.owner());
            v71.setMarket(nvda.params, false, 0);
            held = _held(oldAcct);
        }
        assertGt(held, 0, "demo wallet's v7.1 account holds positions");

        // Step 1: create the v8 account and, once v7.1's successor delay is over, let it take the positions over.
        next = v8.createAccount(DEMO);
        vm.prank(DEMO);
        vm.expectRevert(SkateAccountCore.NotSuccessor.selector);
        SkateAccount(oldAcct).authorizeSuccessor(next);
        vm.warp(block.timestamp + v71.SUCCESSOR_DELAY());
        vm.prank(DEMO);
        SkateAccount(oldAcct).authorizeSuccessor(next);

        // Step 2: move each market in, with no swap and no fee (a zero fee cap proves it), each in a later
        // transaction than the last.
        address recipient = v8.feeRecipient();
        SignedAuthorization memory none;
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            Position memory before = d.morpho.position(m.id, oldAcct);
            if (before.collateral == 0) continue;
            vm.warp(block.timestamp + 1 hours);
            uint256 debt = d.morpho.expectedBorrowAssets(m.params, oldAcct);
            uint256[] memory fees = _balances(recipient);
            vm.prank(DEMO);
            v8.createAndCall(abi.encodeCall(SkateAccountMoves.migrate, (m.params, oldAcct, none, none, 0)));

            uint256[] memory feesAfter = _balances(recipient);
            for (uint256 j; j < fees.length; ++j) {
                assertEq(feesAfter[j], fees[j], "moving is free");
            }
            Position memory moved = d.morpho.position(m.id, next);
            assertEq(d.morpho.position(m.id, oldAcct).collateral, 0, "old account emptied");
            assertEq(d.morpho.position(m.id, oldAcct).borrowShares, 0);
            assertEq(moved.collateral, before.collateral, "same collateral");
            assertApproxEqAbs(d.morpho.expectedBorrowAssets(m.params, next), debt, 2, "debt carried");
        }
        assertEq(_held(oldAcct), 0, "every position moved");
    }

    /// @dev The demo wallet opens 20 NVDA plus a 2,000 USDG borrow on `factory`'s account; returns the borrow.
    function _open(SkateAccountFactory factory, MarketDeployment memory m) internal returns (uint256 borrow) {
        address acct = factory.accountOf(DEMO);
        borrow = 2_000e6;
        // Collateral the borrow buys at the oracle, less 2% (the account raises it to its own floor anyway).
        uint256 minOut = borrow * 1e36 / IOracle(m.oracle).price() * 98 / 100;
        deal(address(m.token), DEMO, m.token.balanceOf(DEMO) + 20e18);
        vm.startPrank(DEMO);
        m.token.approve(acct, type(uint256).max);
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: m.params,
            depositCollateral: 20e18,
            depositLoan: 0,
            borrowAssets: borrow,
            minCollateralOut: minOut,
            maxOracleDeviationBps: 200,
            deadline: block.timestamp + 600,
            maxFeeBps: uint16(LONG_FEE_BPS),
            maxLtv: 1e18,
            swap: _swap(m, address(d.usdg), acct)
        });
        // A v7.1 account takes the v7.1 OpenParams (no fee cap): encode for whichever version `factory` is.
        bytes memory call = factory == v71
            ? abi.encodeWithSelector(
                bytes4(
                    keccak256(
                        "open(((address,address,address,address,uint256),uint256,uint256,uint256,uint256,uint16,uint256,(address,address,bool,bytes)))"
                    )
                ),
                p.market,
                p.depositCollateral,
                p.depositLoan,
                p.borrowAssets,
                p.minCollateralOut,
                p.maxOracleDeviationBps,
                p.deadline,
                p.swap
            )
            : abi.encodeCall(SkateAccount.open, (p));
        factory.createAndCall(call);
        vm.stopPrank();
        Position memory open = d.morpho.position(m.id, acct);
        assertGt(open.collateral, 20e18, "bought collateral");
        assertGt(open.borrowShares, 0);
    }

    function _swap(MarketDeployment memory m, address tokenIn, address acct) internal view returns (Swap memory) {
        return Swap({
            target: d.uniswap.universalRouter,
            spender: address(0),
            prefund: true,
            data: SkateBundles.swapCalldata(m.poolKey, tokenIn, SkateBundles.Bounds(0, 0), acct, block.timestamp)
        });
    }

    /// @dev How many markets `acct` holds collateral in.
    function _held(address acct) internal view returns (uint256 held) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (d.morpho.position(d.markets[i].id, acct).collateral > 0) ++held;
        }
    }

    /// @dev `who`'s USDG, then each market's collateral.
    function _balances(address who) internal view returns (uint256[] memory b) {
        b = new uint256[](d.markets.length + 1);
        b[0] = IERC20(address(d.usdg)).balanceOf(who);
        for (uint256 i; i < d.markets.length; ++i) {
            b[i + 1] = d.markets[i].token.balanceOf(who);
        }
    }

    function _market(string memory symbol) internal view returns (MarketDeployment memory) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (keccak256(bytes(d.markets[i].token.symbol())) == keccak256(bytes(symbol))) return d.markets[i];
        }
        revert("no market");
    }

    /// @dev Copy a memory deployment into storage, market by market (storage can't take a memory struct array).
    function _store(Deployment memory dep) internal {
        d.morpho = dep.morpho;
        d.irm = dep.irm;
        d.bundler3 = dep.bundler3;
        d.generalAdapter1 = dep.generalAdapter1;
        d.wNative = dep.wNative;
        d.oracleFactory = dep.oracleFactory;
        d.uniswap = dep.uniswap;
        d.marketMaker = dep.marketMaker;
        d.usdg = dep.usdg;
        d.usdgFeed = dep.usdgFeed;
        d.vaultRouter = dep.vaultRouter;
        d.accountFactory = dep.accountFactory;
        d.previousAccountFactory = dep.previousAccountFactory;
        for (uint256 i; i < dep.markets.length; ++i) {
            d.markets.push(dep.markets[i]);
        }
    }
}
