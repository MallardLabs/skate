// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Call} from "../lib/bundler3/src/interfaces/IBundler3.sol";
import {IMorpho, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";

import {SkateBundles} from "./SkateBundles.sol";
import {SkateTestBase} from "./SkateLeverage.t.sol";

/// @notice Runs Skate's bundles against the Uniswap contracts actually deployed on Robinhood Chain testnet (official
/// PoolManager, V4Quoter and UniversalRouter 2.1.1, the same addresses as mainnet), on a fork. Proves the SDK's
/// encoding matches the live router, not just the copy compiled from source.
/// @dev Skipped unless RH_TESTNET_RPC_URL is set: RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test
contract SkateForkTest is SkateTestBase {
    using MorphoBalancesLib for IMorpho;

    function setUp() public {
        string memory rpc = vm.envOr("RH_TESTNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        _deploy();
    }

    function test_fork_usesOfficialUniswap() public view {
        assertEq(address(d.uniswap.poolManager), RH_POOL_MANAGER);
        assertEq(d.uniswap.universalRouter, RH_UNIVERSAL_ROUTER);
        assertEq(d.uniswap.v4Quoter, RH_V4_QUOTER);
    }

    function test_fork_openAndCloseThroughLiveRouter() public {
        openPosition(NVDA, 10e18, 30_000);
        Position memory p = pos(NVDA, user);
        assertGt(p.collateral, 30e18);

        uint256 debt = d.morpho.expectedBorrowAssets(market(NVDA).params, user);
        Call[] memory bundle = SkateBundles.deleverage(
            ctx(NVDA, user), p.borrowShares, type(uint256).max, SkateBundles.Bounds(debt, 0), false
        );
        vm.prank(user);
        d.bundler3.multicall(bundle);
        assertEq(pos(NVDA, user).borrowShares, 0);
        assertGt(d.usdg.balanceOf(user), 1700e6);
    }

    function test_fork_frontRunReverts() public {
        (uint256 borrowAssets, SkateBundles.Bounds memory b) = openParams(NVDA, 10e18, 30_000);
        Call[] memory bundle = SkateBundles.open(ctx(NVDA, user), 10e18, borrowAssets, b);
        poolSwap(attacker, NVDA, address(d.usdg), 200_000e6);
        vm.prank(user);
        vm.expectPartialRevert(IV4Router.V4TooLittleReceived.selector);
        d.bundler3.multicall(bundle);
    }
}
