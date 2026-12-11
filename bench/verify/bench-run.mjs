
// Independent load harness: server in child process, load generator here (separate process).
import { spawn } from 'node:child_process'
import { writeFileSync, readFileSync, mkdirSync, openSync, closeSync } from 'node:fs'
import http from 'node:http'
import { execSync } from 'node:child_process'

const args = process.argv.slice(2)
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d }
const label = get('label', 'run')
const bundle = get('bundle')
const reps = Number(get('reps', '3'))
const warmupMs = Number(get('warmup', '2000'))
const measureMs = Number(get('measure', '8000'))
const concurrency = Number(get('concurrency', '64'))
const outFile = get('out')
const profile = args.includes('--profile')
const profileDir = get('profiledir', 'bench/verify/results/cpuprof')
mkdirSync(profileDir, { recursive: true })

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}
function runLoad(port, path, token, receiverToken, durationMs) {
  return new Promise((resolve) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency })
    const lat = []
    const statuses = {}
    let errors = 0
    let createCount = 0
    const end = Date.now() + durationMs
    let done = 0
    function requestOnce() {
      return new Promise((res) => {
        const isCreate = createCount++ % 4 === 0
        const opts = { host: '127.0.0.1', port, agent, method: isCreate ? 'POST' : 'GET', path: isCreate ? '/api/webrtc/rooms' : path,
          headers: isCreate ? { 'content-type': 'application/json', 'content-length': 2 } : { 'x-webrtc-room-token': token } }
        const started = process.hrtime.bigint()
        const req = http.request(opts, (resp) => {
          resp.resume()
          resp.on('end', () => {
            lat.push(Number(process.hrtime.bigint() - started) / 1e6)
            statuses[resp.statusCode] = (statuses[resp.statusCode] || 0) + 1
            res()
          })
        })
        req.on('error', () => { errors++; res() })
        req.end(isCreate ? '{}' : undefined)
      })
    }
    async function worker() {
      while (Date.now() < end) { await requestOnce(); done++ }
    }
    const started = Date.now()
    for (let i = 0; i < concurrency; i++) worker()
    setTimeout(() => {
      agent.destroy()
      lat.sort((a, b) => a - b)
      const total = lat.reduce((a, b) => a + b, 0)
      resolve({
        count: lat.length, errors, statuses, durationMs: Date.now() - started,
        p50: percentile(lat, 50), p90: percentile(lat, 90), p99: percentile(lat, 99), p999: percentile(lat, 99.9),
        mean: lat.length ? total / lat.length : 0, max: lat.length ? lat[lat.length - 1] : 0,
      })
    }, durationMs)
  })
}
async function runRep(rep) {
  const gcFile = profileDir + '/' + label + '-rep' + rep + '-gc.log'
  const out = openSync(gcFile, 'w')
  const nodeArgs = ['--trace-gc']
  if (profile) nodeArgs.push('--cpu-prof', '--cpu-prof-dir=' + profileDir + '/' + label + '-rep' + rep)
  const child = spawn(process.execPath, [...nodeArgs, 'bench/verify/bench-server-http.mjs', bundle], { stdio: ['ignore', 'pipe', out] })
  closeSync(out)
  let stdout = ''
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server ready timeout')), 15000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
      const line = stdout.split('\n').find((l) => l.startsWith('READY '))
      if (line) { clearTimeout(timer); resolve(line) }
    })
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('server exited ' + code)) })
  })
  const [portStr, metaJson] = ready.slice(6).split(' ')
  const port = Number(portStr)
  const meta = JSON.parse(metaJson)
  // RSS sampler
  let rssPeakKb = 0
  const rssTimer = setInterval(() => {
    try {
      const rss = Number(execSync('ps -o rss= -p ' + child.pid).toString().trim())
      if (rss > rssPeakKb) rssPeakKb = rss
    } catch {}
  }, 150)
  const statsQuery = (p) => new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: p, path: '/__stats' }, (resp) => { let d = ''; resp.on('data', (c) => d += c); resp.on('end', () => { try { resolve(JSON.parse(d)) } catch { resolve({}) } }) })
    r.on('error', () => resolve({})); r.end()
  })
  const warm = await runLoad(port, meta.inboxPath, meta.token, meta.receiverToken, warmupMs)
  const cpuAtWarm = await statsQuery(port)
  const measured = await runLoad(port, meta.inboxPath, meta.token, meta.receiverToken, measureMs)
  const cpuAtEnd = await statsQuery(port)
  clearInterval(rssTimer)
  const exitPromise = new Promise((r) => child.on('exit', r))
  child.kill('SIGTERM')
  await exitPromise
  const statsLine = stdout.split('\n').filter((l) => l.startsWith('STATS ')).pop()
  const stats = statsLine ? JSON.parse(statsLine.slice(6)) : {}
  const gcText = readFileSync(gcFile, 'utf8') + stdout
  let gcEvents = 0, gcPauseMs = 0
  for (const m of gcText.matchAll(/(Scavenge|Mark-Compact|Minor Mark-Compact|IncrementalMarking|Mark-Sweep)[^\n]*?([\d.]+) \/ ([\d.]+) ms/g)) {
    gcEvents++; gcPauseMs += Number(m[2])
  }
  writeFileSync(gcFile, gcText)
  const cpuUserDelta = cpuAtEnd.cpuUserMs !== undefined && cpuAtWarm.cpuUserMs !== undefined ? cpuAtEnd.cpuUserMs - cpuAtWarm.cpuUserMs : null
  const cpuSystemDelta = cpuAtEnd.cpuSystemMs !== undefined && cpuAtWarm.cpuSystemMs !== undefined ? cpuAtEnd.cpuSystemMs - cpuAtWarm.cpuSystemMs : null
  const cpuMs = cpuUserDelta !== null ? cpuUserDelta + cpuSystemDelta : (stats.cpuUserMs || 0) + (stats.cpuSystemMs || 0)
  return {
    rep, n: measured.count, errors: measured.errors, statuses: measured.statuses,
    rps: measured.count / (measured.durationMs / 1000),
    p50: measured.p50, p90: measured.p90, p99: measured.p99, p999: measured.p999, mean: measured.mean, max: measured.max,
    cpuMs, cpuMsPerReq: measured.count ? cpuMs / measured.count : 0,
    rssPeakKb, heapUsed: stats.heapUsed, gcEvents, gcPauseMs, warmCount: warm.count,
    cpuMeasuredDuringWindow: cpuUserDelta !== null, rssAtEndKb: Math.round((cpuAtEnd.rss || 0) / 1024),
  }
}
const results = []
for (let i = 0; i < reps; i++) {
  const r = await runRep(i)
  results.push(r)
  console.log(label + ' rep' + i + ' rps=' + r.rps.toFixed(0) + ' p50=' + r.p50.toFixed(2) + ' p90=' + r.p90.toFixed(2) + ' p99=' + r.p99.toFixed(2) + ' cpu/req=' + r.cpuMsPerReq.toFixed(3) + 'ms rss=' + r.rssPeakKb + 'KB err=' + r.errors + ' gc=' + r.gcEvents + '/' + r.gcPauseMs.toFixed(1) + 'ms')
}
const med = (key) => { const v = results.map((r) => r[key]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)] }
const summary = { label, bundle, reps: results, median: Object.fromEntries(['rps', 'p50', 'p90', 'p99', 'p999', 'cpuMsPerReq', 'rssPeakKb', 'gcEvents', 'gcPauseMs'].map((k) => [k, med(k)])) }
if (outFile) writeFileSync(outFile, JSON.stringify(summary, null, 2))
console.log('MEDIAN ' + JSON.stringify(summary.median))