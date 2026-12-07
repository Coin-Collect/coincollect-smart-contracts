const assert = require('node:assert/strict')
const { test } = require('node:test')
const { writeFileSync } = require('node:fs')
const { BigNumber, ContractFactory, constants, utils } = require('ethers')
const { instantLedger } = require('../scripts/compile-v310.cjs')
const { compileV311, modularLedger } = require('../scripts/compile-v311.cjs')
const { managedBatchAdapter } = require('../scripts/compile-v39.cjs')
const { linkBytecode } = require('../scripts/link-bytecode.cjs')
const { startLocalAnvil } = require('../scripts/local-anvil.cjs')
const { deployV36Core, reviewAndApprove } = require('../scripts/v36-fixture.cjs')

const day = 86_400
const gasLimit = 8_000_000
const entries = ['test/Fixtures.sol', 'test/TreasuryFixturesV36.sol', 'test/ManagedFixtures.sol']

async function prepare(provider, accounts, compiled, modular) {
  const [operator, participant, other] = accounts
  const signer = provider.getSigner(operator)
  const links = {}
  const deployments = {}
  const deploy = async (name, file, ...args) => {
    const artifact = compiled[file][name]
    const factory = new ContractFactory(artifact.abi, linkBytecode(artifact, links), signer)
    assert.ok(utils.hexDataLength(factory.getDeployTransaction(...args).data) <= 49_152, name + ' initcode')
    const instance = await factory.deploy(...args)
    const receipt = await instance.deployTransaction.wait()
    deployments[name] = receipt.gasUsed.toNumber()
    assert.ok(utils.hexDataLength(await provider.getCode(instance.address)) <= 24_576, name + ' runtime')
    links[file + ':' + name] = instance.address
    return instance
  }
  const send = async (tx) => (await tx).wait()
  const wrapped = await deploy('WrappedFixtureV36', entries[1])
  const token = await deploy('FixtureCallbackToken', entries[0])
  const nft = await deploy('FixtureNft', entries[0])
  const collection = await deploy('Hooked1155Fixture', entries[2])
  const { ledger, vault, registry } = await deployV36Core(deploy, operator, wrapped.address, true, modular)
  const managed = await deploy('ManagedNftCollectionV39', managedBatchAdapter, ledger.address, collection.address, 8)
  await send(collection.setHook(managed.address))
  await send(collection.mint(participant, 1, 5))
  await send(collection.mint(participant, 2, 5))
  await send(ledger.approveManagedCollection(managed.address))
  await send(ledger.attachTreasuryVault(vault.address))
  await send(wrapped.deposit({ value: 100_000 }))
  await send(token.mint(operator, 500_000))
  await reviewAndApprove(registry, wrapped, provider, 18, 7)
  await reviewAndApprove(registry, token, provider, 6, 7)
  await send(wrapped.approve(vault.address, 100_000))
  await send(token.approve(vault.address, 300_000))
  await send(token.approve(ledger.address, 100_000))
  await send(vault.deposit(wrapped.address, 100_000))
  await send(vault.deposit(token.address, 300_000))
  for (const id of [1, 2, 3, 4, 5, 6]) await send(nft.mint(id === 6 ? other : participant, id))
  return { ledger, vault, managed, wrapped, token, collection, nft, deployments }
}

async function runTrace(provider, accounts, fixture, start) {
  const [operator, participant, other] = accounts
  const { ledger, vault, managed, wrapped, token, collection, nft } = fixture
  const wallet = ledger.connect(provider.getSigner(participant))
  const secondWallet = ledger.connect(provider.getSigner(other))
  const managedWallet = managed.connect(provider.getSigner(participant))
  const assets = [wrapped, token]
  const refs = [1, 2, 3, 4, 5, 6, 777].map(id => [137, nft.address, id])
  const labels = new Map()
  const emitters = new Map()
  for (const [label, contract] of Object.entries({ ledger, vault, managed, wrapped, token, collection, nft })) {
    labels.set(contract.address.toLowerCase(), label)
    emitters.set(contract.address.toLowerCase(), contract.interface)
  }
  for (const [chain, address, id] of refs) {
    labels.set((await ledger.nftKey(chain, address, id)).toLowerCase(), 'direct-' + id)
  }
  for (const id of [1, 2]) {
    for (const released of [false, true]) {
      const localId = await managed.positionId(1, id, participant, released)
      labels.set((await ledger.nftKey(137, managed.address, localId)).toLowerCase(), 'managed-' + id + '-' + released)
    }
  }

  const normalize = (value) => Array.isArray(value) ? Array.from(value, normalize)
    : BigNumber.isBigNumber(value) ? value.toString()
    : typeof value === 'string' ? labels.get(value.toLowerCase()) ?? value : value
  const trace = []
  const gas = {}
  let clock = start
  const setTime = async (time) => {
    assert.ok(time >= clock, 'trace clock moves forward')
    clock = time
    await provider.send('evm_setNextBlockTimestamp', [clock])
  }
  const tx = async (label, contract, method, args = [], options = {}) => {
    await setTime(clock + 2)
    const receipt = await (await contract[method](...args, { gasLimit, ...options })).wait()
    trace.push([label, receipt.logs.flatMap(log => {
      const parser = emitters.get(log.address.toLowerCase())
      if (!parser) return []
      const { name, args: eventArgs } = parser.parseLog(log)
      return [[normalize(log.address), name, normalize(eventArgs)]]
    })])
    const samples = gas[label] ?? (gas[label] = [])
    samples.push(receipt.gasUsed.toNumber())
  }
  const rejected = async (contract, method, args, expected) => {
    const selector = contract.interface.getSighash(contract.interface.getError(expected))
    await assert.rejects(contract.callStatic[method](...args), error => {
      const returned = [error.data, error.error?.data, error.error?.error?.data]
      return returned.some(data => typeof data === 'string' && data.startsWith(selector))
    }, method + ' reverts with ' + expected)
    trace.push([method, selector])
  }
  const state = async (label) => {
    const [primary, budget] = await Promise.all([ledger.poolState(1), ledger.poolState(2)])
    const rewardRows = await Promise.all(assets.map(async asset => {
      const [a, b, settlement, available, physical, custody, ...walletBalances] = await Promise.all([
        ledger.rewardState(1, asset.address), ledger.rewardState(2, asset.address),
        ledger.rewardSettlement(1, asset.address), vault.balance(asset.address),
        asset.balanceOf(ledger.address), asset.balanceOf(vault.address),
        ...accounts.map(address => asset.balanceOf(address)),
      ])
      const plan = await ledger.fundingState(2)
      const unspent = asset === wrapped ? plan.deposited.sub(plan.spent).sub(plan.recovered) : constants.Zero
      assert.ok(physical.eq(a.inventory.add(b.inventory).add(unspent)), 'ledger token conservation')
      assert.ok(custody.eq(available.available), 'Treasury custody')
      assert.ok(available.available.add(available.allocated).eq(available.deposited
        .add(available.rewardsReturned).sub(available.spent).sub(available.withdrawn)), 'Treasury book conservation')
      assert.ok(settlement.claimLiability.lte(a.inventory.mul(utils.parseEther('1'))), 'reward solvency')
      return [a, b, settlement, available, physical, custody, walletBalances]
    }))
    const [keys, total] = await ledger.positionKeys(1, 0, 32)
    const positions = await Promise.all(keys.map(async key => [
      key, await ledger.positionState(1, key),
      await Promise.all(assets.map(asset => ledger.claimable(1, key, asset.address))),
    ]))
    const wallets = await Promise.all(accounts.map(async address => [
      await ledger.walletPositionStats(1, address), await ledger.walletPositionKeys(1, address, 0, 32),
    ]))
    trace.push([label, normalize([primary, budget, rewardRows, positions, total, wallets, await ledger.fundingState(2),
      await ledger.fundingLane(2, wrapped.address), await managed.activeUnits(1)])])
  }

  const end = start + 6_000
  const pool = [0, 6_000, 2, 10, 8, 'fixture: differential rewards']
  const rules = [[137, nft.address, 7], [137, managed.address, 3]]
  const rewards = [[wrapped.address, 10_003], [token.address, 91_007]]
  const empty = [constants.AddressZero, 0, 0, []]
  await tx('create/direct', ledger, 'createTreasuryFundedPool', [pool, rules, rewards, empty, 0, false])
  await tx('create/scheduled', ledger, 'createFundedPool', [
    [start + 200, end, 1, 10, 8, 'fixture: wallet funding'],
    rules, [[wrapped.address, 8_001]], [wrapped.address, 9_000, 900, [10_000]],
  ])
  await rejected(wallet, 'createPool', [pool, rules, rewards], 'Unauthorized')
  await rejected(wallet, 'join', [2, ...refs[0]], 'UnavailablePool')
  await tx('fund/native', ledger, 'fundBudget', [2, 9_000], { value: 9_000 })
  await tx('fund/token', ledger, 'fundReward', [1, token.address, 3_011])
  const replenishment = await ledger.nextReplenishment(2, wrapped.address)
  assert.ok(!replenishment.amount.isZero())
  await tx('replenish', ledger, 'replenish', [2, wrapped.address, replenishment.epoch, 1, clock + 60])
  await tx('join', wallet, 'join', [1, ...refs[0]])
  await tx('join/batch', wallet, 'joinBatch', [1, refs.slice(1, 4)])
  await tx('join/second-wallet', secondWallet, 'join', [1, ...refs[5]])
  await tx('join/managed', managedWallet, 'join', [1, 1, 4])
  await tx('join/managed', managedWallet, 'join', [1, 2, 3])
  await state('joined')
  const missing = refs[6]
  await rejected(wallet, 'exitBatch', [1, [refs[0], missing]], 'NotEnrolled')
  await assert.rejects(async () => tx('reverted batch', wallet, 'exitBatch', [1, [refs[0], missing]]))
  assert.equal((await ledger.walletPositionStats(1, participant)).count, 6)
  await state('batch rollback')
  await setTime(start + 1_000)
  await provider.send('evm_mine', [])
  await tx('checkpoint', ledger, 'checkpoint', [1])
  await tx('callback setup', token, 'configureCallback', [ledger.address, ledger.interface.encodeFunctionData('checkpoint', [1])])
  await tx('claim/batch', wallet, 'claimBatch', [1, refs.slice(0, 4)])
  assert.equal(await token.attempted(), true)
  assert.equal(await token.refusal(), utils.id('ReentrancyGuardReentrantCall()').slice(0, 10))
  await tx('exit/managed batch', managedWallet, 'exitBatch', [1, [[1, 2], [2, 1]]])
  const released = [137, managed.address, await managed.positionId(1, 1, participant, true)]
  await tx('claim/managed released', wallet, 'claimReward', [1, ...released, wrapped.address])
  await tx('exit/batch', wallet, 'exitBatch', [1, refs.slice(0, 2)])
  await state('managed and direct exits')

  for (const seed of [11, 917]) {
    let random = seed
    for (let step = 0; step < 8; step++) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      await setTime(clock + 12 + ((random >>> 8) % 90))
      const ref = refs[(random >>> 16) % 4]
      if (random & 1) {
        await tx('checkpoint', ledger, 'checkpoint', [1])
      } else {
        await tx('claim/single', wallet, 'claim', [1, ...ref])
      }
      await state('seed ' + seed + ' step ' + step)
    }
  }
  await tx('transfer NFT', nft.connect(provider.getSigner(participant)), 'transferFrom', [participant, other, 4])
  await tx('reconcile', ledger, 'reconcile', [1, [await ledger.nftKey(...refs[3])]])
  await rejected(wallet, 'claim', [1, ...refs[3]], 'NotCurrentOwner')
  await tx('exit/single', secondWallet, 'exit', [1, ...refs[3]])
  await setTime(end + 20)
  await provider.send('evm_mine', [])
  await rejected(wallet, 'joinBatch', [1, [refs[4]]], 'UnavailablePool')
  await rejected(wallet, 'recoverExpiredRewards', [1, token.address], 'ClaimPeriodOpen')
  await tx('recover/early', ledger, 'recoverSurplus', [1, token.address])
  await tx('recover/budget', ledger, 'recoverBudget', [2])
  await tx('claim/after end', secondWallet, 'claim', [1, ...refs[5]])
  await state('after end')
  await setTime(end + 30 * day + 30)
  await provider.send('evm_mine', [])
  await rejected(secondWallet, 'claim', [1, ...refs[5]], 'ClaimPeriodEnded')
  await tx('recover/expired', ledger, 'recoverExpiredRewards', [1, token.address])
  await tx('recover/expired', ledger, 'recoverExpiredRewards', [1, wrapped.address])
  await state('after claim period')
  return { trace, gas }
}

test('V3.11 matches V3.10 ABI, lifecycle, event order, solvency and revert semantics', async (t) => {
  const compiled = compileV311([instantLedger, ...entries])
  const abiEntries = (artifact) => artifact.abi.map(entry => JSON.stringify(entry)).sort()
  assert.deepEqual(abiEntries(compiled[modularLedger].UniversalRewardsV311), abiEntries(compiled[instantLedger].UniversalRewardsV310))
  const baselineNode = await startLocalAnvil()
  t.after(baselineNode.close)
  const candidateNode = await startLocalAnvil()
  t.after(candidateNode.close)
  const [baselineAccounts, candidateAccounts] = await Promise.all([
    baselineNode.provider.listAccounts(), candidateNode.provider.listAccounts(),
  ])
  assert.deepEqual(candidateAccounts, baselineAccounts, 'Isolated fixture account identities')
  const accounts = baselineAccounts.slice(0, 3)
  const [baseline, candidate] = await Promise.all([
    prepare(baselineNode.provider, accounts, compiled, false),
    prepare(candidateNode.provider, accounts, compiled, true),
  ])
  assert.equal(await baseline.ledger.VERSION(), '3.10.0')
  assert.equal(await candidate.ledger.VERSION(), '3.11.0')
  const heads = await Promise.all([baselineNode.provider.getBlock('latest'), candidateNode.provider.getBlock('latest')])
  const start = Math.max(...heads.map(({ timestamp }) => timestamp)) + 60
  const [a, b] = await Promise.all([
    runTrace(baselineNode.provider, accounts, baseline, start),
    runTrace(candidateNode.provider, accounts, candidate, start),
  ])
  assert.deepEqual(b.trace, a.trace)
  const gas = Object.fromEntries(Object.entries(a.gas).map(([action, beforeGas]) => {
    const afterGas = b.gas[action]
    assert.equal(afterGas.length, beforeGas.length, action + ' gas sample count')
    const maximumDelta = Math.max(...afterGas.map((sample, i) => sample - beforeGas[i]))
    // Bound call overhead at every sample while reporting all raw gas measurements.
    assert.ok(afterGas.every((sample, i) => sample <= beforeGas[i] * 1.15 + 5_000), action + ' gas regression')
    return [action, { before: beforeGas, after: afterGas, maximumDelta }]
  }))
  const evidence = { comparedSteps: a.trace.length, gas, deploymentGas: { baseline: baseline.deployments, candidate: candidate.deployments } }
  t.diagnostic(JSON.stringify(evidence))
  if (process.env.COINCOLLECT_V311_DIFFERENTIAL_EVIDENCE) {
    writeFileSync(process.env.COINCOLLECT_V311_DIFFERENTIAL_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n')
  }
})
