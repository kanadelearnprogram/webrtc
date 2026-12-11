import { createDb } from './db.mjs'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

const load = async (p) => (await import(pathToFileURL(p).href)).handleHttpSignal
const A = await load(fileURLToPath(new URL('../../.bench-build/baseline-http-signaling.mjs', import.meta.url)))
const B = await load(fileURLToPath(new URL('../../.bench-build/after-http-signaling.mjs', import.meta.url)))

const normalize = (value) => {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'token') out[k] = '<token>'
      else if (k === 'code' && typeof v === 'string' && /^[A-Z0-9]{6}$/.test(v)) out[k] = '<code>'
      else if (k === 'seq') out[k] = '<seq>'
      else out[k] = normalize(v)
    }
    return out
  }
  if (typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) return '<uuid>'
  if (typeof value === 'string' && /^[A-Z0-9]{6}$/.test(value)) return '<code>'
  return value
}

async function scenario(handle) {
  const db = createDb()
  const steps = []
  const tokens = {}
  const call = async (label, method, path, opts = {}) => {
    const headers = new Headers()
    if (opts.token) headers.set('x-webrtc-room-token', opts.token)
    if (opts.contentType !== undefined) headers.set('content-type', opts.contentType)
    else if (method === 'POST') headers.set('content-type', 'application/json')
    const init = { method, headers }
    if (opts.body !== undefined) { init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body); init.duplex = 'half' }
    const response = await handle(new Request('http://bench.local' + path, init), db)
    const text = await response.text()
    let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
    steps.push({
      label, status: response.status,
      cacheControl: response.headers.get('cache-control'),
      contentType: response.headers.get('content-type'),
      body: normalize(parsed),
    })
    if (parsed && typeof parsed === 'object') { if (parsed.token) tokens[opts.side || label] = parsed.token; if (parsed.code) tokens[opts.side || label + 'Code'] = parsed.code }
    return parsed
  }
  const created = await call('create', 'POST', '/api/webrtc/rooms', { body: {} })
  const code = created.code
  const sender = created.token
  const base = '/api/webrtc/rooms/' + code
  await call('create-no-content-type', 'POST', '/api/webrtc/rooms', { body: {}, contentType: 'text/plain' })
  await call('create-no-body', 'POST', '/api/webrtc/rooms', {})
  await call('join-415', 'POST', base + '/join', { body: {}, contentType: 'text/plain' })
  const recv = await call('join', 'POST', base + '/join', { body: {} })
  await call('join-second', 'POST', base + '/join', { body: {} })
  await call('get-no-token', 'GET', base + '/signals')
  await call('get-bad-token-format', 'GET', base + '/signals', { token: 'nope' })
  await call('get-unknown-token', 'GET', base + '/signals', { token: crypto.randomUUID() })
  await call('get-sender-empty', 'GET', base + '/signals', { token: sender })
  await call('get-invalid-after-on-existing', 'GET', base + '/signals?after=abc', { token: sender })
  await call('get-invalid-after-negative', 'GET', base + '/signals?after=-1', { token: sender })
  await call('relay-offer-by-receiver', 'POST', base + '/signals', { token: recv.token, body: { type: 'offer', sdp: 'v=0' } })
  await call('relay-answer-by-sender', 'POST', base + '/signals', { token: sender, body: { type: 'answer', sdp: 'v=0' } })
  await call('relay-bad-body', 'POST', base + '/signals', { token: sender, body: { type: 'key', key: 'x' } })
  await call('relay-bad-json', 'POST', base + '/signals', { token: sender, body: '{' })
  await call('relay-oversize', 'POST', base + '/signals', { token: sender, body: JSON.stringify({ type: 'offer', sdp: 'x'.repeat(129 * 1024) }) })
  await call('relay-415', 'POST', base + '/signals', { token: sender, body: {}, contentType: 'text/plain' })
  await call('relay-offer', 'POST', base + '/signals', { token: sender, body: { type: 'offer', sdp: 'v=0 offer', extra: 'ignored' } })
  await call('relay-ice-sender', 'POST', base + '/signals', { token: sender, body: { type: 'ice-candidate', candidate: { candidate: 'c1', sdpMid: '0' } } })
  await call('relay-answer', 'POST', base + '/signals', { token: recv.token, body: { type: 'answer', sdp: 'v=0 answer' } })
  await call('relay-ice-receiver', 'POST', base + '/signals', { token: recv.token, body: { type: 'ice-candidate', candidate: { candidate: 'c2', sdpMLineIndex: 0 } } })
  await call('poll-receiver-empty-cursor', 'GET', base + '/signals', { token: recv.token })
  const receiverPoll = await call('poll-receiver', 'GET', base + '/signals', { token: recv.token })
  const cursor = receiverPoll.messages[receiverPoll.messages.length - 1].seq
  await call('poll-receiver-after', 'GET', base + '/signals?after=' + cursor, { token: recv.token })
  await call('poll-sender-all', 'GET', base + '/signals', { token: sender })
  await call('poll-huge-after', 'GET', base + '/signals?after=9007199254740991', { token: sender })
  await call('leave-receiver', 'POST', base + '/leave', { token: recv.token, body: {} })
  await call('leave-twice', 'POST', base + '/leave', { token: recv.token, body: {} })
  await call('get-after-close-sender', 'GET', base + '/signals', { token: sender })
  await call('relay-after-close', 'POST', base + '/signals', { token: sender, body: { type: 'offer', sdp: 'v=0 late' } })
  await call('get-missing-room', 'GET', '/api/webrtc/rooms/ZZZZZZ/signals', { token: sender })
  await call('get-invalid-after-missing-room', 'GET', '/api/webrtc/rooms/ZZZZZZ/signals?after=abc', { token: sender })
  await call('bad-path', 'GET', '/api/webrtc/rooms/abc/signals', { token: sender })
  await call('wrong-method', 'PUT', base + '/signals', { token: sender, body: {} })
  await call('post-unknown-action', 'POST', base + '/bogus', { token: sender, body: {} })
  return steps
}

const a = await scenario(A)
const b = await scenario(B)
let diffs = 0
for (let i = 0; i < Math.max(a.length, b.length); i++) {
  const x = JSON.stringify(a[i]); const y = JSON.stringify(b[i])
  if (x !== y) { diffs++; console.log('DIFF step ' + i + '\n  baseline: ' + x + '\n  after:    ' + y) }
}
console.log('steps=' + a.length + ' diffs=' + diffs)
console.log(JSON.stringify(a.slice(0, 3)))
process.exit(diffs === 0 ? 0 : 1)
