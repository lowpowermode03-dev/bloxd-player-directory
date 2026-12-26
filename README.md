# Bloxd Player Directory

An independent, searchable directory of **public** Bloxd.io player profiles.
A numeric scanner checks player IDs in order, keeps only verified profiles,
stores them in Cloudflare D1, serves them through a REST API, and publishes the
username index to `username.json` in this repository.

- Website: Cloudflare Pages project `bloxd-player-directory` (`https://bloxd-player-directory.pages.dev`)
- API: Cloudflare Worker `bloxd-player-directory` (`https://bloxd-player-directory.bloxd-io.workers.dev`)
- Repository: https://github.com/lowpowermode03-dev/bloxd-player-directory

Not affiliated with Bloxd.io.

## Architecture

```
public/            Static website (Cloudflare Pages). HTML, CSS, vanilla ES modules.
worker/            Cloudflare Worker: REST API, scanner, inspector, GitHub sync.
migrations/        D1 schema migrations (applied with wrangler, never edited in place).
scripts/           Local mock upstream and GitHub servers used by the tests.
test/e2e.mjs       End-to-end test against real `wrangler dev` + local D1.
wrangler.toml      Worker config: D1 binding `DB`, cron `*/30 * * * *`, tunable vars.
.github/workflows/ CI: runs the tests, then deploys Worker, migrations, and Pages.
```

The Worker root (`/`) returns **HTTP 404** on purpose. Only `/api/*` is served.
The website and API are separate origins; the browser calls the API with CORS.

### Scanner design

Scanner state lives in D1 (`discovery_state`), so it survives deployments and restarts.

| Key | Meaning |
|---|---|
| `scan_cursor` | Next numeric ID that has never been checked. Only moves forward. |
| `queue_end` | Exclusive upper bound of queued IDs. Pending = `queue_end - scan_cursor`. |
| `scan_lock` | Expiring lock. Manual and scheduled scans never overlap. |

Each ID is classified after inspecting `https://bloxd.io/player/{id}`:

| Result | When | Stored as |
|---|---|---|
| **valid** | HTTP 200 and the page contains a verifiable `/player/{id}/{username}` reference for that same ID | `players` row (upserted; username changes update in place) |
| **invalid** | HTTP 404 or 410, or a 200 page that explicitly says the player does not exist | counted in the scan run; nothing else stored |
| **retry** | timeout, network error, 403, 429, 5xx, or any page that cannot be verified | `retry_queue` with exponential backoff (5 min base, 6 h cap) |

A generic 200 response is never treated as proof that a player exists, and a failed request is never recorded as invalid.

**Social hint (optional).** The Bloxd web client loads profiles with `POST {social}/social/get-player-profile` and a JSON body `{"playerUrlId": "<id>"}`. When `SOCIAL_API_BASE` is set, the scanner sends that request first and uses only a `username` field that matches the requested ID as a hint. The profile page remains the authority:
- If the hint and the page agree, the result is classified as above.
- If the hint and the page disagree (wrong name, or the page says missing while the hint names a player), the result is **retry**, never invalid.
- Any social error, timeout, or unexpected response is ignored and the page decides alone.

`SOCIAL_API_BASE` is empty by default, so the social path is off. The host that serves that endpoint has not been verified from this environment, so no value is set. Set it only after confirming the endpoint and response shape live.

Scheduled scans (every 30 minutes) take the next 40 new IDs plus up to 10 due retries.
The manual **Scan 500 new IDs** button queues 500 IDs (capped by `MAX_PENDING`),
checks the next 40 immediately, and enforces a cooldown (`MANUAL_COOLDOWN_SEC`).
Requests are made concurrently (`CONCURRENCY`, default 40), with a bounded in-request retry for transient failures.

### GitHub index sync

After a scheduled scan that discovers players (or changes a username), the Worker:

1. Reads `username.json` from `GITHUB_REPO` on `GITHUB_BRANCH` via the Contents API.
2. Merges D1 records into it: one record per numeric ID, sorted by ID, earliest `discovered_at` kept.
3. Refuses to write if the existing file is not valid JSON, has an unexpected shape, or the merge would shrink it.
4. Commits with the file `sha`, re-reading and retrying on conflicts (409/422) and transient 5xx/429 errors.

If `GITHUB_TOKEN` is missing, scanning keeps working and `/api/stats` reports GitHub as `unavailable`.
The token is never returned by the API, logged, or sent to the browser.

`username.json` format:

```json
{
  "version": 1,
  "updated_at": "2026-12-26T02:00:00.000Z",
  "players": [
    {
      "id": 2266,
      "username": "StinkyGryphon3884644",
      "profile_url": "https://bloxd.io/player/2266/StinkyGryphon3884644",
      "discovered_at": "2026-12-26T01:40:00.000Z"
    }
  ]
}
```

## API

All responses are JSON with CORS headers. Errors use `{"error": {"code", "message"}}`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Worker, database, upstream reachability (cached 5 min), GitHub status |
| GET | `/api/stats` | Indexed count, scanner position (`current_id`), pending IDs, last scan, scan totals, retry queue, GitHub sync status |
| GET | `/api/stats/daily?days=14` | Per-day totals from completed scan runs (UTC) |
| GET | `/api/search?q=&page=&limit=` | Case-insensitive partial username match; numeric `q` also matches the ID. `limit` ≤ 50 |
| GET | `/api/lookup?username=` | Exact (case-insensitive) indexed username. `404 not_indexed` otherwise. No global lookup |
| GET | `/api/inspect?id=` | Live check of one numeric ID. Valid profiles are stored. `502` when the result is retry |
| POST | `/api/scan-500` | Queue 500 IDs and immediately check 40. `409` if a scan is running, `429` during cooldown |
| GET | `/api/players?page=&limit=&sort=newest\|name\|id` | Browse indexed players |
| GET | `/api/export?format=csv` | Download up to 10,000 indexed player records as CSV |
| GET | `/api/players/recent?limit=` | Most recently discovered players |
| GET | `/api/scans?limit=` | Recent scan runs with results |
| GET | `/api/player/{id}` | Full indexed record. `404 not_indexed` if unknown |
| GET | `/api/player/{id}/activity` | Public activity observed on the profile (`available: false` with a reason if none) |
| GET | `/api/player/{id}/activity?refresh=1` | Re-check the profile live (rate limited) and return current activity |

Example:

```bash
curl "https://bloxd-player-directory.bloxd-io.workers.dev/api/search?q=stinky&limit=10"
curl -X POST "https://bloxd-player-directory.bloxd-io.workers.dev/api/scan-500"
```

## Activity and profile data

Bloxd does not publish a documented activity API, and this project does not use undocumented endpoints.
Activity is recorded only when a public profile page shows a "last seen / last online" time with a machine-readable `<time datetime>`.
Other profile fields (display name, biography, image) are stored only when present on the public page. Missing values are shown as "not published", never guessed.
No private account data, no authentication bypass, and no anti-bot circumvention.

## Configuration

Non-secret values are in `wrangler.toml` under `[vars]`:

| Variable | Default | Meaning |
|---|---|---|
| `START_ID` | `1` | First ID ever scanned. Only used when the scanner state is created. |
| `MAX_ID` | `10000000` | Upper bound. Scanning stops past this ID. |
| `IMMEDIATE_BATCH` / `IMMEDIATE_QUEUE` | `40` / `500` | Manual scan: IDs checked now / IDs queued |
| `CONCURRENCY` | `40` | Parallel upstream requests per scan |
| `CRON_NEW_BATCH` / `CRON_RETRY_BATCH` | `40` / `10` | Scheduled scan: new IDs / retries per run |
| `MAX_PENDING` | `5000` | Cap on queued-but-unchecked IDs |
| `REQUEST_TIMEOUT_MS` | `8000` | Timeout per upstream request |
| `IN_REQUEST_ATTEMPTS` | `2` | Attempts per ID for transient failures within one request |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | `300000` / `21600000` | Retry backoff |
| `MANUAL_COOLDOWN_SEC` | `20` | Minimum time between manual scans |
| `INSPECT_PER_MINUTE` | `30` | Global budget for live inspections |
| `BLOXD_BASE_URL` | `https://bloxd.io` | Upstream origin (overridden in tests) |
| `SOCIAL_API_BASE` | empty (disabled) | Social API origin for the optional username hint. Not set until verified live |
| `GITHUB_REPO` / `GITHUB_BRANCH` / `GITHUB_INDEX_PATH` | this repo / `main` / `username.json` | Index publishing target |
| `ALLOWED_ORIGIN` | `*` | CORS origin for the API |

Secrets (never committed):

| Secret | Required | Purpose |
|---|---|---|
| `GITHUB_TOKEN` | For GitHub sync | Fine-grained token, Contents read/write on this repo |
| `ALERT_WEBHOOK_URL` | Optional | Receives only meaningful events: new players, high failure ratio, scan or sync failures |

## Deployment

### One-time Cloudflare setup

1. Create a D1 database: `npx wrangler d1 create bloxd-player-directory`. Copy the id.
2. Create a Pages project named `bloxd-player-directory`.
3. Create a Cloudflare API token with Workers Scripts, D1, and Pages edit permissions.
4. In GitHub repository secrets, add `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID`, and `WORKER_GITHUB_TOKEN` (a fine-grained token for this repository with Contents read/write).

Pushing to `main` then runs the tests, applies pending migrations (existing data is preserved), deploys the Worker with its cron trigger, sets the `GITHUB_TOKEN` secret, and deploys `public/` to Pages.

### Manual deployment

```bash
npm ci
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put GITHUB_TOKEN          # paste the token when prompted
npx wrangler deploy
npx wrangler pages deploy public --project-name bloxd-player-directory
```

`wrangler.toml` contains a placeholder `database_id`. Replace it with your real id, or let CI substitute it from `D1_DATABASE_ID`.

### Plan note

Each scan issues one upstream request per ID. Cloudflare's Free plan limits a single invocation to 50 subrequests,
so the default batch sizes assume the **Workers Paid** plan. On the Free plan, lower `IMMEDIATE_BATCH`, `CRON_NEW_BATCH`, and `CRON_RETRY_BATCH` (for example to 20 / 20 / 5).

## Local development and tests

```bash
npm ci
npm run migrate:local        # apply schema to local D1
npm run dev                  # Worker on http://127.0.0.1:8787
npm test                     # full end-to-end suite (no Cloudflare account or network needed)
```

`npm test` starts `wrangler dev` with a fresh local D1 database, a mock Bloxd upstream (`scripts/mock-upstream.mjs`) with deterministic valid, invalid, rate-limited, and flaky IDs, and a mock GitHub Contents API (`scripts/mock-github.mjs`). It then checks the scanner, search, lookup, inspection, activity, cron scheduling, retry recovery, GitHub commits, token secrecy, cooldown, restart persistence, and graceful behaviour without a GitHub token.

The mock is for testing only. It is not a copy of Bloxd.

### Verification status

| Area | Status |
|---|---|
| Worker API, D1 schema, scanner state, retry queue, lock, cooldown, cron handler | Verified by `npm test` (69 end-to-end checks plus social-hint unit checks) against local D1 |
| GitHub merge and commit logic | Verified against a mock Contents API, including conflict handling and token secrecy |
| Website pages, navigation, search, suggestions, player pages, scanner, statistics | Verified at the DOM level against the live local Worker |
| Mobile layout on iPhone Safari | Reviewed in CSS; **not visually verified** in a real browser in this environment |
| Social hint path (`POST /social/get-player-profile`) | Unit-tested (`test/social-hint.mjs`) and exercised end-to-end against the mock. **Not verified against the live Bloxd social API**; the response shape is not confirmed, so only a `username` field is used |
| Bloxd profile page parsing | **Not verified against the live bloxd.io site.** The parser is tested only against the mock. Confirm the first real scan's results on the Scanner page |
| Production deployment | Requires the Cloudflare setup above. Not yet deployed from this environment |

## Limitations

- Usernames are searchable only once their numeric ID has been scanned. There is no global username lookup.
- Activity is limited to a "last seen" time that appears on the public profile.
- Scanning speed is bounded by the scheduled batch size. The index grows over time; it does not contain all players on day one.
- Retries are capped by backoff, not by count. A persistently failing ID stays in `retry_queue` (visible in stats).
- Search uses `LIKE '%term%'`, which is fine at current scale but will need a full-text index if the directory grows very large.
- Rate limiting is per-minute and global (`INSPECT_PER_MINUTE`). There is no per-IP limit, because the Worker has no client-IP rate-limit binding configured.

## Privacy

Only public profile data is stored: numeric ID, username, public display fields when present, and timestamps.
Search queries are stored in `lookup_events` without IP addresses. No account, login, or private data is collected.

## License

See [LICENSE](LICENSE).
