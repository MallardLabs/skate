// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";
import {BaseMainnet} from "./BaseMainnet.sol";

/// @notice Deploys skate9 accounts (v12) on Base mainnet against Base's own Morpho markets (BaseMainnet.sol has the
/// markets and addresses). Not yet run: SkateBaseMainnetFork runs the same deploy on a fork.
/// @dev Dry run (no transaction is sent; the B20 stock tokens need Base's precompiles):
///   FINAL_OWNER=<TimelockController> GUARDIAN=<address> KEEPER=<key-held address> FEE_RECIPIENT=<address> \
///   forge script script/DeployBaseMainnet.s.sol --rpc-url https://mainnet.base.org --network base --hardfork base:beryl
/// Every role is required and none has a default. FINAL_OWNER must be a TimelockController with a delay of at least 7
/// days: the broadcaster sets the factory up and hands it over, and the timelock accepts. Markets are set up unlisted
/// unless LIST_NOW=true; the timelock lists them once their fees are in force (7 days), so no trade is fee-free.
/// --broadcast is refused unless BASE_MAINNET_CONFIRM=1.
contract DeployBaseMainnet is Script, BaseMainnet {
    function run() external {
        require(block.chainid == BASE_MAINNET_CHAIN_ID, "Base mainnet only");
        if (broadcasting()) {
            require(vm.envOr("BASE_MAINNET_CONFIRM", uint256(0)) == 1, "broadcasting needs BASE_MAINNET_CONFIRM=1");
        }
        BaseRoles memory r = BaseRoles({
            finalOwner: vm.envAddress("FINAL_OWNER"),
            guardian: vm.envAddress("GUARDIAN"),
            keeper: vm.envAddress("KEEPER"),
            feeRecipient: vm.envAddress("FEE_RECIPIENT")
        });
        bool listNow = vm.envOr("LIST_NOW", false);

        vm.startBroadcast();
        Deployment memory d = deployBaseMainnet(msg.sender, r, listNow);
        vm.stopBroadcast();

        logBaseDeployment(d);
    }

    /// @notice The same deploy, sent by this contract, for the fork test (which etches this script's code: its
    /// runtime holds the factory's creation code and is over the contract size limit).
    function deploy(BaseRoles calldata r, bool listNow) external returns (SkateAccountFactory) {
        return deployBaseMainnet(address(this), r, listNow).accountFactory;
    }
}
