// R3-B independent cluster hardening verification: multi-replica router (distributor
// fallback on macOS), cross-router room affinity, worker/router failover, 60s soak/leak check.
// usage: node bench/verify3/cluster-harden.mjs --root <dir> --label <name>
//        [--workers 4] [--routers 2] [--soak-ms 60000] [--skip-soak]
import { fork } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import { esbuild, rssOf, sleep, summarize, writeJson } from './lib/util.mjs'

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const ROOT = resolve(opt('root', process.cwd()))
const LABEL = opt('label', 'target')
const WORKERS = Number(opt('workers', '4'))
const ROUTERS = Number(opt('routers', '2'))
const SOAK_MS = Number(opt('soak-ms', '60000'))
const SKIP_SOAK = argv.includes('--skip-soak')
const SKIP_FAILOVER = argv.includes('--skip-failover')
const OUT = opt('out', 'bench/verify3/results/cluster-' + LABEL + '.json')
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const results = { label: LABEL, root: ROOT, node: process.version, workers: WORKERS, routers: ROUTERS, load: (await import('node:os')).loadavg(), tests: {}, pass: false, failures: [] }
const fail = (name, detail) => { results.tests[name] = { pass: false, ...detail }; results.failures.push({ name, detail }) }
const pass = (name, detail) => { results.tests[name] = { pass: true, ...detail } }
const t = () => performance.now()

// ---- build target signaling worker bundle into our own scope ----
mkdirSync('bench/verify3/build', { recursive: true })
const workerBundle = resolve('bench/verify3/build/worker-r3.mjs')
esbuild([resolve(ROOT, 'bench/scale/worker-current.ts'), '--bundle', '--format=esm', '--platform=node', '--external:ws', '--outfile=' + workerBundle, '--log-level=warning'], process.cwd())

// ---- supervisor ----
const supervisor = fork(resolve(ROOT, 'scripts/cluster.mjs'),
  ['--workers', String(WORKERS), '--routers', String(ROUTERS), '--transport', 'distributor', '--port', '0'],
  { cwd: ROOT, env: { ...process.env, CLUSTER_WORKER_MODULE: workerBundle }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
let stdout = '', stderrTail = ''
supervisor.stdout.setEncoding('utf8'); supervisor.stderr.setEncoding('utf8')
supervisor.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-6000) })
const ipcWaiters = new Map()
let ipcSeq = 0
supervisor.on('message', (message) => {
  if (!message || message.id === undefined) return
  const waiter = ipcWaiters.get(message.id)
  if (waiter) { ipcWaiters.delete(message.id); waiter(message) }
})
function ipc(type, timeoutMs = 10000) {
  return new Promise((resolvePromise) => {
    const id = ++ipcSeq
    const timer = setTimeout(() => { ipcWaiters.delete(id); resolvePromise({ error: 'ipc-timeout' }) }, timeoutMs)
    ipcWaiters.set(id, (message) => { clearTimeout(timer); resolvePromise(message) })
    try { supervisor.send({ type, id }) } catch { clearTimeout(timer); resolvePromise({ error: 'ipc-dead' }) }
  })
}
const ready = await new Promise((resolvePromise, reject) => {
  const timer = setTimeout(() => reject(new Error('CLUSTER_READY timeout; stderr=' + stderrTail.slice(-3000))), 40000)
  supervisor.stdout.on('data', (chunk) => {
    stdout += chunk
    const match = /CLUSTER_READY (\{.*\})/.exec(stdout)
    if (match) { clearTimeout(timer); resolvePromise(JSON.parse(match[1])) }
  })
  supervisor.on('exit', (code) => reject(new Error('supervisor exit ' + code + ' ' + stderrTail.slice(-3000))))
})
results.ready = ready
const publicPort = ready.publicPort
const wsUrl = (extra = '') => 'ws://127.0.0.1:' + publicPort + '/signal' + extra
function connect(extra = '') {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(wsUrl(extra)); ws.inbox = []; ws.waiters = []; ws.errors = []; ws.closed = false
    ws.on('message', (data) => {
      let message; try { message = JSON.parse(data.toString()) } catch { return }
      const waiter = ws.waiters.shift()
      if (waiter) waiter(message); else ws.inbox.push(message)
    })
    ws.on('error', (error) => { ws.errors.push(String(error && error.message || error)) })
    ws.on('close', () => { ws.closed = true })
    ws.once('open', () => resolvePromise(ws)); ws.once('error', reject)
  })
}
function nextMessage(ws, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    if (ws.inbox.length) return resolvePromise(ws.inbox.shift())
    const timer = setTimeout(() => {
      const index = ws.waiters.indexOf(waiter)
      if (index >= 0) ws.waiters.splice(index, 1)
      reject(new Error('message timeout'))
    }, timeoutMs)
    const waiter = (message) => { clearTimeout(timer); resolvePromise(message) }
    ws.waiters.push(waiter)
  })
}
const send = (ws, message) => ws.send(JSON.stringify(message))
const closeQuiet = (ws) => { try { ws.close() } catch {} }
async function createRoom(ws) { send(ws, { type: 'create' }); const created = await nextMessage(ws); if (created.type !== 'created') throw new Error('create: ' + JSON.stringify(created)); return created.code }
async function joinRoom(ws, code) { send(ws, { type: 'join', code }) }
async function waitType(ws, type, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const message = await nextMessage(ws, Math.max(100, deadline - Date.now()))
    if (message.type === type) return message
  }
  throw new Error('message type timeout ' + type)
}
async function waitClose(ws, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (!ws.closed && Date.now() < deadline) await sleep(25)
  return ws.closed
}
async function retry(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { return await fn() } catch (error) { last = error; await sleep(200) }
  }
  throw new Error('retry timeout ' + label + ': ' + (last && last.message))
}
async function state() { const reply = await ipc('state'); if (reply.error) throw new Error('state ' + reply.error); return reply }
async function usage() { const reply = await ipc('usage'); if (reply.error) throw new Error('usage ' + reply.error); return reply }
async function cpuReport() { const reply = await ipc('cpu-report'); if (reply.error) throw new Error('cpu-report ' + reply.error); return reply }

try {
  // T1: boot via distributor fallback with multi-replica routers
  const bootState = await state()
  const bootOk = ready.transport === 'distributor' && publicPort > 0 && ready.workers.length === WORKERS && ready.routers.length === ROUTERS
    && bootState.workers.every((worker) => worker && worker.alive) && bootState.routers.every((router) => router && router.listening)
  bootOk ? pass('boot-distributor-multi-router', { transport: ready.transport, publicPort, workers: ready.workers.length, routers: ready.routers.length })
    : fail('boot-distributor-multi-router', { ready, state: bootState })

  // T2: cross-router room affinity + isolation (create and join are separate TCP connections => likely different routers)
  const rooms = []
  for (let i = 0; i < 6; i++) {
    const sender = await connect()
    const code = await createRoom(sender)
    const receiver = await connect('?room=' + code)
    await joinRoom(receiver, code)
    rooms.push({ code, sender, receiver })
  }
  await sleep(250)
  const paired = await Promise.all(rooms.map(async (room) => {
    try { await waitType(room.sender, 'paired', 3000); await waitType(room.receiver, 'paired', 3000); return true } catch { return false }
  }))
  paired.every(Boolean) ? pass('cross-router-pairing', { rooms: rooms.length }) : fail('cross-router-pairing', { paired, rooms: rooms.map((r) => r.code) })
  for (const room of rooms) { room.sender.inbox = []; room.receiver.inbox = [] }
  for (let seq = 0; seq < 5; seq++) for (const room of rooms) send(room.sender, { type: 'offer', sdp: 'room:' + room.code + '#' + seq })
  await sleep(500)
  const received = rooms.map((room) => room.receiver.inbox.filter((message) => message.type === 'offer'))
  const leaks = rooms.filter((room, index) => received[index].length !== 5 || received[index].some((message) => !String(message.sdp).startsWith('room:' + room.code + '#')))
  const strayOnSender = rooms.some((room) => room.sender.inbox.some((message) => message.type === 'offer'))
  leaks.length === 0 && !strayOnSender ? pass('no-cross-room-leakage', { counts: received.map((list) => list.length) })
    : fail('no-cross-room-leakage', { counts: received.map((list) => list.length), leaks: leaks.map((r) => r.code), strayOnSender })

  // T3: both router replicas are actually serving (distributor round-robin)
  const cpu = await cpuReport()
  const routerReports = cpu.routers || []
  const serving = routerReports.filter((router) => router && (router.routed?.connections || 0) > 0)
  serving.length === ROUTERS ? pass('multi-router-serving', { routers: routerReports.map((r) => ({ index: r.index, connections: r.routed?.connections, toRoom: r.routed?.toRoom, piped: r.piped })) })
    : fail('multi-router-serving', { routerReports })

  if (!SKIP_FAILOVER) {
  // T4: worker failover: kill owning shard -> clients disconnect, worker respawns, new rooms work, dead room gone, other shards unaffected
  const targetRoom = rooms[0]
  const killShard = ALPHABET.indexOf(targetRoom.code[0])
  const beforeState = await state()
  const targetWorker = beforeState.workers[killShard]
  const split = {
    killedShard: killShard, oldPid: targetWorker && targetWorker.pid,
    clientClosed: false, respawned: false, oldRoomGone: false, newRoomOnShardOk: false, otherShardStillRelays: false,
  }
  const startedKill = t()
  if (!targetWorker || !targetWorker.pid) throw new Error('no killable worker for shard ' + killShard)
  process.kill(targetWorker.pid, 'SIGKILL')
  split.clientClosed = (await waitClose(targetRoom.sender, 8000)) && (await waitClose(targetRoom.receiver, 8000))
  // other-shard room must keep relaying
  const otherRoom = rooms.find((room) => ALPHABET.indexOf(room.code[0]) !== killShard)
  if (otherRoom) {
    otherRoom.sender.inbox = []; otherRoom.receiver.inbox = []
    send(otherRoom.sender, { type: 'offer', sdp: 'still-alive' })
    try { const relayed = await waitType(otherRoom.receiver, 'offer', 3000); split.otherShardStillRelays = relayed.sdp === 'still-alive' } catch { split.otherShardStillRelays = false }
  }
  await retry(async () => {
    const current = await state()
    const worker = current.workers[killShard]
    if (!worker || !worker.alive || !worker.pid || worker.pid === targetWorker.pid) throw new Error('not respawned yet')
    split.respawned = { pid: worker.pid, restarts: worker.restarts }
    return true
  }, 20000, 'worker-respawn')
  // new room on the killed shard: create until a code maps to that shard, then join + relay
  split.newRoomOnShardOk = await retry(async () => {
    const sender = await connect()
    const code = await createRoom(sender)
    if (ALPHABET.indexOf(code[0]) !== killShard) { closeQuiet(sender); throw new Error('wrong shard ' + code) }
    const receiver = await connect('?room=' + code)
    await joinRoom(receiver, code)
    await waitType(sender, 'paired', 3000); await waitType(receiver, 'paired', 3000)
    send(sender, { type: 'offer', sdp: 'post-failover' })
    const relayed = await waitType(receiver, 'offer', 3000)
    const ok = relayed.sdp === 'post-failover'
    closeQuiet(sender); closeQuiet(receiver)
    if (!ok) throw new Error('relay failed')
    return true
  }, 20000, 'new-room-after-failover').catch(() => false)
  // old room must be gone (dead worker's rooms cleaned by supervisor)
  try {
    const rejoin = await connect('?room=' + targetRoom.code)
    await joinRoom(rejoin, targetRoom.code)
    const reply = await nextMessage(rejoin, 3000)
    split.oldRoomGone = reply.type === 'error' && reply.code === 'room-not-found'
    closeQuiet(rejoin)
  } catch { split.oldRoomGone = false }
  split.recoveryMs = +(t() - startedKill).toFixed(0)
  const allSplit = split.clientClosed && split.respawned && split.oldRoomGone && split.newRoomOnShardOk && split.otherShardStillRelays
  allSplit ? pass('worker-failover', split) : fail('worker-failover', split)

  // T5: router failover: kill one router replica -> respawn, service continues
  const beforeRouterState = await state()
  const victimRouter = beforeRouterState.routers[0]
  const routerSplit = { oldPid: victimRouter.pid, respawned: false, serviceOk: false, workersAlive: false }
  process.kill(victimRouter.pid, 'SIGKILL')
  await retry(async () => {
    const current = await state()
    const router = current.routers[0]
    if (!router || !router.listening || !router.pid || router.pid === victimRouter.pid) throw new Error('router not respawned')
    routerSplit.respawned = { pid: router.pid, restarts: router.restarts }
    return true
  }, 15000, 'router-respawn')
  routerSplit.serviceOk = await retry(async () => {
    const sender = await connect()
    const code = await createRoom(sender)
    const receiver = await connect('?room=' + code)
    await joinRoom(receiver, code)
    await waitType(sender, 'paired', 3000); await waitType(receiver, 'paired', 3000)
    send(sender, { type: 'offer', sdp: 'router-failover' })
    const relayed = await waitType(receiver, 'offer', 3000)
    closeQuiet(sender); closeQuiet(receiver)
    if (relayed.sdp !== 'router-failover') throw new Error('relay failed')
    return true
  }, 15000, 'service-after-router-failover').catch(() => false)
  const afterRouterState = await state()
  routerSplit.workersAlive = afterRouterState.workers.every((worker) => worker && worker.alive)
  routerSplit.respawned && routerSplit.serviceOk && routerSplit.workersAlive ? pass('router-failover', routerSplit) : fail('router-failover', routerSplit)

  }
  // T6: soak (mixed churn) + leak check
  if (!SKIP_SOAK) {
    const soak = { durationMs: SOAK_MS, lanes: 6, handshakes: 0, unexpectedErrors: 0, errorSamples: [], samples: [], workerRestartsAtStart: null, workerRestartsAtEnd: null }
    const startRestarts = (await state()).workers.reduce((sum, worker) => sum + (worker?.restarts || 0), 0)
    soak.workerRestartsAtStart = startRestarts
    const started = t()
    const endAt = started + SOAK_MS
    async function lane() {
      while (t() < endAt) {
        let sender, receiver
        try {
          sender = await connect(); const code = await createRoom(sender)
          receiver = await connect('?room=' + code); await joinRoom(receiver, code)
          await waitType(sender, 'paired', 3000); await waitType(receiver, 'paired', 3000)
          for (let round = 0; round < 2; round++) {
            send(sender, { type: 'offer', sdp: 'soak-offer-' + round })
            await waitType(receiver, 'offer', 3000)
            send(receiver, { type: 'answer', sdp: 'soak-answer-' + round })
            await waitType(sender, 'answer', 3000)
            send(sender, { type: 'ice-candidate', candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host' } })
            await waitType(receiver, 'ice-candidate', 3000)
          }
          soak.handshakes++
        } catch (error) {
          soak.unexpectedErrors++
          if (soak.errorSamples.length < 10) soak.errorSamples.push(String(error && error.message || error))
        } finally { if (sender) closeQuiet(sender); if (receiver) closeQuiet(receiver); await sleep(20) }
      }
    }
    const sampleTimer = setInterval(async () => {
      try {
        const report = await usage()
        soak.samples.push({ at: Math.round(t() - started), totalRssMb: report.totalRssMb, rooms: report.rooms, piped: report.piped, workerRestarts: report.workerRestarts })
      } catch {}
    }, 10000)
    await Promise.all(Array.from({ length: soak.lanes }, lane))
    clearInterval(sampleTimer)
    await sleep(1500)
    const finalUsage = await usage()
    const endState = await state()
    soak.workerRestartsAtEnd = endState.workers.reduce((sum, worker) => sum + (worker?.restarts || 0), 0)
    soak.finalRooms = finalUsage.rooms
    soak.finalRssMb = finalUsage.totalRssMb
    soak.newWorkerRestarts = soak.workerRestartsAtEnd - soak.workerRestartsAtStart
    if (soak.samples.length >= 3) {
      const mid = soak.samples[Math.floor(soak.samples.length / 2)]
      const last = soak.samples[soak.samples.length - 1]
      soak.rssGrowthPct = +(((last.totalRssMb - mid.totalRssMb) / Math.max(1, mid.totalRssMb)) * 100).toFixed(1)
    }
    soak.roomsPlateau = soak.finalRooms <= 2
    soak.rssPlateau = soak.rssGrowthPct === undefined || soak.rssGrowthPct <= 15
    soak.pass = soak.unexpectedErrors === 0 && soak.newWorkerRestarts === 0 && soak.roomsPlateau && soak.rssPlateau
    soak.pass ? pass('soak-churn', soak) : fail('soak-churn', soak)
  }
} catch (error) {
  fail('harness-exception', { message: String(error && error.message || error), stack: String(error && error.stack || '').slice(0, 2000), stderrTail: stderrTail.slice(-2000) })
} finally {
  try { supervisor.send({ type: 'shutdown' }) } catch {}
  await sleep(700)
  try { supervisor.kill('SIGKILL') } catch {}
}
results.pass = results.failures.length === 0
results.loadAfter = (await import('node:os')).loadavg()
results.stderrTail = stderrTail.slice(-4000)
writeJson(OUT, results)
console.log(JSON.stringify({ label: LABEL, pass: results.pass, tests: Object.fromEntries(Object.entries(results.tests).map(([k, v]) => [k, v.pass])), failures: results.failures, out: OUT }, null, 1))
process.exit(results.pass ? 0 : 1)