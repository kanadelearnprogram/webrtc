import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createReceivedHashFast, type HashWorkerHandle } from '../../src/client/crypto'

const MB = 1024 * 1024
const BLOCK = 64 * 1024
const hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

type FakeOptions = {
  withholdCredits?: boolean
  errorOnPush?: number
}

// Minimal in-process stand-in for a real Worker: same message protocol as src/client/hash-worker.ts,
// backed by node:crypto so digests are independently verifiable.
function fakeWorker(options: FakeOptions = {}) {
  const messageListeners: Array<(event: { data?: unknown }) => void> = []
  const errorListeners: Array<(event: unknown) => void> = []
  const hash = createHash('sha256')
  let pushes = 0
  let terminated = 0
  const handle: HashWorkerHandle = {
    postMessage(message: unknown) {
      const data = message as { t?: string; buffer?: ArrayBuffer; bytes?: number }
      if (data.t === 'init') queueMicrotask(() => emit({ t: 'ready', wasm: true }))
      else if (data.t === 'push') {
        pushes++
        if (options.errorOnPush !== undefined && pushes === options.errorOnPush) {
          setTimeout(() => errorListeners.forEach((listener) => listener(new Error('worker died'))), 10)
          return
        }
        hash.update(new Uint8Array(data.buffer as ArrayBuffer))
        if (!options.withholdCredits) queueMicrotask(() => emit({ t: 'credit', buffer: data.buffer, bytes: data.bytes }))
      } else if (data.t === 'finish') queueMicrotask(() => emit({ t: 'digest', hex: hash.digest('hex') }))
    },
    addEventListener(type: 'message' | 'error', listener: (event: never) => void) {
      if (type === 'message') messageListeners.push(listener as (event: { data?: unknown }) => void)
      else errorListeners.push(listener as (event: unknown) => void)
    },
    terminate() { terminated++ },
  } as HashWorkerHandle
  const emit = (message: unknown) => messageListeners.forEach((listener) => listener({ data: message }))
  return { handle, get terminated() { return terminated }, get pushes() { return pushes } }
}

function plainFor(size: number) {
  const plain = new Uint8Array(size)
  for (let index = 0; index < size; index++) plain[index] = (index * 31 + 7) & 255
  return plain
}

async function feed(hasher: Awaited<ReturnType<typeof createReceivedHashFast>>, plain: Uint8Array) {
  for (let offset = 0; offset < plain.byteLength; offset += BLOCK) {
    await hasher.update(plain.slice(offset, Math.min(offset + BLOCK, plain.byteLength)).buffer, offset)
  }
}

function timeout(ms: number) { return new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms)) }

describe('hash worker lifecycle (round-3 regression)', () => {
  it('verify() releases the worker without waiting for dispose() — no per-transfer thread leak', async () => {
    const size = 9 * MB
    const plain = plainFor(size)
    const expected = hex(plain)
    const fake = fakeWorker()
    const hasher = await createReceivedHashFast(size, () => fake.handle)
    await feed(hasher, plain)
    await expect(hasher.verify(expected)).resolves.toBe(expected)
    // Fails on the pre-fix code, where the worker stayed alive until dispose() was called: the
    // round-2 bench scenario forgot dispose() and leaked one worker thread per 64 MiB iteration.
    expect(fake.terminated).toBe(1)
    hasher.dispose()
    expect(fake.terminated).toBe(1)
  })

  it('a worker failure while backpressured rejects the awaited update instead of hanging', async () => {
    const size = 9 * MB
    const plain = plainFor(size)
    // Withhold credits so the 65th block (past the 4 MiB in-flight cap) awaits backpressure, then
    // kill the worker. Pre-fix the waiter was a resolve-only promise that never settled.
    const fake = fakeWorker({ withholdCredits: true, errorOnPush: 65 })
    const hasher = await createReceivedHashFast(size, () => fake.handle)
    for (let offset = 0; offset < 64 * BLOCK; offset += BLOCK) {
      await hasher.update(plain.slice(offset, offset + BLOCK).buffer, offset)
    }
    const blockedUpdate = Promise.resolve(hasher.update(plain.slice(64 * BLOCK, 65 * BLOCK).buffer, 64 * BLOCK))
    const outcome = await Promise.race([
      blockedUpdate.then(() => 'resolved', (error: Error) => 'rejected:' + error.message),
      timeout(500),
    ])
    expect(outcome).not.toBe('timeout')
    expect(outcome).toMatch(/^rejected:/)
    hasher.dispose()
  })

  it('digest through the worker path equals node:crypto and state is not reusable after verify', async () => {
    const size = 8 * MB + 12345
    const plain = plainFor(size)
    const expected = hex(plain)
    const fake = fakeWorker()
    const hasher = await createReceivedHashFast(size, () => fake.handle)
    await feed(hasher, plain)
    await expect(hasher.verify(expected)).resolves.toBe(expected)
    expect(() => hasher.update(new ArrayBuffer(BLOCK), 0)).toThrow('SHA-256 已校验完成')
    await expect(hasher.verify(expected)).rejects.toThrow('SHA-256 已校验完成')
  })
})
