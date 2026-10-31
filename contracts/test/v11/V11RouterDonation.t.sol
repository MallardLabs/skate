// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Commands} from "../../lib/universal-router/contracts/libraries/Commands.sol";

import {SkateAccount} from "../../src/SkateAccount.sol";
import {SkateAccountFactory} from "../../src/SkateAccountFactory.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @notice 2026-10-29 S-01 (was the audit PoC test/audit-poc/RouterDonationGrief.t.sol): the SDK's UniversalRouter buy
/// settled the router's whole balance, so loan token parked in the shared router was sold into the account's buy and
/// a few percent tripped PriceBehind on every open and keeper fill. The SDK now settles exactly what the buy sends and
/// sweeps the router's USDG back to the account (SkateBundles.swapCalldata with an amount, urBuy), which refunds it to
/// the owner with the open's leftovers. The account's checks are unchanged: a whole-balance buy still fails closed.
contract V11RouterDonationTest is SkateAccountV5Base {
    /* HELPERS */

    /// @dev A 3% premium guard with the market's pool, as the live guards on stock markets.
    function _poolGuard() internal {
        SkateAccountFactory.Guard memory g = testGuard(mp(), 1e6);
        g.maxPremiumBps = 300;
        g.poolId = PoolId.unwrap(PoolIdLibrary.toId(market(NVDA).poolKey));
        factory.setGuard(mp(), g, market(NVDA).poolKey);
    }

    function _router() internal view returns (address) {
        return d.uniswap.universalRouter;
    }

    /// @dev Anyone sends `amount` of `token` to the UniversalRouter (a plain transfer: no approval, no call).
    function _donate(address token, uint256 amount) internal {
        deal(token, attacker, amount);
        vm.prank(attacker);
        (bool ok,) = token.call(abi.encodeWithSignature("transfer(address,uint256)", _router(), amount));
        assertTrue(ok);
    }

    /// @dev A 3x open on 10 NVDA as the SDK now routes it: exactly what the buy swaps, the rest swept back.
    function _openParams() internal returns (SkateAccount.OpenParams memory p) {
        p = openArgs(10e18, 30_000, urSwap(address(d.usdg)));
        p.swap = urBuy(_swapIn(p));
    }

    /// @dev What the open's route is prefunded with: the borrow less skate9's fee (no loan deposit).
    function _swapIn(SkateAccount.OpenParams memory p) internal pure returns (uint256) {
        return afterFee(p.borrowAssets);
    }

    function _open(SkateAccount.OpenParams memory p) internal {
        vm.prank(user);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
    }

    /// @dev Collateral bought and USDG back to the owner, for an open with `donation` USDG parked in the router.
    function _openWith(uint256 donation) internal returns (uint256 collateral, uint256 refunded) {
        SkateAccount.OpenParams memory p = _openParams();
        if (donation > 0) _donate(address(d.usdg), donation);
        uint256 before = usdg().balanceOf(user);
        _open(p);
        collateral = pos(NVDA, acct).collateral;
        refunded = usdg().balanceOf(user) - before;
    }

    /* OPENS */

    // The SDK's buy route opens and leaves nothing in the router or the account.
    function test_S01_buyRouteOpens() public {
        _poolGuard();
        SkateAccount.OpenParams memory p = _openParams();
        (uint256 fair,) = factory.swapBounds(mp(), _swapIn(p), false, p.maxOracleDeviationBps, p.minCollateralOut);
        _open(p);
        uint256 bought = pos(NVDA, acct).collateral - p.depositCollateral;
        assertGe(bought, p.minCollateralOut);
        assertLe(bought * 10_000, fair * 10_300, "inside the premium");
        assertEq(usdg().balanceOf(_router()), 0);
        assertEq(usdg().balanceOf(acct), 0);
    }

    // Was test_b_donationOverTripPointRevertsPriceBehind: 4% of the buy parked in the router (past the 3.09% trip
    // point) no longer reverts the open. The buy is what it would have been, and the donation reaches the owner.
    function test_S01_newShape_buyWithDonationLands() public {
        _poolGuard();
        uint256 snap = vm.snapshotState();
        (uint256 baseline, uint256 baseRefund) = _openWith(0);
        vm.revertToState(snap);

        uint256 donation = _swapIn(_openParams()) * 400 / 10_000;
        (uint256 collateral, uint256 refunded) = _openWith(donation);
        assertEq(collateral, baseline, "same fill as without the donation");
        assertEq(refunded, baseRefund + donation, "the donation reached the owner");
        assertEq(usdg().balanceOf(_router()), 0, "nothing left in the router for the next buy");
        assertEq(usdg().balanceOf(acct), 0, "nothing stuck in the account");
    }

    // The SDK agent's draft (test_h_exactSettleAndSweepReturnsDonation): a 10% donation, far past the trip point.
    function test_S01_tenPercentDonationGoesToTheOwner() public {
        _poolGuard();
        uint256 snap = vm.snapshotState();
        (uint256 baseline, uint256 baseRefund) = _openWith(0);
        vm.revertToState(snap);

        uint256 donation = _swapIn(_openParams()) * 1_000 / 10_000;
        (uint256 collateral, uint256 refunded) = _openWith(donation);
        assertEq(collateral, baseline, "same fill as without the donation");
        assertEq(usdg().balanceOf(_router()), 0, "nothing left in the router");
        assertEq(usdg().balanceOf(acct), 0, "nothing stuck in the account");
        assertEq(refunded, baseRefund + donation, "the donation reached the owner");
    }

    // The pair's old half for opens (was the PoC's exploit, test_b): a buy routed the old SDK way, settling the
    // router's whole balance, still reverts PriceBehind with the same 4% donation. The account's check is unchanged;
    // the route was what had to change.
    function test_S01_oldShape_buyWithDonationRevertsPriceBehind() public {
        _poolGuard();
        SkateAccount.OpenParams memory p = _openParams();
        uint256 donation = _swapIn(p) * 400 / 10_000;
        p.swap = urSwap(address(d.usdg));
        _donate(address(d.usdg), donation);
        vm.prank(user);
        vm.expectPartialRevert(SkateAccountFactory.PriceBehind.selector);
        factory.createAndCall(abi.encodeCall(SkateAccount.open, (p)));
        assertEq(usdg().balanceOf(_router()), donation);
    }

    /* KEEPER FILLS */

    // Was test_g_keeperFillRevertsPriceBehindAfterDonation: with the keeper's exact route, a 4% donation leaves the
    // fill as it was and goes back to the owner.
    function test_S01_newShape_fillWithDonationLands() public {
        _poolGuard();
        _place();
        vm.warp(vm.getBlockTimestamp() + 60);
        (uint256 loanIn, uint256 borrow) = _next();
        uint256 donation = (loanIn + borrow) * 400 / 10_000;
        uint256 snap = vm.snapshotState();
        uint256 baseline = _fill();
        vm.revertToState(snap);

        _donate(address(d.usdg), donation);
        uint256 before = usdg().balanceOf(user);
        assertEq(_fill(), baseline, "same fill");
        assertEq(usdg().balanceOf(user) - before, donation, "the donation reached the owner");
        assertEq(usdg().balanceOf(_router()), 0);
        assertEq(usdg().balanceOf(acct), account().reserved(address(d.usdg)), "only the reserve stays");
    }

    // The pair's old half for fills (was the PoC's exploit): the keeper's old whole-balance route with the same 4%
    // donation reverts PriceBehind, and keeps reverting until someone sweeps the router.
    function test_S01_oldShape_fillWithDonationRevertsPriceBehind() public {
        _poolGuard();
        _place();
        vm.warp(vm.getBlockTimestamp() + 60);
        (uint256 loanIn, uint256 borrow) = _next();
        _donate(address(d.usdg), (loanIn + borrow) * 400 / 10_000);
        vm.prank(keeper, keeper);
        vm.expectPartialRevert(SkateAccountFactory.PriceBehind.selector);
        account().fillChunk(_id(), 1, urSwap(address(d.usdg)));
        assertEq(orderOf(_id()).chunksLeft, 3);
    }

    /* SALES */

    // A sale that settles the router's whole balance (since 2026-10-29 final F-02 only a whole close does) sells
    // collateral parked there too: a small donation adds to what the sale returns, and the proceeds past the repay go
    // to the owner. A large one drags the sale under its per-hop floor (V11SaleSettle).
    function test_S01_saleTakesARouterDonation() public {
        openFirst(10e18, 30_000);
        SkateAccount.ReduceParams memory p = closeArgs(true);
        uint256 snap = vm.snapshotState();
        uint256 before = usdg().balanceOf(user);
        vm.prank(user);
        account().reduce(p);
        uint256 baseline = usdg().balanceOf(user) - before;
        vm.revertToState(snap);

        _donate(address(nvda()), 1e17);
        before = usdg().balanceOf(user);
        vm.prank(user);
        account().reduce(p);
        assertGt(usdg().balanceOf(user) - before, baseline, "the donation was sold for the owner");
        assertEq(nvda().balanceOf(_router()), 0);
    }

    /* THE ROUTER ITSELF */

    // Anyone can SWEEP what sits in UniversalRouter: parking a donation there was free for the griefer.
    function test_S01_anyoneCanSweepARouterBalance() public {
        _donate(address(d.usdg), 1_000e6);
        address bystander = makeAddr("bystander");
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(address(d.usdg), bystander, uint256(0));
        vm.prank(bystander);
        (bool ok,) = _router()
            .call(
                abi.encodeWithSignature(
                    "execute(bytes,bytes[],uint256)",
                    abi.encodePacked(uint8(Commands.SWEEP)),
                    inputs,
                    vm.getBlockTimestamp()
                )
            );
        assertTrue(ok);
        assertEq(usdg().balanceOf(bystander), 1_000e6);
    }
}
