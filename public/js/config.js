// Public configuration for the website. The Worker API is a separate origin.
export const API_BASE = 'https://bloxd-player-directory.bloxd-io.workers.dev';
export const SITE = {
  name: 'Bloxd Player Directory',
  repo: 'https://github.com/lowpowermode03-dev/bloxd-player-directory',
  bloxdProfile: (id, username) =>
    username ? `https://bloxd.io/player/${id}/${encodeURIComponent(username)}` : `https://bloxd.io/player/${id}`,
};
