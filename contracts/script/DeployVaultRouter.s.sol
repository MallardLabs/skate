// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateVaultRouter} from "../src/SkateVaultRouter.sol";

/// @notice Deploys a new SkateVaultRouter and swaps it in for the deployment's current one (swapVaultRouter):
/// allowed on the account factory as a router and an approval target (v11 accounts approve it), the old one taken off
/// there as both, the new one listed on the file's older factories the broadcaster owns (their accounts sell through
/// the file's router too), and "vaultRouter" and "vaultRouterPull" in deployments/<chainId>.json rewritten.
/// DeployAccounts does the same on its own when it finds a router from before the pull shape.
/// @dev Usage: forge script script/DeployVaultRouter.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key ...
/// Must be broadcast by the account factory's owner. Then run the SDK's `pnpm sync-deployments`.
contract DeployVaultRouter is Script, SkateSystem {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        require(address(d.accountFactory) != address(0), "no account factory");
        require(d.accountFactory.owner() == msg.sender, "broadcast as the account factory's owner");
        SkateVaultRouter old = d.vaultRouter;

        vm.startBroadcast();
        swapVaultRouter(d);
        vm.stopBroadcast();

        console2.log("Vault router", address(d.vaultRouter));
        if (address(old) != address(0)) console2.log("Replaces", address(old));
        writeDeployment(
            d,
            vm.parseJsonUint(json, ".deployedAtBlock"),
            vm.parseJsonAddress(json, ".deployer"),
            vm.parseJsonAddress(json, ".keeper")
        );
    }
}
