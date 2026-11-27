// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {AggregatorBase} from "./AggregatorBase.sol";

/// @title ClassicAggregator — the deliberately VULNERABLE twin (demo baseline only)
/// @notice Same rules as `OraqleAggregator` (shared `AggregatorBase`), but reporter signatures
///         are secp256k1/ECDSA checked with `ecrecover`, and configuration is held by a classical
///         `owner`. This is today's "industry standard". On Q-Day, anyone who recovers the
///         reporters' secp256k1 private keys from their public keys (Shor) can sign any price.
///         DO NOT USE IN PRODUCTION.
/// @dev Uses the shared Observation struct; `signature` holds a 65-byte ECDSA signature
///      `(uint8 reporterIndex, int192 price, uint64 observedAt, bytes signature /*65 B r,s,v*/)`.
contract ClassicAggregator is AggregatorBase {
    /// @notice Domain tag of classic observation messages.
    string public constant OBSERVATION_DOMAIN = "CLASSIC:obs:v1";
    /// @dev secp256k1n / 2 (EIP-2 low-s).
    uint256 internal constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// @notice Classical (secp256k1) admin.
    address public owner;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address[] memory reporters_,
        uint8 threshold_,
        uint8 superThreshold_,
        bytes32[] memory feedIds_,
        FeedConfig[] memory feedConfigs_
    ) AggregatorBase(reporters_, threshold_, superThreshold_, feedIds_, feedConfigs_) {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    /// @notice Inner message: abi.encodePacked("CLASSIC:obs:v1", chainid, this, feedId, roundId, price, observedAt).
    function observationMessage(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(OBSERVATION_DOMAIN, block.chainid, address(this), feedId, roundId, price, observedAt);
    }

    /// @notice The digest reporters sign: EIP-191 personal_sign of keccak256(observationMessage).
    ///         ethers: `wallet.signMessage(getBytes(keccak256(observationMessage(...))))`.
    function observationDigest(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt)
        public
        view
        returns (bytes32)
    {
        bytes32 inner = keccak256(observationMessage(feedId, roundId, price, observedAt));
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", inner));
    }

    /// @inheritdoc AggregatorBase
    function _verifyObservation(bytes32 feedId, uint64 roundId, address reporter, Observation calldata o)
        internal
        view
        override
    {
        bytes calldata sig = o.signature;
        if (sig.length != 65) revert BadSignature(o.reporterIndex);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadSignature(o.reporterIndex);
        address signer = ecrecover(observationDigest(feedId, roundId, o.price, o.observedAt), v, r, s);
        if (signer == address(0) || signer != reporter) revert BadSignature(o.reporterIndex);
    }

    // ------------------------------------------------------- classical admin

    function addReporter(address reporter) external onlyOwner {
        _addReporter(reporter);
    }

    function removeReporter(address reporter) external onlyOwner {
        _removeReporter(reporter);
    }

    function setThresholds(uint8 threshold_, uint8 superThreshold_) external onlyOwner {
        _setThresholds(threshold_, superThreshold_);
    }

    function setFeed(bytes32 feedId, FeedConfig calldata cfg) external onlyOwner {
        _setFeed(feedId, cfg);
    }

    function setPaused(bool paused_) external onlyOwner {
        _setPaused(paused_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
