import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const label = process.argv[2] || 'baseline'
const reps = Number(process.argv[3] || '3')
const profile = process.argv.includes('--profile')
const resultsDir = join(here, 'results')
mkdirSync(resultsDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

const median = (values) => {
  const arr = [...values].sort((a, b) => a - b)
  if (!arr.length) return 0
  const mid = Math.floor(arr.length / 2)
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2
}

const repResults = []
for (let rep = 0; rep < reps; rep++) {
  const out = join(resultsDir, 'raw-' + label + '-' + stamp + '-rep' + rep + '.json')
  const env = { ...process.env }
  if (profile && rep === 0) {
    const dir = join(resultsDir, 'profile-' + label)
    mkdirSync(dir, { recursive: true })
    env.SERVER_NODE_ARGS = '--cpu-prof --cpu-prof-dir=' + dir
  }
  execFileSync(process.execPath, [join(here, 'build', 'loadgen.mjs'), '--label', label, '--rep', String(rep), '--out', out], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  })
  const result = JSON.parse(readFileSync(out, 'utf8'))
  repResults.push(result)
  console.log('[rep ' + rep + '] throughput=' + Math.round(result.saturation.throughput) + ' msg/s cpu/msg=' + (result.saturation.cpuPerMsg * 1000).toFixed(2) + 'us p99=' + result.saturation.rtt.p99.toFixed(2) + 'ms errors=' + result.errors)
}

const summary = {
  label,
  stamp,
  conditions: repResults[0].process,
  config: repResults[0].config,
  reps: repResults,
  aggregate: {
    throughput: median(repResults.map((r) => r.saturation.throughput)),
    cpuPerMsgUs: median(repResults.map((r) => r.saturation.cpuPerMsg * 1000)),
    p50: median(repResults.map((r) => r.saturation.rtt.p50)),
    p90: median(repResults.map((r) => r.saturation.rtt.p90)),
    p99: median(repResults.map((r) => r.saturation.rtt.p99)),
    p999: median(repResults.map((r) => r.saturation.rtt.p999)),
    peakRssMb: median(repResults.map((r) => r.memory.peakRssBytes / 1048576)),
    gcEvents: median(repResults.map((r) => r.gc.events)),
    gcPauseMs: median(repResults.map((r) => r.gc.pauseMs)),
    lightP50: median(repResults.map((r) => r.light.rtt.p50)),
    lightP99: median(repResults.map((r) => r.light.rtt.p99)),
    coreP50: median(repResults.map((r) => r.core.p50)),
    coreP99: median(repResults.map((r) => r.core.p99)),
    errors: repResults.reduce((sum, r) => sum + r.errors, 0),
  },
}
const summaryPath = join(resultsDir, label + '-summary.json')
writeFileSync(summaryPath, JSON.stringify(summary, null, 2))

const a = summary.aggregate
const cond = summary.conditions
const lines = []
lines.push('# WS signaling benchmark: ' + label)
lines.push('')
lines.push('Generated ' + new Date().toISOString() + ' | Node ' + cond.node + ' | ' + cond.cpus + ' cores | ' + cond.platform + '/' + cond.arch)
lines.push('')
lines.push('Config: ' + summary.config.pairs + ' ws pairs (offer+answer both directions), window=' + summary.config.sendWindow + ', warmup ' + summary.config.warmupMs + 'ms, measure ' + summary.config.measureMs + 'ms; light phase ' + summary.config.lightPairs + ' pairs window=1 for ' + summary.config.lightMs + 'ms; payload ~' + summary.config.payloadBytes + 'B; server and loadgen in separate processes; ' + reps + ' reps, median reported.')
lines.push('')
lines.push('| metric | median | per-rep |')
lines.push('| --- | ---: | --- |')
lines.push('| saturation throughput (msg/s) | ' + Math.round(a.throughput) + ' | ' + repResults.map((r) => Math.round(r.saturation.throughput)).join(', ') + ' |')
lines.push('| server CPU per message (us) | ' + a.cpuPerMsgUs.toFixed(2) + ' | ' + repResults.map((r) => (r.saturation.cpuPerMsg * 1000).toFixed(2)).join(', ') + ' |')
lines.push('| saturation delivery p50 (ms) | ' + a.p50.toFixed(3) + ' | ' + repResults.map((r) => r.saturation.rtt.p50.toFixed(3)).join(', ') + ' |')
lines.push('| saturation delivery p90 (ms) | ' + a.p90.toFixed(3) + ' | ' + repResults.map((r) => r.saturation.rtt.p90.toFixed(3)).join(', ') + ' |')
lines.push('| saturation delivery p99 (ms) | ' + a.p99.toFixed(3) + ' | ' + repResults.map((r) => r.saturation.rtt.p99.toFixed(3)).join(', ') + ' |')
lines.push('| saturation delivery p999 (ms) | ' + a.p999.toFixed(3) + ' | ' + repResults.map((r) => r.saturation.rtt.p999.toFixed(3)).join(', ') + ' |')
lines.push('| light-load p50 (ms) | ' + a.lightP50.toFixed(3) + ' | ' + repResults.map((r) => r.light.rtt.p50.toFixed(3)).join(', ') + ' |')
lines.push('| light-load p99 (ms) | ' + a.lightP99.toFixed(3) + ' | ' + repResults.map((r) => r.light.rtt.p99.toFixed(3)).join(', ') + ' |')
lines.push('| create->paired p50 (ms) | ' + a.coreP50.toFixed(3) + ' | ' + repResults.map((r) => r.core.p50.toFixed(3)).join(', ') + ' |')
lines.push('| create->paired p99 (ms) | ' + a.coreP99.toFixed(3) + ' | ' + repResults.map((r) => r.core.p99.toFixed(3)).join(', ') + ' |')
lines.push('| peak server RSS (MB) | ' + a.peakRssMb.toFixed(1) + ' | ' + repResults.map((r) => (r.memory.peakRssBytes / 1048576).toFixed(1)).join(', ') + ' |')
lines.push('| GC events (whole run) | ' + a.gcEvents + ' | ' + repResults.map((r) => r.gc.events).join(', ') + ' |')
lines.push('| GC pause total (ms) | ' + a.gcPauseMs.toFixed(2) + ' | ' + repResults.map((r) => r.gc.pauseMs.toFixed(2)).join(', ') + ' |')
lines.push('| errors | ' + a.errors + ' | |')
lines.push('')
lines.push('Raw per-rep JSON: `raw-' + label + '-*.json`')
writeFileSync(join(resultsDir, label + '.md'), lines.join('\n') + '\n')
console.log('wrote ' + summaryPath)
