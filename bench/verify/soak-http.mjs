
// 60s mixed-traffic soak against a real server child process: errors, p99 drift, RSS leak check.
import { spawn } from 'node:child_process'
import http from 'node:http'
import { readFileSync, writeFileSync, openSync, closeSync } from 'node:fs'
import { execSync } from 'node:child_process'

const args = process.argv.slice(2)
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d }
const label = get('label', 'soak')
const bundle = get('bundle')
const durationMs = Number(get('duration', '60000'))
const warmupMs = Number(get('warmup', '2000'))
const concurrency = Number(get('concurrency', '64'))
const outFile = get('out', 'bench/verify/results/soak.json')
const mix = get('mix', 'mixed')

const gcFile = 'bench/verify/results/' + label + '-gc.log'
const out = openSync(gcFile, 'w')
const child = spawn(process.execPath, ['--trace-gc', 'bench/verify/bench-server-http.mjs', bundle], { stdio: ['ignore', 'pipe', out] })
closeSync(out)
let stdout = ''
const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ready timeout')), 15000)
  child.stdout.on('data', (c) => { stdout += c.toString(); const l = stdout.split('\n').find((x) => x.startsWith('READY ')); if (l) { clearTimeout(timer); resolve(l) } })
  child.on('exit', (c) => { clearTimeout(timer); reject(new Error('server exit ' + c)) })
})
const [portStr, metaJson] = ready.slice(6).split(' ')
const port = Number(portStr)
const meta = JSON.parse(metaJson)

const statsQuery = () => new Promise((resolve) => {
  const r = http.request({ host: '127.0.0.1', port, path: '/__stats' }, (resp) => { let d = ''; resp.on('data', (c) => d += c); resp.on('end', () => { try { resolve(JSON.parse(d)) } catch { resolve({}) } }) })
  r.on('error', () => resolve({})); r.end()
})
const rssSamples = [{ t: 0, rssKb: Number(execSync('ps -o rss= -p ' + child.pid).toString().trim()) }]
const rssTimer = setInterval(() => {
  try { rssSamples.push({ t: Date.now(), rssKb: Number(execSync('ps -o rss= -p ' + child.pid).toString().trim()) }) } catch {}
}, 500)

const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency })
const lat = [] // {ms, t}
const statuses = {}
let errors = 0, n = 0, createCount = 0
const started = Date.now()
const end = started + warmupMs + durationMs
let warmed = false
const warmEnd = started + warmupMs
function once() {
  return new Promise((resolve) => {
    const isCreate = mix === 'mixed' && createCount++ % 4 === 0
    const opts = { host: '127.0.0.1', port, agent, method: isCreate ? 'POST' : 'GET', path: isCreate ? '/api/webrtc/rooms' : meta.inboxPath,
      headers: isCreate ? { 'content-type': 'application/json', 'content-length': 2 } : { 'x-webrtc-room-token': meta.token } }
    const t0 = process.hrtime.bigint()
    const req = http.request(opts, (resp) => {
      resp.resume()
      resp.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6
        statuses[resp.statusCode] = (statuses[resp.statusCode] || 0) + 1
        n++
        if (warmed) lat.push({ ms, t: Date.now() })
        resolve()
      })
    })
    req.on('error', () => { errors++; n++; resolve() })
    req.end(isCreate ? '{}' : undefined)
  })
}
let cpuAtWarm = {}, cpuAtEnd = {}
async function worker() {
  while (Date.now() < end) {
    if (!warmed && Date.now() >= warmEnd) { warmed = true; cpuAtWarm = await statsQuery() }
    await once()
  }
}
for (let i = 0; i < concurrency; i++) worker()
await new Promise((r) => setTimeout(r, end - Date.now() + 300))
cpuAtEnd = await statsQuery()
clearInterval(rssTimer)
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] }
const t0 = lat.length ? lat[0].t : started
const tEnd = lat.length ? lat[lat.length - 1].t : started
const window = Math.max(1000, Math.min(10000, durationMs / 6))
const first = lat.filter((x) => x.t <= t0 + window).map((x) => x.ms)
const last = lat.filter((x) => x.t >= tEnd - window).map((x) => x.ms)
const exitPromise = new Promise((r) => child.on('exit', r))
child.kill('SIGTERM')
await exitPromise
const statsLine = stdout.split('\n').filter((l) => l.startsWith('STATS ')).pop()
const stats = statsLine ? JSON.parse(statsLine.slice(6)) : {}
const gcText = readFileSync(gcFile, 'utf8') + stdout
let gcEvents = 0, gcPauseMs = 0
for (const m of gcText.matchAll(/(Scavenge|Mark-Compact|Minor Mark-Compact|IncrementalMarking|Mark-Sweep)[^\n]*?([\d.]+) \/ ([\d.]+) ms/g)) { gcEvents++; gcPauseMs += Number(m[2]) }
const rssStart = rssSamples[0].rssKb
const rssEnd = rssSamples[rssSamples.length - 1].rssKb
const rssPeak = Math.max(...rssSamples.map((s) => s.rssKb))
const result = {
  label, durationMs, totalRequests: n, errors, statuses,
  p50: pct(lat.map((x) => x.ms), 50), p90: pct(lat.map((x) => x.ms), 90),
  p99: pct(lat.map((x) => x.ms), 99), p999: pct(lat.map((x) => x.ms), 99.9),
  windowMs: window, p99FirstWindow: pct(first, 99), p99LastWindow: pct(last, 99), firstWindowCount: first.length, lastWindowCount: last.length,
  rssStartKb: rssStart, rssEndKb: rssEnd, rssPeakKb: rssPeak, rssGrowthKb: rssEnd - rssStart,
  cpuUserMs: cpuAtEnd.cpuUserMs !== undefined && cpuAtWarm.cpuUserMs !== undefined ? Math.round(cpuAtEnd.cpuUserMs - cpuAtWarm.cpuUserMs) : stats.cpuUserMs,
  cpuSystemMs: cpuAtEnd.cpuSystemMs !== undefined && cpuAtWarm.cpuSystemMs !== undefined ? Math.round(cpuAtEnd.cpuSystemMs - cpuAtWarm.cpuSystemMs) : stats.cpuSystemMs,
  heapUsed: stats.heapUsed, rssAtEndKb: Math.round((cpuAtEnd.rss || 0) / 1024),
  gcEvents, gcPauseMs, crashed: false,
}
writeFileSync(outFile, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 1))