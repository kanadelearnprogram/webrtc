// @ts-nocheck
// Offload bench entry. mode=baseline runs pristine HEAD modules copied into ./baseline-src;
// mode=current runs the accelerated src/client modules (wasm + worker offload).
import {
  hashFile as baselineHashFile, createReceivedHash as baselineCreateReceivedHash,
  importKey as baselineImportKey, encryptChunk as baselineEncryptChunk, decryptChunk as baselineDecryptChunk,
} from './baseline-src/crypto'
import { SendWindow as BaselineSendWindow } from './baseline-src/flow'
import { openMemorySink as baselineMemorySink } from './baseline-src/storage'
import { hashFile, createReceivedHashFast, importKey, encryptChunk, decryptChunk } from '../../src/client/crypto'
import { SendWindow } from '../../src/client/flow'
import { openMemorySink } from '../../src/client/storage'
import { createScenarios, createBackendScenarios, spawnNodeWorker, main } from './bench-common'

const baselineImpl = {
  hashFile: (file, signal, onProgress) => baselineHashFile(file, signal, onProgress),
  createReceivedHashFast: async (size) => baselineCreateReceivedHash(size),
  importKey: baselineImportKey,
  encryptChunk: baselineEncryptChunk,
  decryptChunk: baselineDecryptChunk,
  flow: () => new BaselineSendWindow(),
  sink: (size) => baselineMemorySink(size),
}

const currentImpl = {
  hashFile, createReceivedHashFast, importKey, encryptChunk, decryptChunk,
  flow: () => new SendWindow(),
  sink: (size) => openMemorySink(size),
}

const mode = process.argv[2]
const scenarios = {}
if (mode === 'baseline') {
  Object.assign(scenarios, createScenarios(baselineImpl, undefined))
} else if (mode === 'current') {
  const mainOnly = createScenarios(currentImpl, undefined)
  const offloaded = createScenarios(currentImpl, spawnNodeWorker)
  scenarios['hash-file-main-64m'] = mainOnly['hash-file-64m']
  scenarios['hash-file-worker-64m'] = offloaded['hash-file-64m']
  scenarios['recv-main-64m'] = mainOnly['recv-64m']
  scenarios['recv-worker-64m'] = offloaded['recv-64m']
  scenarios['send-64m'] = mainOnly['send-64m']
  Object.assign(scenarios, createBackendScenarios())
} else {
  console.error('unknown mode ' + mode); process.exit(2)
}
await main(scenarios)
