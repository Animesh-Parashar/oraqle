// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IQorePQC
/// @notice QoreChain post-quantum precompiles (active on the qorechain-diana testnet).
///         pqcVerify    at 0x0000000000000000000000000000000000000a01
///         pqcKeyStatus at 0x0000000000000000000000000000000000000a02
/// @dev An inactive precompile address returns success with EMPTY data, so contracts in this
///      repo call them with a low-level staticcall and check the return length
///      (see `QorePQC`). This interface is used only for selectors and for off-chain tooling.
interface IQorePQC {
    /// @notice Verify an ML-DSA-87 (FIPS 204) signature over raw message bytes, empty context.
    /// @param pubkey 2592-byte ML-DSA-87 public key
    /// @param signature 4627-byte ML-DSA-87 signature
    /// @param message raw message bytes
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        view
        returns (bool valid);

    /// @notice The ML-DSA-87 key an account registered in the chain's x/pqc key registry.
    /// @return registered true if a key is registered
    /// @return algorithmId 1 = ML-DSA-87
    /// @return pubkey the registered public key (empty if none)
    /// @return possessionProven true only if registration carried a verified proof of possession
    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}
