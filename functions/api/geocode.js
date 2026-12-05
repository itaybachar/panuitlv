/* GET /api/geocode?q=<destination>  ->  { results: [ { lat, lon, display_name } ] }
 *
 * A thin proxy in front of OpenStreetMap's Nominatim, for two reasons:
 *   - Nominatim asks every client to identify itself in User-Agent, and a
 *     browser cannot set that header. Here we can.
 *   - Results are cached at Cloudflare's edge, which keeps us inside
 *     Nominatim's "no heavy use" policy however popular the page gets.
 *
 * Searches are clamped to a Tel Aviv–Yafo bounding box, so "הרצל" resolves in
 * the city rather than in Haifa.
 *
 * For a municipal deployment, swap the UPSTREAM block for the city's own
 * address service (tel-aviv.gov.il GIS); the response shape this function
 * returns is all the front end depends on.
 */

const VIEWBOX = '34.70,32.17,34.88,32.00'; // west,north,east,south
const CACHE_SECONDS = 60 * 60 * 24;
const MAX_QUERY = 120;

export async function onRequestGet({ request, env }) {
  const query = (new URL(request.url).searchParams.get('q') || '').trim().slice(0, MAX_QUERY);
  if (query.length < 2) {
    return json({ error: 'pass ?q=<address or place>' }, 400, 'no-store');
  }

  const upstream = new URL('https://nominatim.openstreetmap.org/search');
  upstream.searchParams.set('q', query);
  upstream.searchParams.set('format', 'jsonv2');
  upstream.searchParams.set('limit', '5');
  upstream.searchParams.set('accept-language', 'he');
  upstream.searchParams.set('countrycodes', 'il');
  upstream.searchParams.set('viewbox', VIEWBOX);
  upstream.searchParams.set('bounded', '1');

  try {
    const res = await fetch(upstream, {
      headers: {
        // Identifies this application, as Nominatim's usage policy requires.
        // GEOCODER_CONTACT is set in wrangler.toml; the fallback is for a host
        // that runs functions/ without it rather than a situation to fix here.
        'user-agent': `panui-tlv/1.0 (${env.GEOCODER_CONTACT || 'static site; no contact configured'})`,
        'accept-language': 'he',
      },
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    });
    if (!res.ok) return json({ results: [] }, 502, 'no-store');

    const results = (await res.json()).map((row) => ({
      lat: Number(row.lat),
      lon: Number(row.lon),
      display_name: row.display_name,
    }));
    return json({ results });
  } catch {
    return json({ results: [] }, 502, 'no-store');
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
