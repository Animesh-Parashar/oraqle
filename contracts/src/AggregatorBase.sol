// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IPriceFeed} from "./interfaces/IPriceFeed.sol";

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
