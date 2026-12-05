/* GET /api/status?ids=1,2,3  ->  { lots: { "1": { status, at } } }
 *
 * Achuzot HaHof publishes "תפוסת החניון עכשיו" as an icon on each lot's page
 * and nowhere else, so this reads those pages for the lots the user can
 * actually see. A Cloudflare Pages Function rather than a browser fetch,
 * because ahuzot.co.il sends no CORS headers.
 *
 * Cheap by design: at most MAX_IDS upstream requests, each served from
 * Cloudflare's edge cache for CACHE_SECONDS, so a busy afternoon costs the
 * source site about two requests per lot per minute no matter the traffic.
 *
 * Why 30s against a source that only changes once a minute: our cache window
 * lands at an arbitrary phase relative to theirs, so a 60s cache would add up
 * to a full extra minute of staleness. Halving it halves that penalty, and the
 * extra upstream request per lot per minute costs nothing.
 *
 * MAX_IDS also keeps us under the 50-subrequest cap a Worker invocation has on
 * Cloudflare's free plan — worth remembering if you ever raise it.
 */

const BASE = 'https://www.ahuzot.co.il/Parking/ParkingDetails/?ID=';
const MAX_IDS = 20;
const CACHE_SECONDS = 30;

/* Upstream is usually 100–500ms per lot, but a few requests hang for 20s or
 * more — ahuzot.co.il appears to rate-limit bursts. Without a cap, Promise.all
 * makes every lot in the batch wait for the worst one, so a single bad lot
 * turned an eight-lot poll into a 20-second stall and the whole list of chips
 * appeared at once, late. A lot that misses its slot comes back `unknown`, and
 * the client re-asks it shortly after, by which time the edge cache or the
 * origin has usually recovered. Better eight chips in two seconds with one
 * gap than eight chips in twenty. */
const LOT_TIMEOUT_MS = 6000;

const STATUS_BY_ICON = {
  panui: 'available',  // פנוי
  meat: 'few',         // מעט מקומות
  male: 'full',        // מלא
  sagur: 'closed',     // סגור
  pail: 'open',        // פעיל — open, but this lot reports no live count
};

/* Two very different things used to arrive as a bare `unknown`: a page we read
 * fine that carries no occupancy icon, and a page we never managed to read.
 * The first is a fact about the lot, the second is a fact about our luck, and
 * the client has to tell them apart — otherwise one timed-out request makes a
 * perfectly well-monitored lot look like it has no sensor. `reason` says which.
 */
function parseStatus(html) {
  const anchor = html.indexOf('lblAhuzotIDStat');
  if (anchor < 0) return { status: 'unknown', at: null, reason: 'no-icon' };
  const block = html.slice(anchor, anchor + 900);
  const icon = (block.match(/ParkingIcons\/([A-Za-z0-9_]+)\.png/) || [])[1];
  const status = STATUS_BY_ICON[icon] || 'unknown';
  return {
    status,
    at: (block.match(/dir="ltr">\s*([^<]+?)\s*</) || [])[1] || null,
    ...(status === 'unknown' ? { reason: 'no-icon' } : {}),
  };
}

export async function onRequestGet({ request }) {
  const ids = [...new Set((new URL(request.url).searchParams.get('ids') || '')
    .split(',')
    .map((value) => Number.parseInt(value, 10))
    .filter((id) => Number.isInteger(id) && id > 0 && id < 100000))]
    .slice(0, MAX_IDS);

  if (!ids.length) {
    return json({ error: 'pass ?ids=<comma-separated lot ids>' }, 400, 'no-store');
  }

  const entries = await Promise.all(ids.map(async (id) => {
    try {
      const res = await fetch(BASE + id, {
        headers: { 'accept-language': 'he' },
        cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
        signal: AbortSignal.timeout(LOT_TIMEOUT_MS),
      });
      if (!res.ok) return [id, { status: 'unknown', at: null, reason: 'unreachable' }];
      return [id, parseStatus(await res.text())];
    } catch {
      // Timed out or refused — says nothing about whether the lot reports.
      return [id, { status: 'unknown', at: null, reason: 'unreachable' }];
    }
  }));

  return json({ fetched: new Date().toISOString(), lots: Object.fromEntries(entries) });
}

function json(body, status = 200, cache = `public, max-age=${CACHE_SECONDS}`) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache,
      // Open on purpose: the data is public and this lets the Tel Aviv app,
      // or any other client, reuse the endpoint.
      'access-control-allow-origin': '*',
    },
  });
}
