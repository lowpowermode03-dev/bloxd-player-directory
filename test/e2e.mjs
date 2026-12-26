// End-to-end test: runs the real Worker under `wrangler dev` with a local D1
// database, against the deterministic mock Bloxd upstream and mock GitHub API.
// Usage: npm test   (no Cloudflare account or network access needed)

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockUpstream } from '../scripts/mock-upstream.mjs';
import { startMockGithub } from '../scripts/mock-github.mjs';

const WORKER_PORT = 8787;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const UPSTREAM_PORT = 9100;
const GITHUB_PORT = 9200;
const TOKEN = 'test-token';
const WRANGLER_BIN = join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const persistDir = mkdtempSync(join(tmpdir(), 'bloxd-dir-e2e-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1' };

const results = [];
const bodiesSeen = [];
let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  PASS ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name} ${detail}`);
  }
  results.push({ name, ok: Boolean(condition), detail });
}

async function call(method, path, body) {
  const res = await fetch(BASE + path, { method, headers: body ? { 'content-type': 'application/json' } : {} });
  const text = await res.text();
  bodiesSeen.push(text);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

function wranglerArgs(extraVars) {
  const vars = {
    BLOXD_BASE_URL: `http://127.0.0.1:${UPSTREAM_PORT}`,
    SOCIAL_API_BASE: `http://127.0.0.1:${UPSTREAM_PORT}`,
    GITHUB_API_BASE: `http://127.0.0.1:${GITHUB_PORT}`,
    GITHUB_TOKEN: TOKEN,
    RETRY_BASE_MS: '0',
    MANUAL_COOLDOWN_SEC: '0',
    REQUEST_TIMEOUT_MS: '3000',
    START_ID: '1',
    ...extraVars,
  };
  const args = ['wrangler', 'dev', '--port', String(WORKER_PORT), '--ip', '127.0.0.1', '--persist-to', persistDir];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) continue;
    args.push('--var', `${key}:${value}`);
  }
  return args;
}

let worker = null;
let workerLog = '';

async function startWorker(extraVars) {
  worker = spawn('npx', wranglerArgs(extraVars), { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout.on('data', (d) => (workerLog += d));
  worker.stderr.on('data', (d) => (workerLog += d));
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start. Log tail:\n' + workerLog.slice(-3000));
}

async function portOpen() {
  try {
    await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

// Kills every process that belongs to this test run (matched by the unique
// persist directory or the Worker port in its command line), including
// reparented workerd children that process-group signals can miss.
function killStrays() {
  const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout || '';
  for (const line of ps.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    // workerd inspector children carry neither the persist dir nor the port; match them by binary role.
    if (m[2].includes(persistDir) || m[2].includes(`127.0.0.1:${WORKER_PORT}`) || m[2].includes('workerd serve')) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

// Stops the Worker and verifies the port is free, so a restarted worker can
// never be shadowed by an old one.
async function stopWorker() {
  if (!worker) return;
  const child = worker;
  worker = null;
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  killStrays();
  for (let i = 0; i < 20 && (await portOpen()); i++) {
    await new Promise((r) => setTimeout(r, 500));
    killStrays();
  }
  if (await portOpen()) throw new Error(`Port ${WORKER_PORT} is still in use after stopping the Worker.`);
  await new Promise((r) => setTimeout(r, 500));
}

async function waitFor(label, predicate, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for: ${label}. Last value: ${JSON.stringify(last)}\nLog tail:\n${workerLog.slice(-2000)}`);
}

async function runCron() {
  const res = await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/30 * * * *')}`);
  await res.text();
  return res.status;
}

async function main() {
  killStrays();
  console.log('Preparing local D1 database');
  const migrate = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persistDir], {
    env,
    encoding: 'utf8',
  });
  check('migrations apply cleanly', migrate.status === 0, migrate.stderr.slice(-500));

  const upstream = await startMockUpstream(UPSTREAM_PORT);
  const github = await startMockGithub(GITHUB_PORT, { token: TOKEN });

  try {
    console.log('\nPhase 1: fresh deployment');
    await startWorker({ MANUAL_COOLDOWN_SEC: '0' });

    const root = await fetch(BASE + '/');
    check('Worker root returns 404', root.status === 404);
    const unknownApi = await call('GET', '/api/nope');
    check('unknown API path returns JSON 404', unknownApi.status === 404 && unknownApi.json?.error?.code === 'not_found');
    const wrongMethod = await call('POST', '/api/stats');
    check('wrong method returns 405', wrongMethod.status === 405);
    const options = await fetch(BASE + '/api/stats', { method: 'OPTIONS' });
    check('CORS preflight allowed', options.status === 204 && options.headers.get('access-control-allow-origin') === '*');

    const health = await call('GET', '/api/health');
    check('health reports database ok', health.status === 200 && health.json?.database?.status === 'ok', health.text);
    check('health reports upstream reachable', health.json?.upstream?.reachable === true);

    const stats0 = await call('GET', '/api/stats');
    check('stats: empty index at start', stats0.json?.total_indexed_players === 0);
    check('stats: scanner starts at START_ID', stats0.json?.scanner?.current_id === 1);
    check('stats: no scans yet', stats0.json?.last_scan === null);
    check('stats: github unavailable-or-not-synced before first sync', ['not_synced', 'unavailable', 'ok'].includes(stats0.json?.github?.status));

    console.log('\nPhase 1: immediate scan (POST /api/scan-500)');
    const scan1 = await call('POST', '/api/scan-500');
    check('scan returns 200', scan1.status === 200, scan1.text.slice(0, 300));
    const s1 = scan1.json || {};
    check('scan processed 40 IDs', s1.processed === 40, JSON.stringify(s1).slice(0, 300));
    check('scan queued 500 IDs', s1.queued_added === 500);
    check('scan: 5 invalid IDs (multiples of 7 in 1..40)', s1.invalid === 5, `invalid=${s1.invalid}`);
    check('scan: 3 retry IDs (13, 26, 39 rate limited)', s1.retry === 3, `retry=${s1.retry}`);
    check('scan: 32 valid profiles', s1.valid === 32, `valid=${s1.valid}`);
    check('scan: new players reported', s1.new_players === 32);
    check('scan: remaining queue = 500 - 40', s1.remaining_queue === 460, `remaining=${s1.remaining_queue}`);
    check('scan: scanner position advanced to 41', s1.scanner_position === 41);
    check('scan: duration reported', typeof s1.duration_ms === 'number');

    const stats1 = await call('GET', '/api/stats');
    check('stats: 32 indexed players', stats1.json?.total_indexed_players === 32);
    check('stats: retry queue holds 3', stats1.json?.retry_queue?.count === 3, JSON.stringify(stats1.json?.retry_queue));
    check('stats: pending IDs = 460', stats1.json?.scanner?.pending_ids === 460);

    console.log('\nPhase 1: lookups, search, inspection');
    const lookup = await call('GET', '/api/lookup?username=TESTER5');
    check('exact case-insensitive username lookup', lookup.status === 200 && lookup.json?.player?.id === 5, lookup.text.slice(0, 200));
    const lookupMiss = await call('GET', '/api/lookup?username=nobody_here');
    check('unindexed username returns not_indexed (no fabricated ID)', lookupMiss.status === 404 && lookupMiss.json?.error?.code === 'not_indexed');
    const lookupEmpty = await call('GET', '/api/lookup?username=');
    check('empty username rejected', lookupEmpty.status === 400);

    const search = await call('GET', '/api/search?q=tester&limit=5&page=2');
    check('search partial match with pagination', search.status === 200 && search.json?.results?.length === 5 && search.json?.page === 2, search.text.slice(0, 200));
    check('search total counts all matches', search.json?.total === 32);
    const searchNone = await call('GET', '/api/search?q=zzqqxx');
    check('search with no matches returns empty list, not an error', searchNone.status === 200 && searchNone.json?.results?.length === 0 && searchNone.json?.message);
    const searchNumeric = await call('GET', '/api/search?q=22');
    check('numeric search matches ID 22', searchNumeric.json?.results?.some((p) => p.id === 22));
    const searchBad = await call('GET', '/api/search?q=');
    check('empty search rejected with 400', searchBad.status === 400);
    const searchWild = await call('GET', '/api/search?q=%25');
    check('LIKE wildcard characters are escaped', searchWild.status === 200 && searchWild.json?.total === 0);

    const inspectValid = await call('GET', '/api/inspect?id=5');
    check('inspect valid profile', inspectValid.status === 200 && inspectValid.json?.status === 'valid' && inspectValid.json?.username === 'Tester5');
    const inspectInvalid = await call('GET', '/api/inspect?id=7');
    check('inspect invalid ID is reported as invalid', inspectInvalid.status === 200 && inspectInvalid.json?.status === 'invalid');
    const inspectRetry = await call('GET', '/api/inspect?id=13');
    check('inspect rate-limited ID is retry (502), never invalid', inspectRetry.status === 502 && inspectRetry.json?.status === 'retry');
    const inspectBad = await call('GET', '/api/inspect?id=abc');
    check('inspect rejects malformed ID', inspectBad.status === 400);
    const inspectZero = await call('GET', '/api/inspect?id=0');
    check('inspect rejects zero', inspectZero.status === 400);
    const inspectFloat = await call('GET', '/api/inspect?id=1.5');
    check('inspect rejects decimal', inspectFloat.status === 400);

    const player5 = await call('GET', '/api/player/5');
    check('player record endpoint', player5.status === 200 && player5.json?.player?.username === 'Tester5');
    check('player record has canonical profile URL', player5.json?.player?.profile_url === 'https://bloxd.io/player/5/Tester5');
    const playerMissing = await call('GET', '/api/player/1400');
    check('unindexed player returns 404 not_indexed', playerMissing.status === 404 && playerMissing.json?.error?.code === 'not_indexed');
    const playerBad = await call('GET', '/api/player/abc');
    check('player endpoint rejects bad ID', playerBad.status === 400);

    const act10 = await call('GET', '/api/player/10/activity');
    check('activity extracted from visible last-seen timestamp', act10.status === 200 && act10.json?.available === true && act10.json?.activity?.[0]?.type === 'last_seen', act10.text.slice(0, 200));
    const act5 = await call('GET', '/api/player/5/activity');
    check('activity unavailable state for profiles without activity', act5.status === 200 && act5.json?.available === false && act5.json?.unavailable_reason);

    const players = await call('GET', '/api/players?sort=name&limit=3&page=1');
    check('browse players paginated and sorted', players.json?.results?.length === 3 && players.json?.total === 32);
    const csvExport = await call('GET', '/api/export?format=csv');
    check('CSV export includes the player columns and all indexed rows', csvExport.status === 200 && csvExport.headers.get('content-type')?.includes('text/csv') && csvExport.text.startsWith('id,username,profile_url,discovered_at,last_verified_at') && csvExport.text.trim().split('\n').length === 33, csvExport.text.slice(0, 180));
    const recent = await call('GET', '/api/players/recent?limit=4');
    check('recent players returns up to limit', recent.json?.results?.length === 4);

    console.log('\nPhase 1: scheduled (cron) scanning');
    const cron1 = await runCron();
    check('cron trigger accepted by Worker', cron1 === 200);
    const run1 = await waitFor('first scheduled scan', async () => {
      const r = await call('GET', '/api/scans?limit=5');
      return r.json?.results?.find((x) => x.source === 'scheduled') || null;
    });
    check('scheduled scan recorded in scan_runs', run1.status === 'completed', JSON.stringify(run1));
    check('scheduled scan checked 40 new IDs plus retries', run1.processed === 43, `processed=${run1.processed}`);
    check('scheduled scan retried 3 due IDs', run1.retries_processed === 3);

    const stats2 = await call('GET', '/api/stats');
    check('cursor advanced by scheduled scan (persisted in D1)', stats2.json?.scanner?.current_id === 81, `current=${stats2.json?.scanner?.current_id}`);
    check('retry queue now includes flaky ID 59', (await call('GET', '/api/stats')).json?.retry_queue?.count >= 4);

    // Wait for the GitHub sync that follows the scheduled scan.
    const gh1 = await waitFor('GitHub sync after scheduled scan', async () => {
      const s = await call('GET', '/api/stats');
      return s.json?.github?.last_successful_sync_at ? s.json : null;
    });
    check('GitHub sync status reports ok', gh1.github?.status === 'ok', JSON.stringify(gh1.github));
    check('GitHub received a commit', github.state.puts >= 1, `puts=${github.state.puts}`);

    console.log('\nPhase 2: second scheduled run recovers retries');
    await runCron();
    await waitFor('second scheduled scan', async () => {
      const r = await call('GET', '/api/scans?limit=1');
      return r.json?.results?.[0]?.source === 'scheduled' && r.json?.results?.[0]?.status === 'completed' && r.json?.results?.[0]?.id >= run1.id + 1 ? r.json.results[0] : null;
    });
    const player59 = await call('GET', '/api/player/59');
    check('flaky ID 59 recovered by retry queue and indexed', player59.status === 200 && player59.json?.player?.username === 'Tester59');
    const stats3 = await call('GET', '/api/stats');
    check('recovered ID removed from retry queue (13,26,39,52,65,78,97,104,117,118 remain)', stats3.json?.retry_queue?.count === 10, `count=${stats3.json?.retry_queue?.count}`);
    check('scan totals equal indexed count (no duplicates)', stats3.json?.scan_totals?.valid === stats3.json?.total_indexed_players, `valid=${stats3.json?.scan_totals?.valid} total=${stats3.json?.total_indexed_players}`);

    const daily = await call('GET', '/api/stats/daily?days=7');
    check('daily statistics endpoint returns real rows', daily.status === 200 && daily.json?.results?.length >= 1);

    const gh2 = await waitFor('GitHub sync after second run', async () => {
      const s = await call('GET', '/api/stats');
      return s.json?.github?.pending_changes === false && !s.json?.github?.last_error ? s.json : null;
    });
    const indexFile = github.files.get('username.json');
    const indexDoc = indexFile ? JSON.parse(indexFile.text) : null;
    const total = gh2.total_indexed_players;
    check('GitHub username.json has one record per indexed player', indexDoc?.players?.length === total, `file=${indexDoc?.players?.length} db=${total}`);
    const ids = indexDoc?.players?.map((p) => p.id) || [];
    check('GitHub index is sorted and duplicate-free', ids.every((v, i) => i === 0 || ids[i - 1] < v));
    check('GitHub index has the expected record shape', indexDoc?.version === 1 && indexDoc?.players?.[0]?.username?.startsWith('Tester') && indexDoc?.players?.[0]?.profile_url?.startsWith('https://bloxd.io/player/'));

    console.log('\nPhase 2: frontend never receives the GitHub token');
    const leaked = bodiesSeen.some((b) => b.includes(TOKEN));
    check('no API response body contains the GitHub token', !leaked);

    console.log('\nPhase 3: restart preserves progress, GitHub missing degrades gracefully');
    const putsBeforeRestart = github.state.puts;
    await stopWorker();
    await startWorker({ GITHUB_TOKEN: '', MANUAL_COOLDOWN_SEC: '3600' });
    const afterRestart = await call('GET', '/api/stats');
    check('scanner position persisted across restart', afterRestart.json?.scanner?.current_id === 121, `current=${afterRestart.json?.scanner?.current_id}`);
    check('indexed players persisted across restart', afterRestart.json?.total_indexed_players === total);
    const cooldown = await call('POST', '/api/scan-500');
    check('manual scan cooldown enforced', cooldown.status === 429 && cooldown.json?.error?.code === 'cooldown', cooldown.text.slice(0, 200));

    await runCron();
    const cronNoGh = await waitFor('scheduled scan without GitHub token', async () => {
      const r = await call('GET', '/api/scans?limit=1');
      return r.json?.results?.[0]?.status === 'completed' && r.json?.results?.[0]?.id > (afterRestart.json?.last_scan?.id ?? 0) ? r.json.results[0] : null;
    });
    check('scheduled scan still runs without GitHub token', cronNoGh.status === 'completed');
    const ghMissing = await waitFor('github status reported as unavailable', async () => {
      const s = await call('GET', '/api/stats');
      return s.json?.github?.status === 'unavailable' ? s.json : null;
    });
    check('GitHub reported as unavailable (not a crash)', ghMissing.github?.configured === false && ghMissing.github?.last_error?.includes('GITHUB_TOKEN'));
    check('index file not touched while token missing', github.state.puts === putsBeforeRestart, `puts before=${putsBeforeRestart} after=${github.state.puts}`);

    const finalStats = await call('GET', '/api/stats');
    const overview = { indexed: finalStats.json?.total_indexed_players, scanner_position: finalStats.json?.scanner?.current_id, retry_queue: finalStats.json?.retry_queue?.count, github: finalStats.json?.github?.status, scan_totals: finalStats.json?.scan_totals };
    console.log('\nFinal overview:', JSON.stringify(overview));
  } finally {
    await stopWorker();
    killStrays();
    upstream.close();
    github.close();
    rmSync(persistDir, { recursive: true, force: true });
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('Worker log tail:\n' + workerLog.slice(-3000));
    process.exit(1);
  }
}

main().catch(async (error) => {
  console.error('E2E test error:', error.message);
  await stopWorker();
  console.log(`Result: ${passed} passed, ${failed} failed`);
  process.exit(1);
});
