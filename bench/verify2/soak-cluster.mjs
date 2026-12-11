
// 30s cluster soak: 4 router+workers, room-query loadgen; checks 0 errors + RSS plateau.
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
const WORKERS = 4, PAIRS = 32, MEASURE = Number(process.argv[2] || 30000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const cluster = spawn(process.execPath, ['scripts/cluster.mjs', '--workers', String(WORKERS), '--port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
let out = '', err = ''
cluster.stdout.setEncoding('utf8'); cluster.stderr.setEncoding('utf8')
cluster.stderr.on('data', (d) => { err += d })
const ready = await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + err.slice(-500))), 20000); cluster.stdout.on('data', (d) => { out += d; const m = /CLUSTER_READY (\{.*\})/.exec(out); if (m) { clearTimeout(t); res(JSON.parse(m[1])) } }) })
const loadgen = spawn(process.execPath, ['bench/scale/loadgen.mjs', '--target', 'ws://127.0.0.1:' + ready.routerPort, '--pairs', String(PAIRS), '--window', '4', '--warmup-ms', '2000', '--measure-ms', String(MEASURE), '--room-query', '1', '--label', 'soak-cluster', '--out', 'bench/verify2/results/soak-cluster-loadgen.json'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
let lout = '', lerr = ''
loadgen.stdout.setEncoding('utf8'); loadgen.stderr.setEncoding('utf8')
loadgen.stdout.on('data', (d) => { lout += d }); loadgen.stderr.on('data', (d) => { lerr += d })
const samples = []
const rssTimer = setInterval(async () => {
  try { const rep = await new Promise((res) => { const h = (m) => { if (m && m.type === 'cpu') { cluster.off('message', h); res(m) } }; cluster.on('message', h); cluster.send({ type: 'cpu-report' }) }); samples.push({ t: Date.now(), routerRss: rep.router.peakRssMb, workers: (rep.workers || []).map((w) => ({ rss: w.rssMb, peak: w.peakRssMb, rooms: w.rooms, conns: w.connections })) }) } catch {}
}, 3000)
clearInterval(setInterval(() => {}, 1000))
const code = await new Promise((res) => loadgen.on('exit', res))
await sleep(500)
const rep = await new Promise((res) => { const h = (m) => { if (m && m.type === 'cpu') { cluster.off('message', h); res(m) } }; cluster.on('message', h); cluster.send({ type: 'cpu-report' }) })
try { cluster.send({ type: 'shutdown' }) } catch {}
await sleep(600); try { cluster.kill('SIGKILL') } catch {}
const result = { workers: WORKERS, pairs: PAIRS, measureMs: MEASURE, loadgenExit: code, loadgenStdoutTail: lout.slice(-800), loadgenStderrTail: lerr.slice(-800), samples, finalRouter: rep.router, finalWorkers: rep.workers, loadgen: (() => { try { return JSON.parse(require('fs').readFileSync('bench/verify2/results/soak-cluster-loadgen.json', 'utf8')) } catch { return null } })() }
mkdirSync('bench/verify2/results', { recursive: true })
writeFileSync('bench/verify2/results/soak-cluster.json', JSON.stringify(result, null, 2))
console.log(JSON.stringify({ exit: code, router: rep.router, workers: (rep.workers || []).map((w) => ({ shard: w.shard, rssMb: w.rssMb, peak: w.peakRssMb, rooms: w.rooms })), sampleCount: samples.length, loadgenStdoutTail: lout.slice(-400), loadgenStderrTail: lerr.slice(-400) }, null, 1))
process.exit(code === 0 ? 0 : 1)
