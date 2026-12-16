// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {GuardedSponsor} from "../src/GuardedSponsor.sol";
import {Call, PaymentContext, ISponsorRegistry} from "../src/interfaces/ISponsor.sol";

/// End-to-end parity: payerData built by the TypeScript SDK (src/voucher.ts, via scripts/gen-fixtures.ts)
/// is accepted by the contract deployed at the fixture address on the Pharos Atlantic chain id.
contract VoucherParityTest is TestBase {
    string j;
    GuardedSponsor sponsor;
    address owner = address(0x0123);

    function setUp() public {
        j = vm.readFile("test/fixtures/voucher.json");
        vm.chainId(vm.parseJsonUint(j, ".chainId"));
        vm.warp(1_000_000);
        vm.roll(100);

        GuardedSponsor.Limits memory lim = GuardedSponsor.Limits(10 gwei, 1 gwei, 1 days, 10, 1 ether, 0, 10 ether);
        // Run the constructor at the fixture address so the EIP-712 domain matches the TypeScript side.
        address at = vm.parseJsonAddress(j, ".verifyingContract");
        vm.etch(
            at,
            abi.encodePacked(
                type(GuardedSponsor).creationCode, abi.encode(ISponsorRegistry(address(0xdead)), owner, lim)
            )
        );
        (bool ok, bytes memory runtime) = at.call("");
        require(ok, "constructor");
        vm.etch(at, runtime);
        sponsor = GuardedSponsor(payable(at));

        bytes memory data = vm.parseJsonBytes(j, ".data");
        vm.prank(owner);
        sponsor.setRule(vm.parseJsonAddress(j, ".to"), bytes4(data), true, 500_000, 0);
        vm.prank(owner);
        sponsor.setVoucherSigner(vm.parseJsonAddress(j, ".signer"));
        (bytes32 root, bytes32 seed) = (vm.parseJsonBytes32(j, ".pqRoot"), vm.parseJsonBytes32(j, ".pqPubSeed"));
        vm.prank(owner);
        sponsor.setPqRoot(root, seed, uint8(vm.parseJsonUint(j, ".pqHeight")));
    }

    function ctx(bytes memory payerData) internal view returns (PaymentContext memory c) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(vm.parseJsonAddress(j, ".to"), 0, vm.parseJsonBytes(j, ".data"));
        c = PaymentContext(
            block.chainid,
            vm.parseJsonAddress(j, ".sender"),
            0,
            uint64(vm.parseJsonUint(j, ".gasLimit")),
            vm.parseJsonUint(j, ".maxFeePerGas"),
            0,
            calls,
            payerData
        );
    }

    function test_typescriptEcdsaVoucherAccepted() public {
        PaymentContext memory c = ctx(vm.parseJsonBytes(j, ".ecdsaPayerData"));
        (, GuardedSponsor.Voucher memory v,) = abi.decode(c.payerData, (uint8, GuardedSponsor.Voucher, bytes));
        assertEq(sponsor.voucherDigest(c, c.calls[0], v), vm.parseJsonBytes32(j, ".ecdsaDigest"), "same EIP-712 digest");
        vm.prank(c.sender);
        assertTrue(sponsor.willPay(c), "TS-built ECDSA voucher accepted");
    }

    function test_typescriptWotsVoucherAccepted() public {
        PaymentContext memory c = ctx(vm.parseJsonBytes(j, ".wotsPayerData"));
        (, GuardedSponsor.Voucher memory v,) = abi.decode(c.payerData, (uint8, GuardedSponsor.Voucher, bytes));
        assertEq(sponsor.voucherDigest(c, c.calls[0], v), vm.parseJsonBytes32(j, ".wotsDigest"), "same EIP-712 digest");
        vm.prank(c.sender);
        assertTrue(sponsor.willPay(c), "TS-built post-quantum voucher accepted");
        vm.prank(c.sender);
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        sponsor.willPay(c);
    }
}
