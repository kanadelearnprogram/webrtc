import {
  BLOCK_BYTES, HIGH_WATERMARK, MAX_BLOCKS, MAX_CONTROL_CHARS, TAG_BYTES, WINDOW_BLOCKS, blockCount, blockLength, parseControl,
  type Control, type FileMeta,
} from '../shared/protocol'
import { AdaptiveChunkController } from '../shared/math/adaptive'
import { estimateEta, instantaneousSpeed } from '../shared/math/model'
import {
  createReceivedHashFast, decryptChunk, encryptChunk, fromHex, hashFile, importKey, toHex,
  type HashWorkerHandle, type ReceivedHash,
} from './crypto'
import { SendWindow } from './flow'
import { describeError, openLink } from './link'
import { canSaveToDisk, openDiskSink, openMemorySink, type Output, type Sink } from './storage'

type Phase = 'preparing' | 'waiting' | 'connecting' | 'storage' | 'transferring' | 'verifying' | 'saving' | 'success' | 'error' | 'cancelled'
type SessionEvents = {
  state(phase: Phase, message: string): void
  room(code: string): void
  metadata(meta: FileMeta, needsPicker: boolean): void
  progress(bytes: number, total: number, speedBps: number, etaSeconds: number): void
  peak(bytes: number): void
  window(blocks: number, adaptive: boolean): void
  complete(hash: string, output?: Output): void
  storageError(message: string): void
}

const WAIT_MS = 5 * 60_000
const INACTIVITY_MS = 60_000
const INBOX_BYTES = 2 * 1024 * 1024
const INBOX_FRAMES = 256
const PROBE_INTERVAL_MS = 250
const PROBE_TIMEOUT_MS = 2000
// Worker startup/copy overhead only pays off on large transfers; below this the in-process WASM
// backend is faster (bench: 8-16 MiB worker pre-hash was ~27% slower in wall time). The worker
// exists for main-thread responsiveness on big files, not for raw throughput.
const WORKER_MIN_BYTES = 16 * 1024 * 1024

// Worker offload is ON by default since round 3: the round-2 "hang" was a benchmark leak (missing
// dispose) and product paths were hardened (verify() terminates the worker; dead-worker backpressure
// rejects instead of stalling). Chromium e2e (100MiB A/B) shows identical bytes/digests with
// -62%~-89% main-thread time. It stays size-gated (>=16MiB), feature-detected and falls back to
// in-process WASM; set VITE_HASH_WORKER=0 as a one-release kill switch / opt-out.
const HASH_WORKER_ENABLED = import.meta.env.VITE_HASH_WORKER !== '0'

// Feature-detected hashing worker; null keeps everything on the main thread (Node tests, old
// browsers, default config). Worker startup is lazy and size-gated (see WORKER_MIN_BYTES).
function spawnHashWorker(): HashWorkerHandle | null {
  if (!HASH_WORKER_ENABLED || typeof Worker === 'undefined') return null
  try {
    return new Worker(new URL('./hash-worker.ts', import.meta.url), { type: 'module', name: 'sha256' }) as unknown as HashWorkerHandle
  } catch {
    return null
  }
}

export class TransferSession {
  private readonly abort = new AbortController()
  private readonly flow = new SendWindow()
  private readonly adaptive = new AdaptiveChunkController(() => performance.now())
  private link?: ReturnType<typeof openLink>
  private channel?: RTCDataChannel
  private timer?: ReturnType<typeof setTimeout>
  private drainTimer?: ReturnType<typeof setTimeout>
  private probeTimer?: ReturnType<typeof setInterval>
  private probe?: { id: number; sentAt: number }
  private nextProbeId = 0
  private adaptiveNegotiated = false
  private terminal = false
  private saving = false
  private incoming = Promise.resolve()
  private inboxBytes = 0
  private inboxFrames = 0
  private meta?: FileMeta
  private key?: CryptoKey
  private nonce?: Uint8Array
  private sink?: Sink
  private hasher?: ReceivedHash
  private preparing = false
  private received = 0
  private ready = false
  private doneSent = false
  private selectingStorage = false
  private partial?: Uint8Array<ArrayBuffer>
  private partialBytes = 0
  private peak = 0
  private sample = { time: 0, bytes: 0, speed: 0 }

  constructor(
    private readonly events: SessionEvents,
    private readonly file: File | undefined,
    private readonly memoryDownload: boolean,
    private readonly allowAdaptive: boolean,
  ) {}

  async start(code?: string) {
    const signal = this.abort.signal
    try {
      this.arm(WAIT_MS)
      if (this.file) {
        const { name, size, type } = this.file
        const blocks = blockCount(size)
        if (blocks > MAX_BLOCKS) throw new Error('文件超出 IV 索引容量')
        this.events.state('preparing', '正在计算文件 SHA-256')
        const sha256 = await hashFile(this.file, signal, (bytes) => this.events.progress(bytes, size, 0, Infinity),
          size >= WORKER_MIN_BYTES ? spawnHashWorker : undefined)
        this.nonce = crypto.getRandomValues(new Uint8Array(8))
        this.meta = {
          type: 'meta', version: 1, name: name.slice(0, 255) || 'received.bin',
          size, mime: type.slice(0, 255), blocks, blockBytes: BLOCK_BYTES, sha256, nonce: toHex(this.nonce),
          adaptive: this.allowAdaptive || undefined,
        }
        this.events.state('waiting', '正在创建房间')
      } else this.events.state('connecting', '正在加入房间')
      signal.throwIfAborted()
      this.link = openLink(code, signal, {
        room: (created) => {
          this.events.room(created)
          this.events.state('waiting', '等待接收方加入')
          this.arm(WAIT_MS)
        },
        paired: () => {
          this.events.state('connecting', '正在建立点对点连接')
          this.arm(INACTIVITY_MS)
        },
        channel: (channel) => this.attachChannel(channel),
        failed: (message) => this.lost(message),
      })
    } catch (error) {
      this.fail(describeError(error))
    }
  }

  async chooseDisk() {
    if (this.terminal || this.file || !this.meta || this.sink || this.selectingStorage) return
    this.selectingStorage = true
    this.events.storageError('')
    try {
      const sink = await openDiskSink(this.meta.name)
      if (this.terminal) {
        await sink.abort()
        return
      }
      this.sink = sink
    } catch (error) {
      if (!this.terminal) {
        this.events.storageError(error instanceof DOMException && error.name === 'AbortError'
          ? '已关闭保存对话框，可以重新选择位置' : '无法打开保存位置 · ' + describeError(error))
      }
    } finally {
      this.selectingStorage = false
    }
    try {
      await this.readyIfPossible()
    } catch (error) {
      this.fail(describeError(error))
    }
  }

  cancel() {
    if (this.terminal || this.saving) return
    this.stop('cancelled', '已取消传输', { type: 'cancel' })
  }

  close() {
    if (!this.terminal && !this.saving) this.stop('cancelled', '已结束传输')
    this.dispose()
  }

  private attachChannel(channel: RTCDataChannel) {
    if (this.terminal || this.channel || channel.label !== 'encrypted-file-v1' || !channel.ordered
      || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close()
      if (!this.terminal) this.fail('收到无效的传输通道')
      return
    }
    this.channel = channel
    channel.binaryType = 'arraybuffer'
    const options = { signal: this.abort.signal }
    channel.addEventListener('message', ({ data }: MessageEvent<unknown>) => this.enqueue(data), options)
    channel.addEventListener('close', () => this.lost('对端已断开传输通道'), options)
    channel.addEventListener('error', () => this.lost('传输通道出错，连接已断开'), options)
    const opened = () => {
      this.arm(WAIT_MS)
      this.events.state('waiting', this.file ? '已连接，等待接收方准备' : '已连接，等待文件信息')
      if (this.file) void this.announce().catch((error: unknown) => this.fail(describeError(error)))
    }
    channel.addEventListener('open', opened, { ...options, once: true })
    if (channel.readyState === 'open') {
      channel.removeEventListener('open', opened)
      opened()
    }
  }

  private async announce() {
    const raw = crypto.getRandomValues(new Uint8Array(32))
    try {
      this.key = await importKey(raw, 'encrypt')
      this.send(this.meta!)
      this.send({ type: 'key', key: toHex(raw) })
    } finally {
      raw.fill(0)
    }
  }

  private send(control: Control) {
    this.abort.signal.throwIfAborted()
    if (this.channel?.readyState !== 'open') throw new Error('传输通道已关闭')
    this.channel.send(JSON.stringify(control))
  }

  private enqueue(data: unknown) {
    if (this.terminal) return
    if (typeof data !== 'string' && !(data instanceof ArrayBuffer)) return this.fail('收到无效的传输数据')
    const bytes = typeof data === 'string' ? data.length * 2 : data.byteLength
    this.inboxBytes += bytes
    this.inboxFrames++
    if (this.inboxBytes > INBOX_BYTES || this.inboxFrames > INBOX_FRAMES) return this.fail('对端发送队列超限')
    this.incoming = this.incoming.then(async () => {
      if (this.terminal) return
      if (typeof data === 'string') await this.onControl(parseControl(data))
      else await this.onBinary(data)
    }).catch((error: unknown) => this.fail(describeError(error))).finally(() => {
      this.inboxBytes -= bytes
      this.inboxFrames--
    })
  }

  private async onControl(control: Control) {
    if (control.type === 'cancel') return this.stop('cancelled', '对端已取消传输')
    if (control.type === 'error') return this.stop('error', '对端错误 · ' + control.message)
    if (this.file) {
      if (control.type === 'ready' && this.key && !this.ready) {
        this.adaptiveNegotiated = this.allowAdaptive && control.adaptive === true
        this.begin()
        this.events.window(WINDOW_BLOCKS, this.adaptiveNegotiated)
        if (this.adaptiveNegotiated) {
          this.probeTimer = setInterval(() => this.tickProbe(), PROBE_INTERVAL_MS)
          this.tickProbe()
        }
        void this.sendFile(this.file, this.meta!, this.key, this.nonce!).catch((error: unknown) => {
          this.fail(describeError(error))
        })
        return
      }
      if (control.type === 'pong' && this.adaptiveNegotiated) {
        if (this.probe?.id === control.id) {
          const blocks = this.adaptive.sample(performance.now() - this.probe.sentAt, this.channel!.bufferedAmount)
          this.probe = undefined
          this.flow.setLimit(blocks)
          this.events.window(blocks, true)
        }
        return
      }
      if (control.type === 'ack' && this.ready) {
        this.flow.acknowledge(control.blocks)
        this.arm(INACTIVITY_MS)
        this.report(Math.min(control.blocks * BLOCK_BYTES, this.meta!.size))
        return
      }
      if (control.type === 'verified' && this.doneSent && this.flow.acked === this.meta!.blocks) {
        return this.succeed(this.meta!.sha256)
      }
    } else {
      if (control.type === 'meta' && !this.meta) {
        this.meta = control
        this.nonce = fromHex(control.nonce)
        const needsPicker = !this.memoryDownload && canSaveToDisk()
        this.events.metadata(control, needsPicker)
        if (needsPicker) this.events.state('storage', '请选择保存位置')
        else this.sink = openMemorySink(control.size)
        this.arm(WAIT_MS)
        return
      }
      if (control.type === 'key' && this.meta && !this.key) {
        const raw = fromHex(control.key)
        try {
          this.key = await importKey(raw, 'decrypt')
        } finally {
          raw.fill(0)
        }
        await this.readyIfPossible()
        return
      }
      if (control.type === 'ping' && this.ready && this.adaptiveNegotiated) {
        this.send({ type: 'pong', id: control.id })
        return
      }
      if (control.type === 'done' && this.ready && this.received === this.meta!.blocks && !this.partial) {
        return this.verifyAndSave()
      }
    }
    throw new Error('收到非预期的 ' + control.type + ' 消息')
  }

  private async readyIfPossible() {
    if (this.terminal || this.ready || this.preparing || !this.meta || !this.key || !this.sink) return
    if (this.meta.size <= 8 * 1024 * 1024) {
      // Small files keep the original synchronous path: buffered locally and digested natively.
      this.hasher = await createReceivedHashFast(this.meta.size)
    } else {
      this.preparing = true
      try {
        this.hasher = await createReceivedHashFast(this.meta.size,
          this.meta.size >= WORKER_MIN_BYTES ? spawnHashWorker : undefined)
      } finally {
        this.preparing = false
      }
      if (this.terminal || this.ready) {
        this.hasher?.dispose()
        this.hasher = undefined
        return
      }
    }
    this.adaptiveNegotiated = this.allowAdaptive && this.meta.adaptive === true
    this.begin()
    this.send({ type: 'ready', adaptive: this.adaptiveNegotiated || undefined })
  }

  private tickProbe() {
    if (this.terminal) return
    const now = performance.now()
    if (this.probe && now - this.probe.sentAt >= PROBE_TIMEOUT_MS) {
      this.stopProbes()
      this.flow.setLimit(WINDOW_BLOCKS)
      this.events.window(WINDOW_BLOCKS, false)
      return
    }
    if (this.probe || this.channel?.readyState !== 'open'
      || this.channel.bufferedAmount + MAX_CONTROL_CHARS > HIGH_WATERMARK) return
    const id = ++this.nextProbeId
    this.probe = { id, sentAt: now }
    try {
      this.send({ type: 'ping', id })
    } catch (error) {
      this.fail(describeError(error))
    }
  }

  private stopProbes() {
    clearInterval(this.probeTimer)
    this.probe = undefined
  }

  private begin() {
    this.ready = true
    this.sample.time = performance.now()
    this.events.state('transferring', this.file ? '正在发送加密文件' : '正在接收加密文件')
    this.report(0)
    this.arm(INACTIVITY_MS)
  }

  private async sendFile(file: File, meta: FileMeta, key: CryptoKey, nonce: Uint8Array) {
    const signal = this.abort.signal
    const channel = this.channel!
    const messageLimit = this.link!.messageLimit()
    for (let index = 0; index < meta.blocks; index++) {
      signal.throwIfAborted()
      const start = index * BLOCK_BYTES
      const data = await file.slice(start, start + BLOCK_BYTES).arrayBuffer()
      signal.throwIfAborted()
      const encrypted = await encryptChunk(key, nonce, index, data)
      await this.flow.send(channel, encrypted, messageLimit, signal)
      this.peak = Math.max(this.peak, channel.bufferedAmount)
      this.events.peak(this.peak)
    }
    this.stopProbes()
    this.send({ type: 'done' })
    this.doneSent = true
    this.events.state('verifying', '已发送，等待接收方校验')
  }

  private async onBinary(data: ArrayBuffer) {
    const { meta, sink, key, nonce, hasher } = this
    const index = this.received
    if (this.file || !this.ready || !meta || !sink || !key || !nonce || !hasher || index >= meta.blocks) {
      throw new Error('收到非预期的文件数据')
    }
    const length = blockLength(meta.size, index)
    const encryptedLength = length + TAG_BYTES
    if (!data.byteLength || this.partialBytes + data.byteLength > encryptedLength) throw new Error('加密块长度无效')
    this.arm(INACTIVITY_MS)
    let ciphertext = data
    if (data.byteLength !== encryptedLength) {
      this.partial ??= new Uint8Array(encryptedLength)
      this.partial.set(new Uint8Array(data), this.partialBytes)
      this.partialBytes += data.byteLength
      if (this.partialBytes < encryptedLength) return
      ciphertext = this.partial.buffer
      this.partial = undefined
      this.partialBytes = 0
    }
    const plaintext = await decryptChunk(key, nonce, index, ciphertext)
    this.abort.signal.throwIfAborted()
    // Worker-backed hashing returns a promise once the in-flight cap is reached, which applies
    // backpressure to the receive loop without changing the digest or the wire protocol.
    await hasher.update(plaintext, index * BLOCK_BYTES)
    await sink.write(plaintext)
    this.abort.signal.throwIfAborted()
    this.received++
    this.report(index * BLOCK_BYTES + length)
    this.send({ type: 'ack', blocks: this.received })
  }

  private async verifyAndSave() {
    this.events.state('verifying', '正在校验文件 SHA-256')
    const hash = await this.hasher!.verify(this.meta!.sha256)
    this.abort.signal.throwIfAborted()
    this.saving = true
    clearTimeout(this.timer)
    this.events.state('saving', '校验通过，正在保存文件')
    const output = await this.sink!.finish()
    this.sink = undefined
    if (this.channel?.readyState === 'open') {
      try {
        this.send({ type: 'verified' })
      } catch { /* A lost notification does not undo a committed file. */ }
    }
    this.succeed(hash, output)
  }

  private report(bytes: number) {
    const total = this.meta!.size
    const now = performance.now()
    const elapsed = now - this.sample.time
    if (elapsed >= 200 || (bytes === total && elapsed > 0)) {
      const instant = instantaneousSpeed(bytes - this.sample.bytes, elapsed)
      const { speedBps } = estimateEta(total, bytes, this.sample.speed, instant, this.sample.speed ? 0.8 : 0)
      this.sample = { time: now, bytes, speed: speedBps }
    }
    const { speedBps, etaSeconds } = estimateEta(total, bytes, 0, this.sample.speed, 0)
    this.events.progress(bytes, total, speedBps, etaSeconds)
  }

  private arm(ms: number) {
    if (this.terminal) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fail('等待超时，请重新创建或加入房间'), ms)
  }

  private lost(message: string) {
    if (this.terminal) this.dispose()
    else if (!this.saving) this.fail(message, false)
  }

  private fail(message: string, notify = true) {
    this.stop('error', message, notify ? { type: 'error', message: message.slice(0, 256) } : undefined)
  }

  private stop(phase: 'error' | 'cancelled', message: string, notice?: Control) {
    if (this.terminal) return
    this.terminal = true
    let drain = false
    if (notice && this.channel?.readyState === 'open') {
      try {
        this.send(notice)
        drain = true
      } catch { /* Closing the signaling connection also notifies the peer. */ }
    }
    clearTimeout(this.timer)
    this.stopProbes()
    this.abort.abort(new Error(message))
    this.hasher?.dispose()
    this.partial = undefined
    void this.sink?.abort().catch(() => {})
    this.sink = undefined
    this.events.state(phase, message)
    if (drain) this.drainTimer = setTimeout(() => this.dispose(), 500)
    else this.dispose()
  }

  private succeed(hash: string, output?: Output) {
    this.terminal = true
    clearTimeout(this.timer)
    this.hasher?.dispose()
    this.events.progress(this.meta!.size, this.meta!.size, this.sample.speed, 0)
    this.events.state('success', output?.kind === 'file' ? '校验通过，文件已保存' : output ? '校验通过，已启动下载' : '接收方已通过校验')
    this.events.complete(hash, output)
    if (output) this.drainTimer = setTimeout(() => this.dispose(), 3000)
    else this.dispose()
  }

  private dispose() {
    clearTimeout(this.timer)
    clearTimeout(this.drainTimer)
    this.stopProbes()
    this.abort.abort()
    this.channel?.close()
    this.link?.close()
    this.channel = undefined
    this.link = undefined
  }
}
