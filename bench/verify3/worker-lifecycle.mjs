// R3-A independent worker-lifecycle verification: digest equality + lifecycle stalls/leaks.
// Runs against any target root (round-2 base HEAD or the merged r3 fix) by bundling its
// src/client/crypto.ts. Each dangerous case is bounded by a timeout so a hang is a FAIL, not a hang.
// usage: node bench/verify3/worker-lifecycle.mjs --root <dir> --label <name> [--iters 12] [--out path]
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { esbuild, sleep, summarize, writeJson } from './lib/util.mjs'

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const ROOT = resolve(opt('root', process.cwd()))
const LABEL = opt('label', 'target')
const ITERS = Number(opt('iters', '12'))
const OUT = opt('out', 'bench/verify3/results/worker-lifecycle-' + LABEL + '.json')
const MB = 1024 * 1024
const BLOCK = 64 * 1024
const results = { label: LABEL, root: ROOT, node: process.version, load: (await import('node:os')).loadavg(), tests: {}, pass: false, failures: [] }
const fail = (name, detail) => { results.tests[name] = { pass: false, ...detail }; results.failures.push({ name, detail }) }
const pass = (name, detail) => { results.tests[name] = { pass: true, ...detail } }

// ---- build target crypto + worker shim into our own scope (no writes to the target worktree) ----
mkdirSync('bench/verify3/build', { recursive: true })
esbuild([
  'bench/verify3/worker-entry.ts', '--bundle', '--format=esm', '--platform=node',
  '--alias:app:crypto=' + resolve(ROOT, 'src/client/crypto.ts'),
  '--outfile=bench/verify3/build/worker-entry.mjs', '--log-level=warning',
], process.cwd())
copyFileSync(resolve(ROOT, 'bench/offload/node-hash-worker.mjs'), 'bench/verify3/build/node-hash-worker.mjs')
const mod = await import(pathToFileURL(resolve('bench/verify3/build/worker-entry.mjs')).href)
const { hashFile, createReceivedHashFast, spawnNodeWorker, workerStats } = mod

function blobOfPlain(plain) {
  const parts = []
  for (let offset = 0; offset < plain.byteLength; offset += MB) parts.push(plain.slice(offset, Math.min(offset + MB, plain.byteLength)))
  return new Blob(parts)
}
function blobOf(size) {
  const chunk = new Uint8Array(MB); chunk.fill(7); const parts = []
  for (let i = 0; i < Math.ceil(size / MB); i++) parts.push(chunk.slice(0, Math.min(MB, size - i * MB)))
  return new Blob(parts)
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function feed(hasher, plain) {
  for (let offset = 0; offset < plain.byteLength; offset += BLOCK) {
    await hasher.update(plain.slice(offset, Math.min(offset + BLOCK, plain.byteLength)).buffer, offset)
  }
}
const raced = (promise, ms) => Promise.race([
  promise.then((value) => ({ value, timedOut: false }), (error) => ({ error, timedOut: false })),
  sleep(ms).then(() => ({ timedOut: true })),
])

// fake worker for lifecycle edge cases (protocol-identical, backed by node:crypto)
function fakeWorker({ withholdCredits = false, errorOnPush = -1 } = {}) {
  const messageListeners = [], errorListeners = []
  const hash = createHash('sha256')
  let pushes = 0, terminals = 0, alive = true
  const emit = (message) => messageListeners.forEach((listener) => listener({ data: message }))
  const handle = {
    postMessage(message) {
      if (!alive) return
      if (message.t === 'init') queueMicrotask(() => emit({ t: 'ready', wasm: true }))
      else if (message.t === 'push') {
        pushes++
        if (pushes === errorOnPush) { alive = false; setTimeout(() => errorListeners.forEach((listener) => listener(new Error('worker died'))), 5); return }
        hash.update(new Uint8Array(message.buffer))
        if (!withholdCredits) queueMicrotask(() => emit({ t: 'credit', buffer: message.buffer, bytes: message.bytes }))
      } else if (message.t === 'finish') queueMicrotask(() => emit({ t: 'digest', hex: hash.digest('hex') }))
    },
    addEventListener(type, listener) { (type === 'message' ? messageListeners : errorListeners).push(listener) },
    terminate() { terminals++; alive = false },
  }
  return { handle, get terminated() { return terminals } }
}

const plain9 = new Uint8Array(9 * MB + 12345)
for (let i = 0; i < plain9.length; i += 4096) plain9[i] = i & 255
const expected9 = sha256(plain9)

// T1: main-thread path digests (hashFile native/incremental + received stream) equal node:crypto
{
  const t0 = performance.now()
  const fileDigest = await hashFile(blobOfPlain(plain9), new AbortController().signal, () => {})
  const streamHasher = await createReceivedHashFast(plain9.byteLength)
  await feed(streamHasher, plain9)
  const streamDigest = await streamHasher.verify(expected9)
  streamHasher.dispose()
  const detail = { fileDigestEqual: fileDigest === expected9, streamDigestEqual: streamDigest === expected9, ms: +(performance.now() - t0).toFixed(1) }
  ;(detail.fileDigestEqual && detail.streamDigestEqual) ? pass('main-path-digest', detail) : fail('main-path-digest', detail)
}

// T2: worker path digests (hashFile + received stream) equal node:crypto
{
  const t0 = performance.now()
  const fileDigest = await hashFile(blobOfPlain(plain9), new AbortController().signal, () => {}, spawnNodeWorker)
  const hasher = await createReceivedHashFast(plain9.byteLength, spawnNodeWorker)
  await feed(hasher, plain9)
  const digest = await hasher.verify(expected9)
  hasher.dispose()
  await sleep(300)
  const detail = { fileDigestEqual: fileDigest === expected9, streamDigestEqual: digest === expected9, ms: +(performance.now() - t0).toFixed(1), liveWorkersAfter: workerStats().liveWorkers }
  ;(detail.fileDigestEqual && detail.streamDigestEqual) ? pass('worker-path-digest', detail) : fail('worker-path-digest', detail)
}

// T3: verify() must release the worker even if the caller forgets dispose() (pre-fix leaks one thread per transfer)
{
  const rounds = Math.max(6, Math.min(ITERS, 10))
  const plain3 = plain9
  const expected3 = expected9
  let created = 0, terminated = 0, settled = 0, crash = null
  const countingSpawn = () => {
    created++
    try {
      const inner = spawnNodeWorker()
      return {
        postMessage: (message, transfer) => inner.postMessage(message, transfer),
        addEventListener: (type, listener) => inner.addEventListener(type, listener),
        terminate: () => { terminated++; inner.terminate() },
      }
    } catch (error) { crash = error; return null }
  }
  for (let i = 0; i < rounds; i++) {
    const hasher = await createReceivedHashFast(plain3.byteLength, countingSpawn)
    await feed(hasher, plain3)
    const got = await hasher.verify(expected3)
    if (got === expected3) settled++
    // deliberately no dispose() — the fix must release the worker from verify()
  }
  await sleep(500)
  const leaked = created - terminated
  const detail = { rounds, created, terminated, leaked, settled, spawnCrashed: crash ? String(crash) : null,
    liveWorkersAfter: workerStats().liveWorkers }
  if (settled === rounds && leaked <= 1) pass('verify-releases-worker-no-dispose', detail)
  else fail('verify-releases-worker-no-dispose', detail)
}

// T4: worker failure under backpressure must reject the awaited update (pre-fix: promise never settles)
{
  const fake = fakeWorker({ withholdCredits: true, errorOnPush: 65 })
  const hasher = await createReceivedHashFast(9 * MB, () => fake.handle)
  let outcome
  try {
    for (let offset = 0; offset < 64 * BLOCK; offset += BLOCK) await hasher.update(plain9.slice(offset, offset + BLOCK).buffer, offset)
    const blocked = Promise.resolve(hasher.update(plain9.slice(64 * BLOCK, 65 * BLOCK).buffer, 64 * BLOCK))
    const racedResult = await raced(blocked, 1500)
    outcome = racedResult.timedOut ? 'timeout' : (racedResult.error ? 'rejected' : 'resolved')
  } catch (error) {
    outcome = 'rejected'
  }
  try { hasher.dispose() } catch {}
  outcome === 'rejected' ? pass('worker-failure-rejects-backpressure', { outcome }) : fail('worker-failure-rejects-backpressure', { outcome })
}

// T5: repeated real-worker lifecycle: digest equal every round and no thread leak
{
  const rounds = ITERS
  const timings = []
  let ok = 0
  const t0 = performance.now()
  for (let i = 0; i < rounds; i++) {
    const tIter = performance.now()
    const hasher = await createReceivedHashFast(plain9.byteLength, spawnNodeWorker)
    await feed(hasher, plain9)
    const got = await hasher.verify(expected9)
    hasher.dispose()
    if (got === expected9) ok++
    timings.push(performance.now() - tIter)
  }
  await sleep(500)
  const detail = { rounds, digestOk: ok, liveWorkersAfter: workerStats().liveWorkers, totalMs: +(performance.now() - t0).toFixed(1), iter: summarize(timings) }
  ;(ok === rounds && detail.liveWorkersAfter <= 1) ? pass('repeat-worker-lifecycle', detail) : fail('repeat-worker-lifecycle', detail)
}

// T6: abort mid-flight must settle promptly (no stuck worker/promise)
{
  const ac = new AbortController()
  const file = blobOf(24 * MB)
  let created = 0, terminated = 0
  const trackingSpawn = () => {
    created++
    const inner = spawnNodeWorker()
    return {
      postMessage: (message, transfer) => inner.postMessage(message, transfer),
      addEventListener: (type, listener) => inner.addEventListener(type, listener),
      terminate: () => { terminated++; inner.terminate() },
    }
  }
  const pending = hashFile(file, ac.signal, () => {}, trackingSpawn)
  setTimeout(() => ac.abort(new Error('verifier-abort')), 25)
  const result = await raced(pending, 3000)
  await sleep(500)
  const detail = { timedOut: result.timedOut, rejected: !!result.error, created, terminated, leaked: created - terminated }
  ;(!result.timedOut && detail.leaked <= 1) ? pass('abort-midflight-settles', detail) : fail('abort-midflight-settles', detail)
}

// T7: spawn failure falls back to main-thread digest
{
  const throwingSpawn = () => { throw new Error('spawn unavailable') }
  const digest = await hashFile(blobOfPlain(plain9), new AbortController().signal, () => {}, throwingSpawn)
  const detail = { equal: digest === expected9 }
  detail.equal ? pass('spawn-failure-fallback', detail) : fail('spawn-failure-fallback', detail)
}

results.pass = results.failures.length === 0
results.loadAfter = (await import('node:os')).loadavg()
writeJson(OUT, results)
console.log(JSON.stringify({ label: LABEL, pass: results.pass, tests: Object.fromEntries(Object.entries(results.tests).map(([k, v]) => [k, v.pass])), failures: results.failures, out: OUT }, null, 1))
process.exit(results.pass ? 0 : 1)