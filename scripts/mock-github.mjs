// In-memory stand-in for the GitHub Contents API, used only for local tests.
// Verifies the bearer token and enforces the sha check like GitHub does.

import http from 'node:http';

export function startMockGithub(port = 9200, { token = 'test-token' } = {}) {
  const files = new Map();
  const state = { puts: 0, lastMessage: null, lastBytes: 0 };
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });

    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/);
    if (!m) return send(404, { message: 'Not Found' });
    const path = decodeURIComponent(m[2]);

    if (req.method === 'GET') {
      const file = files.get(path);
      if (!file) return send(404, { message: 'Not Found' });
      return send(200, {
        type: 'file',
        encoding: 'base64',
        sha: file.sha,
        size: file.bytes,
        content: Buffer.from(file.text, 'utf8').toString('base64') + '\n',
        url: `http://127.0.0.1:${port}/repos/${m[1]}/contents/${path}`,
      });
    }
    if (req.method === 'PUT') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const current = files.get(path);
      if (current && body.sha !== current.sha) return send(409, { message: 'is at a different sha' });
      if (!current && body.sha) return send(422, { message: 'sha was provided for a new file' });
      const text = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = `sha${state.puts + 1}${Date.now().toString(36)}`;
      files.set(path, { text, sha, bytes: Buffer.byteLength(text) });
      state.puts++;
      state.lastMessage = body.message;
      state.lastBytes = Buffer.byteLength(text);
      return send(200, { content: { sha }, commit: { sha: `commit${state.puts}` } });
    }
    return send(405, { message: 'Method Not Allowed' });
  });
  server.state = state;
  server.files = files;
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] && process.argv[1].endsWith('mock-github.mjs')) {
  const port = Number(process.env.PORT || 9200);
  await startMockGithub(port);
  console.log(`mock github listening on ${port}`);
}
