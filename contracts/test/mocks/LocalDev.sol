// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Local-only stand-in for the Pharos SponsorRegistry (vault reads used by preflight).
contract MockRegistry {
    mapping(address => uint256) public lockedBalanceOf;

    /// Blocks between a withdraw request and the first block it can be claimed in (Atlantic: 256).
    uint256 public constant WITHDRAW_DELAY_BLOCKS = 256;

    struct Exit {
        uint256 amount;
        uint256 readyBlock;
    }

    mapping(address => Exit) internal exits;

    /// Pending exit and the first block it can be claimed in, as the Atlantic registry answers.
    function withdrawalOf(address payer) external view returns (uint256 amount, uint256 readyBlock) {
        Exit storage e = exits[payer];
        return (e.amount, e.readyBlock);
    }

    function getWithdrawDelayBlocks() external pure returns (uint256) {
        return WITHDRAW_DELAY_BLOCKS;
    }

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

    /// Moves locked funds to a pending withdrawal, claimable after the delay (a new request restarts it).
    function withdraw(uint256 amount) external {
        require(lockedBalanceOf[msg.sender] >= amount, "insufficient locked");
        lockedBalanceOf[msg.sender] -= amount;
        Exit storage e = exits[msg.sender];
        e.amount += amount;
        e.readyBlock = block.number + WITHDRAW_DELAY_BLOCKS;
    }

    function claim() external {
        Exit memory e = exits[msg.sender];
        require(block.number >= e.readyBlock, "withdrawal not ready");
        uint256 amount = e.amount;
        delete exits[msg.sender];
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
