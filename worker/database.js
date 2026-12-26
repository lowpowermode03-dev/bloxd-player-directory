// All D1 access lives here. Every statement uses bound parameters.

import { config, nowIso } from './utils.js';

let initialized = false;

// Creates default scanner state rows once per isolate. INSERT OR IGNORE means
// existing progress is never reset by a deployment.
export async function ensureReady(env) {
  if (initialized) return;
  const cfg = config(env);
  const t = nowIso();
  const defaults = [
    ['scan_cursor', String(cfg.startId)],
    ['queue_end', String(cfg.startId)],
    ['scan_lock', '0'],
    ['github_dirty', '0'],
    ['github_status', 'not_synced'],
    ['last_manual_scan_at', '0'],
  ];
  await env.DB.batch(
    defaults.map(([key, value]) =>
      env.DB.prepare('INSERT OR IGNORE INTO discovery_state (key, value, updated_at) VALUES (?, ?, ?)').bind(key, value, t),
    ),
  );
  initialized = true;
}

export async function getStates(env, keys) {
  const placeholders = keys.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT key, value FROM discovery_state WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all();
  const map = {};
  for (const row of results) map[row.key] = row.value;
  return map;
}

export async function getState(env, key) {
  const row = await env.DB.prepare('SELECT value FROM discovery_state WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export function setStateStatement(env, key, value) {
  return env.DB.prepare(
    `INSERT INTO discovery_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, String(value), nowIso());
}

export async function setState(env, key, value) {
  await setStateStatement(env, key, value).run();
}

// Atomic lock: succeeds only if no unexpired lock is held. Prevents overlapping scans.
export async function acquireLock(env, ttlMs) {
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE discovery_state SET value = ?, updated_at = ?
     WHERE key = 'scan_lock' AND CAST(value AS INTEGER) < ?`,
  )
    .bind(String(now + ttlMs), nowIso(), now)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function releaseLock(env) {
  await setState(env, 'scan_lock', '0');
}

// Simple per-minute global budget for expensive live upstream calls.
export async function consumeBudget(env, name, perMinute) {
  const key = `budget_${name}`;
  const minute = Math.floor(Date.now() / 60_000);
  const current = (await getState(env, key)) || '0:0';
  let [storedMinute, count] = current.split(':').map(Number);
  if (storedMinute !== minute) {
    storedMinute = minute;
    count = 0;
  }
  if (count >= perMinute) return false;
  await setState(env, key, `${storedMinute}:${count + 1}`);
  return true;
}

// ----- players -----

export function toPlayer(row) {
  let metadata = null;
  if (row.public_metadata) {
    try {
      metadata = JSON.parse(row.public_metadata);
    } catch {
      metadata = null;
    }
  }
  return {
    id: row.id,
    username: row.username,
    profile_url: row.profile_url,
    profile_image: row.profile_image ?? null,
    public_metadata: metadata,
    discovered_at: row.discovered_at,
    last_verified_at: row.last_verified_at ?? null,
    last_updated_at: row.last_updated_at ?? null,
    validity_status: row.validity_status,
  };
}

const PLAYER_COLUMNS =
  'id, username, normalized_username, profile_url, profile_image, public_metadata, discovered_at, last_verified_at, last_updated_at, validity_status';

export async function countPlayers(env) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM players').first();
  return row?.n ?? 0;
}

export async function getPlayerById(env, id) {
  const row = await env.DB.prepare(`SELECT ${PLAYER_COLUMNS} FROM players WHERE id = ?`).bind(id).first();
  return row ? toPlayer(row) : null;
}

export async function getPlayersByNormalizedUsername(env, normalized, limit = 5) {
  const { results } = await env.DB.prepare(
    `SELECT ${PLAYER_COLUMNS} FROM players WHERE normalized_username = ? ORDER BY id LIMIT ?`,
  )
    .bind(normalized, limit)
    .all();
  return results.map(toPlayer);
}

export async function searchPlayers(env, { normalized, contains, prefix, numericId, limit, offset }) {
  const where =
    numericId !== null
      ? `(normalized_username LIKE ? ESCAPE '\\' OR id = ?)`
      : `normalized_username LIKE ? ESCAPE '\\'`;
  const whereBinds = numericId !== null ? [contains, numericId] : [contains];
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM players WHERE ${where}`)
    .bind(...whereBinds)
    .first();
  const { results } = await env.DB.prepare(
    `SELECT ${PLAYER_COLUMNS} FROM players WHERE ${where}
     ORDER BY CASE WHEN normalized_username = ? THEN 0
                   WHEN normalized_username LIKE ? ESCAPE '\\' THEN 1
                   ELSE 2 END,
              LENGTH(username), normalized_username, id
     LIMIT ? OFFSET ?`,
  )
    .bind(...whereBinds, normalized, prefix, limit, offset)
    .all();
  return { total: countRow?.n ?? 0, rows: results.map(toPlayer) };
}

export async function listPlayers(env, { sort, limit, offset }) {
  const order =
    sort === 'name'
      ? 'normalized_username, id'
      : sort === 'id'
        ? 'id'
        : 'discovered_at DESC, id DESC';
  const { results } = await env.DB.prepare(`SELECT ${PLAYER_COLUMNS} FROM players ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(limit, offset)
    .all();
  return results.map(toPlayer);
}

export async function logLookup(env, query, matchedId) {
  await env.DB.prepare('INSERT INTO lookup_events (query, matched_player_id, created_at) VALUES (?, ?, ?)')
    .bind(String(query).slice(0, 80), matchedId ?? null, nowIso())
    .run();
}

// ----- activity -----

export async function listActivity(env, playerId, limit = 50) {
  const { results } = await env.DB.prepare(
    `SELECT id, activity_type, activity_data, observed_at FROM player_activity
     WHERE player_id = ? ORDER BY observed_at DESC, id DESC LIMIT ?`,
  )
    .bind(playerId, limit)
    .all();
  return results.map((row) => {
    let data = null;
    try {
      data = row.activity_data ? JSON.parse(row.activity_data) : null;
    } catch {
      data = null;
    }
    return { id: row.id, type: row.activity_type, data, observed_at: row.observed_at };
  });
}

// ----- retry queue -----

export async function retryStats(env) {
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN next_attempt_at <= ? THEN 1 ELSE 0 END) AS due FROM retry_queue`,
  )
    .bind(now)
    .first();
  return { count: row?.total ?? 0, due_now: row?.due ?? 0 };
}

export async function dueRetryIds(env, limit) {
  const { results } = await env.DB.prepare(
    'SELECT player_id FROM retry_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?',
  )
    .bind(nowIso(), limit)
    .all();
  return results.map((row) => row.player_id);
}

// ----- scan runs -----

export async function createRun(env, source) {
  const res = await env.DB.prepare(
    "INSERT INTO scan_runs (started_at, source, status) VALUES (?, ?, 'running')",
  )
    .bind(nowIso(), source)
    .run();
  return res.meta?.last_row_id;
}

export function updateRunStatement(env, runId, f) {
  return env.DB.prepare(
    `UPDATE scan_runs SET finished_at = ?, range_start = ?, range_end = ?, processed = ?, valid = ?, invalid = ?,
       retry = ?, new_players = ?, retries_processed = ?, duration_ms = ?, status = ?, error_message = ?
     WHERE id = ?`,
  ).bind(
    f.finished_at ?? nowIso(),
    f.range_start ?? null,
    f.range_end ?? null,
    f.processed ?? 0,
    f.valid ?? 0,
    f.invalid ?? 0,
    f.retry ?? 0,
    f.new_players ?? 0,
    f.retries_processed ?? 0,
    f.duration_ms ?? null,
    f.status,
    f.error_message ?? null,
    runId,
  );
}

export function toRun(row) {
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    started_at: row.started_at,
    finished_at: row.finished_at ?? null,
    duration_ms: row.duration_ms ?? null,
    range_start: row.range_start ?? null,
    range_end: row.range_end ?? null,
    processed: row.processed,
    valid: row.valid,
    invalid: row.invalid,
    retry: row.retry,
    new_players: row.new_players,
    retries_processed: row.retries_processed,
    error_message: row.error_message ?? null,
  };
}

export async function listRuns(env, limit) {
  const { results } = await env.DB.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT ?').bind(limit).all();
  return results.map(toRun);
}

export async function scanTotals(env) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS runs, COALESCE(SUM(processed),0) AS processed, COALESCE(SUM(valid),0) AS valid,
            COALESCE(SUM(invalid),0) AS invalid, COALESCE(SUM(retry),0) AS retry,
            COALESCE(SUM(new_players),0) AS new_players
     FROM scan_runs WHERE status = 'completed'`,
  ).first();
  return row;
}

export async function dailyStats(env, days) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT substr(started_at, 1, 10) AS day, COUNT(*) AS runs, SUM(processed) AS processed, SUM(valid) AS valid,
            SUM(invalid) AS invalid, SUM(retry) AS retry, SUM(new_players) AS new_players
     FROM scan_runs WHERE status = 'completed' AND started_at >= ?
     GROUP BY day ORDER BY day DESC`,
  )
    .bind(since)
    .all();
  return results;
}

// ----- github -----

export async function githubState(env) {
  const states = await getStates(env, [
    'github_status',
    'github_dirty',
    'github_last_success_at',
    'github_last_error',
    'github_last_commit',
    'github_last_attempt_at',
  ]);
  return {
    configured: Boolean(env.GITHUB_TOKEN),
    status: states.github_status || 'not_synced',
    pending_changes: states.github_dirty === '1',
    last_successful_sync_at: states.github_last_success_at || null,
    last_attempt_at: states.github_last_attempt_at || null,
    last_error: states.github_last_error || null,
    last_commit_sha: states.github_last_commit || null,
  };
}

