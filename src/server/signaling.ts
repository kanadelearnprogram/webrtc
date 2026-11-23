import { randomInt } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Http2SecureServer } from 'node:http2'
import { isIPv4 } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { isRecord, ROOM_CODE, type SignalRequest, type SignalResponse } from '../shared/protocol'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
type Peer = {
  socket: WebSocket
  local: boolean
  lan?: { host: string; address: string }
}
type Room = { code: string; sender: Peer; receiver?: Peer }

function identifyPeer(socket: WebSocket, request: IncomingMessage): Peer {
  const ip = request.socket.remoteAddress
  const loopback = ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1'
  const header = request.headers['x-webrtc-lan-endpoint']
  if (loopback && typeof header === 'string') {
    const [host, address, extra] = header.split(' ')
    if (!extra && isIPv4(host) && isIPv4(address)) return { socket, local: false, lan: { host, address } }
  }
  return { socket, local: loopback && header === undefined }
}

function directLanAddress(source: Peer, target: Peer): string | undefined {
  if (source.lan && (target.local || source.lan.host === target.lan?.host)) return source.lan.address
  if (source.local) return target.lan?.host
}

function directLanCandidate(candidate: RTCIceCandidateInit, address: string): RTCIceCandidateInit | undefined {
  const fields = candidate.candidate?.split(' ')
  if (!fields || !fields[0]?.startsWith('candidate:') || fields[1] !== '1'
    || fields[2]?.toLowerCase() !== 'udp' || !fields[4]?.toLowerCase().endsWith('.local')
    || fields[6] !== 'typ' || fields[7] !== 'host') return
  fields[4] = address
  return { ...candidate, candidate: fields.join(' ') }
}

function parseRequest(text: string): SignalRequest | undefined {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value)) return
  switch (value.type) {
    case 'create':
      return { type: 'create' }
    case 'join':
      if (typeof value.code === 'string' && ROOM_CODE.test(value.code)) return { type: 'join', code: value.code }
      break
    case 'offer':
    case 'answer':
      if (typeof value.sdp === 'string' && value.sdp.length > 0 && value.sdp.length <= 64 * 1024) {
        return { type: value.type, sdp: value.sdp }
      }
      break
    case 'ice-candidate': {
      if (!isRecord(value.candidate)) break
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value.candidate
      if (typeof candidate === 'string' && candidate.length <= 4096
        && (sdpMid == null || (typeof sdpMid === 'string' && sdpMid.length <= 256))
        && (sdpMLineIndex == null || (typeof sdpMLineIndex === 'number'
          && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535))
        && (usernameFragment == null || (typeof usernameFragment === 'string' && usernameFragment.length <= 256))) {
        return { type: 'ice-candidate', candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } }
      }
      break
    }
  }
}

function send(socket: WebSocket | undefined, message: SignalResponse) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
}

export function attachSignaling(server: Server | Http2SecureServer) {
  const rooms = new Map<string, Room>()
  const peersAlive = new WeakSet<WebSocket>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/signal') return
    wss.handleUpgrade(request, socket, head, (client) => wss.emit('connection', client, request))
  })
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!peersAlive.delete(socket)) socket.terminate()
      else if (socket.readyState === WebSocket.OPEN) socket.ping()
    }
  }, 30_000)
  heartbeat.unref()

  server.once('close', () => {
    for (const socket of wss.clients) socket.terminate()
    wss.close()
  })
  wss.once('close', () => clearInterval(heartbeat))

  wss.on('connection', (socket, upgradeRequest) => {
    const peer = identifyPeer(socket, upgradeRequest)
    let room: Room | undefined
    const invalid = () => send(socket, { type: 'error', code: 'invalid-message' })
    peersAlive.add(socket)
    socket.on('error', () => socket.terminate())
    socket.on('pong', () => peersAlive.add(socket))

    socket.on('message', (data, isBinary) => {
      if (isBinary) return invalid()
      let request: SignalRequest | undefined
      try {
        request = parseRequest(data.toString())
      } catch {
        return invalid()
      }
      if (!request) return invalid()

      if (request.type === 'create') {
        if (room) return invalid()
        let code: string
        do {
          code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
        } while (rooms.has(code))
        room = { code, sender: peer }
        rooms.set(code, room)
        return send(socket, { type: 'created', code })
      }
      if (request.type === 'join') {
        if (room) return invalid()
        const target = rooms.get(request.code)
        if (!target) return send(socket, { type: 'error', code: 'room-not-found' })
        if (target.receiver) return send(socket, { type: 'error', code: 'room-full' })
        room = target
        room.receiver = peer
        send(socket, { type: 'paired' })
        return send(room.sender.socket, { type: 'paired' })
      }

      if (!room?.receiver || rooms.get(room.code) !== room) return invalid()
      const isSender = room.sender === peer
      if ((request.type === 'offer' && !isSender) || (request.type === 'answer' && isSender)) return invalid()
      const target = isSender ? room.receiver : room.sender
      send(target.socket, request)
      if (request.type === 'ice-candidate') {
        const address = directLanAddress(peer, target)
        const candidate = address && directLanCandidate(request.candidate, address)
        if (candidate) send(target.socket, { type: 'ice-candidate', candidate })
      }
    })

    socket.on('close', () => {
      if (!room || rooms.get(room.code) !== room) return
      rooms.delete(room.code)
      send((room.sender === peer ? room.receiver : room.sender)?.socket, { type: 'peer-disconnected' })
    })
  })
  return wss
}
