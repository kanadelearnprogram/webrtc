// @ts-nocheck
// Digest-equality proof for the accelerated paths: native node:crypto SHA-256 vs
// (a) noble incremental (pristine HEAD logic), (b) hash-wasm in-process, (c) hash-wasm worker,
// for >8MiB and boundary sizes. Also proves createReceivedHashFast digests blocks correctly.
import { createHash } from 'node:crypto'
import { sha256 } from '@noble/hashes/sha256'
import { hashFile, createReceivedHashFast } from '../../src/client/crypto'
import { spawnNodeWorker, randomBytes, noop, BLOCK_BYTES } from './bench-common'

const signal = new AbortController().signal
const sizes = [8 * 1024 * 1024 + 1, 12 * 1024 * 1024 + 12345, 8 * 1024 * 1024]
const results = []
for (const size of sizes) {
  const bytes = randomBytes(size)
  const expected = createHash('sha256').update(bytes).digest('hex')
  const blob = new Blob([bytes])
  const noble = (() => { const h = sha256.create(); for (let o = 0; o < size; o += 1024 * 1024) h.update(bytes.subarray(o, Math.min(o + 1024 * 1024, size))); return Array.from(h.digest(), (b) => b.toString(16).padStart(2, '0')).join('') })()
  const wasmMain = await hashFile(blob, signal, noop)
  const wasmWorker = await hashFile(blob, signal, noop, spawnNodeWorker)
  const receivedMain = await createReceivedHashFast(size)
  const receivedWorker = await createReceivedHashFast(size, spawnNodeWorker)
  const mainDigests = []
  const workerDigests = []
  for (let offset = 0; offset < size; offset += BLOCK_BYTES) {
    const chunk = bytes.slice(offset, Math.min(offset + BLOCK_BYTES, size)).buffer
    await receivedMain.update(chunk, offset)
    await receivedWorker.update(chunk, offset)
  }
  const receivedMainHex = await receivedMain.verify(expected)
  const receivedWorkerHex = await receivedWorker.verify(expected)
  receivedMain.dispose(); receivedWorker.dispose()
  results.push({
    size, expected,
    nobleEqual: noble === expected,
    wasmMainEqual: wasmMain === expected,
    wasmWorkerEqual: wasmWorker === expected,
    receivedMainEqual: receivedMainHex === expected,
    receivedWorkerEqual: receivedWorkerHex === expected,
    allEqual: noble === expected && wasmMain === expected && wasmWorker === expected
      && receivedMainHex === expected && receivedWorkerHex === expected,
  })
}
console.log(JSON.stringify(results, null, 2))
if (!results.every((r) => r.allEqual)) process.exit(1)
console.log('DIGEST-EQUALITY OK')
