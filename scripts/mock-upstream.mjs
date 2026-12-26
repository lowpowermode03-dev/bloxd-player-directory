// Deterministic stand-in for https://bloxd.io used only for local tests.
// It is NOT a copy of Bloxd. Behaviour is chosen to exercise every scanner path:
//   id % 7 == 0            -> 404 (invalid)
//   id % 13 == 0           -> 429 every time (retry queue, persistent)
//   id % 59 == 0           -> 503 for the first two hits, then valid (retry recovery)
//   id % 97 == 0           -> 200 page with no username (unclassifiable -> retry)
//   id > 1500              -> 404 (invalid)
//   everything else        -> 200 profile with canonical /player/{id}/{username}
//   id % 10 == 0           -> profile also shows "Last seen" with <time datetime>

import http from 'node:http';

export function usernameFor(id) {
  return `Tester${id}`;
}

export function startMockUpstream(port = 9100) {
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const match = req.url.match(/^\/player\/(\d+)(?:\/[^/?]*)?(?:\?.*)?$/);
    if (!match) {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<html><title>Not Found</title></html>');
    }
    const id = Number(match[1]);
    const count = (hits.get(id) ?? 0) + 1;
    hits.set(id, count);

    if (id > 1500 || id % 7 === 0) {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<html><title>404</title><body>Player not found</body></html>');
    }
    if (id % 13 === 0) {
      res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '0' });
      return res.end('rate limited');
    }
    if (id % 59 === 0 && count <= 2) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      return res.end('unavailable');
    }
    if (id % 97 === 0) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><head><title>Bloxd</title></head><body><div id="app"></div></body></html>');
    }

    const name = usernameFor(id);
    const lastSeen =
      id % 10 === 0
        ? '<div class="meta"><span>Last seen</span> <time datetime="2026-12-20T10:00:00.000Z">Dec 20</time></div>'
        : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head>
<title>${name} | Bloxd.io</title>
<link rel="canonical" href="https://bloxd.io/player/${id}/${name}">
<meta property="og:title" content="${name} | Bloxd.io">
<meta property="og:url" content="https://bloxd.io/player/${id}/${name}">
<meta property="og:image" content="https://bloxd.io/images/avatar-${id}.png">
<meta name="description" content="Public profile for ${name}">
</head><body><h1>${name}</h1>${lastSeen}</body></html>`);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] && process.argv[1].endsWith('mock-upstream.mjs')) {
  const port = Number(process.env.PORT || 9100);
  await startMockUpstream(port);
  console.log(`mock upstream listening on ${port}`);
}
