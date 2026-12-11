// r3 hardening tests: worker failover (kill mid-session -> client observes
// disconnect, worker restarts, dead rooms gone, new rooms work) and a 60s
// mixed-traffic soak (create/join/relay/ice + churn; 0 unexpected errors,
// RSS plateau, registry cleanup). Spawns a fresh cluster (4 workers, 2 router
// replicas, distributor transport on macOS) through scripts/cluster.mjs.
import { fork } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..', '..')
const RESULTS = join(here, 'results')
const CLUSTER = join(ROOT, 'scripts', 'cluster.mjs')
const WORKER_MODULE = join(here, 'build', 'worker-current.mjs')
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback }
const WORKERS = Number(arg('workers', '4'))
const ROUTERS = Number(arg('routers', '2'))
const SOAK_MS = Number(arg('soak-ms', '60000'))
const SKIP_FAILOVER = process.argv.includes('--skip-failover')
const SKIP_SOAK = process.argv.includes('--skip-soak')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function spawnChild(modulePath, args, options = {}) {
  const proc = fork(modulePath, args, {
    cwd: ROOT,
    env: { ...process.env, ...(options.env || {}) },
    execArgv: [],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const pending = new Map()
  let seq = 0
  let stdoutBuf = ''
  let stderrTail = ''
  const stdoutLines = []
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk
    let nl
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (line) { stdoutLines.push(line); if (options.onLine) options.onLine(line) }
    }
  })
  proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4000) })
  proc.on('message', (message) => {
    if (message && message.id !== undefined && pending.has(message.id)) {
      const fn = pending.get(message.id)
      pending.delete(message.id)
      fn(message)
    } else if (options.onMessage) options.onMessage(message)
  })
  return {
    proc,
    send(payload, timeoutMs = 20000) {
      return new Promise((resolvePromise) => {
        const id = ++seq
        const timer = setTimeout(() => { pending.delete(id); resolvePromise({ error: 'ipc-timeout' }) }, timeoutMs)
        pending.set(id, (message) => { clearTimeout(timer); resolvePromise(message) })
        try { proc.send({ ...payload, id }) } catch { clearTimeout(timer); pending.delete(id); resolvePromise({ error: 'ipc-dead' }) }
      })
    },
    stderrTail: () => stderrTail,
  }
}

async function startCluster(workers, routers) {
  let ready = null
  const child = spawnChild(CLUSTER, ['--workers', String(workers), '--routers', String(routers), '--port', '0'], {
    env: { CLUSTER_WORKER_MODULE: WORKER_MODULE },
    onLine: (line) => {
      const m = /^CLUSTER_READY (.*)$/.exec(line)
      if (m) ready = JSON.parse(m[1])
    },
  })
  const deadline = Date.now() + 25000
  while (!ready) {
    if (Date.now() > deadline) throw new Error('cluster did not start: ' + child.stderrTail())
    await sleep(20)
  }
  return { child, ready, base: 'ws://127.0.0.1:' + ready.routerPort }
}

async function stopCluster(cluster) {
  try { cluster.child.proc.send({ type: 'shutdown' }) } catch {}
  await new Promise((res) => {
    const timer = setTimeout(() => { try { cluster.child.proc.kill('SIGKILL') } catch {}; res() }, 4000)
    cluster.child.proc.once('exit', () => { clearTimeout(timer); res() })
  })
}

function openSocket(url) {
  return new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolvePromise(socket))
    socket.once('error', reject)
  })
}
function nextMessage(socket, timeoutMs = 8000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    const handler = (data) => {
      clearTimeout(timer)
      socket.off('message', handler)
      try { resolvePromise(JSON.parse(data.toString())) } catch (error) { reject(error) }
    }
    socket.on('message', handler)
  })
}
function onceClose(socket, timeoutMs = 5000) {
  return new Promise((resolvePromise) => {
    if (socket.readyState === WebSocket.CLOSED) return resolvePromise({ ms: 0, early: true })
    const t0 = performance.now()
    const timer = setTimeout(() => resolvePromise({ ms: null, timeout: true }), timeoutMs)
    socket.once('close', (code) => { clearTimeout(timer); resolvePromise({ ms: +(performance.now() - t0).toFixed(1), code }) })
  })
}

// Create a pair whose room code deterministically belongs to desiredShard
// (creator connections round-robin across workers through the router; retry
// until the shard prefix matches).
async function createPair(base, desiredShard) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const creator = await openSocket(base + '/signal')
    const createdPromise = nextMessage(creator)
    creator.send('{"type":"create"}')
    const created = await createdPromise
    if (!created || created.type !== 'created') { creator.close(); throw new Error('create failed: ' + JSON.stringify(created)) }
    const shard = ALPHABET.indexOf(created.code[0])
    if (shard !== desiredShard) { creator.close(); continue }
    const joiner = await openSocket(base + '/signal?room=' + created.code)
    const answerPromise = nextMessage(joiner)
    const pairPromise = nextMessage(creator)
    joiner.send(JSON.stringify({ type: 'join', code: created.code }))
    const [joined, paired] = await Promise.all([answerPromise, pairPromise])
    if (joined.type !== 'paired' || paired.type !== 'paired') { creator.close(); joiner.close(); throw new Error('pair failed: ' + JSON.stringify([joined, paired])) }
    return { creator, joiner, code: created.code, shard }
  }
  throw new Error('could not create pair on shard ' + desiredShard + ' after 60 creates')
}

// Auto-responder used by the failover test: receiver answers every offer
// (the signaling server relays offer->receiver and answer->sender only).
function wireEcho(pair) {
  pair.expected = false
  pair.joiner.on('message', (data) => {
    let message
    try { message = JSON.parse(data.toString()) } catch { return }
    if (message.type === 'offer' && !pair.expected && pair.joiner.readyState === WebSocket.OPEN) {
      pair.joiner.send(JSON.stringify({ type: 'answer', sdp: message.sdp }))
    }
  })
}

async function relayOffer(pair, tag) {
  const answerPromise = nextMessage(pair.creator, 5000)
  pair.creator.send(JSON.stringify({ type: 'offer', sdp: 'probe-' + tag }))
  return answerPromise
}

async function failoverTest() {
  const cluster = await startCluster(WORKERS, ROUTERS)
  const result = { test: 'failover', transport: cluster.ready.transport, workers: WORKERS, routers: ROUTERS, assertions: {}, errors: [], timings: {} }
  try {
    const stateBefore = await cluster.child.send({ type: 'state' })
    const worker0 = stateBefore.workers.find((w) => w.shard === 0)
    const pair0 = await createPair(cluster.base, 0)
    const pair1 = await createPair(cluster.base, 1)
    wireEcho(pair0)
    wireEcho(pair1)
    const off = await relayOffer(pair0, 'pre-kill')
    const ok1 = await relayOffer(pair1, 'pre-kill')
    result.assertions.pairRelayBeforeKill = off.type === 'answer' && ok1.type === 'answer'
    const close0 = onceClose(pair0.creator)
    const close1 = onceClose(pair0.joiner)
    const killAt = performance.now()
    process.kill(worker0.pid, 'SIGKILL')
    const [c0, c1] = await Promise.all([close0, close1])
    result.timings.clientCloseMs = c0.ms
    result.timings.joinerCloseMs = c1.ms
    result.assertions.clientsObserveDisconnect = c0.ms !== null && c1.ms !== null && c0.ms < 3000
    result.timings.closeCodes = { creator: c0.code, joiner: c1.code }
    // wait for supervisor respawn
    let restarted = null
    const restartDeadline = Date.now() + 12000
    while (Date.now() < restartDeadline) {
      const state = await cluster.child.send({ type: 'state' })
      const w0 = state.workers.find((w) => w.shard === 0)
      if (w0 && w0.alive && w0.pid !== worker0.pid) { restarted = w0; result.timings.restartMs = +(performance.now() - killAt).toFixed(1); result.timings.oldPid = worker0.pid; result.timings.newPid = w0.pid; break }
      await sleep(50)
    }
    result.assertions.workerRestarted = !!restarted
    // dead room must be gone: joining its code now must yield room-not-found
    const probe = await openSocket(cluster.base + '/signal?room=' + pair0.code)
    const probeMsg = nextMessage(probe, 5000)
    probe.send(JSON.stringify({ type: 'join', code: pair0.code }))
    const answer = await probeMsg
    result.assertions.deadRoomGone = answer && answer.type === 'error' && answer.code === 'room-not-found'
    result.timings.deadRoomAnswer = answer
    probe.close()
    // new rooms on the restarted shard work
    const pair2 = await createPair(cluster.base, 0)
    wireEcho(pair2)
    const relay2 = await relayOffer(pair2, 'post-restart')
    result.assertions.newRoomsAfterRestart = pair2.shard === 0 && relay2.type === 'answer'
    // unaffected shard still works
    const relayUndisturbed = await relayOffer(pair1, 'unaffected')
    result.assertions.unaffectedShardWorks = relayUndisturbed.type === 'answer'
    const stateAfter = await cluster.child.send({ type: 'state' })
    result.assertions.registryRoomsPostCheck = stateAfter.rooms
    result.assertions.routersAlive = stateAfter.routers.every((r) => r.listening)
    pair1.creator.close(); pair1.joiner.close(); pair2.creator.close(); pair2.joiner.close()
    await sleep(300)
    const usage = await cluster.child.send({ type: 'usage' })
    result.cleanup = { roomsAfterClose: usage.rooms, piped: usage.piped }
    result.assertions.registryCleanup = usage.rooms === 0 && usage.piped === 0
  } catch (error) {
    result.errors.push(String(error && error.stack || error))
  } finally {
    await stopCluster(cluster)
  }
  result.ok = result.errors.length === 0 && Object.values(result.assertions).every((value) => value === true || typeof value === 'number')
  return result
}

async function soakTest() {
  const cluster = await startCluster(WORKERS, ROUTERS)
  const base = cluster.base
  const result = { test: 'soak', transport: cluster.ready.transport, workers: WORKERS, routers: ROUTERS, durationMs: SOAK_MS, errors: [], samples: [] }
  const stopAt = performance.now() + SOAK_MS
  const rtts = new Float64Array(2_000_000)
  let rttCount = 0
  let cycles = 0
  let iceCount = 0
  let churnCreated = 0
  let churnClosed = 0
  let peerDisconnected = 0
  const unexpectedErrors = []
  const initialUsage = await cluster.child.send({ type: 'usage' })
  let pairs = []
  const closePair = (pair) => { pair.expected = true; try { pair.creator.close() } catch {}; try { pair.joiner.close() } catch {} }
  const wirePair = (pair) => {
    pair.busy = false
    pair.expected = false
    pair.creator.on('message', (data) => {
      const message = JSON.parse(data.toString())
      if (message.type === 'answer') {
        const latency = performance.now() - Number(message.sdp)
        if (rttCount < rtts.length) rtts[rttCount++] = latency
        pair.busy = false
        cycles++
      } else if (message.type === 'error') {
        unexpectedErrors.push({ kind: 'protocol-error', message })
      }
    })
    pair.joiner.on('message', (data) => {
      const message = JSON.parse(data.toString())
      if (message.type === 'offer') {
        if (pair.joiner.readyState === WebSocket.OPEN && !pair.expected) pair.joiner.send(JSON.stringify({ type: 'answer', sdp: message.sdp }))
      } else if (message.type === 'error') {
        unexpectedErrors.push({ kind: 'protocol-error', message })
      } else if (message.type === 'peer-disconnected') {
        peerDisconnected++
      }
    })
    const onUnexpectedClose = () => { if (!pair.expected) unexpectedErrors.push({ kind: 'unexpected-close', code: pair.code }) }
    pair.creator.on('close', onUnexpectedClose)
    pair.joiner.on('close', onUnexpectedClose)
    pair.creator.on('error', (error) => { if (!pair.expected) unexpectedErrors.push({ kind: 'ws-error', error: String(error && error.message) }) })
    pair.joiner.on('error', (error) => { if (!pair.expected) unexpectedErrors.push({ kind: 'ws-error', error: String(error && error.message) }) })
  }
  try {
    for (let i = 0; i < 16; i++) {
      const pair = await createPair(base, i % WORKERS)
      wirePair(pair)
      pairs.push(pair)
    }
    const tick = setInterval(() => {
      for (const pair of pairs) {
        if (!pair.busy && !pair.expected && pair.creator.readyState === WebSocket.OPEN) {
          pair.busy = true
          pair.creator.send(JSON.stringify({ type: 'offer', sdp: String(performance.now()) }))
        }
      }
    }, 5)
    const ice = setInterval(() => {
      const pair = pairs[Math.floor(Math.random() * pairs.length)]
      if (!pair || pair.expected || pair.creator.readyState !== WebSocket.OPEN || pair.joiner.readyState !== WebSocket.OPEN) return
      pair.creator.send(JSON.stringify({ type: 'ice-candidate', candidate: { candidate: 'candidate:r3' } }))
      pair.joiner.send(JSON.stringify({ type: 'ice-candidate', candidate: { candidate: 'candidate:r3' } }))
      iceCount += 2
    }, 40)
    const churn = setInterval(async () => {
      if (performance.now() > stopAt - 200) return
      const candidates = pairs.filter((p) => !p.expected)
      if (!candidates.length) return
      const victim = candidates[Math.floor(Math.random() * candidates.length)]
      closePair(victim)
      churnClosed++
      pairs = pairs.filter((p) => p !== victim)
      try {
        const replacement = await createPair(base, Math.floor(Math.random() * WORKERS))
        wirePair(replacement)
        pairs.push(replacement)
        churnCreated++
      } catch (error) {
        unexpectedErrors.push({ kind: 'churn-create-failed', error: String(error && error.message) })
      }
    }, 250)
    const usageTimer = setInterval(async () => {
      const usage = await cluster.child.send({ type: 'usage' })
      result.samples.push({
        atMs: Math.round(performance.now() - (stopAt - SOAK_MS)),
        totalRssMb: usage.totalRssMb,
        rooms: usage.rooms,
        piped: usage.piped,
        workerRestarts: usage.workerRestarts,
      })
    }, 5000)
    while (performance.now() < stopAt) await sleep(100)
    clearInterval(tick); clearInterval(ice); clearInterval(churn); clearInterval(usageTimer)
    await sleep(200)
    // final usage sample
    const usage = await cluster.child.send({ type: 'usage' })
    result.samples.push({ atMs: SOAK_MS, totalRssMb: usage.totalRssMb, rooms: usage.rooms, piped: usage.piped, workerRestarts: usage.workerRestarts, final: true })
    for (const pair of pairs) closePair(pair)
    await sleep(1200)
    const afterClose = await cluster.child.send({ type: 'usage' })
    result.throughput = { cycles, iceRelayed: iceCount, churnCreated, churnClosed, cyclesPerSec: +(cycles / (SOAK_MS / 1000)).toFixed(1) }
    result.latencyMs = (() => {
      if (!rttCount) return null
      const arr = Float64Array.from(rtts.subarray(0, rttCount)).sort()
      const at = (q) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))]
      return { count: rttCount, p50: +at(0.5).toFixed(3), p90: +at(0.9).toFixed(3), p99: +at(0.99).toFixed(3), p999: +at(0.999).toFixed(3) }
    })()
    const rssValues = result.samples.map((s) => s.totalRssMb)
    const half = Math.floor(rssValues.length / 2)
    const firstAvg = rssValues.slice(0, half).reduce((a, b) => a + b, 0) / Math.max(1, half)
    const lastAvg = rssValues.slice(half).reduce((a, b) => a + b, 0) / Math.max(1, rssValues.length - half)
    result.rss = {
      firstHalfAvgMb: +firstAvg.toFixed(1),
      lastHalfAvgMb: +lastAvg.toFixed(1),
      ratio: +(lastAvg / Math.max(0.1, firstAvg)).toFixed(3),
      peakMb: +Math.max(...rssValues).toFixed(1),
      plateauOk: lastAvg / Math.max(0.1, firstAvg) <= 1.2,
    }
    result.cleanup = { roomsAfterClose: afterClose.rooms, pipedAfterClose: afterClose.piped, workerRestarts: afterClose.workerRestarts - initialUsage.workerRestarts }
    result.peerDisconnectedNotices = peerDisconnected
    result.errors = unexpectedErrors.slice(0, 20)
    result.errorCount = unexpectedErrors.length
    result.assertions = {
      zeroUnexpectedErrors: unexpectedErrors.length === 0,
      zeroWorkerRestarts: afterClose.workerRestarts === initialUsage.workerRestarts,
      rssPlateau: result.rss.plateauOk,
      registryCleanup: afterClose.rooms === 0 && afterClose.piped === 0,
      trafficSustained: cycles > 0 && rttCount > 1000,
      p99Under150ms: result.latencyMs ? result.latencyMs.p99 < 150 : false,
    }
    result.ok = Object.values(result.assertions).every((value) => value === true)
  } catch (error) {
    result.errors.push(String(error && error.stack || error))
    result.ok = false
  } finally {
    await stopCluster(cluster)
  }
  return result
}

mkdirSync(RESULTS, { recursive: true })
const conditions = { node: process.version, cpus: os.cpus().length, loadavg: os.loadavg().map((v) => +v.toFixed(2)) }
const output = { generatedAt: new Date().toISOString(), conditions, skipFailover: SKIP_FAILOVER, skipSoak: SKIP_SOAK }
if (!SKIP_FAILOVER) {
  console.log('[harden] failover test...')
  output.failover = await failoverTest()
  console.log('[harden] failover: ' + JSON.stringify({ ok: output.failover.ok, timings: output.failover.timings, assertions: output.failover.assertions, errors: output.failover.errors.length }))
  writeFileSync(join(RESULTS, 'failover-r3.json'), JSON.stringify(output.failover, null, 2))
}
if (!SKIP_SOAK) {
  console.log('[harden] soak test ' + SOAK_MS + 'ms...')
  output.soak = await soakTest()
  console.log('[harden] soak: ' + JSON.stringify({ ok: output.soak.ok, throughput: output.soak.throughput, latencyMs: output.soak.latencyMs, rss: output.soak.rss, cleanup: output.soak.cleanup, errorCount: output.soak.errorCount, assertions: output.soak.assertions }))
  writeFileSync(join(RESULTS, 'soak-r3.json'), JSON.stringify(output.soak, null, 2))
}
writeFileSync(join(RESULTS, 'harden-r3.json'), JSON.stringify(output, null, 2))
console.log('WROTE ' + join(RESULTS, 'harden-r3.json'))
process.exit(0)
