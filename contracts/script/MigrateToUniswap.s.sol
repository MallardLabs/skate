// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMarketMaker} from "../src/mocks/SkateMarketMaker.sol";

/// @notice TESTNET ONLY. Moves an existing Skate deployment from the oracle-priced swapper to Uniswap v4 pools, keeping
/// Morpho, the markets, the tokens and every open position:
///   1. deploys SkateMarketMaker on the chain's Uniswap v4 PoolManager and makes it a minter of USDG and each collateral,
///   2. creates and seeds a collateral/USDG pool per market (and for the LAB market, if deployments/<id>.lab.json exists),
///   3. revokes the old SkateOracleSwapper's minter role, so it can no longer mint tokens at oracle prices,
///   4. rewrites deployments/<id>.json (and the lab file) with the pools in place of the swapper.
/// @dev Usage: forge script script/MigrateToUniswap.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account skate-deployer
/// Must be broadcast by the deployer, who owns the mock tokens. Then run the SDK's `pnpm sync-deployments`.
contract MigrateToUniswap is Script, SkateSystem {
    function run() external {
        requireTestnet();
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(!vm.keyExistsJson(json, ".marketMaker"), "already migrated");

        Deployment memory d = loadDeployment(json);
        address oldSwapper = vm.keyExistsJson(json, ".swapper") ? vm.parseJsonAddress(json, ".swapper") : address(0);
        string[] memory symbols = vm.parseJsonKeys(json, ".markets");
        CollateralConfig[] memory defaults = defaultCollaterals(0, 0, 0);

        vm.startBroadcast();
        d.uniswap = uniswapForChain(msg.sender, address(d.wNative));
        d.marketMaker = new SkateMarketMaker(msg.sender, d.uniswap.poolManager, ALIGN_THRESHOLD_BPS);
        _handOver(d.usdg, d.marketMaker, oldSwapper);

        d.markets = new MarketDeployment[](symbols.length);
        for (uint256 i; i < symbols.length; ++i) {
            MarketDeployment memory m = loadMarket(json, symbols[i], d);
            _handOver(m.token, d.marketMaker, oldSwapper);
            (m.poolKey, m.poolIndex) =
                deployPool(d.marketMaker, address(m.token), address(d.usdg), m.oracle, _poolConfig(defaults, symbols[i]));
            d.markets[i] = m;
        }

        string memory labPath = string.concat("deployments/", vm.toString(block.chainid), ".lab.json");
        bool hasLab = vm.exists(labPath);
        MarketDeployment memory lab;
        if (hasLab) {
            string memory labJson = vm.readFile(labPath);
            lab = loadMarketAt(labJson, "", d);
            _handOver(lab.token, d.marketMaker, oldSwapper);
            (lab.poolKey, lab.poolIndex) =
                deployPool(d.marketMaker, address(lab.token), address(d.usdg), lab.oracle, labPoolConfig());
        }
        vm.stopBroadcast();

        // Keep the original deployment block: the activity log scans Morpho events from there.
        path = writeDeployment(
            d,
            vm.parseJsonUint(json, ".deployedAtBlock"),
            vm.parseJsonAddress(json, ".deployer"),
            vm.parseJsonAddress(json, ".keeper")
        );
        console2.log("Wrote", path);
        if (hasLab) {
            vm.writeJson(marketJson(lab), labPath);
            console2.log("Wrote", labPath);
        }
    }

    /// @dev Pool settings for the LAB market: NVDA's.
    function labPoolConfig() internal pure returns (CollateralConfig memory c) {
        c.poolFee = 500;
        c.tickSpacing = 10;
        c.poolDepth = 1_000_000e6;
    }

    function _handOver(SkateMockToken token, SkateMarketMaker mm, address oldSwapper) internal {
        token.setMinter(address(mm), true);
        if (oldSwapper != address(0) && token.isMinter(oldSwapper)) token.setMinter(oldSwapper, false);
    }

    function _poolConfig(CollateralConfig[] memory defaults, string memory symbol)
        internal
        pure
        returns (CollateralConfig memory)
    {
        for (uint256 i; i < defaults.length; ++i) {
            if (keccak256(bytes(defaults[i].symbol)) == keccak256(bytes(symbol))) return defaults[i];
        }
        revert(string.concat("no pool config for ", symbol));
    }
}
