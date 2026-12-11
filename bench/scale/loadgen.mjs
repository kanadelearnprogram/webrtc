// Standalone WS signaling loadgen for the scale-out matrix. One process per
// worker (direct mode) or one per worker behind the front router. Server is
// always a separate child process. Reuses the v1 bench/ws lane design:
// create/join PAIRS rooms, then bidirectional offer/answer relay at a fixed
// per-lane in-flight window for WARMUP_MS, then measure MEASURE_MS.
import { performance } from 'node:perf_hooks'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { WebSocket } from 'ws'

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback }
const TARGET = arg('target', 'ws://127.0.0.1:1')
const PAIRS = Number(arg('pairs', '64'))
const WINDOW = Number(arg('window', '8'))
const WARMUP_MS = Number(arg('warmup-ms', '2000'))
const MEASURE_MS = Number(arg('measure-ms', '8000'))
const ROOM_QUERY = arg('room-query', '0') === '1'
const LABEL = arg('label', 'run')
const OUT = arg('out', '')
const FILLER = 'a'.repeat(900)
const BUCKET_MS = 0.1
const BUCKETS = 2000 // up to 200 ms
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pctf = (values, count) => {
  if (!count) return { count: 0, p50: 0, p90: 0, p99: 0, p999: 0, mean: 0, max: 0 }
  const arr = Float64Array.from(values.subarray(0, count)).sort()
  const at = (q) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))]
  let sum = 0
  for (let i = 0; i < arr.length; i++) sum += arr[i]
  return { count, p50: at(0.5), p90: at(0.9), p99: at(0.99), p999: at(0.999), mean: sum / arr.length, max: arr[arr.length - 1] }
}
const prefixOf = (type) => '{"type":"' + type + '","sdp":"'
const readTs = (buffer, start) => {
  let end = buffer.indexOf(59, start)
  if (end < 0) end = buffer.length
  let value = 0
  for (let i = start; i < end; i++) value = value * 10 + (buffer[i] - 48)
  return value
}

const rtts = new Float64Array(4_000_000)
let rttCount = 0
let recvTotal = 0
let sentTotal = 0
let errorTotal = 0
let lanes = []

function sendMessage(lane, ts) {
  lane.socket.send('{"type":"' + lane.type + '","sdp":"' + Math.round(ts * 1000) + ';' + FILLER + '"}')
  sentTotal++
}
function onMessage(lane, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const ts = readTs(buffer, lane.inPrefix.length)
  const latency = performance.now() - ts / 1000
  if (rttCount < rtts.length) rtts[rttCount++] = latency
  lane.recv++
  recvTotal++
  lane.inflight--
  if (lane.running) { sendMessage(lane, performance.now()); lane.inflight++ }
}
function startLanes(list, window) {
  for (const lane of list) {
    lane.running = true
    lane.inflight = 0
    for (let i = 0; i < window; i++) { sendMessage(lane, performance.now()); lane.inflight++ }
  }
}
function stopLanes(list) { for (const lane of list) lane.running = false }
async function drain(list, timeoutMs) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (list.every((lane) => lane.inflight <= 0)) return
    await sleep(10)
  }
}
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}
function nextMessage(socket, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    socket.once('message', (data) => { clearTimeout(timer); try { resolve(JSON.parse(data.toString())) } catch (error) { reject(error) } })
  })
}
function waitForGo() {
  return new Promise((resolve) => {
    const onMessage = (message) => { if (message && message.type === 'go') { process.off('message', onMessage); resolve() } }
    process.on('message', onMessage)
  })
}

const pairs = []
const coreLatencies = new Float64Array(PAIRS)
const setupStart = performance.now()
for (let i = 0; i < PAIRS; i++) {
  const offerSocket = await openSocket(TARGET + '/signal')
  const offerLane = { socket: offerSocket, type: 'offer', inflight: 0, running: false, recv: 0, inPrefix: prefixOf('answer') }
  offerSocket.on('message', (data) => onMessage(offerLane, data))
  offerSocket.on('error', () => { errorTotal++ })
  const t0 = performance.now()
  offerSocket.send('{"type":"create"}')
  const created = await nextMessage(offerSocket)
  if (!created || created.type !== 'created') throw new Error('create failed: ' + JSON.stringify(created))
  const joinUrl = TARGET + '/signal' + (ROOM_QUERY ? '?room=' + encodeURIComponent(created.code) : '')
  const answerSocket = await openSocket(joinUrl)
  const answerLane = { socket: answerSocket, type: 'answer', inflight: 0, running: false, recv: 0, inPrefix: prefixOf('offer') }
  answerSocket.on('message', (data) => onMessage(answerLane, data))
  answerSocket.on('error', () => { errorTotal++ })
  answerSocket.send(JSON.stringify({ type: 'join', code: created.code }))
  const paired = await Promise.all([nextMessage(answerSocket), nextMessage(offerSocket)])
  if (paired[0].type !== 'paired' || paired[1].type !== 'paired') throw new Error('pair failed: ' + JSON.stringify(paired))
  coreLatencies[i] = performance.now() - t0
  pairs.push({ offer: offerLane, answer: answerLane })
}
lanes = pairs.flatMap((pair) => [pair.offer, pair.answer])
const setupMs = performance.now() - setupStart
process.send?.({ type: 'setup-done', label: LABEL, setupMs })
await waitForGo()

startLanes(lanes, WINDOW)
await sleep(WARMUP_MS)
rttCount = 0
recvTotal = 0
for (const lane of lanes) lane.recv = 0
const cpuBase = process.cpuUsage()
const tStart = performance.now()
await sleep(MEASURE_MS)
stopLanes(lanes)
const msgs = recvTotal
const tStop = performance.now()
const cpu = process.cpuUsage(cpuBase)
await drain(lanes, 1000)
const wallMs = tStop - tStart
const throughput = msgs / (wallMs / 1000)
const hist = new Array(BUCKETS + 1).fill(0)
for (let i = 0; i < rttCount; i++) {
  const bucket = Math.min(BUCKETS, Math.floor(rtts[i] / BUCKET_MS))
  hist[bucket]++
}
const result = {
  label: LABEL,
  target: TARGET,
  config: { pairs: PAIRS, sendWindow: WINDOW, warmupMs: WARMUP_MS, measureMs: MEASURE_MS, roomQuery: ROOM_QUERY, payloadBytes: FILLER.length + 46 },
  setup: { ms: setupMs, core: pctf(coreLatencies, PAIRS) },
  saturation: { msgs, wallMs, throughput, rtt: pctf(rtts, rttCount), loadCpuMs: (cpu.user + cpu.system) / 1000 },
  hist: { bucketMs: BUCKET_MS, buckets: BUCKETS, counts: hist },
  errors: errorTotal,
  process: { node: process.version, platform: process.platform, arch: process.arch },
}
if (OUT) { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(result)) }
console.log('RESULT ' + JSON.stringify(result))
for (const lane of lanes) { try { lane.socket.terminate() } catch {} }
process.exit(0)
