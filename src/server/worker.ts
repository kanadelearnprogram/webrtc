import assets from 'virtual:sites-assets'
import { ROOM_API } from '../shared/protocol'
import { handleHttpSignal, type SignalDatabase } from './http-signaling'
import { handleRoomSocket, notifyRoomClosed, type RoomEnv } from './room-do'

export { RoomDurableObject } from './room-do'

const ROOM_SOCKET = /^\/api\/webrtc\/rooms\/([A-Z0-9]{6})\/ws$/
const ROOM_LEAVE = /^\/api\/webrtc\/rooms\/([A-Z0-9]{6})\/leave$/

export interface Env extends RoomEnv {
  DB?: SignalDatabase
  ROOMS?: DurableObjectNamespace
}

interface Context {
  waitUntil(promise: Promise<unknown>): void
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const path = new URL(request.url).pathname
    // Push signalling: create/join stay HTTP+D1 (membership/token semantics unchanged), then
    // each member upgrades to a per-room Durable Object WebSocket for relay + paired events.
    const socket = ROOM_SOCKET.exec(path)
    if (socket && (request.headers.get('Upgrade') ?? '').toLowerCase() === 'websocket') {
      return handleRoomSocket(request, env, socket[1])
    }
    if (path === ROOM_API || path.startsWith(ROOM_API + '/')) {
      if (!env.DB) return Response.json({ type: 'error', code: 'signaling-unavailable' }, { status: 503 })
      const response = await handleHttpSignal(request, env.DB)
      // Leave closes the room over HTTP: wake its DO so any live WebSocket peer gets
      // peer-disconnected immediately instead of waiting for the socket to die.
      const leave = ROOM_LEAVE.exec(path)
      if (leave && request.method === 'POST' && response.ok) ctx.waitUntil(notifyRoomClosed(env, leave[1]))
      return response
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    const filename = path === '/' ? '/index.html' : path
    if (!Object.hasOwn(assets, filename)) return new Response('Not found', { status: 404 })
    const contentType = filename.endsWith('.js') ? 'text/javascript'
      : filename.endsWith('.css') ? 'text/css' : 'text/html'
    return new Response(request.method === 'HEAD' ? null : assets[filename], {
      headers: {
        'Content-Type': contentType + '; charset=utf-8',
        'Cache-Control': contentType === 'text/html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      },
    })
  },
}
