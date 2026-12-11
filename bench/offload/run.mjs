// @ts-nocheck
// Offload bench orchestrator: bundles the entry with esbuild, runs each scenario in its own
// child process (warmup>=2s + 3x8s reps median, --trace-gc), writes raw JSON + markdown.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus, loadavg, totalmem } from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const BENCH = resolve(ROOT, 'bench/offload')
const BUILD = resolve(BENCH, '.build')
const RESULTS = resolve(BENCH, 'results')
mkdirSync(BUILD, { recursive: true })
mkdirSync(RESULTS, { recursive: true })

const WARMUP_MS = process.env.WARMUP_MS || '2000'
const REP_MS = process.env.REP_MS || '8000'
const REPEATS = process.env.REPEATS || '3'

const baselineScenarios = ['hash-file-64m', 'recv-64m', 'send-64m']
const currentScenarios = ['hash-file-main-64m', 'hash-file-worker-64m', 'recv-main-64m', 'recv-worker-64m', 'send-64m', 'hash-native-8m', 'hash-noble-8m', 'hash-wasm-8m']

function bundle() {
  const esbuild = resolve(ROOT, 'node_modules/.bin/esbuild')
  const out = resolve(BUILD, 'bench-entry.mjs')
  const result = spawnSync(esbuild, [
    resolve(BENCH, 'bench-entry.ts'), '--bundle', '--format=esm', '--platform=node',
    '--outfile=' + out, '--external:hash-wasm', '--external:@noble/hashes', '--log-level=warning',
  ], { cwd: ROOT, encoding: 'utf8' })
  if (result.status !== 0) { console.error(result.stdout, result.stderr); process.exit(1) }
  return out
}

const GC_LINE = /^\[\d+:0x[0-9a-f]+\].*?ms: (Scavenge|Mark-Compact|Mark-Sweep|Minor Mark-Sweep|Minor Mark-Compact)\b/
const GC_PAUSE = /, (\d+(?:\.\d+)?) \/ (\d+(?:\.\d+)?) ms/
function runScenario(entry, mode, name) {
  return new Promise((resolvePromise) => {
    const before = loadavg()
    const started = Date.now()
    const child = spawn(process.execPath, ['--trace-gc', entry, mode, name], {
      cwd: ROOT, env: { ...process.env, WARMUP_MS, REP_MS, REPEATS },
    })
    let buffer = ''
    let resultLine = ''
    let gcCount = 0
    let gcPauseMs = 0
    const tail = []
    const onData = (chunk) => {
      buffer += chunk.toString()
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.startsWith('RESULT ')) resultLine = line.slice(7)
        else if (GC_LINE.test(line)) { gcCount++; const m = line.match(GC_PAUSE); if (m) gcPauseMs += Number(m[1]) }
        else { tail.push(line); if (tail.length > 20) tail.shift() }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('close', (code) => {
      if (code !== 0 || !resultLine) {
        console.error('FAILED', mode, name, 'exit', code, tail.join(' | ').slice(-2000))
        process.exit(1)
      }
      const payload = JSON.parse(resultLine)
      resolvePromise({ mode, name, elapsedMs: Date.now() - started, loadBefore: before, loadAfter: loadavg(), gcCount, gcPauseMs, ...payload })
    })
  })
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function summarize(run) {
  const MB = 1024 * 1024
  const reps = run.reps
  const bytes = median(reps.map((r) => r.bytes))
  const wallMs = median(reps.map((r) => r.wallMs))
  const cpuMs = median(reps.map((r) => r.cpuMs))
  const mainCpuMs = median(reps.map((r) => r.mainCpuMs))
  const phasesMs = run.phases ? { ...run.phases } : undefined
  return {
    scenario: run.name,
    mode: run.mode,
    medianMBps: bytes / MB / (wallMs / 1000),
    cpuMsPerMiB: cpuMs / bytes * MB,
    mainCpuMsPerMiB: mainCpuMs / bytes * MB,
    mainCpuShare: cpuMs ? mainCpuMs / cpuMs : 0,
    opsPerSec: median(reps.map((r) => r.ops)) / (wallMs / 1000),
    peakRssMiB: run.peak.rss / MB,
    peakHeapMiB: run.peak.heap / MB,
    gcCount: run.gcCount,
    gcPauseMs: run.gcPauseMs,
    reps: reps.map((r) => ({ bytes: r.bytes, wallMs: r.wallMs, cpuMs: r.cpuMs, mainCpuMs: r.mainCpuMs, ops: r.ops })),
    phasesMs,
    loadBefore: run.loadBefore,
    loadAfter: run.loadAfter,
    node: run.node,
  }
}

const entry = bundle()
const all = {}
const rows = {}
for (const [mode, names] of [['baseline', baselineScenarios], ['current', currentScenarios]]) {
  rows[mode] = []
  for (const name of names) {
    const run = await runScenario(entry, mode, name)
    const summary = summarize(run)
    rows[mode].push(summary)
    all[mode] ??= {}
    all[mode][name] = run
    writeFileSync(resolve(RESULTS, 'raw-partial.json'), JSON.stringify({ runs: all, summaries: rows }, null, 2))
    console.log(mode.padEnd(8), name.padEnd(20),
      'median ' + summary.medianMBps.toFixed(1).padStart(8) + ' MB/s',
      'cpu ' + summary.cpuMsPerMiB.toFixed(3) + ' ms/MiB',
      'main ' + summary.mainCpuMsPerMiB.toFixed(3) + ' ms/MiB',
      '(' + (summary.mainCpuShare * 100).toFixed(0) + '%)',
      'rss ' + summary.peakRssMiB.toFixed(0) + 'MiB',
      'gc ' + summary.gcCount)
  }
}

const meta = {
  when: new Date().toISOString(),
  node: process.version,
  host: cpus()[0]?.model,
  cores: cpus().length,
  totalMemGiB: Math.round(totalmem() / 1024 ** 3),
  loadavgBefore: loadavg(),
  loadavgAfter: loadavg(),
  protocol: 'warmup ' + WARMUP_MS + 'ms + ' + REPEATS + 'x' + REP_MS + 'ms reps median, each scenario own child process, --trace-gc; mock DataChannel drains instantly',
}
writeFileSync(resolve(RESULTS, 'raw.json'), JSON.stringify({ meta, runs: all, summaries: rows }, null, 2))

const md = []
md.push('# Data-plane SHA-256 acceleration bench (round 2, task-7 ④)')
md.push('')
md.push('- when: ' + meta.when + '; node ' + meta.node + '; ' + meta.host + ' (' + meta.cores + ' cores, ' + meta.totalMemGiB + 'GiB)')
md.push('- protocol: ' + meta.protocol)
md.push('- loadavg before: ' + meta.loadavgBefore.map((n) => n.toFixed(2)).join('/') + '; after: ' + meta.loadavgAfter.map((n) => n.toFixed(2)).join('/'))
md.push('')
md.push('## Baseline (pristine HEAD modules) vs current (wasm streaming + worker offload)')
md.push('')
md.push('| scenario | median MB/s | CPU ms/MiB | main-thread ms/MiB | main share | peak RSS MiB | peak heap MiB | GC count/pause ms |')
md.push('|---|---|---|---|---|---|---|---|')
for (const mode of ['baseline', 'current']) for (const row of rows[mode]) {
  md.push('| ' + mode + ':' + row.scenario + ' | ' + row.medianMBps.toFixed(2) + ' | ' + row.cpuMsPerMiB.toFixed(3) + ' | ' + row.mainCpuMsPerMiB.toFixed(3) + ' | ' + (row.mainCpuShare * 100).toFixed(0) + '% | ' + row.peakRssMiB.toFixed(0) + ' | ' + row.peakHeapMiB.toFixed(1) + ' | ' + row.gcCount + '/' + row.gcPauseMs.toFixed(0) + ' |')
}
md.push('')
md.push('## Phase breakdown (accumulated ms across one 1500 ms explain loop)')
md.push('')
for (const mode of ['baseline', 'current']) for (const row of rows[mode]) {
  if (!row.phasesMs) continue
  md.push('- **' + mode + ':' + row.scenario + '**: ' + Object.entries(row.phasesMs).map(([k, v]) => k + '=' + v.toFixed(1) + 'ms').join(', '))
}
writeFileSync(resolve(RESULTS, 'summary.md'), md.join('\n') + '\n')
console.log('\nwrote', resolve(RESULTS, 'raw.json'), 'and summary.md')
