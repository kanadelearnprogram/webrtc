import { fork } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..', '..')

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback
}
const PAIRS = Number(arg('pairs', '64'))
const WARMUP_MS = Number(arg('warmup-ms', '2000'))
const MEASURE_MS = Number(arg('measure-ms', '8000'))
const LIGHT_MS = Number(arg('light-ms', '2000'))
const LIGHT_PAIRS = Number(arg('light-pairs', '8'))
const LABEL = arg('label', 'run')
const REP = arg('rep', '0')
const OUT = arg('out', '')
const SEND_WINDOW = Number(arg('window', '8'))
const FILLER = 'a'.repeat(900)

type Percentiles = { count: number; p50: number; p90: number; p99: number; p999: number; mean: number; max: number }
const EMPTY_PCT: Percentiles = { count: 0, p50: 0, p90: 0, p99: 0, p999: 0, mean: 0, max: 0 }

function percentiles(values: Float64Array, count: number): Percentiles {
  if (count === 0) return { ...EMPTY_PCT }
  const arr = Float64Array.from(values.subarray(0, count)).sort()
  const at = (q: number) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))]! as number
  let sum = 0
  for (let i = 0; i < arr.length; i++) sum += arr[i]!
  return { count, p50: at(0.5), p90: at(0.9), p99: at(0.99), p999: at(0.999), mean: sum / arr.length, max: arr[arr.length - 1]! }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const serverPath = join(here, 'server.mjs')
const extraArgs = process.env.SERVER_NODE_ARGS ? process.env.SERVER_NODE_ARGS.split(' ').filter(Boolean) : []
const child = fork(serverPath, [], { cwd: ROOT, execArgv: ['--trace-gc', ...extraArgs], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
let stdout = ''
let stderr = ''
child.stdout!.setEncoding('utf8')
child.stderr!.setEncoding('utf8')
child.stdout!.on('data', (chunk: string) => { stdout += chunk })
child.stderr!.on('data', (chunk: string) => { stderr += chunk })

await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('server did not start: ' + stderr)), 15000)
  const onData = () => {
    if (!/^PORT [0-9]+/m.test(stdout)) return
    clearTimeout(timer)
    child.stdout!.off('data', onData)
    resolve()
  }
  child.stdout!.on('data', onData)
})
const port = Number(/^PORT ([0-9]+)/m.exec(stdout)![1])
const url = 'ws://127.0.0.1:' + port + '/signal'

function mark(name: string): Promise<{ cpuMs: number; wall: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mark timeout ' + name)), 10000)
    const handler = (message: any) => {
      if (message?.type === 'mark' && message.name === name) {
        clearTimeout(timer)
        child.off('message', handler)
        resolve({ cpuMs: (message.cpu.user + message.cpu.system) / 1000, wall: message.wall })
      }
    }
    child.on('message', handler)
    child.send({ type: 'mark', name })
  })
}

function stats(): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stats timeout')), 10000)
    const handler = (message: any) => {
      if (message?.type === 'stats') {
        clearTimeout(timer)
        child.off('message', handler)
        resolve(message)
      }
    }
    child.on('message', handler)
    child.send({ type: 'stats' })
  })
}

type Lane = {
  socket: WebSocket
  type: 'offer' | 'answer'
  inflight: number
  running: boolean
  recv: number
  prefix: string
}

const rtts = new Float64Array(4_000_000)
let rttCount = 0
let recvTotal = 0
let sentTotal = 0
let errorTotal = 0
let activeLanes: Lane[] = []

function prefixOf(type: 'offer' | 'answer') {
  return '{"type":"' + type + '","sdp":"'
}

function sendMessage(lane: Lane, ts: number) {
  lane.socket.send('{"type":"' + lane.type + '","sdp":"' + Math.round(ts * 1000) + ';' + FILLER + '"}')
  sentTotal++
}

function readTs(buffer: Buffer, start: number): number {
  let end = buffer.indexOf(59, start)
  if (end < 0) end = buffer.length
  let value = 0
  for (let i = start; i < end; i++) value = value * 10 + (buffer[i]! - 48)
  return value
}

function onMessage(lane: Lane, data: any) {
  const buffer: Buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const ts = readTs(buffer, lane.inPrefix.length)
  const latency = performance.now() - ts / 1000
  if (rttCount < rtts.length) rtts[rttCount++] = latency
  lane.recv++
  recvTotal++
  lane.inflight--
  if (lane.running) {
    sendMessage(lane, performance.now())
    lane.inflight++
  }
}

function startLanes(lanes: Lane[], window: number) {
  for (const lane of lanes) {
    lane.running = true
    lane.inflight = 0
    for (let i = 0; i < window; i++) {
      sendMessage(lane, performance.now())
      lane.inflight++
    }
  }
}

function stopLanes(lanes: Lane[]) { for (const lane of lanes) lane.running = false }

async function drain(lanes: Lane[], timeoutMs: number) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (lanes.every((lane) => lane.inflight <= 0)) return
    await sleep(10)
  }
}

function openSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

function nextMessage(socket: WebSocket, timeoutMs = 10000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    socket.once('message', (data: any) => {
      clearTimeout(timer)
      try { resolve(JSON.parse(data.toString())) } catch (error) { reject(error) }
    })
  })
}

type Pair = { offer: Lane; answer: Lane }
const pairs: Pair[] = []
const coreLatencies = new Float64Array(PAIRS)

for (let i = 0; i < PAIRS; i++) {
  const [offerSocket, answerSocket] = await Promise.all([openSocket(), openSocket()])
  const offerLane: Lane = { socket: offerSocket, type: 'offer', inflight: 0, running: false, recv: 0, prefix: prefixOf('offer'), inPrefix: prefixOf('answer') }
  const answerLane: Lane = { socket: answerSocket, type: 'answer', inflight: 0, running: false, recv: 0, prefix: prefixOf('answer'), inPrefix: prefixOf('offer') }
  offerSocket.on('message', (data: any) => onMessage(offerLane, data))
  answerSocket.on('message', (data: any) => onMessage(answerLane, data))
  offerSocket.on('error', () => { errorTotal++ })
  answerSocket.on('error', () => { errorTotal++ })
  const t0 = performance.now()
  offerSocket.send('{"type":"create"}')
  const created = await nextMessage(offerSocket)
  if (created.type !== 'created') throw new Error('create failed: ' + JSON.stringify(created))
  answerSocket.send(JSON.stringify({ type: 'join', code: created.code }))
  const paired = await Promise.all([nextMessage(answerSocket), nextMessage(offerSocket)])
  if (paired[0].type !== 'paired' || paired[1].type !== 'paired') throw new Error('pair failed')
  coreLatencies[i] = performance.now() - t0
  pairs.push({ offer: offerLane, answer: answerLane })
}
const core = percentiles(coreLatencies, PAIRS)
const allLanes = pairs.flatMap((pair) => [pair.offer, pair.answer])

// saturation phase
startLanes(allLanes, SEND_WINDOW)
await sleep(WARMUP_MS)
rttCount = 0
recvTotal = 0
for (const lane of allLanes) lane.recv = 0
const startCpu = await mark('start')
const tStart = performance.now()
await sleep(MEASURE_MS)
stopLanes(allLanes)
const recvAtStop = recvTotal
const tStop = performance.now()
await drain(allLanes, 500)
const tDrain = performance.now()
const satMsgs = recvAtStop
const satRtt = percentiles(rtts, rttCount)
const stopCpu = await mark('stop')
const satMs = tStop - tStart
console.error('DEBUG sent=' + sentTotal + ' recvAtStop=' + recvAtStop + ' recvTotal=' + recvTotal + ' inflight=' + allLanes.reduce((s, l) => s + l.inflight, 0))
console.error('DEBUG tStart=' + tStart.toFixed(1) + ' tStop=' + tStop.toFixed(1) + ' tDrain=' + tDrain.toFixed(1) + ' msgs=' + satMsgs + ' rttCount=' + rttCount)
const throughput = satMsgs / (satMs / 1000)
const serverCpuMs = stopCpu.cpuMs - startCpu.cpuMs
const cpuPerMsg = satMsgs > 0 ? serverCpuMs / satMsgs : 0
void tStop

// light-load latency phase: ${LIGHT_PAIRS} pairs, window 1, self-paced
const lightPairs = pairs.slice(0, Math.min(LIGHT_PAIRS, pairs.length))
const lightLanes = lightPairs.flatMap((pair) => [pair.offer, pair.answer])
for (const lane of lightLanes) { lane.recv = 0; lane.inflight = 0 }
rttCount = 0
recvTotal = 0
startLanes(lightLanes, 1)
await sleep(LIGHT_MS)
stopLanes(lightLanes)
await drain(lightLanes, 3000)
const lightRtt = percentiles(rtts, rttCount)
const lightCount = recvTotal

const serverStats = await stats()
if (process.env.WS_BENCH_STATS) console.error((/WS_BENCH_STATS .*/.exec(stderr) || ['(no stats)'])[0])
const gcMatches = [...stdout.matchAll(/(Scavenge|Mark-Compact|Mark-Sweep)[^\n]*?MB, ([0-9.]+) \//g)]
const gc = {
  events: gcMatches.length,
  scavenge: gcMatches.filter((m) => m[1] === 'Scavenge').length,
  markCompact: gcMatches.filter((m) => m[1] !== 'Scavenge').length,
  pauseMs: gcMatches.reduce((sum, m) => sum + Number(m[2]), 0),
}

child.kill('SIGTERM')
await new Promise<void>((resolve) => child.once('exit', () => resolve()))
await sleep(200)
const benchLine = /WS_BENCH_STATS .*/.exec(stderr)?.[0]

const os = await import('node:os')
const result = {
  label: LABEL,
  rep: Number(REP),
  config: { pairs: PAIRS, sendWindow: SEND_WINDOW, warmupMs: WARMUP_MS, measureMs: MEASURE_MS, lightMs: LIGHT_MS, lightPairs: lightLanes.length / 2, payloadBytes: FILLER.length + 46 },
  core,
  saturation: { msgs: satMsgs, wallMs: satMs, throughput, rtt: satRtt, serverCpuMs, cpuPerMsg },
  light: { msgs: lightCount, wallMs: LIGHT_MS, rtt: lightRtt },
  memory: { peakRssBytes: serverStats.peakRss, rssBytes: serverStats.rss, maxRssKb: serverStats.resourceUsage?.maxRSS ?? 0, serverCpuMsTotal: serverStats.cpu },
  gc,
  benchStats: benchLine ? JSON.parse(benchLine.slice('WS_BENCH_STATS '.length)) : null,
  errors: errorTotal,
  process: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length },
}
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(result, null, 2))
}
console.log(JSON.stringify(result))
process.exit(0)
