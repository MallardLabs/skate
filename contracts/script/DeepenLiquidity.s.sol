// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Lets single trades get bigger, in every market:
///   1. supplies SUPPLY_USDG (default 10,000,000) more USDG to the Morpho market from the deployer. The rate keeper
///      holds utilization near 90%, so about a tenth of supply is free to borrow in one transaction;
///   2. adds POOL_USDG (default 10,000,000) more USDG a side to the market's Uniswap v4 pool. The pools are full range,
///      so buying X USDG of collateral fills about X / depth below the oracle, and the SDK refuses fills over 1.5%.
/// Then run SetupRateKeeper: the keeper needs collateral for the larger supply to borrow it back to 90%. Until it does
/// (about 10% of supply a minute), utilization and borrow rates sit low.
/// @dev Usage: forge script script/DeepenLiquidity.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account skate-deployer
/// Must be broadcast by the deployer, who owns USDG and the market maker. Not idempotent: each run adds as much again.
contract DeepenLiquidity is Script, SkateSystem {
    function run() external {
        requireTestnet();
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        uint256 supply = vm.envOr("SUPPLY_USDG", uint256(10_000_000)) * 1e6;
        uint256 depth = vm.envOr("POOL_USDG", uint256(10_000_000)) * 1e6;
        require(d.usdg.owner() == msg.sender, "broadcast as the deployer, who owns the mock tokens");

        vm.startBroadcast();
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            if (supply > 0) {
                d.usdg.mint(msg.sender, supply);
                d.usdg.approve(address(d.morpho), supply);
                d.morpho.supply(m.params, supply, 0, msg.sender, "");
            }
            if (depth > 0) d.marketMaker.addLiquidity(m.poolIndex, depth);
            console2.log(m.token.symbol(), "USDG supplied / added to each pool side", supply / 1e6, depth / 1e6);
        }
        vm.stopBroadcast();
    }
}
