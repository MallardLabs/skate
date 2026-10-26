// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IMorpho, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MorphoBalancesLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY. Gives the worker's rate keeper (apps/worker/src/rates) its own borrow position in every
/// market, so it can steer utilization, and with it AdaptiveCurveIrm's borrow rate, toward the RATE_TARGETS it is
/// configured with:
///   1. supplies mock collateral on the keeper's behalf worth COLLATERAL_MULTIPLE (default 10) x the market's USDG
///      supply, so even borrowing all of it leaves the keeper at a 10% LTV. Tops up when short, never withdraws;
///   2. hands the background borrow over: repays the deployer's own debt (SeedUtilization's 90%, AddMarkets' 92%),
///      minting the USDG, so the keeper rather than a fixed position sets utilization. The keeper borrows back to its
///      target over its next few runs (at most 10% of supply per run), so run this outside demo hours;
///   3. tops the keeper's USDG up to its debt plus USDG_FLOAT (default 1,000,000, about a year of interest on the
///      keeper's position at the target rates), so it can always repay. It repays from the USDG it borrowed otherwise.
/// The keeper needs no new roles: no minting, no authorization over anyone else's position.
/// Idempotent; run it again after AddMarkets to cover new markets, or when /v1/keeper/status says the keeper has no
/// USDG to repay with.
/// @dev Usage: KEEPER=<worker keeper address> forge script script/SetupRateKeeper.s.sol --rpc-url $RH_TESTNET_RPC_URL
///   --broadcast --account skate-deployer --sender <deployer>
/// Must be broadcast by the deployer, who owns the mock tokens. Set the worker's RATE_TARGETS first, or utilization
/// (and the borrow rate) stays low until the keeper starts borrowing.
contract SetupRateKeeper is Script, SkateSystem {
    using MorphoBalancesLib for IMorpho;

    function run() external {
        requireTestnet();
        string memory json = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), ".json"));
        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        address keeper = vm.envOr("KEEPER", vm.parseJsonAddress(json, ".keeper"));
        uint256 multiple = vm.envOr("COLLATERAL_MULTIPLE", uint256(10));
        uint256 float = vm.envOr("USDG_FLOAT", uint256(1_000_000e6));
        require(keeper != msg.sender, "pass KEEPER=<worker keeper address>; the deployer can't be the rate keeper");
        require(d.usdg.owner() == msg.sender, "broadcast as the deployer, who owns the mock tokens");

        uint256 keeperDebt;
        vm.startBroadcast();
        for (uint256 i; i < d.markets.length; ++i) {
            MarketDeployment memory m = d.markets[i];
            string memory symbol = m.token.symbol();
            d.morpho.accrueInterest(m.params);

            // 1. Keeper collateral, sized to the market's supply.
            uint256 supply = d.morpho.market(m.id).totalSupplyAssets;
            uint256 need = supply * multiple * 1e36 / IOracle(m.oracle).price();
            uint256 have = d.morpho.position(m.id, keeper).collateral;
            if (have < need) {
                uint256 add = need - have;
                mintCollateral(d, m, msg.sender, msg.sender, add);
                m.token.approve(address(d.morpho), add);
                d.morpho.supplyCollateral(m.params, add, keeper, "");
                console2.log(symbol, "keeper collateral added", add);
            }

            // 2. Hand the deployer's background borrow to the keeper.
            Position memory p = d.morpho.position(m.id, msg.sender);
            if (p.borrowShares > 0) {
                uint256 debt = d.morpho.expectedBorrowAssets(m.params, msg.sender);
                // Interest keeps accruing between simulation and broadcast: cover it with 0.1% on top.
                uint256 pay = debt + debt / 1000;
                d.usdg.mint(msg.sender, pay);
                d.usdg.approve(address(d.morpho), pay);
                d.morpho.repay(m.params, 0, p.borrowShares, msg.sender, "");
                console2.log(symbol, "deployer debt repaid (USDG)", debt / 1e6);
            }
            keeperDebt += d.morpho.expectedBorrowAssets(m.params, keeper);
        }

        // 3. The keeper's USDG float.
        uint256 have = d.usdg.balanceOf(keeper);
        if (have < keeperDebt + float) {
            d.usdg.mint(keeper, keeperDebt + float - have);
            console2.log("keeper USDG topped up to", (keeperDebt + float) / 1e6);
        }
        vm.stopBroadcast();
        console2.log("Rate keeper", keeper, "is set up; it steers each market from its next run");
    }
}
