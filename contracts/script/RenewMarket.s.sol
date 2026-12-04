// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {MarketParams, Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Replaces a feed-priced market with a copy that has its own oracle contract (same feed, same
/// price), and so a new Morpho id and a fresh AdaptiveCurveIrm state. For a market that sat idle until its rate at
/// target decayed far under what the rate keeper is asked to hold: the IRM only climbs back over weeks, a new market
/// starts at its initial rate. The copy keeps the key, curator, collateral, LLTV and pool; it is supplied SUPPLY USDG
/// (default: what the old market holds) and listed on the account factory. The old market is delisted and left as it
/// is, and the file names the copy instead.
/// Run SetupRateKeeper afterwards.
/// @dev Usage: KEY=NVDA-galaxy forge script script/RenewMarket.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast
contract RenewMarket is Script, SkateSystem {
    using MarketParamsLib for MarketParams;

    function run() external {
        requireTestnet();
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        address deployer = vm.parseJsonAddress(json, ".deployer");
        address keeper = vm.parseJsonAddress(json, ".keeper");
        require(d.marketMaker.owner() == msg.sender, "broadcast as the deployer, who owns Morpho and the tokens");

        string memory key = vm.envString("KEY");
        uint256 at = type(uint256).max;
        for (uint256 i; i < d.markets.length; ++i) {
            if (keccak256(bytes(marketKey(d.markets[i]))) == keccak256(bytes(key))) at = i;
        }
        require(at != type(uint256).max, string.concat("no market ", key));
        MarketDeployment memory old = d.markets[at];
        require(!old.vault, "feed-priced markets only");
        uint256 supply = vm.envOr("SUPPLY", uint256(d.morpho.market(old.id).totalSupplyAssets));

        // Memory structs assign by reference: keep what names the old market before `m` changes it.
        MarketParams memory oldParams = old.params;
        Id oldId = old.id;
        address oldOracle = old.oracle;

        vm.startBroadcast();
        MarketDeployment memory m = old;
        // Same feeds as DeploySkate's oracle for a feed-priced collateral; the salt gives it its own address.
        m.oracle = d.oracleFactory
            .createMorphoChainlinkOracleV2(
                address(0),
                1,
                address(old.feed),
                address(0),
                old.token.decimals(),
                address(0),
                1,
                address(d.usdgFeed),
                address(0),
                d.usdg.decimals(),
                keccak256(abi.encode(key, block.timestamp))
            );
        require(IOracle(m.oracle).price() == IOracle(oldOracle).price(), "the copy prices differently");
        m.params = MarketParams({
            loanToken: oldParams.loanToken,
            collateralToken: oldParams.collateralToken,
            oracle: m.oracle,
            irm: oldParams.irm,
            lltv: oldParams.lltv
        });
        m.id = m.params.id();
        d.morpho.createMarket(m.params);
        d.usdg.mint(msg.sender, supply);
        d.usdg.approve(address(d.morpho), supply);
        d.morpho.supply(m.params, supply, 0, msg.sender, "");
        listAccountMarket(d, m);

        // The old market takes no new positions; what it holds stays there.
        if (d.accountFactory.isListed(oldId)) {
            d.accountFactory.setMarket(oldParams, false, d.accountFactory.feeBps(oldId));
        }
        vm.stopBroadcast();

        require(Id.unwrap(m.id) != Id.unwrap(oldId), "the copy is the old market");
        d.markets[at] = m;
        console2.log(key, "renewed:", vm.toString(Id.unwrap(m.id)));
        console2.log("was:", vm.toString(Id.unwrap(oldId)));
        writeDeployment(d, vm.parseJsonUint(json, ".deployedAtBlock"), deployer, keeper);
    }
}
