#!/usr/bin/env node
// Same-host scale-out prototype ②③: thin TCP front router + N signaling workers.
//
//   node scripts/cluster.mjs --workers N [--port 0] [--no-router]
//
// The router never parses WebSocket frames: it reads the HTTP request line,
// routes 'GET /signal?room=CODE' to the owning shard (deterministic first
// character of the room code emitted by shard mode + live room->shard registry
// fed by worker IPC), routes 'GET /signal' (room creator) round-robin, then
// pipes the raw TCP bytes to the worker port with backpressure. Room affinity:
// a room always lives on exactly one worker for its whole lifetime.
//
// Workers are pre-bundled server modules (bench/scale/build/worker-*.mjs,
// produced from src/server/signaling.ts by bench/scale/build.sh). A real
// deployment would run each shard on its own process/isolate/host behind an
// L4 (nginx stream / cloud LB / platform router) instead of this JS router.
//
// Env: CLUSTER_WORKER_MODULE -> worker bundle path (default
// bench/scale/build/worker-current.mjs).
import { fork } from 'node:child_process'
import { createServer, connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def }
const has = (name) => argv.includes('--' + name)
const WORKERS = Number(opt('workers', '4'))
const USE_ROUTER = !has('no-router')
const LISTEN_PORT = Number(opt('port', '0'))
const WORKER_MODULE = resolve(process.env.CLUSTER_WORKER_MODULE || join(ROOT, 'bench/scale/build/worker-current.mjs'))
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const log = (...args) => console.error('[cluster]', ...args)

const workers = []
const rooms = new Map()
const routed = { connections: 0, toRoom: 0, roundRobin: 0, mapMiss: 0, rejected: 0, bytesUp: 0, bytesDown: 0 }
let rr = 0
let seq = 0
const pending = new Map()
let workerSeq = 0
let routerCpuBase = process.cpuUsage()
let routerPeakRss = 0
let shuttingDown = false
let routerServer = null

function spawnWorker(shard) {
  const proc = fork(WORKER_MODULE, [], {
    cwd: ROOT,
    env: { ...process.env, SIGNAL_SHARD: String(shard), SIGNAL_SHARD_COUNT: String(WORKERS) },
    execArgv: ['--trace-gc'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const state = { shard, proc, port: 0, alive: true, gcEvents: 0, gcPauseMs: 0 }
  workers[shard] = state
  let out = '', err = ''
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    out += chunk
    let nl
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl).trim(); out = out.slice(nl + 1)
      const m = /^WORKER_READY (.*)$/.exec(line)
      if (m) state.port = JSON.parse(m[1]).port
      else if (/Scavenge|Mark-Compact|Mark-Sweep/.test(line)) {
        state.gcEvents++
        const pause = /MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
        if (pause) state.gcPauseMs += Number(pause[1])
      }
    }
  })
  proc.stderr.on('data', (chunk) => {
    err = (err + chunk).slice(-8000)
    for (const line of chunk.split('\n')) {
      if (!/Scavenge|Mark-Compact|Mark-Sweep/.test(line)) continue
      const m = /MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
      state.gcEvents++; if (m) state.gcPauseMs += Number(m[1])
    }
  })
  proc.on('message', (message) => {
    if (!message || typeof message !== 'object') return
    if (message.type === 'room-created') rooms.set(message.code, shard)
    else if (message.type === 'room-closed' && rooms.get(message.code) === shard) rooms.delete(message.code)
    else if (message.type === 'worker-ready') state.port = message.port
    if (message.id && pending.has(message.id)) { const fn = pending.get(message.id); pending.delete(message.id); fn(message) }
  })
  proc.on('exit', (code) => {
    state.alive = false
    for (const [roomCode, shardIndex] of rooms) if (shardIndex === shard) rooms.delete(roomCode)
    if (!shuttingDown) log('worker ' + shard + ' exited ' + code + '\n' + err.slice(-2000))
  })
  return state
}

function requestWorker(state, payload) {
  return new Promise((resolvePromise) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); resolvePromise({ error: 'ipc-timeout' }) }, 15000)
    pending.set(id, (message) => { clearTimeout(timer); resolvePromise(message) })
    try { state.proc.send({ ...payload, id }) } catch { clearTimeout(timer); pending.delete(id); resolvePromise({ error: 'ipc-dead' }) }
  })
}

function pickWorker(roomCode) {
  if (roomCode) {
    const mapped = rooms.get(roomCode)
    if (mapped !== undefined && workers[mapped] && workers[mapped].alive) { routed.toRoom++; return workers[mapped] }
    const deterministic = ALPHABET.indexOf(roomCode[0])
    if (deterministic >= 0 && deterministic < WORKERS && workers[deterministic] && workers[deterministic].alive) {
      routed.mapMiss++
      routed.toRoom++
      return workers[deterministic]
    }
    routed.mapMiss++
  }
  for (let attempt = 0; attempt < WORKERS; attempt++) {
    const state = workers[rr++ % WORKERS]
    if (state && state.alive) { routed.roundRobin++; return state }
  }
  return undefined
}

function startRouter() {
  routerServer = createServer((client) => {
    routed.connections++
    client.setNoDelay(true)
    let head = Buffer.alloc(0)
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk])
      if (head.length > 16 * 1024) { client.off('data', onData); client.destroy(); return }
      const nl = head.indexOf(0x0a)
      if (nl < 0) return
      client.off('data', onData)
      client.pause()
      const line = head.subarray(0, nl).toString('latin1').trim()
      const match = /^GET (\S+) HTTP\/1\.[01]$/.exec(line)
      if (!match) { routed.rejected++; client.destroy(); return }
      const target = match[1]
      const q = target.indexOf('?')
      const pathname = q < 0 ? target : target.slice(0, q)
      if (pathname !== '/signal') { routed.rejected++; client.destroy(); return }
      const roomCode = q < 0 ? undefined : (new URLSearchParams(target.slice(q + 1)).get('room') || undefined)
      const worker = pickWorker(roomCode)
      if (!worker) { routed.rejected++; client.destroy(); return }
      const upstream = connect({ host: '127.0.0.1', port: worker.port })
      upstream.setNoDelay(true)
      upstream.once('connect', () => {
        upstream.write(head)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      client.on('data', (c) => { routed.bytesUp += c.length })
      upstream.on('data', (c) => { routed.bytesDown += c.length })
      const destroy = () => { client.destroy(); upstream.destroy() }
      upstream.on('error', destroy)
      client.on('error', destroy)
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
    }
    client.on('data', onData)
    client.on('error', () => {})
  })
  return new Promise((resolvePromise, reject) => {
    routerServer.once('error', reject)
    routerServer.listen(LISTEN_PORT, '127.0.0.1', () => resolvePromise(routerServer.address().port))
  })
}

process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return
  const id = message.id
  if (message.type === 'cpu-reset') {
    routerCpuBase = process.cpuUsage(); routerPeakRss = 0
    await Promise.all(workers.filter((w) => w && w.alive).map((w) => requestWorker(w, { type: 'cpu-reset' })))
    process.send?.({ type: 'cpu-reset-ack', id })
  } else if (message.type === 'cpu-report') {
    const reporter = workers.filter((w) => w && w.alive).map(async (w) => {
      const report = await requestWorker(w, { type: 'cpu-report' })
      return {
        shard: w.shard, cpuMs: report.cpuMs, peakRssMb: report.peakRssMb, rssMb: report.rssMb,
        connections: report.connections, rooms: report.rooms,
        gcEvents: w.gcEvents, gcPauseMs: w.gcPauseMs,
      }
    })
    const workerReports = await Promise.all(reporter)
    const cpu = process.cpuUsage(routerCpuBase)
    process.send?.({
      type: 'cpu', id,
      router: { cpuMs: (cpu.user + cpu.system) / 1000, peakRssMb: routerPeakRss / 1048576, ...routed, rooms: rooms.size, workers: workers.length },
      workers: workerReports,
    })
  } else if (message.type === 'shutdown') {
    await shutdown(0)
  }
})

const rssTimer = setInterval(() => { routerPeakRss = Math.max(routerPeakRss, process.memoryUsage.rss()) }, 25)
rssTimer.unref()

async function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  try { routerServer?.close() } catch {}
  for (const state of workers) if (state && state.alive) { try { state.proc.send({ type: 'shutdown' }) } catch {} }
  setTimeout(() => {
    for (const state of workers) if (state && state.alive) { try { state.proc.kill('SIGKILL') } catch {} }
    process.exit(exitCode)
  }, 400)
}

for (let shard = 0; shard < WORKERS; shard++) spawnWorker(shard)
const readyDeadline = Date.now() + 15000
while (workers.some((w) => !w || !w.port)) {
  if (Date.now() > readyDeadline) { log('workers did not start in time'); process.exit(1) }
  await new Promise((r) => setTimeout(r, 20))
}
let routerPort = null
if (USE_ROUTER) routerPort = await startRouter()
const ready = { pid: process.pid, workers: workers.map((w) => ({ shard: w.shard, port: w.port })), routerPort }
console.log('CLUSTER_READY ' + JSON.stringify(ready))
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
