// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title MockERC20 — TEST/LOCAL ONLY faucet token (stands in for fETH on local networks)
contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    /// @notice 0 = standard, 1 = transfers return false (and move nothing), 2 = return no data
    uint8 public mode;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function mint(address to, uint256 value) external {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        if (mode == 1) return false;
        _transfer(msg.sender, to, value);
        _maybeReturnNothing();
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        if (mode == 1) return false;
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= value, "allowance");
            allowance[from][msg.sender] = a - value;
        }
        _transfer(from, to, value);
        _maybeReturnNothing();
        return true;
    }

    /// @dev USDT-style: succeed without return data.
    function _maybeReturnNothing() internal view {
        if (mode == 2) {
            assembly {
                return(0, 0)
            }
        }
    }

    function _transfer(address from, address to, uint256 value) internal {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
