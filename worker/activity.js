// Public activity extraction.
//
// Bloxd does not publish a documented activity API. The only activity this
// directory records is a "last seen / last online" timestamp that is visibly
// printed on a public profile page with a machine-readable <time datetime>.
// If the page does not show one, no activity is invented.

const LAST_SEEN_RE = /last\s+(?:seen|online|active)[\s\S]{0,160}?<time[^>]*?datetime=["']([^"'<>]+)["']/i;

export function extractLastSeen(html) {
  if (typeof html !== 'string') return null;
  const match = html.match(LAST_SEEN_RE);
  if (!match) return null;
  const time = Date.parse(match[1]);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}
