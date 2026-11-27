// SPDX-License-Identifier: Apache-2.0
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
