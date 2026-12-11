CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  host_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rounds (
  room_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  expected INTEGER NOT NULL,
  max_chars INTEGER NOT NULL,
  auto_reveal INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'collecting',
  created_at INTEGER NOT NULL,
  revealed_at INTEGER,
  PRIMARY KEY (room_id, round_no)
);

CREATE TABLE IF NOT EXISTS submissions (
  room_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  participant_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, round_no, participant_hash)
);

CREATE TABLE IF NOT EXISTS admin_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rooms_expires ON rooms(expires_at);
CREATE INDEX IF NOT EXISTS idx_submissions_room_round ON submissions(room_id, round_no);
