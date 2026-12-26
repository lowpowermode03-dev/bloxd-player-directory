// DOM and formatting helpers. User-controlled text is always set via textContent.

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const $ = (selector, root = document) => root.querySelector(selector);

export function fmtNumber(value) {
  return value === null || value === undefined ? '—' : Number(value).toLocaleString('en-US');
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function relTime(iso) {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '—';
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function debounce(fn, wait = 200) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function httpsOnly(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function getParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

export function setParams(values) {
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === '' || value === 1) params.delete(key);
    else params.set(key, String(value));
  }
  const query = params.toString();
  window.history.replaceState(null, '', window.location.pathname + (query ? `?${query}` : ''));
}

export function notice(message, kind = '') {
  return el('p', { class: `notice ${kind ? 'notice-' + kind : ''}`, role: kind === 'error' ? 'alert' : 'status' }, message);
}

export function loadingLine(message = 'Loading…') {
  return el('p', { class: 'loading', role: 'status' }, message);
}

export function emptyState(title, body) {
  return el('div', { class: 'empty' }, el('strong', {}, title), body ? el('span', {}, body) : null);
}

// Pagination control. onPage(newPage) is called when a button is pressed.
export function pager({ page, totalPages, total, onPage, noun = 'results' }) {
  const info = el('span', {}, `${totalPages ? `Page ${page} of ${totalPages}` : ''} · ${total.toLocaleString('en-US')} ${noun}`);
  const prev = el('button', { class: 'btn btn-secondary btn-small', type: 'button', disabled: page <= 1, onclick: () => onPage(page - 1) }, 'Previous');
  const next = el('button', { class: 'btn btn-secondary btn-small', type: 'button', disabled: page >= totalPages, onclick: () => onPage(page + 1) }, 'Next');
  return el('nav', { class: 'pager', 'aria-label': 'Pagination' }, info, el('div', { class: 'pager-buttons' }, prev, next));
}

export function statusBadge(status) {
  const map = {
    valid: ['badge-ok', 'Valid'],
    invalid: ['badge-bad', 'Invalid'],
    retry: ['badge-warn', 'Retry'],
    completed: ['badge-ok', 'Completed'],
    failed: ['badge-bad', 'Failed'],
    running: ['badge-info', 'Running'],
    ok: ['badge-ok', 'OK'],
    up_to_date: ['badge-ok', 'Up to date'],
    unavailable: ['badge-warn', 'Unavailable'],
    error: ['badge-bad', 'Error'],
    degraded: ['badge-warn', 'Degraded'],
    not_synced: ['badge-info', 'Not synced yet'],
    no_data: ['badge-info', 'No data yet'],
  };
  const [cls, label] = map[status] || ['', status || 'Unknown'];
  return el('span', { class: `badge ${cls}` }, label);
}

// Stat tile used by overview grids. valueNode may be a string or a DOM node.
export function statTile(label, value, sub = '') {
  return el('div', { class: 'stat' }, el('dt', {}, label), el('dd', {}, value, sub ? el('small', {}, sub) : null));
}
