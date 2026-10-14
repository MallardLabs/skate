// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

import {IMorpho, MarketParams, Id} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

import {SkateAccount, ISkateAccountFactory, IPreLiquidationFactoryLike, IPreLiquidationLike} from "./SkateAccount.sol";

/// @notice Deploys one SkateAccount per wallet (a minimal clone at a CREATE2 address salted by the wallet, so apps can
/// compute it without a lookup) and holds the settings every account reads: listed markets, skate9's fee per market,
/// the fee recipient and the router allowlist.
///
/// The owner (a timelock on mainnet) can list markets, set fees up to MAX_FEE_BPS, change the fee recipient and edit
/// the router allowlist. It can't move funds, upgrade accounts, or stop an owner from repaying and withdrawing.
contract SkateAccountFactory is ISkateAccountFactory {
    using MarketParamsLib for MarketParams;
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @notice skate9's share of a position's interest can never exceed 25%.
    uint16 public constant MAX_FEE_BPS = 2_500;

    IMorpho public immutable MORPHO;
    address public immutable IMPLEMENTATION;

    address public owner;
    address public pendingOwner;
    address public feeRecipient;

    struct MarketConfig {
        bool listed;
        uint16 feeBps;
    }

    mapping(Id => MarketConfig) public marketConfig;
    mapping(address => bool) public isRouter;
    mapping(address => bool) public isSpender;
    /// @notice The only address that may fill chunk orders (skate9's keeper).
    address public keeper;
    mapping(address => bool) public isAccount;
    EnumerableSet.AddressSet private _withOrders;
    EnumerableSet.AddressSet private _accounts;
    /// @notice Morpho's PreLiquidation factory: the only source of trim contracts accounts accept (zero: no trims).
    address public immutable PRE_LIQUIDATION_FACTORY;
    /// @notice Each market's PreLiquidation contract for gentle trims (zero: none).
    mapping(Id => address) public preLiquidationOf;
    /// @notice The next skate9 version's factory, whose accounts may take over positions when their owner allows it.
    address public successorFactory;

    event AccountCreated(address indexed owner, address indexed account);
    event MarketSet(Id indexed id, bool listed, uint16 feeBps);
    event RouterSet(address indexed target, bool allowed);
    event SpenderSet(address indexed spender, bool allowed);
    event KeeperSet(address indexed keeper);
    event PreLiquidationSet(Id indexed id, address preLiquidation);
    event SuccessorSet(address indexed factory);
    event FeeRecipientSet(address indexed recipient);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error ZeroAddress();
    error FeeTooHigh();
    error NotPreLiquidation();

    constructor(IMorpho morpho, address owner_, address feeRecipient_, address preLiquidationFactory) {
        if (address(morpho) == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        MORPHO = morpho;
        PRE_LIQUIDATION_FACTORY = preLiquidationFactory;
        IMPLEMENTATION = address(new SkateAccount(morpho, this));
        owner = owner_;
        feeRecipient = feeRecipient_;
        emit OwnershipTransferred(address(0), owner_);
        emit FeeRecipientSet(feeRecipient_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /* ACCOUNTS */

    /// @notice The account address for `user`, deployed or not.
    function accountOf(address user) public view returns (address) {
        return Clones.predictDeterministicAddress(IMPLEMENTATION, _salt(user));
    }

    /// @notice Deploy `user`'s account if it doesn't exist yet. Anyone may call it; the account is always `user`'s.
    function createAccount(address user) public returns (address account) {
        account = accountOf(user);
        if (account.code.length > 0) return account;
        Clones.cloneDeterministic(IMPLEMENTATION, _salt(user));
        isAccount[account] = true;
        _accounts.add(account);
        SkateAccount(account).initialize(user);
        emit AccountCreated(user, account);
    }

    /// @notice Deploy the caller's account if needed, then call it with `data` (e.g. an `open`), all in one
    /// transaction. The account treats the factory as its owner here, which is why the factory only ever calls the
    /// caller's own account.
    function createAndCall(bytes calldata data) external returns (address account, bytes memory result) {
        account = createAccount(msg.sender);
        result = Address.functionCall(account, data);
    }

    /* SETTINGS READ BY ACCOUNTS */

    function isListed(Id id) external view returns (bool) {
        return marketConfig[id].listed;
    }

    function feeBps(Id id) external view returns (uint16) {
        return marketConfig[id].feeBps;
    }

    /* CHUNK ORDERS */

    /// @notice Accounts report when they gain their first live order or lose their last, so the keeper can list them.
    function setHasOrders(bool hasOrders) external {
        if (!isAccount[msg.sender]) revert NotOwner();
        if (hasOrders) _withOrders.add(msg.sender);
        else _withOrders.remove(msg.sender);
    }

    /// @notice Every account (the keeper scans them for trims).
    function allAccounts() external view returns (address[] memory) {
        return _accounts.values();
    }

    /// @notice Whether `next` is `owner_`'s account on the next skate9 version.
    function isSuccessorAccount(address next, address owner_) external view returns (bool) {
        address f = successorFactory;
        return f != address(0) && SkateAccountFactory(f).isAccount(next) && SkateAccount(next).owner() == owner_;
    }

    /// @notice Accounts with at least one live chunk order.
    function accountsWithOrders() external view returns (address[] memory) {
        return _withOrders.values();
    }

    /// @notice List a market's PreLiquidation contract for gentle trims (zero to stop new authorizations). Accounts
    /// check it again themselves before authorizing it.
    function setPreLiquidation(MarketParams calldata mp, address preLiquidation) external onlyOwner {
        Id id = mp.id();
        if (preLiquidation != address(0)) {
            bool made = PRE_LIQUIDATION_FACTORY != address(0)
                && IPreLiquidationFactoryLike(PRE_LIQUIDATION_FACTORY).isPreLiquidation(preLiquidation);
            if (!made || Id.unwrap(IPreLiquidationLike(preLiquidation).ID()) != Id.unwrap(id)) {
                revert NotPreLiquidation();
            }
        }
        preLiquidationOf[id] = preLiquidation;
        emit PreLiquidationSet(id, preLiquidation);
    }

    /// @notice Name the next skate9 version's factory (zero: none).
    function setSuccessor(address factory) external onlyOwner {
        successorFactory = factory;
        emit SuccessorSet(factory);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /* ADMIN */

    /// @notice List or delist a market and set skate9's share of its interest. Delisting only stops new opens;
    /// existing positions can still be reduced, repaid and withdrawn.
    function setMarket(MarketParams calldata mp, bool listed, uint16 fee) external onlyOwner {
        if (fee > MAX_FEE_BPS) revert FeeTooHigh();
        Id id = mp.id();
        marketConfig[id] = MarketConfig({listed: listed, feeBps: fee});
        emit MarketSet(id, listed, fee);
    }

    /// @notice Allow or disallow a router (UniversalRouter, an aggregator's router, an RFQ settlement contract). Never
    /// a token, Morpho, or anything else that holds or moves funds on an account's behalf.
    function setRouter(address target, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        isRouter[target] = allowed;
        emit RouterSet(target, allowed);
    }

    /// @notice Allow or disallow an approval target. Usually the router itself; for some aggregators a separate,
    /// stable contract (0x's AllowanceHolder) or one their quote names (Rialto).
    function setSpender(address spender, bool allowed) external onlyOwner {
        if (spender == address(0)) revert ZeroAddress();
        isSpender[spender] = allowed;
        emit SpenderSet(spender, allowed);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _salt(address user) private pure returns (bytes32) {
        return bytes32(uint256(uint160(user)));
    }
}
