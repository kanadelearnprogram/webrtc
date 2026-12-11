import { createServer } from 'node:http'
import { attachSignaling } from '../../src/server/signaling'

const http = createServer()
attachSignaling(http)

let peakRss = 0
setInterval(() => {
  const rss = process.memoryUsage.rss()
  if (rss > peakRss) peakRss = rss
}, 250).unref()

type Sample = { t: number; cpu: { user: number; system: number } }
const samples: Sample[] = []
setInterval(() => {
  const c = process.cpuUsage()
  samples.push({ t: performance.now(), cpu: { user: c.user, system: c.system } })
}, 100).unref()

function reply(message: unknown) {
  try {
    process.send?.(message)
  } catch {}
}

process.on('message', (message: any) => {
  if (message?.type === 'mark') {
    const cpu = process.cpuUsage()
    samples.push({ t: performance.now(), cpu: { user: cpu.user, system: cpu.system } })
    reply({ type: 'mark', name: message.name, cpu: { user: cpu.user, system: cpu.system }, index: samples.length - 1, wall: performance.now(), pid: process.pid })
    return
  }
  if (message?.type === 'stats') {
    const cpu = process.cpuUsage()
    const memory = process.memoryUsage()
    reply({
      type: 'stats',
      samples,
      cpu: { user: cpu.user, system: cpu.system },
      wall: performance.now(),
      peakRss,
      rss: memory.rss,
      pid: process.pid,
      resourceUsage: process.resourceUsage(),
    })
  }
})

const address = () => {
  const a = http.address()
  if (a && typeof a === 'object') console.log('PORT ' + a.port)
}
if (process.env.BENCH_PORT) http.listen(Number(process.env.BENCH_PORT), '127.0.0.1', address)
else http.listen(0, '127.0.0.1', address)

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
