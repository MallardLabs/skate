// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {BaseMirror} from "./BaseMirror.sol";
import {SkateAccountFactory} from "../src/SkateAccountFactory.sol";

/// @notice Adds skate9 accounts to an existing deployment, or replaces them with a new version: deploys
/// SkateAccountFactory (which deploys the account implementation), lists every market at its trade fee (10 bps on
/// longs, 1 bp on Earn) and price guard, allows UniversalRouter, and rewrites deployments/<chainId>.json with
/// `accountFactory` and the account versions the SDK reads. Fresh DeploySkate runs include it.
///
/// A market's first fee, like every increase, applies FEE_DELAY after it is set. With LIST_LATER=true every market is
/// set up unlisted (guard, fee, trims) and ListAccountMarkets lists them once the fees are in force, so the first
/// trades pay them; without it the markets list at once and trade fee-free for FEE_DELAY.
///
/// Replacing a version (REDEPLOY=true): the new factory reuses the old one's PreLiquidationFactory and trim contracts,
/// accepts the old accounts as predecessors (their owners can move positions in), and, when the broadcaster owns the
/// old factory, names the new one its successor. The file keeps the old factory as `previousAccountFactory` and moves
/// the one before it to `olderAccountFactories`. PREDECESSORS=<factory,...> also accepts moves from those older
/// factories (and names the new one their successor when the broadcaster owns them), so positions two or more versions
/// back move straight in. With RETIRE_PREVIOUS=true it also retires the old factory (see retireFactory): positions
/// there can still be reduced, closed and moved in, but no longer opened or added to.
///
/// On Base Sepolia (deployments/84532.json) the new factory also allows the mirror router, and the file keeps its
/// mirror fields.
///
/// The vault router (a chain with vault markets): the new factory allows it as a router and an approval target, since
/// v11 accounts approve it rather than prefund it. A file whose router predates that (no `vaultRouterPull`) gets a new
/// one, listed as well on every older factory in the file (and PREDECESSORS) the broadcaster owns, whose accounts sell
/// through the file's router too; the script logs any it can't list. The file records `vaultRouterPull: true`.
///
/// PREVIOUS=<factory> (with PREVIOUS_VERSION) names an older version for users to move from instead of the one being
/// replaced, for when the replaced version is abandoned before anyone used it (one that shipped with a bug).
/// @dev Usage: forge script script/DeployAccounts.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --account <keystore>
///   --verify --verifier blockscout --verifier-url https://explorer.testnet.chain.robinhood.com/api/
/// Optional env: FEE_RECIPIENT (defaults to the broadcaster on testnet), REDEPLOY=true to replace an existing factory,
/// GUARDIAN (an address that may only take risk away at once: delist a market, stop the keeper, cancel a successor or
/// a predecessor; none by default on testnet). Outside a testnet FINAL_OWNER (a TimelockController whose delay is at
/// least a chunk order's lifetime, so owners can cancel before any change lands), FEE_RECIPIENT and GUARDIAN are
/// required: the broadcaster sets the factory up, then hands it over (the new owner accepts). Then run the SDK's
/// `pnpm sync-deployments`.
contract DeployAccounts is Script, BaseMirror {
    function run() external {
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        require(vm.keyExistsJson(json, ".universalRouter"), "no Uniswap pools: run script/MigrateToUniswap.s.sol first");

        Deployment memory d = loadDeployment(json);
        d.markets = loadMarkets(json, d);
        SkateAccountFactory old = d.accountFactory;
        require(address(old) == address(0) || vm.envOr("REDEPLOY", false), "factory exists: set REDEPLOY=true");
        address keeper = vm.parseJsonAddress(json, ".keeper");
        address finalOwner = vm.envOr("FINAL_OWNER", address(0));
        address guardian = vm.envOr("GUARDIAN", address(0));
        address feeRecipient = vm.envOr("FEE_RECIPIENT", isTestnet() ? msg.sender : address(0));
        if (!isTestnet()) checkMainnetRoles(finalOwner, feeRecipient, guardian);
        require(keeper != address(0) && keeper.code.length == 0, "keeper must be a key-held address with no code");

        // The version users move from: the one being replaced, or an older one when the replaced one is abandoned.
        SkateAccountFactory prev = SkateAccountFactory(vm.envOr("PREVIOUS", address(old)));
        bool retire = vm.envOr("RETIRE_PREVIOUS", false);
        address[] memory more = vm.envOr("PREDECESSORS", ",", new address[](0));
        if (address(old) != address(0)) {
            checkIdentity(old, json);
            require(address(prev).code.length > 0, "PREVIOUS has no code");
            require(prev.PRE_LIQUIDATION_FACTORY() == old.PRE_LIQUIDATION_FACTORY(), "PREVIOUS trims differ");
            checkSameMorpho(old, d);
            checkSameMorpho(prev, d);
        }
        for (uint256 i; i < more.length; ++i) {
            checkSameMorpho(SkateAccountFactory(more[i]), d);
        }
        listMarkets = !vm.envOr("LIST_LATER", false);

        vm.startBroadcast();
        if (address(old) != address(0)) {
            // The file's versions shift down one: the replaced factory becomes previous, its previous becomes older.
            uint256 prevVersion = prev == old ? d.accountVersion : vm.envUint("PREVIOUS_VERSION");
            if (prev == old && address(d.previousAccountFactory) != address(0)) {
                d.olderAccounts = prepend(
                    OlderAccounts({
                        factory: address(d.previousAccountFactory),
                        implementation: d.previousAccountFactory.IMPLEMENTATION(),
                        version: vm.toString(d.previousAccountVersion)
                    }),
                    d.olderAccounts
                );
            }
            d.previousAccountFactory = prev;
            d.previousAccountVersion = prevVersion;
            replacedAccountFactory = old;
            deployAccountFactory(d, msg.sender, feeRecipient, keeper, prev.PRE_LIQUIDATION_FACTORY());
            d.accountFactory.setPredecessor(address(prev), true);
            if (prev.owner() == msg.sender) {
                prev.setSuccessor(address(d.accountFactory));
                if (retire) retireFactory(prev, d);
            }
            if (prev != old && retire && old.owner() == msg.sender) retireFactory(old, d);
            for (uint256 i; i < more.length; ++i) {
                SkateAccountFactory f = SkateAccountFactory(more[i]);
                d.accountFactory.setPredecessor(address(f), true);
                if (f.owner() == msg.sender) f.setSuccessor(address(d.accountFactory));
                // Their accounts sell vault positions through the file's router too.
                if (address(d.vaultRouter) != address(0)) listVaultRouterOn(address(f), d.vaultRouter);
            }
        } else {
            deployAccountFactory(d, msg.sender, feeRecipient, keeper);
        }
        // The Base mirror's markets trade through its mirror router, which the new factory allows as the first did.
        bool mirror = vm.keyExistsJson(json, ".mirrorRouter");
        if (mirror) {
            address router = vm.parseJsonAddress(json, ".mirrorRouter");
            d.accountFactory.setRouter(router, true);
            d.accountFactory.setSpender(router, true);
        }
        d.accountVersion = ACCOUNT_VERSION;
        if (guardian != address(0)) d.accountFactory.setGuardian(guardian);
        if (finalOwner != address(0)) d.accountFactory.transferOwnership(finalOwner);

        vm.stopBroadcast();

        console2.log("SkateAccountFactory", address(d.accountFactory));
        console2.log("Account implementation", d.accountFactory.IMPLEMENTATION());
        if (address(old) != address(0)) console2.log("Replaces", address(old));
        if (prev != old) console2.log("Moves from", address(prev));
        if (!listMarkets) console2.log("Markets set up unlisted: run ListAccountMarkets after FEE_DELAY");
        if (mirror) keepBaseFields(json, d.markets);
        writeDeployment(d, vm.parseJsonUint(json, ".deployedAtBlock"), vm.parseJsonAddress(json, ".deployer"), keeper);
    }

    /// @dev The factory the file names is the one on chain: same implementation, and still owned by someone.
    function checkIdentity(SkateAccountFactory f, string memory json) internal view {
        require(address(f).code.length > 0, "accountFactory has no code");
        require(
            f.IMPLEMENTATION() == vm.parseJsonAddress(json, ".accountImplementation"),
            "accountFactory's implementation doesn't match the file"
        );
        require(f.owner() != address(0), "accountFactory has no owner");
    }

    /// @dev A factory positions move from must be a factory on this file's Morpho (every version has MORPHO()).
    function checkSameMorpho(SkateAccountFactory f, Deployment memory d) internal view {
        require(address(f).code.length > 0, "a factory to move from has no code");
        require(address(f.MORPHO()) == address(d.morpho), "a factory to move from uses another Morpho");
    }

    /// @dev Outside a testnet the factory must end up with a slow owner and a fast guardian, and fees must go where
    /// someone chose. A plain key, a key with an EIP-7702 delegation (23 bytes of code that one key still controls) or a
    /// contract that isn't a timelock with a delay as long as a chunk order's life doesn't count.
    function checkMainnetRoles(address finalOwner, address feeRecipient, address guardian) internal view {
        require(feeRecipient != address(0), "FEE_RECIPIENT is required");
        require(guardian != address(0), "GUARDIAN is required");
        bytes memory code = finalOwner.code;
        require(code.length > 0, "FINAL_OWNER must be a timelock");
        require(!(code.length == 23 && bytes3(code) == 0xef0100), "FINAL_OWNER is a delegated key, not a timelock");
        (bool ok, bytes memory ret) = finalOwner.staticcall(abi.encodeWithSignature("getMinDelay()"));
        require(ok && ret.length == 32, "FINAL_OWNER must be a TimelockController");
        // MAX_ORDER_LIFETIME: a constant of every factory version this script deploys.
        require(abi.decode(ret, (uint256)) >= 7 days, "FINAL_OWNER's delay is shorter than a chunk order's life");
    }

    function prepend(OlderAccounts memory first, OlderAccounts[] memory rest)
        internal
        pure
        returns (OlderAccounts[] memory out)
    {
        out = new OlderAccounts[](rest.length + 1);
        out[0] = first;
        for (uint256 i; i < rest.length; ++i) {
            out[i + 1] = rest[i];
        }
    }
}
