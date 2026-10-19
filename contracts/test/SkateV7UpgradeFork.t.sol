// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";

import {SkateSystem} from "../script/SkateSystem.sol";
import {SkateAccount, Swap, SignedAuthorization} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";

/// @notice The next account version against the live testnet deployment, on a fork, deployed the way
/// script/DeployAccounts.s.sol does it with PREVIOUS: users move from `previousAccountFactory` (v6, where the demo
/// wallet's positions are), the current `accountFactory` (v7, abandoned for its migrate bug) is retired, trim contracts
/// are reused, and the new factory is v6's successor. Once v6's successor delay has passed, the demo wallet's live v6
/// positions move into its new account free of charge, each in its own later transaction (interest accrues in between,
/// as it does for real), and a new account opens and closes against the live feeds, pools, price guard and pool check,
/// paying skate9's trade fee.
/// @dev Skipped unless RH_TESTNET_RPC_URL is set: RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test
contract SkateV7UpgradeForkTest is Test, SkateSystem {
    using MorphoBalancesLib for IMorpho;

    /// @dev The demo-day wallet, which holds positions in its v6 account.
    address internal constant DEMO = 0x3E46C71047cBF23143F03FE2fEDEB6633015A713;

    Deployment internal d;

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
        SkateAccountFactory prev = dep.previousAccountFactory;
        address deployer = old.owner();

        vm.startPrank(deployer);
        replacedAccountFactory = old;
        deployAccountFactory(
            dep, deployer, deployer, vm.parseJsonAddress(json, ".keeper"), prev.PRE_LIQUIDATION_FACTORY()
        );
        dep.accountFactory.setPredecessor(address(prev), true);
        prev.setSuccessor(address(dep.accountFactory));
        for (uint256 i; i < dep.markets.length; ++i) {
            prev.setMarket(dep.markets[i].params, false, 0);
            old.setMarket(dep.markets[i].params, false, 0);
        }
        vm.stopPrank();
        _store(dep);
    }

    function test_fork_v6PositionsMoveToV7Free() public {
        SkateAccountFactory v7 = d.accountFactory;
        SkateAccountFactory v6 = d.previousAccountFactory;
        address oldAcct = v6.accountOf(DEMO);
        uint256 held = _held(oldAcct);
        if (held == 0) {
            // The demo wallet has nothing on v6 any more: open one there first, so the move has something to carry.
            emit log("demo wallet has no v6 positions: opening one on NVDA first");
            _open(v6, _market("NVDA"));
            held = _held(oldAcct);
        }
        assertGt(held, 0, "demo wallet's v6 account holds positions");

        // Step 1: create the v7 account and, once v6's successor delay is over, let it take the v6 account's
        // positions over.
        address next = v7.createAccount(DEMO);
        vm.prank(DEMO);
        vm.expectRevert(SkateAccount.NotSuccessor.selector);
        SkateAccount(oldAcct).authorizeSuccessor(next);
        vm.warp(block.timestamp + v6.SUCCESSOR_DELAY());
        vm.prank(DEMO);
        SkateAccount(oldAcct).authorizeSuccessor(next);

        // Step 2: move each market in, with no swap and no fee, each in a later transaction than the last.
        address recipient = v7.feeRecipient();
        SignedAuthorization memory none;
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            Position memory before = d.morpho.position(m.id, oldAcct);
            if (before.collateral == 0) continue;
            vm.warp(block.timestamp + 1 hours);
            uint256 debt = d.morpho.expectedBorrowAssets(m.params, oldAcct);
            uint256[] memory fees = _balances(recipient);
            vm.prank(DEMO);
            v7.createAndCall(abi.encodeCall(SkateAccount.migrate, (m.params, oldAcct, none, none)));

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

    function test_fork_v7OpenAndCloseChargeTheFee() public {
        MarketDeployment memory m = _market("NVDA");
        SkateAccountFactory v7 = d.accountFactory;
        address acct = v7.accountOf(DEMO);
        address recipient = v7.feeRecipient();
        uint256 feeBps = v7.feeBps(m.id);
        assertEq(feeBps, LONG_FEE_BPS);
        IERC20 usdg = IERC20(address(d.usdg));
        IERC20 nvda = IERC20(address(m.token));

        // Open: the fee is its share of the borrow, paid in USDG in the same transaction.
        uint256 u0 = usdg.balanceOf(recipient);
        uint256 borrow = _open(v7, m);
        assertEq(usdg.balanceOf(recipient) - u0, borrow * feeBps / 10_000, "open pays its fee");
        assertGt(borrow * feeBps / 10_000, 0);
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
        assertEq(keptFee, kept * feeBps / 10_000, "withdrawal pays its fee");
        assertGt(keptFee, 0);
        // The sale's fee is on its proceeds or the oracle value of what it sold, whichever is more.
        uint256 saleFee = usdg.balanceOf(recipient) - u0;
        uint256 received = usdg.balanceOf(DEMO) - du0 + saleFee + repaid;
        (uint256 fair,) = v7.swapBounds(m.params, c0 - kept, true, 0, 0);
        assertEq(saleFee, (received > fair ? received : fair) * feeBps / 10_000, "sale pays its fee");
        assertGt(saleFee, 0);
        assertEq(usdg.balanceOf(acct), 0);
        assertEq(nvda.balanceOf(acct), 0);
    }

    /* HELPERS */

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
            swap: _swap(m, address(d.usdg), acct)
        });
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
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
        d.accountFactory = dep.accountFactory;
        d.previousAccountFactory = dep.previousAccountFactory;
        for (uint256 i; i < dep.markets.length; ++i) {
            d.markets.push(dep.markets[i]);
        }
    }
}
