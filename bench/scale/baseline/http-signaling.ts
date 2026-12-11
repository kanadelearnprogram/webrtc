import {
  readSignalRequest, ROOM_API, ROOM_TOKEN_HEADER, type Relay, type RoomMembership, type SignalInbox,
} from '../../../src/shared/protocol'

interface Statement {
  bind(...values: (string | number)[]): Statement
  first<Row>(): Promise<Row | null>
  all<Row>(): Promise<{ results: Row[] }>
  run(): Promise<{ meta: { changes: number } }>
}
export interface SignalDatabase {
  prepare(sql: string): Statement
}

const ROOM_TTL_MS = 10 * 60_000
const MAX_SIGNALS = 256
const MAX_JSON_BYTES = 128 * 1024
const TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
type RoomRow = { id: string; sender_hash: string; receiver_hash: string | null; closed: number }
type InboxRow = { receiver_hash: string | null; closed: number; seq: number | null; payload: string | null }

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function fail(code: string, status: number) {
  return json({ type: 'error', code }, status)
}

function randomCode() {
  const sample = new Uint32Array(1)
  do { crypto.getRandomValues(sample) } while (sample[0] >= 36 ** 6)
  return sample[0].toString(36).toUpperCase().padStart(6, '0')
}

async function tokenHash(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function readRelay(request: Request): Promise<Relay | undefined> {
  if (!request.body) return
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_JSON_BYTES) {
        void reader.cancel().catch(() => {})
        return
      }
      text += decoder.decode(value, { stream: true })
    }
    const signal = readSignalRequest(JSON.parse(text + decoder.decode()))
    if (signal && signal.type !== 'create' && signal.type !== 'join') return signal
  } catch {
    return
  } finally {
    reader.releaseLock()
  }
}

export async function handleHttpSignal(request: Request, db: SignalDatabase): Promise<Response> {
  const url = new URL(request.url)
  const post = request.method === 'POST'
  if (post && request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('invalid-message', 415)
  }

  const now = Date.now()
  if (url.pathname === ROOM_API && post) {
    await db.prepare(`DELETE FROM webrtc_rooms WHERE id IN (
      SELECT id FROM webrtc_rooms WHERE expires_at <= ? LIMIT 50
    )`).bind(now).run()
    const id = crypto.randomUUID()
    const token = crypto.randomUUID()
    const hash = await tokenHash(token)
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = randomCode()
      const result = await db.prepare(`INSERT INTO webrtc_rooms (id, code, sender_hash, expires_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING`).bind(id, code, hash, now + ROOM_TTL_MS).run()
      if (result.meta.changes === 1) return json({ code, token } satisfies RoomMembership, 201)
    }
    return fail('signaling-unavailable', 503)
  }

  const match = /^\/api\/webrtc\/rooms\/([A-Z0-9]{6})\/(join|signals|leave)$/.exec(url.pathname)
  if (!match) return fail('room-not-found', 404)
  const [, code, action] = match
  if (action === 'join' && post) {
    const token = crypto.randomUUID()
    const result = await db.prepare(`UPDATE webrtc_rooms SET receiver_hash = ?
      WHERE code = ? AND receiver_hash IS NULL AND closed = 0 AND expires_at > ?`)
      .bind(await tokenHash(token), code, now).run()
    if (result.meta.changes === 1) return json({ code, token } satisfies RoomMembership)
    const room = await db.prepare(`SELECT id FROM webrtc_rooms
      WHERE code = ? AND closed = 0 AND expires_at > ?`).bind(code, now).first<{ id: string }>()
    return room ? fail('room-full', 409) : fail('room-not-found', 404)
  }

  const token = request.headers.get(ROOM_TOKEN_HEADER)
  if (!token || !TOKEN.test(token)) return fail('unauthorized', 401)
  const hash = await tokenHash(token)

  if (action === 'signals' && request.method === 'GET') {
    const cursor = url.searchParams.get('after') ?? '0'
    const after = Number(cursor)
    const validCursor = /^\d+$/.test(cursor) && Number.isSafeInteger(after)
    // One round-trip: room authorization + inbox rows in a single statement. Recipient side is
    // derived in SQL from sender_hash, so no prior room SELECT is needed. Invalid cursors still
    // resolve the room first so the 404-vs-400 precedence of the original two-query path is kept.
    const { results } = await db.prepare(`SELECT r.receiver_hash, r.closed, s.seq, s.payload
      FROM webrtc_rooms r
      LEFT JOIN webrtc_signals s
        ON s.room_id = r.id
        AND s.recipient = CASE WHEN r.sender_hash = ? THEN 0 ELSE 1 END
        AND s.seq > ?
      WHERE r.code = ? AND r.expires_at > ? AND (r.sender_hash = ? OR r.receiver_hash = ?)
      ORDER BY s.seq LIMIT 32`)
      .bind(hash, validCursor ? after : 0, code, now, hash, hash).all<InboxRow>()
    if (results.length === 0) return fail('room-not-found', 404)
    if (!validCursor) return fail('invalid-message', 400)
    return json({
      paired: results[0].receiver_hash !== null,
      closed: results[0].closed === 1,
      messages: results.filter((row) => row.seq !== null)
        .map(({ seq, payload }) => ({ seq: seq as number, signal: JSON.parse(payload as string) as Relay })),
    } satisfies SignalInbox)
  }

  const room = await db.prepare(`SELECT id, sender_hash, receiver_hash, closed FROM webrtc_rooms
    WHERE code = ? AND expires_at > ? AND (sender_hash = ? OR receiver_hash = ?)`)
    .bind(code, now, hash, hash).first<RoomRow>()
  if (!room) return fail('room-not-found', 404)
  const side = room.sender_hash === hash ? 0 : 1
  if (action === 'leave' && post) {
    await db.prepare('UPDATE webrtc_rooms SET closed = 1 WHERE id = ?').bind(room.id).run()
    return json({})
  }
  if (action === 'signals' && post) {
    const signal = await readRelay(request)
    if (signal) {
      // Hot path (offer/answer/ICE relay): fold member authorization, role check, room state,
      // receiver presence, signal-cap and insert into one conditional statement.
      const inserted = await db.prepare(`INSERT INTO webrtc_signals (room_id, recipient, payload)
        SELECT r.id, CASE WHEN r.sender_hash = ? THEN 1 ELSE 0 END, ?
        FROM webrtc_rooms AS r
        WHERE r.code = ? AND r.expires_at > ? AND (r.sender_hash = ? OR r.receiver_hash = ?)
          AND r.closed = 0 AND r.receiver_hash IS NOT NULL
          AND (CASE WHEN ? = 'offer' THEN r.sender_hash = ?
                    WHEN ? = 'answer' THEN r.receiver_hash = ?
                    ELSE 1 END)
          AND (SELECT count(*) FROM webrtc_signals WHERE room_id = r.id) < ?`)
        .bind(hash, JSON.stringify(signal), code, Date.now(), hash, hash, signal.type, hash, signal.type, hash, MAX_SIGNALS)
        .run()
      if (inserted.meta.changes === 1) return json({})
    }
    // Slow/error path only: reproduce the exact baseline error precedence with one lookup.
    const fallback = await db.prepare(`SELECT id, sender_hash, receiver_hash, closed FROM webrtc_rooms
      WHERE code = ? AND expires_at > ? AND (sender_hash = ? OR receiver_hash = ?)`)
      .bind(code, Date.now(), hash, hash).first<RoomRow>()
    if (!fallback || fallback.closed === 1) return fail('room-not-found', 404)
    if (!fallback.receiver_hash) return fail('invalid-message', 400)
    const fallbackSide = fallback.sender_hash === hash ? 0 : 1
    if (!signal || (signal.type === 'offer' && fallbackSide !== 0) || (signal.type === 'answer' && fallbackSide !== 1)) {
      return fail('invalid-message', 400)
    }
    return fail('signaling-unavailable', 409)
  }
  return fail('invalid-message', 405)
}
