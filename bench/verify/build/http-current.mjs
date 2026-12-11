// src/shared/protocol.ts
var BLOCK_BYTES = 64 * 1024;
var TAG_BYTES = 16;
var MAX_BLOCKS = 2 ** 32;
var WINDOW_BLOCKS = 8;
var LOW_WATERMARK = 256 * 1024;
var HIGH_WATERMARK = WINDOW_BLOCKS * (BLOCK_BYTES + TAG_BYTES);
var ROOM_CODE = /^[A-Z0-9]{6}$/;
var ROOM_API = "/api/webrtc/rooms";
var ROOM_TOKEN_HEADER = "x-webrtc-room-token";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readSignalRequest(value) {
  if (!isRecord(value)) return;
  switch (value.type) {
    case "create":
      return { type: "create" };
    case "join":
      if (typeof value.code === "string" && ROOM_CODE.test(value.code)) return { type: "join", code: value.code };
      break;
    case "offer":
    case "answer":
      if (typeof value.sdp === "string" && value.sdp.length > 0 && value.sdp.length <= 64 * 1024) {
        return { type: value.type, sdp: value.sdp };
      }
      break;
    case "ice-candidate": {
      if (!isRecord(value.candidate)) break;
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value.candidate;
      if (typeof candidate === "string" && candidate.length <= 4096 && (sdpMid == null || typeof sdpMid === "string" && sdpMid.length <= 256) && (sdpMLineIndex == null || typeof sdpMLineIndex === "number" && Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535) && (usernameFragment == null || typeof usernameFragment === "string" && usernameFragment.length <= 256)) {
        return { type: "ice-candidate", candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } };
      }
      break;
    }
  }
}

// src/server/http-signaling.ts
var ROOM_TTL_MS = 10 * 6e4;
var MAX_SIGNALS = 256;
var MAX_JSON_BYTES = 128 * 1024;
var TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
function fail(code, status) {
  return json({ type: "error", code }, status);
}
function randomCode() {
  const sample = new Uint32Array(1);
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= 36 ** 6);
  return sample[0].toString(36).toUpperCase().padStart(6, "0");
}
async function tokenHash(token) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function readRelay(request) {
  if (!request.body) return;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_JSON_BYTES) {
        void reader.cancel().catch(() => {
        });
        return;
      }
      text += decoder.decode(value, { stream: true });
    }
    const signal = readSignalRequest(JSON.parse(text + decoder.decode()));
    if (signal && signal.type !== "create" && signal.type !== "join") return signal;
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}
async function handleHttpSignal(request, db) {
  const url = new URL(request.url);
  const post = request.method === "POST";
  if (post && request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail("invalid-message", 415);
  }
  const now = Date.now();
  if (url.pathname === ROOM_API && post) {
    await db.prepare(`DELETE FROM webrtc_rooms WHERE id IN (
      SELECT id FROM webrtc_rooms WHERE expires_at <= ? LIMIT 50
    )`).bind(now).run();
    const id = crypto.randomUUID();
    const token2 = crypto.randomUUID();
    const hash2 = await tokenHash(token2);
    for (let attempt = 0; attempt < 8; attempt++) {
      const code2 = randomCode();
      const result = await db.prepare(`INSERT INTO webrtc_rooms (id, code, sender_hash, expires_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING`).bind(id, code2, hash2, now + ROOM_TTL_MS).run();
      if (result.meta.changes === 1) return json({ code: code2, token: token2 }, 201);
    }
    return fail("signaling-unavailable", 503);
  }
  const match = /^\/api\/webrtc\/rooms\/([A-Z0-9]{6})\/(join|signals|leave)$/.exec(url.pathname);
  if (!match) return fail("room-not-found", 404);
  const [, code, action] = match;
  if (action === "join" && post) {
    const token2 = crypto.randomUUID();
    const result = await db.prepare(`UPDATE webrtc_rooms SET receiver_hash = ?
      WHERE code = ? AND receiver_hash IS NULL AND closed = 0 AND expires_at > ?`).bind(await tokenHash(token2), code, now).run();
    if (result.meta.changes === 1) return json({ code, token: token2 });
    const room2 = await db.prepare(`SELECT id FROM webrtc_rooms
      WHERE code = ? AND closed = 0 AND expires_at > ?`).bind(code, now).first();
    return room2 ? fail("room-full", 409) : fail("room-not-found", 404);
  }
  const token = request.headers.get(ROOM_TOKEN_HEADER);
  if (!token || !TOKEN.test(token)) return fail("unauthorized", 401);
  const hash = await tokenHash(token);
  if (action === "signals" && request.method === "GET") {
    const cursor = url.searchParams.get("after") ?? "0";
    const after = Number(cursor);
    const validCursor = /^\d+$/.test(cursor) && Number.isSafeInteger(after);
    const { results } = await db.prepare(`SELECT r.receiver_hash, r.closed, s.seq, s.payload
      FROM webrtc_rooms r
      LEFT JOIN webrtc_signals s
        ON s.room_id = r.id
        AND s.recipient = CASE WHEN r.sender_hash = ? THEN 0 ELSE 1 END
        AND s.seq > ?
      WHERE r.code = ? AND r.expires_at > ? AND (r.sender_hash = ? OR r.receiver_hash = ?)
      ORDER BY s.seq LIMIT 32`).bind(hash, validCursor ? after : 0, code, now, hash, hash).all();
    if (results.length === 0) return fail("room-not-found", 404);
    if (!validCursor) return fail("invalid-message", 400);
    return json({
      paired: results[0].receiver_hash !== null,
      closed: results[0].closed === 1,
      messages: results.filter((row) => row.seq !== null).map(({ seq, payload }) => ({ seq, signal: JSON.parse(payload) }))
    });
  }
  const room = await db.prepare(`SELECT id, sender_hash, receiver_hash, closed FROM webrtc_rooms
    WHERE code = ? AND expires_at > ? AND (sender_hash = ? OR receiver_hash = ?)`).bind(code, now, hash, hash).first();
  if (!room) return fail("room-not-found", 404);
  const side = room.sender_hash === hash ? 0 : 1;
  if (action === "leave" && post) {
    await db.prepare("UPDATE webrtc_rooms SET closed = 1 WHERE id = ?").bind(room.id).run();
    return json({});
  }
  if (action === "signals" && post) {
    const signal = await readRelay(request);
    if (signal) {
      const inserted = await db.prepare(`INSERT INTO webrtc_signals (room_id, recipient, payload)
        SELECT r.id, CASE WHEN r.sender_hash = ? THEN 1 ELSE 0 END, ?
        FROM webrtc_rooms AS r
        WHERE r.code = ? AND r.expires_at > ? AND (r.sender_hash = ? OR r.receiver_hash = ?)
          AND r.closed = 0 AND r.receiver_hash IS NOT NULL
          AND (CASE WHEN ? = 'offer' THEN r.sender_hash = ?
                    WHEN ? = 'answer' THEN r.receiver_hash = ?
                    ELSE 1 END)
          AND (SELECT count(*) FROM webrtc_signals WHERE room_id = r.id) < ?`).bind(hash, JSON.stringify(signal), code, Date.now(), hash, hash, signal.type, hash, signal.type, hash, MAX_SIGNALS).run();
      if (inserted.meta.changes === 1) return json({});
    }
    const fallback = await db.prepare(`SELECT id, sender_hash, receiver_hash, closed FROM webrtc_rooms
      WHERE code = ? AND expires_at > ? AND (sender_hash = ? OR receiver_hash = ?)`).bind(code, Date.now(), hash, hash).first();
    if (!fallback || fallback.closed === 1) return fail("room-not-found", 404);
    if (!fallback.receiver_hash) return fail("invalid-message", 400);
    const fallbackSide = fallback.sender_hash === hash ? 0 : 1;
    if (!signal || signal.type === "offer" && fallbackSide !== 0 || signal.type === "answer" && fallbackSide !== 1) {
      return fail("invalid-message", 400);
    }
    return fail("signaling-unavailable", 409);
  }
  return fail("invalid-message", 405);
}
export {
  handleHttpSignal
};
