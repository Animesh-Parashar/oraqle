// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IPriceFeed} from "./interfaces/IPriceFeed.sol";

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
