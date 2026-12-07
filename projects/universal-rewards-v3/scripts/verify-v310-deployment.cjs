const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { Contract, constants, providers, utils } = require('ethers')
const releasedManifest = require('../release-manifest-v310.json')
const { recordDeployment } = require('./build-release.cjs')

const coreNames = [
  'UniversalRewardsV310', 'TreasuryVaultV36', 'TreasuryAssetsV36', 'RewardRoutePlannerV36',
  'ManagedRewardPositions', 'TreasuryRewardFunding', 'RewardTransferV38',
]

function loadV310Artifacts(directory) {
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'manifest.json'))), releasedManifest, 'V3.10 release manifest')
  return Object.fromEntries(releasedManifest.contracts.map(({ name, artifact, artifactSha256 }) => {
    const contents = readFileSync(join(directory, artifact))
    assert.equal(createHash('sha256').update(contents).digest('hex'), artifactSha256, `${name} artifact digest`)
    return [name, JSON.parse(contents)]
  }))
}

async function verifyV310Deployment(provider, artifacts, plan, chainId = 137) {
  assert.equal(plan.chainId, chainId, 'Approved deployment chain')
  assert.equal((await provider.getNetwork()).chainId, chainId, 'RPC chain')
  const blockTag = plan.checkpoint?.number
  assert.ok(Number.isSafeInteger(blockTag) && blockTag > 0 && utils.isHexString(plan.checkpoint.hash, 32), 'Approved block')
  assert.equal((await provider.getBlock(blockTag))?.hash, plan.checkpoint.hash, 'Approved block hash')

  const governor = utils.getAddress(plan.governor)
  const wrappedNative = utils.getAddress(plan.wrappedNative)
  assert.ok([governor, wrappedNative].every(address => address !== constants.AddressZero), 'Governor and native wrapper')
  assert.deepEqual(Object.keys(plan.contracts).sort(), [...coreNames].sort(), 'Approved core contract set')
  const addresses = Object.fromEntries(coreNames.map(name => [name, utils.getAddress(plan.contracts[name].address)]))
  assert.equal(new Set(Object.values(addresses)).size, coreNames.length, 'Core contracts must have distinct addresses')
  assert.ok(!Object.values(addresses).includes(constants.AddressZero), 'Zero core contract address')
  const links = Object.fromEntries(coreNames.map(name => [`${artifacts[name].source}:${name}`, addresses[name]]))
  const observed = Object.fromEntries(await Promise.all(coreNames.map(async name => {
    const approved = plan.contracts[name].runtimeKeccak256
    assert.ok(utils.isHexString(approved, 32), `${name} approved runtime hash`)
    const code = await provider.getCode(addresses[name], blockTag)
    const runtime = recordDeployment(artifacts[name], links, code, addresses[name])
    assert.equal(runtime.runtimeKeccak256, approved, `${name} exact runtime hash`)
    return [name, { address: addresses[name], ...runtime }]
  })))

  const ledger = addresses.UniversalRewardsV310
  const vault = addresses.TreasuryVaultV36
  const registry = addresses.TreasuryAssetsV36
  const planner = addresses.RewardRoutePlannerV36
  const requireValues = async (name, expected) => {
    const contract = new Contract(addresses[name], artifacts[name].abi, provider)
    await Promise.all(Object.entries(expected).map(async ([method, value]) => {
      assert.equal(await contract[method]({ blockTag }), value, `${name}.${method}`)
    }))
  }
  await Promise.all([
    requireValues('UniversalRewardsV310', { VERSION: '3.10.0', treasuryVault: vault, registry, swapAdapter: planner, admin: governor, treasury: governor, wrappedNative }),
    requireValues('TreasuryVaultV36', { ledger, registry, planner, owner: governor, wrappedNative }),
    requireValues('TreasuryAssetsV36', { admin: governor }),
    requireValues('RewardRoutePlannerV36', { registry, admin: governor, wrappedNative }),
  ])
  assert.equal((await provider.getBlock(blockTag))?.hash, plan.checkpoint.hash, 'Approved block changed during verification')
  return { release: releasedManifest.release, chainId, checkpoint: plan.checkpoint, governor, wrappedNative, contracts: observed }
}

async function main() {
  const [directory, planFile] = process.argv.slice(2)
  if (!directory || !planFile) throw new Error('Usage: node scripts/verify-v310-deployment.cjs <release dir> <approved plan.json>')
  const url = new URL(process.env.COINCOLLECT_V3_POLYGON_RPC ?? '')
  assert.equal(url.protocol, 'https:', 'Polygon RPC scheme')
  const provider = new providers.JsonRpcProvider({ url: url.href, timeout: 10_000 })
  const evidence = await verifyV310Deployment(provider, loadV310Artifacts(directory), JSON.parse(readFileSync(planFile)))
  console.log(JSON.stringify(evidence, null, 2))
}

if (require.main === module) main().catch(error => {
  // RPC library errors can contain the full URL with provider credentials.
  console.error(error.code === 'ERR_ASSERTION' ? error.message : 'Deployment verification failed. Check the plan, artifact files and RPC connectivity.')
  process.exitCode = 1
})

module.exports = { verifyV310Deployment }
