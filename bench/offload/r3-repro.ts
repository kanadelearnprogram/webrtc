// @ts-nocheck
// R3 deterministic repro of the round-2 recv-worker bench hang, with watchdog + lifecycle tracing.
// Env: SIZE_MIB (64), ITERS (0=until watchdog), MODE=full|nosync|nosink|nodecrypt|noverify|nullsink|nofinish, WATCHDOG_MS, TRACE.
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { createReceivedHashFast, importKey, encryptChunk, decryptChunk } from '../../src/client/crypto'
import { openMemorySink } from '../../src/client/storage'

const MB = 1024 * 1024, BLOCK = 64 * 1024
const SIZE = Number(process.env.SIZE_MIB || 64) * MB
const MODE = process.env.MODE || 'full'
const WATCHDOG_MS = Number(process.env.WATCHDOG_MS || 90000)

const stats = { workersCreated: 0, workersExited: 0, workersErrored: 0, terminated: 0, lastIter: 0, lastBlock: 0, lastPhase: 'init', lastPhaseAt: Date.now(), totalBlocks: 0 }
function phase(name) { stats.lastPhase = name; stats.lastPhaseAt = Date.now() }

function spawnInstrumented() {
  const worker = new Worker(new URL('../node-hash-worker.mjs', import.meta.url))
  worker.unref()
  stats.workersCreated++
  const counts = { mainPush: 0, push: 0, credit: 0, digest: 0, ready: 0, progress: 0, error: 0 }
  worker.on('exit', () => {
    stats.workersExited++
    if (process.env.TRACE) console.error('[worker exit] created=' + stats.workersCreated + ' exited=' + stats.workersExited + ' terminated=' + stats.terminated)
  })
  worker.on('error', (error) => { stats.workersErrored++; console.error('[worker error]', error?.message || error) })
  worker.on('message', (message) => { counts[message?.t] = (counts[message?.t] || 0) + 1 })
  return {
    postMessage(message, transfer) {
      if (message?.t === 'push') counts.mainPush++
      worker.postMessage(message, transfer)
    },
    addEventListener(type, listener) {
      if (type === 'message') worker.on('message', (data) => listener({ data }))
      else worker.on('error', (error) => listener(error))
    },
    terminate() { stats.terminated++; void worker.terminate() },
    counts,
  }
}

const watchdog = setTimeout(() => {
  const mem = process.memoryUsage()
  let handles = []
  try { handles = process._getActiveHandles().map((h) => h?.constructor?.name || String(h)) } catch {}
  let requests = []
  try { requests = process._getActiveRequests().map((h) => h?.constructor?.name || String(h)) } catch {}
  console.error('WATCHDOG-HANG ' + JSON.stringify({
    stats, idleSincePhaseMs: Date.now() - stats.lastPhaseAt,
    mem: { rssMiB: (mem.rss / MB).toFixed(0), heapMiB: (mem.heapUsed / MB).toFixed(1), externalMiB: (mem.external / MB).toFixed(0) },
    handles, requests,
  }))
  process.exit(3)
}, WATCHDOG_MS)
watchdog.unref()

async function main() {
  phase('prepare')
  const plain = new Uint8Array(SIZE)
  for (let i = 0; i < SIZE; i += 4096) plain[i] = i & 255
  const expected = createHash('sha256').update(plain).digest('hex')
  const encKey = await importKey(new Uint8Array(32).fill(7), 'encrypt')
  const key = await importKey(new Uint8Array(32).fill(7), 'decrypt')
  const nonce = new Uint8Array(8).fill(9)
  const blocks = SIZE / BLOCK
  const cipher = []
  for (let index = 0; index < blocks; index++) cipher.push(await encryptChunk(encKey, nonce, index, plain.slice(index * BLOCK, (index + 1) * BLOCK).buffer))
  console.log('prepared', JSON.stringify({ SIZE, blocks, MODE }))

  const limit = Number(process.env.ITERS || 0)
  let iter = 0
  const startedAt = Date.now()
  while (!limit || iter < limit) {
    iter++
    stats.lastIter = iter
    phase('spawn hasher iter ' + iter)
    const hasher = await createReceivedHashFast(SIZE, spawnInstrumented)
    const sink = MODE === 'nullsink' ? { write: async () => {}, finish: async () => ({ kind: 'file' }), abort: async () => {} } : openMemorySink(SIZE)
    phase('feed iter ' + iter)
    for (let index = 0; index < blocks; index++) {
      stats.lastBlock = index
      let plaintext
      if (MODE === 'nodecrypt') plaintext = plain.slice(index * BLOCK, (index + 1) * BLOCK).buffer
      else { phase('decrypt iter ' + iter + ' block ' + index); plaintext = await decryptChunk(key, nonce, index, cipher[index]) }
      phase('update iter ' + iter + ' block ' + index)
      await hasher.update(plaintext, index * BLOCK)
      if (MODE !== 'nosink') { phase('sink iter ' + iter + ' block ' + index); await sink.write(plaintext) }
      stats.totalBlocks++
    }
    if (MODE !== 'noverify') { phase('verify iter ' + iter); const hex = await hasher.verify(expected); if (hex !== expected) throw new Error('digest mismatch') }
    if (MODE !== 'nofinish') { phase('finish iter ' + iter); await sink.finish() }
    phase('dispose iter ' + iter); hasher.dispose()
    if (iter % 5 === 0) console.log('iter', iter, 'elapsed', Date.now() - startedAt, 'ms', JSON.stringify(stats))
  }
  clearTimeout(watchdog)
  console.log('REPRO-OK iterations=' + iter + ' totalBlocks=' + stats.totalBlocks + ' elapsedMs=' + (Date.now() - startedAt))
}
main().catch((error) => { console.error('REPRO-FAIL', error?.stack || error); process.exit(2) })
