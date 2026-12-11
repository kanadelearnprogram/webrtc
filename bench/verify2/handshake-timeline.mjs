
// Independent ① handshake-timeline model: N concurrent synthetic clients driven against the handler via
// the real DB adapter. Baseline clients poll every 700ms (legacy); current clients use wait long-poll.
// Also counts requests and DB statements per handshake. usage:
//   node bench/verify2/handshake-timeline.mjs <baseline.mjs> <current.mjs> --clients 120 --waves 5
import { pathToFileURL } from 'node:url'
import { createDb } from './lib/sqlite-db.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { writeFileSync, mkdirSync } from 'node:fs'

const argv = process.argv.slice(2)
const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
const basePath = argv[0], curPath = argv[1]
const CLIENTS = Number(get('clients', '120'))
const WAVES = Number(get('waves', '5'))
const POLL_MS = Number(get('poll', '700'))
const MAX_WAIT = Number(get('wait', '25000'))
const OUT = get('out', 'bench/verify2/results/handshake-timeline.json')
const als = new AsyncLocalStorage()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => Number(process.hrtime.bigint()) / 1e6

function instrumentDb() {
  const raw = createDb()
  return {
    raw: raw.raw,
    prepare(sql) {
      const stmt = raw.prepare(sql)
      const bump = () => { const ctx = als.getStore(); if (ctx) ctx.stmts++ }
      return {
        bind(...a) { stmt.bind(...a); return this },
        first() { bump(); return stmt.first() },
        all() { bump(); return stmt.all() },
        run() { bump(); return stmt.run() },
      }
    },
  }
}
async function call(handle, db, ctx, method, path, opts = {}) {
  ctx.requests++
  const headers = {}
  if (opts.token) headers['x-webrtc-room-token'] = opts.token
  let body
  if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body) }
  const res = await handle(new Request('http://bench.local' + path, { method, headers, body }), db)
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = undefined }
  return { status: res.status, json, text }
}
const API = '/api/webrtc/rooms'

async function handshake(handle, db, variant) {
  return als.run({ stmts: 0, requests: 0 }, async () => {
    const ctx = als.getStore()
    const t0 = now()
    const created = await call(handle, db, ctx, 'POST', API, { body: {} })
    if (created.status !== 201) throw new Error('create ' + created.status)
    const { code, token: callerTok } = created.json
    const joined = await call(handle, db, ctx, 'POST', API + '/' + code + '/join', { body: {} })
    if (joined.status !== 200) throw new Error('join ' + joined.status)
    const calleeTok = joined.json.token
    const waitParam = variant === 'current' ? '&wait=' + MAX_WAIT : ''
    const waitPaired = variant === 'current' ? '&wait=' + MAX_WAIT + '&paired=1' : ''
    const pollGap = async () => { if (variant !== 'current') await sleep(POLL_MS + Math.random() * 50) }
    let cursor = 0
    // caller waits for paired
    let callerPaired = false, calleeJoined = false
    const pairedT0 = now()
    const callee = (async () => {
      // callee's only job: wait for offer, post answer
      for (;;) { const r = await call(handle, db, ctx, 'GET', API + '/' + code + '/signals?after=' + cursor + (variant === 'current' ? '&wait=' + MAX_WAIT + '&paired=1' : ''), { token: calleeTok }); if (r.json && r.json.messages && r.json.messages.length) return r.json.messages; await pollGap() }
    })()
    for (;;) {
      const r = await call(handle, db, ctx, 'GET', API + '/' + code + '/signals?after=' + cursor + waitParam, { token: callerTok })
      const j = r.json
      if (j && j.paired) { callerPaired = true; break }
      await pollGap()
    }
    calleeJoined = true
    void calleeJoined
    await call(handle, db, ctx, 'POST', API + '/' + code + '/signals', { token: callerTok, body: { type: 'offer', sdp: 'offer-sdp-' + code } })
    const signals = await callee
    if (!signals || !signals.length) throw new Error('callee no offer')
    await call(handle, db, ctx, 'POST', API + '/' + code + '/signals', { token: calleeTok, body: { type: 'answer', sdp: 'answer-sdp-' + code } })
    // caller waits for answer
    for (;;) {
      const r = await call(handle, db, ctx, 'GET', API + '/' + code + '/signals?after=1' + waitPaired, { token: callerTok })
      const j = r.json
      if (j && j.paired === false && variant !== 'current') { await pollGap(); continue }
      if (j && j.messages && j.messages.length) {
        const t1 = now()
        return { timelineMs: t1 - t0, requests: ctx.requests, stmts: ctx.stmts, pairedAfterMs: pairedT0 && (pairedT0 - t0), answerType: j.messages[0].signal.type }
      }
      if (variant !== 'current') await sleep(POLL_MS + Math.random() * 50)
    }
  })
}

async function runVariant(bundlePath, label) {
  const mod = await import(pathToFileURL(bundlePath).href)
  const handle = mod.handleHttpSignal
  const db = instrumentDb()
  const all = []
  let errors = 0, timeouts = 0
  for (let wave = 0; wave < WAVES; wave++) {
    const started = now()
    const jobs = []
    for (let i = 0; i < CLIENTS; i++) {
      jobs.push(Promise.race([
        handshake(handle, db, label).catch((e) => { errors++; return { error: String(e && e.message || e) } }),
        sleep(15000).then(() => { timeouts++; return { error: 'timeout' } }),
      ]))
    }
    const res = await Promise.all(jobs)
    const ok = res.filter((r) => !r.error)
    all.push(...ok.map((r) => ({ wave, ...r })))
    console.error(label, 'wave', wave, 'ok', ok.length, 'errors', errors, 'timeouts', timeouts, 'wallMs', Math.round(now() - started))
  }
  const sorted = [...all].sort((a, b) => a.timelineMs - b.timelineMs)
  const pct = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)].timelineMs : 0
  const medianOf = (arr) => { const s = [...arr].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
  const reqs = all.map((r) => r.requests), stmts = all.map((r) => r.stmts)
  const r = {
    label, clients: CLIENTS, waves: WAVES, ok: all.length, errors, timeouts,
    p50: pct(50), p90: pct(90), p99: pct(99), p999: pct(99.9), min: sorted[0]?.timelineMs || 0, max: sorted[sorted.length - 1]?.timelineMs || 0,
    requestsMedian: medianOf(reqs), requestsP99: reqs.length ? [...reqs].sort((a, b) => a - b)[Math.ceil(0.99 * reqs.length) - 1] : 0,
    stmtsMedian: medianOf(stmts), stmtsPerHandshakeP99: stmts.length ? [...stmts].sort((a, b) => a - b)[Math.ceil(0.99 * stmts.length) - 1] : 0,
    model2ms: { p50: pct(50) + 2 * medianOf(stmts), p99: pct(99) + 2 * ([...stmts].sort((a, b) => a - b)[Math.ceil(0.99 * stmts.length) - 1] || 0) },
    rawSample: all.slice(0, 20),
  }
  return r
}

const out = { startedAt: new Date().toISOString(), node: process.version, pollMs: POLL_MS, load: (await import('node:os')).loadavg() }
out.baseline = await runVariant(basePath, 'baseline')
out.current = await runVariant(curPath, 'current')
const d = (a, b) => a === 0 ? 0 : ((b - a) / a * 100)
out.delta = {
  p50: d(out.baseline.p50, out.current.p50), p90: d(out.baseline.p90, out.current.p90), p99: d(out.baseline.p99, out.current.p99),
  requests: d(out.baseline.requestsMedian, out.current.requestsMedian),
  stmts: d(out.baseline.stmtsMedian, out.current.stmtsMedian),
  model2msP50: d(out.baseline.model2ms.p50, out.current.model2ms.p50),
  model2msP99: d(out.baseline.model2ms.p99, out.current.model2ms.p99),
}
out.loadAfter = (await import('node:os')).loadavg()
mkdirSync('bench/verify2/results', { recursive: true })
writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log(JSON.stringify({ baseline: out.baseline, current: out.current, delta: out.delta }, (k, v) => k === 'rawSample' ? undefined : v, 1))
process.exit(0)
