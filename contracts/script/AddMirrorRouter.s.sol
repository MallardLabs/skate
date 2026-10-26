// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {BaseMirror} from "./BaseMirror.sol";
import {SkateMirrorRouter} from "../src/mocks/SkateMirrorRouter.sol";

/// @notice Adds SkateMirrorRouter to the live Base Sepolia mirror (deployments/84532.json), where a fresh
/// DeployBaseTestnet now deploys it: the markets then trade at mainnet's aggregator prices instead of in their pools.
/// It records the router in the deployment file; sync the SDK after (its sync-deployments script).
/// @dev Usage (the deployer owns the mocks and the factory and holds the B20 tokens' admin role):
///   forge script script/AddMirrorRouter.s.sol --rpc-url https://sepolia.base.org --network base --hardfork base:beryl \
///     --broadcast --non-interactive --account skate-deployer --sender <deployer>
contract AddMirrorRouter is Script, BaseMirror {
    function run() external {
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "the Base mirror is on Base Sepolia");
        string memory path = "deployments/84532.json";
        string memory json = vm.readFile(path);
        require(!vm.keyExistsJson(json, ".mirrorRouter"), "the deployment already has a mirror router");
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        address keeper = vm.parseJsonAddress(json, ".keeper");

        vm.startBroadcast();
        SkateMirrorRouter router = deployMirrorRouter(d, msg.sender, keeper, baseMirrorMarkets());
        vm.stopBroadcast();

        vm.writeJson(vm.toString(address(router)), path, ".mirrorRouter");
        console2.log("Mirror router", address(router));
    }
}
