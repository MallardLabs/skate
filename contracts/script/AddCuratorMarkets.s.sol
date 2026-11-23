// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {MarketParams, Id, Market} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SkateSystem} from "./SkateSystem.sol";

/// @notice TESTNET ONLY (v12). Adds curated copies of an existing market that mirror Robinhood mainnet's curated
/// NVDA/USDG markets, so accounts can move positions between markets with the same collateral: `NVDA-galaxy` (Galaxy
/// Digital's, LLTV 62.5%) and `NVDA-thesis` (Thesis Curation's, LLTV 38.5%). Each uses the base market's collateral,
/// oracle, IRM and Uniswap pool (on mainnet the two share an oracle too), only its LLTV differs. The worker's mirror
/// step (RATE_MIRRORS) gives each the supply and borrow its mainnet market has, from the keeper's own position, so the
/// keeper becomes a minter of USDG and the collateral (as on the Base mirror) and the markets start empty. A deployer
/// seed (env, USDG 6 decimals) is optional: it counts as testers' supply and borrow, on top of mainnet's. Each is listed
/// on the account factory in the file (fee, guard, trims) and the file gains both, keyed and with their curator.
/// @dev Usage: forge script script/AddCuratorMarkets.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast
///   --account skate-deployer --sender <deployer>
/// Optional env: LIST_LATER=true (list with ListAccountMarkets after FEE_DELAY), BASE_MARKET (default NVDA), GALAXY_SUPPLY / GALAXY_BORROW / THESIS_SUPPLY / THESIS_BORROW (default
/// 0; mainnet on 2026-11-06 was Galaxy 93,202 / 83,882 and Thesis 1 / 0). Must be broadcast by the deployer, who owns Morpho, USDG, the collateral and the account factory. Then run
/// the SDK's `pnpm sync-deployments`.
contract AddCuratorMarkets is Script, SkateSystem {
    using MarketParamsLib for MarketParams;

    struct Curated {
        string key;
        string curator;
        uint256 lltv;
        uint256 supply;
        uint256 borrow;
    }

    function curated() internal view returns (Curated[] memory cs) {
        cs = new Curated[](2);
        // Galaxy USDG RH Stock Tokens' NVDA market (0xf5ff7d54…db6e4c).
        cs[0] = Curated({
            key: "NVDA-galaxy",
            curator: "Galaxy",
            lltv: 0.625e18,
            supply: vm.envOr("GALAXY_SUPPLY", uint256(0)),
            borrow: vm.envOr("GALAXY_BORROW", uint256(0))
        });
        // Thesis Curation's NVDA market (0xaa5c1542…5702e2).
        cs[1] = Curated({
            key: "NVDA-thesis",
            curator: "Thesis",
            lltv: 0.385e18,
            supply: vm.envOr("THESIS_SUPPLY", uint256(0)),
            borrow: vm.envOr("THESIS_BORROW", uint256(0))
        });
    }

    function run() external {
        requireTestnet();
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(vm.keyExistsJson(json, ".marketMaker"), "no market maker: run script/MigrateToUniswap.s.sol first");

        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        address deployer = vm.parseJsonAddress(json, ".deployer");
        address keeper = vm.parseJsonAddress(json, ".keeper");
        require(d.marketMaker.owner() == msg.sender, "broadcast as the deployer, who owns Morpho and the tokens");
        require(address(d.accountFactory) != address(0), "no account factory: run DeployAccounts first");

        MarketDeployment memory base = find(d, vm.envOr("BASE_MARKET", string("NVDA")));
        require(!base.vault, "curated copies are of feed-priced markets");
        Curated[] memory cs = curated();

        uint256 added;
        for (uint256 i; i < cs.length; ++i) {
            if (!has(d, cs[i].key)) ++added;
        }
        if (added == 0) {
            console2.log("Nothing to add: every curated market is already in the file");
            return;
        }
        MarketDeployment[] memory all = new MarketDeployment[](d.markets.length + added);
        uint256 n;
        for (; n < d.markets.length; ++n) {
            all[n] = d.markets[n];
        }

        // LIST_LATER=true sets them up unlisted, as DeployAccounts does, for ListAccountMarkets once their fee is in force.
        listMarkets = !vm.envOr("LIST_LATER", false);

        vm.startBroadcast();
        // The keeper mirrors mainnet's supply and borrow from its own position: it mints what it lends and pledges.
        if (!d.usdg.isMinter(keeper)) d.usdg.setMinter(keeper, true);
        if (!base.token.isMinter(keeper)) base.token.setMinter(keeper, true);
        for (uint256 i; i < cs.length; ++i) {
            if (has(d, cs[i].key)) continue;
            // A fresh struct each time: memory structs assign by reference.
            MarketDeployment memory m;
            m.token = base.token;
            m.feed = base.feed;
            m.oracle = base.oracle;
            m.poolKey = base.poolKey;
            m.poolIndex = base.poolIndex;
            m.key = cs[i].key;
            m.curator = cs[i].curator;
            m.params = MarketParams({
                loanToken: base.params.loanToken,
                collateralToken: base.params.collateralToken,
                oracle: base.params.oracle,
                irm: base.params.irm,
                lltv: cs[i].lltv
            });
            m.id = m.params.id();
            if (!d.morpho.isLltvEnabled(cs[i].lltv)) d.morpho.enableLltv(cs[i].lltv);
            if (d.morpho.market(m.id).lastUpdate == 0) d.morpho.createMarket(m.params);
            seed(d, m, msg.sender, cs[i].supply, cs[i].borrow);
            listAccountMarket(d, m);
            all[n++] = m;
            console2.log(cs[i].key, vm.toString(Id.unwrap(m.id)));
        }
        vm.stopBroadcast();

        d.markets = all;
        // Keep the original deployment block: the activity log scans Morpho events from there.
        writeDeployment(d, vm.parseJsonUint(json, ".deployedAtBlock"), deployer, keeper);
    }

    /// @dev Bring `m` up to `supply` USDG supplied and `borrow` borrowed, from `owner` (who mints both tokens).
    function seed(Deployment memory d, MarketDeployment memory m, address owner, uint256 supply, uint256 borrow)
        internal
    {
        d.morpho.accrueInterest(m.params);
        Market memory mk = d.morpho.market(m.id);
        if (supply > mk.totalSupplyAssets) {
            uint256 more = supply - mk.totalSupplyAssets;
            d.usdg.mint(owner, more);
            d.usdg.approve(address(d.morpho), more);
            d.morpho.supply(m.params, more, 0, owner, "");
        }
        if (borrow > mk.totalBorrowAssets) {
            uint256 more = borrow - mk.totalBorrowAssets;
            uint256 collateral = more * 1e36 / IOracle(m.oracle).price() * 10;
            mintCollateral(d, m, owner, owner, collateral);
            m.token.approve(address(d.morpho), collateral);
            d.morpho.supplyCollateral(m.params, collateral, owner, "");
            d.morpho.borrow(m.params, more, 0, owner, owner);
        }
    }

    function find(Deployment memory d, string memory key) internal view returns (MarketDeployment memory) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (keccak256(bytes(marketKey(d.markets[i]))) == keccak256(bytes(key))) return d.markets[i];
        }
        revert(string.concat("no market ", key));
    }

    function has(Deployment memory d, string memory key) internal view returns (bool) {
        for (uint256 i; i < d.markets.length; ++i) {
            if (keccak256(bytes(marketKey(d.markets[i]))) == keccak256(bytes(key))) return true;
        }
        return false;
    }
}
