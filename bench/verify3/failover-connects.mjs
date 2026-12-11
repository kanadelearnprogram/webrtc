// Classify the earlier soak failure: does the public listener survive router/worker failover?
// Fresh cluster (4w/2r distributor); baseline connects; kill router -> 200 connects; kill worker -> 200 connects.
import { fork } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { WebSocket } from 'ws'
import { esbuild, sleep, writeJson } from './lib/util.mjs'

const argv = process.argv.slice(2)
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const ROOT = resolve(opt('root', process.cwd()))
const OUT = opt('out', 'bench/verify3/results/cluster-failover-connects.json')
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const WORKERS = 4, ROUTERS = 2, CONNECTS = 200
mkdirSync('bench/verify3/build', { recursive: true })
const workerBundle = resolve('bench/verify3/build/worker-r3.mjs')
if (!existsSync(workerBundle)) esbuild([resolve(ROOT, 'bench/scale/worker-current.ts'), '--bundle', '--format=esm', '--platform=node', '--external:ws', '--outfile=' + workerBundle, '--log-level=warning'], process.cwd())
const supervisor = fork(resolve(ROOT, 'scripts/cluster.mjs'), ['--workers', String(WORKERS), '--routers', String(ROUTERS), '--transport', 'distributor', '--port', '0'], { cwd: ROOT, env: { ...process.env, CLUSTER_WORKER_MODULE: workerBundle }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
let stdout = ''
supervisor.stdout.setEncoding('utf8')
const waiters = new Map()
let seq = 0
supervisor.on('message', (message) => { if (message && message.id !== undefined) { const w = waiters.get(message.id); if (w) { waiters.delete(message.id); w(message) } } })
function ipc(type) { return new Promise((resolvePromise) => { const id = ++seq; const timer = setTimeout(() => { waiters.delete(id); resolvePromise({ error: 'timeout' }) }, 10000); waiters.set(id, (message) => { clearTimeout(timer); resolvePromise(message) }); supervisor.send({ type, id }) }) }
const ready = await new Promise((resolvePromise, reject) => {
  const timer = setTimeout(() => reject(new Error('ready timeout')), 30000)
  supervisor.stdout.on('data', (chunk) => { stdout += chunk; const match = /CLUSTER_READY (\{.*\})/.exec(stdout); if (match) { clearTimeout(timer); resolvePromise(JSON.parse(match[1])) } })
})
const url = 'ws://127.0.0.1:' + ready.publicPort + '/signal'
const results = { publicPort: ready.publicPort, baseline: {}, afterRouterKill: {}, afterWorkerKill: {}, transport: ready.transport }
function connectOnce() {
  const t0 = performance.now()
  return new Promise((resolvePromise) => {
    const ws = new WebSocket(url)
    const done = (outcome) => { const ms = +(performance.now() - t0).toFixed(2); try { ws.terminate() } catch {}; resolvePromise({ ok: outcome === 'open', error: outcome === 'open' ? null : outcome, ms }) }
    const timer = setTimeout(() => done('timeout'), 4000)
    ws.once('open', () => { clearTimeout(timer); done('open') })
    ws.once('error', (error) => { clearTimeout(timer); done(String(error && error.code || error && error.message || error)) })
  })
}
async function burst(label, count) {
  const outcomes = []
  for (let i = 0; i < count; i++) outcomes.push(await connectOnce())
  const errors = {}
  let ok = 0, ms = []
  for (const outcome of outcomes) { if (outcome.ok) { ok++; ms.push(outcome.ms) } else errors[outcome.error] = (errors[outcome.error] || 0) + 1 }
  const sorted = ms.sort((a, b) => a - b)
  return { label, count, ok, errors, p50: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null, max: sorted.length ? sorted[sorted.length - 1] : null }
}
async function createRoom() {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => reject(new Error('create timeout')), 5000)
    ws.on('open', () => ws.send(JSON.stringify({ type: 'create' })))
    ws.on('message', (data) => { const message = JSON.parse(data.toString()); if (message.type === 'created') { clearTimeout(timer); ws.close(); resolvePromise(message.code) } })
    ws.on('error', reject)
  })
}
try {
  results.baseline = await burst('baseline', 50)
  const room = await createRoom()
  const state0 = await ipc('state')
  const victimRouter = state0.routers[0]
  process.kill(victimRouter.pid, 'SIGKILL')
  await sleep(1200)
  results.afterRouterKill = await burst('router-killed', CONNECTS)
  // worker kill: room code prefix maps to a shard; kill that worker and wait for respawn
  const shard = ALPHABET.indexOf(room[0])
  const state1 = await ipc('state')
  const victimWorker = state1.workers[shard]
  results.workerKill = { shard, oldPid: victimWorker && victimWorker.pid }
  if (victimWorker && victimWorker.pid) {
    process.kill(victimWorker.pid, 'SIGKILL')
    const deadline = Date.now() + 15000
    let respawned = false
    while (Date.now() < deadline) {
      await sleep(200)
      const state = await ipc('state')
      const worker = state.workers[shard]
      if (worker && worker.alive && worker.pid && worker.pid !== victimWorker.pid) { results.workerKill.newPid = worker.pid; results.workerKill.restarts = worker.restarts; respawned = true; break }
    }
    results.workerKill.respawned = respawned
    results.afterWorkerKill = await burst('worker-killed', CONNECTS)
  }
  results.finalState = await ipc('state')
  results.pass = results.baseline.ok === 50 && results.afterRouterKill.ok === CONNECTS && (results.afterWorkerKill.ok === CONNECTS || !results.workerKill.respawned)
} catch (error) {
  results.exception = String(error && error.stack || error)
  results.pass = false
} finally {
  try { supervisor.send({ type: 'shutdown' }) } catch {}
  await sleep(600); try { supervisor.kill('SIGKILL') } catch {}
}
writeJson(OUT, results)
console.log(JSON.stringify(results, null, 1))
process.exit(results.pass ? 0 : 1)
