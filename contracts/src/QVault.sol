// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";
import {IPriceFeed} from "./interfaces/IPriceFeed.sol";
import {QUSD} from "./QUSD.sol";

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
