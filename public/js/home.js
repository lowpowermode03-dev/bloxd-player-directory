// Homepage: search entry point, live stats, scan button, recent players and system status.
import { api } from './api.js';
import { attachSuggestions, playerTable } from './search.js';
import { runManualScan, scanRunsTable } from './scanner.js';
import { $, el, emptyState, fmtNumber, notice, relTime, statusBadge, statTile } from './utilities.js';

function goTo(query) {
  const q = query.trim();
  if (!q) return;
  if (/^\d+$/.test(q)) window.location.href = `/player/${q}`;
  else window.location.href = `/search?q=${encodeURIComponent(q)}`;
}

async function loadStats() {
  const box = $('#home-stats');
  try {
    const s = await api.get('/api/stats');
    box.replaceChildren(
      statTile('Indexed players', fmtNumber(s.total_indexed_players)),
      statTile('Scanner position', fmtNumber(s.scanner.current_id), 'next ID to check'),
      statTile('Pending IDs', fmtNumber(s.scanner.pending_ids), 'queued for scanning'),
      statTile('Last scan', s.last_scan ? relTime(s.last_scan.finished_at || s.last_scan.started_at) : 'none yet', s.last_scan ? `${s.last_scan.source} · ${s.last_scan.status}` : ''),
    );
    return s;
  } catch (error) {
    box.replaceChildren(notice(`Statistics are unavailable: ${error.message}`, 'error'));
    return null;
  }
}

async function loadRecent() {
  const box = $('#recent-players');
  try {
    const data = await api.get('/api/players/recent?limit=8');
    box.replaceChildren(data.results.length ? playerTable(data.results) : emptyState('No players indexed yet', 'Run a scan to discover the first profiles.'));
  } catch (error) {
    box.replaceChildren(notice(`Recent players are unavailable: ${error.message}`, 'error'));
  }
}

async function loadScans() {
  const box = $('#recent-scans');
  try {
    const data = await api.get('/api/scans?limit=5');
    box.replaceChildren(scanRunsTable(data.results));
  } catch (error) {
    box.replaceChildren(notice(`Scan history is unavailable: ${error.message}`, 'error'));
  }
}

async function loadHealth() {
  const box = $('#system-status');
  try {
    const h = await api.get('/api/health');
    const row = (label, status, detail) =>
      el('li', {}, el('span', {}, label, detail ? el('div', { class: 'small muted' }, detail) : null), statusBadge(status));
    box.replaceChildren(
      el(
        'ul',
        { class: 'list-plain' },
        row('Database (D1)', h.database.status === 'ok' ? 'ok' : 'error', null),
        row('Bloxd public profiles', h.upstream.reachable ? 'ok' : 'degraded', h.upstream.reachable ? 'Responding' : 'Not responding right now; scans will retry.'),
        row('GitHub index sync', h.github.status, h.github.configured ? null : 'Not configured on the Worker'),
        row('Scheduled scanning', 'ok', `Cron ${h.schedule}`),
      ),
    );
  } catch (error) {
    box.replaceChildren(notice(`System status is unavailable: ${error.message}`, 'error'));
  }
}

async function refreshAll() {
  await Promise.all([loadStats(), loadRecent(), loadScans(), loadHealth()]);
}

export async function init() {
  const form = $('#hero-search');
  const input = $('#hero-input');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    goTo(input.value);
  });
  attachSuggestions(input, { onPick: (p) => (window.location.href = `/player/${p.id}`) });

  const button = $('#scan-button');
  const output = $('#scan-output');
  button.addEventListener('click', async () => {
    const result = await runManualScan(button, output);
    if (result) loadStats();
  });

  await refreshAll();
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshAll();
  }, 20000);
}

