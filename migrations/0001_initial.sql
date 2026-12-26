-- Initial schema for Bloxd Player Directory.
-- Timestamps are ISO-8601 UTC strings.

CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  normalized_username TEXT NOT NULL,
  profile_url TEXT NOT NULL,
  profile_image TEXT,
  public_metadata TEXT,
  discovered_at TEXT NOT NULL,
  last_verified_at TEXT,
  last_updated_at TEXT,
  validity_status TEXT NOT NULL DEFAULT 'valid' CHECK (validity_status IN ('valid', 'stale', 'removed'))
);
CREATE INDEX IF NOT EXISTS idx_players_normalized_username ON players (normalized_username);
CREATE INDEX IF NOT EXISTS idx_players_discovered_at ON players (discovered_at, id);
CREATE INDEX IF NOT EXISTS idx_players_last_verified_at ON players (last_verified_at);

CREATE TABLE IF NOT EXISTS discovery_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lookup_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  matched_player_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lookup_events_created_at ON lookup_events (created_at);

CREATE TABLE IF NOT EXISTS scan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  range_start INTEGER,
  range_end INTEGER,
  processed INTEGER NOT NULL DEFAULT 0,
  valid INTEGER NOT NULL DEFAULT 0,
  invalid INTEGER NOT NULL DEFAULT 0,
  retry INTEGER NOT NULL DEFAULT 0,
  new_players INTEGER NOT NULL DEFAULT 0,
  retries_processed INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_scan_runs_started_at ON scan_runs (started_at);

CREATE TABLE IF NOT EXISTS retry_queue (
  player_id INTEGER PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retry_queue_next_attempt ON retry_queue (next_attempt_at);

CREATE TABLE IF NOT EXISTS player_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id INTEGER NOT NULL,
  activity_type TEXT NOT NULL,
  activity_data TEXT,
  observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_player_activity_player ON player_activity (player_id, observed_at);
