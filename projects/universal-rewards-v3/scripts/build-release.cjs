const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { utils } = require('ethers')
const solc = require('solc')
const { compile } = require('./compile.cjs')
const { compileV36 } = require('./compile-v36.cjs')
const { compileV37, directTreasuryLedger, treasuryRewardFunding } = require('./compile-v37.cjs')
const { compileV38, batchLedger, rewardTransfer } = require('./compile-v38.cjs')
const { compileV39, managedBatchAdapter } = require('./compile-v39.cjs')
const { compileV310, instantLedger } = require('./compile-v310.cjs')
const { compileV311, modularLedger, ledgerModules } = require('./compile-v311.cjs')
const { compileV312, componentsV312 } = require('./compile-v312.cjs')
const { linkBytecode } = require('./link-bytecode.cjs')

const sha256 = (contents) => createHash('sha256').update(contents).digest('hex')
const serialize = (value) => JSON.stringify(value, null, 2) + '\n'
const polygonContracts = [
  'ManagedRewardPositions',
  'RewardSwapAdapter',
  'RewardRoutePlanner',
  'UniversalRewardsV33',
  'TreasuryVault',
  'ManagedNftCollection',
]
const isolatedContracts = ['FinalizedNftJournal', 'NftSourceJournal', 'FinalizedOwnershipVerifier']

function recordDeployment(artifact, links, code, address) {
  const runtime = artifact.evm.deployedBytecode
  const template = linkBytecode({ evm: { bytecode: runtime } }, links).slice(2)
  const observed = code.slice(2).toLowerCase()
  assert.equal(observed.length, template.length, 'Deployed runtime length')
  const slots = Object.values(runtime.immutableReferences).flat()
  for (const { start, length } of runtime.immutableReferences.library_deploy_address ?? []) {
    assert.equal(utils.getAddress('0x' + observed.slice((start + length - 20) * 2, (start + length) * 2)),
      utils.getAddress(address), 'Library runtime address')
  }
  // Solidity libraries encode their own address in the first PUSH20.
  if (template.startsWith('7300000000000000000000000000000000000000003014')) {
    assert.equal(observed.slice(2, 42), address.slice(2).toLowerCase(), 'Library call protection')
    slots.push({ start: 1, length: 20 })
  }
  const mask = (hex) => {
    const chars = [...hex]
    for (const { start, length } of slots) chars.fill('0', start * 2, (start + length) * 2)
    return chars.join('')
  }
  assert.equal(mask(observed), mask(template), 'Deployed runtime differs outside immutable slots')
  return {
    runtimeKeccak256: utils.keccak256(code),
    immutableValues: Object.fromEntries(Object.entries(runtime.immutableReferences).map(([id, references]) => [
      id,
      references.map(({ start, length }) => '0x' + observed.slice(start * 2, (start + length) * 2)),
    ])),
  }
}

function buildRelease(destination, version = '3.5-rc') {
  const v361 = version === '3.6.1-rc'
  const v37 = version === '3.7.0-rc'
  const v312 = version === '3.12.0-rc'
  const v311 = version === '3.11.0-rc'
  const v310 = version === '3.10.0-rc'
  const v39 = version === '3.9.0-rc' || v310 || v311 || v312
  const v38 = version === '3.8.0-rc' || v39
  const directTreasury = v37 || v38
  const v36 = version === '3.6-rc' || v361 || directTreasury
  if (!v36 && version !== '3.5-rc') throw new Error('Unknown release ' + version)
  const ledgerName = v312 ? 'UniversalRewardsV312' : v311 ? 'UniversalRewardsV311' : v310 ? 'UniversalRewardsV310' : v38 ? 'UniversalRewardsV38' : v37 ? 'UniversalRewardsV37' : 'UniversalRewardsV36'
  const sources = {
    UniversalRewardsV37: directTreasuryLedger,
    TreasuryRewardFunding: treasuryRewardFunding,
    UniversalRewardsV38: batchLedger,
    RewardTransferV38: rewardTransfer,
    ManagedNftCollectionV39: managedBatchAdapter,
    UniversalRewardsV310: instantLedger,
    UniversalRewardsV311: modularLedger,
    ...ledgerModules,
    ...componentsV312,
  }
  const polygon = v312 ? [
    ...Object.keys(componentsV312), 'ManagedRewardPositions', 'TreasuryRewardFunding',
    'RewardTransferV38', 'ManagedNftCollectionV39', ...Object.keys(ledgerModules),
  ] : v36 ? [
    'TreasuryAssetsV36', 'RewardRoutePlannerV36', 'TreasuryVaultV36', ledgerName,
    'ManagedRewardPositions', 'RewardSwapAdapter', 'ManagedNftCollection',
    ...(directTreasury ? ['TreasuryRewardFunding'] : []),
    ...(v38 ? ['RewardTransferV38'] : []),
    ...(v39 ? ['ManagedNftCollectionV39'] : []),
    ...(v311 ? Object.keys(ledgerModules) : []),
  ] : polygonContracts
  const write = (file, value) => {
    const contents = serialize(value)
    fs.writeFileSync(path.join(destination, file), contents)
    return sha256(contents)
  }
  fs.mkdirSync(path.join(destination, 'contracts'), { recursive: true })
  if (v311) {
    fs.copyFileSync(path.join(__dirname, '..', 'V3.11-ARCHITECTURE.md'), path.join(destination, 'V3.11-ARCHITECTURE.md'))
  }
  let inputHash
  const recordInput = (input) => { inputHash = write('standard-input.json', input) }
  const output = v312 ? compileV312([], recordInput) : v311 ? compileV311([], recordInput) : v310
    ? compileV310([], recordInput)
    : v39 ? compileV39([], recordInput)
    : v38 ? compileV38([], recordInput)
    : v37 ? compileV37([], recordInput) : v36 ? compileV36([], recordInput, v361) : compile(undefined, recordInput)
  const names = v36 ? polygon : [...polygon, ...isolatedContracts, 'UniversalRewards']
  const contracts = names.map((name) => {
    const source = sources[name] ?? (name.endsWith('V36') ? 'contracts/v36/' : 'contracts/') + name + '.sol'
    const { abi, evm, metadata } = output[source][name]
    const { object, linkReferences, immutableReferences } = evm.deployedBytecode
    const bytes = object.length / 2
    assert.ok(bytes > 0 && bytes <= 24_576, name + ' runtime size: ' + bytes)
    const creationBytes = evm.bytecode.object.length / 2
    const constructor = abi.find(({ type }) => type === 'constructor')
    if (v311 || v312) {
      assert.ok(bytes < (name === ledgerName ? 18_432 : 24_577), name + ' release runtime budget: ' + bytes)
      const argumentBytes = constructor ? constructor.inputs.length * 32 : 0
      // The fixture and deployment verifier check fully encoded transactions for constructors with dynamic arguments.
      assert.ok(creationBytes + argumentBytes <= 49_152, name + ' minimum initcode length: ' + (creationBytes + argumentBytes))
    }
    const artifact = 'contracts/' + name + '.json'
    return {
      name, source, artifact, tier: polygon.includes(name) ? 'polygon' : isolatedContracts.includes(name) ? 'isolated' : 'legacy',
      artifactSha256: write(artifact, { source, name, abi, evm, metadata: JSON.parse(metadata) }),
      abiSha256: sha256(serialize(abi)),
      creationTemplateSha256: sha256(evm.bytecode.object),
      runtimeTemplateSha256: sha256(object),
      runtimeBytes: bytes,
      ...((v311 || v312) ? { creationBytes, creationLinkReferences: evm.bytecode.linkReferences } : {}),
      runtimeLinkReferences: linkReferences,
      immutableReferences,
    }
  })
  write('manifest.json', {
    release: version, compiler: solc.version(), chainId: 137,
    ...(directTreasury ? { ledger: ledgerName, status: 'test-candidate' } : {}),
    packageLockSha256: sha256(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'))),
    standardInputSha256: inputHash,
    ...((v311 || v312) ? { ledgerRuntimeBudgetExclusive: 18_432 } : {}),
    contracts,
  })
}

if (require.main === module) {
  const destination = process.argv[2]
  if (!destination) throw new Error('Usage: node scripts/build-release.cjs <output directory>')
  buildRelease(path.resolve(destination), process.argv[3])
}

module.exports = { buildRelease, recordDeployment }
