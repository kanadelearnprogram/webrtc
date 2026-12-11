
// Differential WS signaling behavior: round2 base (git HEAD 2dbcda7) vs current src/server/signaling.ts
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { WebSocket } from 'ws'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODE = /^[A-Z0-9]{6}$/
function norm(v) {
  if (typeof v === 'string') {
    if (UUID.test(v)) return '<uuid>'
    if (CODE.test(v)) return '<code>'
    return v
  }
  if (Array.isArray(v)) return v.map(norm)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = norm(v[k])
    return out
  }
  return v
}
function normFrame(raw) {
  try { return JSON.stringify(norm(JSON.parse(raw))) } catch { return raw }
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms))

async function runVariant(bundlePath) {
  const mod = await import(pathToFileURL(bundlePath).href)
  const server = createServer((req, res) => { res.statusCode = 404; res.end('nope') })
  mod.attachSignaling(server)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const steps = []
  const sockets = []
  async function connect(headers = {}) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/signal', { headers })
    ws.frames = []
    ws.on('message', (data, binary) => ws.frames.push(binary ? '<binary>' : data.toString()))
    ws.on('error', () => {})
    sockets.push(ws)
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
    return ws
  }
  const send = (ws, value) => ws.send(typeof value === 'string' ? value : JSON.stringify(value))
  async function snap(name, ...targets) {
    await tick()
    steps.push({
      name,
      frames: targets.map((t) => t.frames.map(normFrame)),
      open: targets.map((t) => t.readyState === WebSocket.OPEN),
    })
    for (const t of targets) t.frames = []
  }
  // canary room: role violation / relay
  const c1 = await connect()
  send(c1, 'not-json')
  await snap('sender invalid json', c1)
  c1.send(Buffer.from([1, 2, 3]))
  await snap('sender binary frame', c1)
  send(c1, { type: 'join', code: 'ZZZZZZ' })
  await snap('sender join nonexistent', c1)
  send(c1, { type: 'join', code: 'abc' })
  await snap('sender join malformed code', c1)
  send(c1, { type: 'offer', sdp: 'x' })
  await snap('sender relay before room', c1)
  send(c1, { type: 'create' })
  await snap('sender create', c1)
  const created = JSON.parse(c1.framesAtCreate || '{}')
  // capture code from step frames (before reset): redo from steps
  const createdStep = steps[steps.length - 1]
  const code = createdStep.frames[0].find((f) => f.includes('created')) ? JSON.parse(createdStep.frames[0]).code : ''
  send(c1, { type: 'create' })
  await snap('sender create twice', c1)
  const c2 = await connect()
  send(c2, { type: 'join', code })
  await snap('receiver join', c1, c2)
  const c3 = await connect()
  send(c3, { type: 'join', code })
  await snap('third peer join room-full', c3)
  send(c2, { type: 'join', code })
  await snap('receiver join twice', c2)
  send(c2, { type: 'offer', sdp: 'x' })
  await snap('receiver offer wrong side', c2)
  send(c1, { type: 'answer', sdp: 'x' })
  await snap('sender answer wrong side', c1)
  send(c1, { type: 'offer', sdp: 'offer-sdp' })
  await snap('sender offer relayed', c2)
  send(c2, { type: 'answer', sdp: 'answer-sdp' })
  await snap('receiver answer relayed', c1)
  const candidate = { candidate: 'candidate:1 1 udp 1 192.168.1.2.local 5000 typ host' }
  send(c1, { type: 'ice-candidate', candidate })
  await snap('local-to-local candidate unchanged', c2)
  send(c2, { type: 'ice-candidate', candidate })
  await snap('local-to-local candidate reverse', c1)
  send(c1, { type: 'ice-candidate', candidate: { candidate: 'x'.repeat(5000) } })
  await snap('oversize candidate rejected', c1)
  send(c1, { type: 'ice-candidate', candidate: { nope: 1 } })
  await snap('missing candidate rejected', c1)
  // LAN rewrite room
  const l1 = await connect({ 'x-webrtc-lan-endpoint': '10.0.0.5 10.0.0.9' })
  send(l1, { type: 'create' })
  await snap('lan sender create', l1)
  const lanStep = steps[steps.length - 1]
  const lanCode = lanStep.frames[0].find((f) => f.includes('created')) ? JSON.parse(lanStep.frames[0]).code : ''
  const l2 = await connect()
  send(l2, { type: 'join', code: lanCode })
  await snap('lan receiver join', l1, l2)
  send(l1, { type: 'ice-candidate', candidate })
  await snap('lan sender local candidate rewritten for local receiver', l2)
  send(l2, { type: 'ice-candidate', candidate })
  await snap('local receiver candidate rewritten for lan sender', l1)
  // malformed LAN header => treated as local, no rewrite
  const m1 = await connect({ 'x-webrtc-lan-endpoint': '1.2.3.4' })
  send(m1, { type: 'create' })
  await snap('bad-header sender create', m1)
  const badStep = steps[steps.length - 1]
  const badCode = badStep.frames[0].find((f) => f.includes('created')) ? JSON.parse(badStep.frames[0]).code : ''
  const m2 = await connect()
  send(m2, { type: 'join', code: badCode })
  await snap('bad-header receiver join', m1, m2)
  send(m1, { type: 'ice-candidate', candidate })
  await snap('bad-header candidate unchanged', m2)
  // disconnect -> peer-disconnected
  c2.close()
  await snap('receiver disconnect notifies sender', c1)
  c1.close()
  await snap('sender disconnect notifies receiver', c2)
  for (const s of sockets) { try { s.terminate() } catch {} }
  await new Promise((r) => server.close(r))
  return { code: code ? '<code>' : '', steps }
}

const [baselinePath, currentPath] = process.argv.slice(2)
if (!baselinePath || !currentPath) { console.error('usage: ws-diff.mjs <baseline.mjs> <current.mjs>'); process.exit(2) }
const base = await runVariant(baselinePath)
const cur = await runVariant(currentPath)
const diffs = []
const n = Math.max(base.steps.length, cur.steps.length)
for (let i = 0; i < n; i++) {
  if (JSON.stringify(base.steps[i]) !== JSON.stringify(cur.steps[i])) diffs.push({ index: i, baseline: base.steps[i], current: cur.steps[i] })
}
const result = { stepsCompared: n, names: base.steps.map((s) => s.name), diffs, pass: diffs.length === 0 }
console.log(JSON.stringify(result, null, 1))
process.exit(result.pass ? 0 : 1)
