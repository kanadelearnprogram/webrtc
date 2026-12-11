// @ts-nocheck
// Data-plane CPU microbench: hashes, AES-GCM chunks, send/recv application-layer pipeline.
// Run a single scenario in its own Node child process; orchestrated by run.mjs.
import { sha256 } from '@noble/hashes/sha256'
import { importKey, encryptChunk, decryptChunk, hashFile, createReceivedHash, toHex, deriveIv } from '../../src/client/crypto'
import { SendWindow } from '../../src/client/flow'
import { openMemorySink } from '../../src/client/storage'
import { BLOCK_BYTES, TAG_BYTES } from '../../src/shared/protocol'

const WARMUP_MS = Number(process.env.WARMUP_MS || 2000)
const REP_MS = Number(process.env.REP_MS || 8000)
const REPEATS = Number(process.env.REPEATS || 3)
const MB = 1024 * 1024
const hrtime = () => Number(process.hrtime.bigint()) / 1e6
const signal = new AbortController().signal
const noop = () => {}

function randomBytes(size) {
  const b = new Uint8Array(size)
  let x = 0x9e3779b9 | 0
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    b[i] = x & 255
  }
  return b
}
function add(p, k, ms) { if (p) p[k] = (p[k] || 0) + ms }

class MockChannel extends EventTarget {
  bufferedAmount = 0
  bufferedAmountLowThreshold = 256 * 1024
  readyState = 'open'
  sends = 0
  bytesSent = 0
  send(data) {
    this.sends++
    if (typeof data === 'string') this.bytesSent += data.length
    else this.bytesSent += data.byteLength
    this.bufferedAmount += typeof data === 'string' ? data.length : data.byteLength
  }
  drain() {
    const before = this.bufferedAmount
    this.bufferedAmount = 0
    if (before > this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'))
  }
}

let peakRss = 0
let peakHeap = 0
function samplePeak() {
  const m = process.memoryUsage()
  if (m.rss > peakRss) peakRss = m.rss
  if (m.heapUsed > peakHeap) peakHeap = m.heapUsed
}

async function runLoop(iter, batch, durationMs, phases) {
  const wall0 = hrtime()
  const cpu0 = process.cpuUsage()
  let bytes = 0
  let ops = 0
  while (hrtime() - wall0 < durationMs) {
    for (let i = 0; i < batch; i++) { bytes += await iter(phases) ; ops++ }
    samplePeak()
  }
  const cpu = process.cpuUsage(cpu0)
  return { bytes, ops, wallMs: hrtime() - wall0, cpuMs: (cpu.user + cpu.system) / 1000 }
}

const scenarios = {
  'hash-native-1m': {
    batch: 8,
    async setup() {
      const blob = new Blob([randomBytes(MB)])
      const iter = async (p) => {
        const t = hrtime(); await hashFile(blob, signal, noop); add(p, 'hashFile', hrtime() - t); return MB
      }
      const explain = async (p) => {
        let t = hrtime(); const buf = await blob.arrayBuffer(); add(p, 'read.arrayBuffer', hrtime() - t)
        t = hrtime(); const digest = await crypto.subtle.digest('SHA-256', buf); add(p, 'subtle.digest', hrtime() - t)
        t = hrtime(); toHex(new Uint8Array(digest)); add(p, 'toHex', hrtime() - t)
        return MB
      }
      return { iter, explain }
    },
  },
  'hash-noble-64m': {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blob = new Blob([randomBytes(size)])
      const iter = async (p) => {
        const t = hrtime(); await hashFile(blob, signal, noop); add(p, 'hashFile', hrtime() - t); return size
      }
      const explain = async (p) => {
        const hash = sha256.create()
        for (let start = 0; start < size; start += MB) {
          let t = hrtime()
          const buf = await blob.slice(start, Math.min(start + MB, size)).arrayBuffer()
          add(p, 'slice.arrayBuffer', hrtime() - t)
          t = hrtime(); hash.update(new Uint8Array(buf)); add(p, 'noble.update', hrtime() - t)
        }
        let t = hrtime(); toHex(hash.digest()); add(p, 'digest+toHex', hrtime() - t)
        hash.destroy()
        return size
      }
      return { iter, explain }
    },
  },
  'aes-enc': {
    batch: 64,
    async setup() {
      const key = await importKey(randomBytes(32), 'encrypt')
      const nonce = randomBytes(8)
      const plain = randomBytes(BLOCK_BYTES).buffer
      const ciphers = []
      for (let i = 0; i < 64; i++) ciphers.push(await encryptChunk(encKey, nonce, i, plain))
      let counter = 0
      const iter = async (p) => {
        const idx = counter++ & 63
        const t = hrtime(); await encryptChunk(key, nonce, idx, plain); add(p, 'encryptChunk', hrtime() - t)
        return BLOCK_BYTES
      }
      const explain = async (p) => {
        const idx = counter++ & 63
        let t = hrtime(); const iv = deriveIv(nonce, idx); add(p, 'deriveIv', hrtime() - t)
        t = hrtime(); await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8 }, key, plain); add(p, 'subtle.encrypt', hrtime() - t)
        return BLOCK_BYTES
      }
      return { iter, explain }
    },
  },
  'aes-dec': {
    batch: 64,
    async setup() {
      const encKey = await importKey(randomBytes(32), 'encrypt')
      const key = await importKey(randomBytes(32), 'decrypt')
      const nonce = randomBytes(8)
      const plain = randomBytes(BLOCK_BYTES).buffer
      const ciphers = []
      for (let i = 0; i < 64; i++) ciphers.push(await encryptChunk(encKey, nonce, i, plain))
      let counter = 0
      const iter = async (p) => {
        const idx = counter++ & 63
        const t = hrtime(); await decryptChunk(key, nonce, idx, ciphers[idx]); add(p, 'decryptChunk', hrtime() - t)
        return BLOCK_BYTES
      }
      const explain = async (p) => {
        const idx = counter++ & 63
        let t = hrtime(); const iv = deriveIv(nonce, idx); add(p, 'deriveIv', hrtime() - t)
        t = hrtime(); await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8 }, key, ciphers[idx]); add(p, 'subtle.decrypt', hrtime() - t)
        return BLOCK_BYTES
      }
      return { iter, explain }
    },
  },
  'send-pipeline': {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blocks = size / BLOCK_BYTES
      const blob = new Blob([randomBytes(size)])
      const key = await importKey(randomBytes(32), 'encrypt')
      const nonce = randomBytes(8)
      const flow = new SendWindow()
      const channel = new MockChannel()
      const messageLimit = 262144
      const iter = async (p) => {
        for (let index = 0; index < blocks; index++) {
          const start = index * BLOCK_BYTES
          let t = hrtime()
          const data = await blob.slice(start, start + BLOCK_BYTES).arrayBuffer()
          add(p, 'slice+arrayBuffer', hrtime() - t)
          t = hrtime(); const enc = await encryptChunk(key, nonce, index, data); add(p, 'encryptChunk', hrtime() - t)
          t = hrtime(); await flow.send(channel, enc, messageLimit, signal); add(p, 'flow.send', hrtime() - t)
          t = hrtime(); channel.drain(); flow.acknowledge(flow.sent); add(p, 'drain+ack', hrtime() - t)
          if ((index & 127) === 0) samplePeak()
        }
        return size
      }
      return { iter, explain: iter }
    },
  },
  'recv-pipeline': {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blocks = size / BLOCK_BYTES
      const blob = new Blob([randomBytes(size)])
      const expected = await hashFile(blob, signal, noop)
      const encKey = await importKey(randomBytes(32), 'encrypt')
      const key = await importKey(randomBytes(32), 'decrypt')
      const nonce = randomBytes(8)
      const cipher = []
      for (let index = 0; index < blocks; index++) {
        const data = await blob.slice(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES).arrayBuffer()
        cipher.push(await encryptChunk(encKey, nonce, index, data))
      }
      const channel = new MockChannel()
      const iter = async (p) => {
        const hasher = createReceivedHash(size)
        const sink = openMemorySink(size)
        for (let index = 0; index < blocks; index++) {
          let t = hrtime(); const plaintext = await decryptChunk(key, nonce, index, cipher[index]); add(p, 'decryptChunk', hrtime() - t)
          t = hrtime(); hasher.update(plaintext, index * BLOCK_BYTES); add(p, 'hash.update', hrtime() - t)
          t = hrtime(); await sink.write(plaintext); add(p, 'sink.write', hrtime() - t)
          t = hrtime(); channel.send(JSON.stringify({ type: 'ack', blocks: index + 1 })); add(p, 'ack.send', hrtime() - t)
          if ((index & 127) === 0) samplePeak()
        }
        let t = hrtime(); await hasher.verify(expected); add(p, 'verify', hrtime() - t)
        await sink.finish()
        return size
      }
      return { iter, explain: iter }
    },
  },
  'recv-partial': {
    batch: 1,
    async setup() {
      const size = 64 * MB
      const blocks = size / BLOCK_BYTES
      const blob = new Blob([randomBytes(size)])
      const expected = await hashFile(blob, signal, noop)
      const encKey = await importKey(randomBytes(32), 'encrypt')
      const key = await importKey(randomBytes(32), 'decrypt')
      const nonce = randomBytes(8)
      const cipher = []
      for (let index = 0; index < blocks; index++) {
        const data = await blob.slice(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES).arrayBuffer()
        cipher.push(await encryptChunk(encKey, nonce, index, data))
      }
      const channel = new MockChannel()
      const iter = async (p) => {
        const hasher = createReceivedHash(size)
        const sink = openMemorySink(size)
        for (let index = 0; index < blocks; index++) {
          const encryptedLength = BLOCK_BYTES + TAG_BYTES
          const full = cipher[index]
          const split = 32768
          let t = hrtime()
          const fragments = [full.slice(0, split), full.slice(split)]
          add(p, 'fragment.slice', hrtime() - t)
          let ciphertext = full
          let partial, partialBytes = 0
          for (const fragment of fragments) {
            if (fragment.byteLength !== encryptedLength) {
              if (!partial) { t = hrtime(); partial = new Uint8Array(encryptedLength); add(p, 'partial.alloc', hrtime() - t) }
              t = hrtime(); partial.set(new Uint8Array(fragment), partialBytes); add(p, 'partial.copy', hrtime() - t)
              partialBytes += fragment.byteLength
              if (partialBytes < encryptedLength) continue
              ciphertext = partial.buffer
              partial = undefined
              partialBytes = 0
            } else ciphertext = fragment
          }
          t = hrtime(); const plaintext = await decryptChunk(key, nonce, index, ciphertext); add(p, 'decryptChunk', hrtime() - t)
          t = hrtime(); hasher.update(plaintext, index * BLOCK_BYTES); add(p, 'hash.update', hrtime() - t)
          t = hrtime(); await sink.write(plaintext); add(p, 'sink.write', hrtime() - t)
          t = hrtime(); channel.send(JSON.stringify({ type: 'ack', blocks: index + 1 })); add(p, 'ack.send', hrtime() - t)
          if ((index & 127) === 0) samplePeak()
        }
        let t = hrtime(); await hasher.verify(expected); add(p, 'verify', hrtime() - t)
        await sink.finish()
        return size
      }
      return { iter, explain: iter }
    },
  },
}

const name = process.argv[2]

if (name === 'profile') {
  const order = ['hash-native-1m', 'hash-noble-64m', 'aes-enc', 'aes-dec', 'send-pipeline', 'recv-pipeline', 'recv-partial']
  for (const n of order) {
    const { iter } = await scenarios[n].setup()
    await runLoop(iter, scenarios[n].batch, Number(process.env.PROFILE_WARMUP_MS || 500), null)
    await runLoop(iter, scenarios[n].batch, Number(process.env.PROFILE_MS || 2500), null)
  }
  console.log('PROFILE-DONE')
} else {
  const scenario = scenarios[name]
  if (!scenario) { console.error('unknown scenario', name); process.exit(2) }
  const { iter, explain } = await scenario.setup()
  await runLoop(iter, scenario.batch, WARMUP_MS, null)
  const reps = []
  for (let r = 0; r < REPEATS; r++) reps.push(await runLoop(iter, scenario.batch, REP_MS, null))
  let explainResult = null
  if (explain) {
    const phases = {}
    const res = await runLoop(explain, name.includes('pipeline') || name === 'recv-partial' ? 1 : scenario.batch, 1500, phases)
    explainResult = { bytes: res.bytes, phases }
  }
  console.log('RESULT ' + JSON.stringify({
    scenario: name,
    reps,
    explain: explainResult,
    peak: { rss: peakRss, heap: peakHeap },
    node: process.version,
    cpu: process.env.HOST_CPU || '',
  }))
}
