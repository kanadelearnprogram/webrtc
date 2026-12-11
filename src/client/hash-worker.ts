// SHA-256 offload worker. Protocol (kept in sync with src/client/crypto.ts):
//   main -> worker: init | file {blob, bytes} | push {buffer, bytes} | finish | abort
//   worker -> main: ready {wasm} | progress {bytes} | credit {buffer, bytes} | digest {hex} | error {message}
// The streaming receive path is initialised in 'init' so every 'push' is handled synchronously,
// which preserves block order without queueing promises.
import { createSHA256 } from 'hash-wasm'
import { sha256 } from '@noble/hashes/sha256'

type HashStream = {
  update(data: Uint8Array): void
  digest(): string
}

type Incoming = {
  t: 'init' | 'file' | 'push' | 'finish' | 'abort'
  blob?: Blob
  buffer?: ArrayBuffer
  bytes?: number
}

const context = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

const READ_BYTES = 1024 * 1024
const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

let fastFactory: (() => Promise<HashStream>) | null = null
let wasm = false
let stream: HashStream | null = null
let cancelled = false

async function detectFast(): Promise<void> {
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
  } catch {
    fastFactory = null
    wasm = false
  }
}

async function createStream(): Promise<HashStream> {
  if (fastFactory) return fastFactory()
  const hash = sha256.create()
  return { update: (data) => hash.update(data), digest: () => toHex(hash.digest()) }
}

async function hashBlob(blob: Blob, bytes: number) {
  const hash = await createStream()
  try {
    for (let start = 0; start < bytes; start += READ_BYTES) {
      if (cancelled) return
      const end = Math.min(start + READ_BYTES, bytes)
      const data = await blob.slice(start, end).arrayBuffer()
      if (cancelled) return
      hash.update(new Uint8Array(data))
      context.postMessage({ t: 'progress', bytes: end })
    }
    context.postMessage({ t: 'digest', hex: hash.digest() })
  } catch (error) {
    context.postMessage({ t: 'error', message: messageOf(error) })
  }
}

context.onmessage = (event: MessageEvent) => {
  const message = event.data as Incoming | undefined
  if (!message || typeof message.t !== 'string') return
  if (message.t === 'init') {
    cancelled = false
    void detectFast()
      .then(() => createStream())
      .then((created) => {
        stream = created
        context.postMessage({ t: 'ready', wasm })
      })
      .catch((error: unknown) => context.postMessage({ t: 'error', message: messageOf(error) }))
    return
  }
  if (message.t === 'file') {
    cancelled = false
    void hashBlob(message.blob as Blob, message.bytes ?? 0)
    return
  }
  if (message.t === 'push') {
    if (!stream || !message.buffer) {
      context.postMessage({ t: 'error', message: 'SHA-256 状态未初始化' })
      return
    }
    try {
      stream.update(new Uint8Array(message.buffer))
      context.postMessage({ t: 'credit', buffer: message.buffer, bytes: message.bytes ?? 0 }, [message.buffer])
    } catch (error) {
      context.postMessage({ t: 'error', message: messageOf(error) })
    }
    return
  }
  if (message.t === 'finish') {
    if (!stream) {
      context.postMessage({ t: 'error', message: 'SHA-256 状态未初始化' })
      return
    }
    try {
      const hex = stream.digest()
      stream = null
      context.postMessage({ t: 'digest', hex })
    } catch (error) {
      context.postMessage({ t: 'error', message: messageOf(error) })
    }
    return
  }
  if (message.t === 'abort') {
    cancelled = true
    stream = null
  }
}
