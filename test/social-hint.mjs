// Unit checks for the social hint path (SOCIAL_API_BASE). Runs against the mock upstream.
import { startMockUpstream } from '../scripts/mock-upstream.mjs';
import { inspectPlayer } from '../worker/inspector.js';

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

const BASE_PORT = 9111;
const servers = [];
const env = (port, social) => ({
  BLOXD_BASE_URL: `http://127.0.0.1:${port}`,
  SOCIAL_API_BASE: social ? `http://127.0.0.1:${port}` : '',
  REQUEST_TIMEOUT_MS: '3000',
  IN_REQUEST_ATTEMPTS: '1',
});

async function run(mode, social, id) {
  const port = BASE_PORT + servers.length;
  servers.push(await startMockUpstream(port, { social: mode }));
  return inspectPlayer(env(port, social), id);
}

try {
  // Social disabled: behaviour is unchanged from the HTML-only path.
  let r = await run('agree', false, 22);
  check('social off: valid via HTML', r.status === 'valid' && r.username === 'Tester22', JSON.stringify(r.status));
  r = await run('agree', false, 14);
  check('social off: 404 still invalid', r.status === 'invalid');

  // Social enabled and agreeing: same classification.
  r = await run('agree', true, 22);
  check('social agree: valid with same username', r.status === 'valid' && r.username === 'Tester22');
  r = await run('agree', true, 14);
  check('social agree: HTML 404 with social 404 -> invalid', r.status === 'invalid');

  // Social disagrees on username: never VALID, never INVALID -> RETRY.
  r = await run('wrong-name', true, 22);
  check('social wrong name: retry, not valid', r.status === 'retry', r.error || r.status);

  // Malformed social response is ignored; HTML decides.
  r = await run('bad-shape', true, 22);
  check('social bad shape: ignored, HTML decides valid', r.status === 'valid' && r.username === 'Tester22');

  // Social reports a profile but the page says 404 -> RETRY, not INVALID.
  // Use the mock with id 14 (page 404) but social agreeing: social mock returns 404 for 14 too,
  // so exercise the conflict through a dedicated stub server.
  const { createServer } = await import('node:http');
  const stub = createServer((req, res) => {
    if (req.url === '/social/get-player-profile') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ urlId: '555', username: 'Ghost555' }));
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html>Player not found</html>');
  });
  await new Promise((resolve) => stub.listen(BASE_PORT + 50, '127.0.0.1', resolve));
  servers.push(stub);
  r = await inspectPlayer(env(BASE_PORT + 50, true), 555);
  check('social says exists, page 404 -> retry, not invalid', r.status === 'retry', r.error || r.status);

  // Social endpoint unreachable: falls back to HTML without failing the scan.
  const mockPort = BASE_PORT + 60;
  servers.push(await startMockUpstream(mockPort, { social: 'agree' }));
  r = await inspectPlayer({ BLOXD_BASE_URL: `http://127.0.0.1:${mockPort}`, SOCIAL_API_BASE: 'http://127.0.0.1:1', REQUEST_TIMEOUT_MS: '2000', IN_REQUEST_ATTEMPTS: '1' }, 22);
  check('social unreachable: HTML still classifies valid', r.status === 'valid' && r.username === 'Tester22', r.status);
} finally {
  for (const s of servers) s.close();
}
console.log(failed ? `${failed} failed` : 'all social-hint checks passed');
process.exit(failed ? 1 : 0);
