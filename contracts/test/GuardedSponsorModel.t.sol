// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {GuardedSponsor} from "../src/GuardedSponsor.sol";
import {Call, PaymentContext, ISponsorRegistry} from "../src/interfaces/ISponsor.sol";
import {Counter} from "./GuardedSponsor.t.sol";

/// @notice Model-based fuzzing: a random sequence of willPay calls (senders, gas, fees, time, blocks)
/// is replayed against GuardedSponsor and against an independent reference model of the budget rules.
/// Every decision and every piece of budget state must match, and the safety bounds must always hold.
contract GuardedSponsorModelTest is TestBase {
    GuardedSponsor sponsor;
    Counter app;
    address owner = address(0x0123);

    uint64 constant MAX_GAS = 150_000;
    uint64 constant MAX_FEE = 10 gwei;
    uint64 constant MAX_PRIO = 1 gwei;
    uint32 constant PERIOD = 1 days;
    uint32 constant MAX_CALLS = 5;
    uint128 constant MAX_WEI = uint128(2) * MAX_GAS * MAX_FEE; // binds often
    uint128 constant POOL_WEI = uint128(3) * MAX_GAS * MAX_FEE; // three senders share less than 3 x MAX_WEI
    uint32 constant COOLDOWN = 2;
    uint256 constant SIGNER_PK = 0xA11CE;

    address[4] senders; // A, B allowlisted; C unauthorised; D session holder

    struct MBudget {
        uint64 periodStart;
        uint32 calls;
        uint128 spent;
        uint64 lastBlock;
    }

    struct MSession {
        uint64 until;
        uint32 callsLeft;
        uint128 weiLeft;
    }

    mapping(address => MBudget) mb;
    mapping(address => MSession) ms;
    uint64 mPoolStart;
    uint128 mPoolUsed;

    function setUp() public {
        vm.warp(1_000_000);
        vm.roll(100);
        senders = [vm.addr(0xA), vm.addr(0xB), vm.addr(0xC), vm.addr(0xD)];
        GuardedSponsor.Limits memory lim = GuardedSponsor.Limits({
            maxFeePerGas: MAX_FEE,
            maxPriorityFeePerGas: MAX_PRIO,
            periodSeconds: PERIOD,
            maxCallsPerPeriod: MAX_CALLS,
            maxWeiPerPeriod: MAX_WEI,
            cooldownBlocks: COOLDOWN,
            poolWeiPerPeriod: POOL_WEI
        });
        sponsor = new GuardedSponsor(ISponsorRegistry(address(0xdead)), owner, lim);
        app = new Counter();
        vm.prank(owner);
        sponsor.setRule(address(app), Counter.bump.selector, true, MAX_GAS, 0);
        vm.prank(owner);
        sponsor.setAllowlisted(senders[0], true);
        vm.prank(owner);
        sponsor.setAllowlisted(senders[1], true);
        vm.prank(owner);
        sponsor.setVoucherSigner(vm.addr(SIGNER_PK));

        // D opens a session with a zero-cost voucher call (worst = 0), then the model reads the state.
        PaymentContext memory ctx = _ctx(senders[3], 0, 0, 0);
        GuardedSponsor.Voucher memory v = GuardedSponsor.Voucher(
            1, uint64(block.timestamp + 600), 7, uint64(block.timestamp + 3 days), 3, uint128(1) * MAX_GAS * MAX_FEE
        ); // small: runs out before the sender cap
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, sponsor.voucherDigest(ctx, ctx.calls[0], v));
        ctx.payerData = abi.encode(uint8(1), v, abi.encodePacked(r, s, vv));
        vm.prank(senders[3]);
        require(sponsor.willPay(ctx), "session open");
        for (uint256 i; i < 4; i++) _syncFromChain(senders[i]);
        mPoolStart = sponsor.poolPeriodStart();
        mPoolUsed = sponsor.poolWeiUsed();
    }

    function _ctx(address sender, uint64 gas, uint256 fee, uint256 prio)
        internal
        view
        returns (PaymentContext memory ctx)
    {
        Call[] memory calls = new Call[](1);
        calls[0] = Call(address(app), 0, abi.encodeCall(Counter.bump, (1)));
        ctx = PaymentContext(block.chainid, sender, 0, gas, fee, prio, calls, "");
    }

    function _syncFromChain(address a) internal {
        (uint64 ps, uint32 c, uint128 sp, uint64 lb) = sponsor.budgets(a);
        mb[a] = MBudget(ps, c, sp, lb);
        (uint64 u, uint32 cl, uint128 wl) = sponsor.sessions(a);
        ms[a] = MSession(u, cl, wl);
    }

    /// Reference model: would this call be approved, and with which new state? Written from the policy
    /// rules, not from the contract code paths.
    function _model(uint256 who, uint64 gas, uint256 fee, uint256 prio)
        internal
        view
        returns (bool ok, MBudget memory b, MSession memory s, uint64 ps, uint128 pu)
    {
        address a = senders[who];
        b = mb[a];
        s = ms[a];
        ps = mPoolStart;
        pu = mPoolUsed;
        if (fee > MAX_FEE || prio > MAX_PRIO || gas > MAX_GAS) return (false, b, s, ps, pu);
        uint256 worst = uint256(gas) * fee;
        if (who == 2) return (false, b, s, ps, pu); // no allowlist, no session
        if (who == 3) {
            if (s.until < block.timestamp || s.callsLeft == 0 || s.weiLeft < worst) return (false, b, s, ps, pu);
            s.callsLeft -= 1;
            s.weiLeft -= uint128(worst);
        }
        if (b.lastBlock != 0 && block.number < uint256(b.lastBlock) + COOLDOWN) return (false, b, s, ps, pu);
        if (block.timestamp >= uint256(b.periodStart) + PERIOD) {
            (b.periodStart, b.calls, b.spent) = (uint64(block.timestamp), 0, 0);
        }
        if (b.calls + 1 > MAX_CALLS || uint256(b.spent) + worst > MAX_WEI) return (false, b, s, ps, pu);
        b.calls += 1;
        b.spent += uint128(worst);
        b.lastBlock = uint64(block.number);
        if (block.timestamp >= uint256(ps) + PERIOD) (ps, pu) = (uint64(block.timestamp), 0);
        if (uint256(pu) + worst > POOL_WEI) return (false, b, s, ps, pu);
        pu += uint128(worst);
        ok = true;
    }

    uint256 approvedWei;
    uint256 startTime;

    function testFuzz_budgetModel(uint256 seed) public {
        startTime = block.timestamp;
        for (uint256 step; step < 64; step++) {
            uint256 who = _step(uint256(keccak256(abi.encode(seed, step))));
            _checkState(senders[who]);
        }
        // C (unauthorised) never got anything
        (, uint32 cCalls,,) = sponsor.budgets(senders[2]);
        assertEq(cCalls, 0, "unauthorised sender was charged");
    }

    function _step(uint256 rnd) internal returns (uint256 who) {
        who = rnd % 4;
        // mostly within caps, sometimes over, so both branches are exercised
        uint64 gas = uint64((rnd >> 8) % (uint256(MAX_GAS) * 12 / 10 + 1));
        uint256 fee = (rnd >> 72) % (uint256(MAX_FEE) * 12 / 10 + 1);
        uint256 prio = (rnd >> 136) % 2 == 0 ? 0 : (rnd >> 140) % (uint256(MAX_PRIO) * 12 / 10 + 1);
        uint256 dt = (rnd >> 200) % 8 == 0 ? (rnd >> 204) % (2 days) : (rnd >> 204) % 600;
        vm.warp(block.timestamp + dt);
        vm.roll(block.number + (rnd >> 240) % 4);

        (bool want, MBudget memory b, MSession memory s, uint64 ps, uint128 pu) = _model(who, gas, fee, prio);
        address a = senders[who];
        vm.prank(a);
        bool got;
        try sponsor.willPay(_ctx(a, gas, fee, prio)) returns (bool r) {
            got = r;
        } catch {
            got = false;
        }
        assertTrue(got == want, "contract decision differs from the reference model");
        if (got) {
            mb[a] = b;
            ms[a] = s;
            (mPoolStart, mPoolUsed) = (ps, pu);
            approvedWei += uint256(gas) * fee;
        }
    }

    function _checkState(address a) internal view {
        // state must match the model exactly
        (uint64 cps, uint32 cc, uint128 csp, uint64 clb) = sponsor.budgets(a);
        assertTrue(
            cps == mb[a].periodStart && cc == mb[a].calls && csp == mb[a].spent && clb == mb[a].lastBlock,
            "budget state drift"
        );
        (uint64 su, uint32 scl, uint128 swl) = sponsor.sessions(a);
        assertTrue(su == ms[a].until && scl == ms[a].callsLeft && swl == ms[a].weiLeft, "session state drift");
        assertEq(sponsor.poolWeiUsed(), mPoolUsed, "pool state drift");
        // safety bounds, independent of the model's bookkeeping
        assertTrue(sponsor.poolWeiUsed() <= POOL_WEI, "pool cap exceeded");
        assertTrue(csp <= MAX_WEI && cc <= MAX_CALLS, "sender cap exceeded");
        // pool windows never overlap, so time T holds at most floor(T / PERIOD) + 1 of them
        assertTrue(
            approvedWei <= ((block.timestamp - startTime) / PERIOD + 1) * uint256(POOL_WEI),
            "total spend above any possible pool allowance"
        );
    }

    /// The budget window resets at exactly periodStart + PERIOD (not one second later), and not before.
    function test_periodResetsExactlyAtBoundary() public {
        address a = senders[0];
        uint64 start;
        for (uint256 i; i < MAX_CALLS; i++) {
            vm.roll(block.number + COOLDOWN);
            vm.prank(a);
            require(sponsor.willPay(_ctx(a, 1, 1, 0)), "within budget");
            if (i == 0) (start,,,) = sponsor.budgets(a);
        }
        vm.roll(block.number + COOLDOWN);
        vm.warp(uint256(start) + PERIOD - 1);
        vm.prank(a);
        vm.expectRevert(GuardedSponsor.SenderBudgetExceeded.selector);
        sponsor.willPay(_ctx(a, 1, 1, 0));
        vm.warp(uint256(start) + PERIOD);
        vm.prank(a);
        assertTrue(sponsor.willPay(_ctx(a, 1, 1, 0)), "new window at the exact boundary");
    }
}

