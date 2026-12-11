import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocket, type RawData } from 'ws'
import { expect, it, vi } from 'vitest'
import { attachSignaling } from '../../src/server/signaling'
import type { SignalResponse } from '../../src/shared/protocol'

function next(socket: WebSocket): Promise<SignalResponse> {
  return once(socket, 'message').then(([data]) => JSON.parse(data.toString()) as SignalResponse)
}

it('创建、配对、拒绝第三方、转发信令及断线回收', async () => {
  const http = createServer()
  const wss = attachSignaling(http)
  const sockets: WebSocket[] = []
  try {
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('无法获取端口')
    const connect = async (headers?: Record<string, string>) => {
      const socket = new WebSocket('ws://127.0.0.1:' + address.port + '/signal', { headers })
      sockets.push(socket)
      await once(socket, 'open')
      return socket
    }
    const [sender, receiver, third] = await Promise.all([
      connect(), connect({ 'x-webrtc-lan-endpoint': '192.168.18.8 192.168.18.20' }), connect(),
    ])
    sender.send('{"type":"create"}')
    const created = await next(sender)
    expect(created).toMatchObject({ type: 'created', code: expect.stringMatching(/^[A-Z0-9]{6}$/) })
    if (created.type !== 'created') throw new Error('房间创建失败')
    const join = JSON.stringify({ type: 'join', code: created.code })
    receiver.send(join)
    await expect(Promise.all([next(receiver), next(sender)])).resolves.toEqual([{ type: 'paired' }, { type: 'paired' }])
    third.send(join)
    await expect(next(third)).resolves.toEqual({ type: 'error', code: 'room-full' })
    third.send('bad-json')
    await expect(next(third)).resolves.toEqual({ type: 'error', code: 'invalid-message' })
    third.send(Buffer.from('crypto file contents'))
    await expect(next(third)).resolves.toEqual({ type: 'error', code: 'invalid-message' })
    sender.send('{"type":"offer","sdp":"v=0","file":"ignored"}')
    await expect(next(receiver)).resolves.toEqual({ type: 'offer', sdp: 'v=0' })
    receiver.send('{"type":"answer","sdp":"v=0"}')
    await expect(next(sender)).resolves.toEqual({ type: 'answer', sdp: 'v=0' })
    receiver.send('{"type":"ice-candidate","candidate":{"candidate":"candidate:test","sdpMid":"0"}}')
    await expect(next(sender)).resolves.toEqual({ type: 'ice-candidate', candidate: { candidate: 'candidate:test', sdpMid: '0' } })
    const masked = 'candidate:1 1 udp 2122260223 abc-def.local 55001 typ host'
    for (const [source, target, ip] of [[sender, receiver, '192.168.18.8'], [receiver, sender, '192.168.18.20']] as const) {
      const candidates: RTCIceCandidateInit[] = []
      const collect = (data: RawData) => {
        const message = JSON.parse(data.toString()) as SignalResponse
        if (message.type === 'ice-candidate') candidates.push(message.candidate)
      }
      target.on('message', collect)
      try {
        source.send(JSON.stringify({ type: 'ice-candidate', candidate: { candidate: masked, sdpMid: '0' } }))
        await vi.waitFor(() => expect(candidates).toEqual([
          { candidate: masked, sdpMid: '0' },
          { candidate: masked.replace('abc-def.local', ip), sdpMid: '0' },
        ]), { timeout: 500 })
      } finally {
        target.off('message', collect)
      }
    }
    receiver.close()
    await expect(next(sender)).resolves.toEqual({ type: 'peer-disconnected' })
    third.send(join)
    await expect(next(third)).resolves.toEqual({ type: 'error', code: 'room-not-found' })
  } finally {
    for (const socket of sockets) socket.terminate()
    wss.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  }
})
