// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title MockPqcKeyStatus — TEST ONLY stand-in for the pqcKeyStatus precompile (0x…0a02)
/// @notice Installed with `hardhat_setCode` at 0x…0a02. Mirrors the real precompile's ABI:
///         unknown accounts return (false, 0, 0x, false).
/// @dev Public keys are stored as contract code (SSTORE2 pattern) so a read costs ~3k gas, close
///      to the real precompile's flat 2,500, instead of ~170k for 81 cold SLOADs. This keeps the
///      gas measurements of `transmit` meaningful.
contract MockPqcKeyStatus {
    struct Entry {
        bool registered;
        uint8 algorithmId;
        bool proven;
        address keyData; // contract whose code is 0x00 ++ pubkey
    }

    mapping(address => Entry) internal _entries;

    /// @notice Register an ML-DSA-87 key (algorithmId 1).
    function setKey(address account, bytes calldata pubkey, bool proven) external {
        _entries[account] = Entry(true, 1, proven, _store(pubkey));
    }

    /// @notice Set any raw status (for negative tests: wrong algorithm, bad length, ...).
    function setRaw(address account, bool registered, uint8 algorithmId, bytes calldata pubkey, bool proven)
        external
    {
        _entries[account] = Entry(registered, algorithmId, proven, _store(pubkey));
    }

    function clear(address account) external {
        delete _entries[account];
    }

    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven)
    {
        Entry storage e = _entries[account];
        address d = e.keyData;
        if (d != address(0)) {
            uint256 len = d.code.length - 1;
            pubkey = new bytes(len);
            assembly {
                extcodecopy(d, add(pubkey, 32), 1, len)
            }
        }
        return (e.registered, e.algorithmId, pubkey, e.proven);
    }

    function _store(bytes calldata data) internal returns (address d) {
        // init code: copy runtime (0x00 ++ data) to memory and return it
        bytes memory runtime = abi.encodePacked(hex"00", data);
        bytes memory init = abi.encodePacked(
            hex"61", uint16(runtime.length), hex"80600c6000396000f3", runtime
        );
        assembly {
            d := create(0, add(init, 32), mload(init))
        }
        require(d != address(0), "store failed");
    }
}
