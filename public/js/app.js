// Bootstrap: renders shared chrome, then loads the module for this page.
import { renderHeader, renderFooter } from './navigation.js';

const page = document.body.dataset.page || 'home';
renderHeader(page);
renderFooter();

const modules = {
  home: () => import('./home.js'),
  search: () => import('./search.js'),
  browse: () => import('./browse.js'),
  scanner: () => import('./scanner.js'),
  stats: () => import('./stats.js'),
  player: () => import('./player.js'),
};

const load = modules[page];
if (load) {
  load()
    .then((mod) => mod.init())
    .catch((error) => {
      console.error(error);
      const main = document.getElementById('main');
      if (main) {
        const note = document.createElement('p');
        note.className = 'notice notice-error';
        note.setAttribute('role', 'alert');
        note.textContent = 'This page could not start. Reload the page or try again later.';
        main.prepend(note);
      }
    });
}
