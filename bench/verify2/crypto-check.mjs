
// Independent ④ / client-data-plane check: SHA-256 throughput + memory (8MiB cap), worker copy overhead.
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'

const MB = 1024 * 1024
const OUT = process.argv[2] || 'bench/verify2/results/crypto-check.json'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
function mem() { const m = process.memoryUsage(); return { rss: m.rss, heapTotal: m.heapTotal, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers, maxRSS: process.resourceUsage().maxRSS * 1024 } }
function resetPeak() {}
async function benchNative(sha, size) {
  const buf = new Uint8Array(size); buf.fill(7)
  await sha(buf) // warmup
  const times = []
  for (let i = 0; i < 5; i++) { const t = process.hrtime.bigint(); await sha(buf); times.push(Number(process.hrtime.bigint() - t) / 1e6) }
  const ms = med(times)
  return { scenario: 'native-digest', sizeMiB: size / MB, mbps: size / MB / (ms / 1000), cpuMsPerMiB: ms / (size / MB) }
}
const cryptoMod = await import(pathToFileURL('bench/verify2/build/crypto-baseline.mjs').href)
const { hashFile, createReceivedHash } = cryptoMod
const expensive = createHash('sha256')
void expensive

function makeBlob(size) {
  const chunk = new Uint8Array(MB); chunk.fill(3)
  const parts = []
  for (let i = 0; i < size / MB; i++) parts.push(chunk.slice())
  return new Blob(parts)
}
async function benchHashFile(blob, label) {
  const before = mem(); const t = process.hrtime.bigint()
  const digest = await hashFile(blob, new AbortController().signal, () => {})
  const ms = Number(process.hrtime.bigint() - t) / 1e6
  const after = mem()
  return { scenario: label, sizeMiB: blob.size / MB, mbps: blob.size / MB / (ms / 1000), cpuMsPerMiB: ms / (blob.size / MB), digest, peakHeapGrowth: after.heapUsed - before.heapUsed, arrayBuffersDelta: after.arrayBuffers - before.arrayBuffers, rate: (blob.size / MB) / (ms / 1000) }
}
function clear() { try { global.gc && global.gc() } catch {} }

const out = { startedAt: new Date().toISOString(), node: process.version, sections: {} }
out.sections.native = []
for (const size of [1, 4, 8]) out.sections.native.push(await benchNative((b) => crypto.subtle.digest('SHA-256', b), size * MB))

clear()
const blob4 = makeBlob(4)
const blob8 = makeBlob(8)
const blob64 = makeBlob(64)
const blob100 = makeBlob(100)
await sleep(100); clear(); const baseMem = mem()
out.sections.hashFile = []
out.sections.hashFile.push(await benchHashFile(blob4, 'file-4MiB-native'))
await sleep(200); clear()
out.sections.hashFile.push(await benchHashFile(blob8, 'file-8MiB-native'))
await sleep(200); clear()
const preIncremental = mem()
out.sections.incremental = []
const inc64 = await benchHashFile(blob64, 'file-64MiB-noble-incremental')
out.sections.incremental.push(inc64)
out.sections.incremental.push({ note: 'baseline mem before 64MiB incremental', rss: preIncremental.rss, heapUsed: preIncremental.heapUsed, external: preIncremental.external })

// received-hash path (8MiB cap): small vs large
clear(); const small8 = createReceivedHash(8 * MB)
const rb = mem(); const rt = process.hrtime.bigint()
const chunk = new Uint8Array(MB).fill(9)
for (let i = 0; i < 8; i++) small8.update(chunk.buffer.slice(0), i * MB)
await small8.verify('0'.repeat(64)).catch(() => {})
const smallMs = Number(process.hrtime.bigint() - rt) / 1e6
out.sections.receivedHash = { smallCap8MiB: { allocBytes: 8 * MB, ms: smallMs, heapDelta: mem().heapUsed - rb.heapUsed, arrayBuffersDelta: mem().arrayBuffers - rb.arrayBuffers } }
clear(); const large = createReceivedHash(64 * MB)
const lb = mem(); const lt = process.hrtime.bigint()
for (let i = 0; i < 64; i++) large.update(chunk.buffer.slice(0), i)
void large.verify('0'.repeat(64)).catch(() => {})
out.sections.receivedHash.large64MiBIncremental = { ms: Number(process.hrtime.bigint() - lt) / 1e6, heapDelta: mem().heapUsed - lb.heapUsed, arrayBuffersDelta: mem().arrayBuffers - lb.arrayBuffers }

// Worker copy vs transfer overhead (proxy for browser structured-clone semantics)
const workerSrc = `
const { parentPort } = require('node:worker_threads')
const { createHash } = require('node:crypto')
parentPort.on('message', (msg) => {
  const h = createHash('sha256').update(new Uint8Array(msg.buf))
  parentPort.postMessage(h.digest().length)
})
`
const worker = new Worker(workerSrc, { eval: true })
const ack = () => new Promise((res) => worker.once('message', res))
async function workerCopyTest(transfer, count) {
  const chunkBytes = new Uint8Array(MB); chunkBytes.fill(5)
  clear(); const before = mem(); const t = process.hrtime.bigint()
  for (let i = 0; i < count; i++) {
    if (transfer) { const copy = chunkBytes.buffer.slice(0); worker.postMessage({ buf: copy }, [copy]) }
    else { const copy = chunkBytes.buffer.slice(0); worker.postMessage({ buf: copy }) }
    await ack()
  }
  const ms = Number(process.hrtime.bigint() - t) / 1e6
  return { mode: transfer ? 'transfer-64x1MiB' : 'copy-64x1MiB', totalMiB: count, ms, mbps: count / (ms / 1000), peakHeapGrowth: mem().heapUsed - before.heapUsed, arrayBuffersDelta: mem().arrayBuffers - before.arrayBuffers, maxRSSDelta: mem().maxRSS - before.maxRSS }
}
out.sections.worker = []
out.sections.worker.push(await workerCopyTest(false, 64))
await sleep(100); clear()
out.sections.worker.push(await workerCopyTest(true, 64))
await worker.terminate()
out.sections.final = mem()

// ---- append: current (offload ④) digest equality + throughput ----
const curMod = await import(pathToFileURL('bench/verify2/build/crypto-current.mjs').href)
const extra = { digestEquality: {}, throughput: {}, receive: {} }
const blob9 = makeBlob(9)
clear(); await sleep(100)
const dBase = await hashFile(blob9, new AbortController().signal, () => {})
const tCur = process.hrtime.bigint()
const dCur = await curMod.hashFile(blob9, new AbortController().signal, () => {})
const msCur = Number(process.hrtime.bigint() - tCur) / 1e6
extra.digestEquality.hashFile9MiB = { equal: dBase === dCur, baseline: dBase, current: dCur, currentMBps: 9 / (msCur / 1000) }
clear(); await sleep(100)
// baseline noble throughput on 64MiB again for same-run comparison
const tB = process.hrtime.bigint(); const d64B = await hashFile(blob64, new AbortController().signal, () => {}); const msB = Number(process.hrtime.bigint() - tB) / 1e6
clear(); await sleep(100)
const tC = process.hrtime.bigint(); const d64C = await curMod.hashFile(blob64, new AbortController().signal, () => {}); const msC = Number(process.hrtime.bigint() - tC) / 1e6
extra.throughput.hashFile64MiB = {
  baselineMBps: +(64 / (msB / 1000)).toFixed(1), currentMBps: +(64 / (msC / 1000)).toFixed(1), speedup: +(msB / msC).toFixed(2),
  digestEqual: d64B === d64C,
}
extra.cpuMsPerMiB = { baseline: +(msB / 64).toFixed(3), current: +(msC / 64).toFixed(3) }
// receive path digest equality: same ciphertext blocks fed to baseline and current fast hasher
async function feed(makeHasher) {
  const h = await makeHasher(64 * MB)
  const chunk = new Uint8Array(MB).fill(11)
  return (async () => {
    for (let i = 0; i < 64; i++) await h.update(chunk.buffer.slice(0), i * MB)
    return h.verify('0'.repeat(64)).catch(() => 'mismatch-as-expected')
  })()
}
const recvBase = await feed((n) => createReceivedHash(n))
const recvCur = await feed((n) => curMod.createReceivedHashFast(n))
extra.receive.digestEqual = recvBase === recvCur
extra.receive.small8MiBEqual = await (async () => {
  const a = createReceivedHash(8 * MB), b = await curMod.createReceivedHashFast(8 * MB)
  const chunk = new Uint8Array(MB).fill(13)
  for (let i = 0; i < 8; i++) { a.update(chunk.buffer.slice(0), i * MB); await b.update(chunk.buffer.slice(0), i * MB) }
  const ra = await a.verify('0'.repeat(64)).catch((e) => 'err:' + e.message)
  const rb = await b.verify('0'.repeat(64)).catch((e) => 'err:' + e.message)
  return { equal: ra === rb, value: ra }
})()
out.sections.current = extra
writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log('DONE2 ' + OUT)

process.exit(0)