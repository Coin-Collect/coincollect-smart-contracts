const { compileV311 } = require('./compile-v311.cjs')

const componentsV312 = Object.fromEntries([
  'CoinCollectAccess', 'TreasuryAssetsV312', 'RewardRoutePlannerV312', 'TreasuryVaultV312',
  'UniversalRewardsV312', 'RewardSwapAdapterV312',
].map(name => [name, `contracts/v312/${name}.sol`]))

function compileV312(additionalEntries = [], exportInput) {
  return compileV311([...Object.values(componentsV312), ...additionalEntries], exportInput)
}

module.exports = { compileV312, componentsV312 }
