// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IQorePQC} from "../interfaces/IQorePQC.sol";

/// @title QorePQC
/// @notice Fail-closed helpers around QoreChain's ML-DSA-87 precompiles.
/// @dev Why low-level calls: where a precompile is not in `active_static_precompiles` (mainnet
///      today, or any non-QoreChain EVM) a call to its address SUCCEEDS and returns EMPTY data.
///      Every call here checks `ok` and the minimum return length, so an inactive precompile
///      can never be mistaken for "signature valid" or "key registered"; it reverts with
///      `PrecompileUnavailable` instead.
abstract contract QorePQC {
    /// @notice pqcVerify precompile (ML-DSA-87 verification). Lowercase on purpose.
    address internal constant PQC_VERIFY = 0x0000000000000000000000000000000000000a01;
    /// @notice pqcKeyStatus precompile (x/pqc key registry read).
    address internal constant PQC_KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    /// @notice Algorithm id of ML-DSA-87 in the x/pqc registry.
    uint8 public constant ALG_ML_DSA_87 = 1;
    /// @notice ML-DSA-87 public key length (FIPS 204).
    uint256 public constant MLDSA87_PUBKEY_LENGTH = 2592;
    /// @notice ML-DSA-87 signature length (FIPS 204).
    uint256 public constant MLDSA87_SIGNATURE_LENGTH = 4627;

    /// @notice The precompile answered with no / too little data: it is not active on this chain.
    error PrecompileUnavailable(address precompile);
    /// @notice The precompile call itself reverted.
    error PrecompileCallFailed(address precompile);
    /// @notice `account` has no key in the chain's PQ key registry.
    error KeyNotRegistered(address account);
    /// @notice `account`'s registered key is not ML-DSA-87.
    error WrongKeyAlgorithm(address account, uint8 algorithmId);
    /// @notice `account`'s key was registered without a verified proof of possession.
    error KeyNotProven(address account);
    /// @notice `account`'s registered key does not have the ML-DSA-87 length.
    error BadKeyLength(address account, uint256 length);

    /// @notice Read `account`'s ML-DSA-87 public key from the chain's registry and require
    ///         that it is registered, ML-DSA-87, proven (proof of possession) and 2592 bytes.
    /// @dev The key is read live on every use, so a key rotated on chain is picked up at once and
    ///      a revoked key stops working at once. Nothing is cached in contract storage.
    function _requireProvenKey(address account) internal view returns (bytes memory pubkey) {
        (bool ok, bytes memory ret) =
            PQC_KEY_STATUS.staticcall(abi.encodeWithSelector(IQorePQC.pqcKeyStatus.selector, account));
        if (!ok) revert PrecompileCallFailed(PQC_KEY_STATUS);
        // ABI head is 4 words (bool, uint8, offset, bool) followed by at least the length word
        // of `pubkey`. Anything shorter (in particular empty data) = precompile not active.
        if (ret.length < 160) revert PrecompileUnavailable(PQC_KEY_STATUS);
        bool registered;
        uint8 algorithmId;
        bool proven;
        (registered, algorithmId, pubkey, proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        if (!registered) revert KeyNotRegistered(account);
        if (algorithmId != ALG_ML_DSA_87) revert WrongKeyAlgorithm(account, algorithmId);
        if (!proven) revert KeyNotProven(account);
        if (pubkey.length != MLDSA87_PUBKEY_LENGTH) revert BadKeyLength(account, pubkey.length);
    }

    /// @notice ML-DSA-87 verification of `signature` over the raw `message` bytes (empty context).
    /// @return valid the precompile's verdict. Reverts if the precompile is not active.
    function _pqcVerify(bytes memory pubkey, bytes calldata signature, bytes memory message)
        internal
        view
        returns (bool valid)
    {
        (bool ok, bytes memory ret) =
            PQC_VERIFY.staticcall(abi.encodeWithSelector(IQorePQC.pqcVerify.selector, pubkey, signature, message));
        if (!ok) revert PrecompileCallFailed(PQC_VERIFY);
        if (ret.length < 32) revert PrecompileUnavailable(PQC_VERIFY);
        // abi.decode reverts unless the word is exactly 0 or 1.
        valid = abi.decode(ret, (bool));
    }
}
