const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { Contract, constants, providers, utils } = require('ethers')
const { ledgerModules } = require('./compile-v311.cjs')
const { recordDeployment } = require('./build-release.cjs')

const coreNames = [
  'ManagedRewardPositions', 'TreasuryRewardFunding', 'RewardTransferV38',
]

function loadArtifacts(directory, version) {
  const releasedManifest = require('../release-manifest-v' + version.replaceAll('.', '') + '.json')
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'manifest.json'))), releasedManifest, 'Pinned release manifest')
  return Object.fromEntries(releasedManifest.contracts.map(({ name, artifact, artifactSha256 }) => {
    const contents = readFileSync(join(directory, artifact))
    assert.equal(createHash('sha256').update(contents).digest('hex'), artifactSha256, `${name} artifact digest`)
    return [name, JSON.parse(contents)]
  }))
}

async function verifyDeployment(provider, artifacts, plan, chainId, version) {
  const operators = version === '3.12'
  const ledgerName = 'UniversalRewardsV' + version.replace('.', '')
  const coreVersion = operators ? 'V312' : 'V36'
  const [vaultName, registryName, plannerName] = ['TreasuryVault', 'TreasuryAssets', 'RewardRoutePlanner']
    .map(name => name + coreVersion)
  const required = [ledgerName, vaultName, registryName, plannerName, ...coreNames]
  if (version !== '3.10') required.push(...Object.keys(ledgerModules))
  if (operators) required.push('CoinCollectAccess')
  assert.equal(plan.chainId, chainId, 'Approved deployment chain')
  assert.equal((await provider.getNetwork()).chainId, chainId, 'RPC chain')
  const blockTag = plan.checkpoint?.number
  assert.ok(Number.isSafeInteger(blockTag) && blockTag > 0 && utils.isHexString(plan.checkpoint.hash, 32), 'Approved block')
  assert.equal((await provider.getBlock(blockTag))?.hash, plan.checkpoint.hash, 'Approved block hash')

  const governor = utils.getAddress(plan.governor)
  const wrappedNative = utils.getAddress(plan.wrappedNative)
  assert.ok([governor, wrappedNative].every(address => address !== constants.AddressZero), 'Governor and native wrapper')
  assert.deepEqual(Object.keys(plan.contracts).sort(), [...required].sort(), 'Approved core contract set')
  const addresses = Object.fromEntries(required.map(name => [name, utils.getAddress(plan.contracts[name].address)]))
  assert.equal(new Set(Object.values(addresses)).size, required.length, 'Core contracts must have distinct addresses')
  assert.ok(!Object.values(addresses).includes(constants.AddressZero), 'Zero core contract address')
  const links = Object.fromEntries(required.map(name => [`${artifacts[name].source}:${name}`, addresses[name]]))
  const observed = Object.fromEntries(await Promise.all(required.map(async name => {
    const approved = plan.contracts[name].runtimeKeccak256
    assert.ok(utils.isHexString(approved, 32), `${name} approved runtime hash`)
    const code = await provider.getCode(addresses[name], blockTag)
    const runtime = recordDeployment(artifacts[name], links, code, addresses[name])
    assert.equal(runtime.runtimeKeccak256, approved, `${name} exact runtime hash`)
    return [name, { address: addresses[name], ...runtime }]
  })))

  const ledger = addresses[ledgerName]
  const vault = addresses[vaultName]
  const registry = addresses[registryName]
  const planner = addresses[plannerName]
  const authority = operators ? { access: addresses.CoinCollectAccess } : {}
  const requireValues = async (name, expected) => {
    const contract = new Contract(addresses[name], artifacts[name].abi, provider)
    await Promise.all(Object.entries(expected).map(async ([method, value]) => {
      assert.equal(await contract[method]({ blockTag }), value, `${name}.${method}`)
    }))
  }
  await Promise.all([
    requireValues(ledgerName, { VERSION: version + '.0', treasuryVault: vault, registry, swapAdapter: planner, admin: governor, treasury: governor, wrappedNative, remoteVerifier: constants.AddressZero, ...authority }),
    requireValues(vaultName, { ledger, registry, planner, owner: governor, wrappedNative, ...authority }),
    requireValues(registryName, { admin: governor, ...authority }),
    requireValues(plannerName, { registry, admin: governor, wrappedNative, ...authority }),
    ...(operators ? [requireValues('CoinCollectAccess', { owner: governor, ledger, vault })] : []),
  ])
  assert.equal((await provider.getBlock(blockTag))?.hash, plan.checkpoint.hash, 'Approved block changed during verification')
  return { release: version + '.0-rc', chainId, checkpoint: plan.checkpoint, governor, wrappedNative, contracts: observed }
}

const verifyV310Deployment = (provider, artifacts, plan, chainId = 137) =>
  verifyDeployment(provider, artifacts, plan, chainId, '3.10')
const verifyV311Deployment = (provider, artifacts, plan, chainId = 137) =>
  verifyDeployment(provider, artifacts, plan, chainId, '3.11')

const verifyV312Deployment = (provider, artifacts, plan, chainId = 137) =>
  verifyDeployment(provider, artifacts, plan, chainId, '3.12')

async function main() {
  const [directory, planFile, version = '3.10'] = process.argv.slice(2)
  if (!directory || !planFile) throw new Error('Usage: node scripts/verify-v310-deployment.cjs <release dir> <approved plan.json> [3.10|3.11|3.12]')
  assert.ok(['3.10', '3.11', '3.12'].includes(version), 'Supported release')
  const url = new URL(process.env.COINCOLLECT_V3_POLYGON_RPC ?? '')
  assert.equal(url.protocol, 'https:', 'Polygon RPC scheme')
  const provider = new providers.JsonRpcProvider({ url: url.href, timeout: 10_000 })
  const evidence = await verifyDeployment(provider, loadArtifacts(directory, version), JSON.parse(readFileSync(planFile)), 137, version)
  console.log(JSON.stringify(evidence, null, 2))
}

if (require.main === module) main().catch(error => {
  // RPC library errors can contain the full URL with provider credentials.
  console.error(error.code === 'ERR_ASSERTION' ? error.message : 'Deployment verification failed. Check the plan, artifact files and RPC connectivity.')
  process.exitCode = 1
})

module.exports = { verifyV310Deployment, verifyV311Deployment, verifyV312Deployment }
