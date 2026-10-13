// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Adds the markets in `addedCollaterals` (syrupUSDG) to an existing post-Uniswap Skate
/// deployment, skipping any it already lists. For each new market it deploys the mock token, mock feed, Morpho oracle
/// and market, supplies the seed USDG, and creates and seeds a USDG pool on the existing market maker. In the same
/// broadcast it borrows the new market to SEED_UTILIZATION_BPS (default 92%) from the deployer: an idle market's rate at
/// target decays ~12.8%/day, while at 92% it climbs toward mainnet's (syrupUSDG: 4.0% → 4.1% in about a day) until the
/// rate keeper takes over. The keeper becomes an updater on the new feeds. Then it rewrites deployments/<chainId>.json
/// with every market, keeping deployedAtBlock and deployer (and keeper, unless KEEPER is set).
/// @dev Usage: forge script script/AddMarkets.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account skate-deployer
///   --sender <deployer> [KEEPER=0x...]
/// Optional env: KEEPER (the worker's keeper key; defaults to the file's `keeper`), SEED_UTILIZATION_BPS (default
/// 9200), SYRUPUSDG_RATE (18-decimal start exchange rate).
/// Must be broadcast by the deployer, who owns Morpho, USDG and the market maker. Then run the SDK's
/// `pnpm sync-deployments`, set the worker's FEED_<SYMBOL> vars to the logged feeds, and run SetupRateKeeper.
contract AddMarkets is Script, SkateSystem {
    function run() external {
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(vm.keyExistsJson(json, ".marketMaker"), "no market maker: run script/MigrateToUniswap.s.sol first");

        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        uint256 existing = d.markets.length;
        address deployer = vm.parseJsonAddress(json, ".deployer");
        address keeper = vm.envOr("KEEPER", vm.parseJsonAddress(json, ".keeper"));
        require(d.marketMaker.owner() == msg.sender, "broadcast as the deployer, who owns the market maker");
        if (keeper == msg.sender) {
            console2.log("Keeper is the deployer: pass KEEPER=<worker key address> so the worker can update the feeds");
        }

        uint256 seedBps = vm.envOr("SEED_UTILIZATION_BPS", uint256(9200));
        vm.startBroadcast();
        uint256 added = addMarkets(d, msg.sender, keeper, addedCollaterals());
        for (uint256 i = existing; i < d.markets.length; ++i) seedUtilization(d, d.markets[i], msg.sender, seedBps);
        vm.stopBroadcast();

        if (added == 0) {
            console2.log("Nothing to add: every market is already deployed");
            return;
        }
        for (uint256 i = existing; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            // The worker's vars are upper case: FEED_SYRUPUSDG.
            console2.log(string.concat("FEED_", vm.toUppercase(m.token.symbol()), "=", vm.toString(address(m.feed))));
        }

        // Keep the original deployment block: the activity log scans Morpho events from there.
        path = writeDeployment(d, vm.parseJsonUint(json, ".deployedAtBlock"), deployer, keeper);
        console2.log("Wrote", path);
    }
}
