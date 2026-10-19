// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Adds skate9 accounts to an existing deployment, or replaces them with a new version: deploys
/// SkateAccountFactory (which deploys the account implementation), lists every market at its trade fee (10 bps on
/// longs, 1 bp on syrupUSDG) and price guard, allows UniversalRouter, and rewrites deployments/<chainId>.json with
/// `accountFactory`. Fresh DeploySkate runs include it.
///
/// Replacing a version (REDEPLOY=true): the new factory reuses the old one's PreLiquidationFactory and trim contracts,
/// accepts the old accounts as predecessors (their owners can move positions in), and, when the broadcaster owns the
/// old factory, names the new one its successor. The file keeps the old factory as `previousAccountFactory`. With
/// RETIRE_PREVIOUS=true it also delists every market on the old factory and sets its fee to zero: positions there can
/// still be reduced, closed and moved in, but no longer opened or added to, so the old version can't be used to skip
/// the new one's fee.
/// @dev Usage: forge script script/DeployAccounts.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key ...
/// Optional env: FEE_RECIPIENT (defaults to the broadcaster), REDEPLOY=true to replace an existing factory. On mainnet,
/// FINAL_OWNER (a timelock or multisig) is required: the broadcaster sets the factory up, then hands it over (the new
/// owner accepts). Then run the SDK's `pnpm sync-deployments`.
contract DeployAccounts is Script, SkateSystem {
    function run() external {
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(vm.keyExistsJson(json, ".universalRouter"), "no Uniswap pools: run script/MigrateToUniswap.s.sol first");

        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        SkateAccountFactory old = d.accountFactory;
        require(address(old) == address(0) || vm.envOr("REDEPLOY", false), "factory exists: set REDEPLOY=true");
        address feeRecipient = vm.envOr("FEE_RECIPIENT", msg.sender);
        address finalOwner = vm.envOr("FINAL_OWNER", address(0));
        if (block.chainid == MAINNET_CHAIN_ID) {
            require(finalOwner.code.length > 0, "mainnet: FINAL_OWNER must be a timelock or multisig");
        }

        vm.startBroadcast();
        if (address(old) != address(0)) {
            d.previousAccountFactory = old;
            deployAccountFactory(
                d, msg.sender, feeRecipient, vm.parseJsonAddress(json, ".keeper"), old.PRE_LIQUIDATION_FACTORY()
            );
            d.accountFactory.setPredecessor(address(old), true);
            if (old.owner() == msg.sender) {
                old.setSuccessor(address(d.accountFactory));
                if (vm.envOr("RETIRE_PREVIOUS", false)) {
                    for (uint256 i; i < d.markets.length; ++i) {
                        old.setMarket(d.markets[i].params, false, 0);
                    }
                }
            }
        } else {
            deployAccountFactory(d, msg.sender, feeRecipient, vm.parseJsonAddress(json, ".keeper"));
        }
        if (finalOwner != address(0)) d.accountFactory.transferOwnership(finalOwner);
        vm.stopBroadcast();

        console2.log("SkateAccountFactory", address(d.accountFactory));
        console2.log("Account implementation", d.accountFactory.IMPLEMENTATION());
        if (address(old) != address(0)) console2.log("Replaces", address(old));
        path = writeDeployment(
            d,
            vm.parseJsonUint(json, ".deployedAtBlock"),
            vm.parseJsonAddress(json, ".deployer"),
            vm.parseJsonAddress(json, ".keeper")
        );
        console2.log("Wrote", path);
    }
}
