// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UniversalRewards} from "../UniversalRewards.sol";
import {DirectNftV311} from "./DirectNftV311.sol";
import {RewardAccountingV311} from "./RewardAccountingV311.sol";
import {RewardTransferV38} from "../v38/RewardTransferV38.sol";

/// @notice Atomic lifecycle of direct ERC-721 seats and reward payouts.
library DirectPositionsV311 {
    error Unauthorized();
    error InvalidConfiguration();
    error UnavailablePool();
    error InvalidToken();
    error NoSeatAvailable();
    error NotCurrentOwner();
    error AlreadyEnrolled();
    error NotEnrolled();
    error ClaimPeriodEnded();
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

    uint256 private constant SOURCE_CHAIN = 137;
    uint256 private constant MAX_BATCH = 32;
    uint256 private constant MAX_POSITIONS = type(uint16).max;
    uint256 private constant PRECISION = 1e18;

    function claimOrExit(
        mapping(uint256 => UniversalRewards.Pool) storage pools,
        uint256 poolCount,
        mapping(address => bool) storage managedCollection,
        uint256 poolId,
        uint256 sourceChainId,
        address collection,
        uint256 tokenId,
        bool exiting
    ) external {
        _claimOrExit(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, exiting);
    }

    function join(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external {
        UniversalRewards.Pool storage pool = _prepareJoin(pools, poolCount, managedCollection, poolId);
        _join(managedCollection, poolId, pool, sourceChainId, collection, tokenId);
    }

    function joinBatch(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, UniversalRewards.NftRef[] calldata nfts) external {
        if (nfts.length == 0 || nfts.length > MAX_BATCH) revert InvalidConfiguration();
        UniversalRewards.Pool storage pool = _prepareJoin(pools, poolCount, managedCollection, poolId);
        for (uint256 i; i < nfts.length; ++i) {
            _join(managedCollection, poolId, pool, nfts[i].sourceChainId, nfts[i].collection, nfts[i].tokenId);
        }
    }

    function reconcile(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, bytes32[] calldata keys) external {
        if (keys.length == 0 || keys.length > MAX_BATCH) revert InvalidConfiguration();
        UniversalRewards.Pool storage pool = _pool(pools, poolCount, poolId);
        RewardAccountingV311.settle(poolId, pool);
        for (uint256 i; i < keys.length; ++i) {
            bytes32 key = keys[i];
            UniversalRewards.Position storage position = pool.positions[key];
            if (position.collection == address(0)) revert NotEnrolled();
            _requireDirectCollection(managedCollection, position.collection);
            (address owner, uint64 expiry) = _qualifiedOwner(position.sourceChainId, position.collection, position.tokenId);
            _reconcileSeat(poolId, pool, key, position, owner, expiry);
        }
    }

    /// @notice A single-token claim stays useful if another reward token is paused.
    function claimReward(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection,
        uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId, address rewardToken
    ) external {
        (UniversalRewards.Pool storage pool, bytes32 key) = _ownedPosition(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, true);
        if (pool.rewards[rewardToken].cap == 0) revert InvalidToken();
        _pay(poolId, pool, key, rewardToken);
    }

    /// @notice Releases the seat without transferring rewards. Preserves any unexpired claims.
    function leave(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId) external {
        _requireDirectCollection(managedCollection, collection);
        (UniversalRewards.Pool storage pool, bytes32 key) = _ownedPosition(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, false);
        _leave(poolId, pool, key);
    }

    function _claimOrExit(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId, bool exiting)
        private
    {
        if (exiting) _requireDirectCollection(managedCollection, collection);
        (UniversalRewards.Pool storage pool, bytes32 key) = _ownedPosition(pools, poolCount, managedCollection, poolId, sourceChainId, collection, tokenId, true);
        if (exiting) _leave(poolId, pool, key);
        for (uint256 i; i < pool.rewardTokens.length; ++i) _pay(poolId, pool, key, pool.rewardTokens[i]);
    }

    function manageBatch(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, UniversalRewards.NftRef[] calldata nfts, bool exiting) external {
        if (nfts.length == 0 || nfts.length > MAX_BATCH) revert InvalidConfiguration();
        for (uint256 i; i < nfts.length; ++i) {
            UniversalRewards.NftRef calldata nft = nfts[i];
            _claimOrExit(pools, poolCount, managedCollection, poolId, nft.sourceChainId, nft.collection, nft.tokenId, exiting);
        }
    }

    function _prepareJoin(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId) private returns (UniversalRewards.Pool storage pool) {
        pool = _pool(pools, poolCount, poolId);
        if (block.timestamp < pool.config.start || block.timestamp >= pool.config.end) revert UnavailablePool();
        RewardAccountingV311.settle(poolId, pool);
    }

    function _join(mapping(address => bool) storage managedCollection, uint256 poolId, UniversalRewards.Pool storage pool, uint256 sourceChainId, address collection, uint256 tokenId) private {
        uint32 weight = pool.collectionWeights[sourceChainId][collection];
        _requireDirectCollection(managedCollection, collection);
        if (weight == 0) revert NotCurrentOwner();
        (address owner, uint64 expiry) = _qualifiedOwner(sourceChainId, collection, tokenId);
        if (owner != msg.sender) revert NotCurrentOwner();
        bytes32 key = nftKey(sourceChainId, collection, tokenId);
        UniversalRewards.Position storage position = pool.positions[key];
        if (position.seatOwner == owner) revert AlreadyEnrolled();
        if (position.seatOwner != address(0)) _detach(pool, key, position);
        if (!_canSeat(pool, owner, expiry)) revert NoSeatAvailable();
        if (position.collection == address(0)) {
            pool.enrollmentHistory.push(key);
            position.sourceChainId = sourceChainId;
            position.collection = collection;
            position.tokenId = tokenId;
            position.weight = weight;
        }
        _attach(pool, key, position, owner, expiry);
        emit Joined(poolId, key, msg.sender, sourceChainId, collection, tokenId);
    }

    function _ownedPosition(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, mapping(address => bool) storage managedCollection, uint256 poolId, uint256 sourceChainId, address collection, uint256 tokenId, bool paysRewards)
        private
        returns (UniversalRewards.Pool storage pool, bytes32 key)
    {
        pool = _pool(pools, poolCount, poolId);
        if (paysRewards && RewardAccountingV311.claimPeriodEnded(pool)) revert ClaimPeriodEnded();
        key = nftKey(sourceChainId, collection, tokenId);
        UniversalRewards.Position storage position = pool.positions[key];
        if (position.collection == address(0)) revert NotEnrolled();
        (address owner, uint64 expiry) = _qualifiedOwner(sourceChainId, collection, tokenId);
        if (owner != msg.sender) revert NotCurrentOwner();
        RewardAccountingV311.settle(poolId, pool);
        _reconcileSeat(poolId, pool, key, position, owner, expiry);
    }

    function _pool(mapping(uint256 => UniversalRewards.Pool) storage pools, uint256 poolCount, uint256 poolId) private view returns (UniversalRewards.Pool storage pool) {
        if (poolId == 0 || poolId > poolCount) revert UnavailablePool();
        return pools[poolId];
    }

    function _requireDirectCollection(mapping(address => bool) storage managedCollection, address collection) private view {
        if (managedCollection[collection]) revert Unauthorized();
    }

    function _qualifiedOwner(uint256 sourceChainId, address collection, uint256 tokenId)
        private view returns (address, uint64)
    {
        return (sourceChainId == SOURCE_CHAIN ? DirectNftV311.ownerOf(collection, tokenId) : address(0), 0);
    }

    function nftKey(uint256 sourceChainId, address collection, uint256 tokenId) private pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, collection, tokenId));
    }

    function _remember(UniversalRewards.Pool storage pool, address owner, bytes32 key) private {
        if (!pool.remembered[owner][key]) {
            pool.remembered[owner][key] = true;
            pool.walletHistory[owner].push(key);
        }
    }

    function _reconcileSeat(
        uint256 poolId, UniversalRewards.Pool storage pool, bytes32 key, UniversalRewards.Position storage position, address owner, uint64 expiry
    ) private {
        if (owner != address(0)) _remember(pool, owner, key);
        if (block.timestamp >= pool.config.end || position.seatOwner == address(0)) return;
        if (owner == position.seatOwner) {
            if (position.seatExpiry != expiry) position.seatExpiry = expiry;
            return;
        }
        _detach(pool, key, position);
        if (owner != address(0) && _canSeat(pool, owner, expiry)) _attach(pool, key, position, owner, expiry);
        emit SeatChanged(poolId, key, position.seatOwner);
    }

    function _canSeat(UniversalRewards.Pool storage pool, address owner, uint64 expiry) private view returns (bool) {
        uint256 count = pool.seatsByWallet[owner];
        return pool.activeNfts < MAX_POSITIONS
            && count < pool.config.maxNftsPerWallet && (count != 0 || pool.activeWallets < pool.config.maxWallets);
    }

    function _attach(UniversalRewards.Pool storage pool, bytes32 key, UniversalRewards.Position storage position, address owner, uint64 expiry) private {
        if (pool.seatsByWallet[owner]++ == 0) ++pool.activeWallets;
        ++pool.activeNfts;
        pool.totalWeight += position.weight;
        pool.powerByWallet[owner] += position.weight;
        position.seatOwner = owner;
        position.seatExpiry = expiry;
        for (uint256 i; i < pool.rewardTokens.length; ++i) {
            UniversalRewards.RewardIndex storage index = pool.indexes[pool.rewardTokens[i]];
            if (index.debt[key] != index.perWeight) index.debt[key] = index.perWeight;
        }
        _remember(pool, owner, key);
    }

    function _detach(UniversalRewards.Pool storage pool, bytes32 key, UniversalRewards.Position storage position) private {
        if (!RewardAccountingV311.claimPeriodEnded(pool)) {
            for (uint256 i; i < pool.rewardTokens.length; ++i) {
                RewardAccountingV311.accrue(pool, key, position.weight, pool.rewardTokens[i]);
            }
        }
        if (--pool.seatsByWallet[position.seatOwner] == 0) --pool.activeWallets;
        pool.powerByWallet[position.seatOwner] -= position.weight;
        --pool.activeNfts;
        pool.totalWeight -= position.weight;
        position.seatOwner = address(0);
    }

    function _leave(uint256 poolId, UniversalRewards.Pool storage pool, bytes32 key) private {
        UniversalRewards.Position storage position = pool.positions[key];
        if (position.seatOwner == address(0)) return;
        _detach(pool, key, position);
        emit SeatChanged(poolId, key, address(0));
    }

    function _pay(uint256 poolId, UniversalRewards.Pool storage pool, bytes32 key, address token) private {
        UniversalRewards.Reward storage reward = pool.rewards[token];
        UniversalRewards.Position storage position = pool.positions[key];
        if (position.seatOwner != address(0)) RewardAccountingV311.accrue(pool, key, position.weight, token);
        uint256 scaled = pool.credits[key][token];
        uint256 amount = scaled / PRECISION;
        uint256 consumed = block.timestamp >= pool.config.end ? scaled : amount * PRECISION;
        pool.credits[key][token] = scaled - consumed;
        reward.committed -= consumed;
        if (amount != 0) {
            // Revalidate after each previous reward token call in a multi-token payout.
            (address owner,) = _qualifiedOwner(position.sourceChainId, position.collection, position.tokenId);
            if (owner != msg.sender) revert NotCurrentOwner();
            reward.inventory -= uint128(amount);
            RewardTransferV38.transferExact(token, msg.sender, amount);
            emit Claimed(poolId, key, token, msg.sender, amount);
        }
    }
}
