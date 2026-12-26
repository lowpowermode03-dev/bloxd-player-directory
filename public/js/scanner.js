// Scanner page + the shared manual-scan button behaviour (also used on the home page).
import { api, ApiError } from './api.js';
import { el, $, emptyState, fmtDate, fmtDuration, fmtNumber, loadingLine, notice, statusBadge, statTile } from './utilities.js';

export function renderScanSummary(result) {
  const newPlayers = result.new_players_list || [];
  return el(
    'div',
    { class: 'scan-output', role: 'status' },
    el('p', { class: 'small', style: 'margin-bottom:8px' }, `Checked ${fmtNumber(result.processed)} IDs in ${fmtDuration(result.duration_ms)}. ${result.queued_added ? `Queued ${fmtNumber(result.queued_added)} new IDs.` : ''}`),
    el(
      'dl',
      {},
      el('div', {}, el('dt', {}, 'Valid profiles'), el('dd', {}, fmtNumber(result.valid))),
      el('div', {}, el('dt', {}, 'Invalid IDs skipped'), el('dd', {}, fmtNumber(result.invalid))),
      el('div', {}, el('dt', {}, 'Need retry'), el('dd', {}, fmtNumber(result.retry))),
      el('div', {}, el('dt', {}, 'New players'), el('dd', {}, fmtNumber(result.new_players))),
      el('div', {}, el('dt', {}, 'Scanner position'), el('dd', {}, fmtNumber(result.scanner_position))),
      el('div', {}, el('dt', {}, 'IDs remaining in queue'), el('dd', {}, fmtNumber(result.remaining_queue))),
    ),
    newPlayers.length
      ? el('p', { class: 'small', style: 'margin-top:12px' }, 'New: ', newPlayers.slice(0, 10).flatMap((p, i) => [
          i ? ', ' : '',
          el('a', { href: `/player/${p.id}` }, p.username),
        ]))
      : null,
  );
}

// Runs the immediate scan and renders the result into `output`.
export async function runManualScan(button, output) {
  const label = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Scanning…';
  output.replaceChildren(loadingLine('Queuing 500 IDs and checking the next 40 now…'));
  try {
    const result = await api.post('/api/scan-500');
    output.replaceChildren(renderScanSummary(result));
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      output.replaceChildren(notice('A scan is already running. Its results will appear in the history below shortly.', 'warn'));
    } else if (error instanceof ApiError && error.code === 'cooldown') {
      const wait = error.details?.retry_after_seconds ?? '';
      output.replaceChildren(notice(`Please wait ${wait ? wait + ' seconds' : 'a moment'} before starting another scan.`, 'warn'));
    } else {
      output.replaceChildren(notice(error.message || 'The scan could not be started.', 'error'));
    }
    return null;
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = label;
  }
}

export function scanRunsTable(runs) {
  if (!runs.length) return emptyState('No scans have run yet', 'Press Scan or wait for the first scheduled run.');
  return el(
    'div',
    { class: 'table-wrap' },
    el(
      'table',
      {},
      el(
        'thead',
        {},
        el('tr', {},
          el('th', {}, 'Started'),
          el('th', {}, 'Source'),
          el('th', { class: 'num' }, 'Range'),
          el('th', { class: 'num' }, 'Checked'),
          el('th', { class: 'num' }, 'Valid'),
          el('th', { class: 'num hide-mobile' }, 'Invalid'),
          el('th', { class: 'num' }, 'Retry'),
          el('th', { class: 'num hide-mobile' }, 'New'),
          el('th', {}, 'Status'),
        ),
      ),
      el(
        'tbody',
        {},
        runs.map((r) =>
          el('tr', {},
            el('td', { class: 'small' }, fmtDate(r.started_at)),
            el('td', {}, r.source),
            el('td', { class: 'num mono small' }, r.range_start ? `${r.range_start}–${r.range_end}` : '—'),
            el('td', { class: 'num' }, fmtNumber(r.processed)),
            el('td', { class: 'num' }, fmtNumber(r.valid)),
            el('td', { class: 'num hide-mobile' }, fmtNumber(r.invalid)),
            el('td', { class: 'num' }, fmtNumber(r.retry)),
            el('td', { class: 'num hide-mobile' }, fmtNumber(r.new_players)),
            el('td', {}, statusBadge(r.status), r.error_message ? el('div', { class: 'small muted' }, r.error_message) : null),
          ),
        ),
      ),
    ),
  );
}

let timer = null;

export async function init() {
  const button = $('#scan-button');
  const output = $('#scan-output');
  const metrics = $('#scanner-metrics');
  const history = $('#scan-history');
  const live = $('#live-status');
  const updated = $('#updated-at');

  async function refresh() {
    try {
      const [stats, scans] = await Promise.all([api.get('/api/stats'), api.get('/api/scans?limit=25')]);
      const t = stats.scan_totals;
      metrics.replaceChildren(
        statTile('Current scanning ID', fmtNumber(stats.scanner.current_id), `Starts at ${fmtNumber(stats.scanner.start_id)}`),
        statTile('Pending IDs', fmtNumber(stats.scanner.pending_ids), 'Queued, not yet checked'),
        statTile('Valid profiles', fmtNumber(t.valid), `${fmtNumber(stats.total_indexed_players)} indexed`),
        statTile('Invalid IDs skipped', fmtNumber(t.invalid), 'Confirmed missing profiles'),
        statTile('Retry queue', fmtNumber(stats.retry_queue.count), `${fmtNumber(stats.retry_queue.due_now)} due now`),
        statTile('IDs processed', fmtNumber(t.ids_processed), `${fmtNumber(t.completed_runs)} completed runs`),
      );
      history.replaceChildren(scanRunsTable(scans.results));
      updated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
      live.textContent = 'Live · refreshes every 5 s';
      live.classList.remove('paused');
    } catch (error) {
      live.textContent = 'Live updates paused: ' + (error.message || 'request failed');
      live.classList.add('paused');
    }
  }

  button.addEventListener('click', async () => {
    const result = await runManualScan(button, output);
    if (result) await refresh();
  });

  await refresh();
  const schedule = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 5000);
  };
  schedule();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });
}

