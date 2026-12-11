import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const BUILD = path.join(HERE, '.build', 'bench-entry.mjs')
const RESULTS = path.join(HERE, 'results')
const PROFILES = path.join(HERE, 'profiles')
const condition = process.argv[2] || 'baseline'
const profile = process.argv.includes('--profile')
const SCENARIOS = ['hash-native-1m', 'hash-noble-64m', 'aes-enc', 'aes-dec', 'send-pipeline', 'recv-pipeline', 'recv-partial']
const WARMUP_MS = process.env.WARMUP_MS || '2000'
const REP_MS = process.env.REP_MS || '8000'
const REPEATS = process.env.REPEATS || '3'
const MB = 1024 * 1024

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
mkdirSync(RESULTS, { recursive: true })
mkdirSync(path.join(HERE, '.build'), { recursive: true })

await build({
  entryPoints: [path.join(HERE, 'bench-entry.ts')],
  bundle: true, platform: 'node', format: 'esm', outfile: BUILD, logLevel: 'error',
  target: 'node20', absWorkingDir: ROOT,
})

function gitRev() {
  try { return readFileSync(path.join(ROOT, '.git/HEAD'), 'utf8').trim() } catch { return '' }
}
function runChild(args, env = {}, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env } })
    let out = '', err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => resolve({ code, out, err }))
  })
}
function parseGc(stderr) {
  let events = 0, pauseMs = 0
  const re = /(Scavenge|Mark-Compact|Mark-Sweep|Minor Mark-Sweep|Minor Mark-Compact)[^\n]*?([0-9.]+) \/ ([0-9.]+) ms/g
  let m
  while ((m = re.exec(stderr))) { events++; pauseMs += parseFloat(m[2]) }
  return { events, pauseMs }
}
function summarize(rep) {
  return {
    mbps: rep.bytes / MB / (rep.wallMs / 1000),
    cpuMsPerMiB: rep.cpuMs / (rep.bytes / MB),
    opsPerSec: rep.ops / (rep.wallMs / 1000),
    wallMs: rep.wallMs,
    bytes: rep.bytes,
    ops: rep.ops,
  }
}

const loadBefore = os.loadavg()
const startedAt = new Date().toISOString()
const raw = { condition, startedAt, node: process.version, platform: os.platform() + ' ' + os.arch(), cpus: os.cpus().length, warmupMs: +WARMUP_MS, repMs: +REP_MS, repeats: +REPEATS, loadBefore, scenarios: {} }

async function pool(list, n, fn) {
  const results = {}
  let i = 0
  const workers = Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const idx = i++; const name = list[idx]; results[name] = await fn(name) }
  })
  await Promise.all(workers)
  return results
}

const results = await pool(SCENARIOS, 3, async (name) => {
  const res = await runChild(['--trace-gc', BUILD, name], { WARMUP_MS, REP_MS, REPEATS })
  const line = res.out.split('\n').find((l) => l.startsWith('RESULT '))
  if (!line) return { error: 'no result', stderr: res.err.slice(-2000), code: res.code }
  const data = JSON.parse(line.slice(7))
  const gc = parseGc(res.err)
  const reps = data.reps.map(summarize)
  const med = {
    mbps: median(reps.map((r) => r.mbps)),
    cpuMsPerMiB: median(reps.map((r) => r.cpuMsPerMiB)),
    opsPerSec: median(reps.map((r) => r.opsPerSec)),
  }
  const out = { scenario: name, reps, median: med, explain: data.explain, peak: data.peak, gc, stderrTail: res.code ? res.err.slice(-800) : '' }
  console.error(name.padEnd(16), 'mbps=', med.mbps.toFixed(2), 'cpuMs/MiB=', med.cpuMsPerMiB.toFixed(3), 'gc=', gc.events)
  return out
})
raw.scenarios = results
raw.loadAfter = os.loadavg()
raw.finishedAt = new Date().toISOString()

const rawPath = path.join(RESULTS, condition + '-raw.json')
writeFileSync(rawPath, JSON.stringify(raw, null, 2))

function phaseLine(explain) {
  if (!explain) return ''
  const entries = Object.entries(explain.phases).map(([k, v]) => k + '=' + (v / explain.bytes * MB * 1000).toFixed(0) + 'us/MiB')
  return entries.join(', ')
}
const rows = SCENARIOS.map((name) => {
  const s = results[name]
  if (!s || s.error) return '| ' + name + ' | ERROR | - | - | - | - |'
  return '| ' + name + ' | ' + s.median.mbps.toFixed(2) + ' | ' + s.median.cpuMsPerMiB.toFixed(3) + ' | ' + s.median.opsPerSec.toFixed(0) + ' | ' + s.gc.events + ' | ' + (s.peak ? (s.peak.rss / MB).toFixed(1) + '/' + (s.peak.heap / MB).toFixed(1) : '-') + ' |'
})
let md = '# Data-plane CPU bench - ' + condition + '\n\n'
md += '- when: ' + startedAt + ' -> ' + raw.finishedAt + '\n'
md += '- node: ' + process.version + '; host: ' + os.platform() + '/' + os.arch() + '; cpus: ' + os.cpus().length + '; branch HEAD: ' + gitRev() + '\n'
md += '- protocol: warmup ' + WARMUP_MS + 'ms, measure ' + REP_MS + 'ms x ' + REPEATS + ' reps (median), each scenario in its own child process, mock channel drains instantly (application-layer CPU ceiling, no network)\n'
md += '- loadavg before: ' + loadBefore.map((x) => x.toFixed(2)).join('/') + '; after: ' + raw.loadAfter.map((x) => x.toFixed(2)).join('/') + ' (shared 12-core machine)\n\n'
md += '| scenario | median MB/s | CPU ms/MiB | ops/s | GC events (whole run incl warmup) | peak RSS/heap MiB |\n|---|---|---|---|---|---|\n' + rows.join('\n') + '\n\n'
md += '## Phase breakdown (explain pass, us per MiB)\n\n'
for (const name of SCENARIOS) {
  const s = results[name]
  if (s && s.explain) md += '- **' + name + '**: ' + phaseLine(s.explain) + '\n'
}
writeFileSync(path.join(RESULTS, condition + '-summary.md'), md)

if (profile) {
  const dir = path.join(PROFILES, condition)
  mkdirSync(dir, { recursive: true })
  console.error('profiling...')
  await runChild(['--cpu-prof', '--cpu-prof-dir=' + dir, BUILD, 'profile'], { PROFILE_MS: process.env.PROFILE_MS || '2500', PROFILE_WARMUP_MS: process.env.PROFILE_WARMUP_MS || '400' })
  const files = readdirSync(dir).filter((f) => f.endsWith('.cpuprofile'))
  const top = []
  let totalUs = 0
  for (const f of files) {
    const prof = JSON.parse(readFileSync(path.join(dir, f), 'utf8'))
    const nodes = new Map(prof.nodes.map((n) => [n.id, n]))
    const self = new Map()
    let total = 0
    for (let i = 0; i < prof.samples.length; i++) {
      const id = prof.samples[i]
      const dt = prof.timeDeltas[i] || 0
      self.set(id, (self.get(id) || 0) + dt)
      total += dt
    }
    totalUs += total
    for (const [id, us] of self) {
      const n = nodes.get(id)
      if (!n) continue
      const cf = n.callFrame || {}
      const key = (cf.functionName || '(anonymous)') + ' @ ' + (cf.url || '').replace(ROOT, '').replace(/\?.*$/, '') + ':' + (cf.lineNumber >= 0 ? cf.lineNumber + 1 : '')
      const cur = top.find((t) => t.key === key)
      if (cur) cur.us += us
      else top.push({ key, us })
    }
  }
  top.sort((a, b) => b.us - a.us)
  const topN = top.slice(0, 15).map((t) => ({ ...t, pct: (t.us / totalUs) * 100 }))
  const topPath = path.join(RESULTS, condition + '-cpprof-top.json')
  writeFileSync(topPath, JSON.stringify({ files, totalUs, top: topN }, null, 2))
  md += '\n## CPU profile top self-time (--cpu-prof, loaded run)\n\n| # | function | file:line | self % |\n|---|---|---|---|\n'
  topN.forEach((t, i) => { md += '| ' + (i + 1) + ' | ' + t.key + ' | ' + t.pct.toFixed(2) + ' |\n' })
  writeFileSync(path.join(RESULTS, condition + '-summary.md'), md)
  console.error('top:', topN.slice(0, 8).map((t) => t.key + ' ' + t.pct.toFixed(1) + '%').join(' | '))
}
writeFileSync(path.join(RESULTS, condition + '-summary.md'), md)
console.error('\nSaved', rawPath)
