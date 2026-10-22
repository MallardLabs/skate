// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Retires superseded account factories the broadcaster still owns: every market in the deployment file
/// delisted at fee zero, the keeper stopped, and accounts that store an interest-cut rate (v5, v6) moved to the zero
/// rate (retireFactory). Positions there can still be reduced, repaid and closed, and moved to the current version
/// where it accepts them (DeployAccounts PREDECESSORS).
///
/// With SUCCESSOR=true each retired factory that has a successor setting also names the current factory its
/// successor, so owners of positions two or more versions back can move them straight in once the current factory
/// accepts their factory as a predecessor (an owner call on the current factory: setPredecessor(<factory>, true)).
/// @dev Usage: FACTORIES=<factory,...> forge script script/RetireOldVersions.s.sol --rpc-url $RH_TESTNET_RPC_URL
///   --broadcast --account <keystore>
/// Simulate first (without --broadcast) and read the log: it names every call it would send.
contract RetireOldVersions is Script, SkateSystem {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        address[] memory factories = vm.envAddress("FACTORIES", ",");
        bool successor = vm.envOr("SUCCESSOR", false);

        vm.startBroadcast();
        for (uint256 i; i < factories.length; ++i) {
            SkateAccountFactory f = SkateAccountFactory(factories[i]);
            require(address(f) != address(d.accountFactory), "never the current factory");
            require(f.owner() == msg.sender, "broadcaster doesn't own this factory");
            retireFactory(f, d);
            if (successor) {
                (bool ok,) = address(f).call(abi.encodeWithSignature("setSuccessor(address)", address(d.accountFactory)));
                if (!ok) console2.log("no successor setting on", address(f));
            }
            console2.log("retired", address(f));
        }
        vm.stopBroadcast();
    }
}
