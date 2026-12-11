
// Differential behavior test: round2 base (git HEAD 2dbcda7) vs current src/server/http-signaling.ts
import { pathToFileURL } from 'node:url'
import { createDb } from './lib/sqlite-db.mjs'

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
function parseBody(text) {
  try { return { json: JSON.parse(text) } } catch { return { raw: text } }
}
function cmp(entry) {
  const base = { name: entry.name, status: entry.status, cache: entry.cache }
  if (entry.json !== undefined) base.json = norm(entry.json)
  else base.raw = entry.raw
  return base
}

async function runVariant(bundlePath) {
  const mod = await import(pathToFileURL(bundlePath).href)
  const handle = mod.handleHttpSignal
  const db = createDb()
  const steps = []
  let code = '', senderToken = '', receiverToken = '', code2 = '', sender2 = '', receiver2 = ''

  async function rq(name, method, path, { headers = {}, body } = {}) {
    const h = { ...headers }
    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['content-type'] = 'application/json'
    }
    const res = await handle(new Request('http://bench.local' + path, { method, headers: h, body: payload }), db)
    const text = await res.text()
    const entry = { name, status: res.status, cache: res.headers.get('cache-control'), ...parseBody(text) }
    steps.push(entry)
    return entry
  }
  const POST_JSON = { 'content-type': 'application/json' }
  const base = '/api/webrtc/rooms'

  await rq('GET ROOM_API', 'GET', base)
  await rq('POST create no content-type', 'POST', base, { body: '{}', headers: { 'content-type': 'text/plain' } })
  let r = await rq('POST create', 'POST', base, { body: {} })
  code = r.json.code; senderToken = r.json.token
  r = await rq('POST join', 'POST', base + '/' + code + '/join', { body: {} })
  receiverToken = r.json.token
  await rq('POST join again (room-full)', 'POST', base + '/' + code + '/join', { body: {} })
  await rq('POST join nonexistent', 'POST', base + '/ZZZZZZ/join', { body: {} })
  await rq('GET signals no token', 'GET', base + '/' + code + '/signals')
  await rq('GET signals malformed token', 'GET', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': 'nope' } })
  await rq('GET signals unknown token', 'GET', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': '00000000-0000-4000-8000-000000000000' } })
  await rq('GET signals empty inbox', 'GET', base + '/' + code + '/signals?after=0', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('GET signals after=abc', 'GET', base + '/' + code + '/signals?after=abc', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('GET signals after=-1', 'GET', base + '/' + code + '/signals?after=-1', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('GET signals after=1.5', 'GET', base + '/' + code + '/signals?after=1.5', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('sender POST offer', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: { type: 'offer', sdp: 'offer-sdp' } })
  await rq('receiver GET offer', 'GET', base + '/' + code + '/signals?after=0', { headers: { 'x-webrtc-room-token': receiverToken } })
  await rq('receiver GET after=1', 'GET', base + '/' + code + '/signals?after=1', { headers: { 'x-webrtc-room-token': receiverToken } })
  await rq('receiver POST answer', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': receiverToken }, body: { type: 'answer', sdp: 'answer-sdp' } })
  await rq('sender GET answer', 'GET', base + '/' + code + '/signals?after=1', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('sender POST answer (wrong side)', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: { type: 'answer', sdp: 'x' } })
  await rq('receiver POST offer (wrong side)', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': receiverToken }, body: { type: 'offer', sdp: 'x' } })
  await rq('POST signals wrong content-type', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken, 'content-type': 'text/plain' }, body: '{}' })
  await rq('POST signals garbage body', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: '{oops' })
  await rq('POST signals oversize body', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: JSON.stringify({ type: 'offer', sdp: 'x'.repeat(130 * 1024) }) })
  await rq('POST signals empty body', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: '' })
  await rq('receiver leave', 'POST', base + '/' + code + '/leave', { headers: { 'x-webrtc-room-token': receiverToken }, body: {} })
  await rq('sender leave without token', 'POST', base + '/' + code + '/leave', { body: {} })
  await rq('GET signals after leave (closed)', 'GET', base + '/' + code + '/signals?after=0', { headers: { 'x-webrtc-room-token': senderToken } })
  await rq('sender POST signals after close', 'POST', base + '/' + code + '/signals', { headers: { 'x-webrtc-room-token': senderToken }, body: { type: 'offer', sdp: 'x' } })
  await rq('join closed room', 'POST', base + '/' + code + '/join', { body: {} })
  await rq('room path short', 'GET', base + '/ABC')
  await rq('unknown room action', 'GET', base + '/ABCDEF/nope', { headers: { 'x-webrtc-room-token': senderToken } })

  // batch of 40: inbox returns 32 max
  r = await rq('batch create', 'POST', base, { body: {} })
  code2 = r.json.code; sender2 = r.json.token
  r = await rq('batch join', 'POST', base + '/' + code2 + '/join', { body: {} })
  receiver2 = r.json.token
  for (let i = 0; i < 40; i++) {
    await rq('batch post ' + i, 'POST', base + '/' + code2 + '/signals', { headers: { 'x-webrtc-room-token': sender2 }, body: { type: 'offer', sdp: 'sdp-' + i } })
  }
  const batchSteps = steps.slice(0, 0)
  await rq('batch GET first 32', 'GET', base + '/' + code2 + '/signals?after=0', { headers: { 'x-webrtc-room-token': receiver2 } })
  await rq('batch GET after 32nd seq', 'GET', base + '/' + code2 + '/signals?after=32', { headers: { 'x-webrtc-room-token': receiver2 } })
  // drop per-signal steps from comparison list but keep count check
  const batchPostCount = steps.filter((s) => s.name.startsWith('batch post')).length
  const batchAllOk = steps.filter((s) => s.name.startsWith('batch post')).every((s) => s.status === 200 && s.json && Object.keys(s.json).length === 0)
  const compared = steps.filter((s) => !s.name.startsWith('batch post'))
  // MAX_SIGNALS
  r = await rq('max create', 'POST', base, { body: {} })
  const code3 = r.json.code, sender3 = r.json.token
  r = await rq('max join', 'POST', base + '/' + code3 + '/join', { body: {} })
  for (let i = 0; i < 256; i++) {
    await handle(new Request('http://bench.local' + base + '/' + code3 + '/signals', { method: 'POST', headers: { 'content-type': 'application/json', 'x-webrtc-room-token': sender3 }, body: JSON.stringify({ type: 'offer', sdp: 'm' + i }) }), db)
  }
  const maxOverflow = await rq('MAX_SIGNALS overflow', 'POST', base + '/' + code3 + '/signals', { headers: { 'x-webrtc-room-token': sender3 }, body: { type: 'offer', sdp: 'overflow' } })
  // TTL: create room, force expiry, then GET + cleanup via create
  r = await rq('ttl create', 'POST', base, { body: {} })
  const ttlCode = r.json.code, ttlToken = r.json.token
  db.raw.prepare('UPDATE webrtc_rooms SET expires_at = 1 WHERE code = ?').run(ttlCode)
  await rq('ttl expired GET', 'GET', base + '/' + ttlCode + '/signals?after=0', { headers: { 'x-webrtc-room-token': ttlToken } })
  await rq('ttl cleanup create', 'POST', base, { body: {} })
  const ttlRow = db.raw.prepare('SELECT count(*) AS c FROM webrtc_rooms WHERE code = ?').get(ttlCode)

  // DB structural state in creation order
  const codes = [code, code2, code3, ttlCode]
  const dbState = codes.map((c) => {
    const room = db.raw.prepare('SELECT closed, receiver_hash IS NOT NULL AS paired FROM webrtc_rooms WHERE code = ?').get(c)
    const signals = room ? db.raw.prepare('SELECT count(*) AS c FROM webrtc_signals WHERE room_id = (SELECT id FROM webrtc_rooms WHERE code = ?)').get(c).c : null
    return { exists: !!room, closed: room ? room.closed : null, paired: room ? room.paired : null, signals }
  })
  const totals = {
    rooms: db.raw.prepare('SELECT count(*) AS c FROM webrtc_rooms').get().c,
    signals: db.raw.prepare('SELECT count(*) AS c FROM webrtc_signals').get().c,
  }
  return { compared, batchPostCount, batchAllOk, maxOverflow, ttlRow, dbState, totals }
}

const [baselinePath, currentPath] = process.argv.slice(2)
if (!baselinePath || !currentPath) { console.error('usage: http-diff.mjs <baseline.mjs> <current.mjs>'); process.exit(2) }
const base = await runVariant(baselinePath)
const cur = await runVariant(currentPath)
const diffs = []
const n = Math.max(base.compared.length, cur.compared.length)
for (let i = 0; i < n; i++) {
  const a = cmp(base.compared[i]), b = cmp(cur.compared[i])
  if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push({ index: i, baseline: a, current: b })
}
const metaDiffs = []
if (base.batchPostCount !== cur.batchPostCount) metaDiffs.push('batchPostCount ' + base.batchPostCount + ' vs ' + cur.batchPostCount)
if (base.batchAllOk !== cur.batchAllOk) metaDiffs.push('batchAllOk ' + base.batchAllOk + ' vs ' + cur.batchAllOk)
if (JSON.stringify(cmp(base.maxOverflow)) !== JSON.stringify(cmp(cur.maxOverflow))) metaDiffs.push('maxOverflow baseline=' + JSON.stringify(base.maxOverflow) + ' current=' + JSON.stringify(cur.maxOverflow))
if (JSON.stringify(base.ttlRow) !== JSON.stringify(cur.ttlRow)) metaDiffs.push('ttlRow ' + JSON.stringify(base.ttlRow) + ' vs ' + JSON.stringify(cur.ttlRow))
if (JSON.stringify(base.dbState) !== JSON.stringify(cur.dbState)) metaDiffs.push('dbState ' + JSON.stringify(base.dbState) + ' vs ' + JSON.stringify(cur.dbState))
if (JSON.stringify(base.totals) !== JSON.stringify(cur.totals)) metaDiffs.push('totals ' + JSON.stringify(base.totals) + ' vs ' + JSON.stringify(cur.totals))
const result = { stepsCompared: n, statuses: base.compared.map((s) => s.name + '=' + s.status), diffs, metaDiffs, pass: diffs.length === 0 && metaDiffs.length === 0 }
console.log(JSON.stringify(result, null, 1))
process.exit(result.pass ? 0 : 1)