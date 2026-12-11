
// Memory-study server child: WS signaling or HTTP signaling behind real node:http, with IPC memory snapshots.
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import v8 from 'node:v8'
import { createDb } from './lib/sqlite-db.mjs'

const bundlePath = process.argv[2]
const mode = process.env.MODE || 'ws'
let server, wss
let db
const socketCount = () => (server && server._connections) || 0
function snap(gc) {
  if (gc === true) { try { global.gc(); global.gc() } catch {} }
  const mem = process.memoryUsage()
  const hs = v8.getHeapStatistics()
  const spaces = {}
  for (const s of v8.getHeapSpaceStatistics()) spaces[s.space_name] = { size: s.space_size, used: s.space_used_size }
  return {
    mem: { rss: mem.rss, heapTotal: mem.heapTotal, heapUsed: mem.heapUsed, external: mem.external, arrayBuffers: mem.arrayBuffers },
    heap: { total_heap_size: hs.total_heap_size, used_heap_size: hs.used_heap_size, external_memory: hs.external_memory, malloced_memory: hs.malloced_memory, number_of_native_contexts: hs.number_of_native_contexts },
    spaces, sockets: socketCount(), wsClients: wss ? wss.clients.size : 0,
    activeResources: process.getActiveResourcesInfo().length,
    cpu: process.cpuUsage(), elu: performance.eventLoopUtilization(), uptime: process.uptime(),
  }
}
if (mode === 'ws') {
  const mod = await import(pathToFileURL(bundlePath).href)
  server = createServer((req, res) => { res.statusCode = 404; res.end('nope') })
  wss = mod.attachSignaling(server)
} else if (mode === 'http') {
  const mod = await import(pathToFileURL(bundlePath).href)
  const handle = mod.handleHttpSignal
  db = createDb()
  server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks)
      const h = {}
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) h[k] = Array.isArray(v) ? v.join(', ') : v
      const request = new Request('http://127.0.0.1' + (req.url || '/'), { method: req.method, headers: h, body })
      const response = await handle(request, db)
      const buf = Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(buf)
    } catch (e) { res.statusCode = 500; res.end(String(e && e.message)) }
  })
} else if (mode === 'bare') {
  server = createServer((req, res) => { res.statusCode = 200; res.end('ok') })
} else {
  server = createServer(() => {})
}
server.keepAliveTimeout = 15000
server.listen(0, '127.0.0.1', () => {
  process.send && process.send({ type: 'ready', port: server.address().port, pid: process.pid, mode })
})
process.on('message', async (msg) => {
  if (!msg || !msg.cmd) return
  if (msg.cmd === 'snap') process.send({ type: 'mem', id: msg.id, ...snap(msg.gc) })
  else if (msg.cmd === 'stop') { try { server.close() } catch {}; setTimeout(() => process.exit(0), 50).unref() }
})
process.on('uncaughtException', (e) => { process.send && process.send({ type: 'crash', error: String(e && e.stack) }); process.exit(1) })
