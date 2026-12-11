import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { WebSocket } from 'ws'
import { writeFileSync, mkdirSync } from 'node:fs'

const OUT = process.argv[2] || 'bench/lead/results/ws-baseline.json'
const DURATION = Number(process.argv[3] || 6000)
const PAIRS = 16
const RUN = process.argv[4] || 'baseline'
const child = spawn(process.execPath, ['bench/lead/ws-server.mjs'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'inherit'] })
const port = await new Promise((resolve, reject) => {
  child.stdout.on('data', (b) => { const m = /LISTEN (\d+)/.exec(b.toString()); if (m) resolve(Number(m[1])) })
  child.on('exit', (c) => reject(new Error('server exit ' + c)))
})
const pct = (a, p) => { a = [...a].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.ceil(a.length * p) - 1)] }
const stats = () => new Promise((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, path: '/__stats' }, (res) => { let d=''; res.on('data', c => d+=c); res.on('end', () => resolve(JSON.parse(d))) })
  r.on('error', reject); r.end()
})
const open = (h) => new Promise((resolve, reject) => {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/signal', h ? { headers: h } : undefined)
  ws.on('open', () => resolve(ws)); ws.on('error', reject)
})
const once = (ws) => new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))))
function send(ws, m) { ws.send(JSON.stringify(m)) }
const results = { run: RUN, condition: 'lead-independent', startedAt: new Date().toISOString(), pairs: PAIRS, durationMs: DURATION, errors: 0, createMs: [], joinMs: [], relayMs: [], relayCount: 0, notes: [] }
const before = await stats()
const t0 = Date.now()
// setup pairs
const pairs = []
for (let i = 0; i < PAIRS; i++) {
  const sender = await open(); const receiver = await open()
  let start = process.hrtime.bigint()
  send(sender, { type: 'create' })
  const created = await once(sender)
  results.createMs.push(Number(process.hrtime.bigint() - start) / 1e6)
  if (created.type !== 'created') { results.errors++; continue }
  start = process.hrtime.bigint()
  const pairedSender = once(sender); const pairedReceiver = once(receiver)
  send(receiver, { type: 'join', code: created.code })
  const [ps, pr] = await Promise.all([pairedSender, pairedReceiver])
  results.joinMs.push(Number(process.hrtime.bigint() - start) / 1e6)
  if (ps.type !== 'paired' || pr.type !== 'paired') { results.errors++; continue }
  const pending = new Map()
  let seqBase = i * 1000000
  receiver.on('message', (data) => {
    const m = JSON.parse(data.toString())
    if (m.type === 'ice-candidate') { const seq = Number(m.candidate.usernameFragment); const at = Number(process.hrtime.bigint()) / 1e6; const sent = pending.get(seq); if (sent !== undefined) { pending.delete(seq); results.relayMs.push(at - sent); results.relayCount++ } }
  })
  pairs.push({ sender, receiver, pending, base: seqBase })
}
// warmup relay
const warmEnd = Date.now() + 1500
let loadEnd = Date.now() + 1500 + DURATION
let seq = 0
while (Date.now() < loadEnd) {
  for (const p of pairs) {
    for (let k = 0; k < 8; k++) {
      const id = ++seq
      p.pending.set(id, Number(process.hrtime.bigint()) / 1e6)
      send(p.sender, { type: 'ice-candidate', candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.2 55001 typ host', sdpMid: '0', usernameFragment: String(id) } })
    }
  }
  await new Promise((r) => setTimeout(r, 1))
}
const wall = (Date.now() - t0) / 1000
const after = await stats()
results.wallSec = +wall.toFixed(2)
results.relayRps = +((results.relayCount / (DURATION / 1000))).toFixed(0)
results.relayP50 = +pct(results.relayMs, .5).toFixed(3)
results.relayP90 = +pct(results.relayMs, .9).toFixed(3)
results.relayP99 = +pct(results.relayMs, .99).toFixed(3)
results.relayP999 = +pct(results.relayMs, .999).toFixed(3)
results.createP99 = +pct(results.createMs, .99).toFixed(3)
results.joinP99 = +pct(results.joinMs, .99).toFixed(3)
results.relayMax = +Math.max(...results.relayMs).toFixed(3)
results.pendingUnacked = pairs.reduce((n, p) => n + p.pending.size, 0)
results.serverCpuMsPerRelay = +(((after.cpu.user + after.cpu.system) - (before.cpu.user + before.cpu.system)) / 1000 / results.relayCount).toFixed(4)
results.serverPeakRssMb = +(after.mem.rss / 1048576).toFixed(1)
results.serverHeapUsedMb = +(after.mem.heapUsed / 1048576).toFixed(1)
mkdirSync('bench/lead/results', { recursive: true })
writeFileSync(OUT, JSON.stringify(results, null, 1))
console.log(JSON.stringify({ ...results, relayMs: undefined, createMs: undefined, joinMs: undefined }, null, 1))
for (const p of pairs) { p.sender.terminate(); p.receiver.terminate() }
child.kill()
process.exit(0)
