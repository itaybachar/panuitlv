/* GET /api/suggest?q=<prefix>  ->  Photon's FeatureCollection, unchanged
 *
 * A caching proxy in front of Photon, the type-ahead geocoder. The response
 * body is passed through verbatim so the client keeps parsing exactly what it
 * parsed when it called Photon directly; only the URL in front of it changed.
 *
 * Why this exists at all, given the browser *can* call Photon directly:
 *
 *   - Autocomplete is the one request a user waits on keystroke-by-keystroke,
 *     and prefixes repeat enormously. Everyone typing "רוטשילד" sends ר, רו,
 *     רוט, רוטש... and so does the next person. Cached at the edge, the
 *     overwhelming majority of those are answered in the same city as the
 *     user, without troubling Photon at all.
 *   - Photon is a free public service run on donated hardware. Sending it one
 *     request per keystroke per user is the kind of traffic that gets a free
 *     service withdrawn. This is the polite way to use it.
 *   - It removes a third-party origin from the page's connect-src, so the CSP
 *     gets strictly tighter.
 *
 * The bounding box, result limit and language live HERE rather than in the
 * query string the client sends. That is deliberate: the request URL is the
 * cache key, so the fewer things that vary, the higher the hit rate. A client
 * that passed its own bbox would fragment the cache for no benefit — the box
 * is a property of the city, not of the caller.
 *
 * CACHE_SECONDS is long because the answer genuinely is: street names in Tel
 * Aviv-Yafo do not change hourly, and a stale suggestion is a suggestion that
 * still resolves to the right place. This is the opposite of /api/status,
 * where 30s is already a compromise.
 */

const UPSTREAM = 'https://photon.komoot.io/api/';
const BBOX = '34.70,32.00,34.88,32.17';  // minLon,minLat,maxLon,maxLat
const ANCHOR = { lat: '32.0775', lon: '34.7820' };
const LIMIT = '12';
const CACHE_SECONDS = 60 * 60 * 24 * 7;
const MIN_QUERY = 2;
const MAX_QUERY = 120;
const TIMEOUT_MS = 5000;

export async function onRequestGet({ request }) {
  // Collapse whitespace as well as trimming it: "בן  יהודה" and "בן יהודה"
  // are the same lookup, and letting them be two cache entries halves the hit
  // rate on exactly the queries people retype most.
  const query = (new URL(request.url).searchParams.get('q') || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_QUERY);

  if (query.length < MIN_QUERY) {
    return json({ features: [] }, 400, 'no-store');
  }

  const upstream = new URL(UPSTREAM);
  upstream.searchParams.set('q', query);
  upstream.searchParams.set('lang', 'default');
  upstream.searchParams.set('limit', LIMIT);
  upstream.searchParams.set('bbox', BBOX);
  upstream.searchParams.set('lat', ANCHOR.lat);
  upstream.searchParams.set('lon', ANCHOR.lon);

  try {
    const res = await fetch(upstream, {
      headers: { 'accept-language': 'he' },
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // An upstream failure is not cacheable: a five-minute outage must not
    // become a week of empty suggestion lists for that prefix.
    if (!res.ok) return json({ features: [] }, 502, 'no-store');

    return json(await res.json());
  } catch {
    return json({ features: [] }, 502, 'no-store');
  }
}

function json(body, status = 200, cache = `public, max-age=${CACHE_SECONDS}`) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache,
      'access-control-allow-origin': '*',
    },
  });
}
