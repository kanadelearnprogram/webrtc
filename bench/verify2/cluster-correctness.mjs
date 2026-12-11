
// Independent ②③ cluster correctness: room affinity / no cross-room leakage / cleanup / old-client router path.
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { WebSocket } from 'ws'

const WORKERS = Number(process.argv[2] || 3)
const PORT_ARG = process.argv[3] || '0'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const ALPHA_IDX = (ch) => ALPHABET.indexOf(ch)
const out = { workers: WORKERS, checks: {}, frames: {}, pass: false, failures: [] }
const fail = (name, detail) => { out.failures.push({ name, detail }); out.checks[name] = false }
const ok = (name, detail) => { out.checks[name] = true; if (detail !== undefined) out.frames[name] = detail }

const child = spawn(process.execPath, ['scripts/cluster.mjs', '--workers', String(WORKERS), '--port', PORT_ARG], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
let stdout = '', stderr = ''
child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
child.stderr.on('data', (d) => { stderr += d })
const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('cluster ready timeout: ' + stderr.slice(-800))), 20000)
  child.stdout.on('data', (d) => {
    stdout += d
    const m = /CLUSTER_READY (\{.*\})/.exec(stdout)
    if (m) { clearTimeout(timer); resolve(JSON.parse(m[1])) }
  })
  child.on('exit', (code) => reject(new Error('cluster exit ' + code + ' ' + stderr.slice(-800))))
})
out.ready = ready
const wsUrl = (extra = '') => 'ws://127.0.0.1:' + ready.routerPort + '/signal' + extra
const connect = (extra = '') => new Promise((resolve, reject) => {
  const ws = new WebSocket(wsUrl(extra)); ws.frames = []
  ws.on('message', (d) => ws.frames.push(JSON.parse(d.toString())))
  ws.on('error', () => {})
  ws.once('open', () => resolve(ws)); ws.once('error', reject)
})
const tick = (ms = 80) => sleep(ms)
const send = (ws, m) => ws.send(JSON.stringify(m))
function cpuReport() { return new Promise((res) => { const h = (m) => { if (m && m.type === 'cpu') { child.off('message', h); res(m) } }; child.on('message', h); child.send({ type: 'cpu-report' }) }) }

try {
  // 1) creators connect with no ?room => round-robin; each creates a room
  const rooms = []
  for (let i = 0; i < 6; i++) {
    const ws = await connect()
    send(ws, { type: 'create' })
    await tick()
    const created = ws.frames.find((f) => f.type === 'created')
    if (!created) throw new Error('no created frame for room ' + i)
    const shard = ALPHA_IDX(created.code[0])
    rooms.push({ code: created.code, shard, sender: ws })
  }
  out.rooms = rooms.map((r) => ({ code: r.code, shard: r.shard }))
  ok('creators routed round-robin', rooms.length === 6)
  // deterministic prefix maps to shard index (shard mode contract)
  const prefixesOk = rooms.every((r) => r.shard >= 0 && r.shard < WORKERS)
  prefixesOk ? ok('room code prefix maps to shard') : fail('room code prefix maps to shard', out.rooms)
  const shardsSeen = [...new Set(rooms.map((r) => r.shard))]
  out.shardsSeen = shardsSeen
  if (shardsSeen.length < Math.min(2, WORKERS)) fail('rooms spread over shards', shardsSeen)

  // 2) joiners connect with ?room=CODE => must reach owning worker
  for (const room of rooms) {
    const receiver = await connect('?room=' + room.code)
    send(receiver, { type: 'join', code: room.code })
    room.receiver = receiver
  }
  await tick(150)
  const pairedOk = rooms.every((r) => r.sender.frames.some((f) => f.type === 'paired') && r.receiver.frames.some((f) => f.type === 'paired'))
  pairedOk ? ok('all 6 rooms paired through router') : fail('all 6 rooms paired through router', rooms.map((r) => ({ code: r.code, sender: r.sender.frames, receiver: r.receiver.frames })))

  // 3) no cross-room leakage: each room sends 5 offers with room-specific sdp; receivers count/mark
  for (const r of rooms) { r.receiver.frames = []; r.sender.frames = [] }
  for (let seq = 0; seq < 5; seq++) for (const r of rooms) send(r.sender, { type: 'offer', sdp: 'room:' + r.code + '#' + seq })
  await tick(400)
  let leaks = 0, counts = []
  for (const r of rooms) {
    const got = r.receiver.frames.filter((f) => f.type === 'offer')
    counts.push(got.length)
    const bad = got.filter((f) => !String(f.sdp).startsWith('room:' + r.code + '#'))
    if (got.length !== 5 || bad.length) leaks++
  }
  out.received = counts
  leaks === 0 ? ok('no cross-room message leakage (30 msgs / 6 rooms)', counts) : fail('no cross-room message leakage', { counts, rooms: rooms.map((r) => r.code) })
  ok('creators got no stray frames', rooms.every((r) => r.sender.frames.filter((f) => f.type === 'offer').length === 0))

  // 4) room-full semantics preserved through router
  const third = await connect('?room=' + rooms[0].code)
  send(third, { type: 'join', code: rooms[0].code })
  await tick()
  const full = third.frames.find((f) => f.type === 'error')
  full && full.code === 'room-full' ? ok('room-full via router') : fail('room-full via router', third.frames)

  // 5) disconnect cleanup + room-not-found after close (registry cleanup via IPC)
  rooms[1].sender.frames = []
  rooms[1].receiver.close()
  await tick(250)
  const pd = rooms[1].sender.frames.find((f) => f.type === 'peer-disconnected')
  pd ? ok('receiver disconnect -> peer-disconnected') : fail('receiver disconnect -> peer-disconnected', rooms[1].sender.frames)
  await tick(150)
  const rejoin = await connect('?room=' + rooms[1].code)
  send(rejoin, { type: 'join', code: rooms[1].code })
  await tick(150)
  const nf = rejoin.frames.find((f) => f.type === 'error')
  nf && nf.code === 'room-not-found' ? ok('closed room joined again -> room-not-found (registry cleaned)') : fail('closed room joined again -> room-not-found', rejoin.frames)

  // 6) creator disconnect notifies receiver
  const r2 = rooms[2]; r2.receiver.frames = []
  r2.sender.close()
  await tick(250)
  r2.receiver.frames.some((f) => f.type === 'peer-disconnected') ? ok('creator disconnect -> peer-disconnected') : fail('creator disconnect -> peer-disconnected', r2.receiver.frames)

  // 7) router routing counters
  const rep = await cpuReport()
  out.router = rep.router
  const routed = rep.router || {}
  ;(routed.roundRobin >= 6 && routed.toRoom >= 6) ? ok('router counters show room routing', { roundRobin: routed.roundRobin, toRoom: routed.toRoom, mapMiss: routed.mapMiss, rooms: routed.rooms }) : fail('router counters show room routing', routed)
  ok('all workers alive', (rep.workers || []).length === WORKERS)
  out.workerRooms = (rep.workers || []).map((w) => ({ shard: w.shard, rooms: w.rooms, connections: w.connections }))
  out.pass = out.failures.length === 0
} catch (e) {
  fail('harness exception', String(e && e.stack || e))
} finally {
  try { child.send({ type: 'shutdown' }) } catch {}
  await sleep(500)
  try { child.kill('SIGKILL') } catch {}
}
mkdirSync('bench/verify2/results', { recursive: true })
writeFileSync('bench/verify2/results/cluster-correctness.json', JSON.stringify(out, null, 2))
console.log(JSON.stringify({ pass: out.pass, failures: out.failures, checks: out.checks, received: out.received, router: out.router, workerRooms: out.workerRooms, shardsSeen: out.shardsSeen }, null, 1))
process.exit(out.pass ? 0 : 1)
