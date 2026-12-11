// Quick decision probe: noble vs hash-wasm vs native subtle. Not a report artifact.
import { sha256 } from '@noble/hashes/sha256'
import { createSHA256 } from 'hash-wasm'
import { randomBytes, createHash } from 'node:crypto'
const MB = 1024 * 1024, SIZE = 64 * MB
const data = randomBytes(SIZE)
const t = () => Number(process.hrtime.bigint()) / 1e6
async function run(label, fn, bytes = SIZE) {
  const t0 = t(); await fn(); const ms = t() - t0
  console.log(label.padEnd(22), (bytes / MB / (ms / 1000)).toFixed(1) + ' MB/s', (ms / bytes * MB).toFixed(3) + ' ms/MiB')
}
// warmup
{ const h = sha256.create(); h.update(data.subarray(0, 8 * MB)); h.digest() }
{ const h = await createSHA256(); h.init(); h.update(data.subarray(0, 8 * MB)); h.digest('hex') }
for (let r = 0; r < 2; r++) {
  await run('noble-64m', () => { const h = sha256.create(); for (let o = 0; o < SIZE; o += MB) h.update(data.subarray(o, o + MB)); return h.digest() })
  await run('hash-wasm-64m', async () => { const h = await createSHA256(); h.init(); for (let o = 0; o < SIZE; o += MB) h.update(data.subarray(o, o + MB)); return h.digest('hex') })
}
await run('node-crypto-64m', () => createHash('sha256').update(data).digest())
// 8 MiB slice comparisons
const d8 = data.subarray(0, 8 * MB)
await run('native-subtle-8m', () => crypto.subtle.digest('SHA-256', d8), 8 * MB)
await run('noble-8m', () => { const h = sha256.create(); h.update(d8); h.digest() }, 8 * MB)
await run('hash-wasm-8m', async () => { const h = await createSHA256(); h.init(); h.update(d8); h.digest('hex') }, 8 * MB)
