import assets from 'virtual:sites-assets'
import { ROOM_API } from '../shared/protocol'
import { handleHttpSignal, type SignalDatabase } from './http-signaling'

export default {
  async fetch(request: Request, env: { DB?: SignalDatabase }): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === ROOM_API || path.startsWith(ROOM_API + '/')) {
      return env.DB
        ? handleHttpSignal(request, env.DB)
        : Response.json({ type: 'error', code: 'signaling-unavailable' }, { status: 503 })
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
