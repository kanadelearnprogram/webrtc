#!/usr/bin/env node
// Room-sharded WS signaling cluster (hardened r3): N workers + N stateless
// front-router processes behind one public port.
//
//   node scripts/cluster.mjs --workers 8 --routers 2 [--port 0]
//        [--transport auto|reuseport|distributor] [--no-router]
//
// Transport:
//  - reuseport: each router process binds the SAME public port with
//    listen({reusePort:true}) (Linux). Kernel load-balances connections.
//  - distributor: fallback for platforms where SO_REUSEPORT is unavailable
//    (verified ENOTSUP on the macOS benchmark host). The supervisor owns the
//    public listener with pauseOnConnect and hands each accepted raw socket to
//    a router child over child_process IPC (round-robin). The distributor does
//    NO data-path work (no parsing, no piping, no per-message CPU); only the
//    per-connection accept+handoff, so it does not reintroduce the r2
//    single-proxy bottleneck.
//
// Routers are stateless w.r.t. rooms (deterministic first-character shard
// prefix in room codes). The supervisor's room registry (worker IPC) is an
// optimization/diagnostic. Worker table changes are pushed over IPC.
//
// Failover: worker exit -> supervisor cleans dead rooms, broadcasts
// worker-down -> every router destroys all piped client<->worker sockets for
// that shard (clients observe close, no hangs), respawns the worker, then
// broadcasts worker-up{shard,newPort}. Routers are themselves auto-restarted.
//
// Worker modules are esbuild bundles of src/server/signaling.ts:
//   sh bench/scale/build.sh   (bench/scale/build/worker-current.mjs)
import { fork } from 'node:child_process'
import { createServer, connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def }
const has = (name) => argv.includes('--' + name)
const ROLE = opt('role', 'supervisor')
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const SELF = fileURLToPath(import.meta.url)
const log = (...args) => console.error('[cluster]', ...args)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function gcLine(line, state) {
  if (!/Scavenge|Mark-Compact|Mark-Sweep/.test(line)) return
  state.events++
  const pause = /MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
  if (pause) state.pauseMs += Number(pause[1])
}
function gcChunk(chunk, state) { for (const line of chunk.split('\n')) gcLine(line, state) }

function forkChild(modulePath, args, options = {}) {
  const proc = fork(modulePath, args, {
    cwd: ROOT,
    env: { ...process.env, ...(options.env || {}) },
    execArgv: options.execArgv || [],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const pending = new Map()
  let seq = 0
  let stdoutBuf = ''
  let stderrTail = ''
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    let nl
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (line && options.onStdout) options.onStdout(line)
    }
  })
  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000)
    if (options.onStderr) options.onStderr(chunk)
  })
  proc.on('message', (message, socket) => {
    if (socket) { if (options.onSocket) options.onSocket(socket, message); return }
    if (message && message.id !== undefined && pending.has(message.id)) {
      const fn = pending.get(message.id)
      pending.delete(message.id)
      fn(message)
    } else if (options.onMessage) options.onMessage(message)
  })
  proc.on('error', (error) => log('child ' + modulePath + ' error: ' + (error && error.message)))
  return {
    proc,
    send(payload, timeoutMs = 15000) {
      return new Promise((resolvePromise) => {
        const id = ++seq
        const timer = setTimeout(() => { pending.delete(id); resolvePromise({ error: 'timeout' }) }, timeoutMs)
        pending.set(id, (message) => { clearTimeout(timer); resolvePromise(message) })
        try { proc.send({ ...payload, id }) } catch { clearTimeout(timer); pending.delete(id); resolvePromise({ error: 'dead' }) }
      })
    },
    deliver(payload) { try { return proc.send(payload) } catch { return false } },
    stderrTail: () => stderrTail,
  }
}

// ============================== ROUTER ROLE ==============================
function runRouter() {
  const WORKERS = Number(process.env.CLUSTER_WORKERS || '1')
  const transport = process.env.CLUSTER_TRANSPORT || 'distributor'
  const publicPort = Number(process.env.CLUSTER_PUBLIC_PORT || '0')
  const initial = JSON.parse(process.env.CLUSTER_WORKER_PORTS || '[]')
  const table = Array.from({ length: WORKERS }, (_, shard) => ({
    shard,
    port: (initial[shard] && initial[shard].port) || 0,
    alive: !!(initial[shard] && initial[shard].alive),
  }))
  const piped = new Map()
  const routed = { connections: 0, toRoom: 0, roundRobin: 0, downShard: 0, rejected: 0, bytesUp: 0, bytesDown: 0 }
  let rr = 0
  let listening = false
  let cpuBase = process.cpuUsage()
  let peakRss = 0
  const rssTimer = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()) }, 25)
  rssTimer.unref()

  function workerFor(roomCode) {
    if (roomCode) {
      const shard = ALPHABET.indexOf(roomCode[0])
      if (shard >= 0 && shard < WORKERS) {
        const worker = table[shard]
        if (worker && worker.alive && worker.port) { routed.toRoom++; return worker }
        routed.downShard++
        return null
      }
      routed.rejected++
      return null
    }
    for (let attempt = 0; attempt < WORKERS; attempt++) {
      const worker = table[rr++ % WORKERS]
      if (worker && worker.alive && worker.port) { routed.roundRobin++; return worker }
    }
    return null
  }

  function bindPiped(shard, client, upstream) {
    let set = piped.get(shard)
    if (!set) { set = new Set(); piped.set(shard, set) }
    const pair = { client, upstream }
    set.add(pair)
    const cleanup = () => { set.delete(pair); if (!set.size) piped.delete(shard) }
    client.once('close', cleanup)
    upstream.once('close', cleanup)
  }

  function destroyShard(shard) {
    const set = piped.get(shard)
    if (!set) return 0
    let destroyed = 0
    for (const pair of set) {
      destroyed++
      try { pair.upstream.destroy() } catch {}
      try { pair.client.destroy() } catch {}
    }
    piped.delete(shard)
    return destroyed
  }

  function countPiped() { let n = 0; for (const set of piped.values()) n += set.size; return n }

  function handleClientSocket(client) {
    routed.connections++
    client.setNoDelay?.(true)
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
      const worker = workerFor(roomCode)
      if (!worker) { routed.rejected++; client.destroy(); return }
      const upstream = connect({ host: '127.0.0.1', port: worker.port })
      upstream.setNoDelay?.(true)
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
      bindPiped(worker.shard, client, upstream)
    }
    client.on('data', onData)
    client.on('error', () => {})
  }

  function report() {
    const usage = process.cpuUsage(cpuBase)
    return {
      cpuMs: (usage.user + usage.system) / 1000,
      rssMb: process.memoryUsage.rss() / 1048576,
      peakRssMb: peakRss / 1048576,
      routed: { ...routed },
      piped: countPiped(),
    }
  }

  process.on('message', (message, socket) => {
    if (socket) { handleClientSocket(socket); return }
    if (!message || typeof message !== 'object') return
    const id = message.id
    if (message.type === 'worker-up') {
      table[message.shard] = { shard: message.shard, port: message.port, alive: true }
      if (id !== undefined) process.send?.({ id, type: 'ack' })
    } else if (message.type === 'worker-down') {
      const worker = table[message.shard]
      if (worker) worker.alive = false
      const destroyed = destroyShard(message.shard)
      if (id !== undefined) process.send?.({ id, type: 'ack', destroyed })
    } else if (message.type === 'cpu-reset') {
      cpuBase = process.cpuUsage()
      peakRss = 0
      if (id !== undefined) process.send?.({ id, type: 'ack' })
    } else if (message.type === 'cpu-report') {
      process.send?.({ id, ...report() })
    } else if (message.type === 'usage') {
      process.send?.({ id, type: 'usage', rssMb: process.memoryUsage.rss() / 1048576, piped: countPiped() })
    } else if (message.type === 'shutdown') {
      clearInterval(rssTimer)
      process.exit(0)
    }
  })
  process.on('disconnect', () => process.exit(0))

  if (transport === 'reuseport') {
    const server = createServer(handleClientSocket)
    server.once('error', (error) => {
      process.send?.({ type: 'router-error', code: error && error.code, message: String(error && error.message) })
    })
    server.listen({ port: publicPort, host: '127.0.0.1', reusePort: true }, () => {
      listening = true
      process.send?.({ type: 'router-listening', port: server.address().port })
    })
  } else {
    listening = true
    process.send?.({ type: 'router-listening', port: null })
  }
}

// ============================ SUPERVISOR ROLE ============================
async function runSupervisor() {
  const WORKERS = Number(opt('workers', '4'))
  const ROUTERS = Number(opt('routers', '1'))
  const USE_ROUTER = !has('no-router')
  const LISTEN_PORT = Number(opt('port', '0'))
  const REQUESTED_TRANSPORT = opt('transport', 'auto')
  const WORKER_MODULE = resolve(process.env.CLUSTER_WORKER_MODULE || join(ROOT, 'bench/scale/build/worker-current.mjs'))
  if (WORKERS < 1 || WORKERS > ALPHABET.length) throw new Error('workers must be 1..' + ALPHABET.length)
  const routerCount = USE_ROUTER ? Math.max(1, ROUTERS) : 0

  const workers = new Array(WORKERS)
  const routers = new Array(routerCount)
  const rooms = new Map()
  let shuttingDown = false
  let transport = REQUESTED_TRANSPORT
  let publicPort = LISTEN_PORT
  let distributor = null
  let distRR = 0
  let distCpuBase = process.cpuUsage()
  let distPeakRss = 0
  const distStats = { connections: 0, dispatched: 0, dropped: 0 }

  async function detectReusePort() {
    const first = createServer()
    const second = createServer()
    try {
      const port = await new Promise((res, rej) => {
        first.once('error', rej)
        first.listen({ port: 0, host: '127.0.0.1', reusePort: true }, () => res(first.address().port))
      })
      await new Promise((res, rej) => {
        second.once('error', rej)
        second.listen({ port, host: '127.0.0.1', reusePort: true }, res)
      })
      return true
    } catch (error) {
      log('reusePort unavailable on this host: ' + (error && error.code) + ' -> distributor fallback')
      return false
    } finally {
      try { first.close() } catch {}
      try { second.close() } catch {}
    }
  }
  async function reservePort() {
    if (LISTEN_PORT > 0) return LISTEN_PORT
    const server = createServer()
    return new Promise((res, rej) => {
      server.once('error', rej)
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port
        server.close(() => res(port))
      })
    })
  }

  function roomCleanup(shard) {
    let removed = 0
    for (const [code, owner] of rooms) if (owner === shard) { rooms.delete(code); removed++ }
    return removed
  }
  function broadcastRouter(payload) {
    for (const state of routers) {
      if (!state || !state.child) continue
      if (!state.child.proc.connected) continue
      state.child.deliver(payload)
    }
  }
  function workerTable() {
    return workers.filter(Boolean).map((w) => ({ shard: w.shard, port: w.port, alive: w.alive }))
  }

  function spawnWorker(shard) {
    const state = workers[shard] || { shard, restarts: 0, gc: { events: 0, pauseMs: 0 }, gcAtReset: { events: 0, pauseMs: 0 }, alive: false, port: 0, pid: 0 }
    workers[shard] = state
    state.alive = false
    const child = forkChild(WORKER_MODULE, [], {
      env: { SIGNAL_SHARD: String(shard), SIGNAL_SHARD_COUNT: String(WORKERS) },
      execArgv: ['--trace-gc'],
      onStdout: (line) => {
        const ready = /^WORKER_READY (.*)$/.exec(line)
        if (ready) { onWorkerReady(shard, JSON.parse(ready[1]).port); return }
        gcLine(line, state.gc)
      },
      onStderr: (chunk) => gcChunk(chunk, state.gc),
      onMessage: (message) => {
        if (!message || typeof message !== 'object') return
        if (message.type === 'room-created') rooms.set(message.code, shard)
        else if (message.type === 'room-closed' && rooms.get(message.code) === shard) rooms.delete(message.code)
        else if (message.type === 'worker-ready') onWorkerReady(shard, message.port)
      },
    })
    state.child = child
    child.proc.once('exit', (code) => onWorkerExit(shard, code))
  }
  function onWorkerReady(shard, port) {
    const state = workers[shard]
    if (!state) return
    if (state.alive && state.port === port) return
    state.port = port
    state.pid = state.child.proc.pid
    state.alive = true
    roomCleanup(shard)
    broadcastRouter({ type: 'worker-up', shard, port })
    log('worker ' + shard + ' ready pid=' + state.pid + ' port=' + port + ' restarts=' + state.restarts)
  }
  function onWorkerExit(shard, code) {
    const state = workers[shard]
    if (!state) return
    state.alive = false
    const roomsDropped = roomCleanup(shard)
    state.pid = 0
    state.port = 0
    broadcastRouter({ type: 'worker-down', shard })
    log('worker ' + shard + ' exited code=' + code + ' roomsDropped=' + roomsDropped + ' restarts=' + state.restarts)
    if (!shuttingDown && state.restarts < 8) {
      state.restarts++
      setTimeout(() => { if (!shuttingDown) spawnWorker(shard) }, 100)
    }
  }

  function spawnRouter(index) {
    const state = routers[index] || { index, restarts: 0, listening: false, pid: 0, gc: { events: 0, pauseMs: 0 }, gcAtReset: { events: 0, pauseMs: 0 } }
    routers[index] = state
    state.listening = false
    const child = forkChild(SELF, ['--role', 'router'], {
      env: {
        CLUSTER_WORKERS: String(WORKERS),
        CLUSTER_TRANSPORT: transport,
        CLUSTER_PUBLIC_PORT: String(publicPort),
        CLUSTER_WORKER_PORTS: JSON.stringify(workerTable()),
      },
      execArgv: ['--trace-gc'],
      onStdout: (line) => gcLine(line, state.gc),
      onStderr: (chunk) => gcChunk(chunk, state.gc),
      onMessage: (message) => {
        if (!message || typeof message !== 'object') return
        if (message.type === 'router-listening') state.listening = true
        else if (message.type === 'router-error') log('router ' + index + ' error ' + message.code + ' ' + message.message)
      },
    })
    state.child = child
    state.pid = child.proc.pid
    child.proc.once('exit', (code) => onRouterExit(index, code))
  }
  function onRouterExit(index, code) {
    const state = routers[index]
    if (!state) return
    state.listening = false
    state.pid = 0
    log('router ' + index + ' exited code=' + code + ' restarts=' + state.restarts)
    if (!shuttingDown && state.restarts < 6) {
      state.restarts++
      setTimeout(() => { if (!shuttingDown) spawnRouter(index) }, 100)
    }
  }

  function startDistributor() {
    distributor = createServer({ pauseOnConnect: true }, (socket) => {
      distStats.connections++
      const alive = routers.filter((r) => r && r.listening && r.child && r.child.proc.connected)
      if (!alive.length) { distStats.dropped++; socket.destroy(); return }
      const state = alive[distRR++ % alive.length]
      try {
        // NOTE: send() returning false only means IPC backpressure (message is
        // still queued); never destroy the socket on false. The callback is
        // the authoritative result of the handle transfer.
        state.child.proc.send({ type: 'socket' }, socket, (error) => {
          if (error) { distStats.dropped++; try { socket.destroy() } catch {} }
          else distStats.dispatched++
        })
      } catch { distStats.dropped++; socket.destroy() }
    })
    return new Promise((res, rej) => {
      distributor.once('error', rej)
      distributor.listen(publicPort, '127.0.0.1', () => res(distributor.address().port))
    })
  }

  // ---- boot ----
  if (transport === 'auto') transport = (await detectReusePort()) ? 'reuseport' : 'distributor'
  if (transport === 'reuseport') publicPort = await reservePort()
  log('transport=' + transport + ' workers=' + WORKERS + ' routers=' + routerCount)

  for (let shard = 0; shard < WORKERS; shard++) spawnWorker(shard)
  const deadline = Date.now() + 20000
  while (workers.some((w) => !w || !w.port)) {
    if (Date.now() > deadline) { log('workers did not start in time'); process.exit(1) }
    await sleep(20)
  }
  if (routerCount > 0) {
    for (let index = 0; index < routerCount; index++) spawnRouter(index)
    while (routers.some((r) => !r || !r.listening)) {
      if (Date.now() > deadline + 10000) { log('routers did not start in time'); process.exit(1) }
      await sleep(20)
    }
    if (transport === 'distributor') publicPort = await startDistributor()
  }
  const rssTimer = setInterval(() => { distPeakRss = Math.max(distPeakRss, process.memoryUsage.rss()) }, 25)
  rssTimer.unref()

  // ---- bench control IPC ----
  process.on('message', async (message) => {
    if (!message || typeof message !== 'object') return
    const id = message.id
    if (message.type === 'cpu-reset') {
      distCpuBase = process.cpuUsage()
      distPeakRss = 0
      for (const state of workers) { if (state && state.alive) { state.gcAtReset = { ...state.gc }; await state.child.send({ type: 'cpu-reset' }) } }
      for (const state of routers) { if (state && state.listening) { state.gcAtReset = { ...state.gc }; await state.child.send({ type: 'cpu-reset' }) } }
      process.send?.({ type: 'cpu-reset-ack', id })
    } else if (message.type === 'cpu-report') {
      const workerReports = await Promise.all(workers.map(async (state) => {
        if (!state || !state.alive) return { shard: state ? state.shard : -1, alive: false, cpuMs: 0, rssMb: 0, peakRssMb: 0 }
        const report = await state.child.send({ type: 'cpu-report' })
        return {
          shard: state.shard, alive: true, pid: state.pid,
          cpuMs: report.cpuMs, rssMb: report.rssMb, peakRssMb: report.peakRssMb,
          connections: report.connections, rooms: report.rooms,
          gcEvents: state.gc.events - state.gcAtReset.events,
          gcPauseMs: +(state.gc.pauseMs - state.gcAtReset.pauseMs).toFixed(2),
        }
      }))
      const routerReports = await Promise.all(routers.map(async (state) => {
        if (!state || !state.listening) return { index: state ? state.index : -1, alive: false, cpuMs: 0, rssMb: 0, peakRssMb: 0, routed: null }
        const report = await state.child.send({ type: 'cpu-report' })
        return {
          index: state.index, alive: true, pid: state.pid,
          cpuMs: report.cpuMs, rssMb: report.rssMb, peakRssMb: report.peakRssMb,
          routed: report.routed, piped: report.piped,
          gcEvents: state.gc.events - state.gcAtReset.events,
          gcPauseMs: +(state.gc.pauseMs - state.gcAtReset.pauseMs).toFixed(2),
        }
      }))
      const usage = process.cpuUsage(distCpuBase)
      const sumBy = (arr, key) => arr.reduce((total, entry) => total + (entry[key] || 0), 0)
      const routedAggregate = { connections: 0, toRoom: 0, roundRobin: 0, downShard: 0, rejected: 0, bytesUp: 0, bytesDown: 0 }
      for (const report of routerReports) if (report.routed) for (const key of Object.keys(routedAggregate)) routedAggregate[key] += report.routed[key] || 0
      process.send?.({
        type: 'cpu', id, transport,
        workers: workerReports,
        routers: routerReports,
        router: {
          count: routerCount,
          cpuMs: sumBy(routerReports, 'cpuMs'),
          peakRssMb: sumBy(routerReports, 'peakRssMb'),
          gcEvents: sumBy(routerReports, 'gcEvents'),
          gcPauseMs: +sumBy(routerReports, 'gcPauseMs').toFixed(2),
          piped: sumBy(routerReports, 'piped'),
          routed: routedAggregate,
        },
        distributor: {
          cpuMs: (usage.user + usage.system) / 1000,
          peakRssMb: distPeakRss / 1048576,
          rssMb: process.memoryUsage.rss() / 1048576,
          ...distStats,
        },
      })
    } else if (message.type === 'usage') {
      const workersUsage = await Promise.all(workers.map(async (state) => {
        if (!state || !state.alive) return { shard: state ? state.shard : -1, rssMb: 0 }
        const report = await state.child.send({ type: 'cpu-report' })
        return { shard: state.shard, rssMb: report.rssMb }
      }))
      const routersUsage = await Promise.all(routers.map(async (state) => {
        if (!state || !state.listening) return { index: state ? state.index : -1, rssMb: 0, piped: 0 }
        const report = await state.child.send({ type: 'usage' })
        return { index: state.index, rssMb: report.rssMb, piped: report.piped }
      }))
      const totalRssMb = workersUsage.reduce((a, b) => a + b.rssMb, 0)
        + routersUsage.reduce((a, b) => a + b.rssMb, 0)
        + process.memoryUsage.rss() / 1048576
      process.send?.({
        type: 'usage', id, transport,
        workers: workersUsage, routers: routersUsage,
        distributorRssMb: +(process.memoryUsage.rss() / 1048576).toFixed(1),
        totalRssMb: +totalRssMb.toFixed(1),
        totalBytes: Math.round(totalRssMb * 1048576),
        rooms: rooms.size,
        piped: routersUsage.reduce((a, b) => a + (b.piped || 0), 0),
        workerRestarts: workers.reduce((a, s) => a + (s ? s.restarts : 0), 0),
      })
    } else if (message.type === 'state') {
      process.send?.({
        type: 'state', id, transport, rooms: rooms.size,
        workers: workers.map((state) => state && ({ shard: state.shard, pid: state.pid, port: state.port, alive: state.alive, restarts: state.restarts })),
        routers: routers.map((state) => state && ({ index: state.index, pid: state.pid, listening: state.listening, restarts: state.restarts })),
      })
    } else if (message.type === 'shutdown') {
      await shutdown(0)
    }
  })

  async function shutdown(exitCode) {
    if (shuttingDown) return
    shuttingDown = true
    clearInterval(rssTimer)
    try { distributor?.close() } catch {}
    for (const state of routers) if (state && state.child) { try { state.child.proc.send({ type: 'shutdown' }) } catch {} }
    for (const state of workers) if (state && state.alive) { try { state.child.proc.send({ type: 'shutdown' }) } catch {} }
    setTimeout(() => process.exit(exitCode), 500)
  }
  process.on('SIGTERM', () => shutdown(0))
  process.on('SIGINT', () => shutdown(0))

  const ready = {
    pid: process.pid,
    transport,
    publicPort: routerCount > 0 ? publicPort : null,
    routerPort: routerCount > 0 ? publicPort : null,
    routers: routers.map((state) => ({ index: state.index, pid: state.pid })),
    workers: workers.map((state) => ({ shard: state.shard, port: state.port, pid: state.pid })),
    reusePort: transport === 'reuseport',
  }
  console.log('CLUSTER_READY ' + JSON.stringify(ready))
  if (routerCount === 0) log('no router tier: clients connect directly to worker ports')
}

if (ROLE === 'router') await runRouter()
else await runSupervisor()
