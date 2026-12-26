// Profile inspection: decides VALID / INVALID / RETRY for one numeric ID.
//
// VALID   : profile page returned 200 AND contains a verifiable reference
//           to /player/{id}/{username} for this same numeric id.
// INVALID : upstream explicitly answered 404/410, or a 200 page that explicitly
//           says the player does not exist.
// RETRY   : anything else (timeouts, 403/429/5xx, unclassifiable pages).
//           A failure is never classified as INVALID.

import { config, sleep, errMessage, nowIso, PUBLIC_PROFILE_BASE, runPool } from './utils.js';
import { extractLastSeen } from './activity.js';

const USER_AGENT = 'BloxdPlayerDirectory/1.0 (public profile index; contact: repository owner)';
const USERNAME_RE = /^[\p{L}\p{N}_.-]{1,40}$/u;
const NOT_FOUND_RE = /(player\s+not\s+found|profile\s+not\s+found|this\s+player\s+does\s+not\s+exist)/i;
const MAX_HTML_BYTES = 512 * 1024;

// Inspect one ID with a bounded number of in-request attempts for transient failures.
export async function inspectPlayer(env, id) {
  const cfg = config(env);
  // Run the social endpoint and public profile inspection at the same time.
  // Neither request blocks the other. The profile page remains the primary
  // source; a valid social username is an independent cross-check.
  const pagePromise = (async () => {
    let outcome = null;
    for (let attempt = 1; attempt <= cfg.inRequestAttempts; attempt++) {
      outcome = await fetchProfile(cfg, id);
      if (outcome.kind === 'transient' && attempt < cfg.inRequestAttempts) {
        await sleep(Math.min(outcome.retryAfterMs ?? 800 * attempt, 5000));
        continue;
      }
      break;
    }
    return outcome;
  })();
  const socialPromise = cfg.socialShardsEnabled ? fetchSocialHint(cfg, id) : Promise.resolve(null);
  const [outcome, hint] = await Promise.all([pagePromise, socialPromise]);
  return classify(id, outcome, hint);
}

// Search all configured social shards with bounded per-ID concurrency.
export async function fetchSocialHint(cfg, id) {
  const results = await runPool(cfg.socialShardHosts, cfg.socialShardConcurrency, async (origin) => {
    try {
      const res = await fetch(`${origin}/social/get-player-profile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
        body: JSON.stringify({ playerUrlId: String(id) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(cfg.requestTimeoutMs),
      });
      if (res.status !== 200) {
        const status = res.status;
        await res.body?.cancel();
        return { kind: status === 404 || status === 410 ? 'miss' : 'unavailable' };
      }
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'unavailable' };
      const claimedId = data.urlId ?? data.id;
      if (claimedId !== undefined && String(claimedId) !== String(id)) return { kind: 'unavailable' };
      if (typeof data.username !== 'string') return { kind: 'miss' };
      const username = usernameFromSegment(data.username);
      return username ? { kind: 'match', username } : { kind: 'unavailable' };
    } catch { return { kind: 'unavailable' }; }
  });
  const matches = [...new Set(results.filter((r) => r.kind === 'match').map((r) => r.username))];
  if (matches.length > 1) return { conflict: true, usernames: matches };
  return matches.length === 1 ? { username: matches[0] } : null;
}

async function fetchProfile(cfg, id) {
  const url = `${cfg.upstreamBase}/player/${id}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': USER_AGENT, 'accept-language': 'en' },
      redirect: 'follow',
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
    if (res.status === 200) {
      const html = (await res.text()).slice(0, MAX_HTML_BYTES);
      return { kind: 'ok', status: 200, html, finalUrl: res.url || '' };
    }
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel();
      return { kind: 'missing', status: res.status };
    }
    await res.body?.cancel();
    return {
      kind: 'transient',
      status: res.status,
      retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
      error: `upstream HTTP ${res.status}`,
    };
  } catch (error) {
    return { kind: 'transient', status: 0, error: `network: ${errMessage(error)}` };
  }
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds, 30)) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.min(date - Date.now(), 30_000));
}

function classify(id, outcome, hint = null) {
  const base = { id, checkedAt: nowIso() };
  if (hint?.conflict) {
    return { ...base, status: 'retry', httpStatus: outcome.status || 200, error: `social shards disagree on username: ${hint.usernames.join(', ')}` };
  }
  if (outcome.kind === 'missing') {
    if (hint) {
      return { ...base, status: 'retry', httpStatus: outcome.status, error: 'social hint and profile page disagree (page reports missing)' };
    }
    return { ...base, status: 'invalid', httpStatus: outcome.status };
  }
  if (outcome.kind === 'transient') {
    return {
      ...base,
      status: 'retry',
      httpStatus: outcome.status,
      error: outcome.error,
      retryAfterMs: outcome.retryAfterMs,
    };
  }

  const parsed = parseProfileHtml(outcome.html, id, outcome.finalUrl);
  if (parsed.username && hint && hint.username !== parsed.username) {
    return { ...base, status: 'retry', httpStatus: 200, error: 'social hint and profile page disagree on username' };
  }
  if (parsed.username) {
    return {
      ...base,
      status: 'valid',
      httpStatus: 200,
      username: parsed.username,
      profileUrl: `${PUBLIC_PROFILE_BASE}/player/${id}/${encodeURIComponent(parsed.username)}`,
      displayName: parsed.displayName,
      description: parsed.description,
      imageUrl: parsed.imageUrl,
      lastSeenAt: extractLastSeen(outcome.html),
    };
  }
  if (NOT_FOUND_RE.test(outcome.html)) {
    if (hint) {
      return { ...base, status: 'retry', httpStatus: 200, error: 'social hint and profile page disagree (page reports not found)' };
    }
    return { ...base, status: 'invalid', httpStatus: 200, note: 'explicit not-found page' };
  }
  return {
    ...base,
    status: 'retry',
    httpStatus: 200,
    error: parsed.reason || 'profile page did not contain a verifiable username',
  };
}

// Pure HTML parser, exported for tests.
export function parseProfileHtml(html, id, finalUrl = '') {
  const linkTags = (html.match(/<link\b[^>]*>/gi) || []).map(parseAttrs);
  const metaTags = (html.match(/<meta\b[^>]*>/gi) || []).map(parseAttrs);
  const meta = (key) => {
    const tag = metaTags.find((a) => (a.property || a.name || '').toLowerCase() === key);
    return tag?.content ? cleanText(tag.content) : null;
  };

  const canonical = linkTags.find((a) => (a.rel || '').toLowerCase().split(/\s+/).includes('canonical'))?.href;
  let username = null;
  for (const candidate of [canonical, meta('og:url'), finalUrl]) {
    username = usernameFromUrl(candidate, id);
    if (username) break;
  }
  if (!username) {
    const match = html.match(new RegExp(`/player/${id}/([^/?#"'<>\\s]+)`, 'i'));
    if (match) username = usernameFromSegment(match[1]);
  }
  if (!username) {
    return { username: null, reason: 'no /player/{id}/{username} reference matching this id' };
  }

  const title = meta('og:title');
  const displayName = title ? title.replace(/\s*[|–-]\s*Bloxd.*$/i, '').trim().slice(0, 80) || null : null;
  const description = (meta('description') || meta('og:description') || '').slice(0, 300) || null;

  return {
    username,
    displayName,
    description,
    imageUrl: safeImageUrl(meta('og:image')),
  };
}

function usernameFromUrl(url, id) {
  if (!url) return null;
  const match = String(url).match(/\/player\/(\d+)\/([^/?#]+)/);
  if (!match || Number(match[1]) !== id) return null;
  return usernameFromSegment(match[2]);
}

function usernameFromSegment(segment) {
  let decoded;
  try {
    decoded = decodeURIComponent(segment).trim();
  } catch {
    return null;
  }
  return USERNAME_RE.test(decoded) ? decoded : null;
}

function safeImageUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && (host === 'bloxd.io' || host.endsWith('.bloxd.io'))) return url.href;
  } catch {
    // ignore malformed URLs
  }
  return null;
}

function parseAttrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function cleanText(text) {
  return decodeEntities(text).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}
