// Sources flattened with hardhat v2.29.2 https://hardhat.org

// SPDX-License-Identifier: Apache-2.0

// File src/interfaces/IPriceFeed.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IPriceFeed
/// @notice Minimal price-feed interface consumed by `QVault`. Implemented by BOTH
///         `OraqleAggregator` (ML-DSA-87) and `ClassicAggregator` (ECDSA twin).
interface IPriceFeed {
    /// @return roundId latest finalized round (0 = never updated)
    /// @return price median price, `decimals()` decimals
    /// @return updatedAt block timestamp at which the round was finalized
    function latestRound(bytes32 feedId) external view returns (uint64 roundId, int256 price, uint64 updatedAt);

    /// @return number of decimals of every price (8)
    function decimals() external view returns (uint8);
}


// File src/AggregatorBase.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title AggregatorBase
/// @notice Shared k-of-n median-aggregation logic of the Oraqle twins. `OraqleAggregator`
///         (ML-DSA-87 via QoreChain precompiles) and `ClassicAggregator` (secp256k1 ecrecover)
///         run EXACTLY the same rules; they differ only in `_verifyObservation`. This makes the
///         Q-Day comparison honest: the only variable is the signature scheme.
/// @dev Rules enforced by `transmit` (each with its own custom error):
///      not paused; feed enabled; `roundId == latest + 1`; `obs.length >= threshold`;
///      reporter indexes strictly increasing (no duplicates) and `< reporters.length`;
///      `observedAt <= now + 30s` and `now - observedAt <= maxObservationAge`; `price > 0`;
///      a valid signature per observation; median; circuit breaker (a jump larger than
///      `maxJumpBps` vs. the previous round needs `superThreshold` observations).
abstract contract AggregatorBase is IPriceFeed {
    // ------------------------------------------------------------------ types

    /// @notice Per-feed configuration.
    struct FeedConfig {
        bool enabled;
        uint32 maxObservationAge; // seconds an observation stays usable
        uint32 heartbeat; // seconds; target max interval between rounds (off-chain transmitter + `isStale`)
        uint16 maxJumpBps; // circuit breaker: larger moves need `superThreshold` observations
    }

    /// @notice A finalized round. `signerBitmap` bit i = reporter index i (at finalization time).
    struct Round {
        uint64 roundId;
        int192 price;
        uint64 updatedAt;
        uint32 signerBitmap;
    }

    /// @notice One reporter's signed observation.
    struct Observation {
        uint8 reporterIndex;
        int192 price;
        uint64 observedAt;
        bytes signature;
    }

    // -------------------------------------------------------------- constants

    /// @notice Decimals of every price.
    uint8 public constant DECIMALS = 8;
    /// @notice Maximum reporter-set size (signer bitmap is uint32; 16 keeps calldata < 30M gas).
    uint256 public constant MAX_REPORTERS = 16;
    /// @notice Tolerated clock drift for observations stamped in the future.
    uint256 public constant MAX_FUTURE_DRIFT = 30;
    uint256 internal constant BPS = 10_000;

    // ------------------------------------------------------------------ state

    address[] internal _reporters;
    /// @notice true iff the address is in the reporter set.
    mapping(address => bool) public isReporter;
    /// @notice Minimum observations per round.
    uint8 public threshold;
    /// @notice Minimum observations for a round that trips the circuit breaker.
    uint8 public superThreshold;
    /// @notice When true, `transmit` reverts.
    bool public paused;

    mapping(bytes32 => FeedConfig) internal _feeds;
    bytes32[] internal _feedIds;
    mapping(bytes32 => bool) internal _feedKnown;
    /// @notice Latest finalized round id per feed (0 = none).
    mapping(bytes32 => uint64) public latestRoundId;
    mapping(bytes32 => mapping(uint64 => Round)) internal _rounds;

    // ----------------------------------------------------------------- events

    event RoundFinalized(
        bytes32 indexed feedId,
        uint64 indexed roundId,
        int192 price,
        uint64 updatedAt,
        uint32 signerBitmap,
        address indexed transmitter
    );
    event ObservationAccepted(bytes32 indexed feedId, uint64 indexed roundId, address indexed reporter, int192 price);
    event ReporterAdded(address indexed reporter, uint8 index);
    event ReporterRemoved(address indexed reporter, uint8 index);
    /// @notice Emitted by swap-and-pop removal: `reporter` moved from `fromIndex` to `toIndex`.
    event ReporterIndexChanged(address indexed reporter, uint8 fromIndex, uint8 toIndex);
    event ThresholdsSet(uint8 threshold, uint8 superThreshold);
    event FeedSet(bytes32 indexed feedId, bool enabled, uint32 maxObservationAge, uint32 heartbeat, uint16 maxJumpBps);
    event PausedSet(bool paused);

    // ----------------------------------------------------------------- errors

    error Paused();
    error FeedDisabled(bytes32 feedId);
    error WrongRound(uint64 expected, uint64 got);
    error NotEnoughObservations(uint256 got, uint256 needed);
    error ReporterIndexesNotStrictlyIncreasing(uint256 position);
    error UnknownReporter(uint8 reporterIndex);
    error ObservationFromFuture(uint8 reporterIndex, uint64 observedAt);
    error StaleObservation(uint8 reporterIndex, uint64 observedAt);
    error NonPositivePrice(uint8 reporterIndex);
    error BadSignature(uint8 reporterIndex);
    error JumpNeedsSupermajority(uint256 jumpBps, uint256 got, uint256 needed);

    error ZeroAddress();
    error AlreadyReporter(address reporter);
    error NotReporter(address reporter);
    error TooManyReporters();
    error InvalidThresholds(uint8 threshold, uint8 superThreshold, uint256 reporters);
    error InvalidFeedConfig(bytes32 feedId);
    error LengthMismatch();

    // ------------------------------------------------------------ constructor

    constructor(
        address[] memory reporters_,
        uint8 threshold_,
        uint8 superThreshold_,
        bytes32[] memory feedIds_,
        FeedConfig[] memory feedConfigs_
    ) {
        if (feedIds_.length != feedConfigs_.length) revert LengthMismatch();
        for (uint256 i; i < reporters_.length; ++i) {
            _addReporter(reporters_[i]);
        }
        _setThresholds(threshold_, superThreshold_);
        for (uint256 i; i < feedIds_.length; ++i) {
            _setFeed(feedIds_[i], feedConfigs_[i]);
        }
    }

    // -------------------------------------------------------------- transmit

    /// @notice Submit a round of signed observations. Permissionless: authority comes from the
    ///         reporter signatures, not from `msg.sender` (the transmitter only pays gas).
    /// @param feedId  e.g. keccak256("ETH/USD")
    /// @param roundId must equal `latestRoundId[feedId] + 1` (replay protection: every signature
    ///                commits to the round id, so it can be used for exactly one round)
    /// @param obs     observations sorted by strictly increasing `reporterIndex`
    function transmit(bytes32 feedId, uint64 roundId, Observation[] calldata obs) external {
        if (paused) revert Paused();
        FeedConfig memory cfg = _feeds[feedId];
        if (!cfg.enabled) revert FeedDisabled(feedId);
        uint64 prevId = latestRoundId[feedId];
        if (roundId != prevId + 1) revert WrongRound(prevId + 1, roundId);
        uint256 n = obs.length;
        if (n < threshold) revert NotEnoughObservations(n, threshold);

        uint256 nReporters = _reporters.length;
        int192[] memory prices = new int192[](n);
        uint32 bitmap;
        for (uint256 i; i < n; ++i) {
            Observation calldata o = obs[i];
            uint8 idx = o.reporterIndex;
            if (i != 0 && idx <= obs[i - 1].reporterIndex) revert ReporterIndexesNotStrictlyIncreasing(i);
            if (idx >= nReporters) revert UnknownReporter(idx);
            if (o.observedAt > block.timestamp + MAX_FUTURE_DRIFT) revert ObservationFromFuture(idx, o.observedAt);
            if (uint256(o.observedAt) + cfg.maxObservationAge < block.timestamp) {
                revert StaleObservation(idx, o.observedAt);
            }
            if (o.price <= 0) revert NonPositivePrice(idx);

            address reporter = _reporters[idx];
            // Signature verification allocates ~10 KB of scratch memory (key + precompile
            // calldata). Nothing of it outlives the call, so the free-memory pointer is rewound
            // afterwards: memory cost stays flat instead of growing quadratically with `n`.
            uint256 fmp;
            assembly ("memory-safe") {
                fmp := mload(0x40)
            }
            _verifyObservation(feedId, roundId, reporter, o);
            assembly ("memory-safe") {
                mstore(0x40, fmp)
            }

            prices[i] = o.price;
            bitmap |= uint32(1) << idx;
            emit ObservationAccepted(feedId, roundId, reporter, o.price);
        }

        int192 median = _median(prices);

        if (prevId != 0) {
            int256 prev = _rounds[feedId][prevId].price;
            uint256 diff = median > prev ? uint256(int256(median) - prev) : uint256(prev - int256(median));
            uint256 jumpBps = (diff * BPS) / uint256(prev);
            if (jumpBps > cfg.maxJumpBps && n < superThreshold) {
                revert JumpNeedsSupermajority(jumpBps, n, superThreshold);
            }
        }

        uint64 nowTs = uint64(block.timestamp);
        _rounds[feedId][roundId] = Round({roundId: roundId, price: median, updatedAt: nowTs, signerBitmap: bitmap});
        latestRoundId[feedId] = roundId;
        emit RoundFinalized(feedId, roundId, median, nowTs, bitmap, msg.sender);
    }

    /// @dev Must revert (with `BadSignature(o.reporterIndex)` or a key-status error) unless
    ///      `o.signature` is `reporter`'s valid signature over this aggregator's domain-separated
    ///      observation message for (`feedId`, `roundId`, `o.price`, `o.observedAt`).
    function _verifyObservation(bytes32 feedId, uint64 roundId, address reporter, Observation calldata o)
        internal
        view
        virtual;

    // ------------------------------------------------------------------ views

    /// @inheritdoc IPriceFeed
    function latestRound(bytes32 feedId) external view returns (uint64 roundId, int256 price, uint64 updatedAt) {
        Round storage r = _rounds[feedId][latestRoundId[feedId]];
        return (r.roundId, r.price, r.updatedAt);
    }

    /// @inheritdoc IPriceFeed
    function decimals() external pure returns (uint8) {
        return DECIMALS;
    }

    /// @notice The latest round as a struct (all zero if none).
    function latestRoundData(bytes32 feedId) external view returns (Round memory) {
        return _rounds[feedId][latestRoundId[feedId]];
    }

    /// @notice A historical round (all zero if it does not exist).
    function getRound(bytes32 feedId, uint64 roundId) external view returns (Round memory) {
        return _rounds[feedId][roundId];
    }

    /// @notice true if the feed has no round younger than its heartbeat.
    function isStale(bytes32 feedId) external view returns (bool) {
        uint64 updatedAt = _rounds[feedId][latestRoundId[feedId]].updatedAt;
        return updatedAt == 0 || block.timestamp - updatedAt > _feeds[feedId].heartbeat;
    }

    function feedConfig(bytes32 feedId) external view returns (FeedConfig memory) {
        return _feeds[feedId];
    }

    /// @notice Every feed id ever configured (enabled or not).
    function getFeedIds() external view returns (bytes32[] memory) {
        return _feedIds;
    }

    /// @notice Reporter set; the array index is the `reporterIndex` used in observations.
    function getReporters() external view returns (address[] memory) {
        return _reporters;
    }

    function reporters(uint256 index) external view returns (address) {
        return _reporters[index];
    }

    function reporterCount() external view returns (uint256) {
        return _reporters.length;
    }

    // ---------------------------------------------------- internal: config

    function _addReporter(address reporter) internal {
        if (reporter == address(0)) revert ZeroAddress();
        if (isReporter[reporter]) revert AlreadyReporter(reporter);
        if (_reporters.length >= MAX_REPORTERS) revert TooManyReporters();
        isReporter[reporter] = true;
        _reporters.push(reporter);
        emit ReporterAdded(reporter, uint8(_reporters.length - 1));
    }

    /// @dev Swap-and-pop: the last reporter takes the removed one's index. Observations signed
    ///      before the change are still safe: the index only selects WHOSE key verifies them.
    function _removeReporter(address reporter) internal {
        if (!isReporter[reporter]) revert NotReporter(reporter);
        uint256 len = _reporters.length;
        uint256 idx;
        while (_reporters[idx] != reporter) ++idx;
        uint256 last = len - 1;
        if (idx != last) {
            address moved = _reporters[last];
            _reporters[idx] = moved;
            emit ReporterIndexChanged(moved, uint8(last), uint8(idx));
        }
        _reporters.pop();
        isReporter[reporter] = false;
        emit ReporterRemoved(reporter, uint8(idx));
        _checkThresholds(threshold, superThreshold);
    }

    function _setThresholds(uint8 threshold_, uint8 superThreshold_) internal {
        _checkThresholds(threshold_, superThreshold_);
        threshold = threshold_;
        superThreshold = superThreshold_;
        emit ThresholdsSet(threshold_, superThreshold_);
    }

    /// @dev Invariant: 1 <= threshold <= superThreshold <= reporters.length.
    function _checkThresholds(uint8 threshold_, uint8 superThreshold_) internal view {
        if (threshold_ == 0 || threshold_ > superThreshold_ || superThreshold_ > _reporters.length) {
            revert InvalidThresholds(threshold_, superThreshold_, _reporters.length);
        }
    }

    function _setFeed(bytes32 feedId, FeedConfig memory cfg) internal {
        if (feedId == bytes32(0) || cfg.maxObservationAge == 0 || cfg.heartbeat == 0 || cfg.maxJumpBps == 0) {
            revert InvalidFeedConfig(feedId);
        }
        if (!_feedKnown[feedId]) {
            _feedKnown[feedId] = true;
            _feedIds.push(feedId);
        }
        _feeds[feedId] = cfg;
        emit FeedSet(feedId, cfg.enabled, cfg.maxObservationAge, cfg.heartbeat, cfg.maxJumpBps);
    }

    function _setPaused(bool paused_) internal {
        paused = paused_;
        emit PausedSet(paused_);
    }

    // ------------------------------------------------------- internal: math

    /// @dev Insertion sort (n <= 16) then middle element, or the mean of the two middles.
    function _median(int192[] memory a) internal pure returns (int192) {
        uint256 n = a.length;
        for (uint256 i = 1; i < n; ++i) {
            int192 key = a[i];
            uint256 j = i;
            while (j > 0 && a[j - 1] > key) {
                a[j] = a[j - 1];
                --j;
            }
            a[j] = key;
        }
        uint256 mid = n / 2;
        if (n % 2 == 1) return a[mid];
        // Both values are positive int192, so the sum cannot overflow int256.
        return int192((int256(a[mid - 1]) + int256(a[mid])) / 2);
    }
}


// File src/interfaces/IQorePQC.sol

// Original license: SPDX_License_Identifier: Apache-2.0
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


// File src/lib/QorePQC.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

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


// File src/OraqleAggregator.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;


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


// File src/OraqleNativeMirror.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title OraqleNativeMirror
/// @notice Mirrors the latest Oraqle round to QoreChain's Native (CosmWasm) lane in the SAME
///         transaction, through the CrossVM bridge precompile (0x…0901). The EVM read and the
///         Native write succeed or fail together. Target: the allowlisted `qday-receipts`
///         CosmWasm contract, message `{"record":{"note":"ORAQLE ETH/USD r<id> <price>"}}`.
/// @dev Permissionless: it only copies data already finalized by ML-DSA-87 reporters.
///      Each round is mirrored at most once per feed.
contract OraqleNativeMirror {
    /// @notice CrossVM bridge precompile.
    address public constant BRIDGE = 0x0000000000000000000000000000000000000901;
    /// @notice Target VM 1 = QoreChain Native (CosmWasm).
    uint8 public constant NATIVE_VM = 1;

    IPriceFeed public immutable oracle;
    /// @notice bech32 address of the Native receipts contract.
    string public receipts;
    /// @notice Human label per feed, e.g. "ETH/USD" (also the allow-list of mirrorable feeds).
    mapping(bytes32 => string) public labelOf;
    /// @notice Last round mirrored per feed.
    mapping(bytes32 => uint64) public lastMirroredRound;

    event Mirrored(bytes32 indexed feedId, uint64 indexed roundId, int256 price, string note, bytes nativeReply);

    error UnknownFeed(bytes32 feedId);
    error NoNewRound(bytes32 feedId, uint64 roundId);
    error BridgeCallFailed(bytes reason);
    error BridgeNotActive();
    error BadLabel();
    error LengthMismatch();

    constructor(IPriceFeed oracle_, string memory receipts_, bytes32[] memory feedIds, string[] memory labels) {
        if (feedIds.length != labels.length) revert LengthMismatch();
        oracle = oracle_;
        receipts = receipts_;
        for (uint256 i; i < feedIds.length; ++i) {
            _checkLabel(bytes(labels[i]));
            labelOf[feedIds[i]] = labels[i];
        }
    }

    /// @notice Write the latest round of `feedId` into the Native receipts contract.
    function mirror(bytes32 feedId) external returns (bytes memory reply) {
        string memory label = labelOf[feedId];
        if (bytes(label).length == 0) revert UnknownFeed(feedId);
        (uint64 roundId, int256 price,) = oracle.latestRound(feedId);
        if (roundId == 0 || roundId <= lastMirroredRound[feedId]) revert NoNewRound(feedId, roundId);
        lastMirroredRound[feedId] = roundId;

        string memory note =
            string.concat("ORAQLE ", label, " r", _uintToString(roundId), " ", _formatPrice8(uint256(price)));
        reply = _callNative(bytes(string.concat('{"record":{"note":"', note, '"}}')));
        emit Mirrored(feedId, roundId, price, note, reply);
    }

    function _callNative(bytes memory payload) private returns (bytes memory) {
        (bool ok, bytes memory ret) = BRIDGE.call(
            abi.encodeWithSignature("executeCrossVMCall(uint8,string,bytes)", NATIVE_VM, receipts, payload)
        );
        if (!ok) revert BridgeCallFailed(ret);
        // An inactive precompile "succeeds" with no data.
        if (ret.length == 0) revert BridgeNotActive();
        // Published interface: reply ABI-encoded as `bytes`; older nodes returned raw bytes.
        if (ret.length >= 64 && uint256(bytes32(ret)) == 32) return abi.decode(ret, (bytes));
        return ret;
    }

    /// @dev Labels go into a JSON string: 1..32 printable ASCII, no quote / backslash.
    function _checkLabel(bytes memory b) private pure {
        if (b.length == 0 || b.length > 32) revert BadLabel();
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x20 || c > 0x7e || c == '"' || c == "\\") revert BadLabel();
        }
    }

    /// @dev 8-decimal fixed point -> "1234.56789012". Prices from the aggregator are > 0.
    function _formatPrice8(uint256 v) private pure returns (string memory) {
        uint256 frac = v % 1e8;
        bytes memory f = bytes(_uintToString(frac));
        bytes memory padded = new bytes(8);
        for (uint256 i; i < 8; ++i) {
            padded[i] = i < 8 - f.length ? bytes1("0") : f[i - (8 - f.length)];
        }
        return string.concat(_uintToString(v / 1e8), ".", string(padded));
    }

    function _uintToString(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) ++len;
        bytes memory out = new bytes(len);
        while (v != 0) {
            out[--len] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        return string(out);
    }
}


// File src/interfaces/IERC20.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IERC20 (minimal)
interface IERC20 {
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}


// File src/QUSD.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title QUSD — minimal 18-decimal ERC-20 stablecoin, minted/burned only by its vault
/// @notice Deployed BY its `QVault` in the vault's constructor, so `vault` is immutable and
///         there is no admin, no owner and no other minter. One QUSD per vault keeps the
///         Oraqle-backed qUSD and the classic twin's qUSD-classic fully isolated.
contract QUSD is IERC20 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    /// @notice The only address allowed to mint and burn.
    address public immutable vault;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    error OnlyVault();
    error InsufficientBalance();
    error InsufficientAllowance();
    error ZeroAddress();

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
        vault = msg.sender;
    }

    modifier onlyVault() {
        if (msg.sender != vault) revert OnlyVault();
        _;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            if (a < value) revert InsufficientAllowance();
            allowance[from][msg.sender] = a - value;
        }
        _transfer(from, to, value);
        return true;
    }

    /// @notice Vault-only mint (debt issuance).
    function mint(address to, uint256 value) external onlyVault {
        if (to == address(0)) revert ZeroAddress();
        totalSupply += value;
        unchecked {
            balanceOf[to] += value;
        }
        emit Transfer(address(0), to, value);
    }

    /// @notice Vault-only burn (repay / liquidation). The vault only burns from `msg.sender` of
    ///         its own repay/liquidate calls.
    function burn(address from, uint256 value) external onlyVault {
        uint256 b = balanceOf[from];
        if (b < value) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = b - value;
            totalSupply -= value;
        }
        emit Transfer(from, address(0), value);
    }

    function _transfer(address from, address to, uint256 value) internal {
        if (to == address(0)) revert ZeroAddress();
        uint256 b = balanceOf[from];
        if (b < value) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = b - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
    }
}


// File src/QVault.sol

// Original license: SPDX_License_Identifier: Apache-2.0
pragma solidity ^0.8.24;



/// @title QVault — single-collateral CDP minting qUSD against an IPriceFeed
/// @notice Deposit collateral, mint qUSD up to 150% collateralisation (MCR), get liquidated below
///         120% (LT) with a 10% bonus to the liquidator. No admin, no upgrades. The vault is only
///         as safe as its oracle: backed by `OraqleAggregator` it inherits ML-DSA-87 security;
///         backed by `ClassicAggregator` it falls on Q-Day (see test/QDay.test.ts).
/// @dev Reentrancy: checks-effects-interactions plus a simple lock on every mutating entry point.
///      Token transfers check the return value AND accept tokens that return nothing.
contract QVault {
    uint256 public constant BPS = 10_000;
    /// @notice Minimum collateral ratio for mint/withdraw (150%).
    uint256 public constant MCR_BPS = 15_000;
    /// @notice Liquidation threshold (120%).
    uint256 public constant LT_BPS = 12_000;
    /// @notice Liquidation bonus (10%).
    uint256 public constant LIQUIDATION_BONUS_BPS = 1_000;
    uint8 public constant PRICE_DECIMALS = 8;

    IPriceFeed public immutable oracle;
    bytes32 public immutable feedId;
    IERC20 public immutable collateral;
    uint8 public immutable collateralDecimals;
    /// @notice Max age (seconds) of the oracle round used for mint/withdraw/liquidate.
    uint256 public immutable maxStale;
    /// @notice The stablecoin this vault issues (deployed by this constructor).
    QUSD public immutable qusd;
    uint256 internal immutable _collateralScale;

    struct Position {
        uint256 collateral;
        uint256 debt;
    }

    mapping(address => Position) internal _positions;
    uint256 public totalCollateral;
    uint256 public totalDebt;
    uint256 private _lock = 1;

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event Minted(address indexed user, uint256 amount);
    event Repaid(address indexed user, uint256 amount);
    event Liquidated(
        address indexed user, address indexed liquidator, uint256 repaid, uint256 seized, uint256 price
    );

    error Reentrancy();
    error ZeroAmount();
    error StalePrice(uint64 updatedAt);
    error InvalidPrice();
    error BelowMinimumCollateralRatio(uint256 healthBps);
    error InsufficientCollateral();
    error RepayExceedsDebt();
    error PositionHealthy(uint256 healthBps);
    error TransferFailed();
    error BadOracleDecimals();
    error BadCollateralDecimals();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        IPriceFeed oracle_,
        bytes32 feedId_,
        IERC20 collateral_,
        uint8 collateralDecimals_,
        uint256 maxStale_,
        string memory qusdName,
        string memory qusdSymbol
    ) {
        if (oracle_.decimals() != PRICE_DECIMALS) revert BadOracleDecimals();
        if (collateralDecimals_ > 30) revert BadCollateralDecimals();
        oracle = oracle_;
        feedId = feedId_;
        collateral = collateral_;
        collateralDecimals = collateralDecimals_;
        maxStale = maxStale_;
        _collateralScale = 10 ** collateralDecimals_;
        qusd = new QUSD(qusdName, qusdSymbol);
    }

    // --------------------------------------------------------------- actions

    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _positions[msg.sender].collateral += amount;
        totalCollateral += amount;
        emit Deposited(msg.sender, amount);
        _safeTransferFrom(msg.sender, address(this), amount);
    }

    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        if (amount > p.collateral) revert InsufficientCollateral();
        p.collateral -= amount;
        totalCollateral -= amount;
        if (p.debt != 0) _requireHealthy(p);
        emit Withdrawn(msg.sender, amount);
        _safeTransfer(msg.sender, amount);
    }

    function mint(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        p.debt += amount;
        totalDebt += amount;
        _requireHealthy(p);
        emit Minted(msg.sender, amount);
        qusd.mint(msg.sender, amount);
    }

    function repay(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Position storage p = _positions[msg.sender];
        if (amount > p.debt) revert RepayExceedsDebt();
        p.debt -= amount;
        totalDebt -= amount;
        emit Repaid(msg.sender, amount);
        qusd.burn(msg.sender, amount);
    }

    /// @notice Repay part of `user`'s debt while their health is below LT; seize collateral worth
    ///         `repayAmount * 110%` at the oracle price, capped at the user's collateral.
    function liquidate(address user, uint256 repayAmount) external nonReentrant {
        if (repayAmount == 0) revert ZeroAmount();
        Position storage p = _positions[user];
        if (repayAmount > p.debt) revert RepayExceedsDebt();
        uint256 price = _freshPrice();
        uint256 h = _health(p.collateral, p.debt, price);
        if (h >= LT_BPS) revert PositionHealthy(h);

        uint256 seizeUsd = (repayAmount * (BPS + LIQUIDATION_BONUS_BPS)) / BPS;
        uint256 seize = (seizeUsd * _collateralScale) / (price * 1e10);
        if (seize > p.collateral) seize = p.collateral;

        p.debt -= repayAmount;
        p.collateral -= seize;
        totalDebt -= repayAmount;
        totalCollateral -= seize;
        emit Liquidated(user, msg.sender, repayAmount, seize, price);

        qusd.burn(msg.sender, repayAmount);
        _safeTransfer(msg.sender, seize);
    }

    // ----------------------------------------------------------------- views

    /// @notice Position and health (bps; type(uint256).max when debt is 0). Uses the latest
    ///         oracle price WITHOUT the staleness check, so dashboards keep working.
    function positionOf(address user) external view returns (uint256 collateral_, uint256 debt, uint256 healthBps) {
        Position storage p = _positions[user];
        return (p.collateral, p.debt, _health(p.collateral, p.debt, _rawPrice()));
    }

    /// @notice USD value (18 decimals) of `user`'s collateral at the latest oracle price.
    function collateralValueUsd(address user) external view returns (uint256) {
        return _valueUsd(_positions[user].collateral, _rawPrice());
    }

    /// @notice Additional qUSD `user` could mint at the latest price (ignores staleness).
    function maxMintable(address user) external view returns (uint256) {
        Position storage p = _positions[user];
        uint256 cap = (_valueUsd(p.collateral, _rawPrice()) * BPS) / MCR_BPS;
        return cap > p.debt ? cap - p.debt : 0;
    }

    // -------------------------------------------------------------- internal

    function _requireHealthy(Position storage p) internal view {
        uint256 h = _health(p.collateral, p.debt, _freshPrice());
        if (h < MCR_BPS) revert BelowMinimumCollateralRatio(h);
    }

    function _health(uint256 coll, uint256 debt, uint256 price) internal view returns (uint256) {
        if (debt == 0) return type(uint256).max;
        return (_valueUsd(coll, price) * BPS) / debt;
    }

    /// @dev collateral (collateralDecimals) * price (8) -> USD with 18 decimals.
    function _valueUsd(uint256 coll, uint256 price) internal view returns (uint256) {
        return (coll * price * 1e10) / _collateralScale;
    }

    function _freshPrice() internal view returns (uint256) {
        (uint64 roundId, int256 price, uint64 updatedAt) = oracle.latestRound(feedId);
        if (roundId == 0 || price <= 0) revert InvalidPrice();
        if (block.timestamp - updatedAt > maxStale) revert StalePrice(updatedAt);
        return uint256(price);
    }

    function _rawPrice() internal view returns (uint256) {
        (, int256 price,) = oracle.latestRound(feedId);
        return price > 0 ? uint256(price) : 0;
    }

    function _safeTransfer(address to, uint256 amount) internal {
        _callToken(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        _callToken(abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, amount));
    }

    /// @dev Reverts unless the token has code, the call succeeded, and it returned nothing or `true`.
    function _callToken(bytes memory data) private {
        address token = address(collateral);
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}
