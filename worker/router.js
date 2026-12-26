// REST API routing and handlers. All responses are JSON.

import {
  AppError,
  CRON_SCHEDULE,
  clampInt,
  config,
  corsHeaders,
  errMessage,
  errorJson,
  escapeLike,
  json,
  log,
  nowIso,
  normalizeUsername,
  parsePlayerId,
  redact,
} from './utils.js';
import * as db from './database.js';
import { inspectPlayer } from './inspector.js';
import { loadFrontier } from './discovery.js';
import { manualScan, persistResults } from './scanner.js';

const ROUTES = [
  ['GET', /^\/api\/health$/, handleHealth],
  ['GET', /^\/api\/stats$/, handleStats],
  ['GET', /^\/api\/stats\/daily$/, handleDaily],
  ['GET', /^\/api\/search$/, handleSearch],
  ['GET', /^\/api\/lookup$/, handleLookup],
  ['GET', /^\/api\/inspect$/, handleInspect],
  ['POST', /^\/api\/scan-500$/, handleScan],
  ['GET', /^\/api\/players$/, handlePlayers],
  ['GET', /^\/api\/export$/, handleExport],
  ['GET', /^\/api\/players\/recent$/, handleRecent],
  ['GET', /^\/api\/scans$/, handleScans],
  ['GET', /^\/api\/player\/([^/]+)\/activity$/, handleActivity],
  ['GET', /^\/api\/player\/([^/]+)$/, handlePlayer],
];

export async function handleApi(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env) });

  const matchedPath = ROUTES.filter(([, pattern]) => pattern.test(url.pathname));
  if (matchedPath.length === 0) {
    return errorJson(env, 404, 'not_found', 'No API endpoint matches this path. See README.md for the API list.');
  }
  const route = matchedPath.find(([method]) => method === request.method);
  if (!route) {
    return errorJson(env, 405, 'method_not_allowed', `Method ${request.method} is not allowed here.`, {
      allowed: matchedPath.map(([method]) => method),
    });
  }

  const [, pattern, handler] = route;
  const match = url.pathname.match(pattern);
  try {
    await db.ensureReady(env);
    return await handler({ request, env, url, params: match.slice(1) });
  } catch (error) {
    if (error instanceof AppError) {
      return errorJson(env, error.status, error.code, error.message, error.details);
    }
    log('error', 'api_error', { path: url.pathname, error: redact(errMessage(error), env) });
    return errorJson(env, 500, 'internal_error', 'Something went wrong on the server. Please try again shortly.');
  }
}

// ----- health & stats -----

let upstreamCache = null;

async function checkUpstream(env) {
  const cfg = config(env);
  if (upstreamCache && Date.now() - upstreamCache.at < 5 * 60_000) return upstreamCache.value;
  let value;
  try {
    const res = await fetch(`${cfg.upstreamBase}/player/1`, {
      headers: { accept: 'text/html', 'user-agent': 'BloxdPlayerDirectory/1.0 health-check' },
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel();
    value = { reachable: res.status < 500, http_status: res.status, checked_at: nowIso() };
  } catch {
    value = { reachable: false, http_status: null, checked_at: nowIso(), error: 'request failed or timed out' };
  }
  upstreamCache = { at: Date.now(), value };
  return value;
}

async function handleHealth({ env }) {
  const started = Date.now();
  let databaseOk = true;
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
  } catch {
    databaseOk = false;
  }
  const upstream = await checkUpstream(env);
  const github = await db.githubState(env);
  const status = databaseOk && upstream.reachable ? 'ok' : 'degraded';
  return json(env, {
    status,
    checked_at: nowIso(),
    worker: { status: 'ok' },
    database: { status: databaseOk ? 'ok' : 'error', latency_ms: Date.now() - started },
    upstream: {
      name: 'bloxd.io public profile pages',
      reachable: upstream.reachable,
      http_status: upstream.http_status,
      checked_at: upstream.checked_at,
    },
    github: { status: github.status, configured: github.configured },
    schedule: CRON_SCHEDULE,
  });
}

async function handleStats({ env }) {
  const cfg = config(env);
  const frontier = await loadFrontier(env);
  const [total, retry, lastRun, totals, github] = await Promise.all([
    db.countPlayers(env),
    db.retryStats(env),
    db.listRuns(env, 1),
    db.scanTotals(env),
    db.githubState(env),
  ]);
  return json(env, {
    generated_at: nowIso(),
    total_indexed_players: total,
    scanner: {
      current_id: frontier.cursor,
      start_id: cfg.startId,
      queue_end: frontier.queueEnd,
      pending_ids: Math.max(0, frontier.queueEnd - frontier.cursor),
      max_id: cfg.maxId,
      schedule: CRON_SCHEDULE,
      manual_scan: { new_ids_queued: cfg.immediateQueue, ids_checked_now: cfg.immediateBatch },
      scheduled_scan: { new_ids_per_run: cfg.cronNewBatch, retries_per_run: cfg.cronRetryBatch },
    },
    last_scan: lastRun[0] ?? null,
    scan_totals: {
      completed_runs: totals?.runs ?? 0,
      ids_processed: totals?.processed ?? 0,
      valid: totals?.valid ?? 0,
      invalid: totals?.invalid ?? 0,
      retry: totals?.retry ?? 0,
      new_players: totals?.new_players ?? 0,
    },
    retry_queue: retry,
    github,
  });
}

async function handleDaily({ env, url }) {
  const days = clampInt(url.searchParams.get('days'), 14, 1, 90);
  return json(env, { days, results: await db.dailyStats(env, days) });
}

// ----- search & lookup -----

async function handleSearch({ env, url }) {
  const cfg = config(env);
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) throw new AppError(400, 'missing_query', 'Enter a username or numeric ID to search.');
  if (q.length > 64) throw new AppError(400, 'query_too_long', 'Search text must be 64 characters or fewer.');

  const page = clampInt(url.searchParams.get('page'), 1, 1, 10_000);
  const limit = clampInt(url.searchParams.get('limit'), 20, 1, 50);
  const numericId = /^\d{1,10}$/.test(q) ? Number(q) : null;
  const normalized = normalizeUsername(q);
  const escaped = escapeLike(normalized);

  const { total, rows } = await db.searchPlayers(env, {
    normalized,
    contains: `%${escaped}%`,
    prefix: `${escaped}%`,
    numericId: numericId !== null && numericId <= cfg.maxId ? numericId : null,
    limit,
    offset: (page - 1) * limit,
  });
  if (page === 1) await db.logLookup(env, q, rows[0]?.id ?? null);

  return json(env, {
    query: q,
    page,
    limit,
    total,
    total_pages: Math.ceil(total / limit),
    results: rows,
    message: total === 0
      ? `No indexed players match "${q}". The directory only contains players the numeric scanner has already discovered.`
      : null,
  });
}

async function handleLookup({ env, url }) {
  const username = (url.searchParams.get('username') || '').trim();
  if (!username) throw new AppError(400, 'missing_username', 'Provide a username.');
  if (username.length > 64) throw new AppError(400, 'username_too_long', 'Usernames are at most 64 characters.');

  const matches = await db.getPlayersByNormalizedUsername(env, normalizeUsername(username));
  await db.logLookup(env, username, matches[0]?.id ?? null);
  if (matches.length === 0) {
    return errorJson(
      env,
      404,
      'not_indexed',
      `"${username}" has not been indexed yet. Global username lookup is not available. Search the directory or inspect a numeric ID.`,
    );
  }
  return json(env, { found: true, player: matches[0], duplicate_usernames: matches.length > 1 ? matches.length : 0 });
}

// ----- live inspection -----

async function handleInspect({ env, url }) {
  const cfg = config(env);
  const id = parsePlayerId(url.searchParams.get('id'), cfg.maxId);
  if (!id) throw new AppError(400, 'invalid_id', `Provide a whole-number player ID between 1 and ${cfg.maxId}.`);
  if (!(await db.consumeBudget(env, 'inspect', cfg.inspectPerMinute))) {
    throw new AppError(429, 'rate_limited', 'Too many live inspections right now. Please wait a minute.');
  }

  const result = await inspectPlayer(env, id);
  let stored = false;
  if (result.status === 'valid') {
    await persistResults(env, [result]);
    stored = true;
  }
  const body = {
    id,
    status: result.status,
    checked_at: result.checkedAt,
    upstream_http_status: result.httpStatus ?? null,
    stored,
  };
  if (result.status === 'valid') {
    Object.assign(body, {
      username: result.username,
      profile_url: result.profileUrl,
      display_name: result.displayName ?? null,
      description: result.description ?? null,
      profile_image: result.imageUrl ?? null,
      last_seen_at: result.lastSeenAt ?? null,
      message: 'Valid public profile.',
    });
    return json(env, body);
  }
  if (result.status === 'invalid') {
    return json(env, { ...body, message: 'No public player profile exists for this ID.' });
  }
  return json(
    env,
    {
      ...body,
      message: 'The profile could not be verified right now. It has been queued for retry if it is part of the scan.',
      error: { code: 'upstream_unavailable', message: result.error || 'Temporary upstream failure.' },
    },
    502,
  );
}

// ----- scanning -----

async function handleScan({ env }) {
  const outcome = await manualScan(env);
  if (!outcome.ok) {
    const status = outcome.code === 'scan_in_progress' ? 409 : 429;
    return errorJson(env, status, outcome.code, outcome.message, {
      retry_after_seconds: outcome.retry_after_seconds ?? null,
    });
  }
  return json(env, { status: 'completed', ...outcome.summary });
}

async function handleScans({ env, url }) {
  const limit = clampInt(url.searchParams.get('limit'), 20, 1, 100);
  return json(env, { results: await db.listRuns(env, limit) });
}

// ----- players -----

async function handlePlayers({ env, url }) {
  const page = clampInt(url.searchParams.get('page'), 1, 1, 100_000);
  const limit = clampInt(url.searchParams.get('limit'), 24, 1, 100);
  const sortParam = url.searchParams.get('sort') || 'newest';
  const sort = ['newest', 'name', 'id'].includes(sortParam) ? sortParam : 'newest';
  const total = await db.countPlayers(env);
  const results = await db.listPlayers(env, { sort, limit, offset: (page - 1) * limit });
  return json(env, { page, limit, sort, total, total_pages: Math.ceil(total / limit), results });
}

async function handleExport({ env }) {
  // Bound the export to keep public downloads predictable and memory-safe.
  const { results } = await env.DB.prepare(
    'SELECT id, username, profile_url, discovered_at, last_verified_at FROM players ORDER BY id ASC LIMIT 10000',
  ).all();
  const quote = (value) => '"' + (value == null ? '' : String(value)).replace(/"/g, '""') + '"';
  const columns = ['id', 'username', 'profile_url', 'discovered_at', 'last_verified_at'];
  const lines = [columns.join(','), ...results.map((row) => columns.map((key) => quote(row[key])).join(','))];
  return new Response(lines.join('\r\n') + '\r\n', {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="bloxd-player-directory.csv"',
      'cache-control': 'no-store',
      ...corsHeaders(env),
    },
  });
}

async function handleRecent({ env, url }) {
  const limit = clampInt(url.searchParams.get('limit'), 10, 1, 50);
  return json(env, { results: await db.listPlayers(env, { sort: 'newest', limit, offset: 0 }) });
}

function parseIdParam(raw, cfg) {
  const id = parsePlayerId(raw, cfg.maxId);
  if (!id) throw new AppError(400, 'invalid_id', 'Player ID must be a whole number.');
  return id;
}

async function handlePlayer({ env, params }) {
  const id = parseIdParam(params[0], config(env));
  const player = await db.getPlayerById(env, id);
  if (!player) {
    return errorJson(env, 404, 'not_indexed', `Player ${id} is not in the index yet. Use /api/inspect?id=${id} to check it live.`);
  }
  const activity = await db.listActivity(env, id, 1);
  return json(env, { player, latest_activity: activity[0] ?? null, links: { profile: player.profile_url } });
}

async function handleActivity({ env, url, params }) {
  const cfg = config(env);
  const id = parseIdParam(params[0], cfg);
  let player = await db.getPlayerById(env, id);
  let refresh = null;

  if (url.searchParams.get('refresh') === '1') {
    const lastChecked = player?.last_verified_at ? Date.parse(player.last_verified_at) : 0;
    if (Date.now() - lastChecked < 60_000) {
      refresh = { performed: false, reason: 'Checked within the last minute. Showing stored data.' };
    } else if (!(await db.consumeBudget(env, 'inspect', cfg.inspectPerMinute))) {
      throw new AppError(429, 'rate_limited', 'Too many live refreshes right now. Please wait a minute.');
    } else {
      const result = await inspectPlayer(env, id);
      if (result.status === 'valid') {
        await persistResults(env, [result]);
        player = await db.getPlayerById(env, id);
        refresh = { performed: true, status: 'valid', checked_at: result.checkedAt };
      } else {
        refresh = {
          performed: true,
          status: result.status,
          checked_at: result.checkedAt,
          reason:
            result.status === 'invalid'
              ? 'The public profile no longer exists.'
              : 'The profile could not be reached right now. Try again later.',
        };
      }
    }
  }

  if (!player) {
    return errorJson(env, 404, 'not_indexed', `Player ${id} is not in the index yet.`);
  }
  const activity = await db.listActivity(env, id, 50);
  return json(env, {
    player_id: id,
    available: activity.length > 0,
    unavailable_reason:
      activity.length > 0
        ? null
        : 'No public activity has been observed for this profile. The directory only records activity that appears on public profile pages.',
    activity,
    last_verified_at: player.last_verified_at,
    refresh,
  });
}

