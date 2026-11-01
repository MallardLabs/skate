// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IOracle} from "../../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {Call} from "../../lib/bundler3/src/interfaces/IBundler3.sol";
import {IV4Router} from "@uniswap/v4-periphery/src/interfaces/IV4Router.sol";
import {Commands} from "../../lib/universal-router/contracts/libraries/Commands.sol";

import {SkateAccount, Swap} from "../../src/SkateAccount.sol";
import {SkateBundles} from "../SkateBundles.sol";
import {SkateAccountV5Base} from "../SkateAccountV5.t.sol";

/// @notice 2026-10-29 final F-02 (HS-1, was the audit PoC test/audit-poc/HSSettle.t.sol): sales settled
/// UniversalRouter's whole balance, and V4Router holds the hop's average price on everything settled to
/// `minHopPriceX36`, so collateral anyone parked in the router was sold with the seller's and, past the floor's slack,
/// reverted the sale. A sale whose amount is fixed when it lands (an account's partial sale, a wallet bundle) now
/// settles exactly that and sweeps the rest of the collateral back to its payer (SkateBundles.saleCalldata, as the
/// SDK's encodeRouterSwap): the donation goes back to the account, which refunds it to its owner, or to the wallet.
/// A whole account close still settles the router's balance (the account decides its size when it lands), and the app
/// sweeps the router's collateral to the wallet before sending one.
contract V11SaleSettleTest is SkateAccountV5Base {
    uint256 internal constant SLIP = 30; // the SDK's DEFAULT_SLIPPAGE_BPS
    uint256 internal constant LOSS = 180; // DEFAULT_MAX_ORACLE_DEVIATION_BPS + slippage
    /// @dev Twice what the old shape's partial sale and wallet close tripped on (raw/hunt-settle.md: ~1,000 NVDA).
    uint256 internal constant DONATION = 2_000e18;

    /* HELPERS */

    function _router() internal view returns (address) {
        return d.uniswap.universalRouter;
    }

    function _donate(uint256 amount) internal {
        deal(address(nvda()), attacker, amount);
        vm.prank(attacker);
        nvda().transfer(_router(), amount);
    }

    /// @dev swap.ts oracleFloorX36(price, "sellCollateral", LOSS) and oracleMinOut.
    function _floor() internal view returns (uint256) {
        return IOracle(mp().oracle).price() * (10_000 - LOSS) / 10_000;
    }

    function _minLoanOut(uint256 sell) internal returns (uint256) {
        uint256 planned = quote(NVDA, address(nvda()), sell) * (10_000 - SLIP) / 10_000;
        uint256 oracleMin = (sell * _floor() + 1e36 - 1) / 1e36;
        return planned > oracleMin ? planned : oracleMin;
    }

    /// @dev planDecrease's partial sale through accountReduceTx: a third of the collateral, two fifths of the debt,
    /// the router floor at the oracle floor. `exact`: the new shape (settle what's sold, sweep the rest back), else
    /// the old one (settle the router's balance).
    function _partialSale(bool exact) internal returns (SkateAccount.ReduceParams memory p) {
        uint256 sell = pos(NVDA, acct).collateral / 3;
        uint256 minLoanOut = _minLoanOut(sell);
        SkateBundles.Bounds memory b = SkateBundles.Bounds(minLoanOut, _floor());
        uint256 deadline = block.timestamp + DEADLINE;
        p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: pos(NVDA, acct).borrowShares * 2 / 5,
            collateralToSell: sell,
            minLoanOut: minLoanOut,
            maxOracleDeviationBps: uint16(LOSS),
            withdrawRest: false,
            deadline: deadline,
            swap: Swap({
                target: _router(),
                spender: address(0),
                prefund: true,
                data: exact
                    ? SkateBundles.saleCalldata(market(NVDA).poolKey, address(nvda()), sell, b, acct, deadline)
                    : SkateBundles.swapCalldata(market(NVDA).poolKey, address(nvda()), b, acct, deadline)
            })
        });
    }

    function _reduce(SkateAccount.ReduceParams memory p) internal returns (bool ok, bytes4 sel) {
        vm.prank(user);
        bytes memory ret;
        (ok, ret) = acct.call(abi.encodeCall(SkateAccount.reduce, (p)));
        if (!ok && ret.length >= 4) sel = bytes4(ret);
    }

    /* ACCOUNT SALES */

    // F-02: a partial sale with 2,000 NVDA parked in the router. The old shape sells the donation too and V4Router's
    // per-hop floor refuses it; the new shape sells what the account sold, and the donation comes back with the sweep
    // and goes on to the owner, leaving nothing in the router or the account.
    function test_F02_partialSaleIgnoresARouterDonation() public {
        openFirst(10e18, 30_000);
        SkateAccount.ReduceParams memory old = _partialSale(false);
        SkateAccount.ReduceParams memory exact = _partialSale(true);
        _donate(DONATION);

        (bool ok, bytes4 sel) = _reduce(old);
        assertFalse(ok, "the old shape sells the donation");
        assertEq(sel, IV4Router.V4TooLittleReceivedPerHopSingle.selector);

        uint256 held = pos(NVDA, acct).collateral;
        uint256 wallet = nvda().balanceOf(user);
        uint256 usdgWallet = usdg().balanceOf(user);
        (ok,) = _reduce(exact);
        assertTrue(ok, "the new shape lands");
        assertEq(pos(NVDA, acct).collateral, held - exact.collateralToSell, "sold what was planned");
        assertEq(nvda().balanceOf(user) - wallet, DONATION, "the donation went back to the account, then its owner");
        assertGt(usdg().balanceOf(user), usdgWallet, "the proceeds over the repayment and fee too");
        assertEq(nvda().balanceOf(_router()), 0, "nothing left in the router");
        assertEq(usdg().balanceOf(_router()), 0);
        assertEq(nvda().balanceOf(acct), 0, "nothing left in the account");
        assertEq(usdg().balanceOf(acct), 0);
    }

    // F-02: with no donation the new shape sells exactly the same: what a partial sale gets is the same either way.
    function test_F02_partialSaleSameWithoutADonation() public {
        openFirst(10e18, 30_000);
        SkateAccount.ReduceParams memory old = _partialSale(false);
        SkateAccount.ReduceParams memory exact = _partialSale(true);
        uint256 s = vm.snapshotState();
        uint256 wallet = usdg().balanceOf(user);
        (bool ok,) = _reduce(old);
        assertTrue(ok);
        uint256 gotOld = usdg().balanceOf(user) - wallet;
        vm.revertToState(s);
        (ok,) = _reduce(exact);
        assertTrue(ok);
        assertEq(usdg().balanceOf(user) - wallet, gotOld);
    }

    // F-02: a whole close still settles the router's balance (its size is the account's when it lands), so a donation
    // past its slack reverts it. The app reads the router's collateral first and, finding some, sweeps it to the
    // wallet (anyone may): then the close lands, and whoever parked it has lost it to the owner.
    function test_F02_wholeCloseLandsOnceTheOwnerSweepsTheRouter() public {
        openFirst(10e18, 30_000);
        uint256 col = pos(NVDA, acct).collateral;
        uint256 minLoanOut = _minLoanOut(col);
        uint256 perUnit = minLoanOut * 1e36 / col;
        uint256 minPrice = perUnit > _floor() ? perUnit : _floor();
        SkateAccount.ReduceParams memory p = SkateAccount.ReduceParams({
            market: mp(),
            repayShares: type(uint256).max,
            collateralToSell: type(uint256).max,
            minLoanOut: 1,
            maxOracleDeviationBps: uint16(LOSS),
            withdrawRest: false,
            deadline: block.timestamp + DEADLINE,
            swap: Swap({
                target: _router(),
                spender: address(0),
                prefund: true,
                data: SkateBundles.swapCalldata(
                    market(NVDA).poolKey,
                    address(nvda()),
                    SkateBundles.Bounds(1, minPrice),
                    acct,
                    block.timestamp + DEADLINE
                )
            })
        });
        _donate(DONATION);
        (bool ok, bytes4 sel) = _reduce(p);
        assertFalse(ok);
        assertEq(sel, IV4Router.V4TooLittleReceivedPerHopSingle.selector);

        // sweepRouterTx: SWEEP the router's NVDA to the owner's wallet.
        uint256 wallet = nvda().balanceOf(user);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(address(nvda()), user, uint256(0));
        vm.prank(user);
        (ok,) = _router().call(
            abi.encodeWithSignature(
                "execute(bytes,bytes[],uint256)", abi.encodePacked(uint8(Commands.SWEEP)), inputs, block.timestamp
            )
        );
        assertTrue(ok, "sweep");
        assertEq(nvda().balanceOf(user) - wallet, DONATION);

        (ok,) = _reduce(p);
        assertTrue(ok, "the close lands");
        assertEq(pos(NVDA, acct).borrowShares, 0);
        assertEq(nvda().balanceOf(_router()), 0);
    }

    /* WALLET BUNDLES */

    // F-02: the wallet close bundle (buildDeleverageBundle) sells exactly the collateral it planned and sweeps the rest
    // of the router's to the wallet: the donation no longer reverts it and ends up with the user.
    function test_F02_walletCloseBundleIgnoresARouterDonation() public {
        openPosition(NVDA, 10e18, 30_000);
        uint256 col = pos(NVDA, user).collateral;
        SkateBundles.Bounds memory b = SkateBundles.Bounds(_minLoanOut(col), _floor());
        Call[] memory old = SkateBundles.deleverage(ctx(NVDA, user), type(uint256).max, type(uint256).max, b, false);
        Call[] memory exact =
            SkateBundles.deleverage(ctx(NVDA, user), type(uint256).max, type(uint256).max, col, b, false);
        _donate(DONATION);

        vm.prank(user);
        (bool ok,) = address(d.bundler3)
            .call(abi.encodeWithSignature("multicall((address,bytes,uint256,bool,bytes32)[])", old));
        assertFalse(ok, "the old shape sells the donation");

        uint256 wallet = nvda().balanceOf(user);
        vm.prank(user);
        (ok,) = address(d.bundler3)
            .call(abi.encodeWithSignature("multicall((address,bytes,uint256,bool,bytes32)[])", exact));
        assertTrue(ok, "the new shape lands");
        assertEq(pos(NVDA, user).collateral, 0);
        assertEq(pos(NVDA, user).borrowShares, 0);
        assertEq(nvda().balanceOf(user) - wallet, DONATION, "the donation went to the wallet");
        assertEq(nvda().balanceOf(_router()), 0);
        assertEq(nvda().balanceOf(address(d.generalAdapter1)), 0);
        assertEq(usdg().balanceOf(address(d.generalAdapter1)), 0);
    }
}
