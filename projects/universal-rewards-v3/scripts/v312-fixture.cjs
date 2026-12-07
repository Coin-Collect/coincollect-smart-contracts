const { componentsV312 } = require('./compile-v312.cjs')
const { ledgerModules } = require('./compile-v311.cjs')
const { send } = require('./v36-fixture.cjs')

async function deployV312Core(deploy, owner, wrapped, reusableLinks = false) {
  const component = (name, ...args) => deploy(name, componentsV312[name], ...args)
  const access = await component('CoinCollectAccess', owner)
  const registry = await component('TreasuryAssetsV312', access.address)
  const planner = await component('RewardRoutePlannerV312', registry.address, wrapped)
  if (!reusableLinks) {
    await deploy('ManagedRewardPositions', 'contracts/ManagedRewardPositions.sol')
    await deploy('TreasuryRewardFunding', 'contracts/v37/TreasuryRewardFunding.sol')
    await deploy('RewardTransferV38', 'contracts/v38/RewardTransferV38.sol')
    for (const [name, source] of Object.entries(ledgerModules)) await deploy(name, source)
  }
  const ledger = await component('UniversalRewardsV312', planner.address)
  const vault = await component('TreasuryVaultV312', ledger.address)
  await send(ledger.attachTreasuryVault(vault.address))
  await send(access.bindDeployment(ledger.address, vault.address))
  return { access, registry, planner, ledger, vault }
}

module.exports = { deployV312Core }
