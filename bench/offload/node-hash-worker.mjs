// Node counterpart of src/client/hash-worker.ts, used only to measure worker offload in a
// child process. Same message protocol; same wasm backend + noble fallback.
import { parentPort } from 'node:worker_threads'
import { createSHA256 } from 'hash-wasm'
import { sha256 } from '@noble/hashes/sha256'

const READ_BYTES = 1024 * 1024
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const messageOf = (error) => (error instanceof Error ? error.message : String(error))
let fastFactory = null
let wasm = false
let stream = null
let cancelled = false

async function detectFast() {
  try {
    const probe = await createSHA256()
    probe.init()
    probe.digest('hex')
    fastFactory = async () => {
      const hash = await createSHA256()
      hash.init()
      return { update: (data) => hash.update(data), digest: () => hash.digest('hex') }
    }
    wasm = true
  } catch { fastFactory = null; wasm = false }
}

async function createStream() {
  if (fastFactory) return fastFactory()
  const hash = sha256.create()
  return { update: (data) => hash.update(data), digest: () => toHex(hash.digest()) }
}

async function hashBlob(blob, bytes) {
  const hash = await createStream()
  try {
    for (let start = 0; start < bytes; start += READ_BYTES) {
      if (cancelled) return
      const end = Math.min(start + READ_BYTES, bytes)
      const data = await blob.slice(start, end).arrayBuffer()
      if (cancelled) return
      hash.update(new Uint8Array(data))
      parentPort.postMessage({ t: 'progress', bytes: end })
    }
    parentPort.postMessage({ t: 'digest', hex: hash.digest() })
  } catch (error) {
    parentPort.postMessage({ t: 'error', message: messageOf(error) })
  }
}

parentPort.on('message', (message) => {
  if (!message || typeof message.t !== 'string') return
  if (message.t === 'init') {
    cancelled = false
    detectFast().then(() => createStream()).then((created) => {
      stream = created
      parentPort.postMessage({ t: 'ready', wasm })
    }).catch((error) => parentPort.postMessage({ t: 'error', message: messageOf(error) }))
    return
  }
  if (message.t === 'file') { cancelled = false; void hashBlob(message.blob, message.bytes ?? 0); return }
  if (message.t === 'push') {
    if (!stream || !message.buffer) { parentPort.postMessage({ t: 'error', message: 'not ready' }); return }
    try {
      stream.update(new Uint8Array(message.buffer))
      parentPort.postMessage({ t: 'credit', buffer: message.buffer, bytes: message.bytes ?? 0 }, [message.buffer])
    } catch (error) { parentPort.postMessage({ t: 'error', message: messageOf(error) }) }
    return
  }
  if (message.t === 'finish') {
    if (!stream) { parentPort.postMessage({ t: 'error', message: 'not ready' }); return }
    try { const hex = stream.digest(); stream = null; parentPort.postMessage({ t: 'digest', hex }) }
    catch (error) { parentPort.postMessage({ t: 'error', message: messageOf(error) }) }
    return
  }
  if (message.t === 'abort') { cancelled = true; stream = null }
})
