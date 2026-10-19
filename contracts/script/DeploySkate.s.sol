// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice Deploys the Skate testnet system and writes addresses to deployments/<chainId>.json.
/// @dev Usage:
///   forge script script/DeploySkate.s.sol --rpc-url robinhood_testnet --broadcast --private-key $DEPLOYER_PK
/// Deploys the launch markets (cbBTC, NVDA, MSTR) and the added ones (`addedCollaterals`: syrupUSDG, spUSDG).
/// Optional env: KEEPER (feed updater, defaults to deployer), BTC_USD / NVDA_USD / MSTR_USD (8-decimal prices),
/// SYRUPUSDG_RATE / SPUSDG_RATE (18-decimal exchange rates in USDG).
/// On Robinhood Chain (or a fork of it) the pools live on the official Uniswap v4 PoolManager; elsewhere the script
/// deploys PoolManager, V4Quoter and UniversalRouter 2.1.1 from source first.
contract DeploySkate is Script, SkateSystem {
    function run() external {
        address deployer = msg.sender;
        address keeper = vm.envOr("KEEPER", deployer);
        int256 btc = int256(vm.envOr("BTC_USD", uint256(85_000e8)));
        int256 nvda = int256(vm.envOr("NVDA_USD", uint256(235e8)));
        int256 mstr = int256(vm.envOr("MSTR_USD", uint256(163e8)));

        vm.startBroadcast();
        Deployment memory d = deploySkate(deployer, allCollaterals(btc, nvda, mstr));
        if (keeper != deployer) {
            d.usdgFeed.setUpdater(keeper, true);
            for (uint256 i; i < d.markets.length; ++i) d.markets[i].feed.setUpdater(keeper, true);
        }
        vm.stopBroadcast();

        console2.log("Wrote", writeDeployment(d, block.number, deployer, keeper));
    }
}
