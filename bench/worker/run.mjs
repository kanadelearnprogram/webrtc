import { fork } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const label = opt('label', 'run')
const warmupSec = Number(opt('warmup', '2'))
const measureSec = Number(opt('measure', '8'))
const concurrency = Number(opt('concurrency', '64'))
const modelLatencyMs = Number(opt('model-latency', '0'))
const outDir = opt('out-dir', here('./results/'))
const profileDir = opt('profile-dir', '')
const seedRooms = Number(opt('seed-rooms', '240'))
const modelTag = modelLatencyMs ? ' +' + modelLatencyMs + 'ms-modeled-D1-RTT' : ''

mkdirSync(outDir, { recursive: true })

// ---------- fork server ----------
const execArgv = ['--trace-gc']
if (profileDir) {
  mkdirSync(profileDir, { recursive: true })
  execArgv.push('--cpu-prof', '--cpu-prof-dir=' + profileDir, '--cpu-prof-name=server.cpuprofile')
}
const child = fork(here('./server.mjs'), ['--model-latency', String(modelLatencyMs)], {
  execArgv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
})
let stderr = ''
let gcTrace = ''
child.stderr.on('data', (d) => { const s = d.toString(); stderr += s; gcTrace += s })
child.stdout.on('data', (d) => { gcTrace += d.toString() })
const port = await new Promise((resolve, reject) => {
  child.once('message', (m) => m && m.type === 'ready' ? resolve(m.port) : reject(new Error('bad ready msg')))
  child.once('exit', (code) => reject(new Error('server exited early ' + code)))
})
const ipc = (() => {
  let seq = 0
  const pending = new Map()
  child.on('message', (m) => { if (m && m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
  return (type) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('ipc timeout ' + type)) }, 30000)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    child.send({ type, id })
  })
})()

// ---------- http client (keep-alive) ----------
const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency })
const emptyBuf = Buffer.alloc(0)
function call(method, path, { token, body } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now()
    const headers = {}
    if (token) headers['x-webrtc-room-token'] = token
    let payload = emptyBuf
    if (method === 'POST') { headers['Content-Type'] = 'application/json'; payload = Buffer.from(JSON.stringify(body || {})) }
    const req = http.request({ host: '127.0.0.1', port, path, method, agent, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), ms: performance.now() - t0 }))
    })
    req.on('error', (err) => resolve({ status: 0, error: String(err && err.message || err), ms: performance.now() - t0 }))
    req.end(payload)
  })
}

// ---------- workload state ----------
const rooms = []   // { code, sender, receiver, sc, rc, paired, open }
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]
const pairedRooms = () => rooms.filter((r) => r.paired && r.open)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setupPool(n) {
  const workers = Array.from({ length: 24 }, async () => {
    while (rooms.length < n) {
      const created = await call('POST', '/api/webrtc/rooms', {})
      if (created.status !== 201) continue
      const sender = JSON.parse(created.text)
      const joined = await call('POST', '/api/webrtc/rooms/' + sender.code + '/join', {})
      if (joined.status !== 200) { rooms.push({ code: sender.code, sender: sender.token, receiver: null, sc: 0, rc: 0, paired: false, open: true }); continue }
      const room = { code: sender.code, sender: sender.token, receiver: JSON.parse(joined.text).token, sc: 0, rc: 0, paired: true, open: true }
      // seed 3 signals: sender offer, receiver answer, sender ice
      await call('POST', '/api/webrtc/rooms/' + room.code + '/signals', { token: room.sender, body: { type: 'offer', sdp: 'v=0 seed offer' } })
      await call('POST', '/api/webrtc/rooms/' + room.code + '/signals', { token: room.receiver, body: { type: 'answer', sdp: 'v=0 seed answer' } })
      await call('POST', '/api/webrtc/rooms/' + room.code + '/signals', { token: room.sender, body: { type: 'ice-candidate', candidate: { candidate: 'candidate:seed' } } })
      rooms.push(room)
    }
  })
  await Promise.all(workers)
}

const samples = { create: [], join: [], poll: [], relay: [], leave: [] }
const errors = []
let opCount = 0
function rec(kind, ms) { const a = samples[kind]; if (a && a.length < 400000) a.push(ms) }

async function createOp() {
  const created = await call('POST', '/api/webrtc/rooms', {})
  rec('create', created.ms); opCount++
  if (created.status !== 201) { errors.push({ kind: 'create', status: created.status, text: created.text }); return false }
  const m = JSON.parse(created.text)
  const room = { code: m.code, sender: m.token, receiver: null, sc: 0, rc: 0, paired: false, open: true }
  rooms.push(room)
  if (rooms.length > 420) { const i = Math.floor(Math.random() * rooms.length); rooms.splice(i, 1) }
  return true
}
async function joinOp() {
  const candidates = rooms.filter((r) => !r.paired && r.open)
  if (!candidates.length) return createOp()
  const room = pick(candidates)
  const joined = await call('POST', '/api/webrtc/rooms/' + room.code + '/join', {})
  rec('join', joined.ms); opCount++
  if (joined.status === 200) { room.receiver = JSON.parse(joined.text).token; room.paired = true }
  else if (joined.status === 404) { room.open = false; const i = rooms.indexOf(room); if (i >= 0) rooms.splice(i, 1) }
  else if (joined.status !== 409) errors.push({ kind: 'join', status: joined.status, text: joined.text })
}
async function pollOp() {
  const list = pairedRooms()
  if (!list.length) return createOp()
  const room = pick(list)
  const senderSide = Math.random() < 0.5
  const after = senderSide ? room.sc : room.rc
  const res = await call('GET', '/api/webrtc/rooms/' + room.code + '/signals?after=' + after, { token: senderSide ? room.sender : room.receiver })
  rec('poll', res.ms); opCount++
  if (res.status === 200) {
    const inbox = JSON.parse(res.text)
    if (inbox.messages.length) {
      const max = inbox.messages[inbox.messages.length - 1].seq
      if (senderSide) room.sc = max; else room.rc = max
    }
  } else if (res.status === 404) { room.open = false; room.paired = false } else errors.push({ kind: 'poll', status: res.status, text: res.text })
}
async function relayOp() {
  const list = pairedRooms()
  if (!list.length) return createOp()
  const room = pick(list)
  const senderSide = Math.random() < 0.6
  let body
  if (senderSide) body = Math.random() < 0.5 ? { type: 'offer', sdp: 'v=0\r\noffer-' + Math.random() } : { type: 'ice-candidate', candidate: { candidate: 'candidate:sender-' + Math.random(), sdpMid: '0' } }
  else body = Math.random() < 0.5 ? { type: 'answer', sdp: 'v=0\r\nanswer-' + Math.random() } : { type: 'ice-candidate', candidate: { candidate: 'candidate:receiver-' + Math.random(), sdpMLineIndex: 0 } }
  const res = await call('POST', '/api/webrtc/rooms/' + room.code + '/signals', { token: senderSide ? room.sender : room.receiver, body })
  rec('relay', res.ms); opCount++
  if (res.status === 200) {}
  else if (res.status === 404) { room.open = false; room.paired = false }
  else if (res.status !== 409) errors.push({ kind: 'relay', status: res.status, text: res.text })
}
async function leaveOp() {
  const list = pairedRooms()
  if (!list.length) return createOp()
  const room = pick(list)
  const res = await call('POST', '/api/webrtc/rooms/' + room.code + '/leave', { token: room.receiver || room.sender })
  rec('leave', res.ms); opCount++
  if (res.status === 200) { room.open = false; room.paired = false; const i = rooms.indexOf(room); if (i >= 0) rooms.splice(i, 1) }
  else if (res.status !== 404) errors.push({ kind: 'leave', status: res.status, text: res.text })
}

let running = false
function startWorkers(n) {
  running = true
  const workers = Array.from({ length: n }, async () => {
    while (running) {
      const r = Math.random() * 100
      try {
        if (r < 70) await pollOp()
        else if (r < 92) await relayOp()
        else if (r < 95) await createOp()
        else if (r < 99) await joinOp()
        else await leaveOp()
      } catch (err) { errors.push({ kind: 'exception', error: String(err) }) }
    }
  })
  return async () => { running = false; await Promise.all(workers) }
}
async function loadFor(sec, maxMs) {
  const started = performance.now()
  const deadline = started + sec * 1000
  const stop = startWorkers(concurrency)
  while (performance.now() < deadline) await sleep(Math.min(25, maxMs))
  await stop()
  return (performance.now() - started) / 1000
}

// ---------- phases ----------
const conditions = {
  node: process.version, platform: os.platform(), arch: os.arch(), cpus: os.cpus().length,
  totalMemGB: +(os.totalmem() / 1073741824).toFixed(1), loadavg: os.loadavg().map((v) => +v.toFixed(2)),
  concurrency, warmupSec, measureSec, modelLatencyMs, seedRooms, label: label + modelTag,
}
await ipc('reset')
const setupStart = performance.now()
await setupPool(seedRooms)
conditions.setupMs = +(performance.now() - setupStart).toFixed(0)
conditions.roomsAfterSetup = rooms.length
await ipc('reset')
const warmupActual = await loadFor(warmupSec, 10)
const warmupOps = opCount; opCount = 0
await ipc('reset')
const measureStartWall = Date.now()
const measureActual = await loadFor(measureSec, 25)
const report = await ipc('report')
const measureWallSec = (Date.now() - measureStartWall) / 1000

const pct = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))].toFixed(3) }
const statsFor = (arr) => ({
  count: arr.length,
  mean: arr.length ? +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3) : null,
  p50: pct(arr, 0.5), p90: pct(arr, 0.9), p99: pct(arr, 0.99), p999: pct(arr, 0.999),
  max: arr.length ? +arr.reduce((a, b) => (b > a ? b : a), -Infinity).toFixed(3) : null,
})
const perEndpoint = Object.fromEntries(Object.entries(samples).map(([k, v]) => {
  const ops = report.byAction ? report.byAction[k] || 0 : 0
  return [k, { client: statsFor(v), serverRequests: ops, shareOfOps: +((v.length / Math.max(1, opCount)) * 100).toFixed(1) }]
}))
const allLat = Object.values(samples).flat()
const totalOps = opCount
const totalRequests = report.requests || 0
const sql = report.sql
const gc = (() => {
  const lines = gcTrace.split('\n')
  const events = []
  let scavenge = 0, markCompact = 0, totalPauseMs = 0, maxPauseMs = 0
  for (const line of lines) {
    const m = /\d+ ms: (Scavenge|Mark-Compact|Mark-Sweep|IncrementalMarking)[^\n]*?MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
    if (!m) continue
    const kind = m[1], pause = Number(m[2])
    events.push({ kind, pause })
    if (kind === 'Scavenge') scavenge++; else markCompact++
    totalPauseMs += pause; maxPauseMs = Math.max(maxPauseMs, pause)
  }
  return { events: events.length, scavenge, markCompact, totalPauseMs: +totalPauseMs.toFixed(1), maxPauseMs: +maxPauseMs.toFixed(2), perSec: +(events.length / measureActual).toFixed(1), pauseMsPerSec: +(totalPauseMs / measureActual).toFixed(2) }
})()
const result = {
  label: label + modelTag,
  conditions,
  measure: { wallSec: +measureWallSec.toFixed(2), actualSec: +measureActual.toFixed(2), warmupActualSec: +warmupActual.toFixed(2), warmupOps },
  throughput: { ops: totalOps, serverRequests: totalRequests, rps: +(totalOps / measureActual).toFixed(1), serverRps: +(totalRequests / measureActual).toFixed(1), concurrency },
  latencyMsOverall: statsFor(allLat),
  perEndpoint,
  server: {
    cpuMs: +report.cpuMs.toFixed(1),
    cpuMsPerRequest: +(report.cpuMs / Math.max(1, totalRequests)).toFixed(4),
    cpuPctOfOneCore: +((report.cpuMs / (measureActual * 1000)) * 100).toFixed(1),
    peakRssMb: report.peakRssMb, endRssMb: report.endRssMb, handlerErrors: report.handlerErrors,
  },
  sql: {
    executes: sql.executes, roundTrips: sql.roundTrips,
    statementsPerRequest: +(sql.executes / Math.max(1, totalRequests)).toFixed(3),
    roundTripsPerRequest: +(sql.roundTrips / Math.max(1, totalRequests)).toFixed(3),
    execMsTotal: sql.execMs, execMsPerRequest: +(sql.execMs / Math.max(1, totalRequests)).toFixed(4),
    execUsPerStatement: +(sql.execMs * 1000 / Math.max(1, sql.executes)).toFixed(1),
    roundTripMsTotal: sql.roundTripMs,
    bySql: sql.bySql,
  },
  gc,
  errors: { count: errors.length, samples: errors.slice(0, 10) },
  profileDir: profileDir || null,
  stderrTail: stderr.split('\n').slice(-8),
}
const outPath = outDir + label + (modelLatencyMs ? '-model' + modelLatencyMs + 'ms' : '') + '.json'
writeFileSync(outPath, JSON.stringify(result, null, 2))
const summary = [
  '### ' + result.label + ' (' + new Date().toISOString() + ')',
  '- ops=' + totalOps + ' rps=' + result.throughput.rps + ' err=' + result.errors.count + ' cpuMs/req=' + result.server.cpuMsPerRequest + ' peakRSS=' + report.peakRssMb + 'MB gc=' + gc.events + ' (' + gc.pauseMsPerSec + 'ms/s)',
  '- overall p50=' + result.latencyMsOverall.p50 + ' p90=' + result.latencyMsOverall.p90 + ' p99=' + result.latencyMsOverall.p99 + ' p999=' + result.latencyMsOverall.p999,
  '- per-endpoint: ' + Object.entries(perEndpoint).map(([k, v]) => k + ' n=' + v.client.count + ' p50=' + v.client.p50 + ' p99=' + v.client.p99).join(' | '),
  '- sql: ' + sql.executes + ' execs ' + result.sql.statementsPerRequest + '/req, exec ' + result.sql.execMsPerRequest + 'ms/req, rtt ' + sql.roundTripMs + 'ms',
].join('\n')
writeFileSync(outDir + label + (modelLatencyMs ? '-model' + modelLatencyMs + 'ms' : '') + '.summary.txt', summary + '\n')
console.log(summary)
console.log('WROTE ' + outPath)

await ipc('shutdown').catch(() => {})
agent.destroy()
await new Promise((resolve) => { child.once('exit', resolve); setTimeout(() => { child.kill('SIGKILL'); resolve() }, 5000) })
if (profileDir) { try { const files = (await import('node:fs')).readdirSync(profileDir); console.log('PROFILE_FILES ' + JSON.stringify(files)) } catch {} }
