
// Focused independent ④ check: digest equality + in-process throughput (hash-wasm path) + 8MiB cap.
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const MB = 1024 * 1024
const base = await import(pathToFileURL('bench/verify2/build/crypto-baseline.mjs').href)
const cur = await import(pathToFileURL('bench/verify2/build/crypto-current.mjs').href)
function blobOf(mib) { const chunk = new Uint8Array(MB); chunk.fill(7); const parts = []; for (let i = 0; i < mib; i++) parts.push(chunk.slice()); return new Blob(parts) }
const ref = (blob) => new Promise((res) => blob.arrayBuffer().then((b) => res(createHash('sha256').update(new Uint8Array(b)).digest('hex'))))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
async function timed(fn) { const t = process.hrtime.bigint(); const v = await fn(); return { v, ms: Number(process.hrtime.bigint() - t) / 1e6 } }
const out = { node: process.version, load: (await import('node:os')).loadavg(), sizes: {} }
for (const mib of [9, 64]) {
  const blob = blobOf(mib)
  const expected = await ref(blob)
  const b = [], c = []
  for (let i = 0; i < 3; i++) { b.push((await timed(() => base.hashFile(blob, new AbortController().signal, () => {}))).ms); await sleep(50); c.push((await timed(() => cur.hashFile(blob, new AbortController().signal, () => {}))).ms); await sleep(50) }
  const dBase = await base.hashFile(blob, new AbortController().signal, () => {})
  const dCur = await cur.hashFile(blob, new AbortController().signal, () => {})
  out.sizes[mib + 'MiB'] = {
    digestMatchesReference: dBase === expected && dCur === expected,
    baselineNobleMBps: +(mib / (med(b) / 1000)).toFixed(1), currentWasmMBps: +(mib / (med(c) / 1000)).toFixed(1),
    speedup: +(med(b) / med(c)).toFixed(2), baselineMs: +med(b).toFixed(1), currentMs: +med(c).toFixed(1),
  }
}
// 8MiB cap: <= 8MiB uses native subtle (single arrayBuffer alloc), > 8MiB streams
const small = blobOf(8), big = blobOf(9)
const mem = () => process.memoryUsage()
const before = mem(); const dSmall = await cur.hashFile(small, new AbortController().signal, () => {}); const smallDelta = { arrayBuffers: mem().arrayBuffers - before.arrayBuffers }
const beforeBig = mem(); const dBig = await cur.hashFile(big, new AbortController().signal, () => {}); const bigDelta = { arrayBuffers: mem().arrayBuffers - beforeBig.arrayBuffers }
out.cap = { small8MiBArrayBuffersDelta: smallDelta.arrayBuffers, big9MiBArrayBuffersDelta: bigDelta.arrayBuffers, smallDigestOk: dSmall === await ref(small), bigDigestOk: dBig === await ref(big) }
// receive path (in-process): baseline noble vs current wasm stream, digest equality + MB/s
function feedSync(hasher, mib) { const chunk = new Uint8Array(MB).fill(11); for (let i = 0; i < mib; i++) hasher.update(chunk.buffer.slice(0), i * MB); return hasher }
const rBase = feedSync(base.createReceivedHash(64 * MB), 64)
const tRb = process.hrtime.bigint(); const rbHex = await rBase.verify('0'.repeat(64)).catch(() => null); const rbMs = Number(process.hrtime.bigint() - tRb) / 1e6
const rCur = await cur.createReceivedHashFast(64 * MB)
for (let i = 0; i < 64; i++) await rCur.update(new Uint8Array(MB).fill(11).buffer, i * MB)
const tRc = process.hrtime.bigint(); const rcHex = await rCur.verify('0'.repeat(64)).catch(() => null); const rcMs = Number(process.hrtime.bigint() - tRc) / 1e6
out.receive = { baselineMBps: +(64 / (rbMs / 1000)).toFixed(1), currentWasmMBps: +(64 / (rcMs / 1000)).toFixed(1), digestEqual: rbHex === rcHex }
writeFileSync('bench/verify2/results/crypto-independent.json', JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 1))
