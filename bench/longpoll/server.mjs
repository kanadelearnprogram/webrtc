import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDb } from '../worker/db.mjs'

const bundle = process.env.BENCH_SIGNALING_BUNDLE
const { handleHttpSignal } = await import(pathToFileURL(bundle || resolve('bench/longpoll/.build/http-after.mjs')).href)
const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const modelLatencyMs = Number(opt('model-latency', '0'))
const db = createDb({ modelLatencyMs })

let rssPeakKb = 0
const rssTimer = setInterval(() => { rssPeakKb = Math.max(rssPeakKb, process.memoryUsage.rss() / 1024) }, 25)
rssTimer.unref()
const stats = { requests: 0, byAction: Object.create(null), handlerErrors: 0, waitRequests: 0, abortedRequests: 0 }
let held = 0, heldPeak = 0, heldSum = 0, heldSamples = 0
const heldTimer = setInterval(() => { heldSamples++; heldSum += held; if (held > heldPeak) heldPeak = held }, 10)
heldTimer.unref()
let cpuBase = process.cpuUsage()
const reset = () => {
  db.resetStats(); stats.requests = 0; stats.byAction = Object.create(null); stats.handlerErrors = 0
  stats.waitRequests = 0; stats.abortedRequests = 0; heldPeak = held; heldSum = 0; heldSamples = 0
  cpuBase = process.cpuUsage(); rssPeakKb = 0
}
const report = () => {
  const d = process.cpuUsage(cpuBase)
  return {
    requests: stats.requests, byAction: stats.byAction, handlerErrors: stats.handlerErrors,
    waitRequests: stats.waitRequests, abortedRequests: stats.abortedRequests,
    heldPeak, heldAvg: +(heldSum / Math.max(1, heldSamples)).toFixed(2),
    sql: db.statsSnapshot(), cpuMs: (d.user + d.system) / 1000,
    peakRssMb: +(rssPeakKb / 1024).toFixed(2), endRssMb: +(process.memoryUsage.rss() / 1048576).toFixed(2),
  }
}
const classify = (method, pathname) => {
  if (pathname === '/api/webrtc/rooms') return 'create'
  const m = /^\/api\/webrtc\/rooms\/[A-Z0-9]{6}\/(join|signals|leave)$/.exec(pathname)
  if (!m) return 'other'
  return method === 'GET' ? 'poll' : m[1] === 'signals' ? 'relay' : m[1]
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bodyBuf = Buffer.concat(chunks)
  const urlStr = 'http://127.0.0.1:' + server.address().port + req.url
  const u = new URL(urlStr)
  const isWait = req.method === 'GET' && /\/signals$/.test(u.pathname) && Number(u.searchParams.get('wait')) > 0
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
  if (isWait) stats.waitRequests++
  if (isWait) { held++; res.on('close', () => { held--; if (!res.writableEnded) stats.abortedRequests++ }) }
  const abort = new AbortController()
  res.on('close', () => { if (!res.writableEnded) abort.abort() })
  const init = { method: req.method, headers, signal: abort.signal }
  if (req.method === 'POST') { init.body = bodyBuf; init.duplex = 'half' }
  let response
  try {
    response = await handleHttpSignal(new Request(urlStr, init), db)
  } catch (error) {
    stats.handlerErrors++
    console.error('HANDLER_ERROR ' + (error && error.stack || error))
    res.writeHead(500, { 'content-type': 'text/plain' }); res.end('handler-error'); return
  }
  const out = Buffer.from(await response.arrayBuffer())
  const h = {}
  response.headers.forEach((v, k) => { h[k] = v })
  res.writeHead(response.status, h); res.end(out)
  stats.requests++
  const action = classify(req.method, u.pathname)
  stats.byAction[action] = (stats.byAction[action] || 0) + 1
})

server.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: server.address().port }))
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'reset') { reset(); process.send({ id: msg.id, ok: true }) }
  else if (msg.type === 'report') { process.send({ id: msg.id, ...report() }) }
  else if (msg.type === 'shutdown') {
    clearInterval(rssTimer); clearInterval(heldTimer)
    server.closeAllConnections?.()
    server.close(() => setTimeout(() => process.exit(0), 20))
    setTimeout(() => process.exit(0), 500).unref()
  }
})
