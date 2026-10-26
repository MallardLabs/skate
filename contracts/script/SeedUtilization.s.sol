// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Borrows each Skate market up to a target utilization (default 90%) from the deployer, so
/// AdaptiveCurveIrm sits at its target rate (starts at 4% APR) instead of the 1% it charges an idle market. This
/// mirrors the Mezo vault plan of ~4% borrow at 90% utilization, keeping Skate's perp comparison honest.
/// The deployer posts 10x over-collateralization (LTV ~10%) using freshly minted mock collateral.
/// With the worker's rate keeper (SetupRateKeeper), this static borrow is handed over to the keeper, which then steers
/// each market toward its target rate instead.
/// @dev Usage: forge script script/SeedUtilization.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key $PK
/// Optional env: TARGET_UTILIZATION_BPS (default 9000), MARKET (a symbol: seed only that market).
contract SeedUtilization is Script, SkateSystem {
    function run() external {
        requireTestnet();
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        uint256 targetBps = vm.envOr("TARGET_UTILIZATION_BPS", uint256(9000));
        string memory only = vm.envOr("MARKET", string(""));

        vm.startBroadcast();
        for (uint256 i; i < d.markets.length; ++i) {
            string memory symbol = d.markets[i].token.symbol();
            if (bytes(only).length != 0 && keccak256(bytes(only)) != keccak256(bytes(symbol))) continue;
            uint256 borrowed = seedUtilization(d, d.markets[i], msg.sender, targetBps);
            if (borrowed == 0) console2.log(symbol, "already at/above target utilization");
            else console2.log(symbol, "borrowed USDG", borrowed / 1e6);
        }
        vm.stopBroadcast();
    }
}
