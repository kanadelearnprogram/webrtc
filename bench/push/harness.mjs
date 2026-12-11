// Push (Durable Object WebSocket) vs round-2 HTTP long-poll handshake harness for Sites.
// usage: node bench/push/harness.mjs --label push --mode push --base http://127.0.0.1:43179 --concurrency 16 --warmup 2 --measure 8 --out bench/push/results/raw/push.json
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import WebSocket from 'ws'

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const label = opt('label', 'run')
const mode = opt('mode', 'push')
const base = opt('base', 'http://127.0.0.1:43179')
const concurrency = Number(opt('concurrency', '16'))
const warmupSec = Number(opt('warmup', '2'))
const measureSec = Number(opt('measure', '8'))
const outPath = opt('out', 'bench/push/results/raw/' + label + '.json')
const wsBase = base.replace(/^http/, 'ws')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function call(method, path, token, body) {
  const headers = {}
  if (token) headers['x-webrtc-room-token'] = token
  if (method === 'POST') headers['Content-Type'] = 'application/json'
  const res = await fetch(base + path, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch { json = undefined }
  return { status: res.status, json, text }
}
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => reject(new Error('ws open timeout')), 5000)
    ws.once('open', () => { clearTimeout(timer); resolve(ws) })
    ws.once('error', (error) => { clearTimeout(timer); reject(error) })
  })
}
// Buffering reader: push events can arrive before the next await attaches a listener, so
// queue them per socket instead of racing the event loop (critical at sub-10ms cadence).
function messageQueue(ws) {
  const queued = []
  const waiters = []
  ws.on('message', (data) => {
    const message = JSON.parse(String(data))
    const waiter = waiters.shift()
    if (waiter) waiter(message)
    else queued.push(message)
  })
  return (timeoutMs = 5000) => {
    if (queued.length) return Promise.resolve(queued.shift())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter)
        if (i >= 0) waiters.splice(i, 1)
        reject(new Error('ws message timeout'))
      }, timeoutMs)
      const waiter = (message) => { clearTimeout(timer); resolve(message) }
      waiters.push(waiter)
    })
  }
}

async function closeSignal(ws) { try { ws?.close() } catch {} }

function countRequests(ctx) { ctx.requests++ }

async function pushHandshake() {
  const ctx = { requests: 0 }
  const created = await (async () => { countRequests(ctx); return call('POST', '/api/webrtc/rooms', undefined, undefined) })()
  if (created.status !== 201) throw new Error('create ' + created.status)
  const { code, token: senderToken } = created.json
  const senderWs = await openSocket(wsBase + '/api/webrtc/rooms/' + code + '/ws?token=' + encodeURIComponent(senderToken))
  const senderNext = messageQueue(senderWs)
  const joinAt = performance.now()
  countRequests(ctx)
  const joined = await call('POST', '/api/webrtc/rooms/' + code + '/join', undefined, {})
  const joinDoneAt = performance.now()
  if (joined.status !== 200) throw new Error('join ' + joined.status)
  const receiverToken = joined.json.token
  countRequests(ctx)
  const receiverWs = await openSocket(wsBase + '/api/webrtc/rooms/' + code + '/ws?token=' + encodeURIComponent(receiverToken))
  const socketOpenAt = performance.now()
  const receiverNext = messageQueue(receiverWs)
  const offerDelivered = (async () => {
    const paired = await senderNext()
    if (paired.type !== 'paired') throw new Error('sender expected paired, got ' + JSON.stringify(paired))
    senderWs.send(JSON.stringify({ type: 'offer', sdp: 'v=0\r\noffer' }))
    let message = await receiverNext()
    if (message.type !== 'paired' && message.type !== 'offer') throw new Error('receiver expected paired/offer')
    if (message.type === 'paired') message = await receiverNext()
    if (message.type !== 'offer') throw new Error('receiver expected offer, got ' + JSON.stringify(message))
    receiverWs.send(JSON.stringify({ type: 'answer', sdp: 'v=0\r\nanswer' }))
  })()
  await offerDelivered
  const answer = await senderNext()
  const doneAt = performance.now()
  countRequests(ctx)
  await call('POST', '/api/webrtc/rooms/' + code + '/leave', senderToken, {}).catch(() => {})
  await closeSignal(senderWs)
  await closeSignal(receiverWs)
  return {
    ms: doneAt - joinAt,
    joinMs: joinDoneAt - joinAt,
    socketMs: socketOpenAt - joinDoneAt,
    relayMs: doneAt - socketOpenAt,
    requests: ctx.requests,
    sockets: 2,
  }
}

async function longPollHandshake() {
  const ctx = { requests: 0 }
  countRequests(ctx); const created = await call('POST', '/api/webrtc/rooms')
  if (created.status !== 201) throw new Error('create ' + created.status)
  const { code, token: senderToken } = created.json
  const joinAt = performance.now()
  countRequests(ctx); const joined = await call('POST', '/api/webrtc/rooms/' + code + '/join', undefined, {})
  if (joined.status !== 200) throw new Error('join ' + joined.status)
  const receiverToken = joined.json.token
  // sender long-poll for paired
  countRequests(ctx)
  let inbox
  for (;;) {
    inbox = await call('GET', '/api/webrtc/rooms/' + code + '/signals?after=0&wait=10000', senderToken)
    if (inbox.status !== 200) throw new Error('poll ' + inbox.status)
    if (inbox.json.paired) break
  }
  countRequests(ctx)
  await call('POST', '/api/webrtc/rooms/' + code + '/signals', senderToken, { type: 'offer', sdp: 'v=0\r\noffer' })
  countRequests(ctx)
  for (;;) {
    inbox = await call('GET', '/api/webrtc/rooms/' + code + '/signals?after=0&wait=10000', receiverToken)
    if (inbox.json.messages && inbox.json.messages.length) break
  }
  countRequests(ctx)
  await call('POST', '/api/webrtc/rooms/' + code + '/signals', receiverToken, { type: 'answer', sdp: 'v=0\r\nanswer' })
  countRequests(ctx)
  for (;;) {
    inbox = await call('GET', '/api/webrtc/rooms/' + code + '/signals?after=1&wait=10000', senderToken)
    const messages = inbox.json.messages || []
    if (messages.length) break
  }
  const doneAt = performance.now()
  countRequests(ctx)
  await call('POST', '/api/webrtc/rooms/' + code + '/leave', senderToken, {}).catch(() => {})
  return { ms: doneAt - joinAt, requests: ctx.requests, sockets: 0 }
}

const handshake = mode === 'push' ? pushHandshake : longPollHandshake
const warmupEnd = performance.now() + warmupSec * 1000
const measureEnd = warmupEnd + measureSec * 1000
const samples = []
const errors = []
async function session() {
  while (performance.now() < measureEnd) {
    try {
      const result = await handshake()
      if (performance.now() >= warmupEnd) samples.push(result)
    } catch (error) { errors.push(String(error && error.message || error)) }
  }
}
const startedAt = performance.now()
const workers = Array.from({ length: concurrency }, () => session())
while (performance.now() < warmupEnd) await sleep(20)
while (performance.now() < measureEnd) await sleep(20)
await Promise.race([Promise.all(workers), sleep(5000)])
const actualSec = (performance.now() - warmupEnd) / 1000
const pct = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))].toFixed(2) }
const lat = samples.map((s) => s.ms)
const result = {
  label, mode, base, concurrency, warmupSec, measureSec, actualSec: +actualSec.toFixed(2),
  startedAt: new Date(Date.now() - (performance.now() - startedAt)).toISOString(),
  loadavg: (await import('node:os')).loadavg().map((v) => +v.toFixed(2)),
  handshake: { count: lat.length, p50: pct(lat, 0.5), p90: pct(lat, 0.9), p99: pct(lat, 0.99), p999: pct(lat, 0.999), min: lat.length ? +Math.min(...lat).toFixed(2) : null, max: lat.length ? +Math.max(...lat).toFixed(2) : null, mean: lat.length ? +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(2) : null },
  breakdownMs: mode === 'push' ? { joinP50: pct(samples.map((s) => s.joinMs), 0.5), joinP99: pct(samples.map((s) => s.joinMs), 0.99), socketP50: pct(samples.map((s) => s.socketMs), 0.5), socketP99: pct(samples.map((s) => s.socketMs), 0.99), relayP50: pct(samples.map((s) => s.relayMs), 0.5), relayP99: pct(samples.map((s) => s.relayMs), 0.99) } : null,
  requestsPerHandshake: samples.length ? +(samples.reduce((a, s) => a + s.requests, 0) / samples.length).toFixed(2) : null,
  socketsPerHandshake: samples.length ? +(samples.reduce((a, s) => a + s.sockets, 0) / samples.length).toFixed(2) : null,
  errors: { count: errors.length, samples: errors.slice(0, 8) },
}
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
