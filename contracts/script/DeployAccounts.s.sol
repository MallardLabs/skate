// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice Adds skate9 accounts to an existing deployment: deploys SkateAccountFactory (which deploys the account
/// implementation), lists every market at its fee (10% of interest on longs, 1% on syrupUSDG), allows
/// UniversalRouter, and rewrites deployments/<chainId>.json with `accountFactory`. Fresh DeploySkate runs include it.
/// @dev Usage: forge script script/DeployAccounts.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key ...
/// Optional env: FEE_RECIPIENT (defaults to the broadcaster), REDEPLOY=true to replace an existing factory.
/// The broadcaster becomes the factory's owner. Then run the SDK's `pnpm sync-deployments`.
contract DeployAccounts is Script, SkateSystem {
    function run() external {
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(vm.keyExistsJson(json, ".universalRouter"), "no Uniswap pools: run script/MigrateToUniswap.s.sol first");

        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        require(
            address(d.accountFactory) == address(0) || vm.envOr("REDEPLOY", false), "factory exists: set REDEPLOY=true"
        );
        address feeRecipient = vm.envOr("FEE_RECIPIENT", msg.sender);

        vm.startBroadcast();
        deployAccountFactory(d, msg.sender, feeRecipient, vm.parseJsonAddress(json, ".keeper"));
        vm.stopBroadcast();

        console2.log("SkateAccountFactory", address(d.accountFactory));
        console2.log("Account implementation", d.accountFactory.IMPLEMENTATION());
        path = writeDeployment(
            d,
            vm.parseJsonUint(json, ".deployedAtBlock"),
            vm.parseJsonAddress(json, ".deployer"),
            vm.parseJsonAddress(json, ".keeper")
        );
        console2.log("Wrote", path);
    }
}
