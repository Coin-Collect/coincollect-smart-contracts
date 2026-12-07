const { ContractFactory, providers, constants, utils } = require('ethers')
const { compile } = require('./compile.cjs')
const { compileV36 } = require('./compile-v36.cjs')
const { compileV310, instantLedger } = require('./compile-v310.cjs')
const { compileV311 } = require('./compile-v311.cjs')
const { compileV312 } = require('./compile-v312.cjs')
const { deployV312Core } = require('./v312-fixture.cjs')
const { deployV36Core, deployV36Market } = require('./v36-fixture.cjs')
const { linkBytecode } = require('./link-bytecode.cjs')

async function main() {
  const url = new URL(process.env.COINCOLLECT_V3_LOCAL_RPC || 'http://127.0.0.1:18545')
  if (
    url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
  ) throw new Error('The browser fixture requires a loopback HTTP endpoint.')
  const provider = new providers.StaticJsonRpcProvider({ url: url.href, timeout: 1500 }, 31337)
  provider.pollingInterval = 50
  if (await provider.send('eth_chainId', []) !== '0x7a69') throw new Error('The fixture requires chain 31337.')
  await provider.send('anvil_nodeInfo', [])
  const [operator, participant, limited, unlimited, untrusted] = await provider.listAccounts()
  const treasury = operator
  const signer = provider.getSigner(operator)
  const v312 = process.env.COINCOLLECT_V312_FIXTURE === '1'
  const v311 = v312 || process.env.COINCOLLECT_V311_FIXTURE === '1'
  const v310 = v311 || process.env.COINCOLLECT_V310_FIXTURE === '1'
  const v36 = v310 || process.env.COINCOLLECT_V36_FIXTURE === '1'
  const v33 = v36 || (process.env.COINCOLLECT_V34_FIXTURE ?? process.env.COINCOLLECT_V33_FIXTURE) === '1'
  const entries = ['contracts/UniversalRewards.sol', 'test/Fixtures.sol', 'test/SwapFixtures.sol', 'test/ScaleFixtures.sol']
  if (v33) entries.push('contracts/ManagedNftCollection.sol', 'test/ManagedFixtures.sol')
  const compiled = v36
    ? (v312 ? compileV312 : v311 ? compileV311 : v310 ? compileV310 : compileV36)([...entries, 'test/TreasuryFixturesV36.sol'])
    : compile(entries)
  const links = {}
  const deploy = async (name, file, ...args) => {
    const artifact = compiled[file][name]
    const factory = new ContractFactory(artifact.abi, linkBytecode(artifact, links), signer)
    const component = await (await factory.deploy(...args)).deployed()
    links[file + ':' + name] = component.address
    return component
  }
  const nft = await deploy('FixtureNft', 'test/Fixtures.sol')
  const wrapped = v36
    ? await deploy('WrappedFixtureV36', 'test/TreasuryFixturesV36.sol')
    : await deploy('FixtureWrapped', 'test/SwapFixtures.sol')
  const core = v312 ? await deployV312Core(deploy, operator, wrapped.address) : v36 ? await deployV36Core(deploy, operator, wrapped.address, v310, v311) : undefined
  const market = core ? await deployV36Market(deploy, provider, operator, wrapped, core.registry, core.planner, core.access) : undefined
  if (v33 && !v36) await deploy('ManagedRewardPositions', 'contracts/ManagedRewardPositions.sol')
  const ledger = core?.ledger ?? (v33
    ? await deploy('UniversalRewardsV33', 'contracts/UniversalRewardsV33.sol',
        operator, [wrapped.address], wrapped.address, constants.AddressZero)
    : await deploy('UniversalRewards', 'contracts/UniversalRewards.sol',
        operator, treasury, [wrapped.address], wrapped.address, constants.AddressZero, constants.AddressZero))
  let managed
  if (v33) {
    const collection = await deploy('Hooked1155Fixture', 'test/ManagedFixtures.sol')
    const adapter = v310
      ? await deploy('ManagedNftCollectionV39', 'contracts/v39/ManagedNftCollectionV39.sol',
          ledger.address, collection.address, 25)
      : await deploy('ManagedNftCollection', 'contracts/ManagedNftCollection.sol',
          ledger.address, 137, collection.address, 1155, 25, constants.AddressZero)
    await (await collection.setHook(adapter.address)).wait()
    await (await ledger.approveManagedCollection(adapter.address)).wait()
    await (await collection.mint(participant, 25, 10)).wait()
    const plain = await deploy('Plain1155Fixture', 'test/ManagedFixtures.sol')
    managed = { collection: collection.address, adapter: adapter.address, tokenId: 25, plainCollection: plain.address }
  }
  const vault = core?.vault ?? await deploy('TreasuryVault', 'contracts/TreasuryVault.sol', ledger.address)
  if (!v312) await (await ledger.attachTreasuryVault(vault.address)).wait()
  if (core?.access) {
    await (await core.access.setCollectionApproval(nft.address, utils.keccak256(await provider.getCode(nft.address)))).wait()
  }
  const scaleFixture = await deploy('ScaleFixtures', 'test/ScaleFixtures.sol')

  await (await nft.mint(participant, 23)).wait()
  const now = (await provider.getBlock('latest')).timestamp
  const metadata = 'data:application/json;base64,' + Buffer.from(JSON.stringify({
    name: 'V3 Browser Fixture',
    description: 'A non-custodial ERC-721 pool for the browser acceptance test.',
  })).toString('base64')
  const budget = utils.parseEther('10')
  await (await ledger.createFundedPool(
    [now + 30, now + 18_030, 1, 2, 2, metadata],
    [[137, nft.address, 3]],
    [[wrapped.address, budget]],
    [wrapped.address, budget, 1800, [10000]],
  )).wait()
  await (await ledger.fundBudget(1, budget, { value: budget })).wait()
  await provider.send('evm_setNextBlockTimestamp', [now + 31])
  await provider.send('evm_mine', [])
  let registry
  if (v310) {
    const legacyArtifact = v311 ? compileV310()[instantLedger].UniversalRewardsV310
      : compileV36()['contracts/v36/UniversalRewardsV36.sol'].UniversalRewardsV36
    const legacyPlanner = v312 ? await deploy('RewardRoutePlannerV36', 'contracts/v36/RewardRoutePlannerV36.sol',
      (await deploy('TreasuryAssetsV36', 'contracts/v36/TreasuryAssetsV36.sol', operator)).address, wrapped.address) : core.planner
    if (v312) {
      const { reviewAndApprove } = require('./v36-fixture.cjs')
      const registry = await legacyPlanner.registry()
      const legacyRegistry = new (require('ethers').Contract)(registry,
        compiled['contracts/v36/TreasuryAssetsV36.sol'].TreasuryAssetsV36.abi, signer)
      await reviewAndApprove(legacyRegistry, wrapped, provider, 18, 7)
    }
    const legacy = await (await new ContractFactory(legacyArtifact.abi, linkBytecode(legacyArtifact, links), signer)
      .deploy(legacyPlanner.address)).deployed()
    const legacyVault = await deploy('TreasuryVaultV36', 'contracts/v36/TreasuryVaultV36.sol', legacy.address)
    await (await legacy.attachTreasuryVault(legacyVault.address)).wait()
    const start = (await provider.getBlock('latest')).timestamp + 60
    const legacyName = 'Legacy ledger pool #1'
    const legacyMetadata = 'data:application/json;base64,' + Buffer.from(JSON.stringify({ name: legacyName })).toString('base64')
    await (await legacy.createPool([start, start + 3600, 1, 2, 2, legacyMetadata],
      [[137, nft.address, 4]], [[wrapped.address, budget]])).wait()
    const profile = async (id, target, targetVault) => ({
      id, chainId: 31337, address: target.address,
      runtimeHash: utils.keccak256(await provider.getCode(target.address)),
      treasury: { address: targetVault.address, runtimeHash: utils.keccak256(await provider.getCode(targetVault.address)) },
    })
    const current = await profile(v312 ? 'v3.12' : v311 ? 'v3.11' : 'v3.10', ledger, vault)
    if (v311) {
      const files = [
        'contracts/ManagedRewardPositions.sol', 'contracts/v37/TreasuryRewardFunding.sol',
        'contracts/v38/RewardTransferV38.sol', 'contracts/v311/DirectPositionsV311.sol',
        'contracts/v311/LedgerFundingV311.sol', 'contracts/v311/PoolConfigurationV311.sol',
      ]
      current.libraries = Object.fromEntries(await Promise.all(files.map(async file => {
        const name = file.split('/').at(-1).slice(0, -4)
        const address = links[`${file}:${name}`]
        return [name, { address, runtimeHash: utils.keccak256(await provider.getCode(address)) }]
      })))
    }
    if (core.access) {
      current.authority = Object.fromEntries(await Promise.all(['access', 'registry', 'planner'].map(async key => {
        const address = core[key].address
        return [key, { address, runtimeHash: utils.keccak256(await provider.getCode(address)) }]
      })))
    }
    registry = [current, await profile(v311 ? 'v3.10' : 'v3.6.1', legacy, legacyVault)]
  }

  console.log(JSON.stringify({
    ledger: ledger.address,
    runtimeHash: utils.keccak256(await provider.getCode(ledger.address)),
    nft: nft.address,
    token: wrapped.address,
    operator,
    participant,
    treasury,
    treasuryVault: vault.address,
    scaleFixture: scaleFixture.address,
    team: v312 ? { access: core.access.address, limited, unlimited, untrusted } : undefined,
    version: v312 ? '3.12' : v311 ? '3.11' : v310 ? '3.10' : v36 ? '3.6' : v33 ? '3.4' : '3.2',
    registry,
    dynamic: market && {
      registry: core.registry.address, stable: market.stable.address,
      nextToken: market.nextToken.address, adapter: market.adapter.address,
    },
    managed,
    poolId: 1,
    tokenId: 23,
    end: now + 18_030,
  }, null, 2))
}

main().catch((error) => {
  console.error('Browser fixture setup failed: ' + error.message)
  process.exitCode = 1
})
