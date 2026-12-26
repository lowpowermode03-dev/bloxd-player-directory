// Renders the shared header and footer, highlights the current page, and handles the mobile menu.
import { el } from './utilities.js';
import { SITE } from './config.js';

const LINKS = [
  { id: 'home', href: '/', label: 'Home' },
  { id: 'search', href: '/search', label: 'Search' },
  { id: 'browse', href: '/browse', label: 'Browse Players' },
  { id: 'scanner', href: '/scanner', label: 'Scanner' },
  { id: 'stats', href: '/stats', label: 'Statistics' },
  { id: 'about', href: '/about', label: 'About' },
];

export function renderHeader(page) {
  const host = document.getElementById('site-header');
  if (!host) return;
  const nav = el(
    'nav',
    { id: 'site-nav', class: 'site-nav', 'aria-label': 'Main', 'data-open': 'false' },
    LINKS.map((link) =>
      el('a', { href: link.href, ...(link.id === page ? { 'aria-current': 'page' } : {}) }, link.label),
    ),
  );
  const toggle = el(
    'button',
    { class: 'nav-toggle', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'site-nav' },
    'Menu',
  );
  toggle.addEventListener('click', () => {
    const open = nav.getAttribute('data-open') !== 'true';
    nav.setAttribute('data-open', String(open));
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Close' : 'Menu';
  });
  host.append(
    el(
      'header',
      { class: 'site-header' },
      el(
        'div',
        { class: 'container bar' },
        el('a', { class: 'brand', href: '/' }, el('img', { src: '/assets/logo.svg', alt: '', width: '26', height: '26' }), el('span', {}, SITE.name)),
        toggle,
        nav,
      ),
    ),
  );
}

export function renderFooter() {
  const host = document.getElementById('site-footer');
  if (!host) return;
  host.append(
    el(
      'footer',
      { class: 'site-footer' },
      el('div', { class: 'container' },
        el('span', {}, 'Independent community index of public Bloxd.io profiles. Not affiliated with Bloxd.io.'),
        el('span', {}, el('a', { href: SITE.repo, rel: 'noopener' }, 'Source on GitHub'), ' · ', el('a', { href: '/about' }, 'How it works'))),
    ),
  );
}
