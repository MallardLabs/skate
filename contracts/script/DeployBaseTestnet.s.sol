// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {BaseMirror} from "./BaseMirror.sol";

/// @notice Deploys the Base Sepolia mirror of Base mainnet's Morpho stock markets (BaseMirror.sol) and writes
/// deployments/84532.json.
/// @dev Usage, in two steps (B20 policy ids come from a chain-wide counter, so the policy is created on its own first):
///   forge script script/DeployBaseTestnet.s.sol --sig "createPolicy()" --rpc-url https://sepolia.base.org --broadcast \
///     --account skate-deployer --sender <deployer>
///   B20_POLICY_ID=<id it logged> KEEPER=<worker keeper> forge script script/DeployBaseTestnet.s.sol \
///     --rpc-url https://sepolia.base.org --broadcast --slow --account skate-deployer --sender <deployer>
/// Optional env: BASE_RPC_URL (Base mainnet, read for each market's params, prices, supply, rate and multiplier;
/// default https://mainnet.base.org), B20_SALT (default 1; change it to redeploy the B20 tokens at new addresses),
/// REPLACE=true to replace the existing deployments/84532.json.
contract DeployBaseTestnet is Script, BaseMirror {
    function createPolicy() external {
        vm.startBroadcast();
        uint64 id = POLICY_REGISTRY.createPolicy(msg.sender, BLOCKLIST);
        vm.stopBroadcast();
        console2.log("B20 blocklist policy", id);
    }

    function run() external {
        address deployer = msg.sender;
        address keeper = vm.envOr("KEEPER", deployer);
        require(vm.envOr("B20_POLICY_ID", uint256(0)) != 0, "create the policy first: --sig createPolicy()");
        requireNoDeploymentFile();

        uint256 deployedAt = block.number;
        vm.startBroadcast();
        (Deployment memory d, Mirror memory x) = deployBaseMirror(deployer, keeper, baseMirrorMarkets());
        vm.stopBroadcast();

        writeBaseDeployment(d, x, deployedAt, deployer, keeper);
    }
}
