// @ts-nocheck
// Shared bench helpers: mock DataChannel, timed loops, peak sampling, scenario builders.
import { Worker } from 'node:worker_threads'
import { sha256 } from '@noble/hashes/sha256'

export const MB = 1024 * 1024
export const BLOCK_BYTES = 64 * 1024
export const TAG_BYTES = 16
export const signal = new AbortController().signal
export const noop = () => {}
export const HR = () => Number(process.hrtime.bigint()) / 1e6

let peakRss = 0
let peakHeap = 0
export function samplePeak() {
  const m = process.memoryUsage()
  if (m.rss > peakRss) peakRss = m.rss
  if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
}
export const peak = () => ({ rss: peakRss, heap: peakHeap })
export function add(phases, key, ms) { if (phases) phases[key] = (phases[key] || 0) + ms }

export function randomBytes(size) {
  const bytes = new Uint8Array(size)
  let x = 0x9e3779b9 | 0
  for (let i = 0; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; bytes[i] = x & 255 }
  return bytes
}

export class MockChannel extends EventTarget {
  bufferedAmount = 0
  bufferedAmountLowThreshold = 256 * 1024
  readyState = 'open'
  sends = 0
  bytesSent = 0
  send(data) {
    this.sends++
    this.bytesSent += typeof data === 'string' ? data.length : data.byteLength
    this.bufferedAmount += typeof data === 'string' ? data.length : data.byteLength
  }
  drain() {
    const before = this.bufferedAmount
    this.bufferedAmount = 0
    if (before > this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'))
  }
}

// node:worker_threads adapter exposing the browser Worker subset used by src/client/crypto.ts.
export const r3workers = { created: 0, exited: 0, errored: 0, terminated: 0, messages: {} }
export function r3step(name) {
  globalThis.__r3step = name
  globalThis.__r3stepAt = Date.now()
  globalThis.__r3count = (globalThis.__r3count || 0) + 1
}
export function spawnNodeWorker() {
  try {
    const worker = new Worker(new URL('../node-hash-worker.mjs', import.meta.url))
    worker.unref()
    r3workers.created++
    worker.on('exit', () => { r3workers.exited++ })
    worker.on('error', (error) => { r3workers.errored++; console.error('[worker error]', error?.message || error) })
    worker.on('message', (message) => { const t = message?.t ?? 'unknown'; r3workers.messages[t] = (r3workers.messages[t] || 0) + 1 })
    return {
      postMessage(message, transfer) { worker.postMessage(message, transfer) },
      addEventListener(type, listener) {
        if (type === 'message') worker.on('message', (data) => listener({ data }))
        else worker.on('error', (error) => listener(error))
      },
      terminate() { r3workers.terminated++; void worker.terminate() },
    }
  } catch { return null }
}

export async function runLoop(iter, batch, durationMs, phases = null) {
  const wall0 = HR()
  const cpu0 = process.cpuUsage()
  const th0 = process.threadCpuUsage()
  let bytes = 0
  let ops = 0
  while (HR() - wall0 < durationMs) {
    for (let i = 0; i < batch; i++) { bytes += await iter(phases); ops++ }
    samplePeak()
  }
  const cpu = process.cpuUsage(cpu0)
  const thread = process.threadCpuUsage(th0)
  return {
    bytes, ops, wallMs: HR() - wall0,
    cpuMs: (cpu.user + cpu.system) / 1000,
    mainCpuMs: (thread.user + thread.system) / 1000,
  }
}

export function createScenarios(impl, spawn) {
  const scenarios = {}

  scenarios['hash-file-64m'] = {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blob = new Blob([randomBytes(size)])
      return { iter: async (p) => { const t = HR(); const hex = await impl.hashFile(blob, signal, noop, spawn); add(p, 'hashFile', HR() - t); if (hex.length !== 64) throw new Error('bad digest'); return size } }
    },
  }

  scenarios['recv-64m'] = {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blocks = size / BLOCK_BYTES
      const blob = new Blob([randomBytes(size)])
      const expected = await impl.hashFile(blob, signal, noop)
      const encKey = await impl.importKey(randomBytes(32), 'encrypt')
      const key = await impl.importKey(randomBytes(32), 'decrypt')
      const nonce = randomBytes(8)
      const cipher = []
      for (let index = 0; index < blocks; index++) {
        const data = await blob.slice(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES).arrayBuffer()
        cipher.push(await impl.encryptChunk(encKey, nonce, index, data))
      }
      const channel = new MockChannel()
      return {
        iter: async (p) => {
          r3step('create hasher')
          const hasher = await impl.createReceivedHashFast(size, spawn)
          const sink = impl.sink(size)
          try {
          for (let index = 0; index < blocks; index++) {
            r3step('decrypt block ' + index)
            let t = HR(); const plaintext = await impl.decryptChunk(key, nonce, index, cipher[index]); add(p, 'decryptChunk', HR() - t)
            r3step('hash.update block ' + index)
            t = HR(); await hasher.update(plaintext, index * BLOCK_BYTES); add(p, 'hash.update', HR() - t)
            r3step('sink.write block ' + index)
            t = HR(); await sink.write(plaintext); add(p, 'sink.write', HR() - t)
            channel.send(JSON.stringify({ type: 'ack', blocks: index + 1 }))
            if ((index & 127) === 0) samplePeak()
          }
          r3step('verify')
          let t = HR(); await hasher.verify(expected); add(p, 'verify', HR() - t)
          r3step('finish')
          await sink.finish()
          r3step('iter done')
          return size
          } finally {
            // Round-2 repro: this dispose() was missing, leaking one worker thread per iteration.
            hasher.dispose()
          }
        },
      }
    },
  }

  scenarios['send-64m'] = {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blocks = size / BLOCK_BYTES
      const blob = new Blob([randomBytes(size)])
      const key = await impl.importKey(randomBytes(32), 'encrypt')
      const nonce = randomBytes(8)
      const flow = impl.flow()
      const channel = new MockChannel()
      const messageLimit = 262144
      return {
        iter: async (p) => {
          for (let index = 0; index < blocks; index++) {
            const start = index * BLOCK_BYTES
            let t = HR(); const data = await blob.slice(start, start + BLOCK_BYTES).arrayBuffer(); add(p, 'slice+arrayBuffer', HR() - t)
            t = HR(); const enc = await impl.encryptChunk(key, nonce, index, data); add(p, 'encryptChunk', HR() - t)
            t = HR(); await flow.send(channel, enc, messageLimit, signal); add(p, 'flow.send', HR() - t)
            t = HR(); channel.drain(); flow.acknowledge(flow.sent); add(p, 'drain+ack', HR() - t)
            if ((index & 127) === 0) samplePeak()
          }
          return size
        },
      }
    },
  }

  return scenarios
}

export function createBackendScenarios() {
  const size = 8 * MB
  const data = randomBytes(size)
  const buffer = data.buffer
  return {
    'hash-native-8m': {
      batch: 4,
      async setup() {
        await crypto.subtle.digest('SHA-256', buffer)
        return { iter: async (p) => { const t = HR(); await crypto.subtle.digest('SHA-256', buffer); add(p, 'nativeDigest', HR() - t); return size } }
      },
    },
    'hash-noble-8m': {
      batch: 2,
      async setup() {
        { const h = sha256.create(); h.update(data); h.digest() }
        return { iter: async (p) => { const t = HR(); const h = sha256.create(); h.update(data); h.digest(); add(p, 'noble', HR() - t); return size } }
      },
    },
    'hash-wasm-8m': {
      batch: 2,
      async setup() {
        const { createSHA256 } = await import('hash-wasm')
        { const h = await createSHA256(); h.init(); h.update(data); h.digest('hex') }
        return { iter: async (p) => { const t = HR(); const h = await createSHA256(); h.init(); h.update(data); h.digest('hex'); add(p, 'hash-wasm', HR() - t); return size } }
      },
    },
  }
}

export async function main(scenarios) {
  const mode = process.argv[2]
  const name = process.argv[3]
  const scenario = scenarios[name]
  if (!scenario) { console.error('unknown scenario ' + name + ' in mode ' + mode); process.exit(2) }
  const warmup = Number(process.env.WARMUP_MS || 2000)
  const rep = Number(process.env.REP_MS || 8000)
  const repeats = Number(process.env.REPEATS || 3)
  const profile = process.env.PROFILE === '1'
  const startedAt = new Date().toISOString()
  const loadBefore = process.getLoadAvg ? process.getLoadAvg() : []
  const { iter } = await scenario.setup()
  if (process.env.R3_STALL) {
    globalThis.__r3step = 'warmup'
    globalThis.__r3stepAt = Date.now()
    setInterval(() => {
      const last = globalThis.__r3stepAt || Date.now()
      const idle = Date.now() - last
      if (idle < 5000) return
      const mem = process.memoryUsage()
      let handles = []
      try { handles = process._getActiveHandles().map((h) => h?.constructor?.name || String(h)) } catch {}
      console.error('R3-STALL ' + JSON.stringify({
        step: globalThis.__r3step, idleMs: idle, steps: globalThis.__r3count,
        workers: { ...r3workers, messages: { ...r3workers.messages } },
        mem: { rssMiB: Math.round(mem.rss / 1048576), heapMiB: +(mem.heapUsed / 1048576).toFixed(1), externalMiB: Math.round(mem.external / 1048576) },
        handles,
      }))
      process.exit(3)
    }, 500).unref()
  }
  await runLoop(iter, scenario.batch, warmup)
  const reps = []
  if (profile) reps.push(await runLoop(iter, scenario.batch, Number(process.env.PROFILE_MS || 6000)))
  else for (let r = 0; r < repeats; r++) reps.push(await runLoop(iter, scenario.batch, rep))
  const phases = {}
  if (!profile) await runLoop(iter, scenario.batch, 1500, phases)
  const explainMs = Object.values(phases).reduce((a, b) => a + b, 0)
  const explainBytes = reps[0] ? reps[0].bytes : 0
  console.log('R3-WORKERS ' + JSON.stringify(r3workers))
  console.log('RESULT ' + JSON.stringify({
    scenario: name, mode, reps, peak: peak(), phases: profile ? undefined : phases,
    phasesWallMs: profile ? undefined : 1500,
    node: process.version, startedAt, loadBefore,
    loadAfter: process.getLoadAvg ? process.getLoadAvg() : [],
  }))
}
