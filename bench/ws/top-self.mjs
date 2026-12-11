import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.argv[2]
const files = readdirSync(dir).filter((f) => f.endsWith('.cpuprofile'))
if (!files.length) { console.error('no cpuprofile in ' + dir); process.exit(1) }
const profile = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
const byId = new Map(profile.nodes.map((n) => [n.id, n]))
const counts = new Map()
for (const id of profile.samples) counts.set(id, (counts.get(id) || 0) + 1)
const total = profile.samples.length
const rows = []
for (const [id, hits] of counts) {
  const node = byId.get(id)
  if (!node) continue
  const cf = node.callFrame || {}
  rows.push({ hits, pct: (hits / total) * 100, name: cf.functionName || '(anonymous)', url: (cf.url || '').replace(/^file:\/\//, '').split('/').slice(-2).join('/'), line: cf.lineNumber })
}
rows.sort((a, b) => b.hits - a.hits)
const dur = (profile.endTime - profile.startTime) / 1000
console.log('profile=' + files[0] + ' samples=' + total + ' duration=' + dur.toFixed(0) + 'ms')
console.log('TOP SELF-TIME FUNCTIONS');
for (const row of rows.slice(0, 15)) console.log((row.pct.toFixed(1) + '%').padStart(6) + '  ' + row.name + '  ' + row.url + ':' + row.line)
const g = new Map()
for (const row of rows) { const key = row.name; g.set(key, (g.get(key) || 0) + row.hits) }
console.log('GROUPED');
for (const [name, hits] of [...g].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(((hits / total) * 100).toFixed(1).padStart(6) + '%  ' + name)
