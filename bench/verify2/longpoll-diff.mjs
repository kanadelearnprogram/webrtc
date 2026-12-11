
// Differential + semantic test for ① long-poll wait support.
// usage: node bench/verify2/longpoll-diff.mjs <baseline.mjs> <current.mjs>
import { pathToFileURL } from 'node:url'
import { createDb } from './lib/sqlite-db.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODE = /^[A-Z0-9]{6}$/
function norm(v) {
  if (typeof v === 'string') { if (UUID.test(v)) return '<uuid>'; if (CODE.test(v)) return '<code>'; return v }
  if (Array.isArray(v)) return v.map(norm)
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = norm(v[k]); return o }
  return v
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const st = () => Number(process.hrtime.bigint() / 1000n) / 1000

async function load(bundlePath) {
  const mod = await import(pathToFileURL(bundlePath).href)
  return mod.handleHttpSignal
}
function mkReq(path, { method = 'GET', token, body, signal } = {}) {
  const headers = {}
  if (token) headers['x-webrtc-room-token'] = token
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request('http://bench.local' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal })
}
async function raw(handle, db, path, opts) {
  const t0 = st(); const res = await handle(mkReq(path, opts), db); const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = undefined }
  return { ms: st() - t0, status: res.status, json, raw: text }
}
const API = '/api/webrtc/rooms'
const failures = []
const notes = []
function check(name, cond, detail) { if (!cond) failures.push({ name, detail }); notes.push({ name, pass: !!cond, detail }) }

async function scenario(bundlePath, label, isCurrent) {
  const handle = await load(bundlePath)
  const db = createDb()
  const out = { label, tests: {}, compat: [] }
  const r = await raw(handle, db, API, { method: 'POST', body: {} })
  const { code, token: senderTok } = r.json
  const join = await raw(handle, db, API + '/' + code + '/join', { method: 'POST', body: {} })
  const recvTok = join.json.token

  // T1: no wait => immediate empty poll (old client behavior)
  let t = await raw(handle, db, API + '/' + code + '/signals?after=0', { token: senderTok })
  out.tests.noWaitEmpty = { ms: t.ms, status: t.status, json: norm(t.json) }
  if (isCurrent) check('no-wait empty returns immediately', t.ms < 120, { ms: t.ms })
  const expectedEmpty = norm(t.json)

  // T-compat: invalid wait values must behave like baseline (ignored/rejected fast, same shape/status)
  for (const value of ['abc', '-1', '1.5', '', '0']) {
    const rr = await raw(handle, db, API + '/' + code + '/signals?after=0&wait=' + encodeURIComponent(value), { token: senderTok })
    out.compat.push({ value, ms: Math.round(rr.ms), status: rr.status, json: norm(rr.json) })
    if (isCurrent) {
      check('invalid wait=' + value + ' not held', rr.ms < 250, { ms: rr.ms })
      check('invalid wait=' + value + ' shape unchanged', rr.status === t.status && JSON.stringify(norm(rr.json)) === JSON.stringify(expectedEmpty), { status: rr.status, json: norm(rr.json) })
    }
  }
  // T2: valid wait times out => empty 200 after ~wait, body same as no-wait
  t = await raw(handle, db, API + '/' + code + '/signals?after=0&wait=300&paired=1', { token: senderTok })
  out.tests.waitTimeout = { ms: t.ms, status: t.status, json: norm(t.json) }
  if (isCurrent) { check('wait timeout duration', t.ms >= 250 && t.ms < 1500, { ms: t.ms }); check('wait timeout body==no-wait', JSON.stringify(norm(t.json)) === JSON.stringify(expectedEmpty), norm(t.json)) }

  // T3: wake on message
  const waitMsg = raw(handle, db, API + '/' + code + '/signals?after=0&wait=2500&paired=1', { token: recvTok })
  await sleep(180)
  const postStart = st()
  await raw(handle, db, API + '/' + code + '/signals', { method: 'POST', token: senderTok, body: { type: 'offer', sdp: 'wake-sdp' } })
  const wm = await waitMsg
  const afterPoll = await raw(handle, db, API + '/' + code + '/signals?after=0', { token: recvTok })
  out.tests.wakeMessage = { ms: wm.ms, status: wm.status, json: norm(wm.json), afterNoWait: norm(afterPoll.json) }
  if (isCurrent) {
    check('wake on message early', wm.ms >= 100 && wm.ms < 1500, { ms: wm.ms })
    check('wake on message body==no-wait', JSON.stringify(norm(wm.json)) === JSON.stringify(norm(afterPoll.json)), { wm: norm(wm.json), now: norm(afterPoll.json) })
    check('wake on message posts promptly', st() - postStart < 500, {})
  }

  // T4: wake on paired (fresh room, sender waiting)
  const r2 = await raw(handle, db, API, { method: 'POST', body: {} })
  const code2 = r2.json.code, s2 = r2.json.token
  const waitPair = raw(handle, db, API + '/' + code2 + '/signals?after=0&wait=2500', { token: s2 })
  await sleep(180)
  await raw(handle, db, API + '/' + code2 + '/join', { method: 'POST', body: {} })
  const wp = await waitPair
  const afterPair = await raw(handle, db, API + '/' + code2 + '/signals?after=0', { token: s2 })
  out.tests.wakePaired = { ms: wp.ms, status: wp.status, json: norm(wp.json), afterNoWait: norm(afterPair.json) }
  if (isCurrent) { check('wake on paired early', wp.ms >= 100 && wp.ms < 1500, { ms: wp.ms }); check('wake on paired body==no-wait', JSON.stringify(norm(wp.json)) === JSON.stringify(norm(afterPair.json)), { wp: norm(wp.json), now: norm(afterPair.json) }) }

  // T5: wake on closed
  await sleep(180)
  const join2 = await raw(handle, db, API + '/' + code2 + '/join', { method: 'POST', body: {} })
  await raw(handle, db, API + '/' + code2 + '/leave', { method: 'POST', token: join2.json.token, body: {} })
  const waitClosedS = raw(handle, db, API + '/' + code + '/signals?after=0&wait=2500&paired=1', { token: senderTok })
  await sleep(180)
  await raw(handle, db, API + '/' + code + '/leave', { method: 'POST', token: recvTok, body: {} })
  const wc = await waitClosedS
  const afterClosed = await raw(handle, db, API + '/' + code + '/signals?after=0', { token: senderTok })
  out.tests.wakeClosed = { ms: wc.ms, status: wc.status, json: norm(wc.json), afterNoWait: norm(afterClosed.json) }
  if (isCurrent) { check('wake on closed early', wc.ms >= 100 && wc.ms < 1500, { ms: wc.ms }); check('wake on closed body==no-wait', JSON.stringify(norm(wc.json)) === JSON.stringify(norm(afterClosed.json)), { wc: norm(wc.json), now: norm(afterClosed.json) }) }

  // T6: unread messages with wait => immediate (no added latency)
  const r3 = await raw(handle, db, API, { method: 'POST', body: {} })
  const code3 = r3.json.code, s3 = r3.json.token
  const j3 = await raw(handle, db, API + '/' + code3 + '/join', { method: 'POST', body: {} })
  const rc3 = j3.json.token
  await raw(handle, db, API + '/' + code3 + '/signals', { method: 'POST', token: s3, body: { type: 'offer', sdp: 'unread' } })
  const unread = await raw(handle, db, API + '/' + code3 + '/signals?after=0&wait=2000&paired=1', { token: rc3 })
  out.tests.unreadImmediate = { ms: unread.ms, status: unread.status, hasSignal: !!(unread.json && unread.json.messages && unread.json.messages.length) }
  if (isCurrent) check('unread messages not held', unread.ms < 250 && (unread.json.messages || []).length === 1, { ms: unread.ms, json: norm(unread.json) })

  // T7: abort cleanup (client disconnect)
  const ac = new AbortController()
  const aborted = raw(handle, db, API + '/' + code3 + '/signals?after=1&wait=2500&paired=1', { token: rc3, signal: ac.signal })
  await sleep(150)
  const abortStart = st(); ac.abort()
  let abortSettled = false, abortErr = ''
  try { const res7 = await Promise.race([aborted, sleep(1500).then(() => 'TIMEOUT')]); abortSettled = res7 !== 'TIMEOUT'; if (abortSettled && res7 !== 'TIMEOUT') out.tests.abort = { ms: st() - abortStart, status: res7.status } } catch (e) { abortSettled = true; abortErr = String(e && e.name || e) }
  out.tests.abortCleanup = { settled: abortSettled, ms: st() - abortStart, error: abortErr }
  if (isCurrent) check('abort settles', abortSettled && st() - abortStart < 1300, { ms: st() - abortStart, error: abortErr })

  // T8: held waits do not block other requests
  const held = []
  for (let i = 0; i < 50; i++) held.push(raw(handle, db, API + '/' + code3 + '/signals?after=1&wait=1200&paired=1', { token: rc3 }))
  await sleep(100)
  const blocking = await raw(handle, db, API, { method: 'POST', body: {} })
  out.tests.concurrency = { createMs: blocking.ms, heldCount: held.length }
  if (isCurrent) check('50 held waits do not block create', blocking.ms < 300, { ms: blocking.ms })
  const heldRes = await Promise.all(held)
  out.tests.heldResults = { count: heldRes.length, statuses: [...new Set(heldRes.map((x) => x.status))], errors: heldRes.filter((x) => x.raw === undefined).length }
  if (isCurrent) check('held waits all settle', heldRes.length === 50 && heldRes.every((x) => x.status === 200), { sample: norm(heldRes[0].json) })
  return out
}

const [baselinePath, currentPath] = process.argv.slice(2)
if (!baselinePath || !currentPath) { console.error('usage: longpoll-diff.mjs <baseline.mjs> <current.mjs>'); process.exit(2) }
const base = await scenario(baselinePath, 'baseline', false)
const cur = await scenario(currentPath, 'current', true)
// compatibility: invalid-wait responses must equal baseline semantics (baseline ignores wait)
const compatDiffs = []
const n = Math.max(base.compat.length, cur.compat.length)
for (let i = 0; i < n; i++) {
  const a = base.compat[i], b = cur.compat[i]
  const aa = { status: a.status, json: a.json }, bb = { status: b.status, json: b.json }
  if (JSON.stringify(aa) !== JSON.stringify(bb)) compatDiffs.push({ i, value: a.value, baseline: aa, current: bb })
}
// no-wait byte-level shape unchanged
const noWaitEqual = JSON.stringify(base.tests.noWaitEmpty.json) === JSON.stringify(cur.tests.noWaitEmpty.json) && base.tests.noWaitEmpty.status === cur.tests.noWaitEmpty.status
const result = {
  label: 'longpoll-wait-differential', baseline: base.label, current: cur.label,
  noWaitUnchanged: noWaitEqual, invalidWaitCompatDiffs: compatDiffs,
  currentTests: cur.tests, baselineTests: base.tests,
  failures, checks: notes, pass: failures.length === 0 && compatDiffs.length === 0 && noWaitEqual,
}
console.log(JSON.stringify(result, null, 1))
process.exit(result.pass ? 0 : 1)