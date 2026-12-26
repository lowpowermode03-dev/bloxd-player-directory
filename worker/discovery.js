// Numeric ID discovery frontier.
//
// scan_cursor : next numeric ID that has never been checked.
// queue_end   : exclusive upper bound of IDs that have been queued.
// Pending IDs are cursor..queue_end-1. Because the cursor only moves forward
// over contiguous ranges, no ID is scanned twice by new-ID work.

import { getStates } from './database.js';

export async function loadFrontier(env) {
  const states = await getStates(env, ['scan_cursor', 'queue_end']);
  const cursor = Number(states.scan_cursor ?? 1);
  const queueEnd = Math.max(Number(states.queue_end ?? cursor), cursor);
  return { cursor, queueEnd };
}

// Queues up to `count` more IDs, respecting the pending cap and MAX_ID.
export async function enqueue(env, cfg, count) {
  const frontier = await loadFrontier(env);
  const pending = frontier.queueEnd - frontier.cursor;
  const room = Math.max(0, cfg.maxPending - pending);
  const roomToMax = Math.max(0, cfg.maxId + 1 - frontier.queueEnd);
  const add = Math.max(0, Math.min(count, room, roomToMax));
  if (add > 0) {
    await env.DB.prepare(
      "INSERT INTO discovery_state (key, value, updated_at) VALUES ('queue_end', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
      .bind(String(frontier.queueEnd + add), new Date().toISOString())
      .run();
  }
  return {
    added: add,
    pending_before: pending,
    pending_after: pending + add,
    capped: add < count,
  };
}

// The contiguous block of IDs the next scan should check.
export function sliceFrontier(frontier, count, cfg) {
  const end = Math.min(frontier.cursor + count, frontier.queueEnd, cfg.maxId + 1);
  const ids = [];
  for (let id = frontier.cursor; id < end; id++) ids.push(id);
  return ids;
}
