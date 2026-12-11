import { readFileSync, writeFileSync } from 'node:fs'

const file = process.argv[2]
const outPath = process.argv[3]
const profile = JSON.parse(readFileSync(file, 'utf8'))
const totalHits = profile.nodes.reduce((s, n) => s + (n.hitCount || 0), 0)
const rows = profile.nodes.filter((n) => n.hitCount > 0).map((n) => ({
  function: n.callFrame.functionName || '(anonymous)',
  url: n.callFrame.url || '(native/vm)',
  line: n.callFrame.lineNumber + 1,
  selfSamples: n.hitCount,
  selfPct: +((n.hitCount / totalHits) * 100).toFixed(2),
})).sort((a, b) => b.selfSamples - a.selfSamples)
const byUrl = new Map()
for (const row of rows) {
  const key = row.url === '(native/vm)' ? row.url : row.url.replace(/^.*\/(?=[^/]+$)/, '')
  byUrl.set(key, (byUrl.get(key) || 0) + row.selfSamples)
}
const result = {
  source: file, totalSamples: totalHits,
  topFunctions: rows.slice(0, 12),
  byScript: [...byUrl.entries()].map(([url, selfSamples]) => ({ url, selfSamples, selfPct: +((selfSamples / totalHits) * 100).toFixed(2) })).sort((a, b) => b.selfSamples - a.selfSamples),
}
if (outPath) writeFileSync(outPath, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
