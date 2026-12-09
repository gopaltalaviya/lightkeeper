// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StoreApp
/// @notice Minimal example target for sponsored calls: store(x) succeeds for x > 0 and reverts for 0, so
/// one contract shows both an approved call and an app-level revert (which the sponsor still pays for).
contract StoreApp {
    uint256 public value;

    event Stored(address indexed by, uint256 x);

    function store(uint256 x) external {
        require(x != 0, "zero");
        value = x;
        emit Stored(msg.sender, x);
    }
}
