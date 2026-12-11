import { createServer } from 'node:http'

type Attach = (server: any, options?: any) => { clients: Set<any> }

/** Generic single-shard signaling worker used by the scale-out benchmarks.
 * Listens on 127.0.0.1:0, reports its port over IPC, exports CPU/RSS counters
 * over IPC (cpu-reset/cpu-report) and forwards room ownership events when
 * SIGNAL_SHARD is set (cluster router mode). */
export function runWorker(attachSignaling: Attach) {
  const shardIndex = process.env.SIGNAL_SHARD === undefined ? undefined : Number(process.env.SIGNAL_SHARD)
  const shardCount = process.env.SIGNAL_SHARD_COUNT === undefined ? 1 : Number(process.env.SIGNAL_SHARD_COUNT)
  const http = createServer()
  const options: Record<string, unknown> = {}
  if (shardIndex !== undefined) options.shard = { index: shardIndex, count: shardCount }
  let created = 0
  let closed = 0
  options.onRoomCreated = (code: string) => {
    created++
    process.send?.({ type: 'room-created', code, shard: shardIndex })
  }
  options.onRoomClosed = (code: string) => {
    closed++
    process.send?.({ type: 'room-closed', code, shard: shardIndex })
  }
  const wss = attachSignaling(http, options)

  let peakRss = 0
  const rssTimer = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()) }, 25)
  rssTimer.unref()
  let cpuBase = process.cpuUsage()
  let roomsCreatedAtReset = created
  let roomsClosedAtReset = closed

  const report = () => {
    const delta = process.cpuUsage(cpuBase)
    return {
      cpuMs: (delta.user + delta.system) / 1000,
      rssMb: process.memoryUsage.rss() / 1048576,
      peakRssMb: peakRss / 1048576,
      connections: wss.clients.size,
      rooms: (created - roomsCreatedAtReset) - (closed - roomsClosedAtReset),
    }
  }

  process.on('message', (message: any) => {
    if (!message || typeof message !== 'object') return
    if (message.type === 'cpu-reset') {
      cpuBase = process.cpuUsage()
      peakRss = 0
      roomsCreatedAtReset = created
      roomsClosedAtReset = closed
      process.send?.({ type: 'cpu-reset-ack', id: message.id })
    } else if (message.type === 'cpu-report') {
      process.send?.({ type: 'cpu', id: message.id, ...report(), gc: null })
    } else if (message.type === 'shutdown') {
      clearInterval(rssTimer)
      ;(http as any).closeAllConnections?.()
      http.close(() => setTimeout(() => process.exit(0), 20))
      setTimeout(() => process.exit(0), 500).unref()
    }
  })

  http.listen(0, '127.0.0.1', () => {
    const address = http.address()
    const port = address && typeof address === 'object' ? address.port : 0
    process.send?.({ type: 'worker-ready', port, shard: shardIndex })
    console.log('WORKER_READY ' + JSON.stringify({ port, shard: shardIndex }))
  })
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
  // Never outlive the supervisor: prevents orphaned workers when the cluster
  // process is killed (benchmark timeout/crash).
  process.on('disconnect', () => process.exit(0))
}
