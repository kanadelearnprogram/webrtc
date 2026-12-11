// Run one scale-out scenario: N shard workers (direct) or N workers behind the
// front router, with N loadgen processes (one per worker worth of offered load).
// Server/worker processes are separate children from the loadgen processes.
// Protocol: setup -> barrier -> cpu-reset -> warmup -> measure -> cpu-report.
import { fork } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..', '..')
const RESULTS = join(here, 'results')
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback }
const WORKERS = Number(arg('workers', '1'))
const ROUTERS = Number(arg('routers', '1'))
const MODE = arg('mode', 'direct')
const BUNDLE = arg('bundle', 'current')
const REPS = Number(arg('reps', '3'))
const PAIRS = Number(arg('pairs', '64'))
const WINDOW = Number(arg('window', '8'))
const WARMUP_MS = Number(arg('warmup-ms', '2000'))
const MEASURE_MS = Number(arg('measure-ms', '8000'))
const NAME = arg('name', MODE + '-w' + WORKERS + '-' + BUNDLE)
const OUT = join(RESULTS, 'ws-' + NAME + '.json')
const BUNDLES = { current: join(here, 'build', 'worker-current.mjs'), baseline: join(here, 'build', 'worker-baseline.mjs') }
const LOADGEN = join(here, 'loadgen.mjs')
const CLUSTER = join(ROOT, 'scripts', 'cluster.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function spawnChild(modulePath, args, options = {}) {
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
  proc.on('message', (message) => {
    if (message && message.id !== undefined && pending.has(message.id)) {
      const fn = pending.get(message.id)
      pending.delete(message.id)
      fn(message)
    } else if (options.onMessage) options.onMessage(message)
  })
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
    stderrTail: () => stderrTail,
  }
}

// NOTE: V8 --trace-gc writes to stdout (verified on Node 26), not stderr.
function gcLine(line, counter) {
  if (!/Scavenge|Mark-Compact|Mark-Sweep/.test(line)) return
  counter.events++
  const m = /MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
  if (m) counter.pauseMs += Number(m[1])
}
function gcParser(counter) {
  return (chunk) => {
    for (const line of chunk.split('\n')) gcLine(line, counter)
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + label)
    await sleep(20)
  }
}

async function startInfra() {
  if (MODE === 'direct') {
    const states = []
    for (let shard = 0; shard < WORKERS; shard++) {
      const state = { shard, port: 0, gc: { events: 0, pauseMs: 0 }, gcAtReset: { events: 0, pauseMs: 0 } }
      state.child = spawnChild(BUNDLES[BUNDLE], [], {
        env: { SIGNAL_SHARD: String(shard), SIGNAL_SHARD_COUNT: String(WORKERS) },
        execArgv: ['--trace-gc'],
        onMessage: (m) => { if (m && m.type === 'worker-ready') state.port = m.port },
        onStdout: (line) => gcLine(line, state.gc),
        onStderr: gcParser(state.gc),
      })
      states.push(state)
    }
    await waitFor(() => states.every((s) => s.port > 0), 20000, 'worker-ready')
    return {
      kind: 'direct',
      ports: states.map((s) => s.port),
      routerPort: null,
      states,
      async reset() {
        await Promise.all(states.map((s) => s.child.send({ type: 'cpu-reset' })))
        for (const s of states) s.gcAtReset = { ...s.gc }
      },
      async report() {
        const reports = await Promise.all(states.map((s) => s.child.send({ type: 'cpu-report' })))
        return {
          router: null,
          workers: reports.map((report, index) => ({
            shard: index,
            cpuMs: report.cpuMs,
            peakRssMb: report.peakRssMb,
            connections: report.connections,
            rooms: report.rooms,
            gcEvents: states[index].gc.events - states[index].gcAtReset.events,
            gcPauseMs: +(states[index].gc.pauseMs - states[index].gcAtReset.pauseMs).toFixed(2),
          })),
        }
      },
      async stop() {
        for (const s of states) { try { s.child.proc.send({ type: 'shutdown' }) } catch {} }
        await Promise.all(states.map((s) => new Promise((res) => {
          const timer = setTimeout(() => { try { s.child.proc.kill('SIGKILL') } catch {}; res() }, 4000)
          s.child.proc.once('exit', () => { clearTimeout(timer); res() })
        })))
      },
    }
  }

  const routerGc = { events: 0, pauseMs: 0 }
  const routerGcAtReset = { events: 0, pauseMs: 0 }
  let readyInfo = null
  const child = spawnChild(CLUSTER, ['--workers', String(WORKERS), '--routers', String(ROUTERS), '--port', '0'], {
    env: { CLUSTER_WORKER_MODULE: BUNDLES[BUNDLE] },
    execArgv: ['--trace-gc'],
    onStdout: (line) => {
      const m = /^CLUSTER_READY (.*)$/.exec(line)
      if (m) readyInfo = JSON.parse(m[1])
      else gcLine(line, routerGc)
    },
    onStderr: gcParser(routerGc),
  })
  await waitFor(() => readyInfo !== null, 25000, 'cluster-ready')
  return {
    kind: 'router',
    ports: readyInfo.workers.map((w) => w.port),
    routerPort: readyInfo.routerPort,
    transport: readyInfo.transport || null,
    child,
    async reset() {
      await child.send({ type: 'cpu-reset' })
      routerGcAtReset.events = routerGc.events
      routerGcAtReset.pauseMs = routerGc.pauseMs
    },
    async report() {
      const report = await child.send({ type: 'cpu-report' })
      const distributorGcEvents = routerGc.events - routerGcAtReset.events
      const distributorGcPauseMs = +(routerGc.pauseMs - routerGcAtReset.pauseMs).toFixed(2)
      return {
        transport: report.transport || readyInfo.transport || null,
        router: {
          count: report.router ? report.router.count || 0 : 0,
          cpuMs: report.router ? report.router.cpuMs || 0 : 0,
          peakRssMb: report.router ? report.router.peakRssMb || 0 : 0,
          gcEvents: report.router ? report.router.gcEvents || 0 : 0,
          gcPauseMs: report.router ? report.router.gcPauseMs || 0 : 0,
          piped: report.router ? report.router.piped || 0 : 0,
          routed: report.router ? report.router.routed || null : null,
        },
        distributor: {
          ...(report.distributor || {}),
          gcEvents: distributorGcEvents,
          gcPauseMs: distributorGcPauseMs,
        },
        routers: report.routers || [],
        workers: report.workers,
      }
    },
    async stop() {
      try { child.proc.send({ type: 'shutdown' }) } catch {}
      await new Promise((res) => {
        const timer = setTimeout(() => { try { child.proc.kill('SIGKILL') } catch {}; res() }, 5000)
        child.proc.once('exit', () => { clearTimeout(timer); res() })
      })
    },
  }
}

function startLoadgen(index, target, roomQuery, label) {
  let resolveSetup
  let resolveResult
  const setupDone = new Promise((r) => { resolveSetup = r })
  const result = new Promise((r) => { resolveResult = r })
  const child = spawnChild(LOADGEN, [
    '--target', target,
    '--pairs', String(PAIRS),
    '--window', String(WINDOW),
    '--warmup-ms', String(WARMUP_MS),
    '--measure-ms', String(MEASURE_MS),
    '--room-query', roomQuery ? '1' : '0',
    '--label', label,
  ], {
    onMessage: (m) => { if (m && m.type === 'setup-done') resolveSetup(m) },
    onStdout: (line) => { const m = /^RESULT (.*)$/.exec(line); if (m) resolveResult(JSON.parse(m[1])) },
  })
  child.proc.once('exit', (code) => {
    const failure = { error: 'loadgen-exit-' + code, stderr: child.stderrTail() }
    resolveSetup(failure)
    resolveResult(failure)
  })
  return { index, child, setupDone, result }
}

function mergeHistograms(results) {
  const buckets = results[0].hist.buckets
  const counts = new Array(buckets + 1).fill(0)
  for (const result of results) for (let i = 0; i <= buckets; i++) counts[i] += result.hist.counts[i]
  return { bucketMs: results[0].hist.bucketMs, buckets, counts }
}
function percentileFromHist(hist, q) {
  const total = hist.counts.reduce((a, b) => a + b, 0)
  if (!total) return 0
  const target = Math.ceil(q * total)
  let cumulative = 0
  for (let i = 0; i < hist.counts.length; i++) {
    cumulative += hist.counts[i]
    if (cumulative >= target) return +(i * hist.bucketMs).toFixed(3)
  }
  return +(hist.buckets * hist.bucketMs).toFixed(3)
}

function aggregateRep(loadgenResults, serverReport, wallMs) {
  const ok = loadgenResults.filter((r) => !r.error)
  const failed = loadgenResults.length - ok.length
  const totalMsgs = ok.reduce((sum, r) => sum + r.saturation.msgs, 0)
  const totalWallMs = Math.max(...ok.map((r) => r.saturation.wallMs), 1)
  const hist = ok.length ? mergeHistograms(ok) : null
  const workerCpuMs = serverReport.workers.reduce((sum, w) => sum + (w.cpuMs || 0), 0)
  const routerCpuMs = serverReport.router ? serverReport.router.cpuMs : 0
  const distributorCpuMs = serverReport.distributor ? serverReport.distributor.cpuMs || 0 : 0
  const serverCpuMs = workerCpuMs + routerCpuMs + distributorCpuMs
  const loadCpuMs = ok.reduce((sum, r) => sum + r.saturation.loadCpuMs, 0)
  const peakRssMb = serverReport.workers.reduce((sum, w) => sum + (w.peakRssMb || 0), 0)
    + (serverReport.router ? serverReport.router.peakRssMb : 0)
    + (serverReport.distributor ? serverReport.distributor.peakRssMb || 0 : 0)
  const gcEvents = serverReport.workers.reduce((sum, w) => sum + (w.gcEvents || 0), 0)
    + (serverReport.router ? serverReport.router.gcEvents || 0 : 0)
    + (serverReport.distributor ? serverReport.distributor.gcEvents || 0 : 0)
  const gcPauseMs = serverReport.workers.reduce((sum, w) => sum + (w.gcPauseMs || 0), 0)
    + (serverReport.router ? serverReport.router.gcPauseMs || 0 : 0)
    + (serverReport.distributor ? serverReport.distributor.gcPauseMs || 0 : 0)
  return {
    throughput: totalMsgs / (totalWallMs / 1000),
    msgs: totalMsgs,
    wallMs: totalWallMs,
    rtt: hist ? {
      p50: percentileFromHist(hist, 0.5), p90: percentileFromHist(hist, 0.9),
      p99: percentileFromHist(hist, 0.99), p999: percentileFromHist(hist, 0.999),
    } : null,
    serverCpuMs, workerCpuMs, routerCpuMs, distributorCpuMs,
    cpuPerMsgUs: totalMsgs ? (serverCpuMs / totalMsgs) * 1000 : null,
    workerCpuPerMsgUs: totalMsgs ? (workerCpuMs / totalMsgs) * 1000 : null,
    routerCpuPerMsgUs: totalMsgs ? (routerCpuMs / totalMsgs) * 1000 : null,
    distributorCpuPerMsgUs: totalMsgs ? (distributorCpuMs / totalMsgs) * 1000 : null,
    routerCount: serverReport.router ? serverReport.router.count || 0 : 0,
    transport: serverReport.transport || null,
    routerRouted: serverReport.router ? serverReport.router.routed || null : null,
    distributor: serverReport.distributor ? {
      connections: serverReport.distributor.connections || 0,
      dispatched: serverReport.distributor.dispatched || 0,
      dropped: serverReport.distributor.dropped || 0,
      peakRssMb: serverReport.distributor.peakRssMb || 0,
    } : null,
    loadCpuMs, loadCpuPerMsgUs: totalMsgs ? (loadCpuMs / totalMsgs) * 1000 : null,
    serverCpuPct: +(serverCpuMs / totalWallMs * 100).toFixed(1),
    loadCpuPct: +(loadCpuMs / totalWallMs * 100).toFixed(1),
    peakRssMb: +peakRssMb.toFixed(1),
    gcEvents, gcPauseMs: +gcPauseMs.toFixed(2),
    errors: ok.reduce((sum, r) => sum + r.errors, 0) + failed,
    workers: serverReport.workers,
    router: serverReport.router,
  }
}

const median = (values) => {
  const arr = values.filter((v) => typeof v === 'number' && !Number.isNaN(v)).sort((a, b) => a - b)
  if (!arr.length) return null
  const mid = Math.floor(arr.length / 2)
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2
}

mkdirSync(RESULTS, { recursive: true })
const scenario = { name: NAME, workers: WORKERS, routers: MODE === 'router' ? ROUTERS : 0, mode: MODE, bundle: BUNDLE, loadgens: WORKERS, pairs: PAIRS, window: WINDOW, warmupMs: WARMUP_MS, measureMs: MEASURE_MS }
const startedAt = new Date().toISOString()
const reps = []
console.log('[run-one] ' + JSON.stringify(scenario))
for (let rep = 0; rep < REPS; rep++) {
  const loadavgBefore = os.loadavg().map((v) => +v.toFixed(2))
  const infra = await startInfra()
  try {
    const loadgens = []
    for (let i = 0; i < WORKERS; i++) {
      const target = MODE === 'direct' ? 'ws://127.0.0.1:' + infra.ports[i] : 'ws://127.0.0.1:' + infra.routerPort
      loadgens.push(startLoadgen(i, target, MODE === 'router', NAME + '-rep' + rep + '-lg' + i))
    }
    const setups = await Promise.all(loadgens.map((l) => l.setupDone))
    const setupFailure = setups.find((setup) => setup && setup.error)
    if (setupFailure) throw new Error('loadgen setup failed: ' + JSON.stringify(setupFailure))
    await infra.reset()
    for (const loadgen of loadgens) loadgen.child.send({ type: 'go' })
    await sleep(WARMUP_MS + MEASURE_MS + 800)
    const serverReport = await infra.report()
    const loadgenResults = await Promise.all(loadgens.map((l) => l.result))
    const wallMs = WARMUP_MS + MEASURE_MS
    const repResult = aggregateRep(loadgenResults, serverReport, wallMs)
    repResult.rep = rep
    repResult.loadavgBefore = loadavgBefore
    repResult.loadgenErrors = loadgenResults.filter((r) => r.error).map((r) => ({ error: r.error, stderr: r.stderr }))
    reps.push(repResult)
    console.log('[run-one] rep ' + rep + ' throughput=' + Math.round(repResult.throughput) + ' msg/s cpu/msg=' + (repResult.cpuPerMsgUs || 0).toFixed(2) + 'us routerCpu/msg=' + (repResult.routerCpuPerMsgUs || 0).toFixed(2) + 'us p99=' + (repResult.rtt ? repResult.rtt.p99 : '?') + 'ms errors=' + repResult.errors + ' loadavg=' + loadavgBefore.join(','))
  } finally {
    await infra.stop()
  }
}
const endedAt = new Date().toISOString()
const medianRep = {
  throughput: median(reps.map((r) => r.throughput)),
  cpuPerMsgUs: median(reps.map((r) => r.cpuPerMsgUs)),
  workerCpuPerMsgUs: median(reps.map((r) => r.workerCpuPerMsgUs)),
  routerCpuPerMsgUs: median(reps.map((r) => r.routerCpuPerMsgUs)),
  distributorCpuPerMsgUs: median(reps.map((r) => r.distributorCpuPerMsgUs)),
  routerCount: reps.length ? reps[0].routerCount : 0,
  transport: reps.length ? reps[0].transport : null,
  loadCpuPerMsgUs: median(reps.map((r) => r.loadCpuPerMsgUs)),
  p50: median(reps.map((r) => r.rtt && r.rtt.p50)),
  p90: median(reps.map((r) => r.rtt && r.rtt.p90)),
  p99: median(reps.map((r) => r.rtt && r.rtt.p99)),
  p999: median(reps.map((r) => r.rtt && r.rtt.p999)),
  serverCpuPct: median(reps.map((r) => r.serverCpuPct)),
  loadCpuPct: median(reps.map((r) => r.loadCpuPct)),
  peakRssMb: median(reps.map((r) => r.peakRssMb)),
  gcEvents: median(reps.map((r) => r.gcEvents)),
  gcPauseMs: median(reps.map((r) => r.gcPauseMs)),
  errors: reps.reduce((sum, r) => sum + r.errors, 0),
  perWorkerThroughput: median(reps.map((r) => r.throughput / WORKERS)),
}
const output = {
  scenario,
  conditions: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length, totalMemGB: +(os.totalmem() / 1073741824).toFixed(1) },
  startedAt, endedAt,
  measurements: { bucketMs: reps[0] && reps[0].rtt ? 0.1 : null, percentileNote: 'aggregate percentiles from merged 0.1ms client-side RTT histograms across loadgens; bucket resolution 0.1ms' },
  reps, median: medianRep,
}
writeFileSync(OUT, JSON.stringify(output, null, 2))
console.log('WROTE ' + OUT)
process.exit(0)
