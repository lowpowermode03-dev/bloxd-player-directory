// Scan orchestration: immediate scans, scheduled scans, retries, persistence.

import { config, runPool, nowIso, log, errMessage, redact, backoffMs, PUBLIC_PROFILE_BASE } from './utils.js';
import {
  acquireLock,
  releaseLock,
  getState,
  setState,
  setStateStatement,
  createRun,
  updateRunStatement,
  dueRetryIds,
  retryStats,
} from './database.js';
import { inspectPlayer } from './inspector.js';
import { loadFrontier, enqueue, sliceFrontier } from './discovery.js';
import { syncIndex } from './github.js';

const CHUNK_QUERY = 80;
const CHUNK_BATCH = 50;

async function queryIn(env, prefix, ids, suffix = '') {
  const rows = [];
  for (let i = 0; i < ids.length; i += CHUNK_QUERY) {
    const chunk = ids.slice(i, i + CHUNK_QUERY);
    const placeholders = chunk.map(() => '?').join(',');
    const { results } = await env.DB.prepare(`${prefix} (${placeholders}) ${suffix}`).bind(...chunk).all();
    rows.push(...results);
  }
  return rows;
}

// Writes inspection results atomically (per chunk) and returns summary counts.
// Only VALID results create or modify player rows. INVALID results write nothing
// except clearing any stale retry entry. RETRY results go to retry_queue.
export async function persistResults(env, results, { cursorTo = null } = {}) {
  const cfg = config(env);
  const now = nowIso();
  const ids = [...new Set(results.map((r) => r.id))];

  const existingPlayers = new Map(
    (await queryIn(env, 'SELECT id, username FROM players WHERE id IN', ids)).map((r) => [r.id, r.username]),
  );
  const existingRetry = new Map(
    (await queryIn(env, 'SELECT player_id AS id, attempts FROM retry_queue WHERE player_id IN', ids)).map((r) => [
      r.id,
      r.attempts,
    ]),
  );

  const statements = [];
  const counts = { valid: 0, invalid: 0, retry: 0 };
  const newPlayers = [];
  let usernameChanged = 0;

  for (const r of results) {
    if (r.status === 'valid') {
      counts.valid++;
      const previous = existingPlayers.get(r.id);
      if (previous === undefined) newPlayers.push({ id: r.id, username: r.username });
      else if (previous !== r.username) usernameChanged++;
      statements.push(upsertPlayerStatement(env, r, now));
      if (r.lastSeenAt) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO player_activity (player_id, activity_type, activity_data, observed_at)
             SELECT ?, 'last_seen', ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM player_activity WHERE player_id = ? AND activity_type = 'last_seen' AND observed_at = ?)`,
          ).bind(
            r.id,
            JSON.stringify({ source: 'profile_page' }),
            r.lastSeenAt,
            r.id,
            r.lastSeenAt,
          ),
        );
      }
    } else if (r.status === 'invalid') {
      counts.invalid++;
    } else {
      counts.retry++;
      const attempts = (existingRetry.get(r.id) ?? 0) + 1;
      const nextAt = new Date(Date.now() + backoffMs(attempts, cfg)).toISOString();
      statements.push(
        env.DB.prepare(
          `INSERT INTO retry_queue (player_id, attempts, last_error, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (player_id) DO UPDATE SET attempts = excluded.attempts,
             last_error = excluded.last_error, next_attempt_at = excluded.next_attempt_at`,
        ).bind(r.id, attempts, String(r.error || 'unknown').slice(0, 300), nextAt, now),
      );
    }
    if (r.status !== 'retry' && existingRetry.has(r.id)) {
      statements.push(env.DB.prepare('DELETE FROM retry_queue WHERE player_id = ?').bind(r.id));
    }
  }

  if (cursorTo !== null) statements.push(setStateStatement(env, 'scan_cursor', cursorTo));
  if (newPlayers.length || usernameChanged) statements.push(setStateStatement(env, 'github_dirty', '1'));

  for (let i = 0; i < statements.length; i += CHUNK_BATCH) {
    await env.DB.batch(statements.slice(i, i + CHUNK_BATCH));
  }

  return { counts, newPlayers, usernameChanged };
}

function upsertPlayerStatement(env, r, now) {
  return env.DB.prepare(
    `INSERT INTO players (id, username, normalized_username, profile_url, profile_image, public_metadata,
                          discovered_at, last_verified_at, last_updated_at, validity_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid')
     ON CONFLICT (id) DO UPDATE SET
       last_updated_at = CASE WHEN players.username <> excluded.username
                               OR IFNULL(players.public_metadata, '') <> IFNULL(excluded.public_metadata, '')
                               OR IFNULL(players.profile_image, '') <> IFNULL(excluded.profile_image, '')
                            THEN excluded.last_updated_at ELSE players.last_updated_at END,
       username = excluded.username,
       normalized_username = excluded.normalized_username,
       profile_url = excluded.profile_url,
       profile_image = COALESCE(excluded.profile_image, players.profile_image),
       public_metadata = excluded.public_metadata,
       last_verified_at = excluded.last_verified_at,
       validity_status = 'valid'`,
  ).bind(
    r.id,
    r.username,
    r.username.normalize('NFKC').trim().toLowerCase(),
    r.profileUrl || `${PUBLIC_PROFILE_BASE}/player/${r.id}/${encodeURIComponent(r.username)}`,
    r.imageUrl ?? null,
    buildMetadata(r),
    now,
    now,
    now,
  );
}

function buildMetadata(r) {
  const meta = {};
  if (r.displayName) meta.display_name = r.displayName;
  if (r.description) meta.description = r.description;
  return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

async function dueRetries(env, limit) {
  return dueRetryIds(env, limit);
}

// One scan pass: new contiguous IDs from the frontier plus due retries.
export async function runScan(env, { source, newCount, retryCount }) {
  const cfg = config(env);
  const started = Date.now();
  const runId = await createRun(env, source);
  try {
    const frontier = await loadFrontier(env);
    const ids = sliceFrontier(frontier, newCount, cfg);
    const newResults = await runPool(ids, cfg.concurrency, (id) => inspectPlayer(env, id));

    const due = retryCount > 0 ? await dueRetries(env, retryCount) : [];
    const retryResults = await runPool(due, cfg.concurrency, (id) => inspectPlayer(env, id));

    const cursorTo = ids.length ? ids[ids.length - 1] + 1 : null;
    const persisted = await persistResults(env, [...newResults, ...retryResults], { cursorTo });

    const counts = persisted.counts;
    const after = await loadFrontier(env);
    const retryState = await retryStats(env);
    const summary = {
      run_id: runId,
      source,
      status: 'completed',
      started_at: new Date(started).toISOString(),
      finished_at: nowIso(),
      duration_ms: Date.now() - started,
      range: ids.length ? { start: ids[0], end: ids[ids.length - 1] } : null,
      processed: newResults.length + retryResults.length,
      new_ids_checked: newResults.length,
      retries_processed: retryResults.length,
      valid: counts.valid,
      invalid: counts.invalid,
      retry: counts.retry,
      new_players: persisted.newPlayers.length,
      new_players_list: persisted.newPlayers.slice(0, 50),
      scanner_position: after.cursor,
      remaining_queue: Math.max(0, after.queueEnd - after.cursor),
      retry_queue_size: retryState.count,
      exhausted: after.cursor > cfg.maxId,
    };

    await updateRunStatement(env, runId, {
      range_start: summary.range?.start,
      range_end: summary.range?.end,
      processed: summary.processed,
      valid: summary.valid,
      invalid: summary.invalid,
      retry: summary.retry,
      new_players: summary.new_players,
      retries_processed: summary.retries_processed,
      duration_ms: summary.duration_ms,
      status: 'completed',
      finished_at: summary.finished_at,
    }).run();
    return summary;
  } catch (error) {
    const message = redact(errMessage(error), env);
    await updateRunStatement(env, runId, {
      status: 'failed',
      duration_ms: Date.now() - started,
      error_message: message,
    }).run();
    throw error;
  }
}

// Manual scan triggered by the website. Queues N IDs and immediately scans a batch.
export async function manualScan(env) {
  const cfg = config(env);
  if (!(await acquireLock(env, cfg.lockTtlMs))) {
    return { ok: false, code: 'scan_in_progress', message: 'A scan is already running. Wait for it to finish.' };
  }
  try {
    const last = Number((await getState(env, 'last_manual_scan_at')) || 0);
    const waitMs = cfg.manualCooldownMs - (Date.now() - last);
    if (waitMs > 0) {
      return {
        ok: false,
        code: 'cooldown',
        message: 'Please wait before starting another scan.',
        retry_after_seconds: Math.ceil(waitMs / 1000),
      };
    }
    await setState(env, 'last_manual_scan_at', String(Date.now()));
    const queued = await enqueue(env, cfg, cfg.immediateQueue);
    const summary = await runScan(env, { source: 'manual', newCount: cfg.immediateBatch, retryCount: 0 });
    return { ok: true, summary: { ...summary, queued_added: queued.added, queue_capped: queued.capped } };
  } finally {
    await releaseLock(env);
  }
}

// Scheduled background scan (*/30 * * * *).
export async function runScheduled(env) {
  const cfg = config(env);
  if (!(await acquireLock(env, cfg.lockTtlMs))) {
    log('warn', 'scheduled_scan_skipped', { reason: 'lock_held' });
    return { status: 'skipped', reason: 'lock_held' };
  }
  let summary;
  try {
    const frontier = await loadFrontier(env);
    const pending = frontier.queueEnd - frontier.cursor;
    if (pending < cfg.cronNewBatch) await enqueue(env, cfg, cfg.cronNewBatch - pending);
    summary = await runScan(env, {
      source: 'scheduled',
      newCount: cfg.cronNewBatch,
      retryCount: cfg.cronRetryBatch,
    });
    log('info', 'scheduled_scan_completed', {
      processed: summary.processed,
      valid: summary.valid,
      invalid: summary.invalid,
      retry: summary.retry,
      new_players: summary.new_players,
      scanner_position: summary.scanner_position,
    });
  } catch (error) {
    const message = redact(errMessage(error), env);
    log('error', 'scheduled_scan_failed', { error: message });
    await notify(env, `Scheduled scan failed: ${message}`);
    return { status: 'failed', error: message };
  } finally {
    await releaseLock(env);
  }

  // Meaningful events only: new players and unusual failure ratios.
  if (summary.new_players > 0) {
    const names = summary.new_players_list.slice(0, 5).map((p) => p.username).join(', ');
    await notify(env, `${summary.new_players} new Bloxd player(s) indexed: ${names}`);
  }
  if (summary.processed >= 10 && summary.retry / summary.processed >= 0.5) {
    await notify(
      env,
      `High failure ratio in scheduled scan: ${summary.retry}/${summary.processed} IDs need retry. Upstream may be rate-limiting or the page format may have changed.`,
    );
  }

  // GitHub sync runs outside the scan lock and only when something changed.
  const pendingChanges = (await getState(env, 'github_dirty')) === '1';
  if (pendingChanges || summary.new_players > 0) {
    const sync = await syncIndex(env);
    if (sync.status === 'error') await notify(env, `GitHub index sync failed: ${sync.error}`);
    summary.github_sync = sync.status;
  }
  return summary;
}

export async function notify(env, text) {
  log('info', 'notification', { text: text.slice(0, 500) });
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0, 500) }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    log('error', 'notification_failed', { error: redact(errMessage(error), env) });
  }
}

