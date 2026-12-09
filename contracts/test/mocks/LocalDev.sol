// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Local-only stand-in for the Pharos SponsorRegistry (vault reads used by preflight).
contract MockRegistry {
    mapping(address => uint256) public lockedBalanceOf;
    mapping(address => uint256) public withdrawalOf;

    function lock() external payable {
        lockedBalanceOf[msg.sender] += msg.value;
    }

    function lockFor(address payer) external payable {
        lockedBalanceOf[payer] += msg.value;
    }

    /// A vault's max_gasprice (P) starts at 0 and is set by the vault owner (the payer) only.
    mapping(address => uint256) public maxGasPriceOf;

    function setMaxGasPrice(uint256 p) external {
        maxGasPriceOf[msg.sender] = p;
    }

    /// Moves locked funds to a pending withdrawal (the real registry adds a delay before claim).
    function withdraw(uint256 amount) external {
        require(lockedBalanceOf[msg.sender] >= amount, "insufficient locked");
        lockedBalanceOf[msg.sender] -= amount;
        withdrawalOf[msg.sender] += amount;
    }

    function claim() external {
        uint256 amount = withdrawalOf[msg.sender];
        withdrawalOf[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "claim transfer failed");
    }
}

/// @dev Demo app for local integration tests: bump(0) reverts, like the challenge reference app.
contract DemoApp {
    uint256 public n;

    function bump(uint256 x) external {
        require(x > 0, "zero");
        n += x;
    }
}
