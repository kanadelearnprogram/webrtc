// Repro: repeated worker-backed received-hash lifecycles, bounded by an internal watchdog.
import { createHash } from 'node:crypto'
import { createReceivedHashFast } from '../../src/client/crypto'
import { spawnNodeWorker } from './bench-common'
const MB = 1024 * 1024, BLOCK = 64 * 1024
const size = 64 * MB
const blockCount = size / BLOCK
const data = new Uint8Array(size)
for (let i = 0; i < size; i += 4096) data[i] = i & 255
const expected = createHash('sha256').update(data).digest('hex')
let phase = 'start'
const watchdog = setTimeout(() => { console.log('HANG at phase:', phase); process.exit(3) }, 60000)
watchdog.unref()
const t0 = Date.now()
for (let iter = 0; iter < 60; iter++) {
  phase = 'spawn iter ' + iter
  const hasher = await createReceivedHashFast(size, spawnNodeWorker)
  phase = 'feed iter ' + iter
  for (let index = 0; index < blockCount; index++) {
    const chunk = data.slice(index * BLOCK, (index + 1) * BLOCK).buffer
    await hasher.update(chunk, index * BLOCK)
  }
  phase = 'verify iter ' + iter
  const hex = await hasher.verify(expected)
  if (hex !== expected) throw new Error('digest mismatch')
  phase = 'dispose iter ' + iter
  hasher.dispose()
  if ((iter + 1) % 10 === 0) console.log('iter', iter + 1, 'elapsed', Date.now() - t0, 'ms')
}
clearTimeout(watchdog)
console.log('REPRO-OK total', Date.now() - t0, 'ms')
