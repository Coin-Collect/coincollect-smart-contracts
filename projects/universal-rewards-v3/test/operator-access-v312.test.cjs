const assert = require('node:assert/strict')
const { test } = require('node:test')
const { writeFileSync } = require('node:fs')
const { constants, utils, ContractFactory } = require('ethers')
const { compileV312 } = require('../scripts/compile-v312.cjs')
const { modularLedger } = require('../scripts/compile-v311.cjs')
const { startLocalAnvil } = require('../scripts/local-anvil.cjs')
const { linkBytecode } = require('../scripts/link-bytecode.cjs')
const { deployV312Core } = require('../scripts/v312-fixture.cjs')
const { deployV36Core, deployV36Market, refreshV36Market, reviewAndApprove, send, hash } = require('../scripts/v36-fixture.cjs')

const fixtures = 'test/TreasuryFixturesV36.sol'
const nftFixture = 'test/Fixtures.sol'
const gasLimit = 5_000_000
const ether = utils.parseEther
const walletBudget = [constants.AddressZero, 0, 0, []]

test('V3.12 operates across owners, operators and participants with cumulative Treasury limits', async (t) => {
  const output = compileV312([fixtures, nftFixture, 'test/SwapFixtures.sol'])
  const { provider, close } = await startLocalAnvil()
  t.after(close)
  const [owner, first, second, agent, stranger, participant, incoming] = await provider.listAccounts()
  const signer = account => provider.getSigner(account)
  const links = {}
  const deployments = []
  const deploy = async (name, file, ...args) => {
    const artifact = output[file][name]
    const factory = new ContractFactory(artifact.abi, linkBytecode(artifact, links), signer(owner))
    assert.ok(utils.hexDataLength(factory.getDeployTransaction(...args).data) <= 49_152)
    const instance = await factory.deploy(...args)
    const receipt = await instance.deployTransaction.wait()
    const bytes = utils.hexDataLength(await provider.getCode(instance.address))
    assert.ok(bytes <= 24_576)
    if (name === 'UniversalRewardsV312') assert.ok(bytes < 18_432)
    links[file + ':' + name] = instance.address
    deployments.push({ name, bytes, gas: receipt.gasUsed.toNumber(), transaction: receipt.transactionHash })
    return instance
  }
  const wrapped = await deploy('WrappedFixtureV36', fixtures)
  const nft = await deploy('FixtureNft', nftFixture)
  const { ledger, vault, planner, registry, access } = await deployV312Core(deploy, owner, wrapped.address)
  const { stable, adapter } = await deployV36Market(deploy, provider, owner, wrapped, registry, planner, access)
  const legacy = await deployV36Core(deploy, owner, wrapped.address, false, true)
  assert.equal(await legacy.ledger.VERSION(), '3.11.0')
  assert.ok(output[modularLedger].UniversalRewardsV311.abi.some(({ name }) => name === 'replenish'))
  await send(legacy.ledger.attachTreasuryVault(legacy.vault.address))
  await reviewAndApprove(legacy.registry, wrapped, provider, 18, 7)
  const evidence = []
  const record = async (action, tx) => {
    const receipt = await send(tx)
    evidence.push({ action, transaction: receipt.transactionHash, gas: receipt.gasUsed.toNumber() })
    return receipt
  }
  const now = async () => (await provider.getBlock('latest')).timestamp
  const guarded = contract => contract.connect(signer(agent))
  const budgetOf = async address => (await access.spending(agent, address)).remaining
  await send(nft.mint(participant, 1))
  await send(wrapped.deposit({ value: ether('10') }))
  await send(wrapped.approve(vault.address, ether('10')))
  await send(guarded(wrapped).deposit({ value: ether('1') }))
  await send(guarded(wrapped).approve(vault.address, ether('1')))
  await assert.rejects(guarded(vault).callStatic.deposit(wrapped.address, ether('1')))
  await record('authorize limited agent', access.setOperator(agent, 1, 0, [[wrapped.address, ether('3')]]))
  await record('authorize operator A', access.setOperator(first, 2, 0, []))
  await record('authorize operator B', access.setOperator(second, 1, 0, [[wrapped.address, ether('1')]]))
  await record('agent deposit from own wallet', guarded(vault).deposit(wrapped.address, ether('1')))
  assert.ok((await wrapped.balanceOf(agent)).isZero())
  assert.ok((await wrapped.balanceOf(owner)).gte(ether('10')))
  await record('owner deposit', vault.deposit(wrapped.address, ether('10')))
  await send(legacy.vault.deposit(wrapped.address, ether('5'), { value: ether('5') }))
  const caps = [[wrapped.address, ether('1')]]
  const collections = [[137, nft.address, 7]]
  const instant = [0, 10_000, 1, 5, 4, '']
  await assert.rejects(guarded(ledger).callStatic.createPool(instant, collections, caps))
  await send(access.setCollectionApproval(nft.address, await hash(provider, nft.address)))
  await assert.rejects(ledger.connect(signer(stranger)).callStatic.createPool(instant, collections, caps))
  for (const [contract, method, args] of [
    [vault, 'withdraw', [wrapped.address, 1]], [vault, 'withdrawNative', [1]],
    [vault, 'setPaused', [true]], [vault, 'allocate', [1, wrapped.address, 1]],
    [planner, 'setPaused', [true]], [registry, 'setPermissions', [wrapped.address, 7]],
    [adapter, 'setPaused', [true]], [access, 'setOperator', [stranger, 2, 0, []]],
    [access, 'nominateOwner', [agent]], [access, 'setCollectionApproval', [nft.address, constants.HashZero]],
    [access, 'consume', [first, wrapped.address, 1]], [access, 'revokeOperator', [first]],
    [access, 'bindDeployment', [ledger.address, vault.address]], [ledger, 'attachTreasuryVault', [vault.address]],
    [vault, 'recordSpend', [1, wrapped.address, 1]], [vault, 'recordRecovery', [1, wrapped.address, 1, true]],
    [planner, 'setAsset', [wrapped.address, false]], [planner, 'setAdapter', [adapter.address, constants.HashZero]],
    [planner, 'configurePath', [wrapped.address, stable.address, 0, [adapter.address, constants.AddressZero, constants.AddressZero, false]]],
  ]) await assert.rejects(guarded(contract).callStatic[method](...args), method)

  await record('agent creates direct Treasury pool', guarded(ledger).createTreasuryFundedPool(
    instant, collections, caps, walletBudget, 0, false, { gasLimit }))
  await record('V3.11 owner creates equivalent pool', legacy.ledger.createTreasuryFundedPool(
    instant, collections, caps, walletBudget, 0, false, { gasLimit }))
  assert.deepEqual(Array.from(await ledger.rewardState(1, wrapped.address)), Array.from(await legacy.ledger.rewardState(1, wrapped.address)))
  assert.ok((await budgetOf(wrapped.address)).eq(ether('2')))
  assert.ok((await budgetOf(stable.address)).isZero())
  const createWithUnbudgetedToken = () => guarded(ledger).createTreasuryFundedPool(
    instant, collections, [...caps, [stable.address, 1]], walletBudget, 0, false, { gasLimit })
  await assert.rejects(async () => send(createWithUnbudgetedToken()))
  assert.ok((await budgetOf(wrapped.address)).eq(ether('2')), 'all charges roll back on failure')
  assert.equal((await ledger.poolCount()).toNumber(), 1)

  const start = (await now()) + 400
  const funding = [wrapped.address, ether('6'), 900, [10000]]
  const schedule = [start, start + 5400, 1, 5, 4, '']
  await record('operator A creates budget pool', ledger.connect(signer(first)).createTreasuryFundedPool(
    schedule, collections, caps, funding, ether('1'), false, { gasLimit }))
  await record('operator B manages another operator pool', ledger.connect(signer(second)).allocateTreasuryBudget(2, ether('.1')))
  await send(ledger.connect(signer(second)).setFundingPaused(2, true))
  await send(ledger.connect(signer(first)).setFundingPaused(2, false))
  const concurrency = await Promise.allSettled([1, 2].map(async () => send(guarded(ledger).allocateTreasuryBudget(2, ether('1.1'), { gasLimit }))))
  assert.equal(concurrency.filter(result => result.status === 'fulfilled').length, 1)
  assert.ok((await budgetOf(wrapped.address)).eq(ether('.9')))
  const purchase = await ledger.nextReplenishment(2, wrapped.address)
  await record('permissionless replenishment', ledger.connect(signer(stranger)).replenish(
    2, wrapped.address, purchase.epoch, 1, (await now()) + 120, { gasLimit }))
  assert.ok((await budgetOf(wrapped.address)).eq(ether('.9')), 'previous budget is not charged twice')
  await refreshV36Market(provider, adapter, wrapped.address, stable.address)
  const amount = ether('.1')
  const [route, , minimum] = await vault.quoteTreasurySwap(wrapped.address, stable.address, amount)
  await record('agent Treasury swap', guarded(vault).swapTreasury(wrapped.address, stable.address, route, amount, minimum, (await now()) + 120, { gasLimit }))
  assert.ok((await budgetOf(wrapped.address)).eq(ether('.8')))
  assert.ok((await budgetOf(stable.address)).isZero(), 'output stays in Treasury')

  // Repeated independent allocations may exhaust, but never grow, the token budget.
  const secondLedger = ledger.connect(signer(second))
  let random = 312
  let available = ether('.9')
  for (let index = 0; index < 10; index++) {
    random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0
    const allocation = ether('1').mul(1 + (random >>> 16) % 30).div(100)
    if (allocation.gt(available)) {
      await assert.rejects(secondLedger.callStatic.allocateTreasuryBudget(2, allocation))
    } else {
      await send(secondLedger.allocateTreasuryBudget(2, allocation, { gasLimit }))
      available = available.sub(allocation)
    }
    assert.ok((await access.spending(second, wrapped.address)).remaining.eq(available))
  }

  const callback = await deploy('FixtureCallbackToken', nftFixture)
  await send(callback.mint(owner, 1_001))
  await reviewAndApprove(registry, callback, provider, 6, 3)
  await send(callback.approve(vault.address, 1000))
  await send(vault.deposit(callback.address, 1000))
  await send(callback.configureCallback(vault.address, vault.interface.encodeFunctionData('withdraw', [callback.address, 1])))
  await record('callback token allocation', ledger.connect(signer(first)).createTreasuryFundedPool(
    instant, collections, [[callback.address, 100]], walletBudget, 0, false, { gasLimit }))
  assert.equal(await callback.attempted(), true)
  assert.equal(await callback.refusal(), utils.id('Unauthorized()').slice(0, 10))
  assert.ok((await vault.balance(callback.address)).available.eq(900))
  assert.ok((await access.spending(first, callback.address)).used.eq(100))

  await record('revoke agent', access.revokeOperator(agent))
  await assert.rejects(guarded(ledger).callStatic.setFundingPaused(2, true))
  await assert.rejects(guarded(vault).callStatic.deposit(wrapped.address, 1))
  await send(access.setOperator(agent, 1, (await now()) + 30, [[wrapped.address, ether('3')]]))
  assert.ok((await budgetOf(wrapped.address)).eq(ether('.8')), 'reauthorization preserves usage')
  await provider.send('evm_increaseTime', [31])
  await provider.send('evm_mine', [])
  await assert.rejects(guarded(ledger).callStatic.setFundingPaused(2, true))

  const user = ledger.connect(signer(participant))
  await record('participant joins after revocation', user.join(1, 137, nft.address, 1, { gasLimit }))
  await send(access.nominateOwner(incoming))
  await assert.rejects(access.connect(signer(stranger)).callStatic.acceptOwnership())
  await record('new owner explicitly accepts', access.connect(signer(incoming)).acceptOwnership())
  assert.equal(await ledger.admin(), incoming)
  assert.equal(await registry.admin(), incoming)
  assert.equal(await planner.admin(), incoming)
  assert.equal(await adapter.admin(), incoming)
  assert.equal(await vault.owner(), incoming)
  assert.equal(await access.canOperate(first), false)
  assert.equal(await access.canOperate(second), false)
  await assert.rejects(vault.callStatic.withdraw(wrapped.address, 1))
  const before = await wrapped.balanceOf(incoming)
  await record('new owner withdraws', vault.connect(signer(incoming)).withdraw(wrapped.address, 1, { gasLimit }))
  assert.ok((await wrapped.balanceOf(incoming)).eq(before.add(1)))
  await provider.send('evm_increaseTime', [50])
  await provider.send('evm_mine', [])
  await record('participant claims after ownership transfer', user.claim(1, 137, nft.address, 1, { gasLimit }))
  assert.ok((await wrapped.balanceOf(participant)).gt(0))
  assert.ok((await ledger.rewardSettlement(1, wrapped.address)).claimLiability.lte(
    (await ledger.rewardState(1, wrapped.address)).inventory.mul(ether('1'))))
  const report = { deployments, evidence }
  t.diagnostic(JSON.stringify(report))
  if (process.env.COINCOLLECT_V312_EVIDENCE) writeFileSync(process.env.COINCOLLECT_V312_EVIDENCE, JSON.stringify(report, null, 2) + '\n')
})
