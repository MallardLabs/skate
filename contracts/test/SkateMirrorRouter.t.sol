// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SkateMockToken} from "../src/mocks/SkateMockToken.sol";
import {SkateMirrorRouter} from "../src/mocks/SkateMirrorRouter.sol";

contract SkateMirrorRouterTest is Test {
    SkateMockToken internal usdc;
    SkateMockToken internal stock;
    SkateMirrorRouter internal router;
    address internal user = makeAddr("user");
    address internal keeper = makeAddr("keeper");

    /// $200 a share for an 8-decimal token against 6-decimal USDC: 2 USDC units per stock unit, scaled 1e36.
    uint256 internal constant MID = 2e36;

    function setUp() public {
        vm.warp(1_790_000_000);
        usdc = new SkateMockToken("USD Coin", "USDC", 6, 0, address(this));
        stock = new SkateMockToken("Stock", "STKc", 8, 0, address(this));
        router = new SkateMirrorRouter(address(usdc), 6, address(this));
        usdc.setMinter(address(router), true);
        stock.setMinter(address(router), true);
        router.setSetter(keeper, true);
        _set(MID, 0.001e18, 0.002e18, 0.04e18 / 1_000_000, 0.05e18 / 1_000_000);
        usdc.mint(user, 1_000_000e6);
        stock.mint(user, 10_000e8);
    }

    /// Spreads in WAD; slopes per whole USDC (0.04e18 / 1e6: 4% per $1M).
    function _set(uint256 mid, uint64 buySpread, uint64 sellSpread, uint64 buySlope, uint64 sellSlope) internal {
        address[] memory c = new address[](1);
        SkateMirrorRouter.Quote[] memory q = new SkateMirrorRouter.Quote[](1);
        c[0] = address(stock);
        q[0] = SkateMirrorRouter.Quote(mid, buySpread, sellSpread, buySlope, sellSlope, 0);
        vm.prank(keeper);
        router.setQuotes(c, q);
    }

    function test_quote_buyPaysTheMidLessSpreadAndSize() public view {
        // $10k: 0.1% spread + 0.04% for size = 0.14% off 50 shares.
        assertEq(router.quote(address(usdc), address(stock), 10_000e6), 49.93e8);
        // $100k: 0.1% + 0.4%.
        assertEq(router.quote(address(usdc), address(stock), 100_000e6), 497.5e8);
    }

    function test_quote_saleIsPricedOnItsValue() public view {
        // 50 shares = $10k: 0.2% spread + 0.05% for size.
        assertEq(router.quote(address(stock), address(usdc), 50e8), 9_975e6);
    }

    function test_quoteIn_isTheLeastThatBuysEnough() public view {
        uint256 want = 400e8;
        uint256 a = router.quoteIn(address(usdc), address(stock), want);
        assertGe(router.quote(address(usdc), address(stock), a), want);
        assertLt(router.quote(address(usdc), address(stock), a - 1), want);
        uint256 s = router.quoteIn(address(stock), address(usdc), 25_000e6);
        assertGe(router.quote(address(stock), address(usdc), s), 25_000e6);
        assertLt(router.quote(address(stock), address(usdc), s - 1), 25_000e6);
    }

    function test_quote_refusesPastMaxCost() public {
        // 4% per $1M reaches 50% near $12.5M.
        vm.expectRevert(SkateMirrorRouter.TooBig.selector);
        router.quote(address(usdc), address(stock), 13_000_000e6);
        vm.expectRevert(SkateMirrorRouter.TooBig.selector);
        router.quoteIn(address(usdc), address(stock), 100_000e8);
    }

    function test_quote_refusesAStaleQuoteAndAnUnknownPair() public {
        skip(1 hours + 1);
        vm.expectRevert(SkateMirrorRouter.StaleQuote.selector);
        router.quote(address(usdc), address(stock), 1e6);
        vm.expectRevert(SkateMirrorRouter.UnknownPair.selector);
        router.quote(address(stock), address(stock), 1e6);
    }

    function test_swap_pullsTheApprovalAndMintsTheOutput() public {
        uint256 out = router.quote(address(usdc), address(stock), 10_000e6);
        vm.startPrank(user);
        usdc.approve(address(router), 10_000e6);
        router.swap(address(usdc), address(stock), 10_000e6, out, 0, user, block.timestamp);
        vm.stopPrank();
        assertEq(stock.balanceOf(user), 10_000e8 + out);
        assertEq(usdc.balanceOf(address(router)), 10_000e6);
    }

    function test_swap_maxSellsWhatWasApproved() public {
        vm.startPrank(user);
        stock.approve(address(router), 50e8);
        uint256 out = router.swap(address(stock), address(usdc), type(uint256).max, 1, 0, user, block.timestamp);
        vm.stopPrank();
        assertEq(out, 9_975e6);
        assertEq(stock.balanceOf(user), 9_950e8);
    }

    function test_swap_holdsItsFloorsAndDeadline() public {
        vm.startPrank(user);
        usdc.approve(address(router), 10_000e6);
        vm.expectRevert(abi.encodeWithSelector(SkateMirrorRouter.TooLittleReceived.selector, 49.93e8, 50e8));
        router.swap(address(usdc), address(stock), 10_000e6, 50e8, 0, user, block.timestamp);
        // Per unit: 49.93e8 / 10_000e6 x 1e36 is under a floor of 0.5e36.
        vm.expectRevert(abi.encodeWithSelector(SkateMirrorRouter.TooLittleReceived.selector, 49.93e8, 1));
        router.swap(address(usdc), address(stock), 10_000e6, 1, 0.5e36, user, block.timestamp);
        vm.expectRevert(SkateMirrorRouter.Expired.selector);
        router.swap(address(usdc), address(stock), 10_000e6, 1, 0, user, block.timestamp - 1);
        vm.stopPrank();
    }

    function test_setQuotes_isSettersOnlyAndBounded() public {
        address[] memory c = new address[](1);
        SkateMirrorRouter.Quote[] memory q = new SkateMirrorRouter.Quote[](1);
        c[0] = address(stock);
        q[0] = SkateMirrorRouter.Quote(MID, 0.2e18, 0, 0, 0, 0);
        vm.expectRevert(SkateMirrorRouter.NotSetter.selector);
        vm.prank(user);
        router.setQuotes(c, q);
        vm.expectRevert(SkateMirrorRouter.BadQuote.selector);
        vm.prank(keeper);
        router.setQuotes(c, q);
    }
}
