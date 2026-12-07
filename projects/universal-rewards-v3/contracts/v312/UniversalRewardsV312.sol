// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {CoinCollectAccess} from "./CoinCollectAccess.sol";

import {IWrappedNative, UniversalRewards} from "../UniversalRewards.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {TreasuryAssetsV36} from "../v36/TreasuryAssetsV36.sol";
import {TreasuryVault} from "../TreasuryVault.sol";
import {RewardSwapAdapter} from "../RewardSwapAdapter.sol";
import {TreasuryRewardFunding} from "../v37/TreasuryRewardFunding.sol";
import {RewardAccountingV311} from "../v311/RewardAccountingV311.sol";
import {FinalizedOwnershipVerifier} from "../FinalizedOwnershipVerifier.sol";
import {IManagedCollection, ManagedRewardPositions} from "../ManagedRewardPositions.sol";
import {RewardRoutePlannerV312} from "./RewardRoutePlannerV312.sol";
import {TreasuryVaultV312} from "./TreasuryVaultV312.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {DirectPositionsV311} from "../v311/DirectPositionsV311.sol";
import {LedgerFundingV311} from "../v311/LedgerFundingV311.sol";
import {PoolConfigurationV311} from "../v311/PoolConfigurationV311.sol";

/// @notice Canonical Polygon reward ledger with statically linked setup, funding and direct position modules.
contract UniversalRewardsV312 is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant SOURCE_CHAIN = 137;
    uint256 public constant PRECISION = 1e18;
    uint256 public constant MAX_POSITIONS = type(uint16).max;
    uint256 public constant MAX_BATCH = 32;
    uint256 public constant MAX_REWARDS = 4;
    uint256 public constant MAX_COLLECTIONS = 16;
    uint256 public constant MIN_REPLENISH_INTERVAL = 15 minutes;
    uint256 public constant MAX_REPLENISH_INTERVAL = 30 days;
    uint256 public constant MAX_REPLENISH_DEADLINE = 5 minutes;
    uint256 public constant CLAIM_PERIOD = 30 days;
    bool public constant DIRECT_TREASURY_REWARDS = true;

    error Unauthorized();
    error InvalidNetwork();
    error InvalidConfiguration();
    error UnavailablePool();
    error InvalidToken();
    error NoSeatAvailable();
    error NotCurrentOwner();
    error AlreadyEnrolled();
    error NotEnrolled();
    error InvalidReceipt();
    error PoolNotEnded();
    error InvalidFundingPlan();
    error InvalidFundingEpoch();
    error FundingUnavailable();
    error InvalidDeadline();
    error ClaimPeriodEnded();
    error ClaimPeriodOpen();
    event PoolCreated(uint256 indexed poolId, uint64 start, uint64 end, string metadataURI);
    event RewardFunded(uint256 indexed poolId, address indexed token, address indexed funder, uint256 amount);
    event Joined(
        uint256 indexed poolId,
        bytes32 indexed nft,
        address indexed owner,
        uint256 sourceChainId,
        address collection,
        uint256 tokenId
    );
    event SeatChanged(uint256 indexed poolId, bytes32 indexed nft, address indexed owner);
    event Claimed(uint256 indexed poolId, bytes32 indexed nft, address indexed token, address owner, uint256 amount);
    event SurplusRecovered(uint256 indexed poolId, address indexed token, uint256 amount);
    event ExpiredRewardsRecovered(uint256 indexed poolId, address indexed token, uint256 amount);
    event FundingConfigured(uint256 indexed poolId, address indexed asset, uint128 budget, uint32 interval);
    event BudgetFunded(uint256 indexed poolId, address indexed asset, address indexed funder, uint256 amount);
    event FundingPaused(uint256 indexed poolId, bool paused);
    event Replenished(
        uint256 indexed poolId,
        address indexed token,
        uint32 indexed epoch,
        address executor,
        uint256 spent,
        uint256 received
    );
    event BudgetRecovered(uint256 indexed poolId, address indexed asset, uint256 amount);
    event TreasuryVaultAttached(address indexed vault);

    CoinCollectAccess public immutable access;
    address public immutable wrappedNative;
    RewardSwapAdapter public immutable swapAdapter;
    FinalizedOwnershipVerifier public immutable remoteVerifier;
    TreasuryVault public treasuryVault;
    uint256 public poolCount;
    mapping(address => bool) private bootstrapTokens;
    address[] private fundingAssets;
    mapping(uint256 => UniversalRewards.Pool) internal pools;
    mapping(address => bool) public managedCollection;
    mapping(bytes32 => address) public managedAdapter;
    TreasuryAssetsV36 public immutable registry;

    constructor(RewardRoutePlannerV312 planner) {
        CoinCollectAccess authority = planner.access();
        address wrapped = planner.wrappedNative();
        RewardSwapAdapter adapter = RewardSwapAdapter(address(planner));
        if (block.chainid != SOURCE_CHAIN && block.chainid != 31337) revert InvalidNetwork();
        if (address(authority).code.length == 0) revert InvalidConfiguration();
        if (wrapped.code.length == 0) revert InvalidToken();
        if (adapter.wrappedNative() != wrapped) revert InvalidConfiguration();
        access = authority;
        bootstrapTokens[wrapped] = true;
        fundingAssets.push(wrapped);
        wrappedNative = wrapped;
        swapAdapter = adapter;
        remoteVerifier = FinalizedOwnershipVerifier(address(0));
        registry = TreasuryAssetsV36(address(planner.registry()));
    }

    function admin() public view returns (address) {
        return access.owner();
    }

    function treasury() public view returns (address) {
        return access.owner();
    }

    modifier onlyOperator() {
        if (!access.canOperate(msg.sender)) revert Unauthorized();
        _;
    }

    function VERSION() external pure returns (string memory) {
        return "3.12.0";
    }

    function createPool(UniversalRewards.PoolConfig calldata config, UniversalRewards.CollectionRule[] calldata collections, UniversalRewards.RewardConfig[] calldata rewards)
        external
        onlyOperator nonReentrant
        returns (uint256 poolId)
    {
        return _createPool(config, collections, rewards);
    }

    function createFundedPool(
        UniversalRewards.PoolConfig calldata config,
        UniversalRewards.CollectionRule[] calldata collections,
        UniversalRewards.RewardConfig[] calldata rewards,
        UniversalRewards.FundingConfig calldata funding
    ) external onlyOperator nonReentrant returns (uint256 poolId) {
        poolId = _createPool(config, collections, rewards);
        _configureFunding(poolId, funding.asset, funding.budget, funding.interval, funding.allocations);
    }

    /// @notice Only the current owner can attach its vault, once.
    function attachTreasuryVault(TreasuryVault vault) external nonReentrant {
        if (msg.sender != treasury()) revert Unauthorized();
        if (
            address(treasuryVault) != address(0) || address(vault.ledger()) != address(this)
                || vault.owner() != treasury() || vault.wrappedNative() != wrappedNative
        ) revert InvalidConfiguration();
        _validateTreasury(vault);
        treasuryVault = vault;
        emit TreasuryVaultAttached(address(vault));
    }

    function createTreasuryFundedPool(
        UniversalRewards.PoolConfig calldata config,
        UniversalRewards.CollectionRule[] calldata collections,
        UniversalRewards.RewardConfig[] calldata rewards,
        UniversalRewards.FundingConfig calldata funding,
        uint128 initialAllocation,
        bool consolidated
    ) external onlyOperator nonReentrant returns (uint256 poolId) {
        poolId = _createPool(config, collections, rewards);
        if (funding.asset == address(0)) {
            if (funding.budget != 0 || funding.interval != 0 || funding.allocations.length != 0
                || initialAllocation != 0 || consolidated) revert InvalidFundingPlan();
            _fundDirectTreasuryRewards(poolId, rewards);
            return poolId;
        }
        _configureFunding(poolId, funding.asset, funding.budget, funding.interval, funding.allocations);
        UniversalRewards.Pool storage pool = pools[poolId];
        pool.treasuryBacked = true;
        pool.consolidated = consolidated;
        _allocateTreasuryBudget(poolId, pool, initialAllocation);
    }

    /// @dev Each cap is the amount transferred into that token's distributable inventory.
    function _fundDirectTreasuryRewards(uint256 poolId, UniversalRewards.RewardConfig[] calldata rewards) private {
        if (address(treasuryVault) == address(0)) revert FundingUnavailable();

        for (uint256 i; i < rewards.length; ++i) {
            access.consume(msg.sender, rewards[i].token, rewards[i].cap);
        }
        TreasuryRewardFunding.fund(pools[poolId], poolId, treasuryVault, rewards);
    }

    function _validateTreasury(TreasuryVault vault) private view {
        TreasuryVaultV312 candidate = TreasuryVaultV312(payable(address(vault)));
        if (candidate.access() != access || address(candidate.registry()) != address(registry) || address(candidate.planner()) != address(swapAdapter)) {
            revert InvalidConfiguration();
        }
    }

    function allocateTreasuryBudget(uint256 poolId, uint128 amount) external onlyOperator nonReentrant {
        UniversalRewards.Pool storage pool = _pool(poolId);
        if (!pool.treasuryBacked) revert InvalidFundingPlan();
        _allocateTreasuryBudget(poolId, pool, amount);
    }

    function treasuryFunding(uint256 poolId) external view returns (bool treasuryBacked, bool consolidated) {
        UniversalRewards.Pool storage pool = _pool(poolId);
        return (pool.treasuryBacked, pool.consolidated);
    }

    function _allocateTreasuryBudget(uint256 poolId, UniversalRewards.Pool storage pool, uint128 amount) private {
        access.consume(msg.sender, pool.funding.asset, amount);
        LedgerFundingV311.allocateTreasuryBudget(poolId, pool, amount, treasuryVault);
    }

    function supportedTokens(address token) external view returns (bool) {
        return registry.permitted(token, 2);
    }

    function supportedAssets() external view returns (address[] memory) {
        return registry.registeredAssets();
    }

    function _createPool(UniversalRewards.PoolConfig calldata config, UniversalRewards.CollectionRule[] calldata collections, UniversalRewards.RewardConfig[] calldata rewards)
        private returns (uint256 poolId)
    {
        if (collections.length > MAX_COLLECTIONS) revert InvalidConfiguration();
        for (uint256 i; i < collections.length; ++i) {
            address collection = collections[i].collection;
            if (!managedCollection[collection] && !access.collectionApproved(collection)) revert InvalidConfiguration();
        }
        poolId = ++poolCount;
        PoolConfigurationV311.create(pools[poolId], managedCollection, registry, poolId, config, collections, rewards);
    }

    function nftKey(uint256 sourceChainId, address collection, uint256 tokenId) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, collection, tokenId));
    }

    function poolState(uint256 poolId)
        external
        view
        returns (UniversalRewards.PoolConfig memory config, uint64 checkedUntil, uint16 activeWallets, uint64 totalWeight, uint256 activeNfts)
    {
        UniversalRewards.Pool storage pool = _pool(poolId);
        return (pool.config, pool.checkedUntil, pool.activeWallets, pool.totalWeight, pool.activeNfts);
    }

    function collectionRules(uint256 poolId) external view returns (UniversalRewards.CollectionRule[] memory) {
        return _pool(poolId).collections;
    }

    function rewardsOf(uint256 poolId) external view returns (address[] memory) {
        return _pool(poolId).rewardTokens;
    }

    function rewardState(uint256 poolId, address token) external view returns (UniversalRewards.Reward memory) {
        return _pool(poolId).rewards[token];
    }

    /// @notice Aggregate reserved credits in scaled units, including unsettled earnings.
    /// Per-NFT payouts round down independently to whole ERC-20 base units.
    function rewardSettlement(uint256 poolId, address token)
        external view returns (uint256 claimLiability, uint128 expiredRecovered)
    {
        UniversalRewards.Pool storage pool = _pool(poolId);
        UniversalRewards.Reward storage reward = pool.rewards[token];
        expiredRecovered = pool.expiredRecovered[token];
        if (RewardAccountingV311.claimPeriodEnded(pool)) return (0, expiredRecovered);
        claimLiability = reward.committed + RewardAccountingV311.indexDelta(pool, reward, RewardAccountingV311.through(pool)) * pool.totalWeight;
    }

    function positionState(uint256 poolId, bytes32 key) external view returns (UniversalRewards.Position memory) {
        return _pool(poolId).positions[key];
    }

    /// @notice Paged enrollment history includes expired and departed positions that may still hold credits.
    function positionKeys(uint256 poolId, uint256 offset, uint256 limit)
        external view returns (bytes32[] memory keys, uint256 total)
    {
        return _page(_pool(poolId).enrollmentHistory, offset, limit);
    }

    /// @notice Positions observed for this wallet. Check current ERC-721 ownership before paying.
    function walletPositionKeys(uint256 poolId, address account, uint256 offset, uint256 limit)
        external view returns (bytes32[] memory keys, uint256 total)
    {
        return _page(_pool(poolId).walletHistory[account], offset, limit);
    }

    function _page(bytes32[] storage history, uint256 offset, uint256 limit)
        private view returns (bytes32[] memory keys, uint256 total)
    {
        if (limit == 0 || limit > MAX_BATCH) revert InvalidConfiguration();
        total = history.length;
        if (offset >= total) return (new bytes32[](0), total);
        uint256 length = total - offset;
        if (length > limit) length = limit;
        keys = new bytes32[](length);
        for (uint256 i; i < length; ++i) keys[i] = history[offset + i];
    }

    function walletsNftCount(uint256 poolId, address account) external view returns (uint256) {
        return _pool(poolId).seatsByWallet[account];
    }

    function walletPositionStats(uint256 poolId, address account) external view returns (uint16 count, uint64 power) {
        UniversalRewards.Pool storage pool = _pool(poolId);
        return (pool.seatsByWallet[account], pool.powerByWallet[account]);
    }

    /// @notice Credits follow the NFT key. An overdue remote proof is a conservative preview boundary.
    function claimable(uint256 poolId, bytes32 key, address token) external view returns (uint256) {
        UniversalRewards.Pool storage pool = _pool(poolId);
        if (RewardAccountingV311.claimPeriodEnded(pool)) return 0;
        uint256 credit = pool.credits[key][token];
        UniversalRewards.Position storage position = pool.positions[key];
        if (position.seatOwner != address(0)) {
            UniversalRewards.Reward storage reward = pool.rewards[token];
            UniversalRewards.RewardIndex storage index = pool.indexes[token];
            uint256 current = index.perWeight + RewardAccountingV311.indexDelta(pool, reward, RewardAccountingV311.through(pool));
            credit += (current - index.debt[key]) * position.weight;
        }
        return credit / PRECISION;
    }

    function fundReward(uint256 poolId, address token, uint128 amount) external nonReentrant {
        LedgerFundingV311.fundReward(_pool(poolId), poolId, token, amount);
    }

    /// @notice One funding asset and fixed splits. A WPOL plan also accepts native POL deposits.
    function configureFunding(uint256 poolId, address asset, uint128 budget, uint32 interval, uint16[] calldata splits)
        external onlyOperator nonReentrant
    {
        if (block.timestamp >= _pool(poolId).config.start) revert InvalidFundingPlan();
        _configureFunding(poolId, asset, budget, interval, splits);
    }

    function _configureFunding(uint256 poolId, address asset, uint128 budget, uint32 interval, uint16[] calldata splits)
        private
    {
        LedgerFundingV311.configureFunding(_pool(poolId), registry, swapAdapter, poolId, asset, budget, interval, splits);
    }

    function fundingState(uint256 poolId) external view returns (UniversalRewards.FundingPlan memory) {
        return _pool(poolId).funding;
    }

    function fundingLane(uint256 poolId, address rewardToken) external view returns (UniversalRewards.FundingLane memory) {
        return _pool(poolId).lanes[rewardToken];
    }

    function setFundingPaused(uint256 poolId, bool paused) external onlyOperator nonReentrant {
        UniversalRewards.Pool storage pool = _pool(poolId);
        if (pool.funding.asset == address(0)) revert InvalidFundingPlan();
        pool.funding.paused = paused;
        emit FundingPaused(poolId, paused);
    }

    function fundBudget(uint256 poolId, uint128 amount) external payable nonReentrant {
        UniversalRewards.Pool storage pool = _pool(poolId);
        UniversalRewards.FundingPlan storage plan = pool.funding;
        if (
            pool.treasuryBacked || plan.asset == address(0) || amount == 0 || amount > plan.budget - plan.deposited
                || block.timestamp >= pool.config.end
        ) revert FundingUnavailable();

        IERC20 asset = IERC20(plan.asset);
        uint256 beforeBalance = asset.balanceOf(address(this));
        if (msg.value == 0) {
            asset.safeTransferFrom(msg.sender, address(this), amount);
        } else {
            if (msg.value != amount || plan.asset != wrappedNative) revert InvalidFundingPlan();
            IWrappedNative(wrappedNative).deposit{value: amount}();
        }
        if (asset.balanceOf(address(this)) - beforeBalance != amount) revert InvalidReceipt();
        plan.deposited += amount;
        emit BudgetFunded(poolId, address(asset), msg.sender, amount);
    }

    /// @return epoch Current purchase window. Epoch zero is available for a pre-start purchase.
    /// @return amount Maximum input this window if projected inventory needs replenishment.
    /// @return target UniversalRewards.Reward inventory desired for the next interval, in reward base units.
    function nextReplenishment(uint256 poolId, address rewardToken)
        external view returns (uint32 epoch, uint256 amount, uint256 target)
    {
        return LedgerFundingV311.nextReplenishment(_pool(poolId), treasuryVault, rewardToken);
    }

    function replenish(uint256 poolId, address rewardToken, uint32 expectedEpoch, uint256 minimum, uint256 deadline)
        external nonReentrant returns (uint256 received)
    {
        if (deadline < block.timestamp || deadline - block.timestamp > MAX_REPLENISH_DEADLINE) {
            revert InvalidDeadline();
        }
        return LedgerFundingV311.replenish(_pool(poolId), treasuryVault, swapAdapter, poolId, rewardToken, expectedEpoch, minimum, deadline);
    }

    function recoverBudget(uint256 poolId) external nonReentrant returns (uint256 amount) {
        return LedgerFundingV311.recoverBudget(_pool(poolId), treasuryVault, treasury(), poolId);
    }

    function recoverSurplus(uint256 poolId, address token) external nonReentrant returns (uint256 amount) {
        return LedgerFundingV311.recoverSurplus(_pool(poolId), treasuryVault, treasury(), poolId, token);
    }

    /// @notice Anyone may settle one expired reward token to the current owner or the attached Treasury.
    function recoverExpiredRewards(uint256 poolId, address token) external nonReentrant returns (uint256 amount) {
        return LedgerFundingV311.recoverExpiredRewards(_pool(poolId), treasuryVault, treasury(), poolId, token);
    }

    function join(uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external nonReentrant {
        DirectPositionsV311.join(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId);
    }

    function joinBatch(uint256 poolId, UniversalRewards.NftRef[] calldata nfts) external nonReentrant {
        DirectPositionsV311.joinBatch(pools, poolCount, managedCollection, poolId, nfts);
    }

    function reconcile(uint256 poolId, bytes32[] calldata keys) external nonReentrant {
        DirectPositionsV311.reconcile(pools, poolCount, managedCollection, poolId, keys);
    }

    /// @notice A single-token claim stays useful if another reward token is paused.
    function claimReward(
        uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId, address rewardToken
    ) external nonReentrant {
        DirectPositionsV311.claimReward(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, rewardToken);
    }

    /// @notice Releases the seat without transferring rewards. Preserves any unexpired claims.
    function leave(uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external nonReentrant {
        DirectPositionsV311.leave(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId);
    }

    function claim(uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external nonReentrant {
        DirectPositionsV311.claimOrExit(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, false);
    }

    function exit(uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external nonReentrant {
        DirectPositionsV311.claimOrExit(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, true);
    }

    /// @notice Pay every reward token for the supplied positions in one transaction.
    function claimBatch(uint256 poolId, UniversalRewards.NftRef[] calldata nfts) external nonReentrant {
        DirectPositionsV311.manageBatch(pools, poolCount, managedCollection, poolId, nfts, false);
    }

    /// @notice Remove the supplied direct positions and pay their outstanding rewards.
    function exitBatch(uint256 poolId, UniversalRewards.NftRef[] calldata nfts) external nonReentrant {
        DirectPositionsV311.manageBatch(pools, poolCount, managedCollection, poolId, nfts, true);
    }

    /// @notice Advance reward indexes. Ownership reconciliation is scoped to the submitted keys.
    function checkpoint(uint256 poolId) external nonReentrant {
        UniversalRewards.Pool storage pool = _pool(poolId);
        RewardAccountingV311.settle(poolId, pool);
    }

    function _pool(uint256 poolId) internal view returns (UniversalRewards.Pool storage pool) {
        if (poolId == 0 || poolId > poolCount) revert UnavailablePool();
        return pools[poolId];
    }

    /// @notice The CoinCollect admin must review the immutable adapter and collection before approval.
    function approveManagedCollection(IManagedCollection collection) external {
        if (msg.sender != admin()) revert Unauthorized();
        bytes32 key = ManagedRewardPositions.approvalKey(collection);
        if (managedAdapter[key] != address(0)) revert InvalidConfiguration();
        managedAdapter[key] = address(collection);
        managedCollection[address(collection)] = true;
    }

    function managedWeight(uint256 poolId, address collection) external view returns (uint32) {
        return _pool(poolId).collectionWeights[SOURCE_CHAIN][collection];
    }

    /// @notice Only the configured collection adapter can move its own power and earned credit.
    function updateManagedPosition(uint256 poolId, ManagedRewardPositions.PositionUpdate calldata update)
        external nonReentrant returns (uint32 acceptedWeight)
    {
        if (!managedCollection[msg.sender]) revert Unauthorized();
        UniversalRewards.Pool storage pool = _pool(poolId);
        if (pool.collectionWeights[SOURCE_CHAIN][msg.sender] == 0 || RewardAccountingV311.claimPeriodEnded(pool)) {
            revert UnavailablePool();
        }
        RewardAccountingV311.settle(poolId, pool);

        return ManagedRewardPositions.update(pool, poolId, update);
    }

    function batchPositionLimit() external pure returns (uint256) {
        return MAX_BATCH;
    }
}
