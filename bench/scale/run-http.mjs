// Multi-process HTTP signaling (Sites Worker path) scale-out curve.
// Each "shard" is an independent single-process server + node:sqlite adapter
// spawned by bench/worker/run.mjs; loadgens are pinned per server because room
// state is process-local (rooms cannot be round-robined across processes, the
// same affinity constraint as WS rooms). N servers x C=32 clients each.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..', '..')
const RESULTS = join(here, 'results', 'http')
const RUNNER = join(ROOT, 'bench', 'worker', 'run.mjs')
const BUNDLE = join(here, 'build', 'http-signaling-head.mjs')
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback }
const SERVERS = arg('servers', '1,4,8,12').split(',').map(Number)
const REPS = Number(arg('reps', '2'))
const CONCURRENCY = Number(arg('concurrency', '32'))
const WARMUP_SEC = Number(arg('warmup', '2'))
const MEASURE_SEC = Number(arg('measure', '8'))
const median = (values) => {
  const arr = values.filter((v) => typeof v === 'number' && !Number.isNaN(v)).sort((a, b) => a - b)
  if (!arr.length) return null
  const mid = Math.floor(arr.length / 2)
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2
}

function runOne(n, rep, index) {
  const label = 'http-n' + n + '-rep' + rep + '-i' + index
  const outDir = join(RESULTS, 'raw', 'n' + n + '-rep' + rep) + '/'
  mkdirSync(outDir, { recursive: true })
  const child = spawn(process.execPath, [
    RUNNER, '--label', label, '--warmup', String(WARMUP_SEC), '--measure', String(MEASURE_SEC),
    '--concurrency', String(CONCURRENCY), '--out-dir', outDir,
  ], {
    cwd: ROOT,
    env: { ...process.env, BENCH_SIGNALING_BUNDLE: BUNDLE },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stdout.on('data', () => {})
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  return new Promise((resolvePromise) => {
    child.once('exit', (exitCode) => {
      let raw = null
      try { raw = JSON.parse(readFileSync(join(outDir, label + '.json'), 'utf8')) } catch {}
      resolvePromise({ n, rep, index, exitCode, raw, stderrTail: stderr.slice(-800) })
    })
  })
}

function aggregateRep(n, rep, runs) {
  const ok = runs.filter((run) => run.raw && run.exitCode === 0)
  const raws = ok.map((run) => run.raw)
  const serverRequests = raws.reduce((sum, r) => sum + r.throughput.serverRequests, 0)
  const ops = raws.reduce((sum, r) => sum + r.throughput.ops, 0)
  const cpuMs = raws.reduce((sum, r) => sum + r.server.cpuMs, 0)
  const perEndpoint = {}
  for (const r of raws) {
    for (const [name, data] of Object.entries(r.perEndpoint)) {
      if (!perEndpoint[name]) perEndpoint[name] = { count: 0, p50: [], p99: [] }
      perEndpoint[name].count += data.client.count
      if (data.client.p50 !== null) perEndpoint[name].p50.push(data.client.p50)
      if (data.client.p99 !== null) perEndpoint[name].p99.push(data.client.p99)
    }
  }
  for (const entry of Object.values(perEndpoint)) {
    entry.p50 = median(entry.p50); entry.p99 = median(entry.p99)
  }
  return {
    servers: n, rep,
    throughputRps: raws.reduce((sum, r) => sum + r.throughput.rps, 0),
    ops,
    perServerRps: raws.map((r) => r.throughput.rps),
    serverRequests,
    serverCpuMs: cpuMs,
    cpuMsPerRequest: serverRequests ? cpuMs / serverRequests : null,
    cpuPctOfOneCoreTotal: raws.reduce((sum, r) => sum + r.server.cpuPctOfOneCore, 0),
    peakRssMbTotal: +raws.reduce((sum, r) => sum + r.server.peakRssMb, 0).toFixed(1),
    errors: raws.reduce((sum, r) => sum + r.errors.count, 0),
    handlerErrors: raws.reduce((sum, r) => sum + r.server.handlerErrors, 0),
    latencyMsOverall: {
      p50: median(raws.map((r) => r.latencyMsOverall.p50)),
      p90: median(raws.map((r) => r.latencyMsOverall.p90)),
      p99: median(raws.map((r) => r.latencyMsOverall.p99)),
      p999: median(raws.map((r) => r.latencyMsOverall.p999)),
      p99Max: Math.max(...raws.map((r) => r.latencyMsOverall.p99 || 0)),
    },
    perEndpoint,
    sqlStatementsPerRequest: serverRequests ? raws.reduce((sum, r) => sum + r.sql.executes, 0) / serverRequests : null,
    gcEventsPerProcess: median(raws.map((r) => r.gc.events)),
    gcPauseMsPerProcess: median(raws.map((r) => r.gc.pauseTotalMs)),
    conditions: { node: process.version, cpus: os.cpus().length, loadavg: os.loadavg().map((v) => +v.toFixed(2)), concurrencyPerServer: CONCURRENCY },
    failures: runs.filter((run) => !ok.includes(run)).map((run) => ({ index: run.index, exitCode: run.exitCode, stderr: run.stderrTail })),
  }
}

mkdirSync(RESULTS, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const startedAt = new Date().toISOString()
const scenarios = []
for (const n of SERVERS) {
  const reps = []
  for (let rep = 0; rep < REPS; rep++) {
    const runs = await Promise.all(Array.from({ length: n }, (_, index) => runOne(n, rep, index)))
    const aggregate = aggregateRep(n, rep, runs)
    reps.push(aggregate)
    console.log('[http] n=' + n + ' rep=' + rep + ' rps=' + Math.round(aggregate.throughputRps) + ' errors=' + aggregate.errors + ' loadavg=' + aggregate.conditions.loadavg.join(','))
  }
  scenarios.push({
    servers: n, reps,
    median: {
      throughputRps: median(reps.map((r) => r.throughputRps)),
      perServerRps: median(reps.map((r) => r.throughputRps / n)),
      cpuMsPerRequest: median(reps.map((r) => r.cpuMsPerRequest)),
      cpuPctOfOneCoreTotal: median(reps.map((r) => r.cpuPctOfOneCoreTotal)),
      peakRssMbTotal: median(reps.map((r) => r.peakRssMbTotal)),
      p50: median(reps.map((r) => r.latencyMsOverall.p50)),
      p99: median(reps.map((r) => r.latencyMsOverall.p99)),
      p999: median(reps.map((r) => r.latencyMsOverall.p999)),
      errors: reps.reduce((sum, r) => sum + r.errors, 0),
      sqlStatementsPerRequest: median(reps.map((r) => r.sqlStatementsPerRequest)),
    },
  })
}
const output = {
  label: 'http-multiprocess-scale',
  note: 'N independent single-process HTTP signaling servers (node:sqlite adapter), each with its own pinned loadgen clients (C=32); aggregate rps sums servers. Same-host, loadgens co-located on the same 12 cores.',
  bundle: BUNDLE,
  startedAt, endedAt: new Date().toISOString(),
  config: { servers: SERVERS, reps: REPS, concurrencyPerServer: CONCURRENCY, warmupSec: WARMUP_SEC, measureSec: MEASURE_SEC },
  scenarios,
}
const outPath = join(RESULTS, 'http-scale-' + stamp + '.json')
writeFileSync(outPath, JSON.stringify(output, null, 2))
console.log('WROTE ' + outPath)
process.exit(0)
