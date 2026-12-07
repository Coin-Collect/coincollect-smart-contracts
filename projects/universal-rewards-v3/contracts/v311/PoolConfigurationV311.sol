// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UniversalRewards} from "../UniversalRewards.sol";
import {TreasuryAssetsV36} from "../v36/TreasuryAssetsV36.sol";
import {DirectNftV311} from "./DirectNftV311.sol";

/// @notice Validates and initializes new pools in the ledger’s storage.
library PoolConfigurationV311 {
    error InvalidConfiguration();
    error InvalidToken();
    event PoolCreated(uint256 indexed poolId, uint64 start, uint64 end, string metadataURI);

    uint256 private constant SOURCE_CHAIN = 137;
    uint256 private constant MAX_COLLECTIONS = 16;
    uint256 private constant MAX_REWARDS = 4;
    uint256 private constant MAX_WEIGHT = 1e9;

    function create(
        UniversalRewards.Pool storage pool,
        mapping(address => bool) storage managedCollection,
        TreasuryAssetsV36 registry,
        uint256 poolId,
        UniversalRewards.PoolConfig calldata config,
        UniversalRewards.CollectionRule[] calldata collections,
        UniversalRewards.RewardConfig[] calldata rewards
    ) external {
        uint64 start = config.start == 0 ? uint64(block.timestamp) : config.start;
        uint64 end = config.start == 0 ? start + config.end : config.end;
        if (
            start < block.timestamp || end <= start || end - start > 4 * 365 days
                || config.maxWallets == 0 || config.threshold > config.maxWallets || config.maxNftsPerWallet == 0
                || bytes(config.metadataURI).length > 512 || collections.length == 0 || collections.length > MAX_COLLECTIONS
                || rewards.length == 0 || rewards.length > MAX_REWARDS
        ) revert InvalidConfiguration();

        pool.config = config;
        pool.config.start = start;
        pool.config.end = end;
        pool.checkedUntil = start;
        for (uint256 i; i < collections.length; ++i) {
            UniversalRewards.CollectionRule calldata rule = collections[i];
            if (
                rule.collection == address(0) || rule.weight == 0 || rule.weight > MAX_WEIGHT
                    || pool.collectionWeights[rule.sourceChainId][rule.collection] != 0
                    || !(rule.sourceChainId == SOURCE_CHAIN
                        && (managedCollection[rule.collection] || DirectNftV311.supportsErc721(rule.collection)))
            ) revert InvalidConfiguration();
            pool.collections.push(rule);
            pool.collectionWeights[rule.sourceChainId][rule.collection] = rule.weight;
        }
        for (uint256 i; i < rewards.length; ++i) {
            UniversalRewards.RewardConfig calldata reward = rewards[i];
            if (!registry.permitted(reward.token, 2) || reward.cap == 0 || pool.rewards[reward.token].cap != 0) {
                revert InvalidToken();
            }
            pool.rewardTokens.push(reward.token);
            pool.rewards[reward.token].cap = reward.cap;
        }
        emit PoolCreated(poolId, start, end, config.metadataURI);
    }
}
