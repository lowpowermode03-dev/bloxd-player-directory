// Shared helpers: configuration, JSON responses, errors, logging, pooling.

export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const num = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

// Central configuration. All values come from wrangler.toml [vars] or secrets.
export function config(env) {
  return {
    startId: num(env.START_ID, 1),
    maxId: num(env.MAX_ID, 10_000_000),
    immediateBatch: num(env.IMMEDIATE_BATCH, 40),
    immediateQueue: num(env.IMMEDIATE_QUEUE, 500),
    concurrency: num(env.CONCURRENCY, 40),
    cronNewBatch: num(env.CRON_NEW_BATCH, 40),
    cronRetryBatch: num(env.CRON_RETRY_BATCH, 10),
    maxPending: num(env.MAX_PENDING, 5000),
    requestTimeoutMs: num(env.REQUEST_TIMEOUT_MS, 8000),
    inRequestAttempts: Math.max(1, num(env.IN_REQUEST_ATTEMPTS, 2)),
    retryBaseMs: num(env.RETRY_BASE_MS, 5 * 60_000),
    retryMaxMs: num(env.RETRY_MAX_MS, 6 * 3_600_000),
    manualCooldownMs: num(env.MANUAL_COOLDOWN_SEC, 20) * 1000,
    lockTtlMs: num(env.LOCK_TTL_SEC, 180) * 1000,
    inspectPerMinute: num(env.INSPECT_PER_MINUTE, 30),
    upstreamBase: String(env.BLOXD_BASE_URL || 'https://bloxd.io').replace(/\/+$/, ''),
    // Production social profile shards; override with comma-separated origins for tests.
    socialShardsEnabled: String(env.SOCIAL_SHARDS_ENABLED ?? 'true').toLowerCase() !== 'false',
    socialShardHosts: String(env.SOCIAL_SHARD_HOSTS || Array.from({ length: 29 }, (_, i) => `https://social${i + 1}.bloxd.io`).join(','))
      .split(',').map((host) => host.trim().replace(/\\/+$/, '')).filter(Boolean),
    socialShardConcurrency: Math.max(1, Math.min(5, num(env.SOCIAL_SHARD_CONCURRENCY, 2))),
    githubApiBase: String(env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
    githubRepo: env.GITHUB_REPO || 'lowpowermode03-dev/bloxd-player-directory',
    githubBranch: env.GITHUB_BRANCH || 'main',
    githubIndexPath: env.GITHUB_INDEX_PATH || 'username.json',
    allowedOrigin: env.ALLOWED_ORIGIN || '*',
  };
}

export const PUBLIC_PROFILE_BASE = 'https://bloxd.io';
export const CRON_SCHEDULE = '*/30 * * * *';

export function corsHeaders(env) {
  return {
    'access-control-allow-origin': config(env).allowedOrigin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
  };
}

export function json(env, data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...corsHeaders(env),
      ...headers,
    },
  });
}

export function errorJson(env, status, code, message, details) {
  const body = { error: { code, message } };
  if (details !== undefined) body.error.details = details;
  return json(env, body, status);
}

export const nowIso = () => new Date().toISOString();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Run fn over items with at most `limit` in flight. Results keep input order.
export async function runPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// Structured log line. Never pass secrets in `fields`.
export function log(level, event, fields = {}) {
  const line = JSON.stringify({ ts: nowIso(), level, event, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function errMessage(error) {
  return String((error && error.message) || error || 'unknown error').slice(0, 300);
}

// Removes the GitHub token from any text before it is logged or stored.
export function redact(text, env) {
  let out = String(text);
  if (env.GITHUB_TOKEN) out = out.split(env.GITHUB_TOKEN).join('[redacted]');
  return out;
}

export function parsePlayerId(raw, maxId) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,9}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n > maxId) return null;
  return n;
}

export function normalizeUsername(value) {
  return String(value).normalize('NFKC').trim().toLowerCase();
}

export function escapeLike(value) {
  return value.replace(/[\\%_]/g, (c) => '\\' + c);
}

export function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function backoffMs(attempts, cfg) {
  return Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** Math.min(attempts, 20));
}
