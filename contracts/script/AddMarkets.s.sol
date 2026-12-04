// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Adds the markets in `addedCollaterals` (syrupUSDG, spUSDG, mGLO, sUSDe) to an existing post-Uniswap Skate
/// deployment, skipping any it already lists, and lists each on the account factory (fee, price guard, trims). A feed
/// market gets a mock token, mock feed, Morpho oracle and market, and a seeded USDG pool on the market maker. A vault
/// market (spUSDG) gets a mock Spark vault, a vault-priced oracle and market, and no pool: the vault router (deployed
/// with the first one, and allowed on the account factory) enters and exits it. Each new market gets the seed USDG,
/// and in the same broadcast the deployer borrows it to SEED_UTILIZATION_BPS (default 92%): an idle market's rate at
/// target decays ~12.8%/day, while at 92% it climbs toward mainnet's until the rate keeper takes over. The keeper
/// becomes an updater on the new feeds and a rate setter on the new vaults. With RETIRE=true it also delists retired
/// markets (`isRetired`: none today) on the account factory. Then it rewrites deployments/<chainId>.json with every
/// market and the vault router, keeping deployedAtBlock and deployer (and keeper, unless KEEPER is set).
/// @dev Usage: forge script script/AddMarkets.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account skate-deployer
///   --sender <deployer> [KEEPER=0x...]
/// Optional env: KEEPER (the worker's keeper key; defaults to the file's `keeper`), SEED_UTILIZATION_BPS (default
/// 9200), SYRUPUSDG_RATE and SUSDE_RATE (18-decimal start exchange rates), MGLO_PRICE (8-decimal start price),
/// SPUSDG_VSR (the vault's rate, ray per second),
/// RETIRE=true to delist retired markets (once their positions have moved to the account version that stays).
/// Must be broadcast by the deployer, who owns Morpho, USDG and the market maker. Then run the SDK's
/// `pnpm sync-deployments`, set the worker's FEED_<SYMBOL> / VAULT_<SYMBOL> vars to the logged addresses, and run
/// SetupRateKeeper.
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
        bool retire = vm.envOr("RETIRE", false) && address(d.accountFactory) != address(0);
        uint256 retired = retire ? retireMarkets(d) : 0;
        vm.stopBroadcast();

        if (retired > 0) console2.log("Delisted retired markets on the account factory:", retired);
        if (added == 0) {
            console2.log("Nothing to add: every market is already deployed");
            return;
        }
        for (uint256 i = existing; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            // The worker's vars are upper case: FEED_NVDA, or VAULT_SPUSDG for a vault (the keeper copies its rate).
            (string memory kind, address a) = m.vault ? ("VAULT_", address(m.token)) : ("FEED_", address(m.feed));
            console2.log(string.concat(kind, vm.toUppercase(m.token.symbol()), "=", vm.toString(a)));
        }
        if (address(d.vaultRouter) != address(0)) console2.log("Vault router", address(d.vaultRouter));

        // Keep the original deployment block: the activity log scans Morpho events from there.
        writeDeployment(d, vm.parseJsonUint(json, ".deployedAtBlock"), deployer, keeper);
    }
}
