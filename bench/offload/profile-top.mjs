// Parse a V8 .cpuprofile and print top self-time functions (percent of total samples).
import { readFileSync } from 'node:fs'
const file = process.argv[2]
const profile = JSON.parse(readFileSync(file, 'utf8'))
const byId = new Map(profile.nodes.map((node) => [node.id, node]))
const samples = profile.samples ?? []
const counts = new Map()
for (const id of samples) counts.set(id, (counts.get(id) ?? 0) + 1)
const total = samples.length || 1
const rows = [...counts.entries()]
  .map(([id, count]) => {
    const node = byId.get(id) ?? {}
    const frame = node.callFrame ?? {}
    return { count, share: count / total, name: frame.functionName || '(anonymous)', url: frame.url || '', line: frame.lineNumber }
  })
  .sort((a, b) => b.count - a.count)
  .slice(0, 15)
const label = (row) => {
  const url = row.url ? row.url.replace(/^.*\/(bench|src|dist)\//, '$1/').replace(/^.*node_modules\//, 'node_modules/') : ''
  return (row.name === '(anonymous)' ? '(anon)' : row.name) + (url ? ' @ ' + url + (row.line >= 0 ? ':' + (row.line + 1) : '') : '')
}
console.log('samples: ' + total)
for (const row of rows) console.log((row.share * 100).toFixed(2).padStart(6) + '%  ' + label(row))
