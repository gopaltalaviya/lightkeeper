// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Test-only WOTS+ signer mirroring src/pq/wots.ts. Slow and gas-heavy on purpose: never deploy.
contract WotsSigner {
    bytes32 public immutable secret;
    bytes32 public immutable pubSeed;
    uint256 public immutable height;
    bytes32[][] internal levels;

    constructor(bytes32 secret_, uint256 height_) {
        secret = secret_;
        height = height_;
        bytes32 ps = keccak256(abi.encodePacked(bytes1(0x02), secret_));
        pubSeed = ps;
        bytes32[] memory leaves = new bytes32[](1 << height_);
        for (uint32 i; i < leaves.length; ++i) {
            bytes memory buf = new bytes(1 + 32 * 67);
            for (uint8 c; c < 67; ++c) {
                bytes32 pk = _chain(ps, i, c, _sk(secret_, i, c), 0, 15);
                assembly ("memory-safe") {
                    mstore(add(add(buf, 0x21), mul(c, 0x20)), pk)
                }
            }
            leaves[i] = keccak256(buf);
        }
        levels.push(leaves);
        while (levels[levels.length - 1].length > 1) {
            bytes32[] memory prev = levels[levels.length - 1];
            bytes32[] memory next = new bytes32[](prev.length / 2);
            for (uint256 i; i < next.length; ++i) {
                next[i] = keccak256(abi.encodePacked(bytes1(0x01), prev[2 * i], prev[2 * i + 1]));
            }
            levels.push(next);
        }
    }

    function root() external view returns (bytes32) {
        return levels[levels.length - 1][0];
    }

    function sign(uint32 leaf, bytes32 message)
        external
        view
        returns (bytes32[67] memory chains, bytes32[] memory authPath)
    {
        uint8[67] memory d = digits(message);
        for (uint8 c; c < 67; ++c) {
            chains[c] = _chain(pubSeed, leaf, c, _sk(secret, leaf, c), 0, d[c]);
        }
        authPath = new bytes32[](height);
        uint256 idx = leaf;
        for (uint256 l; l < height; ++l) {
            authPath[l] = levels[l][idx ^ 1];
            idx >>= 1;
        }
    }

    function digits(bytes32 m) public pure returns (uint8[67] memory d) {
        uint256 csum;
        for (uint256 i; i < 32; ++i) {
            uint8 b = uint8(m[i]);
            d[2 * i] = b >> 4;
            d[2 * i + 1] = b & 0xf;
            csum += 30 - (b >> 4) - (b & 0xf);
        }
        d[64] = uint8((csum >> 8) & 0xf);
        d[65] = uint8((csum >> 4) & 0xf);
        d[66] = uint8(csum & 0xf);
    }

    function _sk(bytes32 s, uint32 leaf, uint8 c) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes1(0x03), s, leaf, c));
    }

    function _chain(bytes32 ps, uint32 leaf, uint8 c, bytes32 x, uint8 start, uint8 steps)
        internal
        pure
        returns (bytes32)
    {
        for (uint8 s = start; s < start + steps; ++s) {
            x = keccak256(abi.encodePacked(ps, leaf, c, s, x));
        }
        return x;
    }
}
