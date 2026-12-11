import { sha256 } from '@noble/hashes/sha256'
import { MAX_BLOCKS, TAG_BYTES } from '../shared/protocol'

const NATIVE_HASH_LIMIT = 8 * 1024 * 1024
const HASH_READ_BYTES = 1024 * 1024
// Plaintext queued inside the hashing worker is capped so memory stays bounded on huge files.
// Transferred buffers are returned through 'credit' messages and recycled, so steady-state
// offload costs one copy per block but no per-block allocation.
const WORKER_INFLIGHT_BYTES = 4 * 1024 * 1024
const WORKER_READY_TIMEOUT_MS = 5000

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function fromHex(value: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(value.length / 2)
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

export function deriveIv(nonce: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
  if (nonce.length !== 8 || !Number.isInteger(index) || index < 0 || index >= MAX_BLOCKS) {
    throw new RangeError('无效的 nonce 或块索引')
  }
  const iv = new Uint8Array(12)
  iv.set(nonce)
  new DataView(iv.buffer).setUint32(8, index, false)
  return iv
}

export function importKey(raw: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (raw.length !== 32) throw new RangeError('AES 密钥必须为 256 位')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage])
}

export function encryptChunk(key: CryptoKey, nonce: Uint8Array, index: number, data: BufferSource) {
  return crypto.subtle.encrypt({ name: 'AES-GCM', iv: deriveIv(nonce, index), tagLength: TAG_BYTES * 8 }, key, data)
}

export async function decryptChunk(key: CryptoKey, nonce: Uint8Array, index: number, data: BufferSource) {
  try {
    return await crypto.subtle.decrypt({ name: 'AES-GCM', iv: deriveIv(nonce, index), tagLength: TAG_BYTES * 8 }, key, data)
  } catch {
    throw new Error('文件块解密失败，传输已中止')
  }
}

async function nativeDigest(data: BufferSource): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
}

// --- SHA-256 streams ----------------------------------------------------------------
// The incremental (> 8 MiB) path can run on hash-wasm (WASM, ~2x the pure-JS speed) instead
// of @noble/hashes. Digests are identical; the 8 MiB native-subtle cap is unchanged.

type HashStream = {
  update(data: Uint8Array): void
  digest(): string
  dispose(): void
}

type FastHashFactory = () => Promise<HashStream>

let fastFactoryPromise: Promise<FastHashFactory | null> | undefined

function loadFastFactory(): Promise<FastHashFactory | null> {
  fastFactoryPromise ??= import('hash-wasm')
    .then(({ createSHA256 }) => async (): Promise<HashStream> => {
      const hash = await createSHA256()
      hash.init()
      return { update: (data) => hash.update(data), digest: () => hash.digest('hex'), dispose: () => {} }
    })
    .catch(() => null)
  return fastFactoryPromise
}

function nobleStream(): HashStream {
  const hash = sha256.create()
  return { update: (data) => hash.update(data), digest: () => toHex(hash.digest()), dispose: () => hash.destroy() }
}

async function createStream(): Promise<HashStream> {
  const factory = await loadFastFactory()
  if (factory) {
    try {
      return await factory()
    } catch { /* fall through to the pure-JS implementation */ }
  }
  return nobleStream()
}

// --- Hashing worker plumbing --------------------------------------------------------

export type HashWorkerHandle = {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: { data?: unknown }) => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
  terminate(): void
}

export type HashWorkerSpawn = () => HashWorkerHandle | null

type WorkerMessage = {
  t: string
  bytes?: number
  buffer?: ArrayBuffer
  blob?: Blob
  hex?: string
  message?: string
  wasm?: boolean
}

type HashWorker = {
  postMessage(message: WorkerMessage, transfer?: Transferable[]): void
  onMessage(listener: (message: WorkerMessage) => void): void
  onFailure(listener: (error: Error) => void): void
  close(): void
}

async function openHashWorker(spawn: HashWorkerSpawn | undefined): Promise<HashWorker | null> {
  if (!spawn) return null
  let handle: HashWorkerHandle | null = null
  try {
    handle = spawn()
  } catch {
    return null
  }
  if (!handle) return null
  const worker = handle
  const listeners = new Set<(message: WorkerMessage) => void>()
  let onFailure: ((error: Error) => void) | null = null
  let closed = false
  worker.addEventListener('message', (event) => {
    const message = event.data as WorkerMessage | undefined
    if (!message || typeof message.t !== 'string') return
    for (const listener of listeners) listener(message)
  })
  worker.addEventListener('error', () => onFailure?.(new Error('SHA-256 worker 异常')))
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), WORKER_READY_TIMEOUT_MS)
    listeners.add((message) => {
      if (message.t !== 'ready') return
      clearTimeout(timer)
      resolve(true)
    })
    try {
      worker.postMessage({ t: 'init' })
    } catch {
      clearTimeout(timer)
      resolve(false)
    }
  })
  if (!ready) {
    try { worker.terminate() } catch { /* already gone */ }
    return null
  }
  return {
    postMessage(message, transfer) {
      if (!closed) worker.postMessage(message, transfer)
    },
    onMessage(listener) {
      listeners.add(listener)
    },
    onFailure(listener) {
      onFailure = listener
    },
    close() {
      if (closed) return
      closed = true
      try { worker.terminate() } catch { /* already gone */ }
    },
  }
}

// --- File hashing (sender pre-hash) -------------------------------------------------

export async function hashFile(
  file: Blob,
  signal: AbortSignal,
  onProgress: (bytes: number) => void,
  spawn?: HashWorkerSpawn,
): Promise<string> {
  signal.throwIfAborted()
  if (file.size <= NATIVE_HASH_LIMIT) {
    const digest = await nativeDigest(await file.arrayBuffer())
    signal.throwIfAborted()
    onProgress(file.size)
    return digest
  }
  if (spawn) {
    const worker = await openHashWorker(spawn)
    if (worker) {
      try {
        return await hashFileInWorker(worker, file, signal, onProgress)
      } finally {
        worker.close()
      }
    }
  }
  return hashFileInProcess(file, signal, onProgress)
}

async function hashFileInWorker(
  worker: HashWorker,
  file: Blob,
  signal: AbortSignal,
  onProgress: (bytes: number) => void,
): Promise<string> {
  signal.throwIfAborted()
  const hex = await new Promise<string>((resolve, reject) => {
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const done = (value: string) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    worker.onMessage((message) => {
      if (message.t === 'progress') onProgress(message.bytes ?? 0)
      else if (message.t === 'digest') done(String(message.hex))
      else if (message.t === 'error') fail(new Error(message.message || 'SHA-256 计算失败'))
    })
    worker.onFailure((error) => fail(error))
    signal.addEventListener('abort', () => fail(signal.reason), { once: true })
    worker.postMessage({ t: 'file', blob: file, bytes: file.size })
  })
  signal.throwIfAborted()
  return hex
}

async function hashFileInProcess(file: Blob, signal: AbortSignal, onProgress: (bytes: number) => void): Promise<string> {
  const stream = await createStream()
  try {
    for (let start = 0; start < file.size; start += HASH_READ_BYTES) {
      const end = Math.min(start + HASH_READ_BYTES, file.size)
      const data = await file.slice(start, end).arrayBuffer()
      signal.throwIfAborted()
      stream.update(new Uint8Array(data))
      onProgress(end)
    }
    return stream.digest()
  } finally {
    stream.dispose()
  }
}

// --- Received-file hashing (receiver) -----------------------------------------------

export type ReceivedHash = {
  update(data: ArrayBuffer, offset: number): void | Promise<void>
  verify(expected: string): Promise<string>
  dispose(): void
}

export function createReceivedHash(size: number) {
  const small = size <= NATIVE_HASH_LIMIT ? new Uint8Array(size) : undefined
  const incremental = small ? undefined : sha256.create()
  return {
    update(data: ArrayBuffer, offset: number) {
      const bytes = new Uint8Array(data)
      if (small) small.set(bytes, offset)
      else incremental!.update(bytes)
    },
    async verify(expected: string) {
      const actual = small ? await nativeDigest(small) : toHex(incremental!.digest())
      if (actual !== expected) throw new Error('文件 SHA-256 校验失败，未提交文件')
      return actual
    },
    dispose() {
      incremental?.destroy()
    },
  }
}

function receivedHashFromStream(stream: HashStream): ReceivedHash {
  let finished = false
  return {
    update(data) {
      stream.update(new Uint8Array(data))
    },
    async verify(expected) {
      const actual = stream.digest()
      finished = true
      if (actual !== expected) throw new Error('文件 SHA-256 校验失败，未提交文件')
      return actual
    },
    dispose() {
      if (finished) return
      finished = true
      stream.dispose()
    },
  }
}

function receivedHashFromWorker(worker: HashWorker): ReceivedHash {
  let pendingBytes = 0
  let failure: Error | null = null
  let creditWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null
  let digestWaiter: { resolve: (hex: string) => void; reject: (error: Error) => void } | null = null
  let closed = false
  const pooled = new Map<number, ArrayBuffer[]>()
  const close = () => {
    if (closed) return
    closed = true
    worker.close()
  }
  const releaseCredit = () => {
    if (pendingBytes > WORKER_INFLIGHT_BYTES || !creditWaiter) return
    const waiter = creditWaiter
    creditWaiter = null
    waiter.resolve()
  }
  // A failed/terminated worker must settle every awaited promise: a leaked backpressure waiter
  // would otherwise stall the receive loop forever with the transfer neither completing nor failing.
  const fail = (error: Error) => {
    failure ??= error
    if (creditWaiter) {
      const waiter = creditWaiter
      creditWaiter = null
      waiter.reject(failure)
    }
    if (digestWaiter) {
      const waiter = digestWaiter
      digestWaiter = null
      waiter.reject(failure)
    }
    releaseCredit()
  }
  worker.onMessage((message) => {
    if (message.t === 'credit') {
      pendingBytes -= message.bytes ?? 0
      const buffer = message.buffer
      if (buffer) {
        const list = pooled.get(buffer.byteLength) ?? []
        if (list.length < 64) {
          list.push(buffer)
          pooled.set(buffer.byteLength, list)
        }
      }
      releaseCredit()
    } else if (message.t === 'digest') {
      const waiter = digestWaiter
      digestWaiter = null
      waiter?.resolve(String(message.hex))
    } else if (message.t === 'error') {
      fail(new Error(message.message || 'SHA-256 计算失败'))
    }
  })
  worker.onFailure(fail)
  const takeBuffer = (bytes: number) => pooled.get(bytes)?.pop() ?? new ArrayBuffer(bytes)
  return {
    update(data) {
      if (failure) throw failure
      if (closed) throw new Error('SHA-256 已校验完成，状态不可复用')
      const bytes = data.byteLength
      const buffer = takeBuffer(bytes)
      new Uint8Array(buffer).set(new Uint8Array(data))
      pendingBytes += bytes
      worker.postMessage({ t: 'push', buffer, bytes }, [buffer])
      if (pendingBytes > WORKER_INFLIGHT_BYTES) {
        return new Promise<void>((resolve, reject) => { creditWaiter = { resolve, reject } })
      }
    },
    async verify(expected) {
      if (failure) throw failure
      if (closed) throw new Error('SHA-256 已校验完成，状态不可复用')
      if (pendingBytes > 0) await new Promise<void>((resolve, reject) => { creditWaiter = { resolve, reject } })
      if (failure) throw failure
      let hex: string
      try {
        hex = await new Promise<string>((resolve, reject) => {
          digestWaiter = { resolve, reject }
          worker.postMessage({ t: 'finish' })
        })
      } finally {
        // verify() is terminal for a received hash: release the worker here so a caller that
        // forgets dispose() cannot leak a thread/MemoryPort per transfer.
        close()
      }
      if (hex !== expected) throw new Error('文件 SHA-256 校验失败，未提交文件')
      return hex
    },
    dispose() {
      close()
    },
  }
}

export async function createReceivedHashFast(size: number, spawn?: HashWorkerSpawn): Promise<ReceivedHash> {
  if (size <= NATIVE_HASH_LIMIT) return createReceivedHash(size)
  if (spawn) {
    const worker = await openHashWorker(spawn)
    if (worker) return receivedHashFromWorker(worker)
  }
  return receivedHashFromStream(await createStream())
}
