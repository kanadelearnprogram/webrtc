import { fork } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const label = opt('label', 'run')
const clientBundle = resolve(opt('client', 'bench/longpoll/.build/client-after.mjs'))
const serverBundle = resolve(opt('server-bundle', 'bench/longpoll/.build/http-after.mjs'))
const modelLatencyMs = Number(opt('model-latency', '0'))
const warmupSec = Number(opt('warmup', '2'))
const measureSec = Number(opt('measure', '8'))
const concurrency = Number(opt('concurrency', '32'))
const joinDelayMin = Number(opt('join-delay-min', '100'))
const joinDelayMax = Number(opt('join-delay-max', '400'))
const tailMs = Number(opt('tail', '1000'))
const outDir = opt('out-dir', 'bench/longpoll/results/raw/')
mkdirSync(outDir, { recursive: true })

const child = fork(resolve('bench/longpoll/server.mjs'), ['--model-latency', String(modelLatencyMs)], {
  env: { ...process.env, BENCH_SIGNALING_BUNDLE: serverBundle },
  execArgv: ['--trace-gc'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
})
let stderr = ''
child.stderr.on('data', (d) => { stderr += d.toString() })
child.stdout.on('data', (d) => { stderr += d.toString() })
const port = await new Promise((resolvePort, reject) => {
  child.once('message', (m) => m && m.type === 'ready' ? resolvePort(m.port) : reject(new Error('bad ready')) )
  child.once('exit', (code) => reject(new Error('server exited early ' + code)))
})
const ipc = (() => {
  let seq = 0
  const pending = new Map()
  child.on('message', (m) => { if (m && m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
  return (type) => new Promise((res, rej) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); rej(new Error('ipc timeout ' + type)) }, 60000)
    pending.set(id, (m) => { clearTimeout(timer); res(m) })
    child.send({ type, id })
  })
})()

const als = new AsyncLocalStorage()
const nativeFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  let url = typeof input === 'string' ? input : input.url
  if (url.startsWith('/')) url = 'http://127.0.0.1:' + port + url
  const method = (init && init.method) || 'GET'
  const ctx = als.getStore()
  if (ctx) {
    if (method === 'GET' && /\/signals/.test(url)) ctx.polls++
    else if (method === 'POST' && /\/join$/.test(url)) { ctx.joins++; ctx.joinAt = performance.now() }
    else if (method === 'POST' && /\/signals$/.test(url)) ctx.posts++
  }
  return nativeFetch(url, init)
}

const { openHttpSignaling } = await import(pathToFileURL(clientBundle).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const randJoinDelay = () => joinDelayMin + Math.random() * Math.max(0, joinDelayMax - joinDelayMin)

async function handshake() {
  return als.run({ polls: 0, posts: 0, joins: 0, joinAt: 0 }, () => new Promise((finish, fail) => {
    const ac = new AbortController()
    const startedAt = performance.now()
    let settled = false
    let sender
    const timer = setTimeout(() => done(new Error('handshake timeout ' + label)), 20000)
    function done(error, answerAt) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const ctx = als.getStore()
      if (error) { ac.abort(); fail(error); return }
      const result = { ms: answerAt - ctx.joinAt, polls: ctx.polls, posts: ctx.posts, startedAt, finishedAt: performance.now() }
      setTimeout(() => { ac.abort(); finish(result) }, tailMs)
    }
    let receiver
    sender = openHttpSignaling(undefined, ac.signal, {
      async message(message) {
        if (message.type === 'created') {
          setTimeout(() => {
            receiver = openHttpSignaling(message.code, ac.signal, {
              async message(inner) {
                if (inner.type === 'offer') receiver.send({ type: 'answer', sdp: 'v=0\r\nanswer' })
              },
              failed(error) { done(new Error('receiver: ' + error)) },
            })
          }, randJoinDelay())
        } else if (message.type === 'paired') {
          sender.send({ type: 'offer', sdp: 'v=0\r\noffer' })
        } else if (message.type === 'answer') {
          done(null, performance.now())
        }
      },
      failed(error) { done(new Error('sender: ' + error)) },
    })
  }))
}

const warmupEnd = performance.now() + warmupSec * 1000
const measureEnd = warmupEnd + measureSec * 1000
const samples = []
const errors = []
let opCount = 0
async function sessionWorker() {
  while (performance.now() < measureEnd) {
    try {
      const r = await handshake()
      if (r.finishedAt >= warmupEnd && r.finishedAt <= measureEnd) { samples.push(r); opCount++ }
    } catch (error) { errors.push(String(error && error.message || error)) }
  }
}
const startedAt = performance.now()
const workers = Array.from({ length: concurrency }, () => sessionWorker())
while (performance.now() < warmupEnd) await sleep(20)
await ipc('reset')
const measureStartWall = Date.now()
const measureStartPerf = performance.now()
while (performance.now() < measureEnd) await sleep(20)
const report = await ipc('report')
const measureWallSec = (Date.now() - measureStartWall) / 1000
const measureActualSec = (performance.now() - measureStartPerf) / 1000
// Sessions observe measureEnd at their loop boundary; wait for the in-flight handshake+tail to drain.
await Promise.race([Promise.all(workers), sleep(8000)])

const pct = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))].toFixed(2) }
const median = (arr) => { const s = arr.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!s.length) return null; const m = Math.floor(s.length / 2); return +(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2).toFixed(2) }
const handshakes = samples.map((s) => s.ms)
const allPolls = samples.map((s) => s.polls)
const allPosts = samples.map((s) => s.posts)
const gc = (() => {
  const events = []
  let totalPauseMs = 0, maxPauseMs = 0, scavenge = 0, markCompact = 0
  for (const line of stderr.split('\n')) {
    const m = /\d+ ms: (Scavenge|Mark-Compact|Mark-Sweep|IncrementalMarking)[^\n]*?MB, ([\d.]+) \/ ([\d.]+) ms/.exec(line)
    if (!m) continue
    const pause = Number(m[2])
    events.push(pause)
    if (m[1] === 'Scavenge') scavenge++
    else markCompact++
    totalPauseMs += pause; maxPauseMs = Math.max(maxPauseMs, pause)
  }
  return { events: events.length, scavenge, markCompact, totalPauseMs: +totalPauseMs.toFixed(1), maxPauseMs: +maxPauseMs.toFixed(2), perSec: +(events.length / measureActualSec).toFixed(1) }
})()
const sql = report.sql
const result = {
  label,
  conditions: {
    node: process.version, cpus: os.cpus().length, totalMemGB: +(os.totalmem() / 1073741824).toFixed(1),
    loadavg: os.loadavg().map((v) => +v.toFixed(2)), concurrency, warmupSec, measureSec,
    joinDelayMin, joinDelayMax, tailMs, modelLatencyMs, clientBundle, serverBundle,
  },
  measure: { wallSec: +measureWallSec.toFixed(2), actualSec: +measureActualSec.toFixed(2), startedAt: new Date(Date.now() - (performance.now() - startedAt)).toISOString(), wallFromStartSec: +((Date.now() - startedAt) / 1000).toFixed(1) },
  handshake: {
    count: handshakes.length, mean: handshakes.length ? +(handshakes.reduce((a, b) => a + b, 0) / handshakes.length).toFixed(2) : null,
    p50: pct(handshakes, 0.5), p90: pct(handshakes, 0.9), p99: pct(handshakes, 0.99), p999: pct(handshakes, 0.999),
    min: handshakes.length ? +Math.min(...handshakes).toFixed(2) : null, max: handshakes.length ? +Math.max(...handshakes).toFixed(2) : null,
    perSec: +(handshakes.length / measureActualSec).toFixed(2),
  },
  client: { pollsMedian: median(allPolls), pollsP99: pct(allPolls, 0.99), postsMedian: median(allPosts), requestsMedian: allPolls.length ? +(median(allPolls) + median(allPosts)).toFixed(2) : null },
  server: {
    ...report,
    cpuMsPerRequest: +(report.cpuMs / Math.max(1, report.requests)).toFixed(4),
    cpuMsPerHandshake: +(report.cpuMs / Math.max(1, handshakes.length)).toFixed(4),
    requestsPerHandshake: +(report.requests / Math.max(1, handshakes.length)).toFixed(2),
    statementsPerHandshake: +(sql.executes / Math.max(1, handshakes.length)).toFixed(2),
    pollsPerHandshake: +((report.byAction.poll || 0) / Math.max(1, handshakes.length)).toFixed(2),
    waitsPerHandshake: +(report.waitRequests / Math.max(1, handshakes.length)).toFixed(2),
    heldPeak: report.heldPeak, heldAvg: report.heldAvg,
    statementsPerRequest: +(sql.executes / Math.max(1, report.requests)).toFixed(3),
  },
  gc,
  errors: { count: errors.length, samples: errors.slice(0, 8) },
  stderrTail: stderr.split('\n').filter((l) => !/^\[\d+ /.test(l) && !/Scavenge|Mark-|IncrementalMarking/.test(l)).slice(-6),
  samples: samples.slice(0, 5).map((s) => ({ ms: +s.ms.toFixed(1), polls: s.polls, posts: s.posts })),
}
const outPath = outDir + label + '.json'
writeFileSync(outPath, JSON.stringify(result, null, 2))
console.log(JSON.stringify({ label, handshake: result.handshake, client: result.client, server: { requestsPerHandshake: result.server.requestsPerHandshake, statementsPerHandshake: result.server.statementsPerHandshake, pollsPerHandshake: result.server.pollsPerHandshake, waitsPerHandshake: result.server.waitsPerHandshake, heldPeak: result.server.heldPeak, heldAvg: result.server.heldAvg, cpuMsPerRequest: result.server.cpuMsPerRequest, cpuMsPerHandshake: result.server.cpuMsPerHandshake, cpuPct: +((report.cpuMs / (measureActualSec * 1000)) * 100).toFixed(1), peakRssMb: report.peakRssMb, waitRequests: report.waitRequests, abortedRequests: report.abortedRequests }, errors: result.errors.count, gc: result.gc }, null, 1))
console.log('WROTE ' + outPath)

await ipc('shutdown').catch(() => {})
await new Promise((resolveExit) => { child.once('exit', resolveExit); setTimeout(() => { child.kill('SIGKILL'); resolveExit() }, 5000) })
