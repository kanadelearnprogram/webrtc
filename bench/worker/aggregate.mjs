import { readFileSync, writeFileSync } from 'node:fs'

// usage: node aggregate.mjs --label baseline --out baseline.md file1.json file2.json file3.json [--model file-model.json ...]
const argv = process.argv.slice(2)
const get = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : null }
const label = get('label') || 'run'
const outPath = get('out')
const sep = argv.indexOf('--')
const files = sep >= 0 ? argv.slice(sep + 1) : argv.filter((a) => a.endsWith('.json'))
const modelFile = get('model')

const read = (p) => JSON.parse(readFileSync(p, 'utf8'))
const runs = files.map(read)
const median = (xs) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const med = (getter) => { const v = median(runs.map(getter).filter((x) => typeof x === 'number')); return v === null ? null : +v.toFixed(3) }
const endpoints = ['create', 'join', 'poll', 'relay', 'leave']
const lines = []
lines.push('# Bench: ' + label)
lines.push('')
lines.push('Runs: ' + runs.map((r) => r.label).join(', ') + ' (median of ' + runs.length + ')')
const c = runs[0].conditions
lines.push('Conditions: node ' + c.node + ', ' + c.cpus + ' cpus, concurrency ' + c.concurrency + ', warmup ' + c.warmupSec + 's, measure ' + c.measureSec + 's, seedRooms ' + c.seedRooms + ', modelLatencyMs ' + c.modelLatencyMs + ', loadavg@run ' + JSON.stringify(c.loadavg) + ' (shared machine)')
lines.push('')
lines.push('## Throughput / resources (median)')
lines.push('| metric | value |')
lines.push('|---|---|')
const metric = (name, getter, unit = '') => lines.push('| ' + name + ' | ' + med(getter) + unit + ' |')
metric('achieved RPS (client-observed, closed-loop C=64)', (r) => r.throughput.rps)
metric('server requests/s', (r) => r.throughput.serverRps)
metric('errors', (r) => r.errors.count)
metric('server CPU ms/request', (r) => r.server.cpuMsPerRequest)
metric('server CPU % of one core', (r) => r.server.cpuPctOfOneCore, '%')
metric('peak RSS MB', (r) => r.server.peakRssMb)
metric('GC events/s', (r) => r.gc.perSec)
metric('GC pause ms/s', (r) => r.gc.pauseMsPerSec)
metric('GC total pause ms', (r) => r.gc.totalPauseMs)
metric('SQL statements/request', (r) => r.sql.statementsPerRequest)
metric('SQL round-trips/request', (r) => r.sql.roundTripsPerRequest)
metric('SQL exec ms/request', (r) => r.sql.execMsPerRequest)
metric('SQL exec us/statement', (r) => r.sql.execUsPerStatement)
lines.push('')
lines.push('## Latency ms (median of per-run percentiles)')
lines.push('| endpoint | n | p50 | p90 | p99 | p999 | max |')
lines.push('|---|---|---|---|---|---|---|')
for (const ep of endpoints) {
  lines.push('| ' + ep + ' | ' + med((r) => r.perEndpoint[ep].client.count) + ' | ' + med((r) => r.perEndpoint[ep].client.p50) + ' | ' + med((r) => r.perEndpoint[ep].client.p90) + ' | ' + med((r) => r.perEndpoint[ep].client.p99) + ' | ' + med((r) => r.perEndpoint[ep].client.p999) + ' | ' + med((r) => r.perEndpoint[ep].client.max) + ' |')
}
lines.push('| ALL | ' + med((r) => r.latencyMsOverall.count) + ' | ' + med((r) => r.latencyMsOverall.p50) + ' | ' + med((r) => r.latencyMsOverall.p90) + ' | ' + med((r) => r.latencyMsOverall.p99) + ' | ' + med((r) => r.latencyMsOverall.p999) + ' | ' + med((r) => r.latencyMsOverall.max) + ' |')
lines.push('')
lines.push('## SQL statements by query (run 1 counts)')
lines.push('| query | executions | execMs |')
lines.push('|---|---|---|')
for (const q of runs[0].sql.bySql) lines.push('| ' + q.sql.replace(/\|/g, '/').slice(0, 90) + ' | ' + q.count + ' | ' + q.execMs + ' |')
if (modelFile) {
  const m = read(modelFile)
  lines.push('')
  lines.push('## Modeled D1 +' + m.conditions.modelLatencyMs + 'ms/statement round-trip scenario (clearly MODELED, not measured)')
  lines.push('| endpoint | count | p50 | p90 | p99 | p999 |')
  lines.push('|---|---|---|---|---|---|')
  for (const ep of endpoints) lines.push('| ' + ep + ' | ' + m.perEndpoint[ep].client.count + ' | ' + m.perEndpoint[ep].client.p50 + ' | ' + m.perEndpoint[ep].client.p90 + ' | ' + m.perEndpoint[ep].client.p99 + ' | ' + m.perEndpoint[ep].client.p999 + ' |')
  lines.push('| ALL | ' + m.latencyMsOverall.count + ' | ' + m.latencyMsOverall.p50 + ' | ' + m.latencyMsOverall.p90 + ' | ' + m.latencyMsOverall.p99 + ' | ' + m.latencyMsOverall.p999 + ' |')
  lines.push('')
  lines.push('Modeled: server statements/request ' + m.sql.statementsPerRequest + ', SQL round-trips/request ' + m.sql.roundTripsPerRequest + ', achieved RPS ' + m.throughput.rps)
}
const md = lines.join('\n') + '\n'
if (outPath) writeFileSync(outPath, md)
console.log(md)
