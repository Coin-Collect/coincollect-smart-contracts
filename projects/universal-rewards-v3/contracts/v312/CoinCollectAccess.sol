// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IAccessLedgerV312 {
    function access() external view returns (address);
    function treasuryVault() external view returns (address);
}

interface IAccessVaultV312 {
    function access() external view returns (address);
    function ledger() external view returns (address);
}

/// @notice Canonical owner, operational policies and cumulative Treasury commitments for one deployment.
contract CoinCollectAccess {
    enum Mode { None, Limited, Unlimited }

    struct Policy {
        uint64 epoch;
        uint64 revision;
        uint64 expiresAt;
        Mode mode;
    }

    struct Limit {
        uint64 revision;
        uint256 ceiling;
    }

    struct TokenBudget {
        address token;
        uint256 ceiling;
    }

    error Unauthorized();
    error InvalidPolicy();
    error InvalidDeployment();
    error AllowanceExceeded(address operator, address token, uint256 requested, uint256 remaining);

    event OwnershipNominated(address indexed currentOwner, address indexed nominee);
    event OwnershipAccepted(address indexed previousOwner, address indexed newOwner, uint64 epoch);
    event DeploymentBound(address indexed ledger, address indexed vault);
    event OperatorAuthorized(address indexed operator, Mode mode, uint64 expiresAt, uint64 revision);
    event OperatorRevoked(address indexed operator);
    event AllowanceSet(address indexed operator, address indexed token, uint256 ceiling, uint64 revision);
    event TreasuryCommitted(address indexed operator, address indexed token, address indexed component, uint256 amount);
    event CollectionApprovalChanged(address indexed collection, bytes32 runtimeHash);

    address public owner;
    address public pendingOwner;
    address public ledger;
    address public vault;
    uint64 public epoch = 1;

    address[] private operators;
    mapping(address => Policy) public operatorPolicy;
    mapping(address => mapping(address => Limit)) private limits;
    mapping(uint64 => mapping(address => mapping(address => uint256))) private commitments;
    mapping(address => bytes32) public collectionRuntimeHash;

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert InvalidPolicy();
        owner = initialOwner;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    /// @notice Binds the two budget consumers once after the owner has attached the vault.
    function bindDeployment(IAccessLedgerV312 rewards, IAccessVaultV312 treasury) external onlyOwner {
        if (ledger != address(0) || address(rewards).code.length == 0 || address(treasury).code.length == 0
            || rewards.access() != address(this) || treasury.access() != address(this)
            || rewards.treasuryVault() != address(treasury) || treasury.ledger() != address(rewards)) {
            revert InvalidDeployment();
        }
        ledger = address(rewards);
        vault = address(treasury);
        emit DeploymentBound(ledger, vault);
    }

    function nominateOwner(address nominee) external onlyOwner {
        if (nominee == owner) revert InvalidPolicy();
        pendingOwner = nominee;
        emit OwnershipNominated(owner, nominee);
    }

    /// @notice Existing operator authority ends atomically when the incoming owner accepts.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert Unauthorized();
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        ++epoch;
        emit OwnershipAccepted(previous, msg.sender, epoch);
    }

    function setCollectionApproval(address collection, bytes32 runtimeHash) external onlyOwner {
        if (collection == address(0) || (runtimeHash != 0
            && (collection.code.length == 0 || collection.codehash != runtimeHash))) revert InvalidPolicy();
        collectionRuntimeHash[collection] = runtimeHash;
        emit CollectionApprovalChanged(collection, runtimeHash);
    }

    function collectionApproved(address collection) external view returns (bool) {
        bytes32 expected = collectionRuntimeHash[collection];
        return expected != 0 && collection.codehash == expected;
    }

    /// @notice Replaces the policy and the complete token list. An omitted token has zero allowance.
    /// @dev Ceilings are cumulative within the current ownership epoch. Editing or revoking keeps used amounts.
    function setOperator(address operator, Mode mode, uint64 expiresAt, TokenBudget[] calldata budgets)
        external onlyOwner
    {
        if (operator == address(0) || operator == owner || mode == Mode.None
            || (expiresAt != 0 && expiresAt <= block.timestamp)
            || (mode == Mode.Unlimited && budgets.length != 0)) revert InvalidPolicy();

        uint64 revision = operatorPolicy[operator].revision + 1;
        if (revision == 1) operators.push(operator);
        operatorPolicy[operator] = Policy(epoch, revision, expiresAt, mode);
        emit OperatorAuthorized(operator, mode, expiresAt, revision);

        for (uint256 i; i < budgets.length; ++i) {
            TokenBudget calldata budget = budgets[i];
            Limit storage limit = limits[operator][budget.token];
            if (budget.token.code.length == 0 || limit.revision == revision) revert InvalidPolicy();
            limit.revision = revision;
            limit.ceiling = budget.ceiling;
            emit AllowanceSet(operator, budget.token, budget.ceiling, revision);
        }
    }

    function revokeOperator(address operator) external onlyOwner {
        Policy storage policy = operatorPolicy[operator];
        if (policy.epoch != epoch || policy.mode == Mode.None) revert InvalidPolicy();
        policy.mode = Mode.None;
        emit OperatorRevoked(operator);
    }

    function operatorPage(uint256 offset) external view returns (address[] memory accounts, uint256 total) {
        total = operators.length;
        if (offset >= total) return (new address[](0), total);
        uint256 count = total - offset;
        if (count > 20) count = 20;
        accounts = new address[](count);
        for (uint256 i; i < count; ++i) accounts[i] = operators[offset + i];
    }

    function canOperate(address account) public view returns (bool) {
        return account == owner || _active(operatorPolicy[account]);
    }

    function spending(address operator, address token) public view returns (
        uint256 ceiling, uint256 used, uint256 remaining
    ) {
        Policy memory policy = operatorPolicy[operator];
        Limit storage limit = limits[operator][token];
        used = commitments[epoch][operator][token];
        if (operator == owner || (_active(policy) && policy.mode == Mode.Unlimited)) {
            return (type(uint256).max, used, type(uint256).max);
        }
        if (policy.epoch == epoch && policy.mode == Mode.Limited && limit.revision == policy.revision) {
            ceiling = limit.ceiling;
            if (_active(policy) && ceiling > used) remaining = ceiling - used;
        }
    }

    /// @notice A bound component charges the original caller before moving Treasury assets.
    function consume(address operator, address token, uint256 amount) external {
        if (msg.sender != ledger && msg.sender != vault) revert Unauthorized();
        if (operator != owner) {
            if (!_active(operatorPolicy[operator])) revert Unauthorized();
            (, uint256 used, uint256 remaining) = spending(operator, token);
            if (amount > remaining) revert AllowanceExceeded(operator, token, amount, remaining);
            commitments[epoch][operator][token] = used + amount;
        }
        emit TreasuryCommitted(operator, token, msg.sender, amount);
    }

    function _active(Policy memory policy) private view returns (bool) {
        return policy.epoch == epoch && policy.mode != Mode.None
            && (policy.expiresAt == 0 || policy.expiresAt > block.timestamp);
    }
}
