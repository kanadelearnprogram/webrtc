CREATE TABLE webrtc_rooms (
  id TEXT PRIMARY KEY NOT NULL,
  code TEXT NOT NULL UNIQUE,
  sender_hash TEXT NOT NULL,
  receiver_hash TEXT,
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX webrtc_rooms_expiry ON webrtc_rooms(expires_at);
--> statement-breakpoint
CREATE TABLE webrtc_signals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES webrtc_rooms(id) ON DELETE CASCADE,
  recipient INTEGER NOT NULL CHECK (recipient IN (0, 1)),
  payload TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX webrtc_signals_inbox ON webrtc_signals(room_id, recipient, seq);
