
// Bench server child process: baseline/current http-signaling handler behind real node http.
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { createDb } from './lib/sqlite-db.mjs'

const bundlePath = process.argv[2]
const mod = await import(pathToFileURL(bundlePath).href)
const handle = mod.handleHttpSignal
const db = createDb()

const ROOM_API = '/api/webrtc/rooms'
const headers = { 'content-type': 'application/json' }
async function call(method, path, opts = {}) {
  const res = await handle(new Request('http://127.0.0.1' + path, {
    method, headers: { ...headers, ...(opts.headers || {}) }, body: opts.body,
  }), db)
  return { status: res.status, text: await res.text() }
}
const created = await call('POST', ROOM_API, { body: '{}' })
const { code, token } = JSON.parse(created.text)
const joined = await call('POST', ROOM_API + '/' + code + '/join', { body: '{}' })
const receiverToken = JSON.parse(joined.text).token
for (let i = 0; i < 8; i++) {
  await call('POST', ROOM_API + '/' + code + '/signals', {
    headers: { 'x-webrtc-room-token': token },
    body: JSON.stringify({ type: 'offer', sdp: 'warmup-' + i }),
  })
}
const inboxPath = ROOM_API + '/' + code + '/signals?after=8'

const cpuBase = process.cpuUsage()
const server = createServer(async (req, res) => {
  if (req.url === '/__stats') {
    const cpu = process.cpuUsage(cpuBase)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000, rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed, uptimeSec: process.uptime() }))
    return
  }
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks)
    const h = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v)
    const request = new Request('http://127.0.0.1' + (req.url || '/'), { method: req.method, headers: h, body })
    const response = await handle(request, db)
    const buf = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(buf)
  } catch (error) {
    res.statusCode = 500
    res.end(String(error && error.message))
  }
})
server.listen(0, '127.0.0.1', () => {
  const cpuStart = process.cpuUsage()
  process.on('SIGTERM', () => {
    const cpu = process.cpuUsage(cpuStart)
    server.close(() => {
      console.log('STATS ' + JSON.stringify({
        cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000),
        rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed,
        code, token, receiverToken, inboxPath,
      }))
      process.exit(0)
    })
  })
  console.log('READY ' + server.address().port + ' ' + JSON.stringify({ code, token, receiverToken, inboxPath }))
})