// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title MockCrossVmBridge — TEST ONLY stand-in for the CrossVM bridge precompile (0x…0901)
contract MockCrossVmBridge {
    uint8 public lastVm;
    string public lastContract;
    bytes public lastPayload;
    uint256 public calls;

    function executeCrossVMCall(uint8 vm, string calldata target, bytes calldata payload)
        external
        returns (bytes memory)
    {
        lastVm = vm;
        lastContract = target;
        lastPayload = payload;
        calls++;
        return bytes('{"ok":true}');
    }
}
