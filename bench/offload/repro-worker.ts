// Repro: repeated worker-backed received-hash lifecycles, bounded by timeout.
import { createReceivedHashFast } from '../src/client/crypto.js'
import { spawnNodeWorker } from './bench-common.js'
const MB = 1024 * 1024, BLOCK = 64 * 1024
const size = 64 * MB
const blockCount = size / BLOCK
const data = new Uint8Array(size)
for (let i = 0; i < size; i += 4096) data[i] = i & 255
const expected = 'f'.repeat(64)
const t0 = Date.now()
for (let iter = 0; iter < 60; iter++) {
  const hasher = await createReceivedHashFast(size, spawnNodeWorker)
  for (let index = 0; index < blockCount; index++) {
    const chunk = data.slice(index * BLOCK, (index + 1) * BLOCK).buffer
    await hasher.update(chunk, index * BLOCK)
  }
  try { await hasher.verify(expected) } catch { /* expected mismatch is fine; digest completed */ }
  hasher.dispose()
  if ((iter + 1) % 5 === 0) console.log('iter', iter + 1, 'elapsed', Date.now() - t0, 'ms')
}
console.log('REPRO-OK')
