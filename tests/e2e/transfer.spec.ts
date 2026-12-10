import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import { devices, expect, test, type Page } from '@playwright/test'
import { BLOCK_BYTES, HIGH_WATERMARK, TAG_BYTES } from '../../src/shared/protocol'

const MIB = 1024 ** 2
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function createRoom(sender: Page, file: string | { name: string; mimeType: string; buffer: Buffer }, adaptive = false) {
  await sender.goto('/')
  await sender.locator('#adaptive').setChecked(adaptive)
  await sender.locator('#send-file').setInputFiles(file)
  await sender.getByRole('button', { name: '创建房间' }).click()
  const code = sender.locator('#room-code')
  await expect(code).toHaveText(/^[A-Z0-9]{6}$/, { timeout: 30_000 })
  return (await code.textContent())!
}

async function joinRoom(receiver: Page, code: string, memory = false, adaptive = false) {
  await receiver.goto('/')
  await receiver.locator('#adaptive').setChecked(adaptive)
  if (memory) await receiver.locator('#memory-download').check()
  await receiver.locator('#join-code').fill(code)
  await receiver.getByRole('button', { name: '加入房间' }).click()
}

function captureSignaling(page: Page, frames: Array<string | Buffer>) {
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/signal') return
    socket.on('framesent', ({ payload }) => frames.push(payload))
    socket.on('framereceived', ({ payload }) => frames.push(payload))
  })
}

test.describe('手机文件选择', () => {
  const { defaultBrowserType, ...pixel } = devices['Pixel 7']
  test.use(pixel)

  test('回到网页后显示已选文件并可创建房间', async ({ page }) => {
    await page.goto('/')
    const input = page.getByLabel('选择要发送的文件')
    const selection = page.locator('#file-selection')
    const create = page.getByRole('button', { name: '创建房间' })

    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      input.tap({ position: { x: 30, y: 18 } }),
    ])
    const name = '手机选择的文件名需要能在窄屏上完整查看.txt'
    await picker.setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('test') })
    await expect(selection).toHaveText('已选文件：' + name + ' · 4 B')
    await create.tap()
    await expect(page.locator('#room-code')).toHaveText(/^[A-Z0-9]{6}$/)

    await page.reload()
    await create.tap()
    await expect(selection).toContainText('未收到文件')
  })
})

test('1 MiB 随机文件经过加密 DataChannel，下载与 SHA-256 一致', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  const data = randomBytes(MIB)
  const expected = sha(data)
  const frames: Array<string | Buffer> = []
  captureSignaling(sender, frames)
  captureSignaling(receiver, frames)
  await sender.addInitScript(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
    RTCDataChannel.prototype.send = function (data: unknown) {
      if (data instanceof ArrayBuffer && !document.body.dataset.firstCipher) {
        document.body.dataset.firstCipher = JSON.stringify(Array.from(new Uint8Array(data, 0, 64)))
        document.body.dataset.firstCipherLength = String(data.byteLength)
      }
      send.call(this, data)
    }
  })
  const code = await createRoom(sender, { name: 'random.bin', mimeType: 'application/octet-stream', buffer: data })
  const downloading = receiver.waitForEvent('download')
  await joinRoom(receiver, code, true)
  await expect(receiver.locator('#file-info')).toContainText('random.bin')
  const download = await downloading
  expect(download.suggestedFilename()).toBe('random.bin')
  const hash = createHash('sha256')
  for await (const part of createReadStream((await download.path())!)) hash.update(part)
  expect(hash.digest('hex')).toBe(expected)
  await expect(receiver.locator('#verified-hash')).toHaveText(expected)
  await expect(sender.locator('#status')).toHaveText('接收方已通过校验')
  const firstLength = Number(await sender.locator('body').getAttribute('data-first-cipher-length'))
  expect(firstLength).toBeGreaterThanOrEqual(BLOCK_BYTES)
  expect(firstLength).toBeLessThanOrEqual(BLOCK_BYTES + TAG_BYTES)
  expect(await sender.locator('body').getAttribute('data-first-cipher')).not.toBe(JSON.stringify([...data.subarray(0, 64)]))
  expect(frames.length).toBeGreaterThan(5)
  for (const frame of frames) {
    expect(typeof frame).toBe('string')
    expect(['create', 'created', 'join', 'paired', 'offer', 'answer', 'ice-candidate', 'peer-disconnected'])
      .toContain(JSON.parse(String(frame)).type)
    expect(String(frame)).not.toContain(expected)
  }
})

for (const mib of [100, 500]) {
  test(mib + ' MiB 通过 File System Access 流式保存，完整复核', async ({ page: sender, context }, info) => {
    test.setTimeout(240_000)
    const path = info.outputPath('large-' + mib + '.bin')
    await mkdir(dirname(path), { recursive: true })
    const file = await open(path, 'w')
    const hash = createHash('sha256')
    const expectedPieces: string[] = []
    try {
      for (let i = 0; i < mib; i++) {
        const bytes = randomBytes(MIB)
        hash.update(bytes)
        expectedPieces.push(sha(bytes))
        await file.writeFile(bytes)
      }
    } finally {
      await file.close()
    }
    const expected = hash.digest('hex')
    const receiver = await context.newPage()
    await receiver.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', {
        configurable: true,
        value: async () => (await navigator.storage.getDirectory()).getFileHandle('received.bin', { create: true }),
      })
    })
    const adaptive = mib === 500
    const code = await createRoom(sender, path, adaptive)
    await joinRoom(receiver, code, false, adaptive)
    await receiver.getByRole('button', { name: '选择保存位置' }).click()
    await expect(receiver.locator('#status')).toHaveText('校验通过，文件已保存', { timeout: 190_000 })
    await expect(receiver.locator('#verified-hash')).toHaveText(expected)
    await expect(sender.locator('#status')).toHaveText('接收方已通过校验')
    const peak = Number(await sender.locator('#buffer-peak').getAttribute('data-bytes'))
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(HIGH_WATERMARK)
    const saved = await receiver.evaluate(async (step) => {
      const root = await navigator.storage.getDirectory()
      const file = await (await root.getFileHandle('received.bin')).getFile()
      const pieces: string[] = []
      for (let offset = 0; offset < file.size; offset += step) {
        const bytes = await file.slice(offset, offset + step).arrayBuffer()
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
        pieces.push(Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''))
      }
      return { size: file.size, pieces }
    }, MIB)
    expect(saved).toEqual({ size: mib * MIB, pieces: expectedPieces })
    await info.attach('发送缓冲峰值', { body: String(peak) + ' B', contentType: 'text/plain' })
    console.log(mib + ' MiB 发送缓冲峰值 ' + peak + ' B')
    await receiver.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('received.bin'))
  })
}

test('不存在的房间、房间满、关页断线与取消均有提示', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  const third = await context.newPage()
  await joinRoom(third, 'ABC123')
  await expect(third.locator('#status')).toContainText('房间不存在')
  const file = { name: 'cancel.txt', mimeType: 'text/plain', buffer: Buffer.from('test') }
  let code = await createRoom(sender, file)
  await joinRoom(receiver, code)
  await expect(receiver.locator('#pick-location')).toBeVisible()
  await joinRoom(third, code)
  await expect(third.locator('#status')).toHaveText('房间已满')
  await receiver.close()
  await expect(sender.locator('#status')).toContainText('已断开')
  code = await createRoom(sender, file)
  await joinRoom(third, code)
  await expect(third.locator('#pick-location')).toBeVisible()
  await sender.getByRole('button', { name: '取消传输' }).click()
  await expect(sender.locator('#status')).toHaveText('已取消传输')
  await expect(third.locator('#status')).toHaveText('对端已取消传输')
})

test('SHA-256 不匹配时双方报错，接收端不下载', async ({ page: sender, context }) => {
  await sender.addInitScript(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
    RTCDataChannel.prototype.send = function (data: unknown) {
      if (typeof data === 'string') {
        const message = JSON.parse(data)
        if (message.type === 'meta') data = JSON.stringify({ ...message, sha256: '0'.repeat(64) })
      }
      send.call(this, data)
    }
  })
  const receiver = await context.newPage()
  let downloaded = false
  receiver.on('download', () => { downloaded = true })
  const code = await createRoom(sender, { name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
  await joinRoom(receiver, code, true)
  await expect(receiver.locator('#status')).toContainText('SHA-256 校验失败')
  await expect(sender.locator('#status')).toContainText('对端错误')
  await expect(receiver.locator('#download')).toBeHidden()
  expect(downloaded).toBe(false)
})

test('被篡改的密文触发解密错误', async ({ page: sender, context }) => {
  await sender.addInitScript(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
    RTCDataChannel.prototype.send = function (data: unknown) {
      if (data instanceof ArrayBuffer) {
        const changed = data.slice(0)
        new Uint8Array(changed)[0] ^= 1
        data = changed
      }
      send.call(this, data)
    }
  })
  const receiver = await context.newPage()
  const code = await createRoom(sender, { name: 'cipher.bin', mimeType: 'application/octet-stream', buffer: randomBytes(512) })
  await joinRoom(receiver, code, true)
  await expect(receiver.locator('#status')).toContainText('文件块解密失败')
  await expect(sender.locator('#status')).toContainText('对端错误')
  await expect(receiver.locator('#download')).toBeHidden()
})

test('有密文块在途时取消，双方停止且接收端不下载', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  await receiver.addInitScript(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
    RTCDataChannel.prototype.send = function (data: unknown) {
      if (typeof data === 'string' && JSON.parse(data).type === 'ack') return
      send.call(this, data)
    }
  })
  const code = await createRoom(sender, { name: 'stop.bin', mimeType: 'application/octet-stream', buffer: randomBytes(MIB) })
  await joinRoom(receiver, code, true)
  await expect.poll(() => receiver.locator('#progress').evaluate((bar: HTMLProgressElement) => bar.value)).toBeGreaterThan(0)
  await receiver.getByRole('button', { name: '取消传输' }).click()
  await expect(receiver.locator('#status')).toHaveText('已取消传输')
  await expect(sender.locator('#status')).toHaveText('对端已取消传输')
  await expect(receiver.locator('#download')).toBeHidden()
})

for (const [adaptive, title] of [[true, '双方开启'], [false, '接收方关闭']] as const) {
  test('扩展协商 · ' + title, async ({ page: sender, context }) => {
    await sender.addInitScript(() => {
      const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
      RTCDataChannel.prototype.send = function (data: unknown) {
        if (typeof data === 'string' && JSON.parse(data).type === 'ping') document.body.dataset.probe = 'sent'
        send.call(this, data)
      }
    })
    const receiver = await context.newPage()
    const empty = Buffer.alloc(0)
    const code = await createRoom(sender, { name: 'empty.bin', mimeType: 'application/octet-stream', buffer: empty }, true)
    const downloading = receiver.waitForEvent('download')
    await joinRoom(receiver, code, true, adaptive)
    await downloading
    await expect(receiver.locator('#verified-hash')).toHaveText(sha(empty))
    await expect(sender.locator('#status')).toHaveText('接收方已通过校验')
    await expect(sender.locator('#window-size')).toHaveText(adaptive ? '自适应 · 8 块' : '固定 · 8 块')
    expect(await sender.locator('body').getAttribute('data-probe')).toBe(adaptive ? 'sent' : null)
  })
}

test('探测超时回退到固定发送窗口并完成传输', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  await receiver.addInitScript(() => {
    const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void
    RTCDataChannel.prototype.send = function (data: unknown) {
      if (typeof data === 'string') {
        const type = JSON.parse(data).type
        if (type === 'pong') return
        if (type === 'ack' || type === 'verified') {
          setTimeout(() => send.call(this, data), 2300)
          return
        }
      }
      send.call(this, data)
    }
  })
  const data = randomBytes(MIB)
  const code = await createRoom(sender, { name: 'fallback.bin', mimeType: 'application/octet-stream', buffer: data }, true)
  await joinRoom(receiver, code, true, true)
  await expect(sender.locator('#window-size')).toHaveText('自适应 · 8 块')
  await expect(sender.locator('#window-size')).toHaveText('固定 · 8 块')
  await expect(sender.locator('#status')).toHaveText('接收方已通过校验', { timeout: 15_000 })
  await expect(receiver.locator('#verified-hash')).toHaveText(sha(data))
})

test('缺少 WebRTC 时显示兼容性提示', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }))
  await page.goto('/')
  await expect(page.locator('#unsupported')).toContainText('WebRTC 和 WebCrypto')
  await expect(page.getByRole('button', { name: '创建房间' })).toBeDisabled()
})
