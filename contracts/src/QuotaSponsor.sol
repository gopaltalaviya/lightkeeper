// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Call, PaymentContext, IERC165, ISponsor, ISponsorRegistry} from "./interfaces/ISponsor.sol";

/// @title QuotaSponsor
/// @notice A sponsor policy for Pharos sponsored (type 0x53) transactions that follows the Atlantic
/// rules for `willPay`:
///  - it declines by returning `false`, never by reverting;
///  - it is deterministic: no `block.timestamp`, `block.number`, `blockhash` and no external calls;
///  - an approval writes only the sender's own quota slot, so the transactions it sponsors stay parallel.
///
/// What it pays for: one call, with no value, to an allowlisted (target, selector), with a gas limit
/// under that rule's cap and a fee under the sponsor's fee cap, from a sender with quota left. Each
/// approval spends one call and the worst-case fee (`gasLimit * maxFeePerGas`) from the sender's quota.
/// Quotas do not refill by time (that would need the block clock); the owner sets them with a
/// compare-and-set on the quota and its grant version, so a re-sent grant cannot restore spent quota.
/// Pausing declines everything, and a declined sender pays its own gas: to stop cleanly, also set the
/// vault price to 0 (`setRegistryMaxGasPrice(0)`), so the node refuses the transactions before inclusion.
///
/// `explain` returns the reason `willPay` would give for the same context, for previews.
contract QuotaSponsor is ISponsor, IERC165 {
    bytes4 private constant IERC165_ID = 0x01ffc9a7;
    bytes4 private constant ISPONSOR_ID = 0x1e0cf379;

    enum Reason {
        Ok,
        Paused,
        NotSender,
        WrongChain,
        NotOneCall,
        ValueNotZero,
        NoSelector,
        TargetNotAllowed,
        GasCapExceeded,
        FeeCapExceeded,
        NoCallsLeft,
        NoWeiLeft
    }

    struct Rule {
        bool enabled;
        uint64 maxGas;
    }

    /// One slot per sender. `version` counts the owner's grants and never goes back.
    struct Quota {
        uint32 callsLeft;
        uint128 weiLeft;
        uint64 version;
    }

    ISponsorRegistry public immutable registry;
    address public owner;
    bool public paused;
    /// @notice Highest `maxFeePerGas` this sponsor pays for. The vault price may not exceed it.
    uint64 public maxFeePerGas;

    address public pendingOwner;

    mapping(address target => mapping(bytes4 selector => Rule)) public rules;
    mapping(address sender => Quota) public quotas;

    /// Same signature as GuardedSponsor's, so the same tools count it. `path` is always 0 here.
    event Sponsored(address indexed sender, address indexed to, bytes4 selector, uint8 path, uint256 worstCaseWei);
    event RuleSet(address indexed target, bytes4 indexed selector, bool enabled, uint64 maxGas);
    event QuotaSet(address indexed sender, uint32 callsLeft, uint128 weiLeft, uint64 version);
    event PausedSet(bool paused);
    event MaxFeePerGasSet(uint64 maxFeePerGas);
    event VaultMaxGasPriceSet(uint256 maxGasPrice);
    event Funded(address indexed from, uint256 amount);
    event WithdrawRequested(uint256 amount);
    event WithdrawClaimed(address indexed to, uint256 amount);
    event Swept(address indexed to, uint256 amount);
    event OwnerSet(address indexed owner);
    event OwnerProposed(address indexed owner);

    error OnlyOwner();
    error ZeroAddress();
    error QuotaChanged(uint32 callsLeft, uint128 weiLeft, uint64 version);
    error GasPriceAboveFeeCap(uint256 maxGasPrice, uint64 feeCap);
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    constructor(ISponsorRegistry registry_, address owner_, uint64 maxFeePerGas_) {
        if (address(registry_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        registry = registry_;
        owner = owner_;
        maxFeePerGas = maxFeePerGas_;
        emit OwnerSet(owner_);
        emit MaxFeePerGasSet(maxFeePerGas_);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == IERC165_ID || id == ISPONSOR_ID;
    }

    // ================================================================== willPay
    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external returns (bool) {
        (Reason r, uint256 worst) = _check(ctx);
        if (r != Reason.Ok) return false;
        Quota memory q = quotas[ctx.sender];
        unchecked {
            // _check proved callsLeft >= 1 and weiLeft >= worst; one write to the sender's slot
            quotas[ctx.sender] = Quota(q.callsLeft - 1, q.weiLeft - uint128(worst), q.version);
        }
        Call calldata c = ctx.calls[0];
        emit Sponsored(ctx.sender, c.to, bytes4(c.data[:4]), 0, worst);
        return true;
    }

    /// @notice Why `willPay` would approve or decline this context, called by the same sender, now.
    function explain(PaymentContext calldata ctx) external view returns (Reason reason, uint256 worstCaseWei) {
        return _check(ctx);
    }

    function _check(PaymentContext calldata ctx) private view returns (Reason, uint256) {
        if (paused) return (Reason.Paused, 0);
        // The native frame calls as the sender; anyone else could only spend someone else's quota.
        if (msg.sender != ctx.sender) return (Reason.NotSender, 0);
        if (ctx.chainId != block.chainid) return (Reason.WrongChain, 0);
        if (ctx.calls.length != 1) return (Reason.NotOneCall, 0);
        Call calldata c = ctx.calls[0];
        if (c.value != 0) return (Reason.ValueNotZero, 0);
        if (c.data.length < 4) return (Reason.NoSelector, 0);
        Rule memory rule = rules[c.to][bytes4(c.data[:4])];
        if (!rule.enabled) return (Reason.TargetNotAllowed, 0);
        if (ctx.gasLimit > rule.maxGas) return (Reason.GasCapExceeded, 0);
        if (ctx.maxFeePerGas > maxFeePerGas) return (Reason.FeeCapExceeded, 0);
        // Both factors are capped (uint64 gas, fee <= uint64 cap), so this cannot overflow.
        uint256 worst = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        Quota memory q = quotas[ctx.sender];
        if (q.callsLeft == 0) return (Reason.NoCallsLeft, worst);
        if (q.weiLeft < worst) return (Reason.NoWeiLeft, worst);
        return (Reason.Ok, worst);
    }

    // ================================================================== admin
    function setRule(address target, bytes4 selector, bool enabled, uint64 maxGas) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        rules[target][selector] = Rule(enabled, maxGas);
        emit RuleSet(target, selector, enabled, maxGas);
    }

    /// @notice Sets a sender's quota only if it still equals `expected` (calls, wei and grant version),
    /// and bumps the version. A retried or replayed grant fails instead of restoring quota spent in
    /// between, even when the sender has spent back down to the values it started from.
    function setQuota(address sender, Quota calldata expected, uint32 callsLeft, uint128 weiLeft) external onlyOwner {
        Quota memory cur = quotas[sender];
        if (cur.callsLeft != expected.callsLeft || cur.weiLeft != expected.weiLeft || cur.version != expected.version) {
            revert QuotaChanged(cur.callsLeft, cur.weiLeft, cur.version);
        }
        quotas[sender] = Quota(callsLeft, weiLeft, cur.version + 1);
        emit QuotaSet(sender, callsLeft, weiLeft, cur.version + 1);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Lowering the fee cap below the vault price would admit transactions this sponsor then
    /// declines (charged to their senders), so lower the vault price first.
    function setMaxFeePerGas(uint64 cap) external onlyOwner {
        uint256 p = registry.maxGasPriceOf(address(this));
        if (p > cap) revert GasPriceAboveFeeCap(p, cap);
        maxFeePerGas = cap;
        emit MaxFeePerGasSet(cap);
    }

    /// @notice Two steps, so a mistyped address cannot strand the vault: the new owner must accept.
    function proposeOwner(address owner_) external onlyOwner {
        if (owner_ == address(0)) revert ZeroAddress();
        pendingOwner = owner_;
        emit OwnerProposed(owner_);
    }

    function acceptOwner() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerSet(msg.sender);
    }

    // ================================================================== vault
    /// @notice Sets the vault's max gas price (P). The node admits a sponsored transaction only when its
    /// `maxFeePerGas <= P`, and a raised P raises the water level. P may not exceed the fee cap.
    function setRegistryMaxGasPrice(uint256 maxGasPrice) external onlyOwner {
        if (maxGasPrice > maxFeePerGas) revert GasPriceAboveFeeCap(maxGasPrice, maxFeePerGas);
        registry.setMaxGasPrice(maxGasPrice);
        emit VaultMaxGasPriceSet(maxGasPrice);
    }

    /// @notice Locks the sent value in this sponsor's vault. Anyone may fund; anyone may also call
    /// `registry.lockFor(sponsor)` directly.
    function fund() external payable {
        registry.lock{value: msg.value}();
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Starts the exit. The registry requires the whole locked balance; sponsorship stops while
    /// the exit is pending.
    function requestWithdraw(uint256 amount) external onlyOwner {
        registry.withdraw(amount);
        emit WithdrawRequested(amount);
    }

    /// @notice After the registry's delay, claims the exit into this contract and forwards it.
    function claimWithdraw(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        uint256 before = address(this).balance;
        registry.claim();
        uint256 amount = address(this).balance - before;
        emit WithdrawClaimed(to, amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Sends out any ether held by the contract itself (not the vault).
    function sweep(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = address(this).balance;
        emit Swept(to, amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Receives the registry's `claim` payout (and plain transfers, which `sweep` recovers).
    receive() external payable {}
}
