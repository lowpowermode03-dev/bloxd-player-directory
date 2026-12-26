// Search page and reusable autocomplete for the search input.
import { api, ApiError } from './api.js';
import { el, $, debounce, emptyState, fmtDate, getParam, httpsOnly, loadingLine, notice, pager, setParams } from './utilities.js';
import { SITE } from './config.js';

// Attaches a suggestion dropdown to an input. onPick receives the chosen player.
export function attachSuggestions(input, { limit = 6, onPick } = {}) {
  const wrap = input.closest('.suggest') || input.parentElement;
  wrap.classList.add('suggest');
  const list = el('ul', { class: 'suggest-list', role: 'listbox', hidden: true, id: `${input.id || 'q'}-suggest` });
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  wrap.append(list);
  let controller = null;

  const hide = () => {
    list.hidden = true;
    list.replaceChildren();
  };

  const run = debounce(async () => {
    const q = input.value.trim();
    if (q.length < 1) return hide();
    controller?.abort();
    controller = new AbortController();
    try {
      const data = await api.get(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`, { signal: controller.signal });
      if (!data.results.length) return hide();
      list.replaceChildren(
        ...data.results.map((p) =>
          el(
            'li',
            { role: 'option' },
            el(
              'a',
              {
                href: `/player/${p.id}`,
                onclick: (event) => {
                  if (onPick) {
                    event.preventDefault();
                    hide();
                    onPick(p);
                  }
                },
              },
              el('span', { class: 'name' }, p.username),
              el('span', { class: 'id' }, `#${p.id}`),
            ),
          ),
        ),
      );
      list.hidden = false;
    } catch (error) {
      if (error.name !== 'AbortError') hide();
    }
  }, 220);

  input.addEventListener('input', run);
  input.addEventListener('blur', () => setTimeout(hide, 150));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hide();
  });
  return hide;
}

export function playerTable(players) {
  return el(
    'div',
    { class: 'table-wrap' },
    el(
      'table',
      {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Username'), el('th', { class: 'num' }, 'Numeric ID'), el('th', { class: 'hide-mobile' }, 'Discovered'), el('th', {}, 'Profile'))),
      el(
        'tbody',
        {},
        players.map((p) =>
          el(
            'tr',
            {},
            el('td', {}, el('a', { href: `/player/${p.id}`, class: 'name' }, p.username)),
            el('td', { class: 'num mono' }, String(p.id)),
            el('td', { class: 'hide-mobile small' }, fmtDate(p.discovered_at)),
            el('td', {}, el('a', { href: httpsOnly(p.profile_url) || SITE.bloxdProfile(p.id, p.username), rel: 'noopener noreferrer', target: '_blank' }, 'bloxd.io ↗')),
          ),
        ),
      ),
    ),
  );
}

export async function init() {
  const form = $('#search-form');
  const input = $('#search-input');
  const results = $('#search-results');
  const status = $('#search-status');
  const hint = $('#search-hint');

  let current = { q: getParam('q') || '', page: Number(getParam('page') || 1) };
  input.value = current.q;

  async function search(q, page = 1) {
    current = { q, page };
    setParams({ q, page });
    const trimmed = q.trim();
    if (!trimmed) {
      status.replaceChildren(notice('Enter a username or a numeric ID to search.'));
      results.replaceChildren();
      return;
    }
    status.replaceChildren(loadingLine('Searching the index…'));
    results.replaceChildren();
    try {
      const data = await api.get(`/api/search?q=${encodeURIComponent(trimmed)}&page=${page}&limit=20`);
      if (data.total === 0) {
        status.replaceChildren();
        results.replaceChildren(
          emptyState(
            `No indexed players match "${trimmed}"`,
            'Only players the numeric scanner has already verified are searchable. Try a shorter part of the name, or check a numeric ID on the player page.',
          ),
        );
        return;
      }
      status.replaceChildren(el('p', { class: 'muted small', role: 'status' }, `${data.total.toLocaleString('en-US')} match${data.total === 1 ? '' : 'es'} for "${trimmed}"`));
      results.replaceChildren(
        playerTable(data.results),
        pager({
          page: data.page,
          totalPages: data.total_pages,
          total: data.total,
          noun: 'matches',
          onPage: (next) => {
            search(trimmed, next);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          },
        }),
      );
    } catch (error) {
      status.replaceChildren(notice(error instanceof ApiError ? error.message : 'Search failed. Please try again.', 'error'));
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    search(input.value, 1);
    input.blur();
  });

  attachSuggestions(input, {
    onPick: (p) => {
      input.value = p.username;
      window.location.href = `/player/${p.id}`;
    },
  });

  hint.textContent = 'Search matches usernames in the directory. Numeric IDs match the profile ID directly.';
  if (current.q) search(current.q, current.page);
}
