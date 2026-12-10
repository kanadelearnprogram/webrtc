import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

const MIGRATION = new URL('../../../../drizzle/0000_web_rtc_rooms.sql', import.meta.url)
const norm = (sql) => sql.replace(/\s+/g, ' ').trim().slice(0, 100)

export function createDb({ modelLatencyMs = 0 } = {}) {
  const db = new DatabaseSync(':memory:')
  for (const part of readFileSync(MIGRATION, 'utf8').split('--> statement-breakpoint')) {
    if (part.trim()) db.exec(part)
  }
  const stats = { executes: 0, roundTrips: 0, execMs: 0, roundTripMs: 0, prepareMs: 0, bySql: new Map() }
  const resetStats = () => { stats.executes = 0; stats.roundTrips = 0; stats.execMs = 0; stats.roundTripMs = 0; stats.prepareMs = 0; stats.bySql = new Map() }
  const record = (sql, execMs, rtMs) => {
    stats.executes++; stats.roundTrips++; stats.execMs += execMs; stats.roundTripMs += rtMs
    const key = norm(sql); const e = stats.bySql.get(key) || { count: 0, execMs: 0, rtMs: 0 }
    e.count++; e.execMs += execMs; e.rtMs += rtMs; stats.bySql.set(key, e)
  }
  const timed = async (sql, fn) => {
    const t0 = performance.now()
    if (modelLatencyMs) await sleep(modelLatencyMs)
    const t1 = performance.now()
    const value = fn()
    const t2 = performance.now()
    record(sql, t2 - t1, t2 - t0)
    return value
  }
  const prepare = (sql) => {
    const stmt = db.prepare(sql)
    const bound = (values) => ({
      bind: (...more) => bound(values.concat(more)),
      first: () => timed(sql, () => stmt.get(...values)),
      all: () => timed(sql, () => ({ results: stmt.all(...values) })),
      run: () => timed(sql, () => { const r = stmt.run(...values); return { meta: { changes: Number(r.changes) } } }),
    })
    return bound([])
  }
  const statsSnapshot = () => ({
    executes: stats.executes,
    roundTrips: stats.roundTrips,
    execMs: +stats.execMs.toFixed(3),
    roundTripMs: +stats.roundTripMs.toFixed(3),
    bySql: [...stats.bySql.entries()].map(([sql, e]) => ({ sql, count: e.count, execMs: +e.execMs.toFixed(3), rtMs: +e.rtMs.toFixed(3) })).sort((a, b) => b.count - a.count),
  })
  return { prepare, statsSnapshot, resetStats, raw: db }
}
