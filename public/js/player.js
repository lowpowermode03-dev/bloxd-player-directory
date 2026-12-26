// Player profile page: indexed record, live inspection fallback, and activity.
import { api, ApiError } from './api.js';
import { $, el, fmtDate, getParam, httpsOnly, loadingLine, notice, relTime, statusBadge } from './utilities.js';
import { SITE } from './config.js';

function currentId() {
  const fromQuery = getParam('id');
  if (fromQuery && /^\d{1,10}$/.test(fromQuery)) return Number(fromQuery);
  const fromPath = window.location.pathname.match(/^\/player\/(\d{1,10})(?:\/|$)/);
  return fromPath ? Number(fromPath[1]) : null;
}

const kvRow = (label, value, unavailable = false) =>
  el('div', {}, el('dt', {}, label), el('dd', { class: unavailable ? 'unavailable' : '' }, value));

function renderProfile(root, player) {
  const meta = player.public_metadata || {};
  const image = httpsOnly(player.profile_image);
  document.title = `${player.username} · Bloxd Player Directory`;
  const profileUrl = httpsOnly(player.profile_url) || SITE.bloxdProfile(player.id, player.username);
  root.replaceChildren(
    el('header', { class: 'player-head' },
      image
        ? el('img', { class: 'avatar', src: image, alt: `Profile image of ${player.username}`, loading: 'lazy', referrerpolicy: 'no-referrer', width: '96', height: '96' })
        : el('div', { class: 'avatar', role: 'img', 'aria-label': 'No profile image published', style: 'display:flex;align-items:center;justify-content:center;color:var(--muted);font-weight:650;font-size:1.6rem' }, player.username.slice(0, 1).toUpperCase()),
      el('div', { class: 'meta' },
        el('h1', {}, player.username),
        el('div', { class: 'muted mono small' }, `Numeric ID ${player.id}`),
        el('div', { class: 'player-actions' },
          el('a', { class: 'btn', href: profileUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open on bloxd.io ↗'),
          el('a', { class: 'btn btn-secondary', href: '/search?q=' + encodeURIComponent(player.username) }, 'Search this name'),
        ),
      ),
    ),
    el('div', { class: 'grid-2' },
      el('section', { class: 'panel', 'aria-labelledby': 'details-h' },
        el('div', { class: 'panel-head' }, el('h2', { id: 'details-h' }, 'Public profile')),
        el('dl', { class: 'kv' },
          kvRow('Username', player.username),
          kvRow('Numeric ID', String(player.id)),
          meta.display_name ? kvRow('Display name', meta.display_name) : kvRow('Display name', 'Not published on the public page', true),
          kvRow('Profile URL', el('a', { href: profileUrl, rel: 'noopener noreferrer', target: '_blank' }, profileUrl)),
          meta.description ? kvRow('Biography', meta.description) : kvRow('Biography', 'Not published on the public page', true),
          kvRow('Status', statusBadge(player.validity_status === 'valid' ? 'valid' : player.validity_status)),
        ),
      ),
      el('section', { class: 'panel', 'aria-labelledby': 'index-h' },
        el('div', { class: 'panel-head' }, el('h2', { id: 'index-h' }, 'Directory record')),
        el('dl', { class: 'kv' },
          kvRow('Discovered', fmtDate(player.discovered_at)),
          kvRow('Last verified', player.last_verified_at ? `${fmtDate(player.last_verified_at)} (${relTime(player.last_verified_at)})` : 'Not yet', !player.last_verified_at),
          kvRow('Last updated', fmtDate(player.last_updated_at)),
        ),
      ),
    ),
    el('section', { class: 'panel section', 'aria-labelledby': 'activity-h' },
      el('div', { class: 'panel-head' },
        el('h2', { id: 'activity-h' }, 'Recent activity'),
        el('button', { class: 'btn btn-secondary btn-small', type: 'button', id: 'refresh-activity' }, 'Refresh from profile'),
      ),
      el('div', { id: 'activity-body' }, loadingLine('Loading activity…')),
      el('p', { id: 'activity-note', class: 'small muted', role: 'status' }),
    ),
  );
  loadActivity(player.id);
  $('#refresh-activity').addEventListener('click', () => loadActivity(player.id, true));
}

async function loadActivity(id, refresh = false) {
  const body = $('#activity-body');
  const note = $('#activity-note');
  const button = $('#refresh-activity');
  if (refresh) {
    button.disabled = true;
    note.textContent = 'Checking the public profile…';
  }
  try {
    const data = await api.get(`/api/player/${id}/activity${refresh ? '?refresh=1' : ''}`);
    if (data.available) {
      body.replaceChildren(
        el('ul', { class: 'list-plain' },
          data.activity.map((a) =>
            el('li', {},
              el('span', {}, a.type === 'last_seen' ? 'Last seen on profile' : a.type),
              el('span', { class: 'small muted' }, fmtDate(a.observed_at)),
            ),
          ),
        ),
      );
    } else {
      body.replaceChildren(el('p', { class: 'muted' }, data.unavailable_reason));
    }
    if (refresh && data.refresh) {
      note.textContent = data.refresh.performed
        ? data.refresh.status === 'valid' ? 'Profile re-checked just now.' : data.refresh.reason
        : data.refresh.reason;
    } else {
      note.textContent = data.last_verified_at ? `Last checked ${relTime(data.last_verified_at)}.` : '';
    }
  } catch (error) {
    body.replaceChildren(notice(`Activity is unavailable: ${error.message}`, 'warn'));
  } finally {
    button.disabled = false;
  }
}

function renderNotIndexed(root, id) {
  document.title = `Player ${id} · Bloxd Player Directory`;
  const result = el('div', { role: 'status', 'aria-live': 'polite' });
  const check = el('button', { class: 'btn', type: 'button' }, 'Check this ID live');
  check.addEventListener('click', async () => {
    check.disabled = true;
    result.replaceChildren(loadingLine('Checking bloxd.io…'));
    try {
      const data = await api.get(`/api/inspect?id=${id}`);
      if (data.status === 'valid') {
        result.replaceChildren(notice(`Found ${data.username}. The profile has been added to the directory.`, 'success'));
        setTimeout(() => window.location.reload(), 900);
      } else {
        result.replaceChildren(notice('No public player profile exists for this ID.', 'warn'));
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 502) {
        result.replaceChildren(notice('The profile could not be verified right now. It was not treated as missing. Try again later.', 'warn'));
      } else {
        result.replaceChildren(notice(error.message, 'error'));
      }
    } finally {
      check.disabled = false;
    }
  });
  root.replaceChildren(
    el('header', { class: 'page-head' }, el('h1', {}, `Player ${id}`), el('p', {}, 'This numeric ID is not in the directory yet.')),
    el('section', { class: 'panel' },
      el('p', {}, 'The directory only lists players its scanner has verified. Live checks are rate limited.'),
      el('div', { class: 'player-actions' }, check, el('a', { class: 'btn btn-secondary', href: SITE.bloxdProfile(id), target: '_blank', rel: 'noopener noreferrer' }, 'Open on bloxd.io ↗')),
      result,
    ),
  );
}

export async function init() {
  const root = $('#player-root');
  const id = currentId();
  if (!id) {
    root.replaceChildren(notice('Provide a valid numeric player ID, for example /player/22.', 'error'));
    return;
  }
  root.replaceChildren(loadingLine('Loading player…'));
  try {
    const data = await api.get(`/api/player/${id}`);
    renderProfile(root, data.player);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'not_indexed') renderNotIndexed(root, id);
    else root.replaceChildren(notice(error.message || 'This player could not be loaded.', 'error'));
  }
}
