const { compileV36 } = require('./compile-v36.cjs')
const { treasuryRewardFunding } = require('./compile-v37.cjs')
const { rewardTransfer } = require('./compile-v38.cjs')
const { managedBatchAdapter } = require('./compile-v39.cjs')

const modularLedger = 'contracts/v311/UniversalRewardsV311.sol'
const modules = ['PoolConfigurationV311', 'DirectPositionsV311', 'LedgerFundingV311']
const ledgerModules = Object.fromEntries(modules.map((name) => [name, 'contracts/v311/' + name + '.sol']))

function compileV311(additionalEntries = [], exportInput) {
  // The historical compiler view supplies the canonical Pool and position types.
  return compileV36(
    [treasuryRewardFunding, rewardTransfer, managedBatchAdapter, modularLedger, ...Object.values(ledgerModules), ...additionalEntries],
    exportInput, true,
    { directTreasuryRewards: true, batchPositions: true, managedBatch: true, instantStart: true },
  )
}

module.exports = { compileV311, modularLedger, ledgerModules }
