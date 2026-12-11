
// ⑤ Memory decomposition study: server child (WS/HTTP) + separate loadgen in this process.
import { fork } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { execSync } from 'node:child_process'
import http from 'node:http'
import { WebSocket } from 'ws'
import os from 'node:os'

const args = process.argv.slice(2)
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d }
const outFile = get('out', 'bench/verify2/results/mem-study.json')
const ONLY = get('only', '')
const CHILD = 'bench/verify2/mem-server.mjs'
const HTTP_BUNDLE = 'bench/verify2/build/http-baseline.mjs'
const WS_BUNDLE = 'bench/verify2/build/ws-baseline.mjs'
const GA = ['--expose-gc', '--no-warnings']
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
const pct = (s, p) => { const a = [...s].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))] }

function psRss(pid) { try { return Number(execSync('ps -o rss= -p ' + pid, { encoding: 'utf8' }).trim()) * 1024 } catch { return 0 } }

function launch(mode, flags, bundle) {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [bundle || WS_BUNDLE], { execArgv: [...GA, ...flags], env: { ...process.env, MODE: mode }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    let snapId = 0
    const pending = new Map()
    child.on('message', (m) => {
      if (!m) return
      if (m.type === 'ready') resolve(wrap(child, m.port, pending, snapId))
      else if (m.type === 'mem' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
      else if (m.type === 'crash') { console.error('CHILD CRASH', m.error); reject(new Error('child crash')) }
    })
    child.on('exit', (code) => { if (code) reject(new Error('child exit ' + code + ' ' + err.slice(-800))) })
    setTimeout(() => reject(new Error('ready timeout ' + err.slice(-500))), 15000)
  })
}
function wrap(child, port, pending, snapId) {
  return {
    child, port, pid: child.pid,
    snap(gc = false) { const id = ++snapId; return new Promise((res) => { pending.set(id, res); child.send({ cmd: 'snap', id, gc }); setTimeout(() => { if (pending.has(id)) { pending.delete(id); res(null) } }, 5000) }) },
    ps() { return psRss(child.pid) },
    stop() { return new Promise((res) => { child.once('exit', res); try { child.send({ cmd: 'stop' }) } catch {}; setTimeout(() => { try { child.kill('SIGKILL') } catch {}; res() }, 2000).unref() }) },
  }
}

// ---------- WS load ----------
class WsLoad {
  constructor(port, rooms) { this.port = port; this.rooms = rooms; this.conns = []; this.errors = 0; this.relayed = 0; this.sent = 0 }
  connect() { return new Promise((resolve, reject) => { const ws = new WebSocket('ws://127.0.0.1:' + this.port + '/signal'); ws.frames = 0; ws.on('message', () => { this.relayed++ }); ws.on('error', (e) => { this.errors++; reject(e) }); this.conns.push(ws); ws.once('open', () => resolve(ws)) }) }
  send(ws, obj) { if (ws.readyState === 1) { ws.send(JSON.stringify(obj)); this.sent++ } else this.errors++ }
  async setup() {
    for (let i = 0; i < this.rooms; i++) {
      const s = await this.connect()
      const created = new Promise((res) => { const h = (d) => { const m = JSON.parse(d.toString()); if (m.type === 'created') { s.off('message', h); res(m.code) } }; s.on('message', h) })
      this.send(s, { type: 'create' })
      const code = await created
      const r = await this.connect()
      this.send(r, { type: 'join', code })
      this.senders.push ? null : (this.senders = [])
      this.senders.push(s); this.recv = r
    }
  }
  async idle() {}
  async runFixed(ratePerSec, ms) {
    const tick = 10, per = Math.max(1, Math.round(ratePerSec * tick / 1000))
    const endAt = Date.now() + ms
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        if (Date.now() >= endAt) { clearInterval(timer); resolve(); return }
        for (let i = 0; i < per; i++) { const s = this.senders[(this.n = (this.n || 0) + 1) % this.senders.length]; this.send(s, { type: 'offer', sdp: 'x'.repeat(80) }) }
      }, tick)
    })
  }
  async runSaturated(ms) {
    const endAt = Date.now() + ms
    const pump = (s) => new Promise((resolve) => {
      let inflight = 0
      const sendOne = () => {
        if (Date.now() >= endAt) { resolve(); return }
        if (s.readyState !== 1) { this.errors++; return resolve() }
        if (inflight > 64) { setImmediate(sendOne); return }
        inflight++
        s.send(JSON.stringify({ type: 'offer', sdp: 'x'.repeat(80) }), () => { inflight--; this.sent++; sendOne() })
      }
      sendOne()
    })
    await Promise.all(this.senders.map(pump))
  }
  closeAll() { for (const c of this.conns) { try { c.terminate() } catch {} } }
}

// ---------- HTTP load ----------
function httpAgent() { return new http.Agent({ keepAlive: true, maxSockets: 64 }) }
function oneRequest(port, agent, pollPath, token, cb) {
  const started = process.hrtime.bigint()
  const req = http.request({ host: '127.0.0.1', port, agent, method: 'GET', path: pollPath, headers: { 'x-webrtc-room-token': token } }, (resp) => { resp.resume(); resp.on('end', () => cb(Number(process.hrtime.bigint() - started) / 1e6, resp.statusCode)) })
  req.on('error', () => cb(-1, 0)); req.end()
}
async function httpFixed(port, ratePerSec, ms, stats, pollPath, token) {
  const agent = httpAgent(); const tick = 10, per = Math.max(1, Math.round(ratePerSec * tick / 1000))
  await new Promise((resolve) => {
    let stopped = false
    const timer = setInterval(() => {
      if (stopped) return
      for (let i = 0; i < per; i++) oneRequest(port, agent, pollPath, token, (lat, st) => { stats.lat.push(lat); stats.status[st] = (stats.status[st] || 0) + 1; if (lat === -1) stats.errors++ })
    }, tick)
    setTimeout(() => { stopped = true; clearInterval(timer); setTimeout(() => { agent.destroy(); resolve() }, 300) }, ms)
  })
}
async function httpSaturated(port, ms, stats, pollPath, token) {
  const agent = httpAgent(); const endAt = Date.now() + ms
  await new Promise((resolve) => {
    let active = 0, done = false
    const worker = () => {
      if (done) return
      if (Date.now() >= endAt) { if (active === 0) { done = true; agent.destroy(); resolve() } return }
      active++
      oneRequest(port, agent, pollPath, token, (lat, st) => { stats.lat.push(lat); stats.status[st] = (stats.status[st] || 0) + 1; if (lat === -1) stats.errors++; active--; setImmediate(worker) })
    }
    for (let i = 0; i < 64; i++) worker()
  })
}

// ---------- phase helper ----------
const loadBefore = os.loadavg()
async function measureServer(s) {
  const samples = []
  let streaming = true
  ;(async () => {
    while (streaming) { const sn = await s.snap(false); if (sn) samples.push({ rss: sn.mem.rss, ps: s.ps(), heapUsed: sn.mem.heapUsed, heapTotal: sn.mem.heapTotal, external: sn.mem.external, arrayBuffers: sn.mem.arrayBuffers, spaces: sn.spaces, active: sn.activeResources, cpu: sn.cpu, elu: sn.elu }); await sleep(250) }
  })()
  const result = { samples, stop: () => { streaming = false } }
  return result
}
function summarize(samples) {
  if (!samples.length) return {}
  const pick = (k) => samples.map((x) => x[k])
  return {
    rssMed: med(pick('rss')), rssMax: Math.max(...pick('rss')), psMed: med(pick('ps')), psMax: Math.max(...pick('ps')),
    heapUsed: med(pick('heapUsed')), heapTotal: med(pick('heapTotal')), external: med(pick('external')), arrayBuffers: med(pick('arrayBuffers')),
    activeRes: med(pick('active')), spaces: samples[samples.length - 1].spaces,
    cpuUserMs: samples[samples.length - 1].cpu.user / 1000,
    elu: samples[samples.length - 1].elu,
  }
}

async function scenarioFloor(flags) {
  const s = await launch('none', flags, WS_BUNDLE)
  await sleep(300)
  const id = await s.snap(true)
  const ps = s.ps()
  await s.stop()
  return { flags: flags.join(' '), rss: id.mem.rss, ps, heapTotal: id.mem.heapTotal, heapUsed: id.mem.heapUsed, external: id.mem.external, arrayBuffers: id.mem.arrayBuffers, spaces: id.spaces }
}

async function scenarioWsIdle(flags, rooms) {
  const s = await launch('ws', flags, WS_BUNDLE)
  const load = new WsLoad(s.port, rooms); load.senders = []
  await load.setup(); await sleep(800)
  const idle = await s.snap(true); const ps = s.ps()
  const m = await measureServer(s); await sleep(1500); m.stop()
  await sleep(100)
  const after = await s.snap(true)
  load.closeAll(); await sleep(800)
  const afterClose = await s.snap(true)
  await s.stop()
  return { rooms, conns: rooms * 2 + 1, flags: flags.join(' '), idle: summarize([{ rss: ps, ps, heapUsed: idle.mem.heapUsed, heapTotal: idle.mem.heapTotal, external: idle.mem.external, arrayBuffers: idle.mem.arrayBuffers, active: idle.activeResources, spaces: idle.spaces, cpu: idle.cpu, elu: idle.elu }]), idleRaw: { rss: idle.mem.rss, ps, heapTotal: idle.mem.heapTotal, heapUsed: idle.mem.heapUsed, external: idle.mem.external, arrayBuffers: idle.mem.arrayBuffers, sockets: idle.sockets, wsClients: idle.wsClients, active: idle.activeResources, spaces: idle.spaces }, afterGc: after.mem, afterCloseRss: afterClose.mem.rss, afterClosePs: s.ps() }
}

async function scenarioWsLoad(flags, rooms, ratePerSec, ms, saturated) {
  const s = await launch('ws', flags, WS_BUNDLE)
  const load = new WsLoad(s.port, rooms); load.senders = []
  await load.setup(); await sleep(500)
  const idleSnap = await s.snap(true)
  const t0 = process.hrtime.bigint(); const cpu0 = process.cpuUsage()
  if (saturated) await load.runSaturated(ms); else await load.runFixed(ratePerSec, ms)
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6
  // stop immediately: snapshot RSS before buffers drain
  const under = await s.snap(false)
  const cpu = process.cpuUsage(cpu0)
  await sleep(1200)
  const after = await s.snap(true)
  load.closeAll(); await sleep(800)
  const afterClose = await s.snap(true)
  await s.stop()
  const rate = load.relayed / (wallMs / 1000)
  return {
    flags: flags.join(' '), rooms, conns: rooms * 2 + 1, mode: saturated ? 'saturated' : 'fixed', targetRate: ratePerSec,
    durationMs: Math.round(wallMs), relayed: load.relayed, sent: load.sent, errors: load.errors, achievedRate: rate,
    cpuMsPerMsg: (cpu.user + cpu.system) / 1000 / Math.max(1, load.relayed),
    loadgenCpuMs: 0,
    idle: { rss: idleSnap.mem.rss, heapTotal: idleSnap.mem.heapTotal, heapUsed: idleSnap.mem.heapUsed, external: idleSnap.mem.external, sockets: idleSnap.sockets, wsClients: idleSnap.wsClients },
    underLoad: { rss: under.mem.rss, ps: s.ps(), heapTotal: under.mem.heapTotal, heapUsed: under.mem.heapUsed, external: under.mem.external, arrayBuffers: under.mem.arrayBuffers, spaces: under.spaces, active: under.activeResources },
    afterGc: { rss: after.mem.rss, heapTotal: after.mem.heapTotal, heapUsed: after.mem.heapUsed, external: after.mem.external, arrayBuffers: after.mem.arrayBuffers, spaces: after.spaces },
    afterCloseRss: afterClose.mem.rss,
  }
}

async function httpCreateRoom(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/webrtc/rooms', headers: { 'content-type': 'application/json' } }, (resp) => { let b = ''; resp.on('data', (d) => b += d); resp.on('end', () => resolve(JSON.parse(b))) })
    req.on('error', reject); req.end('{}')
  })
}
async function scenarioHttpLoad(flags, ratePerSec, ms, saturated, seedRooms) {
  const s = await launch('http', flags, HTTP_BUNDLE)
  const rooms = []
  for (let i = 0; i < Math.max(1, seedRooms || 1); i++) rooms.push(await httpCreateRoom(s.port))
  const pollPath = '/api/webrtc/rooms/' + rooms[0].code + '/signals?after=0'
  await sleep(500)
  const idleSnap = await s.snap(true)
  const stats = { lat: [], status: {}, errors: 0 }
  if (saturated) await httpSaturated(s.port, ms, stats, pollPath, rooms[0].token); else await httpFixed(s.port, ratePerSec, ms, stats, pollPath, rooms[0].token)
  const under = await s.snap(false)
  await sleep(1200)
  const after = await s.snap(true)
  await s.stop()
  const ok = stats.lat.filter((x) => x >= 0)
  return {
    flags: flags.join(' '), mode: saturated ? 'saturated' : 'fixed', targetRate: ratePerSec, seededRooms: seedRooms || 0,
    durationMs: ms, requests: stats.lat.length, errors: stats.errors, status: stats.status,
    achievedRate: stats.lat.length / (ms / 1000), cpuMsPerReq: 0,
    p50: pct(ok, 50), p90: pct(ok, 90), p99: pct(ok, 99),
    idle: { rss: idleSnap.mem.rss, heapTotal: idleSnap.mem.heapTotal, heapUsed: idleSnap.mem.heapUsed, external: idleSnap.mem.external, active: idleSnap.activeResources },
    underLoad: { rss: under.mem.rss, ps: s.ps(), heapTotal: under.mem.heapTotal, heapUsed: under.mem.heapUsed, external: under.mem.external, arrayBuffers: under.mem.arrayBuffers, spaces: under.spaces, active: under.activeResources },
    afterGc: { rss: after.mem.rss, heapTotal: after.mem.heapTotal, heapUsed: after.mem.heapUsed, external: after.mem.external, arrayBuffers: after.mem.arrayBuffers },
  }
}

const out = { startedAt: new Date().toISOString(), node: process.version, cpus: os.cpus().length, loadBefore, flagsSets: {}, results: {} }
const FLAGSETS = {
  default: [],
  semi2: ['--max-semi-space-size=2'],
  old128: ['--max-old-space-size=128'],
  ofs: ['--optimize-for-size'],
  combo: ['--max-semi-space-size=2', '--max-old-space-size=128', '--optimize-for-size'],
  comboAggressive: ['--max-semi-space-size=1', '--max-old-space-size=96', '--optimize-for-size'],
  semi64: ['--max-semi-space-size=64'],
}
out.flagsSets = Object.fromEntries(Object.entries(FLAGSETS).map(([k, v]) => [k, v.join(' ')]))
const want = (name) => !ONLY || ONLY.split(',').includes(name)
if (want('floor')) { out.results.floor = {}; for (const [k, f] of Object.entries(FLAGSETS)) out.results.floor[k] = await scenarioFloor(f) }
if (want('wsIdle')) { out.results.wsIdle = {}; for (const rooms of [50, 500]) out.results.wsIdle['rooms' + rooms] = await scenarioWsIdle([], rooms) }
if (want('wsLoad')) { out.results.wsLoad = {}; out.results.wsLoad.fixed10k = {}; for (const k of ['default', 'semi2', 'old128', 'ofs', 'combo', 'comboAggressive']) out.results.wsLoad.fixed10k[k] = await scenarioWsLoad(FLAGSETS[k], 100, 10000, 6000, false); out.results.wsLoad.saturated = {}; for (const k of ['default', 'combo']) out.results.wsLoad.saturated[k] = await scenarioWsLoad(FLAGSETS[k], 100, 0, 6000, true) }
if (want('httpLoad')) { out.results.httpLoad = {}; out.results.httpLoad.fixed5k = {}; for (const k of ['default', 'combo']) out.results.httpLoad.fixed5k[k] = await scenarioHttpLoad(FLAGSETS[k], 5000, 6000, false, 8); out.results.httpLoad.saturated = {}; for (const k of ['default', 'combo']) out.results.httpLoad.saturated[k] = await scenarioHttpLoad(FLAGSETS[k], 0, 6000, true, 8) }
out.loadAfter = os.loadavg(); out.finishedAt = new Date().toISOString()
mkdirSync('bench/verify2/results', { recursive: true })
writeFileSync(outFile, JSON.stringify(out, null, 2))
console.log('DONE ' + outFile)
for (const [k, v] of Object.entries(out.results)) console.log(k, JSON.stringify(v).slice(0, 400))
process.exit(0)
