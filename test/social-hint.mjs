// Multi-shard social profile checks. Uses local mock hosts; no live Bloxd requests.
import { startMockUpstream } from '../scripts/mock-upstream.mjs';
import { inspectPlayer, fetchSocialHint } from '../worker/inspector.js';
import { config } from '../worker/utils.js';
let failed = 0;
function check(name, ok, detail = '') { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); if (!ok) failed++; }
const servers = [];
const base = 9311;
async function mock(port, mode = 'agree') { servers.push(await startMockUpstream(port, { social: mode })); return `http://127.0.0.1:${port}`; }
const envFor = (page, shards, enabled = true) => ({ BLOXD_BASE_URL: page, SOCIAL_SHARDS_ENABLED: String(enabled), SOCIAL_SHARD_HOSTS: shards.join(','), SOCIAL_SHARD_CONCURRENCY: '2', REQUEST_TIMEOUT_MS: '2500', IN_REQUEST_ATTEMPTS: '1' });
try {
  const page = await mock(base), good = await mock(base+1), wrong = await mock(base+2,'wrong-name'), bad = await mock(base+3,'bad-shape');
  let r = await inspectPlayer(envFor(page, [], false), 22);
  check('disabled social leaves page scanner working', r.status === 'valid' && r.username === 'Tester22');
  r = await inspectPlayer(envFor(page, [good, wrong, bad]), 22);
  check('multiple shards: matching username accepted', r.status === 'valid' && r.username === 'Tester22');
  const hint = await fetchSocialHint(config(envFor(page, [wrong, bad])), 22);
  check('conflicting shard usernames detected', hint?.conflict === true);
  r = await inspectPlayer(envFor(page, [wrong]), 14);
  check('one shard miss does not override page classification', r.status === 'invalid');
  r = await inspectPlayer(envFor(page, ['http://127.0.0.1:1']), 22);
  check('unavailable shard does not break page scanner', r.status === 'valid');
  const hosts = config({}).socialShardHosts;
  check('29 production shards configured', hosts.length === 29 && hosts[0] === 'https://social1.bloxd.io' && hosts[28] === 'https://social29.bloxd.io');
} finally { for (const s of servers) await new Promise((resolve) => s.close(resolve)); }
console.log(failed ? `${failed} failed` : 'all multi-shard social checks passed');
process.exit(failed ? 1 : 0);
