const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const solc = require('solc')
const { instantLedger } = require('./compile-v310.cjs')
const { modularLedger } = require('./compile-v311.cjs')

const [baselineDir, candidateDir] = process.argv.slice(2)
if (!baselineDir || !candidateDir) throw new Error('Usage: verify-v311-layout.cjs V310_DIR V311_DIR')

function layout(directory, source, name) {
  const input = JSON.parse(fs.readFileSync(join(directory, 'standard-input.json')))
  input.settings.outputSelection = { [source]: { [name]: ['storageLayout', 'abi'] } }
  const output = JSON.parse(solc.compile(JSON.stringify(input)))
  const errors = (output.errors ?? []).filter(({ severity }) => severity === 'error')
  assert.equal(errors.length, 0, errors.map(({ formattedMessage }) => formattedMessage).join('\n'))
  const { abi, storageLayout: { storage, types } } = output.contracts[source][name]
  // AST IDs and declaring contract names are compiler-local. Compare the complete typed slot tree.
  function field({ label, slot, offset, type }) {
    return { label, slot, offset, type: normalize(type) }
  }
  function normalize(id) {
    const { label, encoding, numberOfBytes, key, value, base, members } = types[id]
    return { label, encoding, numberOfBytes, key: key && normalize(key), value: value && normalize(value),
      base: base && normalize(base), members: members?.map(field) }
  }
  return { abi: abi.map((entry) => JSON.stringify(entry)).sort(), storage: storage.map(field) }
}

const baseline = layout(baselineDir, instantLedger, 'UniversalRewardsV310')
const candidate = layout(candidateDir, modularLedger, 'UniversalRewardsV311')
assert.deepEqual(candidate, baseline, 'Ledger ABI and typed storage slot layout')
console.log('V3.11 preserves the complete V3.10 ledger ABI and typed storage layout')
