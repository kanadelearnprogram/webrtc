
// Parse a V8 .cpuprofile: top functions by self time.
import { readFileSync, readdirSync } from 'node:fs'
const dir = process.argv[2]
const files = readdirSync(dir).filter((f) => f.endsWith('.cpuprofile'))
if (files.length === 0) { console.error('no cpuprofile in ' + dir); process.exit(2) }
const file = dir + '/' + files.sort().pop()
const profile = JSON.parse(readFileSync(file, 'utf8'))
const nodes = new Map(profile.nodes.map((n) => [n.id, n]))
const self = new Map()
for (let i = 0; i < profile.samples.length; i++) {
  const node = nodes.get(profile.samples[i])
  const dt = profile.timeDeltas[i] || 0
  if (!node) continue
  const cf = node.callFrame
  const key = (cf.functionName || '(anonymous)') + ' @ ' + (cf.url || '').replace(/^file:\/\/\//, '') + ':' + cf.lineNumber
  self.set(key, (self.get(key) || 0) + dt)
}
const total = [...self.values()].reduce((a, b) => a + b, 0)
const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
const rows = top.map(([k, v]) => ({ function: k, selfMs: +(v / 1000).toFixed(1), pct: +((v / total) * 100).toFixed(1) }))
console.log(JSON.stringify({ profile: file, totalMs: +(total / 1000).toFixed(1), top: rows }, null, 1))
