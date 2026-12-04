// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {SkateSystem} from "./SkateSystem.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Lists every market of the deployment's account factory that DeployAccounts (LIST_LATER=true) set up
/// unlisted, once its fee is in force, so its first trades pay it. A market whose fee is still scheduled is left
/// unlisted (run again after FEE_DELAY); FORCE=true lists it anyway, fee-free until then.
/// @dev Usage: forge script script/ListAccountMarkets.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account <keystore>
contract ListAccountMarkets is Script, SkateSystem {
    function run() external {
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        SkateAccountFactory f = d.accountFactory;
        bool force = vm.envOr("FORCE", false);

        vm.startBroadcast();
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            string memory symbol = m.token.symbol();
            if (f.isListed(m.id) || isRetired(symbol) || isClosed(m)) continue;
            uint16 fee = accountFeeBps(symbol);
            if (f.feeBps(m.id) != fee && !force) {
                console2.log(symbol, "fee not in force yet; left unlisted");
                continue;
            }
            f.setMarket(m.params, true, fee);
            console2.log(symbol, "listed");
        }
        vm.stopBroadcast();
    }
}
