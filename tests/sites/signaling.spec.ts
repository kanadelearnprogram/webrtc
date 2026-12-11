import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { ROOM_API, ROOM_TOKEN_HEADER, type RoomMembership, type SignalInbox } from '../../src/shared/protocol'

test('D1 原子占用接收席位，按成员和游标读取信令', async ({ request }) => {
  const created = await request.post(ROOM_API, { data: {} })
  expect(created.status()).toBe(201)
  const sender: RoomMembership = await created.json()
  expect(sender.code).toMatch(/^[A-Z0-9]{6}$/)
  const roomPath = ROOM_API + '/' + sender.code
  const signals = roomPath + '/signals'
  const [a, b] = await Promise.all([
    request.post(roomPath + '/join', { data: {} }),
    request.post(roomPath + '/join', { data: {} }),
  ])
  expect([a.status(), b.status()].sort()).toEqual([200, 409])
  const receiver: RoomMembership = await (a.ok() ? a : b).json()
  expect(receiver.token).not.toBe(sender.token)
  const senderHeaders = { [ROOM_TOKEN_HEADER]: sender.token }
  const receiverHeaders = { [ROOM_TOKEN_HEADER]: receiver.token }
  expect((await request.get(signals)).status()).toBe(401)
  expect((await request.get(signals, { headers: { [ROOM_TOKEN_HEADER]: randomUUID() } })).status()).toBe(404)
  expect((await request.post(signals, { headers: receiverHeaders, data: { type: 'offer', sdp: 'v=0' } })).status()).toBe(400)
  expect((await request.post(signals, { headers: senderHeaders, data: { type: 'key', key: 'not signaling' } })).status()).toBe(400)
  for (const signal of [
    { type: 'offer', sdp: 'v=0', extra: 'ignored' },
    { type: 'ice-candidate', candidate: { candidate: 'candidate:test', sdpMid: '0' } },
  ]) {
    expect((await request.post(signals, { headers: senderHeaders, data: signal })).ok()).toBe(true)
  }
  const inbox: SignalInbox = await (await request.get(signals, { headers: receiverHeaders })).json()
  expect(inbox.paired).toBe(true)
  expect(inbox.messages.map(({ signal }) => signal)).toEqual([
    { type: 'offer', sdp: 'v=0' },
    { type: 'ice-candidate', candidate: { candidate: 'candidate:test', sdpMid: '0' } },
  ])
  expect(inbox.messages[1].seq).toBeGreaterThan(inbox.messages[0].seq)
  const later: SignalInbox = await (await request.get(signals + '?after=' + inbox.messages[0].seq, {
    headers: receiverHeaders,
  })).json()
  expect(later.messages).toEqual(inbox.messages.slice(1))
  expect(await (await request.get(signals, { headers: senderHeaders })).json())
    .toMatchObject({ paired: true, messages: [] })
  expect((await request.post(roomPath + '/leave', { headers: receiverHeaders, data: {} })).ok()).toBe(true)
  expect(await (await request.get(signals, { headers: senderHeaders })).json()).toMatchObject({ closed: true })
})

test('Durable Object WebSocket 推送完成握手与加密传输', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  const posts: (Record<string, unknown> | null)[] = []
  const sockets: string[] = []
  const relayed: (Record<string, unknown> | null)[] = []
  for (const page of [sender, receiver]) {
    page.on('websocket', (socket) => {
      sockets.push(socket.url())
      socket.on('framesent', (frame) => {
        try { relayed.push(JSON.parse(String(frame.payload))) } catch { /* framed binary control? */ }
      })
    })
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/signals')) {
        posts.push(request.postDataJSON())
      }
    })
  }
  await Promise.all([sender.goto('/'), receiver.goto('/')])
  const data = randomBytes(1024 * 1024)
  await sender.locator('#send-file').setInputFiles({ name: 'sites-check.bin', mimeType: 'application/octet-stream', buffer: data })
  await sender.locator('#send-form button').click()
  const code = sender.locator('#room-code')
  await expect(code).toHaveText(/^[A-Z0-9]{6}$/)
  await receiver.locator('#memory-download').check()
  await receiver.locator('#join-code').fill((await code.textContent())!)
  const downloaded = receiver.waitForEvent('download')
  await receiver.locator('#receive-form button').click()
  expect(await readFile((await (await downloaded).path())!)).toEqual(data)
  const hash = createHash('sha256').update(data).digest('hex')
  await expect(receiver.locator('#verified-hash')).toHaveText(hash)
  await expect(sender.locator('#status')).toHaveText('接收方已通过校验')
  // Push path: both peers upgrade to their room Durable Object, offer/answer are pushed over
  // the socket instead of POSTed to the HTTP signalling API.
  expect(sockets).toHaveLength(2)
  expect(sockets.every((url) => /\/api\/webrtc\/rooms\/[A-Z0-9]{6}\/ws\?token=/.test(url))).toBe(true)
  expect(relayed.map((message) => message?.type)).toEqual(expect.arrayContaining(['offer', 'answer']))
  expect(posts).toEqual([])
})

test('Durable Object WebSocket 不可用时回退到 HTTP 长轮询', async ({ page: sender, context }) => {
  const receiver = await context.newPage()
  const polls: string[] = []
  for (const page of [sender, receiver]) {
    // Simulate an older deployment without the DO route: reject every WS upgrade, the client
    // must transparently continue on the round-2 long-poll path.
    await page.routeWebSocket(/\/api\/webrtc\/rooms\/[A-Z0-9]{6}\/ws/, (socket) => { socket.close() })
    page.on('request', (request) => {
      if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/signals')) polls.push(request.url())
    })
  }
  await Promise.all([sender.goto('/'), receiver.goto('/')])
  const data = randomBytes(64 * 1024)
  await sender.locator('#send-file').setInputFiles({ name: 'fallback-check.bin', mimeType: 'application/octet-stream', buffer: data })
  await sender.locator('#send-form button').click()
  const code = sender.locator('#room-code')
  await expect(code).toHaveText(/^[A-Z0-9]{6}$/)
  await receiver.locator('#memory-download').check()
  await receiver.locator('#join-code').fill((await code.textContent())!)
  const downloaded = receiver.waitForEvent('download')
  await receiver.locator('#receive-form button').click()
  expect(await readFile((await (await downloaded).path())!)).toEqual(data)
  await expect(receiver.locator('#verified-hash')).toHaveText(createHash('sha256').update(data).digest('hex'))
  expect(polls.some((url) => url.includes('wait='))).toBe(true)
})
