// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UniversalRewards} from "../UniversalRewards.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {TreasuryAssetsV36} from "../v36/TreasuryAssetsV36.sol";
import {TreasuryVault} from "../TreasuryVault.sol";
import {RewardSwapAdapter} from "../RewardSwapAdapter.sol";
import {RewardTransferV38} from "../v38/RewardTransferV38.sol";
import {TreasuryRewardFunding} from "../v37/TreasuryRewardFunding.sol";
import {RewardAccountingV311} from "./RewardAccountingV311.sol";

/// @notice ERC-20 inventory, budget lanes, replenishment and Treasury recovery.
library LedgerFundingV311 {
    using SafeERC20 for IERC20;

    error InvalidToken();
    error InvalidReceipt();
    error PoolNotEnded();
    error InvalidFundingPlan();
    error InvalidFundingEpoch();
    error FundingUnavailable();
    error ClaimPeriodOpen();
    event RewardFunded(uint256 indexed poolId, address indexed token, address indexed funder, uint256 amount);
    event SurplusRecovered(uint256 indexed poolId, address indexed token, uint256 amount);
    event ExpiredRewardsRecovered(uint256 indexed poolId, address indexed token, uint256 amount);
    event FundingConfigured(uint256 indexed poolId, address indexed asset, uint128 budget, uint32 interval);
    event BudgetFunded(uint256 indexed poolId, address indexed asset, address indexed funder, uint256 amount);
    event Replenished(
        uint256 indexed poolId,
        address indexed token,
        uint32 indexed epoch,
        address executor,
        uint256 spent,
        uint256 received
    );
    event BudgetRecovered(uint256 indexed poolId, address indexed asset, uint256 amount);

    uint256 private constant PRECISION = 1e18;
    uint256 private constant BPS = 10_000;
    uint256 private constant MIN_REPLENISH_INTERVAL = 15 minutes;
    uint256 private constant MAX_REPLENISH_INTERVAL = 30 days;

    function fundReward(UniversalRewards.Pool storage pool, uint256 poolId, address token, uint128 amount) external {
        UniversalRewards.Reward storage reward = pool.rewards[token];
        if (reward.cap == 0 || amount == 0 || block.timestamp >= pool.config.end) revert InvalidToken();
        RewardAccountingV311.settle(poolId, pool);
        IERC20 asset = IERC20(token);
        uint256 beforeBalance = asset.balanceOf(address(this));
        asset.safeTransferFrom(msg.sender, address(this), amount);
        if (asset.balanceOf(address(this)) - beforeBalance != amount) revert InvalidReceipt();
        reward.inventory += amount;
        emit RewardFunded(poolId, token, msg.sender, amount);
    }

    function configureFunding(UniversalRewards.Pool storage pool, TreasuryAssetsV36 registry, RewardSwapAdapter swapAdapter, uint256 poolId, address asset, uint128 budget, uint32 interval, uint16[] calldata splits)
        external
    {
        if (
            pool.funding.asset != address(0) || !registry.permitted(asset, 1) || budget == 0
                || interval < MIN_REPLENISH_INTERVAL
                || interval > MAX_REPLENISH_INTERVAL || interval > pool.config.end - pool.config.start
                || splits.length != pool.rewardTokens.length
        ) revert InvalidFundingPlan();

        uint256 sum;
        for (uint256 i; i < splits.length; ++i) {
            address token = pool.rewardTokens[i];
            if (splits[i] == 0 || uint256(budget) * splits[i] / BPS == 0) revert InvalidFundingPlan();
            if (token != asset && address(swapAdapter) == address(0)) revert InvalidFundingPlan();
            sum += splits[i];
            pool.lanes[token].allocationBps = splits[i];
        }
        if (sum != BPS) revert InvalidFundingPlan();
        pool.funding.asset = asset;
        pool.funding.budget = budget;
        pool.funding.interval = interval;
        emit FundingConfigured(poolId, asset, budget, interval);
    }

    function allocateTreasuryBudget(uint256 poolId, UniversalRewards.Pool storage pool, uint128 amount, TreasuryVault treasuryVault) external {
        UniversalRewards.FundingPlan storage plan = pool.funding;
        if (
            address(treasuryVault) == address(0) || amount == 0 || amount > plan.budget - plan.deposited
                || block.timestamp >= pool.config.end
        ) revert FundingUnavailable();
        IERC20 asset = IERC20(plan.asset);
        uint256 beforeBalance = asset.balanceOf(address(this));
        plan.deposited += amount;
        treasuryVault.allocate(poolId, plan.asset, amount);
        if (asset.balanceOf(address(this)) != beforeBalance + amount) revert InvalidReceipt();
        emit BudgetFunded(poolId, plan.asset, address(treasuryVault), amount);
    }

    /// @return epoch Current purchase window. Epoch zero is available for a pre-start purchase.
    /// @return amount Maximum input this window if projected inventory needs replenishment.
    /// @return target UniversalRewards.Reward inventory desired for the next interval, in reward base units.
    function nextReplenishment(UniversalRewards.Pool storage pool, TreasuryVault treasuryVault, address rewardToken)
        external view returns (uint32 epoch, uint256 amount, uint256 target)
    {
        UniversalRewards.Reward storage reward = pool.rewards[rewardToken];
        uint256 available = RewardAccountingV311.available(reward) - RewardAccountingV311.indexDelta(pool, reward, RewardAccountingV311.through(pool)) * pool.totalWeight;
        return _replenishment(pool, rewardToken, available, treasuryVault);
    }

    function replenish(UniversalRewards.Pool storage pool, TreasuryVault treasuryVault, RewardSwapAdapter swapAdapter, uint256 poolId, address rewardToken, uint32 expectedEpoch, uint256 minimum, uint256 deadline)
        external returns (uint256 received)
    {
        UniversalRewards.Reward storage reward = pool.rewards[rewardToken];
        RewardAccountingV311.settle(poolId, pool);
        (uint32 epoch, uint256 amount,) = _replenishment(pool, rewardToken, RewardAccountingV311.available(reward), treasuryVault);
        if (epoch != expectedEpoch) revert InvalidFundingEpoch();
        if (amount == 0) revert FundingUnavailable();

        UniversalRewards.FundingPlan storage plan = pool.funding;
        UniversalRewards.FundingLane storage lane = pool.lanes[rewardToken];
        lane.lastEpoch = epoch;
        lane.purchased = true;
        lane.spent += uint128(amount);
        plan.spent += uint128(amount);
        if (pool.treasuryBacked) treasuryVault.recordSpend(poolId, plan.asset, amount);

        received = amount;
        if (plan.asset != rewardToken) {
            IERC20 source = IERC20(plan.asset);
            IERC20 output = IERC20(rewardToken);
            uint256 inputBefore = source.balanceOf(address(this));
            uint256 outputBefore = output.balanceOf(address(this));
            source.forceApprove(address(swapAdapter), amount);
            if (source.allowance(address(this), address(swapAdapter)) != amount) revert InvalidReceipt();
            received = swapAdapter.swapExact(plan.asset, rewardToken, amount, minimum, deadline);
            source.forceApprove(address(swapAdapter), 0);
            if (source.allowance(address(this), address(swapAdapter)) != 0) revert InvalidReceipt();
            if (
                inputBefore - source.balanceOf(address(this)) != amount
                    || output.balanceOf(address(this)) - outputBefore != received
            ) revert InvalidReceipt();
        }
        if (received == 0 || received < minimum || received > type(uint128).max - reward.inventory) {
            revert InvalidReceipt();
        }
        reward.inventory += uint128(received);
        emit Replenished(poolId, rewardToken, epoch, msg.sender, amount, received);
    }

    function recoverBudget(UniversalRewards.Pool storage pool, TreasuryVault treasuryVault, address treasury, uint256 poolId) external returns (uint256 amount) {
        if (block.timestamp < pool.config.end) revert PoolNotEnded();
        UniversalRewards.FundingPlan storage plan = pool.funding;
        if (plan.asset == address(0)) revert InvalidFundingPlan();
        amount = plan.deposited - plan.spent - plan.recovered;
        if (amount != 0) {
            plan.recovered += uint128(amount);
            _returnToTreasury(treasuryVault, treasury, poolId, pool, plan.asset, amount, false);
            emit BudgetRecovered(poolId, plan.asset, amount);
        }
    }

    function recoverSurplus(UniversalRewards.Pool storage pool, TreasuryVault treasuryVault, address treasury, uint256 poolId, address token) external returns (uint256 amount) {
        if (block.timestamp < pool.config.end) revert PoolNotEnded();
        UniversalRewards.Reward storage reward = pool.rewards[token];
        if (reward.cap == 0) revert InvalidToken();
        if (RewardAccountingV311.claimPeriodEnded(pool)) return _recoverExpiredRewards(treasuryVault, treasury, poolId, pool, reward, token);
        RewardAccountingV311.settle(poolId, pool);
        amount = RewardAccountingV311.available(reward) / PRECISION;
        reward.inventory -= uint128(amount);
        if (amount != 0) {
            _returnToTreasury(treasuryVault, treasury, poolId, pool, token, amount, true);
            emit SurplusRecovered(poolId, token, amount);
        }
    }

    /// @notice Anyone may settle one expired reward token to the immutable treasury.
    function recoverExpiredRewards(UniversalRewards.Pool storage pool, TreasuryVault treasuryVault, address treasury, uint256 poolId, address token) external returns (uint256 amount) {
        if (!RewardAccountingV311.claimPeriodEnded(pool)) revert ClaimPeriodOpen();
        UniversalRewards.Reward storage reward = pool.rewards[token];
        if (reward.cap == 0) revert InvalidToken();
        return _recoverExpiredRewards(treasuryVault, treasury, poolId, pool, reward, token);
    }

    function _recoverExpiredRewards(TreasuryVault treasuryVault, address treasury, uint256 poolId, UniversalRewards.Pool storage pool, UniversalRewards.Reward storage reward, address token)
        private returns (uint256 amount)
    {
        amount = reward.inventory;
        reward.committed = 0;
        if (amount != 0) {
            reward.inventory = 0;
            pool.expiredRecovered[token] = uint128(amount);
            _returnToTreasury(treasuryVault, treasury, poolId, pool, token, amount, true);
            emit ExpiredRewardsRecovered(poolId, token, amount);
        }
    }

    function _returnToTreasury(TreasuryVault treasuryVault, address treasury, uint256 poolId, UniversalRewards.Pool storage pool, address token, uint256 amount, bool reward)
        private
    {
        if (pool.treasuryBacked) {
            RewardTransferV38.transferExact(token, address(treasuryVault), amount);
            treasuryVault.recordRecovery(poolId, token, amount, reward);
        } else {
            RewardTransferV38.transferExact(token, treasury, amount);
        }
    }

    function _replenishment(UniversalRewards.Pool storage pool, address token, uint256 available, TreasuryVault treasuryVault)
        private view returns (uint32 epoch, uint256 amount, uint256 target)
    {
        return TreasuryRewardFunding.replenishment(pool, token, available, treasuryVault);
    }
}
