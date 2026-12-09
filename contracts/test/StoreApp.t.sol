// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {StoreApp} from "../src/examples/StoreApp.sol";

contract StoreAppTest is TestBase {
    StoreApp app = new StoreApp();

    function testFuzz_storesAnyNonZero(uint256 x, address who) public {
        vm.assume(x != 0);
        vm.prank(who);
        app.store(x);
        assertEq(app.value(), x, "stored");
    }

    function test_zeroReverts() public {
        app.store(7);
        vm.expectRevert(bytes("zero"));
        app.store(0);
        assertEq(app.value(), 7, "a revert leaves state unchanged");
    }
}
