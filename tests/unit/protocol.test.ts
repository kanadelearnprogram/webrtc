import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { blockCount, blockLength, BLOCK_BYTES, MAX_BLOCKS, parseControl, TAG_BYTES } from '../../src/shared/protocol'
import { createReceivedHash, decryptChunk, deriveIv, encryptChunk, hashFile, importKey, toHex } from '../../src/client/crypto'

const abort = () => new AbortController().signal

describe('分块与密码', () => {
  it.each([[0, 0], [1, 1], [BLOCK_BYTES, 1], [BLOCK_BYTES + 7, 2]])('文件大小 %i 对应精确块数 %i', (size, count) => {
    expect(blockCount(size)).toBe(count)
    if (count) expect(blockLength(size, count - 1)).toBe(size - (count - 1) * BLOCK_BYTES)
  })

  it('IV 使用 8 字节 nonce 和不重复的大端索引', () => {
    const nonce = new Uint8Array(8).fill(0xab)
    expect(toHex(deriveIv(nonce, 0))).toBe('abababababababab00000000')
    expect(toHex(deriveIv(nonce, 0x01020304))).toBe('abababababababab01020304')
    expect(toHex(deriveIv(nonce, MAX_BLOCKS - 1))).toBe('ababababababababffffffff')
    expect(() => deriveIv(nonce, MAX_BLOCKS)).toThrow(RangeError)
    expect(() => deriveIv(new Uint8Array(7), 0)).toThrow(RangeError)
  })

  it('AES-256-GCM 往返，拒绝修改后的密文与错误的 IV', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32))
    const nonce = crypto.getRandomValues(new Uint8Array(8))
    const data = new TextEncoder().encode('WebRTC 测试文件')
    const encrypt = await importKey(raw, 'encrypt')
    const decrypt = await importKey(raw, 'decrypt')
    const encrypted = await encryptChunk(encrypt, nonce, 7, data)
    expect(encrypted.byteLength).toBe(data.length + TAG_BYTES)
    expect(new Uint8Array(await decryptChunk(decrypt, nonce, 7, encrypted))).toEqual(data)
    await expect(decryptChunk(decrypt, nonce, 8, encrypted)).rejects.toThrow('解密失败')
    new Uint8Array(encrypted)[0] ^= 1
    await expect(decryptChunk(decrypt, nonce, 7, encrypted)).rejects.toThrow('解密失败')
  })

  it.each([0, 7, 8 * 1024 * 1024 + 23])('大小 %i 的发送和接收 SHA-256 与 Node 一致', async (size) => {
    const bytes = new Uint8Array(size).fill(0xa5)
    const expected = createHash('sha256').update(bytes).digest('hex')
    expect(await hashFile(new Blob([bytes]), abort(), () => {})).toBe(expected)
    const received = createReceivedHash(size)
    for (let offset = 0; offset < size; offset += BLOCK_BYTES) received.update(bytes.slice(offset, offset + BLOCK_BYTES).buffer, offset)
    await expect(received.verify(expected)).resolves.toBe(expected)
    received.dispose()
  })

  it('SHA-256 不匹配时拒绝提交', async () => {
    const received = createReceivedHash(1)
    received.update(Uint8Array.of(42).buffer, 0)
    await expect(received.verify('0'.repeat(64))).rejects.toThrow('SHA-256 校验失败')
    received.dispose()
  })

  it('拒绝与文件大小不匹配的元数据和无效密钥', () => {
    expect(() => parseControl(JSON.stringify({
      type: 'meta', version: 1, name: 'a', mime: '', size: 1, blocks: 0, blockBytes: BLOCK_BYTES,
      sha256: '0'.repeat(64), nonce: '0'.repeat(16),
    }))).toThrow('无效')
    expect(() => parseControl('{"type":"key","key":"00"}')).toThrow('无效')
  })

  it('兼容基础 ready 并校验可选能力和探测编号', () => {
    expect(parseControl('{"type":"ready"}').type).toBe('ready')
    expect(parseControl('{"type":"ready","adaptive":true}')).toEqual({ type: 'ready', adaptive: true })
    expect(parseControl('{"type":"pong","id":7}')).toEqual({ type: 'pong', id: 7 })
    expect(() => parseControl('{"type":"ready","adaptive":"yes"}')).toThrow('无效')
    expect(() => parseControl('{"type":"ping","id":0}')).toThrow('无效')
  })
})
