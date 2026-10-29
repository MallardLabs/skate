// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Schedules the NYSE holidays and early closes on the deployment's account factory (setClosures), so keeper
/// chunk fills on stock markets stop while the 24/5 session is shut and the stock feeds don't move. setClosures
/// replaces the whole list, so this sends every closure in `nyseClosures` that hasn't ended. Add the next year's dates
/// and run it again before the last one ends.
/// @dev Usage: forge script script/SetClosures.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account <keystore>
/// (and the same with --rpc-url https://sepolia.base.org for the Base mirror). Run by anyone but the factory's owner
/// (a timelock on mainnet), it prints the call for the owner instead.
contract SetClosures is Script, SkateSystem {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        SkateAccountFactory f = loadDeployment(json).accountFactory;
        SkateAccountFactory.Closure[] memory list = upcoming(nyseClosures(), block.timestamp);
        require(list.length <= f.MAX_CLOSURES(), "more closures ahead than the factory holds");
        for (uint256 i; i < list.length; ++i) {
            console2.log("closure", list[i].from, list[i].until);
        }
        if (f.owner() != msg.sender) {
            console2.log("Not the owner: send this call from", f.owner());
            console2.logBytes(abi.encodeCall(SkateAccountFactory.setClosures, (list)));
            return;
        }
        vm.startBroadcast();
        f.setClosures(list);
        vm.stopBroadcast();
    }
}
