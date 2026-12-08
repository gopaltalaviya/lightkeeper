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
}

/// @dev Demo app for local integration tests: bump(0) reverts, like the challenge reference app.
contract DemoApp {
    uint256 public n;

    function bump(uint256 x) external {
        require(x > 0, "zero");
        n += x;
    }
}
