// Synchronizes the username index (username.json) to the GitHub repository
// with the Contents API. D1 is the source of truth; existing records in the
// file are preserved unless D1 has newer data for the same numeric ID.

import { config, sleep, errMessage, redact, nowIso, log, PUBLIC_PROFILE_BASE } from './utils.js';
import { setState } from './database.js';

const MAX_WRITE_ATTEMPTS = 3;

function headers(env, extra = {}) {
  return {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'bloxd-player-directory-worker',
    'x-github-api-version': '2022-11-28',
    ...extra,
  };
}

async function ghFetch(env, url, init = {}, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: headers(env, init.headers),
        signal: AbortSignal.timeout(15_000),
      });
      const rateLimited = res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
      if ((res.status >= 500 || rateLimited) && attempt < attempts) {
        await res.body?.cancel();
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(1000 * 2 ** attempt);
    }
  }
  throw new Error(`GitHub request failed: ${errMessage(lastError)}`);
}

function decodeBase64Utf8(b64) {
  const binary = atob(b64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Reads the current index file. Returns sha = null when the file does not exist.
async function readIndex(env, cfg) {
  const url = `${cfg.githubApiBase}/repos/${cfg.githubRepo}/contents/${cfg.githubIndexPath}?ref=${encodeURIComponent(cfg.githubBranch)}`;
  const res = await ghFetch(env, url);
  if (res.status === 404) return { sha: null, players: [] };
  if (!res.ok) throw new Error(`GitHub read failed: HTTP ${res.status}`);
  const meta = await res.json();

  let text;
  if (meta.encoding === 'base64' && typeof meta.content === 'string') {
    text = decodeBase64Utf8(meta.content);
  } else {
    // Files over the Contents API inline limit: fetch the raw body.
    const raw = await ghFetch(env, meta.url, { headers: { accept: 'application/vnd.github.raw+json' } });
    if (!raw.ok) throw new Error(`GitHub raw read failed: HTTP ${raw.status}`);
    text = await raw.text();
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Existing username.json is not valid JSON. Refusing to overwrite it.');
  }
  if (!data || !Array.isArray(data.players)) {
    throw new Error('Existing username.json has an unexpected structure. Refusing to overwrite it.');
  }
  return { sha: meta.sha, players: data.players };
}

async function allDbPlayers(env) {
  const rows = [];
  let last = 0;
  while (true) {
    const { results } = await env.DB.prepare(
      'SELECT id, username, profile_url, discovered_at FROM players WHERE id > ? ORDER BY id LIMIT 1000',
    )
      .bind(last)
      .all();
    rows.push(...results);
    if (results.length < 1000) break;
    last = results[results.length - 1].id;
  }
  return rows;
}

// Merges GitHub records with D1 records. One record per numeric ID, sorted.
export function mergeIndex(existingPlayers, dbRows) {
  const byId = new Map();
  for (const p of existingPlayers) {
    const id = Number(p?.id);
    if (!Number.isSafeInteger(id) || id <= 0 || typeof p.username !== 'string' || !p.username) continue;
    byId.set(id, {
      id,
      username: p.username,
      profile_url: p.profile_url || `${PUBLIC_PROFILE_BASE}/player/${id}/${encodeURIComponent(p.username)}`,
      discovered_at: p.discovered_at || null,
    });
  }
  for (const row of dbRows) {
    const previous = byId.get(row.id);
    byId.set(row.id, {
      id: row.id,
      username: row.username,
      profile_url: row.profile_url,
      discovered_at: previous?.discovered_at ?? row.discovered_at,
    });
  }
  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

// Returns { status, ... } and never throws, so scanning keeps working without GitHub.
export async function syncIndex(env) {
  const cfg = config(env);
  const attemptAt = nowIso();
  await setState(env, 'github_last_attempt_at', attemptAt);

  if (!env.GITHUB_TOKEN) {
    await setState(env, 'github_status', 'unavailable');
    await setState(env, 'github_last_error', 'GITHUB_TOKEN secret is not configured.');
    return { status: 'unavailable', error: 'GITHUB_TOKEN secret is not configured.' };
  }

  try {
    const dbRows = await allDbPlayers(env);
    if (dbRows.length === 0) {
      await setState(env, 'github_status', 'no_data');
      return { status: 'no_data' };
    }

    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const current = await readIndex(env, cfg);
      const merged = mergeIndex(current.players, dbRows);
      if (merged.length === 0) {
        await setState(env, 'github_status', 'no_data');
        return { status: 'no_data' };
      }
      const existingUnique = mergeIndex(current.players, []);
      if (merged.length < existingUnique.length) {
        throw new Error('Merge would remove existing records. Aborting to protect the index.');
      }

      if (JSON.stringify(merged) === JSON.stringify(existingUnique) && current.sha) {
        await finishSuccess(env, 'up_to_date', null);
        return { status: 'up_to_date', players: merged.length };
      }

      const document = {
        version: 1,
        updated_at: nowIso(),
        players: merged,
      };
      const body = {
        message: `Update username index: ${merged.length} players`,
        content: encodeBase64Utf8(JSON.stringify(document, null, 2) + '\n'),
        branch: cfg.githubBranch,
      };
      if (current.sha) body.sha = current.sha;

      const url = `${cfg.githubApiBase}/repos/${cfg.githubRepo}/contents/${cfg.githubIndexPath}`;
      const res = await ghFetch(env, url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const out = await res.json();
        const commit = out.commit?.sha || null;
        await finishSuccess(env, 'ok', commit);
        log('info', 'github_sync_ok', { players: merged.length, commit });
        return { status: 'ok', players: merged.length, commit };
      }
      await res.body?.cancel();
      if ((res.status === 409 || res.status === 422) && attempt < MAX_WRITE_ATTEMPTS) {
        // The file changed under us. Re-read and merge again.
        await sleep(500 * attempt);
        continue;
      }
      throw new Error(`GitHub write failed: HTTP ${res.status}`);
    }
    throw new Error('GitHub write failed after repeated conflicts.');
  } catch (error) {
    const message = redact(errMessage(error), env);
    log('error', 'github_sync_failed', { error: message });
    await setState(env, 'github_status', 'error');
    await setState(env, 'github_last_error', message);
    return { status: 'error', error: message };
  }
}

async function finishSuccess(env, status, commit) {
  await setState(env, 'github_status', status);
  await setState(env, 'github_last_success_at', nowIso());
  await setState(env, 'github_last_error', '');
  if (commit) await setState(env, 'github_last_commit', commit);
  await setState(env, 'github_dirty', '0');
}
