// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Call, PaymentContext, IERC165, ISponsor, ISponsorRegistry} from "./interfaces/ISponsor.sol";
import {WotsVerifier} from "./pq/WotsVerifier.sol";

/// @title GuardedSponsor
/// @notice A Pharos native-sponsorship payer (`willPay`) that protects its quota against unauthorised
///         use and draining, and whose control plane can run on post-quantum (hash-based) signatures.
///
/// Authorisation paths (any one, then budgets always apply):
///   - allowlisted sender, empty payerData
///   - active session (opened earlier by a voucher), empty payerData
///   - voucher in payerData, bound to sender, call, fees, gas, expiry and nonce:
///       scheme 1 = ECDSA over the EIP-712 digest (classical)
///       scheme 2 = WOTS+ one-time signature under a Merkle root (post-quantum)
///
/// Every rejection reverts with a typed error, so a preflight `eth_call` explains why. A rejected
/// willPay makes the sponsored transaction invalid, so a rejection never costs the sponsor gas.
contract GuardedSponsor is ISponsor, IERC165 {
    // ------------------------------------------------------------------ types
    struct Rule {
        bool enabled;
        uint64 maxGas; // per-call gasLimit cap
        uint128 maxValue; // per-call msg.value cap (value is paid by the sender, default 0)
    }

    struct Limits {
        uint64 maxFeePerGas; // caps effective price -> caps what one gas unit can cost us
        uint64 maxPriorityFeePerGas; // the tip goes to the block author; uncapped tips drain the vault
        uint32 periodSeconds;
        uint32 maxCallsPerPeriod; // per sender
        uint128 maxWeiPerPeriod; // per sender, worst case gasLimit * maxFeePerGas
        uint32 cooldownBlocks; // per sender
        uint128 poolWeiPerPeriod; // all senders together
    }

    struct Budget {
        uint64 periodStart;
        uint32 calls;
        uint128 spent;
        uint64 lastBlock;
    }

    struct Session {
        uint64 until;
        uint32 callsLeft;
        uint128 weiLeft;
    }

    /// @dev kind 0 = authorise this call only; kind 1 = also open a session for the sender.
    struct Voucher {
        uint8 kind;
        uint64 expiry;
        uint256 nonce; // ECDSA: unique nonce. WOTS: must equal the leaf index.
        uint64 sessionUntil;
        uint32 sessionCalls;
        uint128 sessionWei;
    }

    struct WotsSig {
        uint32 leafIndex;
        bytes32[67] chains;
        bytes32[] authPath;
    }

    // ------------------------------------------------------------------ constants
    bytes4 private constant ISPONSOR_ID = 0x1e0cf379;
    bytes4 private constant IERC165_ID = 0x01ffc9a7;
    uint256 private constant SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(address sender,address to,uint256 value,bytes32 dataHash,uint64 gasLimit,uint256 maxFeePerGas,uint256 maxPriorityFeePerGas,uint8 kind,uint64 expiry,uint256 nonce,uint64 sessionUntil,uint32 sessionCalls,uint128 sessionWei)"
    );
    bytes32 public constant ADMIN_TYPEHASH = keccak256("AdminOp(bytes32 opHash,uint32 leafIndex,uint64 deadline)");
    uint8 private constant MAX_TREE_HEIGHT = 32;

    // ------------------------------------------------------------------ storage
    ISponsorRegistry public immutable registry;
    bytes32 private immutable _CACHED_DOMAIN_SEPARATOR;
    uint256 private immutable _CACHED_CHAIN_ID;

    address public owner; // classical admin; zero once renounced to post-quantum-only mode
    address public voucherSigner; // ECDSA voucher signer; zero disables scheme 1

    bytes32 public pqRoot; // WOTS voucher authority
    bytes32 public pqPubSeed;
    uint8 public pqHeight; // Merkle height: the tree holds 2^height one-time keys
    bytes32 public adminRoot; // WOTS admin authority (separate tree)
    bytes32 public adminPubSeed;
    uint8 public adminHeight;
    bool public paused; // emergency stop: willPay rejects everything

    Limits public limits;
    mapping(address target => mapping(bytes4 selector => Rule)) public rules;
    mapping(address sender => bool) public allowlisted;
    mapping(address sender => Budget) public budgets;
    mapping(address sender => Session) public sessions;
    mapping(address sender => uint64 epoch) public sessionEpochOf; // epoch a sender's session was opened in
    uint64 public sessionEpoch; // bumping it revokes every open session at once
    mapping(address sender => bool) public blocked; // denylist, checked before any authorisation path
    mapping(address sender => mapping(uint256 nonce => bool)) public ecdsaNonceUsed;
    mapping(bytes32 root => mapping(uint256 word => uint256 bits)) private _leafUsed;
    uint64 public poolPeriodStart;
    uint128 public poolWeiUsed;

    // ------------------------------------------------------------------ events
    event Sponsored(address indexed sender, address indexed to, bytes4 selector, uint8 path, uint256 worstCaseWei);
    event SessionOpened(address indexed sender, uint64 until, uint32 calls, uint128 weiCap);
    event RuleSet(address indexed target, bytes4 indexed selector, bool enabled, uint64 maxGas, uint128 maxValue);
    event AllowlistSet(address indexed sender, bool allowed);
    event LimitsSet(Limits limits);
    event VoucherSignerSet(address signer);
    event PqRootSet(bytes32 root, bytes32 pubSeed, uint8 height);
    event AdminRootSet(bytes32 root, bytes32 pubSeed, uint8 height);
    event OwnershipRenounced();
    event SessionRevoked(address indexed sender);
    event PausedSet(bool paused);
    event AdminExecuted(bytes4 indexed selector, uint32 leafIndex);
    event BlockedSet(address indexed sender, bool blocked);
    event AllSessionsRevoked(uint64 epoch);
    event VoucherRevoked(address indexed sender, uint256 nonce);
    event LeafBurned(bytes32 indexed root, uint256 leaf);
    event Swept(address to, uint256 amount);
    event VaultMaxGasPriceSet(uint256 maxGasPrice);
    event Funded(address indexed from, uint256 amount);
    event WithdrawRequested(uint256 amount);
    event WithdrawClaimed(address indexed to, uint256 amount);

    // ------------------------------------------------------------------ errors
    error NotSender();
    error WrongChain();
    error OneCallOnly();
    error FeeCapExceeded();
    error TargetNotAllowed(address to, bytes4 selector);
    error GasCapExceeded(uint64 gasLimit, uint64 cap);
    error ValueCapExceeded();
    error NotAuthorized();
    error VoucherExpired();
    error VoucherReplayed();
    error BadSignature();
    error UnknownScheme(uint8 scheme);
    error SessionExhausted();
    error Cooldown(uint64 nextBlock);
    error SenderBudgetExceeded();
    error PoolBudgetExceeded();
    error OnlyAdmin();
    error SponsorshipPaused();
    error BadLimits();
    error BadTreeHeight();
    error UnknownVoucherKind(uint8 kind);
    error AdminOpExpired();
    error OpNotAllowed(bytes4 selector);
    error OnlySelf();
    error BadAdminRoot();
    error ZeroAddress();
    error SenderBlocked();
    error MalformedPayerData();
    error GasPriceAboveFeeCap(uint256 maxGasPrice, uint64 feeCap);

    constructor(ISponsorRegistry registry_, address owner_, Limits memory limits_) {
        if (address(registry_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        _checkLimits(limits_);
        registry = registry_;
        owner = owner_;
        limits = limits_;
        _CACHED_CHAIN_ID = block.chainid;
        _CACHED_DOMAIN_SEPARATOR = _buildDomainSeparator();
        emit LimitsSet(limits_);
    }

    /// @notice EIP-712 domain separator; recomputed if the chain id changes (fork), so vouchers and
    ///         admin ops signed for one chain never verify on another.
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _CACHED_CHAIN_ID ? _CACHED_DOMAIN_SEPARATOR : _buildDomainSeparator();
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("GuardedSponsor"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    // ================================================================== ERC-165
    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == IERC165_ID || id == ISPONSOR_ID;
    }

    // ================================================================== willPay
    function willPay(PaymentContext calldata ctx) external returns (bool) {
        // The protocol calls willPay with the recovered sender as msg.sender. Binding the context to
        // the caller means a direct call can only ever spend the caller's own budget.
        if (paused) revert SponsorshipPaused();
        if (msg.sender != ctx.sender) revert NotSender();
        if (blocked[ctx.sender]) revert SenderBlocked();
        if (ctx.chainId != block.chainid) revert WrongChain();
        if (ctx.calls.length != 1) revert OneCallOnly();

        Limits memory lim = limits;
        if (ctx.maxFeePerGas > lim.maxFeePerGas || ctx.maxPriorityFeePerGas > lim.maxPriorityFeePerGas) {
            revert FeeCapExceeded();
        }

        Call calldata c = ctx.calls[0];
        bytes4 sel = c.data.length >= 4 ? bytes4(c.data[:4]) : bytes4(0);
        Rule memory r = rules[c.to][sel];
        if (!r.enabled) revert TargetNotAllowed(c.to, sel);
        if (ctx.gasLimit > r.maxGas) revert GasCapExceeded(ctx.gasLimit, r.maxGas);
        if (c.value > r.maxValue) revert ValueCapExceeded();

        uint256 worst = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        uint8 path = _authorize(ctx, c, worst);
        _charge(ctx.sender, worst, lim);

        emit Sponsored(ctx.sender, c.to, sel, path, worst);
        return true;
    }

    /// @return path 0 allowlist, 1 session, 2 ECDSA voucher, 3 WOTS voucher
    function _authorize(PaymentContext calldata ctx, Call calldata c, uint256 worst) internal returns (uint8 path) {
        if (ctx.payerData.length == 0) {
            if (allowlisted[ctx.sender]) return 0;
            _spendSession(ctx.sender, worst);
            return 1;
        }

        // payerData = abi.encode(uint8 scheme, Voucher v, bytes sig). Voucher is static, so the head is
        // 8 words (scheme, 6 voucher words, sig offset); the signature is read in place from calldata
        // (no copy, no external self-call).
        if (ctx.payerData.length < 288) revert MalformedPayerData(); // head + bytes length word
        (uint8 scheme, Voucher memory v) = abi.decode(ctx.payerData[:224], (uint8, Voucher));
        if (v.kind > 1) revert UnknownVoucherKind(v.kind);
        if (block.timestamp > v.expiry) revert VoucherExpired();
        bytes calldata sigData = _tailBytes(ctx.payerData, 256);
        bytes32 digest = voucherDigest(ctx, c, v);

        if (scheme == 1) {
            if (voucherSigner == address(0)) revert NotAuthorized();
            if (ecdsaNonceUsed[ctx.sender][v.nonce]) revert VoucherReplayed();
            if (_recover(digest, sigData) != voucherSigner) revert BadSignature();
            ecdsaNonceUsed[ctx.sender][v.nonce] = true;
            path = 2;
        } else if (scheme == 2) {
            bytes32 root = pqRoot;
            if (root == bytes32(0)) revert NotAuthorized();
            (uint32 leaf, bytes32[67] calldata chains, bytes32[] calldata authPath) = _wotsSig(sigData);
            if (v.nonce != leaf || authPath.length != pqHeight) revert BadSignature();
            _useLeaf(root, leaf);
            if (!WotsVerifier.verify(root, pqPubSeed, leaf, digest, chains, authPath)) revert BadSignature();
            path = 3;
        } else {
            revert UnknownScheme(scheme);
        }

        if (v.kind == 1) {
            sessions[ctx.sender] = Session(v.sessionUntil, v.sessionCalls, v.sessionWei);
            sessionEpochOf[ctx.sender] = sessionEpoch;
            emit SessionOpened(ctx.sender, v.sessionUntil, v.sessionCalls, v.sessionWei);
            _spendSession(ctx.sender, worst);
        }
    }

    function _spendSession(address sender, uint256 worst) internal {
        Session storage s = sessions[sender];
        if (s.until != 0 && sessionEpochOf[sender] != sessionEpoch) revert NotAuthorized(); // revoked in bulk
        if (s.until < block.timestamp || s.callsLeft == 0 || s.weiLeft < worst) {
            if (s.until == 0) revert NotAuthorized();
            revert SessionExhausted();
        }
        s.callsLeft -= 1;
        s.weiLeft -= uint128(worst);
    }

    function _charge(address sender, uint256 worst, Limits memory lim) internal {
        Budget storage b = budgets[sender];
        if (lim.cooldownBlocks != 0 && b.lastBlock != 0 && block.number < uint256(b.lastBlock) + lim.cooldownBlocks) {
            revert Cooldown(b.lastBlock + lim.cooldownBlocks);
        }
        if (block.timestamp >= uint256(b.periodStart) + lim.periodSeconds) {
            b.periodStart = uint64(block.timestamp);
            b.calls = 0;
            b.spent = 0;
        }
        if (b.calls + 1 > lim.maxCallsPerPeriod || uint256(b.spent) + worst > lim.maxWeiPerPeriod) {
            revert SenderBudgetExceeded();
        }
        b.calls += 1;
        b.spent += uint128(worst);
        b.lastBlock = uint64(block.number);

        if (block.timestamp >= uint256(poolPeriodStart) + lim.periodSeconds) {
            poolPeriodStart = uint64(block.timestamp);
            poolWeiUsed = 0;
        }
        if (uint256(poolWeiUsed) + worst > lim.poolWeiPerPeriod) revert PoolBudgetExceeded();
        poolWeiUsed += uint128(worst);
    }

    // ================================================================== digests
    function voucherDigest(PaymentContext calldata ctx, Call calldata c, Voucher memory v)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                VOUCHER_TYPEHASH,
                ctx.sender,
                c.to,
                c.value,
                keccak256(c.data),
                ctx.gasLimit,
                ctx.maxFeePerGas,
                ctx.maxPriorityFeePerGas,
                v.kind,
                v.expiry,
                v.nonce,
                v.sessionUntil,
                v.sessionCalls,
                v.sessionWei
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function adminDigest(bytes calldata op, uint32 leafIndex, uint64 deadline) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR(),
                keccak256(abi.encode(ADMIN_TYPEHASH, keccak256(op), leafIndex, deadline))
            )
        );
    }

    /// @dev External so the calldata-typed verifier can be reused for memory-decoded signatures.
    function verifyWots(
        bytes32 root,
        bytes32 pubSeed,
        uint32 leafIndex,
        bytes32 message,
        bytes32[67] calldata chains,
        bytes32[] calldata authPath
    ) external pure returns (bool) {
        return WotsVerifier.verify(root, pubSeed, leafIndex, message, chains, authPath);
    }

    function leafUsed(bytes32 root, uint256 leaf) public view returns (bool) {
        return (_leafUsed[root][leaf >> 8] >> (leaf & 0xff)) & 1 == 1;
    }

    function _useLeaf(bytes32 root, uint256 leaf) internal {
        if (leafUsed(root, leaf)) revert VoucherReplayed();
        _leafUsed[root][leaf >> 8] |= 1 << (leaf & 0xff);
    }

    /// @dev The ABI `bytes` whose offset word ends at byte `head` of `data`, as a bounds-checked slice.
    ///      Out-of-range offsets or lengths revert (calldata slicing and checked arithmetic).
    function _tailBytes(bytes calldata data, uint256 head) private pure returns (bytes calldata out) {
        uint256 off = uint256(bytes32(data[head - 32:head]));
        uint256 len = uint256(bytes32(data[off:off + 32]));
        out = data[off + 32:off + 32 + len];
    }

    /// @dev Reads `abi.encode(WotsSig)` in place: [0x20][leafIndex][chains x67][pathOffset] … [len][path].
    function _wotsSig(bytes calldata sig)
        private
        pure
        returns (uint32 leaf, bytes32[67] calldata chains, bytes32[] calldata authPath)
    {
        bytes calldata t = sig[uint256(bytes32(sig[0:32])):];
        uint256 rawLeaf = uint256(bytes32(t[0:32]));
        if (rawLeaf > type(uint32).max) revert BadSignature();
        leaf = uint32(rawLeaf);
        uint256 pOff = uint256(bytes32(t[68 * 32:69 * 32]));
        uint256 pLen = uint256(bytes32(t[pOff:pOff + 32]));
        if (pLen > MAX_TREE_HEIGHT) revert BadSignature();
        bytes calldata p = t[pOff + 32:pOff + 32 + pLen * 32];
        assembly {
            chains := add(t.offset, 32)
            authPath.offset := p.offset
            authPath.length := pLen
        }
    }

    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    // ================================================================== admin
    /// @dev Classical owner (until renounced) or the contract itself via a post-quantum `adminExec`.
    modifier onlyAdmin() {
        if (msg.sender != address(this) && (owner == address(0) || msg.sender != owner)) revert OnlyAdmin();
        _;
    }

    /// @notice Execute an admin call authorised by a WOTS one-time signature. Anyone may submit it.
    /// @param op       ABI-encoded call to one of the admin functions below.
    /// @param deadline Last timestamp at which the signed op may run; it is part of the signed digest.
    function adminExec(bytes calldata op, uint64 deadline, WotsSig calldata sig) external {
        bytes32 root = adminRoot;
        if (root == bytes32(0)) revert NotAuthorized();
        if (block.timestamp > deadline) revert AdminOpExpired();
        bytes4 sel = op.length >= 4 ? bytes4(op[:4]) : bytes4(0);
        if (!_isAdminSelector(sel)) revert OpNotAllowed(sel);
        if (sig.authPath.length != adminHeight) revert BadSignature();
        _useLeaf(root, sig.leafIndex);
        if (!WotsVerifier.verify(
                root, adminPubSeed, sig.leafIndex, adminDigest(op, sig.leafIndex, deadline), sig.chains, sig.authPath
            )) {
            revert BadSignature();
        }
        emit AdminExecuted(sel, sig.leafIndex);
        (bool ok, bytes memory ret) = address(this).call(op);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function _isAdminSelector(bytes4 sel) private pure returns (bool) {
        return sel == this.setRule.selector || sel == this.setAllowlisted.selector || sel == this.setLimits.selector
            || sel == this.setVoucherSigner.selector || sel == this.setPqRoot.selector
            || sel == this.setAdminRoot.selector || sel == this.revokeSession.selector || sel == this.setPaused.selector
            || sel == this.renounceToPostQuantum.selector || sel == this.requestWithdraw.selector
            || sel == this.claimWithdraw.selector || sel == this.setBlocked.selector
            || sel == this.revokeAllSessions.selector || sel == this.revokeVoucher.selector
            || sel == this.burnLeaf.selector || sel == this.sweep.selector
            || sel == this.setRegistryMaxGasPrice.selector;
    }

    function _checkLimits(Limits memory l) private pure {
        // A sender's cap above the pool is meaningless. Set it well below the pool (e.g. pool / 10) so one
        // authorised sender cannot use the whole pool for a period.
        if (l.periodSeconds == 0 || l.maxPriorityFeePerGas > l.maxFeePerGas || l.maxWeiPerPeriod > l.poolWeiPerPeriod) {
            revert BadLimits();
        }
    }

    function setRule(address target, bytes4 selector, bool enabled, uint64 maxGas, uint128 maxValue)
        external
        onlyAdmin
    {
        rules[target][selector] = Rule(enabled, maxGas, maxValue);
        emit RuleSet(target, selector, enabled, maxGas, maxValue);
    }

    function setAllowlisted(address sender, bool allowed) external onlyAdmin {
        allowlisted[sender] = allowed;
        emit AllowlistSet(sender, allowed);
    }

    function setLimits(Limits calldata l) external onlyAdmin {
        _checkLimits(l);
        limits = l;
        emit LimitsSet(l);
    }

    function setVoucherSigner(address signer) external onlyAdmin {
        voucherSigner = signer;
        emit VoucherSignerSet(signer);
    }

    function setPqRoot(bytes32 root, bytes32 pubSeed, uint8 height) external onlyAdmin {
        if (height > MAX_TREE_HEIGHT) revert BadTreeHeight();
        pqRoot = root;
        pqPubSeed = pubSeed;
        pqHeight = height;
        emit PqRootSet(root, pubSeed, height);
    }

    /// @dev A tree needs at least two keys (height >= 1). A zero root disables the post-quantum admin,
    ///      which is allowed only while the classical owner exists. Operators must never spend the last
    ///      unused admin leaf on anything but rotating to a fresh tree.
    function setAdminRoot(bytes32 root, bytes32 pubSeed, uint8 height) external onlyAdmin {
        if (height > MAX_TREE_HEIGHT) revert BadTreeHeight();
        if (root == bytes32(0) ? owner == address(0) : height == 0) revert BadAdminRoot();
        adminRoot = root;
        adminPubSeed = pubSeed;
        adminHeight = height;
        emit AdminRootSet(root, pubSeed, height);
    }

    function revokeSession(address sender) external onlyAdmin {
        delete sessions[sender];
        emit SessionRevoked(sender);
    }

    function setPaused(bool p) external onlyAdmin {
        paused = p;
        emit PausedSet(p);
    }

    function setBlocked(address sender, bool b) external onlyAdmin {
        blocked[sender] = b;
        emit BlockedSet(sender, b);
    }

    /// @notice Revoke every open session (e.g. after rotating a compromised voucher key).
    function revokeAllSessions() external onlyAdmin {
        emit AllSessionsRevoked(++sessionEpoch);
    }

    /// @notice Void an issued but unused ECDSA voucher.
    function revokeVoucher(address sender, uint256 nonce) external onlyAdmin {
        ecdsaNonceUsed[sender][nonce] = true;
        emit VoucherRevoked(sender, nonce);
    }

    /// @notice Void a one-time key: cancels an issued WOTS voucher (pqRoot) or a signed admin op (adminRoot).
    function burnLeaf(bytes32 root, uint256 leaf) external onlyAdmin {
        _leafUsed[root][leaf >> 8] |= 1 << (leaf & 0xff);
        emit LeafBurned(root, leaf);
    }

    /// @notice Drop the classical owner. Afterwards only WOTS-signed `adminExec` can change anything.
    /// @dev Callable only through `adminExec`, so a working post-quantum admin key is proven first.
    function renounceToPostQuantum() external {
        if (msg.sender != address(this)) revert OnlySelf();
        if (adminHeight == 0) revert BadAdminRoot();
        owner = address(0);
        emit OwnershipRenounced();
    }

    // ---------------------------------------------------------------- vault
    /// @notice Sets this sponsor's vault max_gasprice (P) in the SponsorRegistry. A new vault has P = 0,
    /// and the node only admits a sponsored tx with max_fee_per_gas <= P, so this must be set before
    /// anything can be sponsored. It may not exceed limits.maxFeePerGas: willPay refuses any fee above that
    /// cap, so a higher P would only admit txs the guard then rejects. P = 0 is a valid stop.
    function setRegistryMaxGasPrice(uint256 maxGasPrice) external onlyAdmin {
        uint64 cap = limits.maxFeePerGas;
        if (maxGasPrice > cap) revert GasPriceAboveFeeCap(maxGasPrice, cap);
        registry.setMaxGasPrice(maxGasPrice);
        emit VaultMaxGasPriceSet(maxGasPrice);
    }

    function fund() external payable {
        registry.lock{value: msg.value}();
        emit Funded(msg.sender, msg.value);
    }

    function requestWithdraw(uint256 amount) external onlyAdmin {
        registry.withdraw(amount);
        emit WithdrawRequested(amount);
    }

    function claimWithdraw(address payable to) external onlyAdmin {
        require(to != address(0), "zero recipient");
        uint256 before = address(this).balance;
        registry.claim();
        uint256 amount = address(this).balance - before;
        (bool ok,) = to.call{value: amount}("");
        require(ok, "transfer failed");
        emit WithdrawClaimed(to, amount);
    }

    /// @notice Recover ether held by the contract itself (not the registry vault).
    function sweep(address payable to) external onlyAdmin {
        require(to != address(0), "zero recipient");
        uint256 amount = address(this).balance;
        emit Swept(to, amount);
        (bool ok,) = to.call{value: amount}("");
        require(ok, "transfer failed");
    }

    receive() external payable {}
}
