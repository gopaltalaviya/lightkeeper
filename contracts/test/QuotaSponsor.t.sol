// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {QuotaSponsor} from "../src/QuotaSponsor.sol";
import {Call, PaymentContext, ISponsorRegistry} from "../src/interfaces/ISponsor.sol";
import {MockRegistry, DemoApp} from "./mocks/LocalDev.sol";

contract QuotaSponsorTest is TestBase {
    QuotaSponsor sponsor;
    MockRegistry registry;
    DemoApp app;

    address owner = address(0x0123);
    address A = address(0xA);
    address B = address(0xB);
    address C = address(0xC);

    uint64 constant MAX_GAS = 200_000;
    uint64 constant FEE_CAP = 2 gwei;
    bytes4 constant BUMP = DemoApp.bump.selector;

    function setUp() public {
        registry = new MockRegistry();
        app = new DemoApp();
        sponsor = new QuotaSponsor(ISponsorRegistry(address(registry)), owner, FEE_CAP);
        vm.startPrank(owner);
        sponsor.setRule(address(app), BUMP, true, MAX_GAS);
        sponsor.setQuota(A, QuotaSponsor.Quota(0, 0, 0), 3, uint128(3) * MAX_GAS * FEE_CAP);
        sponsor.setQuota(B, QuotaSponsor.Quota(0, 0, 0), 3, uint128(3) * MAX_GAS * FEE_CAP);
        vm.stopPrank();
    }

    function ctx(address sender, address to, bytes memory data, uint256 value, uint64 gas, uint256 fee)
        internal
        view
        returns (PaymentContext memory c)
    {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(to, value, data);
        c = PaymentContext(block.chainid, sender, 0, gas, fee, 0, calls, "");
    }

    function valid(address sender) internal view returns (PaymentContext memory) {
        return ctx(sender, address(app), abi.encodeCall(DemoApp.bump, (1)), 0, MAX_GAS, FEE_CAP);
    }

    function pay(PaymentContext memory c) internal returns (bool ok) {
        vm.prank(c.sender);
        ok = sponsor.willPay(c);
    }

    function reason(PaymentContext memory c) internal returns (QuotaSponsor.Reason r) {
        vm.prank(c.sender);
        (r,) = sponsor.explain(c);
    }

    // ------------------------------------------------------------ interface
    function test_supportsISponsorAndErc165() public view {
        assertTrue(sponsor.supportsInterface(0x1e0cf379), "ISponsor");
        assertTrue(sponsor.supportsInterface(0x01ffc9a7), "ERC-165");
        assertTrue(!sponsor.supportsInterface(0xffffffff), "not 0xffffffff");
        assertEq(uint32(sponsor.willPay.selector), uint32(0x1e0cf379), "willPay selector");
    }

    // ------------------------------------------------------------ approve and charge
    function test_approvesAndChargesOnlyTheSendersQuota() public {
        assertTrue(pay(valid(A)), "approved");
        (uint32 calls, uint128 wei_,) = sponsor.quotas(A);
        assertEq(calls, 2, "one call spent");
        assertEq(wei_, uint256(2) * MAX_GAS * FEE_CAP, "worst case spent");
        (calls, wei_,) = sponsor.quotas(B);
        assertEq(calls, 3, "B untouched");
    }

    function test_quotaRunsOutAfterItsCalls() public {
        assertTrue(pay(valid(A)) && pay(valid(A)) && pay(valid(A)), "three approved");
        assertTrue(!pay(valid(A)), "fourth declined");
        assertEq(uint8(reason(valid(A))), uint8(QuotaSponsor.Reason.NoCallsLeft), "reason");
    }

    function test_weiQuotaIsChargedAtTheWorstCase() public {
        vm.prank(owner);
        sponsor.setQuota(C, QuotaSponsor.Quota(0, 0, 0), 5, uint128(MAX_GAS) * FEE_CAP - 1);
        assertTrue(!pay(valid(C)), "one wei short of gasLimit * maxFee");
        assertEq(uint8(reason(valid(C))), uint8(QuotaSponsor.Reason.NoWeiLeft), "reason");
        PaymentContext memory cheaper = valid(C);
        cheaper.gasLimit = MAX_GAS / 2;
        assertTrue(pay(cheaper), "a lower gas limit reserves less");
    }

    // ------------------------------------------------------------ every decline is `false`, not a revert
    function test_declinesByReturningFalse() public {
        PaymentContext memory c;

        assertTrue(!pay(valid(C)), "no quota");
        assertEq(uint8(reason(valid(C))), uint8(QuotaSponsor.Reason.NoCallsLeft), "no quota reason");

        c = ctx(A, address(registry), abi.encodeCall(DemoApp.bump, (1)), 0, MAX_GAS, FEE_CAP);
        assertTrue(!pay(c), "other target");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.TargetNotAllowed), "target reason");

        c = ctx(A, address(app), abi.encodeWithSignature("n()"), 0, MAX_GAS, FEE_CAP);
        assertTrue(!pay(c), "other selector");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.TargetNotAllowed), "selector reason");

        c = ctx(A, address(app), abi.encodeCall(DemoApp.bump, (1)), 1, MAX_GAS, FEE_CAP);
        assertTrue(!pay(c), "value");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.ValueNotZero), "value reason");

        c = ctx(A, address(app), abi.encodeCall(DemoApp.bump, (1)), 0, MAX_GAS + 1, FEE_CAP);
        assertTrue(!pay(c), "gas over cap");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.GasCapExceeded), "gas reason");

        c = ctx(A, address(app), abi.encodeCall(DemoApp.bump, (1)), 0, MAX_GAS, FEE_CAP + 1);
        assertTrue(!pay(c), "fee over cap");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.FeeCapExceeded), "fee reason");

        c = ctx(A, address(app), hex"0102", 0, MAX_GAS, FEE_CAP);
        assertTrue(!pay(c), "short calldata");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.NoSelector), "selector-less reason");

        c = valid(A);
        c.chainId = block.chainid + 1;
        assertTrue(!pay(c), "other chain");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.WrongChain), "chain reason");

        c = valid(A);
        c.calls = new Call[](2);
        c.calls[0] = Call(address(app), 0, abi.encodeCall(DemoApp.bump, (1)));
        c.calls[1] = c.calls[0];
        assertTrue(!pay(c), "two calls");
        assertEq(uint8(reason(c)), uint8(QuotaSponsor.Reason.NotOneCall), "calls reason");

        c = valid(A);
        c.calls = new Call[](0);
        assertTrue(!pay(c), "no calls");

        vm.prank(C);
        assertTrue(!sponsor.willPay(valid(A)), "C names A as sender");

        vm.prank(owner);
        sponsor.setPaused(true);
        assertTrue(!pay(valid(A)), "paused");
        assertEq(uint8(reason(valid(A))), uint8(QuotaSponsor.Reason.Paused), "paused reason");

        (uint32 calls,,) = sponsor.quotas(A);
        assertEq(calls, 3, "no decline spent quota");
    }

    /// Any context, from any caller: willPay returns a bool and never reverts.
    function testFuzz_neverReverts(
        address caller,
        address sender,
        address to,
        uint256 value,
        bytes calldata data,
        uint64 gas,
        uint256 fee,
        uint256 chainId
    ) public {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(to, value, data);
        PaymentContext memory c = PaymentContext(chainId, sender, 0, gas, fee, 0, calls, "");
        vm.prank(caller);
        (bool ok,) = address(sponsor).call(abi.encodeCall(QuotaSponsor.willPay, (c)));
        assertTrue(ok, "willPay reverted");
    }

    function testFuzz_validSenderNeverReverts(uint64 gas, uint256 fee, uint256 value) public {
        PaymentContext memory c = ctx(A, address(app), abi.encodeCall(DemoApp.bump, (1)), value, gas, fee);
        vm.prank(A);
        (bool ok,) = address(sponsor).call(abi.encodeCall(QuotaSponsor.willPay, (c)));
        assertTrue(ok, "willPay reverted");
    }

    // ------------------------------------------------------------ Atlantic rules, checked mechanically
    /// An approval writes exactly one storage slot: the sender's own quota.
    function test_approvalWritesOnlyTheSendersSlot() public {
        vm.record();
        assertTrue(pay(valid(A)), "approved");
        (, bytes32[] memory writes) = vm.accesses(address(sponsor));
        bytes32 slotA = keccak256(abi.encode(A, uint256(3))); // quotas is storage slot 3 (forge inspect storageLayout)
        assertEq(writes.length, 1, "one write");
        assertEq(writes[0], slotA, "the sender's quota slot");
    }

    function test_declineWritesNothing() public {
        vm.record();
        assertTrue(!pay(valid(C)), "declined");
        (, bytes32[] memory writes) = vm.accesses(address(sponsor));
        assertEq(writes.length, 0, "no writes");
    }

    /// The runtime code contains no BLOCKHASH (0x40), TIMESTAMP (0x42) or NUMBER (0x43) instruction.
    function test_noBlockClockOpcodes() public view {
        bytes memory code = address(sponsor).code;
        // Drop the CBOR metadata: its length is in the last two bytes.
        uint256 end = code.length - 2 - (uint256(uint8(code[code.length - 2])) << 8 | uint8(code[code.length - 1]));
        for (uint256 i = 0; i < end; i++) {
            uint8 op = uint8(code[i]);
            require(op != 0x40 && op != 0x42 && op != 0x43, "block clock opcode in runtime code");
            if (op >= 0x60 && op <= 0x7f) i += op - 0x5f; // skip PUSH data
        }
    }

    // ------------------------------------------------------------ admin
    function test_setQuotaIsCompareAndSet_aRetriedGrantCannotRestoreSpentQuota() public {
        assertTrue(pay(valid(A)), "spend one");
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(QuotaSponsor.QuotaChanged.selector, 2, uint128(2) * MAX_GAS * FEE_CAP, 1)
        );
        sponsor.setQuota(A, QuotaSponsor.Quota(0, 0, 0), 3, uint128(3) * MAX_GAS * FEE_CAP);
    }

    /// Spent back to exactly (0, 0): the replayed first grant still fails, because the version moved.
    function test_replayedGrantFailsEvenAfterSpendingBackToTheStartValues() public {
        assertTrue(pay(valid(A)) && pay(valid(A)) && pay(valid(A)), "spend all");
        (uint32 calls, uint128 wei_, uint64 version) = sponsor.quotas(A);
        assertEq(calls, 0, "calls 0");
        assertEq(wei_, 0, "wei 0");
        assertEq(version, 1, "one grant");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(QuotaSponsor.QuotaChanged.selector, 0, 0, 1));
        sponsor.setQuota(A, QuotaSponsor.Quota(0, 0, 0), 3, uint128(3) * MAX_GAS * FEE_CAP);
        vm.prank(owner);
        sponsor.setQuota(A, QuotaSponsor.Quota(0, 0, 1), 1, uint128(MAX_GAS) * FEE_CAP);
        assertTrue(pay(valid(A)), "a deliberate new grant works");
    }

    /// Any approved context under the caps: quota only ever goes down, by one call and the worst case.
    function testFuzz_approvalChargesExactlyTheWorstCase(uint64 gas, uint256 fee) public {
        gas = uint64(bound(gas, 0, MAX_GAS));
        fee = bound(fee, 0, FEE_CAP);
        PaymentContext memory c = ctx(A, address(app), abi.encodeCall(DemoApp.bump, (1)), 0, gas, fee);
        (uint32 calls0, uint128 wei0,) = sponsor.quotas(A);
        assertTrue(pay(c), "approved under the caps");
        (uint32 calls1, uint128 wei1,) = sponsor.quotas(A);
        assertEq(calls1, calls0 - 1, "one call");
        assertEq(wei1, wei0 - uint256(gas) * fee, "worst case");
    }

    function bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + x % (hi - lo + 1);
    }

    function test_claimToARejectingRecipientReverts() public {
        vm.deal(B, 1 ether);
        vm.prank(B);
        sponsor.fund{value: 1 ether}();
        vm.startPrank(owner);
        sponsor.requestWithdraw(1 ether);
        vm.roll(block.number + registry.getWithdrawDelayBlocks());
        vm.expectRevert(QuotaSponsor.TransferFailed.selector);
        sponsor.claimWithdraw(payable(address(app))); // DemoApp has no receive()
        vm.stopPrank();
    }

    function test_ownershipMovesInTwoSteps() public {
        vm.prank(owner);
        sponsor.proposeOwner(B);
        assertTrue(sponsor.owner() == owner, "not yet");
        vm.prank(C);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.acceptOwner();
        vm.prank(B);
        sponsor.acceptOwner();
        assertTrue(sponsor.owner() == B, "moved");
        vm.prank(owner);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setPaused(true);
    }

    function test_onlyOwnerAdmin() public {
        vm.startPrank(A);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setRule(address(app), BUMP, true, 1e6);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setQuota(A, QuotaSponsor.Quota(3, uint128(3) * MAX_GAS * FEE_CAP, 1), 100, 1 ether);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setPaused(true);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setRegistryMaxGasPrice(1);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.setMaxFeePerGas(1);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.requestWithdraw(1);
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.claimWithdraw(payable(A));
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.sweep(payable(A));
        vm.expectRevert(QuotaSponsor.OnlyOwner.selector);
        sponsor.proposeOwner(A);
        vm.stopPrank();
    }

    function test_vaultPriceNeverAboveTheFeeCap() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(QuotaSponsor.GasPriceAboveFeeCap.selector, FEE_CAP + 1, FEE_CAP));
        sponsor.setRegistryMaxGasPrice(FEE_CAP + 1);
        sponsor.setRegistryMaxGasPrice(FEE_CAP);
        assertEq(registry.maxGasPriceOf(address(sponsor)), FEE_CAP, "vault price set");
        vm.expectRevert(abi.encodeWithSelector(QuotaSponsor.GasPriceAboveFeeCap.selector, FEE_CAP, FEE_CAP - 1));
        sponsor.setMaxFeePerGas(FEE_CAP - 1);
        sponsor.setRegistryMaxGasPrice(1 gwei);
        sponsor.setMaxFeePerGas(1 gwei);
        assertEq(sponsor.maxFeePerGas(), 1 gwei, "lowered after the vault price");
        vm.stopPrank();
    }

    function test_fundWithdrawClaimAndReceive() public {
        vm.deal(B, 5 ether);
        vm.prank(B);
        sponsor.fund{value: 2 ether}();
        assertEq(registry.lockedBalanceOf(address(sponsor)), 2 ether, "locked for the sponsor");

        vm.startPrank(owner);
        sponsor.requestWithdraw(2 ether);
        address payable to = payable(address(0xBEEF));
        vm.roll(block.number + registry.getWithdrawDelayBlocks());
        sponsor.claimWithdraw(to);
        assertEq(to.balance, 2 ether, "claimed and forwarded");

        vm.stopPrank();
        vm.prank(B);
        (bool ok,) = address(sponsor).call{value: 1 ether}("");
        assertTrue(ok, "receive");
        vm.prank(owner);
        sponsor.sweep(to);
        assertEq(to.balance, 3 ether, "swept");
    }

    function test_rejectsZeroAddresses() public {
        vm.expectRevert(QuotaSponsor.ZeroAddress.selector);
        new QuotaSponsor(ISponsorRegistry(address(0)), owner, FEE_CAP);
        vm.expectRevert(QuotaSponsor.ZeroAddress.selector);
        new QuotaSponsor(ISponsorRegistry(address(registry)), address(0), FEE_CAP);
        vm.prank(owner);
        vm.expectRevert(QuotaSponsor.ZeroAddress.selector);
        sponsor.proposeOwner(address(0));
    }

    function test_emitsSponsoredWithGuardedSponsorsSignature() public {
        vm.expectEmit(true, true, false, true, address(sponsor));
        emit QuotaSponsor.Sponsored(A, address(app), BUMP, 0, uint256(MAX_GAS) * FEE_CAP);
        assertTrue(pay(valid(A)), "approved");
    }
}
