// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title MockPqcVerify — TEST ONLY stand-in for the pqcVerify precompile (0x…0a01)
/// @notice Hardhat's EVM has no ML-DSA-87. This mock answers `true` ONLY for
///         (pubkey, signature, message) tuples that the test harness pre-approved AFTER verifying
///         them with real ML-DSA-87 in JavaScript (the qorechain pqc package, mldsa87.verify) over the exact
///         message bytes produced by the contract under test. Everything else returns `false`,
///         exactly like the real precompile would for an invalid signature.
///         `acceptAll` exists only for local devnet dry-runs (never on a real chain).
contract MockPqcVerify {
    mapping(bytes32 => bool) public approved;
    bool public acceptAll;

    /// @notice tupleId = keccak256(abi.encodePacked(keccak256(pubkey), keccak256(sig), keccak256(msg)))
    function tupleId(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encodePacked(keccak256(pubkey), keccak256(signature), keccak256(message)));
    }

    function approve(bytes32 id) external {
        approved[id] = true;
    }

    function setAcceptAll(bool v) external {
        acceptAll = v;
    }

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool)
    {
        return acceptAll || approved[tupleId(pubkey, signature, message)];
    }
}
