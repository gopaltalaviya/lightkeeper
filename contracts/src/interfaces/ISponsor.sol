// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Types and interface from the Pharos Sponsored Transactions specification.
struct Call {
    address to;
    uint256 value;
    bytes data;
}

struct PaymentContext {
    uint256 chainId;
    address sender;
    uint64 nonce;
    uint64 gasLimit;
    uint256 maxFeePerGas;
    uint256 maxPriorityFeePerGas;
    Call[] calls;
    bytes payerData;
}

interface IERC165 {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

/// @dev interfaceId = 0x1e0cf379 (the willPay selector).
interface ISponsor {
    function willPay(PaymentContext calldata ctx) external returns (bool willing);
}

/// @notice SponsorRegistry functions used by sponsors (as deployed on Pharos Atlantic).
interface ISponsorRegistry {
    function lock() external payable;
    function lockFor(address payer) external payable;
    function lockedBalanceOf(address payer) external view returns (uint256);
    function withdrawalOf(address payer) external view returns (uint256);
    function withdraw(uint256 amount) external;
    function claim() external;
    /// @notice The caller's vault max_gasprice (P). Admission requires max_fee_per_gas <= P; a new vault has P = 0.
    function setMaxGasPrice(uint256 maxGasPrice) external;
    function maxGasPriceOf(address payer) external view returns (uint256);
}
