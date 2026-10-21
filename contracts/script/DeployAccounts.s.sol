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
///
/// PREVIOUS=<factory> names an older version for users to move from instead of the one being replaced, for when the
/// replaced version is abandoned before anyone used it (one that shipped with a bug): the new factory takes moves
/// from PREVIOUS, PREVIOUS names it its successor, and with RETIRE_PREVIOUS the abandoned version is retired too.
/// @dev Usage: forge script script/DeployAccounts.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key ...
/// Optional env: FEE_RECIPIENT (defaults to the broadcaster), REDEPLOY=true to replace an existing factory, GUARDIAN
/// (an address that may only take risk away at once: delist, stop the keeper, drop a router; none by default). On
/// mainnet, FINAL_OWNER (a timelock or multisig) is required: the broadcaster sets the factory up, then hands it over
/// (the new owner accepts); a GUARDIAN is strongly advised there, since the timelock makes the owner slow. Then run the
/// SDK's `pnpm sync-deployments`.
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
        address guardian = vm.envOr("GUARDIAN", address(0));
        if (block.chainid == MAINNET_CHAIN_ID) {
            require(finalOwner.code.length > 0, "mainnet: FINAL_OWNER must be a timelock or multisig");
        }

        // The version users move from: the one being replaced, or an older one when the replaced one is abandoned.
        SkateAccountFactory prev = SkateAccountFactory(vm.envOr("PREVIOUS", address(old)));
        bool retire = vm.envOr("RETIRE_PREVIOUS", false);

        vm.startBroadcast();
        if (address(old) != address(0)) {
            d.previousAccountFactory = prev;
            replacedAccountFactory = old;
            deployAccountFactory(
                d, msg.sender, feeRecipient, vm.parseJsonAddress(json, ".keeper"), prev.PRE_LIQUIDATION_FACTORY()
            );
            d.accountFactory.setPredecessor(address(prev), true);
            if (prev.owner() == msg.sender) {
                prev.setSuccessor(address(d.accountFactory));
                if (retire) retireFactory(prev, d);
            }
            if (prev != old && retire && old.owner() == msg.sender) retireFactory(old, d);
        } else {
            deployAccountFactory(d, msg.sender, feeRecipient, vm.parseJsonAddress(json, ".keeper"));
        }
        if (guardian != address(0)) d.accountFactory.setGuardian(guardian);
        if (finalOwner != address(0)) d.accountFactory.transferOwnership(finalOwner);

        vm.stopBroadcast();

        console2.log("SkateAccountFactory", address(d.accountFactory));
        console2.log("Account implementation", d.accountFactory.IMPLEMENTATION());
        if (address(old) != address(0)) console2.log("Replaces", address(old));
        if (prev != old) console2.log("Moves from", address(prev));
        path = writeDeployment(
            d,
            vm.parseJsonUint(json, ".deployedAtBlock"),
            vm.parseJsonAddress(json, ".deployer"),
            vm.parseJsonAddress(json, ".keeper")
        );
        console2.log("Wrote", path);
    }

    /// @dev Delist every market on `f` and set its fee to zero: positions there can still be reduced, closed and
    /// moved, but no longer opened.
    function retireFactory(SkateAccountFactory f, Deployment memory d) internal {
        for (uint256 i; i < d.markets.length; ++i) {
            f.setMarket(d.markets[i].params, false, 0);
        }
    }
}
