import { sha256 } from '@noble/hashes/sha256'
import { MAX_BLOCKS, TAG_BYTES } from '../shared/protocol'

const NATIVE_HASH_LIMIT = 8 * 1024 * 1024
const HASH_READ_BYTES = 1024 * 1024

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

export async function hashFile(file: Blob, signal: AbortSignal, onProgress: (bytes: number) => void): Promise<string> {
  signal.throwIfAborted()
  if (file.size <= NATIVE_HASH_LIMIT) {
    const digest = await nativeDigest(await file.arrayBuffer())
    signal.throwIfAborted()
    onProgress(file.size)
    return digest
  }

  const hash = sha256.create()
  try {
    for (let start = 0; start < file.size; start += HASH_READ_BYTES) {
      const end = Math.min(start + HASH_READ_BYTES, file.size)
      const data = await file.slice(start, end).arrayBuffer()
      signal.throwIfAborted()
      hash.update(new Uint8Array(data))
      onProgress(end)
    }
    return toHex(hash.digest())
  } finally {
    hash.destroy()
  }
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
