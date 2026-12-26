// Statistics page: every number comes from the API, nothing is hardcoded.
import { api } from './api.js';
import { $, el, fmtDate, fmtNumber, notice, relTime, statusBadge, statTile } from './utilities.js';
import { SITE } from './config.js';

export async function init() {
  const overview = $('#stats-overview');
  const daily = $('#stats-daily');
  const github = $('#stats-github');
  const config = $('#stats-config');

  try {
    const s = await api.get('/api/stats');
    const t = s.scan_totals;
    overview.replaceChildren(
      statTile('Indexed players', fmtNumber(s.total_indexed_players)),
      statTile('Scanner position', fmtNumber(s.scanner.current_id), `of ${fmtNumber(s.scanner.max_id)} max`),
      statTile('Completed scans', fmtNumber(t.completed_runs)),
      statTile('IDs checked', fmtNumber(t.ids_processed)),
      statTile('Valid profiles', fmtNumber(t.valid)),
      statTile('Invalid IDs', fmtNumber(t.invalid)),
      statTile('Retry queue', fmtNumber(s.retry_queue.count), `${fmtNumber(s.retry_queue.due_now)} due now`),
      statTile('Pending IDs', fmtNumber(s.scanner.pending_ids)),
    );
    const g = s.github;
    github.replaceChildren(
      el('dl', { class: 'kv' },
        el('div', {}, el('dt', {}, 'Status'), el('dd', {}, statusBadge(g.status))),
        el('div', {}, el('dt', {}, 'Last successful sync'), g.last_successful_sync_at ? el('dd', {}, `${fmtDate(g.last_successful_sync_at)} (${relTime(g.last_successful_sync_at)})`) : el('dd', { class: 'unavailable' }, 'Never')),
        el('div', {}, el('dt', {}, 'Pending changes'), el('dd', {}, g.pending_changes ? 'Yes, will sync on next scheduled run' : 'None')),
        el('div', {}, el('dt', {}, 'Last error'), g.last_error ? el('dd', {}, g.last_error) : el('dd', { class: 'unavailable' }, 'None')),
      ),
    );
    config.replaceChildren(
      el('dl', { class: 'kv' },
        el('div', {}, el('dt', {}, 'Scheduled scan'), el('dd', {}, `Cron ${s.scanner.schedule}`)),
        el('div', {}, el('dt', {}, 'New IDs per scheduled run'), el('dd', {}, fmtNumber(s.scanner.scheduled_scan.new_ids_per_run))),
        el('div', {}, el('dt', {}, 'Retries per scheduled run'), el('dd', {}, fmtNumber(s.scanner.scheduled_scan.retries_per_run))),
        el('div', {}, el('dt', {}, 'Manual scan'), el('dd', {}, `${fmtNumber(s.scanner.manual_scan.ids_checked_now)} checked now, ${fmtNumber(s.scanner.manual_scan.new_ids_queued)} queued`)),
        el('div', {}, el('dt', {}, 'Repository'), el('dd', {}, el('a', { href: SITE.repo, rel: 'noopener' }, 'lowpowermode03-dev/bloxd-player-directory'))),
      ),
    );
  } catch (error) {
    overview.replaceChildren(notice(`Statistics are unavailable: ${error.message}`, 'error'));
    github.replaceChildren();
    config.replaceChildren();
  }

  try {
    const d = await api.get('/api/stats/daily?days=14');
    daily.replaceChildren(
      d.results.length
        ? el('div', { class: 'table-wrap' },
            el('table', {},
              el('thead', {}, el('tr', {},
                el('th', {}, 'Day (UTC)'), el('th', { class: 'num' }, 'Scans'), el('th', { class: 'num' }, 'Checked'),
                el('th', { class: 'num' }, 'Valid'), el('th', { class: 'num' }, 'Invalid'), el('th', { class: 'num' }, 'Retry'), el('th', { class: 'num' }, 'New players'))),
              el('tbody', {}, d.results.map((row) =>
                el('tr', {},
                  el('td', {}, row.day),
                  el('td', { class: 'num' }, fmtNumber(row.runs)),
                  el('td', { class: 'num' }, fmtNumber(row.processed)),
                  el('td', { class: 'num' }, fmtNumber(row.valid)),
                  el('td', { class: 'num' }, fmtNumber(row.invalid)),
                  el('td', { class: 'num' }, fmtNumber(row.retry)),
                  el('td', { class: 'num' }, fmtNumber(row.new_players)),
                ),
              )),
            ),
          )
        : el('p', { class: 'muted' }, 'No completed scans in the last 14 days.'),
    );
  } catch (error) {
    daily.replaceChildren(notice(`Daily statistics are unavailable: ${error.message}`, 'error'));
  }
}
