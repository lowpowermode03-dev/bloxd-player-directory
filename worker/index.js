// Cloudflare Worker entry point.
// - /api/*  : REST API (see router.js)
// - scheduled: */30 * * * * background scanning (see scanner.js)
// - anything else, including "/", returns HTTP 404 by design. The website lives on Cloudflare Pages.

import { handleApi } from './router.js';
import { ensureReady } from './database.js';
import { runScheduled } from './scanner.js';
import { log, errMessage, redact } from './utils.js';

const NOT_FOUND = () =>
  new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return handleApi(request, env, url, ctx);
    }
    return NOT_FOUND();
  },

  async scheduled(event, env, ctx) {
    try {
      await ensureReady(env);
    } catch (error) {
      log('error', 'scheduled_init_failed', { error: redact(errMessage(error), env) });
      return;
    }
    ctx.waitUntil(runScheduled(env));
  },
};
