import { randomInt } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Http2SecureServer } from 'node:http2'
import { isIPv4 } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { readSignalRequest, type SignalRequest, type SignalResponse } from '../shared/protocol'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

/**
 * Optional cluster/shard mode for the signaling server. All fields default to
 * single-process behavior: when `shard` is absent room codes are generated
 * exactly as before and no hook is invoked.
 *
 * - `shard`: run this process as one shard of a clustered deployment. Room
 *   codes get a deterministic first character derived from the shard index
 *   (still 6 chars of the same A-Z0-9 alphabet), so a thin front router can
 *   map a room code to its owning shard before the create announcement is
 *   processed. Room affinity itself never changes: a room always lives on
 *   exactly one worker for its whole lifetime.
 * - `onRoomCreated` / `onRoomClosed`: ownership notifications for the
 *   router's room -> shard registry (e.g. forwarded over child-process IPC).
 */
export type SignalingShard = { index: number; count: number }
export type SignalingOptions = {
  shard?: SignalingShard
  onRoomCreated?: (code: string) => void
  onRoomClosed?: (code: string) => void
}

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

function send(socket: WebSocket | undefined, message: SignalResponse) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
}

export function attachSignaling(server: Server | Http2SecureServer, options: SignalingOptions = {}) {
  const rooms = new Map<string, Room>()
  const peersAlive = new WeakSet<WebSocket>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  server.on('upgrade', (request, socket, head) => {
    // Accept '/signal' with an optional query string (cluster routers and
    // sharded clients append '?room=CODE'). Plain '/signal' is unchanged.
    if (request.url?.split('?', 1)[0] !== '/signal') return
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
        request = readSignalRequest(JSON.parse(data.toString()))
      } catch {
        return invalid()
      }
      if (!request) return invalid()

      if (request.type === 'create') {
        if (room) return invalid()
        let code: string
        if (options.shard) {
          const prefix = ALPHABET[options.shard.index % ALPHABET.length]!
          const suffixLength = 5
          do {
            code = prefix + Array.from({ length: suffixLength }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
          } while (rooms.has(code))
        } else {
          do {
            code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
          } while (rooms.has(code))
        }
        room = { code, sender: peer }
        rooms.set(code, room)
        options.onRoomCreated?.(code)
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
      options.onRoomClosed?.(room.code)
      send((room.sender === peer ? room.receiver : room.sender)?.socket, { type: 'peer-disconnected' })
    })
  })
  return wss
}
