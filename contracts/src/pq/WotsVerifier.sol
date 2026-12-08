// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title WotsVerifier
/// @notice Verifies WOTS+ (keccak256, n = 32, w = 16, 67 chains) one-time signatures batched under a
///         Merkle root. Hash-based, so it remains secure against quantum adversaries.
/// @dev Must match src/pq/wots.ts byte for byte:
///      F(x) = keccak256(pubSeed ‖ uint32 leaf ‖ uint8 chain ‖ uint8 step ‖ x)
///      leaf = keccak256(0x00 ‖ pk_0 ‖ … ‖ pk_66), node = keccak256(0x01 ‖ left ‖ right)
library WotsVerifier {
    uint256 internal constant LEN = 67;
    uint256 internal constant W1 = 15; // w - 1

    function verify(
        bytes32 root,
        bytes32 pubSeed,
        uint32 leafIndex,
        bytes32 message,
        bytes32[67] calldata chains,
        bytes32[] calldata authPath
    ) internal pure returns (bool) {
        if (authPath.length > 32) return false;
        if (authPath.length < 32 && (uint256(leafIndex) >> authPath.length) != 0) return false;

        bytes32 node = _leaf(pubSeed, leafIndex, message, chains);

        // ---- Merkle path to root ----
        uint256 idx = leafIndex;
        for (uint256 i; i < authPath.length; ++i) {
            bytes32 sib = authPath[i];
            node = (idx & 1) == 1
                ? keccak256(abi.encodePacked(bytes1(0x01), sib, node))
                : keccak256(abi.encodePacked(bytes1(0x01), node, sib));
            idx >>= 1;
        }
        return node == root;
    }

    /// @dev Completes every chain to its public-key end and hashes the 67 ends into the leaf.
    ///      Digits: 64 base-16 nibbles of the message (most significant first), then the 3-nibble
    ///      checksum of sum(15 - nibble). Chain i starts at its digit and runs to step 14.
    ///      Memory: F buffer at p = pubSeed(32) ‖ leaf(4) ‖ chain(1) ‖ step(1) ‖ x(32), 70 bytes;
    ///      leaf buffer at q = 0x00 ‖ pk_0 … pk_66, 2145 bytes.
    function _leaf(bytes32 pubSeed, uint32 leafIndex, bytes32 message, bytes32[67] calldata chains)
        private
        pure
        returns (bytes32 node)
    {
        assembly ("memory-safe") {
            let p := mload(0x40)
            let q := add(p, 0x60)
            mstore(p, pubSeed)
            mstore8(q, 0x00)

            let csum := 0
            for { let i := 0 } lt(i, 64) { i := add(i, 1) } {
                csum := add(csum, sub(15, and(shr(sub(252, shl(2, i)), message), 0xf)))
            }

            let lf := shl(224, leafIndex)
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                let x := calldataload(add(chains, shl(5, i)))
                let start := and(shr(shl(2, sub(66, i)), csum), 0xf) // checksum digits 64..66
                if lt(i, 64) { start := and(shr(sub(252, shl(2, i)), message), 0xf) }
                mstore(add(p, 0x20), or(lf, shl(216, i))) // leaf ‖ chain ‖ step = 0
                for { let s := start } lt(s, 15) { s := add(s, 1) } {
                    mstore8(add(p, 37), s)
                    mstore(add(p, 38), x)
                    x := keccak256(p, 70)
                }
                mstore(add(add(q, 1), shl(5, i)), x)
            }
            node := keccak256(q, 2145)
            mstore(0x40, add(q, 2176)) // advance the free memory pointer past both buffers
        }
    }
}
