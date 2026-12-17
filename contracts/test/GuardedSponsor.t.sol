// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {WotsSigner} from "./utils/WotsSigner.sol";
import {GuardedSponsor} from "../src/GuardedSponsor.sol";
import {Call, PaymentContext, ISponsorRegistry} from "../src/interfaces/ISponsor.sol";
import {MockRegistry} from "./mocks/LocalDev.sol";

contract Counter {
    uint256 public n;

    function bump(uint256 x) external {
        require(x > 0, "zero");
        n += x;
    }

    function other() external {}
}

contract GuardedSponsorTest is TestBase {
    GuardedSponsor sponsor;
    Counter app;
    WotsSigner pq;
    WotsSigner admin;

    uint256 constant SIGNER_PK = 0xA11CE;
    uint256 constant A_PK = 0xA;
    uint256 constant B_PK = 0xB;
    uint256 constant C_PK = 0xC;
    address A;
    address B;
    address C;
    address owner = address(0x0123);

    uint64 constant MAX_GAS = 150_000;
    uint64 constant MAX_FEE = 10 gwei;
    uint64 constant MAX_PRIO = 1 gwei;

    function setUp() public {
        A = vm.addr(A_PK);
        B = vm.addr(B_PK);
        C = vm.addr(C_PK);
        vm.warp(1_000_000);
        vm.roll(100);

        GuardedSponsor.Limits memory lim = GuardedSponsor.Limits({
            maxFeePerGas: MAX_FEE,
            maxPriorityFeePerGas: MAX_PRIO,
            periodSeconds: 1 days,
            maxCallsPerPeriod: 5,
            maxWeiPerPeriod: uint128(5) * MAX_GAS * MAX_FEE,
            cooldownBlocks: 0,
            poolWeiPerPeriod: uint128(20) * MAX_GAS * MAX_FEE
        });
        sponsor = new GuardedSponsor(ISponsorRegistry(address(0xdead)), owner, lim);
        app = new Counter();
        pq = new WotsSigner(keccak256("pq voucher seed"), 3);
        admin = new WotsSigner(keccak256("pq admin seed"), 2);

        vm.prank(owner);
        sponsor.setRule(address(app), Counter.bump.selector, true, MAX_GAS, 0);
        vm.prank(owner);
        sponsor.setAllowlisted(A, true);
        vm.prank(owner);
        sponsor.setAllowlisted(B, true);
        vm.prank(owner);
        sponsor.setVoucherSigner(vm.addr(SIGNER_PK));
        (bytes32 pr, bytes32 ps, bytes32 ar, bytes32 as_) = (pq.root(), pq.pubSeed(), admin.root(), admin.pubSeed());
        vm.prank(owner);
        sponsor.setPqRoot(pr, ps, 3);
        vm.prank(owner);
        sponsor.setAdminRoot(ar, as_, 2);
    }

    // ------------------------------------------------------------ helpers
    function ctxFor(
        address sender,
        address to,
        bytes memory data,
        uint64 gas,
        uint256 fee,
        uint256 prio,
        bytes memory payerData
    ) internal view returns (PaymentContext memory ctx) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(to, 0, data);
        ctx = PaymentContext(block.chainid, sender, 0, gas, fee, prio, calls, payerData);
    }

    function bumpCtx(address sender, bytes memory payerData) internal view returns (PaymentContext memory) {
        return ctxFor(sender, address(app), abi.encodeCall(Counter.bump, (1)), 100_000, 2 gwei, 0, payerData);
    }

    function voucher(uint8 kind, uint256 nonce) internal view returns (GuardedSponsor.Voucher memory) {
        return GuardedSponsor.Voucher(
            kind,
            uint64(block.timestamp + 600),
            nonce,
            uint64(block.timestamp + 3600),
            3,
            uint128(3) * MAX_GAS * MAX_FEE
        );
    }

    function ecdsaPayerData(PaymentContext memory ctx, GuardedSponsor.Voucher memory v, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = sponsor.voucherDigest(ctx, ctx.calls[0], v);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encode(uint8(1), v, abi.encodePacked(r, s, vv));
    }

    function wotsPayerData(PaymentContext memory ctx, GuardedSponsor.Voucher memory v)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = sponsor.voucherDigest(ctx, ctx.calls[0], v);
        (bytes32[67] memory chains, bytes32[] memory path) = pq.sign(uint32(v.nonce), digest);
        return abi.encode(uint8(2), v, abi.encode(GuardedSponsor.WotsSig(uint32(v.nonce), chains, path)));
    }

    function pay(address as_, PaymentContext memory ctx) internal returns (bool) {
        vm.prank(as_);
        return sponsor.willPay(ctx);
    }

    // ------------------------------------------------------------ ERC-165 (registry probes)
    function test_erc165Probes() public view {
        assertTrue(sponsor.supportsInterface(0x01ffc9a7), "erc165");
        assertTrue(!sponsor.supportsInterface(0xffffffff), "ffffffff");
        assertTrue(sponsor.supportsInterface(0x1e0cf379), "isponsor");
    }

    // ------------------------------------------------------------ happy path + control
    function test_allowlistedSenderIsSponsored() public {
        assertTrue(pay(A, bumpCtx(A, "")), "A sponsored");
        assertTrue(pay(B, bumpCtx(B, "")), "B control");
        (, uint32 calls,,) = sponsor.budgets(A);
        assertEq(calls, 1, "A charged once");
    }

    // ------------------------------------------------------------ boundary A: identity and call isolation
    function test_rejectsContextForAnotherSender() public {
        vm.expectRevert(GuardedSponsor.NotSender.selector);
        pay(C, bumpCtx(A, "")); // C claims to be A
    }

    function test_rejectsUnauthorisedSender() public {
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, bumpCtx(C, ""));
    }

    function test_rejectsStolenVoucher() public {
        // A's voucher replayed by C: the digest binds the sender, so it no longer verifies.
        PaymentContext memory aCtx = bumpCtx(A, "");
        bytes memory pd = ecdsaPayerData(aCtx, voucher(0, 1), SIGNER_PK);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, bumpCtx(C, pd));
    }

    function test_rejectsChangedSelector() public {
        PaymentContext memory ctx = ctxFor(A, address(app), abi.encodeCall(Counter.other, ()), 100_000, 2 gwei, 0, "");
        vm.expectRevert(
            abi.encodeWithSelector(GuardedSponsor.TargetNotAllowed.selector, address(app), Counter.other.selector)
        );
        pay(A, ctx);
    }

    function test_rejectsChangedTarget() public {
        PaymentContext memory ctx =
            ctxFor(A, address(0xBEEF), abi.encodeCall(Counter.bump, (1)), 100_000, 2 gwei, 0, "");
        vm.expectRevert(
            abi.encodeWithSelector(GuardedSponsor.TargetNotAllowed.selector, address(0xBEEF), Counter.bump.selector)
        );
        pay(A, ctx);
    }

    function test_rejectsVoucherWhenCallDataChanges() public {
        PaymentContext memory signed = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 7);
        bytes memory pd = ecdsaPayerData(signed, v, SIGNER_PK);
        PaymentContext memory changed =
            ctxFor(C, address(app), abi.encodeCall(Counter.bump, (999)), 100_000, 2 gwei, 0, pd);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, changed);
    }

    function test_rejectsNonzeroValue() public {
        PaymentContext memory ctx = bumpCtx(A, "");
        ctx.calls[0].value = 1;
        vm.expectRevert(GuardedSponsor.ValueCapExceeded.selector);
        pay(A, ctx);
    }

    function test_rejectsGasAboveCap() public {
        PaymentContext memory ctx =
            ctxFor(A, address(app), abi.encodeCall(Counter.bump, (1)), MAX_GAS + 1, 2 gwei, 0, "");
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.GasCapExceeded.selector, MAX_GAS + 1, MAX_GAS));
        pay(A, ctx);
    }

    function test_rejectsPriorityFeeDrain() public {
        PaymentContext memory ctx =
            ctxFor(A, address(app), abi.encodeCall(Counter.bump, (1)), 100_000, MAX_FEE, MAX_PRIO + 1, "");
        vm.expectRevert(GuardedSponsor.FeeCapExceeded.selector);
        pay(A, ctx);
    }

    function test_rejectedRequestsLeaveQuotasUntouched() public {
        vm.expectRevert(GuardedSponsor.NotSender.selector);
        pay(C, bumpCtx(A, ""));
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, bumpCtx(C, ""));
        (, uint32 a,,) = sponsor.budgets(A);
        (, uint32 b,,) = sponsor.budgets(B);
        assertEq(a + b, 0, "A and B untouched");
        assertEq(sponsor.poolWeiUsed(), 0, "pool untouched");
        assertTrue(pay(B, bumpCtx(B, "")), "B control still works");
    }

    // ------------------------------------------------------------ ECDSA vouchers
    function test_ecdsaVoucherOnceOnly() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(0, 42), SIGNER_PK);
        assertTrue(pay(C, ctx), "voucher accepted");
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        pay(C, ctx);
    }

    function test_ecdsaVoucherWrongSigner() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(0, 1), C_PK);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
    }

    function test_voucherExpiry() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(0, 2), SIGNER_PK);
        vm.warp(block.timestamp + 601);
        vm.expectRevert(GuardedSponsor.VoucherExpired.selector);
        pay(C, ctx);
    }

    // ------------------------------------------------------------ sessions
    function test_sessionOpensThenExhausts() public {
        PaymentContext memory open = bumpCtx(C, "");
        open.payerData = ecdsaPayerData(open, voucher(1, 3), SIGNER_PK); // 3 calls
        assertTrue(pay(C, open), "open");
        assertTrue(pay(C, bumpCtx(C, "")), "2nd");
        assertTrue(pay(C, bumpCtx(C, "")), "3rd");
        vm.expectRevert(GuardedSponsor.SessionExhausted.selector);
        pay(C, bumpCtx(C, ""));
    }

    // ------------------------------------------------------------ budgets
    function test_senderCallBudget() public {
        for (uint256 i; i < 5; ++i) pay(A, bumpCtx(A, ""));
        vm.expectRevert(GuardedSponsor.SenderBudgetExceeded.selector);
        pay(A, bumpCtx(A, ""));
        vm.warp(block.timestamp + 1 days);
        assertTrue(pay(A, bumpCtx(A, "")), "period reset");
    }

    function test_cooldown() public {
        GuardedSponsor.Limits memory l;
        (
            l.maxFeePerGas,
            l.maxPriorityFeePerGas,
            l.periodSeconds,
            l.maxCallsPerPeriod,
            l.maxWeiPerPeriod,,
            l.poolWeiPerPeriod
        ) = sponsor.limits();
        l.cooldownBlocks = 3;
        vm.prank(owner);
        sponsor.setLimits(l);
        pay(A, bumpCtx(A, ""));
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.Cooldown.selector, uint64(103)));
        pay(A, bumpCtx(A, ""));
        vm.roll(103);
        assertTrue(pay(A, bumpCtx(A, "")), "after cooldown");
    }

    function test_lastSlotGoesToExactlyOne() public {
        // Pool budget with room for exactly one more worst-case call; two senders race for it.
        GuardedSponsor.Limits memory l;
        (
            l.maxFeePerGas,
            l.maxPriorityFeePerGas,
            l.periodSeconds,
            l.maxCallsPerPeriod,
            l.maxWeiPerPeriod,
            l.cooldownBlocks,
        ) = sponsor.limits();
        l.poolWeiPerPeriod = uint128(100_000) * 2 gwei;
        l.maxWeiPerPeriod = l.poolWeiPerPeriod; // a sender cap may not exceed the pool
        vm.prank(owner);
        sponsor.setLimits(l);
        assertTrue(pay(A, bumpCtx(A, "")), "first wins");
        vm.expectRevert(GuardedSponsor.PoolBudgetExceeded.selector);
        pay(B, bumpCtx(B, ""));
    }

    // ------------------------------------------------------------ post-quantum vouchers
    function test_wotsVoucherAcceptedOnceAndBound() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 4);
        ctx.payerData = wotsPayerData(ctx, v);
        assertTrue(pay(C, ctx), "pq voucher accepted");
        assertTrue(sponsor.leafUsed(pq.root(), 4), "leaf burned");
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        pay(C, ctx);
    }

    function test_wotsVoucherRejectsOtherSender() public {
        PaymentContext memory aCtx = bumpCtx(A, "");
        bytes memory pd = wotsPayerData(aCtx, voucher(0, 6));
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, bumpCtx(C, pd));
        assertTrue(!sponsor.leafUsed(pq.root(), 6), "rejected attempt does not burn the leaf");
    }

    function test_wotsLeafMustMatchNonce() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 1);
        bytes32 digest = sponsor.voucherDigest(ctx, ctx.calls[0], v);
        (bytes32[67] memory chains, bytes32[] memory path) = pq.sign(2, digest);
        ctx.payerData = abi.encode(uint8(2), v, abi.encode(GuardedSponsor.WotsSig(2, chains, path)));
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
    }

    /// Cross-implementation check: a signature made by the TypeScript signer verifies on-chain,
    /// and both implementations derive the same root from the same secret.
    function test_typescriptSignatureVerifies() public {
        string memory j = vm.readFile("test/fixtures/wots.json");
        bytes32 root = vm.parseJsonBytes32(j, ".root");
        bytes32 seed = vm.parseJsonBytes32(j, ".pubSeed");
        bytes32 msg_ = vm.parseJsonBytes32(j, ".message");
        uint32 leaf = uint32(vm.parseJsonUint(j, ".leaf"));
        bytes32[] memory c = vm.parseJsonBytes32Array(j, ".chains");
        bytes32[] memory path = vm.parseJsonBytes32Array(j, ".authPath");
        bytes32[67] memory chains;
        for (uint256 i; i < 67; ++i) chains[i] = c[i];

        assertTrue(sponsor.verifyWots(root, seed, leaf, msg_, chains, path), "ts sig verifies");
        WotsSigner same = new WotsSigner(vm.parseJsonBytes32(j, ".secret"), 3);
        assertEq(same.root(), root, "same root in both implementations");
        chains[0] = bytes32(uint256(chains[0]) ^ 1);
        assertTrue(!sponsor.verifyWots(root, seed, leaf, msg_, chains, path), "tamper detected");
    }

    // ------------------------------------------------------------ post-quantum admin
    function adminSig(bytes memory op, uint32 leaf, uint64 deadline)
        internal
        view
        returns (GuardedSponsor.WotsSig memory)
    {
        (bytes32[67] memory chains, bytes32[] memory path) = admin.sign(leaf, sponsor.adminDigest(op, leaf, deadline));
        return GuardedSponsor.WotsSig(leaf, chains, path);
    }

    function soon() internal view returns (uint64) {
        return uint64(block.timestamp + 600);
    }

    /// Renounce is itself a PQ admin op, so the post-quantum path is proven to work before the
    /// classical owner disappears (otherwise a wrong root would lock the vault for ever).
    function renounceViaPq(uint32 leaf) internal {
        bytes memory r = abi.encodeCall(GuardedSponsor.renounceToPostQuantum, ());
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory rs = adminSig(r, leaf, dl);
        sponsor.adminExec(r, dl, rs);
        assertTrue(sponsor.owner() == address(0), "renounced");
    }

    function test_pqAdminAfterRenounce() public {
        renounceViaPq(3);

        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.setAllowlisted(C, true);

        bytes memory op = abi.encodeCall(GuardedSponsor.setAllowlisted, (C, true));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        sponsor.adminExec(op, dl, s); // anyone may relay
        assertTrue(sponsor.allowlisted(C), "pq admin applied");

        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        sponsor.adminExec(op, dl, s);

        bytes memory evil = abi.encodeCall(GuardedSponsor.setAllowlisted, (address(0xE11), true));
        GuardedSponsor.WotsSig memory forOp = adminSig(op, 1, dl);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        sponsor.adminExec(evil, dl, forOp); // signature for a different op

        GuardedSponsor.WotsSig memory s2 = adminSig(op, 2, dl);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        sponsor.adminExec(op, dl + 1, s2); // the deadline is signed too
    }

    function test_pqAdminOpExpires() public {
        bytes memory op = abi.encodeCall(GuardedSponsor.setAllowlisted, (C, true));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        vm.warp(uint256(dl) + 1);
        vm.expectRevert(GuardedSponsor.AdminOpExpired.selector);
        sponsor.adminExec(op, dl, s);
    }

    function test_pqAdminOnlyAdminSelectors() public {
        // a signed op must not be able to call willPay, fund or adminExec itself
        bytes memory op = abi.encodeCall(GuardedSponsor.fund, ());
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.OpNotAllowed.selector, GuardedSponsor.fund.selector));
        sponsor.adminExec(op, dl, s);
        GuardedSponsor.WotsSig memory s1 = adminSig(hex"", 1, dl);
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.OpNotAllowed.selector, bytes4(0)));
        sponsor.adminExec(hex"", dl, s1);
    }

    function test_pqAdminRejectsWrongTreeHeight() public {
        bytes memory op = abi.encodeCall(GuardedSponsor.setAllowlisted, (C, true));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        bytes32[] memory longer = new bytes32[](3);
        longer[0] = s.authPath[0];
        longer[1] = s.authPath[1];
        s.authPath = longer;
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        sponsor.adminExec(op, dl, s);
    }

    // ------------------------------------------------------------ emergency stop
    function test_pauseBlocksEveryPath() public {
        PaymentContext memory sess = bumpCtx(C, "");
        sess.payerData = ecdsaPayerData(sess, voucher(1, 5), SIGNER_PK);
        pay(C, sess); // C now holds a session

        vm.prank(owner);
        sponsor.setPaused(true);
        vm.expectRevert(GuardedSponsor.SponsorshipPaused.selector);
        pay(A, bumpCtx(A, "")); // allowlist
        vm.expectRevert(GuardedSponsor.SponsorshipPaused.selector);
        pay(C, bumpCtx(C, "")); // session
        PaymentContext memory w = bumpCtx(B, "");
        w.payerData = wotsPayerData(w, voucher(0, 3));
        vm.expectRevert(GuardedSponsor.SponsorshipPaused.selector);
        pay(B, w); // post-quantum voucher

        vm.prank(C);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.setPaused(false);
        vm.prank(owner);
        sponsor.setPaused(false);
        assertTrue(pay(A, bumpCtx(A, "")), "resumes");
    }

    // ------------------------------------------------------------ configuration safety
    function test_rejectsUnsafeLimits() public {
        (uint64 f, uint64 p, uint32 per, uint32 mc, uint128 mw, uint32 cd, uint128 pool) = sponsor.limits();
        GuardedSponsor.Limits memory l = GuardedSponsor.Limits(f, p, per, mc, mw, cd, pool);
        l.periodSeconds = 0; // every call would reset the budget window
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadLimits.selector);
        sponsor.setLimits(l);
        l.periodSeconds = per;
        l.maxPriorityFeePerGas = f + 1; // tip cap above fee cap
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadLimits.selector);
        sponsor.setLimits(l);
    }

    function test_rejectsBadTreeHeight() public {
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadTreeHeight.selector);
        sponsor.setPqRoot(bytes32(uint256(1)), bytes32(uint256(2)), 33);
    }

    function test_zeroCallBudgetSponsorsNothing() public {
        (uint64 f, uint64 p, uint32 per,, uint128 mw, uint32 cd, uint128 pool) = sponsor.limits();
        vm.prank(owner);
        sponsor.setLimits(GuardedSponsor.Limits(f, p, per, 0, mw, cd, pool));
        vm.expectRevert(GuardedSponsor.SenderBudgetExceeded.selector);
        pay(A, bumpCtx(A, ""));
    }

    function test_rejectsUnknownVoucherKind() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(2, 9), SIGNER_PK);
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.UnknownVoucherKind.selector, uint8(2)));
        pay(C, ctx);
    }

    function test_newSessionReplacesOld() public {
        PaymentContext memory a = bumpCtx(C, "");
        a.payerData = ecdsaPayerData(a, voucher(1, 21), SIGNER_PK);
        pay(C, a);
        (, uint32 left1,) = sponsor.sessions(C);
        assertEq(left1, 2, "3 calls, 1 used");
        vm.roll(block.number + 1);
        PaymentContext memory b = bumpCtx(C, "");
        b.payerData = ecdsaPayerData(b, voucher(1, 22), SIGNER_PK);
        pay(C, b);
        (, uint32 left2,) = sponsor.sessions(C);
        assertEq(left2, 2, "fresh session, 1 used");
        vm.prank(owner);
        sponsor.revokeSession(C);
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, bumpCtx(C, ""));
    }

    // ------------------------------------------------------------ malformed post-quantum payerData
    function test_wotsMalformedPayerDataRejected() public {
        PaymentContext memory ctx = bumpCtx(B, "");
        bytes memory good = wotsPayerData(ctx, voucher(0, 4));
        // truncated: every cut must be rejected (never sponsored), whatever the revert reason
        uint256[4] memory cuts = [uint256(100), 256, 1000, good.length - 1];
        for (uint256 i; i < cuts.length; ++i) {
            bytes memory t = new bytes(cuts[i]);
            for (uint256 j; j < cuts[i]; ++j) t[j] = good[j];
            ctx.payerData = t;
            vm.prank(B);
            try sponsor.willPay(ctx) returns (bool) {
                assertTrue(false, "truncated payerData accepted");
            } catch {}
        }
        ctx.payerData = good;
        assertTrue(pay(B, ctx), "well-formed accepted");
    }

    // ------------------------------------------------------------ gas: what each path costs the sponsor
    event log_named_uint(string key, uint256 val);

    /// @dev Calldata is encoded before the measurement, as the protocol supplies it, so the figure is
    ///      the willPay frame cost (first-touch storage writes included) plus a warm CALL.
    function measure(address as_, PaymentContext memory ctx) internal returns (uint256 used) {
        bytes memory cd = abi.encodeCall(GuardedSponsor.willPay, (ctx));
        vm.prank(as_);
        uint256 g = gasleft();
        (bool ok,) = address(sponsor).call(cd);
        used = g - gasleft();
        assertTrue(ok, "accepted");
    }

    function test_gasPerAuthorisationPath() public {
        PaymentContext memory allow = bumpCtx(A, "");
        PaymentContext memory ecdsa = bumpCtx(C, "");
        ecdsa.payerData = ecdsaPayerData(ecdsa, voucher(1, 77), SIGNER_PK);
        PaymentContext memory wots = bumpCtx(B, "");
        wots.payerData = wotsPayerData(wots, voucher(0, 1));

        emit log_named_uint("willPay gas: allowlist (first call)", measure(A, allow));
        vm.roll(block.number + 1);
        emit log_named_uint("willPay gas: allowlist (repeat)", measure(A, allow));
        emit log_named_uint("willPay gas: ECDSA voucher + open session", measure(C, ecdsa));
        emit log_named_uint("willPay gas: session call", measure(C, bumpCtx(C, "")));
        emit log_named_uint("willPay gas: WOTS+ post-quantum voucher", measure(B, wots));
        emit log_named_uint("payerData bytes: WOTS+ voucher", wots.payerData.length);
    }

    // ------------------------------------------------------------ fuzz: caps hold for any fee/gas/value
    function testFuzz_capsAlwaysHold(uint64 gas, uint64 fee, uint64 prio, uint8 value) public {
        PaymentContext memory ctx = ctxFor(A, address(app), abi.encodeCall(Counter.bump, (1)), gas, fee, prio, "");
        ctx.calls[0].value = value;
        bool within = gas <= MAX_GAS && fee <= MAX_FEE && prio <= MAX_PRIO && value == 0
            && uint256(gas) * fee <= uint256(5) * MAX_GAS * MAX_FEE;
        vm.prank(A);
        try sponsor.willPay(ctx) returns (bool ok) {
            assertTrue(ok && within, "accepted only within caps");
        } catch {
            assertTrue(!within, "rejected only outside caps");
        }
    }

    // ------------------------------------------------------------ review fixes: admin lifecycle
    function test_ownerCannotRenounceDirectly() public {
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.OnlySelf.selector);
        sponsor.renounceToPostQuantum();
    }

    function test_adminRootCannotBeZeroedAfterRenounce() public {
        renounceViaPq(3);
        bytes memory op = abi.encodeCall(GuardedSponsor.setAdminRoot, (bytes32(0), bytes32(0), 0));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        vm.expectRevert(GuardedSponsor.BadAdminRoot.selector);
        sponsor.adminExec(op, dl, s);
    }

    function test_burnLeafCancelsSignedAdminOp() public {
        bytes memory op = abi.encodeCall(GuardedSponsor.setPaused, (true));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        bytes32 root = sponsor.adminRoot();
        vm.prank(owner);
        sponsor.burnLeaf(root, 0);
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        sponsor.adminExec(op, dl, s);
    }

    // ------------------------------------------------------------ review fixes: revocation
    function test_blockedSenderRejectedOnEveryPath() public {
        vm.prank(owner);
        sponsor.setBlocked(A, true);
        vm.expectRevert(GuardedSponsor.SenderBlocked.selector);
        pay(A, bumpCtx(A, "")); // allowlisted, but blocked wins
        PaymentContext memory ctx = bumpCtx(A, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(1, 31), SIGNER_PK);
        vm.expectRevert(GuardedSponsor.SenderBlocked.selector);
        pay(A, ctx); // an unused session voucher cannot reopen access
    }

    function test_sessionEpochRevokesEverySession() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(1, 32), SIGNER_PK);
        pay(C, ctx);
        vm.prank(owner);
        sponsor.revokeAllSessions();
        vm.roll(block.number + 1);
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, bumpCtx(C, ""));
    }

    function test_revokeVoucherNonceAndBurnPqLeaf() public {
        PaymentContext memory e = bumpCtx(C, "");
        e.payerData = ecdsaPayerData(e, voucher(0, 33), SIGNER_PK);
        vm.prank(owner);
        sponsor.revokeVoucher(C, 33);
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        pay(C, e);

        PaymentContext memory w = bumpCtx(C, "");
        w.payerData = wotsPayerData(w, voucher(0, 4));
        bytes32 root = sponsor.pqRoot();
        vm.prank(owner);
        sponsor.burnLeaf(root, 4);
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        pay(C, w);
    }

    function test_ecdsaNoncesArePerSender() public {
        PaymentContext memory a = bumpCtx(C, "");
        a.payerData = ecdsaPayerData(a, voucher(0, 50), SIGNER_PK);
        assertTrue(pay(C, a), "C uses nonce 50");
        address D = vm.addr(0xD);
        PaymentContext memory d = bumpCtx(D, "");
        d.payerData = ecdsaPayerData(d, voucher(0, 50), SIGNER_PK);
        assertTrue(pay(D, d), "D's nonce 50 is independent");
    }

    // ------------------------------------------------------------ review fixes: config and funds
    function test_senderCapMayNotExceedPool() public {
        (uint64 f, uint64 p, uint32 per, uint32 mc,, uint32 cd, uint128 pool) = sponsor.limits();
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadLimits.selector);
        sponsor.setLimits(GuardedSponsor.Limits(f, p, per, mc, pool + 1, cd, pool));
    }

    function test_sweepRecoversStrayEther() public {
        vm.deal(address(sponsor), 1 ether);
        address payable to = payable(address(0xBEEF));
        vm.prank(C);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.sweep(to);
        vm.prank(owner);
        sponsor.sweep(to);
        assertEq(to.balance, 1 ether, "swept");
    }

    function test_chainForkInvalidatesOldVouchers() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(0, 60), SIGNER_PK);
        vm.chainId(block.chainid + 1); // fork: same contract, new chain id
        ctx.chainId = block.chainid;
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
    }

    function test_shortPayerDataHasTypedError() public {
        PaymentContext memory ctx = bumpCtx(C, hex"01");
        vm.expectRevert(GuardedSponsor.MalformedPayerData.selector);
        pay(C, ctx);
    }

    function test_singleKeyAdminTreeRejected() public {
        // a height-0 tree has one key; renouncing would spend it and lock the vault
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadAdminRoot.selector);
        sponsor.setAdminRoot(bytes32(uint256(1)), bytes32(uint256(2)), 0);
    }

    function test_constructorRejectsZeroOwnerOrRegistry() public {
        (uint64 f, uint64 p, uint32 per, uint32 mc, uint128 mw, uint32 cd, uint128 pool) = sponsor.limits();
        GuardedSponsor.Limits memory l = GuardedSponsor.Limits(f, p, per, mc, mw, cd, pool);
        vm.expectRevert(GuardedSponsor.ZeroAddress.selector);
        new GuardedSponsor(ISponsorRegistry(address(0xdead)), address(0), l);
        vm.expectRevert(GuardedSponsor.ZeroAddress.selector);
        new GuardedSponsor(ISponsorRegistry(address(0)), owner, l);
    }

    // ------------------------------------------------------------ vault max_gasprice (P)
    // A new vault has P = 0, and admission requires max_fee_per_gas <= P: until the guard sets P,
    // the node rejects every transaction it would sponsor. Only the vault owner (the guard) can set it.
    function guardOnMockRegistry() internal returns (MockRegistry reg) {
        reg = new MockRegistry();
        (,,,,,, uint128 pool) = sponsor.limits();
        (uint64 mf, uint64 mp, uint32 ps, uint32 mc, uint128 mw, uint32 cd,) = sponsor.limits();
        sponsor = new GuardedSponsor(
            ISponsorRegistry(address(reg)), owner, GuardedSponsor.Limits(mf, mp, ps, mc, mw, cd, pool)
        );
        (bytes32 ar, bytes32 as_) = (admin.root(), admin.pubSeed());
        vm.prank(owner);
        sponsor.setAdminRoot(ar, as_, 2);
    }

    function test_ownerSetsVaultMaxGasPrice() public {
        MockRegistry reg = guardOnMockRegistry();
        assertEq(reg.maxGasPriceOf(address(sponsor)), 0, "a new vault starts at P = 0");
        vm.prank(owner);
        sponsor.setRegistryMaxGasPrice(MAX_FEE);
        assertEq(reg.maxGasPriceOf(address(sponsor)), MAX_FEE, "P set on the guard's own vault");
    }

    function test_onlyAdminSetsVaultMaxGasPrice() public {
        guardOnMockRegistry();
        vm.prank(A);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.setRegistryMaxGasPrice(1);
    }

    function test_pqAdminSetsVaultMaxGasPrice() public {
        MockRegistry reg = guardOnMockRegistry();
        bytes memory op = abi.encodeCall(GuardedSponsor.setRegistryMaxGasPrice, (7 gwei));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        sponsor.adminExec(op, dl, s);
        assertEq(reg.maxGasPriceOf(address(sponsor)), 7 gwei, "PQ admin can set P");
    }

    function test_vaultMaxGasPriceCannotExceedFeeCap() public {
        MockRegistry reg = guardOnMockRegistry();
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(GuardedSponsor.GasPriceAboveFeeCap.selector, uint256(MAX_FEE) + 1, MAX_FEE)
        );
        sponsor.setRegistryMaxGasPrice(uint256(MAX_FEE) + 1);
        vm.prank(owner);
        sponsor.setRegistryMaxGasPrice(0); // P = 0 is a valid stop: the node admits nothing
        assertEq(reg.maxGasPriceOf(address(sponsor)), 0, "P can be set to 0");
    }

    event Funded(address indexed from, uint256 amount);
    event WithdrawRequested(uint256 amount);
    event WithdrawClaimed(address indexed to, uint256 amount);

    function test_fundLocksAndEmits() public {
        MockRegistry reg = guardOnMockRegistry();
        vm.deal(A, 2 ether);
        vm.expectEmit(true, false, false, true, address(sponsor));
        emit Funded(A, 1 ether);
        vm.prank(A);
        sponsor.fund{value: 1 ether}();
        assertEq(reg.lockedBalanceOf(address(sponsor)), 1 ether, "locked in the guard's vault");
        assertEq(address(sponsor).balance, 0, "nothing left on the guard itself");
    }

    function test_withdrawRoundTripPaysTheNamedRecipient() public {
        MockRegistry reg = guardOnMockRegistry();
        vm.deal(address(this), 1 ether);
        sponsor.fund{value: 1 ether}();
        vm.expectEmit(false, false, false, true, address(sponsor));
        emit WithdrawRequested(0.4 ether);
        vm.prank(owner);
        sponsor.requestWithdraw(0.4 ether);
        assertEq(reg.lockedBalanceOf(address(sponsor)), 0.6 ether, "locked reduced");
        (uint256 pending, uint256 readyBlock) = reg.withdrawalOf(address(sponsor));
        assertEq(pending, 0.4 ether, "pending withdrawal");
        assertEq(readyBlock, block.number + reg.getWithdrawDelayBlocks(), "claimable after the delay");
        address payable to = payable(address(0xBEEF));
        vm.prank(owner);
        vm.expectRevert(bytes("withdrawal not ready"));
        sponsor.claimWithdraw(to);
        vm.roll(readyBlock);
        vm.expectEmit(true, false, false, true, address(sponsor));
        emit WithdrawClaimed(to, 0.4 ether);
        vm.prank(owner);
        sponsor.claimWithdraw(to);
        assertEq(to.balance, 0.4 ether, "recipient paid exactly the claimed amount");
        assertEq(address(sponsor).balance, 0, "guard keeps nothing");
    }

    function test_onlyAdminMovesVaultFunds() public {
        guardOnMockRegistry();
        vm.deal(address(this), 1 ether);
        sponsor.fund{value: 1 ether}();
        vm.startPrank(A);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.requestWithdraw(1);
        vm.expectRevert(GuardedSponsor.OnlyAdmin.selector);
        sponsor.claimWithdraw(payable(A));
        vm.stopPrank();
        vm.prank(owner);
        vm.expectRevert(bytes("zero recipient"));
        sponsor.claimWithdraw(payable(address(0)));
    }

    function test_pqAdminWithdrawsToTheSignedRecipient() public {
        MockRegistry reg = guardOnMockRegistry();
        vm.deal(address(this), 1 ether);
        sponsor.fund{value: 1 ether}();
        uint64 dl = soon();
        bytes memory op1 = abi.encodeCall(GuardedSponsor.requestWithdraw, (1 ether));
        sponsor.adminExec(op1, dl, adminSig(op1, 0, dl));
        vm.roll(block.number + reg.getWithdrawDelayBlocks());
        address payable to = payable(address(0xCAFE));
        bytes memory op2 = abi.encodeCall(GuardedSponsor.claimWithdraw, (to));
        sponsor.adminExec(op2, dl, adminSig(op2, 1, dl));
        assertEq(to.balance, 1 ether, "paid to the recipient inside the signed op");
        assertEq(reg.lockedBalanceOf(address(sponsor)), 0, "vault emptied");
    }

    // ------------------------------------------------------------ edge cases from the contract review
    function limitsWith(uint32 calls, uint128 senderWei, uint128 poolWei)
        internal
        view
        returns (GuardedSponsor.Limits memory l)
    {
        (l.maxFeePerGas, l.maxPriorityFeePerGas, l.periodSeconds,,, l.cooldownBlocks,) = sponsor.limits();
        l.maxCallsPerPeriod = calls;
        l.maxWeiPerPeriod = senderWei;
        l.poolWeiPerPeriod = poolWei;
    }

    function test_tighterLimitsMidPeriodCountWhatWasAlreadySpent() public {
        for (uint256 i; i < 3; ++i) pay(A, bumpCtx(A, ""));
        (,,,, uint128 mw,, uint128 pool) = sponsor.limits();
        GuardedSponsor.Limits memory l = limitsWith(3, mw, pool); // build first: prank applies to the next call
        vm.prank(owner);
        sponsor.setLimits(l);
        vm.expectRevert(GuardedSponsor.SenderBudgetExceeded.selector);
        pay(A, bumpCtx(A, ""));
        for (uint256 i; i < 3; ++i) assertTrue(pay(B, bumpCtx(B, "")), "B has its own 3");
    }

    /// Micro-pool mode (deploy --micro-pool): the pool holds exactly one reservation at the gas and fee cap.
    function microPool(uint64 gasCap) internal {
        uint128 one = uint128(gasCap) * MAX_FEE;
        GuardedSponsor.Limits memory l = limitsWith(1, one, one);
        l.periodSeconds = 30 days;
        vm.startPrank(owner);
        sponsor.setLimits(l);
        sponsor.setRule(address(app), Counter.bump.selector, true, gasCap, 0);
        vm.stopPrank();
    }

    function test_microPoolApprovesOneOfTwoSameBlockRequestsAtTheCap() public {
        microPool(100_000);
        // a real chain's clock: the first charge then starts the 30-day period (a period start of 0 is
        // already over once timestamp >= 30 days, which is always true outside a test)
        vm.warp(1_800_000_000);
        PaymentContext memory a = ctxFor(A, address(app), abi.encodeCall(Counter.bump, (5)), 100_000, MAX_FEE, 0, "");
        PaymentContext memory b = ctxFor(B, address(app), abi.encodeCall(Counter.bump, (6)), 100_000, MAX_FEE, 0, "");
        uint256 blk = block.number;
        assertTrue(pay(A, a), "the first request in the block fills the pool");
        vm.expectRevert(GuardedSponsor.PoolBudgetExceeded.selector);
        pay(B, b);
        assertEq(block.number, blk, "both in one block");
        assertEq(sponsor.poolWeiUsed(), uint128(100_000) * MAX_FEE, "pool holds exactly one reservation");
        (, uint32 calls, uint128 spent,) = sponsor.budgets(B);
        assertEq(calls, 0, "the loser's call count is untouched");
        assertEq(spent, 0, "the loser's budget is untouched");
        vm.warp(block.timestamp + 29 days);
        vm.expectRevert(GuardedSponsor.PoolBudgetExceeded.selector);
        pay(B, b);
        vm.warp(block.timestamp + 1 days);
        assertTrue(pay(B, b), "only a new 30-day period refills it");
    }

    /// The pool counts wei, not calls: two requests that each reserve half the cap both fit. The race is
    /// therefore sent at the gas cap and the fee cap (proof config raceGas = the rule's maxGas).
    function test_microPoolAdmitsTwoHalfSizeRequests_raceMustUseTheCap() public {
        microPool(100_000);
        assertTrue(pay(A, ctxFor(A, address(app), abi.encodeCall(Counter.bump, (5)), 50_000, MAX_FEE, 0, "")), "A half");
        assertTrue(pay(B, ctxFor(B, address(app), abi.encodeCall(Counter.bump, (6)), 50_000, MAX_FEE, 0, "")), "B half");
        assertEq(sponsor.poolWeiUsed(), uint128(100_000) * MAX_FEE, "two halves filled the one-request pool");
    }

    function test_poolRejectionDoesNotSpendTheSenderBudget() public {
        uint128 worst = 100_000 * 2 gwei; // bumpCtx: gasLimit x maxFeePerGas
        GuardedSponsor.Limits memory l = limitsWith(5, 2 * worst, 2 * worst); // sender cap == pool: one sender can fill it
        vm.prank(owner);
        sponsor.setLimits(l);
        assertTrue(pay(A, bumpCtx(A, "")), "A 1");
        assertTrue(pay(A, bumpCtx(A, "")), "A 2");
        vm.expectRevert(GuardedSponsor.PoolBudgetExceeded.selector);
        pay(B, bumpCtx(B, ""));
        (, uint32 calls, uint128 spent,) = sponsor.budgets(B);
        assertEq(calls, 0, "refused tx left B's call count untouched");
        assertEq(spent, 0, "refused tx left B's wei untouched");
        vm.warp(block.timestamp + 1 days);
        assertTrue(pay(B, bumpCtx(B, "")), "the pool refills next period");
    }

    function test_blockStopsALiveSessionAndUnblockRevivesIt() public {
        PaymentContext memory open = bumpCtx(C, "");
        open.payerData = ecdsaPayerData(open, voucher(1, 7), SIGNER_PK); // 3-call session
        assertTrue(pay(C, open), "open");
        vm.prank(owner);
        sponsor.setBlocked(C, true);
        vm.expectRevert(GuardedSponsor.SenderBlocked.selector);
        pay(C, bumpCtx(C, ""));
        vm.prank(owner);
        sponsor.setBlocked(C, false);
        assertTrue(pay(C, bumpCtx(C, "")), "unblocking revives the session (README: revoke it as well)");
        vm.prank(owner);
        sponsor.revokeSession(C);
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, bumpCtx(C, ""));
    }

    function test_sessionOutlivesThePeriodButNotItsOwnExpiry() public {
        PaymentContext memory open = bumpCtx(C, "");
        open.payerData = ecdsaPayerData(open, voucher(1, 8), SIGNER_PK); // until now + 1 h
        assertTrue(pay(C, open), "open");
        vm.warp(block.timestamp + 3600);
        assertTrue(pay(C, bumpCtx(C, "")), "valid up to and including sessionUntil");
        vm.warp(block.timestamp + 1);
        vm.expectRevert(GuardedSponsor.SessionExhausted.selector);
        pay(C, bumpCtx(C, ""));
    }

    function test_revertedAdminOpLeavesItsLeafUnusedUntilBurned() public {
        bytes memory op = abi.encodeCall(GuardedSponsor.claimWithdraw, (payable(address(0))));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory sig = adminSig(op, 0, dl);
        vm.expectRevert(bytes("zero recipient"));
        sponsor.adminExec(op, dl, sig);
        bytes32 root = admin.root();
        assertTrue(!sponsor.leafUsed(root, 0), "a reverted op rolls back the leaf (README: Known limits)");
        vm.prank(owner);
        sponsor.burnLeaf(root, 0);
        assertTrue(sponsor.leafUsed(root, 0), "burnLeaf retires the exposed leaf");
        bytes memory ok = abi.encodeCall(GuardedSponsor.setPaused, (false));
        GuardedSponsor.WotsSig memory sig2 = adminSig(ok, 0, dl);
        vm.expectRevert(GuardedSponsor.VoucherReplayed.selector);
        sponsor.adminExec(ok, dl, sig2);
    }

    // ------------------------------------------------------------ context shape
    function test_rejectsContextForAnotherChain() public {
        PaymentContext memory ctx = bumpCtx(A, "");
        ctx.chainId = block.chainid + 1;
        vm.expectRevert(GuardedSponsor.WrongChain.selector);
        pay(A, ctx);
    }

    function test_rejectsBatchesAndEmptyCallLists() public {
        PaymentContext memory ctx = bumpCtx(A, "");
        Call[] memory two = new Call[](2);
        two[0] = ctx.calls[0];
        two[1] = ctx.calls[0];
        ctx.calls = two;
        vm.expectRevert(GuardedSponsor.OneCallOnly.selector);
        pay(A, ctx);
        ctx.calls = new Call[](0);
        vm.expectRevert(GuardedSponsor.OneCallOnly.selector);
        pay(A, ctx);
    }

    function test_calldataShorterThanASelectorMatchesNoRule() public {
        // a 0-3 byte call has no selector; it is looked up as 0x00000000, which no rule enables
        PaymentContext memory ctx = ctxFor(A, address(app), hex"aabbcc", 100_000, 2 gwei, 0, "");
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.TargetNotAllowed.selector, address(app), bytes4(0)));
        pay(A, ctx);
    }

    // ------------------------------------------------------------ disabled schemes and unknown scheme
    function test_ecdsaVouchersRefusedOnceSignerCleared() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = ecdsaPayerData(ctx, voucher(0, 70), SIGNER_PK);
        vm.prank(owner);
        sponsor.setVoucherSigner(address(0));
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, ctx);
    }

    function test_wotsVouchersRefusedOnceRootCleared() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = wotsPayerData(ctx, voucher(0, 1));
        vm.prank(owner);
        sponsor.setPqRoot(bytes32(0), bytes32(0), 0);
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        pay(C, ctx);
    }

    function test_rejectsUnknownScheme() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        ctx.payerData = abi.encode(uint8(3), voucher(0, 71), new bytes(65));
        vm.expectRevert(abi.encodeWithSelector(GuardedSponsor.UnknownScheme.selector, uint8(3)));
        pay(C, ctx);
    }

    // ------------------------------------------------------------ ECDSA signature encoding
    uint256 constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    function signedParts(PaymentContext memory ctx, GuardedSponsor.Voucher memory v)
        internal
        view
        returns (uint8 vv, bytes32 r, bytes32 s)
    {
        return vm.sign(SIGNER_PK, sponsor.voucherDigest(ctx, ctx.calls[0], v));
    }

    function test_ecdsaCompactRecoveryIdAccepted() public {
        // v given as 0/1 instead of 27/28 is the same signature and must verify
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 72);
        (uint8 vv, bytes32 r, bytes32 s) = signedParts(ctx, v);
        ctx.payerData = abi.encode(uint8(1), v, abi.encodePacked(r, s, vv - 27));
        assertTrue(pay(C, ctx), "compact v accepted");
    }

    function test_ecdsaHighSMalleatedSignatureRejected() public {
        // (r, n - s, flipped v) recovers the same signer; only the low-s form is accepted
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 73);
        (uint8 vv, bytes32 r, bytes32 s) = signedParts(ctx, v);
        bytes32 highS = bytes32(SECP256K1_N - uint256(s));
        ctx.payerData = abi.encode(uint8(1), v, abi.encodePacked(r, highS, vv == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
        ctx.payerData = abi.encode(uint8(1), v, abi.encodePacked(r, s, vv));
        assertTrue(pay(C, ctx), "low-s form of the same signature accepted");
    }

    function test_ecdsaMalformedSignaturesRejected() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 74);
        (uint8 vv, bytes32 r, bytes32 s) = signedParts(ctx, v);
        bytes[4] memory bad = [
            abi.encodePacked(r, s), // 64 bytes
            abi.encodePacked(r, s, vv, uint8(0)), // 66 bytes
            abi.encodePacked(r, s, uint8(29)), // v out of range
            abi.encodePacked(bytes32(0), s, vv) // r = 0: ecrecover returns the zero address
        ];
        for (uint256 i; i < bad.length; ++i) {
            ctx.payerData = abi.encode(uint8(1), v, bad[i]);
            vm.expectRevert(GuardedSponsor.BadSignature.selector);
            pay(C, ctx);
        }
    }

    // ------------------------------------------------------------ WOTS signature encoding
    function test_wotsLeafAbove32BitsRejectedNotTruncated() public {
        // leaf 2^32 would truncate to leaf 0, whose signature is valid: it must be refused, not accepted
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 0);
        (bytes32[67] memory chains, bytes32[] memory path) = pq.sign(0, sponsor.voucherDigest(ctx, ctx.calls[0], v));
        ctx.payerData = abi.encode(uint8(2), v, abi.encode(WideWotsSig(uint256(1) << 32, chains, path)));
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
        ctx.payerData = abi.encode(uint8(2), v, abi.encode(WideWotsSig(0, chains, path)));
        assertTrue(pay(C, ctx), "the same signature with leaf 0 accepted");
    }

    function test_wotsAuthPathLongerThanMaxHeightRejected() public {
        PaymentContext memory ctx = bumpCtx(C, "");
        GuardedSponsor.Voucher memory v = voucher(0, 0);
        (bytes32[67] memory chains,) = pq.sign(0, sponsor.voucherDigest(ctx, ctx.calls[0], v));
        ctx.payerData = abi.encode(uint8(2), v, abi.encode(WideWotsSig(0, chains, new bytes32[](33))));
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
        // a forged length of 2^256-1 must be a typed rejection, not an arithmetic panic on pLen * 32
        bytes memory sig = abi.encode(WideWotsSig(0, chains, new bytes32[](0)));
        assembly {
            mstore(add(sig, 2272), not(0)) // length word: data offset 32 + outer offset word 32 + 69 head words
        }
        ctx.payerData = abi.encode(uint8(2), v, sig);
        vm.expectRevert(GuardedSponsor.BadSignature.selector);
        pay(C, ctx);
    }

    // ------------------------------------------------------------ admin roots
    function test_adminExecRefusedWhenAdminRootCleared() public {
        vm.prank(owner);
        sponsor.setAdminRoot(bytes32(0), bytes32(0), 0); // allowed while the classical owner exists
        bytes memory op = abi.encodeCall(GuardedSponsor.setAllowlisted, (C, true));
        uint64 dl = soon();
        GuardedSponsor.WotsSig memory s = adminSig(op, 0, dl);
        vm.expectRevert(GuardedSponsor.NotAuthorized.selector);
        sponsor.adminExec(op, dl, s);
        assertTrue(!sponsor.allowlisted(C), "op not applied");
    }

    function test_adminRootHeightAboveMaxRejected() public {
        vm.prank(owner);
        vm.expectRevert(GuardedSponsor.BadTreeHeight.selector);
        sponsor.setAdminRoot(bytes32(uint256(1)), bytes32(uint256(2)), 33);
    }

    function test_renounceRefusedWithoutAdminTree() public {
        // adminExec cannot reach this with no tree (it needs a nonzero root); the guard is checked
        // directly as the contract calling itself, the only caller renounce accepts
        vm.prank(owner);
        sponsor.setAdminRoot(bytes32(0), bytes32(0), 0);
        vm.prank(address(sponsor));
        vm.expectRevert(GuardedSponsor.BadAdminRoot.selector);
        sponsor.renounceToPostQuantum();
        assertTrue(sponsor.owner() == owner, "owner kept");
    }

    // ------------------------------------------------------------ ether out
    function test_sweepRefusesZeroOrRejectingRecipient() public {
        vm.deal(address(sponsor), 1 ether);
        vm.startPrank(owner);
        vm.expectRevert(bytes("zero recipient"));
        sponsor.sweep(payable(address(0)));
        vm.expectRevert(bytes("transfer failed"));
        sponsor.sweep(payable(address(app))); // Counter has no receive or fallback
        vm.stopPrank();
        assertEq(address(sponsor).balance, 1 ether, "nothing left the guard");
    }

    function test_claimWithdrawRevertsWhenRecipientRejectsEther() public {
        MockRegistry reg = guardOnMockRegistry();
        vm.deal(address(this), 1 ether);
        sponsor.fund{value: 1 ether}();
        vm.startPrank(owner);
        sponsor.requestWithdraw(0.4 ether);
        vm.roll(block.number + reg.getWithdrawDelayBlocks());
        vm.expectRevert(bytes("transfer failed"));
        sponsor.claimWithdraw(payable(address(app)));
        vm.stopPrank();
        (uint256 pending,) = reg.withdrawalOf(address(sponsor));
        assertEq(pending, 0.4 ether, "claim rolled back, still pending");
    }
}

/// @dev WotsSig with a full-width leaf word, to encode leaf values that do not fit in uint32.
struct WideWotsSig {
    uint256 leafIndex;
    bytes32[67] chains;
    bytes32[] authPath;
}
