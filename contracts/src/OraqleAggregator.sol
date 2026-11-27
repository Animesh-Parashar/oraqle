// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {AggregatorBase} from "./AggregatorBase.sol";
import {QorePQC} from "./lib/QorePQC.sol";

/// @title OraqleAggregator
/// @notice Price feeds a quantum computer can't forge. A k-of-n oracle whose observations are
///         signed with ML-DSA-87 and verified on chain by QoreChain's `pqcVerify` precompile
///         (0x…0a01). Reporter and council keys are NOT stored here: they are read live from the
///         chain's own PQ key registry via `pqcKeyStatus` (0x…0a02), which must report
///         `registered && algorithmId == 1 && possessionProven && pubkey.length == 2592`.
///
///         There is NO classical owner. Every configuration change needs `councilThreshold`
///         ML-DSA-87 signatures from the council (`executeGovernance`). The constructor is the
///         only non-PQ step (bootstrapping): the deployer's secp256k1 key sets the initial
///         configuration and keeps no privilege afterwards.
///
/// Domain separation: every signed message starts with a versioned tag ("ORAQLE:obs:v1" /
/// "ORAQLE:gov:v1", never the reserved "qorechain-" prefix) and commits to `block.chainid` and
/// `address(this)`. Observations commit to (feedId, roundId, price, observedAt); `roundId` must
/// be latest+1, so every observation is usable for exactly one round of one feed of one contract
/// on one chain. Governance messages commit to `govNonce` and `keccak256(abi.encode(actionType,
/// params))`, so every council approval is usable exactly once.
contract OraqleAggregator is AggregatorBase, QorePQC {
    /// @notice One council member's ML-DSA-87 signature over `governanceMessage`.
    struct CouncilSig {
        uint8 memberIndex;
        bytes signature;
    }

    /// @notice Domain tag of reporter observation messages.
    string public constant OBSERVATION_DOMAIN = "ORAQLE:obs:v1";
    /// @notice Domain tag of council governance messages.
    string public constant GOVERNANCE_DOMAIN = "ORAQLE:gov:v1";

    uint8 public constant ACTION_ADD_REPORTER = 1; // params: abi.encode(address)
    uint8 public constant ACTION_REMOVE_REPORTER = 2; // params: abi.encode(address)
    uint8 public constant ACTION_SET_THRESHOLDS = 3; // params: abi.encode(uint8 threshold, uint8 superThreshold)
    uint8 public constant ACTION_SET_FEED = 4; // params: abi.encode(bytes32 feedId, FeedConfig cfg)
    uint8 public constant ACTION_PAUSE = 5; // params: abi.encode(bool paused)
    uint8 public constant ACTION_SET_COUNCIL = 6; // params: abi.encode(address[] members, uint8 threshold)

    /// @notice Maximum council size.
    uint256 public constant MAX_COUNCIL = 16;

    address[] internal _council;
    /// @notice true iff the address is a council member.
    mapping(address => bool) public isCouncilMember;
    /// @notice Council signatures needed per governance action (always a strict majority).
    uint8 public councilThreshold;
    /// @notice Nonce committed to by the next governance message; increments on every success.
    uint256 public govNonce;

    event GovernanceExecuted(uint256 indexed nonce, uint8 indexed actionType, bytes32 actionHash);
    event CouncilSet(address[] members, uint8 threshold);

    error NotEnoughCouncilSignatures(uint256 got, uint256 needed);
    error CouncilIndexesNotStrictlyIncreasing(uint256 position);
    error UnknownCouncilMember(uint8 memberIndex);
    error BadCouncilSignature(uint8 memberIndex);
    error UnknownAction(uint8 actionType);
    error InvalidCouncil();

    /// @param reporters_ initial reporters (index = position)
    /// @param threshold_ min observations per round
    /// @param superThreshold_ min observations for a round that trips the circuit breaker
    /// @param council_ initial governance council
    /// @param councilThreshold_ council signatures per action (strict majority)
    /// @param feedIds_ initial feeds
    /// @param feedConfigs_ their configs
    constructor(
        address[] memory reporters_,
        uint8 threshold_,
        uint8 superThreshold_,
        address[] memory council_,
        uint8 councilThreshold_,
        bytes32[] memory feedIds_,
        FeedConfig[] memory feedConfigs_
    ) AggregatorBase(reporters_, threshold_, superThreshold_, feedIds_, feedConfigs_) {
        _setCouncil(council_, councilThreshold_);
    }

    // --------------------------------------------------------------- messages

    /// @notice The exact raw bytes reporter signs with ML-DSA-87 for one observation:
    ///         abi.encodePacked("ORAQLE:obs:v1", uint256 chainid, address this, bytes32 feedId,
    ///                          uint64 roundId, int192 price, uint64 observedAt)  (137 bytes)
    function observationMessage(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(OBSERVATION_DOMAIN, block.chainid, address(this), feedId, roundId, price, observedAt);
    }

    /// @notice keccak256(abi.encode(uint8 actionType, bytes params)).
    function actionHash(uint8 actionType, bytes memory params) public pure returns (bytes32) {
        return keccak256(abi.encode(actionType, params));
    }

    /// @notice The exact raw bytes each council member signs with ML-DSA-87:
    ///         abi.encodePacked("ORAQLE:gov:v1", uint256 chainid, address this, uint256 nonce,
    ///                          bytes32 actionHash)  (129 bytes)
    function governanceMessage(uint256 nonce, uint8 actionType, bytes calldata params)
        external
        view
        returns (bytes memory)
    {
        return _governanceMessage(nonce, actionHash(actionType, params));
    }

    function _governanceMessage(uint256 nonce, bytes32 actionHash_) internal view returns (bytes memory) {
        return abi.encodePacked(GOVERNANCE_DOMAIN, block.chainid, address(this), nonce, actionHash_);
    }

    // ------------------------------------------------------------ verification

    /// @inheritdoc AggregatorBase
    function _verifyObservation(bytes32 feedId, uint64 roundId, address reporter, Observation calldata o)
        internal
        view
        override
    {
        if (o.signature.length != MLDSA87_SIGNATURE_LENGTH) revert BadSignature(o.reporterIndex);
        bytes memory pubkey = _requireProvenKey(reporter);
        if (!_pqcVerify(pubkey, o.signature, observationMessage(feedId, roundId, o.price, o.observedAt))) {
            revert BadSignature(o.reporterIndex);
        }
    }

    // -------------------------------------------------------------- governance

    /// @notice Execute a council-approved action. Permissionless submission: authority comes
    ///         from >= `councilThreshold` ML-DSA-87 signatures over
    ///         `governanceMessage(govNonce, actionType, params)`, with strictly increasing
    ///         `memberIndex` (no duplicate signers). Works while paused (so it can unpause).
    function executeGovernance(uint8 actionType, bytes calldata params, CouncilSig[] calldata sigs) external {
        uint256 nonce = govNonce;
        bytes32 h = actionHash(actionType, params);
        bytes memory message = _governanceMessage(nonce, h);

        uint256 n = sigs.length;
        if (n < councilThreshold) revert NotEnoughCouncilSignatures(n, councilThreshold);
        uint256 nCouncil = _council.length;
        for (uint256 i; i < n; ++i) {
            CouncilSig calldata s = sigs[i];
            uint8 idx = s.memberIndex;
            if (i != 0 && idx <= sigs[i - 1].memberIndex) revert CouncilIndexesNotStrictlyIncreasing(i);
            if (idx >= nCouncil) revert UnknownCouncilMember(idx);
            if (s.signature.length != MLDSA87_SIGNATURE_LENGTH) revert BadCouncilSignature(idx);
            uint256 fmp;
            assembly ("memory-safe") {
                fmp := mload(0x40)
            }
            bytes memory pubkey = _requireProvenKey(_council[idx]);
            if (!_pqcVerify(pubkey, s.signature, message)) revert BadCouncilSignature(idx);
            assembly ("memory-safe") {
                mstore(0x40, fmp)
            }
        }

        // Effects: consume the nonce before applying, so the approval can never be reused.
        govNonce = nonce + 1;
        _applyAction(actionType, params);
        emit GovernanceExecuted(nonce, actionType, h);
    }

    function _applyAction(uint8 actionType, bytes calldata params) internal {
        if (actionType == ACTION_ADD_REPORTER) {
            _addReporter(abi.decode(params, (address)));
        } else if (actionType == ACTION_REMOVE_REPORTER) {
            _removeReporter(abi.decode(params, (address)));
        } else if (actionType == ACTION_SET_THRESHOLDS) {
            (uint8 t, uint8 st) = abi.decode(params, (uint8, uint8));
            _setThresholds(t, st);
        } else if (actionType == ACTION_SET_FEED) {
            (bytes32 feedId, FeedConfig memory cfg) = abi.decode(params, (bytes32, FeedConfig));
            _setFeed(feedId, cfg);
        } else if (actionType == ACTION_PAUSE) {
            _setPaused(abi.decode(params, (bool)));
        } else if (actionType == ACTION_SET_COUNCIL) {
            (address[] memory members, uint8 t) = abi.decode(params, (address[], uint8));
            _setCouncil(members, t);
        } else {
            revert UnknownAction(actionType);
        }
    }

    /// @dev 1 <= threshold <= members <= 16, threshold is a strict majority, no zero/duplicate.
    function _setCouncil(address[] memory members, uint8 threshold_) internal {
        uint256 n = members.length;
        if (n == 0 || n > MAX_COUNCIL || threshold_ == 0 || threshold_ > n || uint256(threshold_) * 2 <= n) {
            revert InvalidCouncil();
        }
        for (uint256 i; i < _council.length; ++i) {
            isCouncilMember[_council[i]] = false;
        }
        delete _council;
        for (uint256 i; i < n; ++i) {
            address m = members[i];
            if (m == address(0) || isCouncilMember[m]) revert InvalidCouncil();
            isCouncilMember[m] = true;
            _council.push(m);
        }
        councilThreshold = threshold_;
        emit CouncilSet(members, threshold_);
    }

    // ------------------------------------------------------------------- views

    /// @notice Council members; the array index is the `memberIndex` used in `CouncilSig`.
    function getCouncil() external view returns (address[] memory) {
        return _council;
    }
}
