// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title GasProbe — TEST ONLY: measures what the precompile MOCKS cost inside `transmit`, so the
///        gas report can swap mock costs for the real precompile prices (25,000 + 8/byte; 2,500).
contract GasProbe {
    function probe(address target, bytes calldata data) external view returns (uint256 used, uint256 inputLen) {
        uint256 g = gasleft();
        (bool ok,) = target.staticcall(data);
        used = g - gasleft();
        require(ok, "probe call failed");
        inputLen = data.length;
    }

    /// @notice Execution gas of a state-changing call (use via eth_call; nothing is committed).
    function measure(address target, bytes calldata data) external returns (uint256 used) {
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = target.call(data);
        used = g - gasleft();
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
