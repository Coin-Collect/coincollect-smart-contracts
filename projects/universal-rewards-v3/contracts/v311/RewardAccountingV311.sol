// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UniversalRewards} from "../UniversalRewards.sol";

/// @notice Shared reward index and liability arithmetic for Polygon reward positions.
library RewardAccountingV311 {
    event Checkpoint(uint256 indexed poolId, uint64 checkedUntil, uint16 activeWallets, uint64 totalWeight);

    uint256 private constant PRECISION = 1e18;
    uint256 private constant CLAIM_PERIOD = 30 days;

    function through(UniversalRewards.Pool storage pool) internal view returns (uint64) {
        return block.timestamp < pool.config.end ? uint64(block.timestamp) : pool.config.end;
    }

    function claimPeriodEnded(UniversalRewards.Pool storage pool) internal view returns (bool) {
        return block.timestamp >= uint256(pool.config.end) + CLAIM_PERIOD;
    }

    function available(UniversalRewards.Reward storage reward) internal view returns (uint256) {
        return uint256(reward.inventory) * PRECISION - reward.committed;
    }

    function intervalEmission(UniversalRewards.Pool storage pool, UniversalRewards.Reward storage reward, uint64 through) internal view returns (uint256) {
        if (through <= pool.checkedUntil || pool.totalWeight == 0) return 0;
        uint256 duration = pool.config.end - pool.config.start;
        uint256 cap = uint256(reward.cap) * PRECISION;
        uint256 amount = cap * (through - pool.config.start) / duration
            - cap * (pool.checkedUntil - pool.config.start) / duration;
        if (pool.activeWallets < pool.config.threshold) {
            amount = amount * pool.activeWallets / pool.config.threshold;
        }
        uint256 available = available(reward);
        return amount < available ? amount : available;
    }

    function indexDelta(UniversalRewards.Pool storage pool, UniversalRewards.Reward storage reward, uint64 through) internal view returns (uint256) {
        if (pool.totalWeight == 0) return 0;
        return intervalEmission(pool, reward, through) / pool.totalWeight;
    }

    function advance(UniversalRewards.Pool storage pool, uint64 through) internal {
        if (through <= pool.checkedUntil) return;
        for (uint256 i; i < pool.rewardTokens.length; ++i) {
            address token = pool.rewardTokens[i];
            UniversalRewards.Reward storage reward = pool.rewards[token];
            uint256 delta = indexDelta(pool, reward, through);
            if (delta == 0) continue;
            pool.indexes[token].perWeight += delta;
            // Reserve exactly the credits represented by the increment. Index dust remains uncommitted.
            reward.committed += delta * pool.totalWeight;
        }
        pool.checkedUntil = through;
    }

    function accrue(UniversalRewards.Pool storage pool, bytes32 key, uint32 weight, address token) internal {
        UniversalRewards.RewardIndex storage index = pool.indexes[token];
        uint256 current = index.perWeight;
        uint256 previous = index.debt[key];
        if (current != previous) {
            pool.credits[key][token] += (current - previous) * weight;
            index.debt[key] = current;
        }
    }

    function settle(uint256 poolId, UniversalRewards.Pool storage pool) internal {
        uint64 through = through(pool);
        if (through <= pool.checkedUntil) return;
        if (claimPeriodEnded(pool)) {
            pool.checkedUntil = through;
        } else {
            advance(pool, through);
        }
        emit Checkpoint(poolId, through, pool.activeWallets, pool.totalWeight);
    }
}
