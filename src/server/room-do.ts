import { readSignalRequest, type Relay, type SignalResponse } from '../shared/protocol'
import type { SignalDatabase } from './http-signaling'

const MAX_SIGNALS = 256
const MAX_JSON_BYTES = 128 * 1024
const ROOM_TTL_MS = 10 * 60_000
const TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

type Role = 'sender' | 'receiver'
type Attachment = { role: Role }
type RoomMeta = { code: string; expiresAt: number; closed: boolean; signals: number }
type RoomRow = { id: string; sender_hash: string; receiver_hash: string | null; closed: number; expires_at: number }

export interface RoomEnv {
  DB?: SignalDatabase
  ROOMS?: DurableObjectNamespace
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function tokenHash(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Validates the room token against D1 (same auth semantics as the HTTP signalling path), then
// forwards the WebSocket upgrade to the room's Durable Object. Only the Worker can reach the DO.
export async function handleRoomSocket(request: Request, env: RoomEnv, code: string): Promise<Response> {
  if (!env.DB || !env.ROOMS) return json({ type: 'error', code: 'signaling-unavailable' }, 503)
  const token = new URL(request.url).searchParams.get('token')
  if (!token || !TOKEN.test(token)) return json({ type: 'error', code: 'unauthorized' }, 401)
  const hash = await tokenHash(token)
  const now = Date.now()
  const room = await env.DB.prepare(`SELECT id, sender_hash, receiver_hash, closed, expires_at
    FROM webrtc_rooms WHERE code = ? AND expires_at > ? AND (sender_hash = ? OR receiver_hash = ?)`)
    .bind(code, now, hash, hash).first<RoomRow>()
  if (!room || room.closed === 1) return json({ type: 'error', code: 'room-not-found' }, 404)
  const role: Role = room.sender_hash === hash ? 'sender' : 'receiver'
  const headers = new Headers(request.headers)
  headers.set('x-room-role', role)
  headers.set('x-room-id', room.id)
  headers.set('x-room-code', code)
  headers.set('x-room-expires', String(room.expires_at))
  return env.ROOMS.get(env.ROOMS.idFromName(room.id)).fetch(new Request(request, { headers }))
}

// Tell the DO the room was closed over HTTP (leave/peer disconnect) so live WebSockets are
// notified and cleaned up. Fire-and-forget from the Worker via ctx.waitUntil.
export async function notifyRoomClosed(env: RoomEnv, code: string): Promise<void> {
  if (!env.ROOMS) return
  try {
    await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request('https://room/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'closed' }),
    }))
  } catch { /* best effort */ }
}

// One Durable Object per room. WebSocket Hibernation keeps the sockets alive while the isolate
// can be evicted; runtime callbacks (webSocketMessage/webSocketClose/alarm) revive it on demand,
// so idle rooms cost no wall-clock CPU. If the peer is already connected, relay is immediate:
// no polling interval and no D1 round-trip on the relay path.
export class RoomDurableObject {
  private readonly state: DurableObjectState
  private meta: RoomMeta | undefined

  constructor(state: DurableObjectState) {
    this.state = state
  }

  private async loadMeta(): Promise<RoomMeta | undefined> {
    if (!this.meta) this.meta = await this.state.storage.get<RoomMeta>('meta')
    return this.meta
  }

  private sockets(role: Role) {
    return this.state.getWebSockets(role)
  }

  private send(ws: WebSocket, message: SignalResponse) {
    try { ws.send(JSON.stringify(message)) } catch { /* socket already gone */ }
  }

  private peerOf(role: Role) {
    return this.sockets(role === 'sender' ? 'receiver' : 'sender')
  }

  async fetch(request: Request): Promise<Response> {
    // The Worker forwards the original upgrade request, so the DO sees the public room URL;
    // detect the signalling upgrade by the role header the Worker set after token validation.
    if (request.headers.has('x-room-role')) return this.connect(request)
    const url = new URL(request.url)
    if (url.pathname.endsWith('/notify') && request.method === 'POST') {
      const body = await request.json().catch(() => null) as { type?: string } | null
      if (body?.type === 'closed') {
        await this.closeRoom(true)
        return json({ ok: true })
      }
      return json({ ok: true })
    }
    return json({ type: 'error', code: 'not-found' }, 404)
  }

  private async connect(request: Request): Promise<Response> {
    const role = request.headers.get('x-room-role')
    const code = request.headers.get('x-room-code') ?? ''
    const roomId = request.headers.get('x-room-id') ?? ''
    const expiresAt = Number(request.headers.get('x-room-expires') ?? 0)
    if (role !== 'sender' && role !== 'receiver') return json({ type: 'error', code: 'invalid-message' }, 400)
    if (!roomId || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
      return json({ type: 'error', code: 'room-not-found' }, 404)
    }
    const meta = await this.loadMeta()
    if (meta?.closed) return json({ type: 'error', code: 'room-not-found' }, 404)
    if (!meta) {
      this.meta = { code, expiresAt, closed: false, signals: 0 }
      await this.state.storage.put('meta', this.meta)
      await this.state.storage.setAlarm(Math.min(expiresAt, Date.now() + ROOM_TTL_MS))
    }
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    this.state.acceptWebSocket(server, [role])
    server.serializeAttachment({ role } satisfies Attachment)
    // Pair on the second connection: the still-waiting side no longer polls for it.
    if (this.sockets('sender').length > 0 && this.sockets('receiver').length > 0) {
      for (const socket of [...this.sockets('sender'), ...this.sockets('receiver')]) this.send(socket, { type: 'paired' })
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null
    const role = attachment?.role
    if (role !== 'sender' && role !== 'receiver') return
    if (typeof message !== 'string') { this.send(ws, { type: 'error', code: 'invalid-message' }); return }
    if (message.length > MAX_JSON_BYTES) { this.send(ws, { type: 'error', code: 'invalid-message' }); return }
    let parsed: unknown
    try { parsed = JSON.parse(message) } catch { this.send(ws, { type: 'error', code: 'invalid-message' }); return }
    const signal = readSignalRequest(parsed)
    if (!signal || signal.type === 'create' || signal.type === 'join') {
      this.send(ws, { type: 'error', code: 'invalid-message' })
      return
    }
    // Same role rules as the HTTP relay: offer only from the sender, answer only from the receiver.
    if ((signal.type === 'offer' && role !== 'sender') || (signal.type === 'answer' && role !== 'receiver')) {
      this.send(ws, { type: 'error', code: 'invalid-message' })
      return
    }
    const meta = await this.loadMeta()
    const signals = this.meta?.signals ?? 0
    if (signals >= MAX_SIGNALS) { this.send(ws, { type: 'error', code: 'invalid-message' }); return }
    this.meta = { ...(this.meta ?? meta ?? { code: '', expiresAt: 0, closed: false, signals: 0 }), signals: signals + 1 }
    for (const peer of this.peerOf(role)) this.send(peer, signal as Relay)
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    try { ws.close(code, reason) } catch { /* already closed */ }
    await this.notifyPeer(ws)
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.notifyPeer(ws)
  }

  private async notifyPeer(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null
    const role = attachment?.role
    if (role !== 'sender' && role !== 'receiver') return
    const meta = await this.loadMeta()
    if (meta?.closed) return
    for (const peer of this.peerOf(role)) this.send(peer, { type: 'peer-disconnected' })
  }

  async alarm(): Promise<void> {
    await this.closeRoom(true)
  }

  private async closeRoom(deleteStorage: boolean): Promise<void> {
    const meta = await this.loadMeta()
    if (meta && !meta.closed) {
      meta.closed = true
      await this.state.storage.put('meta', meta)
    }
    for (const socket of [...this.sockets('sender'), ...this.sockets('receiver')]) {
      this.send(socket, { type: 'peer-disconnected' })
      try { socket.close(1000, 'closed') } catch { /* already closed */ }
    }
    if (deleteStorage) {
      await this.state.storage.deleteAll()
      this.meta = undefined
    }
  }
}
