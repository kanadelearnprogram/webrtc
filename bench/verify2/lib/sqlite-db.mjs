
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
export function createDb(file = ':memory:') {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON')
  const schema = readFileSync(new URL('../baseline/0000_web_rtc_rooms.sql', import.meta.url), 'utf8')
  for (const part of schema.split('--> statement-breakpoint')) {
    const sql = part.trim()
    if (sql) db.exec(sql)
  }
  return {
    raw: db,
    prepare(sql) {
      const st = db.prepare(sql)
      let bound = []
      const api = {
        bind(...values) { bound = values; return api },
        async first() { const row = st.get(...bound); bound = []; return row === undefined ? null : row },
        async all() { const rows = st.all(...bound); bound = []; return { results: rows } },
        async run() { const r = st.run(...bound); bound = []; return { meta: { changes: Number(r.changes) } } },
      }
      return api
    },
  }
}
