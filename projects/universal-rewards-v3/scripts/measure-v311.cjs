const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const solc = require('solc')
const { modularLedger, ledgerModules } = require('./compile-v311.cjs')

const [directory, evidencePath] = process.argv.slice(2)
if (!directory || !evidencePath) throw new Error('Usage: measure-v311.cjs RELEASE_DIR EVIDENCE_FILE')
const manifest = JSON.parse(fs.readFileSync(join(directory, 'manifest.json')))
const input = JSON.parse(fs.readFileSync(join(directory, 'standard-input.json')))
assert.equal(solc.version(), manifest.compiler)
assert.equal(manifest.release, '3.11.0-rc')
const ledgerName = 'UniversalRewardsV311'
input.settings.outputSelection = { [modularLedger]: { [ledgerName]: ['evm.deployedBytecode.object'] } }
const size = (sources) => {
  const output = JSON.parse(solc.compile(JSON.stringify({ ...input, sources })))
  const errors = (output.errors ?? []).filter(({ severity }) => severity === 'error')
  assert.equal(errors.length, 0, errors.map(({ formattedMessage }) => formattedMessage).join('\n'))
  return output.contracts[modularLedger][ledgerName].evm.deployedBytecode.object.length / 2
}
const linkedBytes = size(input.sources)
assert.equal(linkedBytes, manifest.contracts.find(({ name }) => name === ledgerName).runtimeBytes)
const inline = (file) => ({ content: input.sources[file].content.replace(/\bexternal\b/g, 'internal') })
const experiments = Object.fromEntries(Object.entries(ledgerModules).map(([name, file]) => {
  const ledgerBytes = size({ ...input.sources, [file]: inline(file) })
  return [name, { ledgerBytes, increaseWhenInlined: ledgerBytes - linkedBytes }]
}))
const fullyInlinedBytes = size({ ...input.sources,
  ...Object.fromEntries(Object.values(ledgerModules).map((file) => [file, inline(file)])),
})
fs.writeFileSync(evidencePath, JSON.stringify({ linkedBytes, fullyInlinedBytes, experiments }, null, 2) + '\n')
