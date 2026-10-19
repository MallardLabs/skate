// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MarketParams, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";

import {SkateSystem} from "../script/SkateSystem.sol";
import {SkateAccount, Swap, SignedAuthorization} from "../src/SkateAccount.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {SkateBundles} from "./SkateBundles.sol";

/// @notice The v5 → v6 upgrade against the live testnet deployment, on a fork: v6 is deployed the way
/// script/DeployAccounts.s.sol does it (reusing the trim contracts, accepting v5 accounts as predecessors, named as
/// v5's successor), then, once v5's successor delay has passed, the demo wallet's live v5 positions move into its v6
/// account with skate9's fee carried along, and the v6 account opens and closes against the live feeds, pools, price
/// guard and pool check.
/// @dev Skipped unless RH_TESTNET_RPC_URL is set: RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test
contract SkateV6UpgradeForkTest is Test, SkateSystem {
    /// @dev The demo-day wallet, which holds positions in its v5 account.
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
        address deployer = old.owner();

        vm.startPrank(deployer);
        dep.previousAccountFactory = old;
        deployAccountFactory(
            dep, deployer, deployer, vm.parseJsonAddress(json, ".keeper"), old.PRE_LIQUIDATION_FACTORY()
        );
        dep.accountFactory.setPredecessor(address(old), true);
        old.setSuccessor(address(dep.accountFactory));
        vm.stopPrank();
        _store(dep);
    }

    function test_fork_v5PositionsMoveToV6() public {
        SkateAccountFactory v6 = d.accountFactory;
        address oldAcct = d.previousAccountFactory.accountOf(DEMO);
        assertGt(oldAcct.code.length, 0, "demo wallet has a v5 account");

        MarketParams[] memory all = new MarketParams[](d.markets.length);
        uint256 held;
        for (uint256 i; i < d.markets.length; ++i) {
            all[i] = d.markets[i].params;
            if (d.morpho.position(d.markets[i].id, oldAcct).collateral > 0) ++held;
        }
        assertGt(held, 0, "demo wallet's v5 account holds positions");

        // Step 1: create the v6 account and, once v5's successor delay is over, let it take the v5 account's
        // positions over.
        address next = v6.createAccount(DEMO);
        vm.prank(DEMO);
        vm.expectRevert(SkateAccount.NotSuccessor.selector);
        SkateAccount(oldAcct).authorizeSuccessor(next);
        vm.warp(block.timestamp + d.previousAccountFactory.SUCCESSOR_DELAY());
        vm.prank(DEMO);
        SkateAccount(oldAcct).authorizeSuccessor(next);

        // Step 2: move each market in, with no swap.
        SignedAuthorization memory none;
        for (uint256 i; i < d.markets.length; ++i) {
            Position memory before = d.morpho.position(d.markets[i].id, oldAcct);
            if (before.collateral == 0) continue;
            uint256 owed = SkateAccount(oldAcct).pendingFee(d.markets[i].id);
            address recipient = v6.feeRecipient();
            uint256 paidBefore = IERC20(address(d.usdg)).balanceOf(recipient);
            vm.prank(DEMO);
            v6.createAndCall(abi.encodeCall(SkateAccount.migrate, (all[i], oldAcct, none, none)));
            // The fee the v5 account still held came along: pending here, or borrowed to the fee recipient.
            uint256 paid = IERC20(address(d.usdg)).balanceOf(recipient) - paidBefore;
            assertGe(SkateAccount(next).pendingFee(d.markets[i].id) + paid, owed, "fee carried");
            Position memory moved = d.morpho.position(d.markets[i].id, next);
            assertEq(d.morpho.position(d.markets[i].id, oldAcct).collateral, 0, "old account emptied");
            assertEq(d.morpho.position(d.markets[i].id, oldAcct).borrowShares, 0);
            assertEq(moved.collateral, before.collateral, "same collateral");
            assertGt(moved.borrowShares, 0);
        }
    }

    function test_fork_v5OpensAndClosesOnLiveFeeds() public {
        MarketDeployment memory m = _market("NVDA");
        address acct = d.accountFactory.accountOf(DEMO);
        uint256 price = IOracle(m.oracle).price();
        uint256 borrow = 2_000e6;
        // Collateral the borrow buys at the oracle, less 2% (the account raises it to its own floor anyway).
        uint256 minOut = borrow * 1e36 / price * 98 / 100;
        deal(address(m.token), DEMO, 20e18);
        vm.startPrank(DEMO);
        m.token.approve(acct, type(uint256).max);
        d.usdg.approve(acct, type(uint256).max);
        SkateAccount.OpenParams memory p = SkateAccount.OpenParams({
            market: m.params,
            depositCollateral: 20e18,
            depositLoan: 0,
            borrowAssets: borrow,
            minCollateralOut: minOut,
            maxOracleDeviationBps: 200,
            deadline: block.timestamp + 600,
            swap: Swap({
                target: d.uniswap.universalRouter,
                spender: address(0),
                prefund: true,
                data: SkateBundles.swapCalldata(
                    m.poolKey, address(d.usdg), SkateBundles.Bounds(0, 0), acct, block.timestamp
                )
            })
        });
        d.accountFactory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        Position memory open = d.morpho.position(m.id, acct);
        assertGt(open.collateral, 20e18, "bought collateral");
        assertGt(open.borrowShares, 0);

        // Close from the wallet: no swap.
        deal(address(d.usdg), DEMO, IERC20(address(d.usdg)).balanceOf(DEMO) + 3_000e6);
        SkateAccount(acct)
            .repay(
                SkateAccount.RepayParams({
                    market: m.params,
                    pull: 2_100e6,
                    repayShares: type(uint256).max,
                    withdrawCollateral: type(uint256).max
                })
            );
        vm.stopPrank();
        assertEq(d.morpho.position(m.id, acct).collateral, 0);
        assertEq(d.morpho.position(m.id, acct).borrowShares, 0);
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
