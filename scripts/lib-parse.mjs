// Parsers for Achuzot HaHof (אחוזות החוף) public data.
// Pure string functions, no dependencies, no DOM — so they run identically in
// Node (the build script) and in a browser console (handy for spot checks).

const ENTITIES = {
  '&nbsp;': ' ', '&amp;': '&', '&quot;': '"', '&#39;': "'",
  '&lt;': '<', '&gt;': '>', '&apos;': "'",
};

/** Turn a fragment of the site's HTML into plain text, keeping block breaks. */
export function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|tr|p|div|table|span|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
    .replace(/\r/g, '');
}

const LABELS = [
  'כתובת החניון :',
  'שעות פעילות החניון :',
  'מתחם, איזור אותו משמש החניון :',
  'תעריף החניון :',
];

/** Value that follows `label`, cut off at whichever of `stopAt` comes first. */
function fieldAfter(text, label, stopAt) {
  const i = text.indexOf(label);
  if (i < 0) return null;
  let rest = text.slice(i + label.length);
  for (const stop of stopAt) {
    const j = rest.indexOf(stop);
    if (j >= 0) rest = rest.slice(0, j);
  }
  const value = rest.replace(/\s+/g, ' ').trim();
  return value || null;
}

const num = (m) => (m ? Number(m[1]) : null);

/**
 * Pull the numbers residents actually need out of the free-text tariff.
 * Everything stays nullable: the source text is prose and varies per lot, so the
 * UI always shows `text` as the authoritative version alongside these numbers.
 */
export function parseTariff(text) {
  const t = text || '';
  const bySignage = /בהתאם לשילוט במקום/.test(t);
  const free = /ללא תשלום \(יתכנו שינויים/.test(t);

  return {
    // Standard rates.
    hourly: num(t.match(/(\d+)\s*₪\s*לשעה/)),
    entry: num(t.match(/(?:כניסה חד פעמית|חד פעמי,?)\s*(\d+)\s*₪/)),
    dailyCap: num(t.match(/מקסימום ליום\s*(\d+)\s*₪/)),
    // The resident perk, in the two shapes the site uses:
    // a percentage off, or an explicit "תו אזורי" (resident permit) price.
    residentDiscountPct: num(t.match(/(\d+)%\s*הנחה לתושבי/)),
    residentHourly: num(t.match(/תו אזורי\s*([\d.]+)\s*₪\s*לשעה/)),
    residentEntry: num(t.match(/תו אזורי\s*([\d.]+)\s*₪(?!\s*לשעה)/)),
    freeMinutes: num(t.match(/עד\s*(\d+)\s*דקות ללא תשלום/)),
    free,
    bySignage: bySignage && !free,
    text: t || null,
  };
}

/** One lot's KML placemark -> a flat record. */
export function parsePlacemark(block) {
  const desc = (block.match(/<description>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/) || [])[1] || '';
  const id = Number((desc.match(/ParkingDetails\/\?ID=(\d+)/) || [])[1]);
  if (!id) return null;

  const coords = ((block.match(/<coordinates>([^<]+)<\/coordinates>/) || [])[1] || '').trim().split(',');
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const text = htmlToText(desc);
  const name = htmlToText((desc.match(/<b>([\s\S]*?)<\/b>/) || [])[1] || '').replace(/\s+/g, ' ').trim() || null;

  return {
    id,
    name,
    lat,
    lng,
    address: fieldAfter(text, LABELS[0], LABELS.slice(1)),
    hours: fieldAfter(text, LABELS[1], LABELS.slice(2)),
    area: fieldAfter(text, LABELS[2], LABELS.slice(3)),
    tariffText: fieldAfter(text, LABELS[3], []),
  };
}

/** Split the KML feed into per-lot records, merging the extra entrance pins. */
export function parseKml(kml) {
  const byId = new Map();
  for (const block of kml.split('<Placemark>').slice(1)) {
    const lot = parsePlacemark(block);
    if (!lot) continue;
    const existing = byId.get(lot.id);
    if (existing) {
      // Several placemarks share one lot id — they are separate entrances.
      existing.entrances.push({ lat: lot.lat, lng: lot.lng });
    } else {
      byId.set(lot.id, { ...lot, entrances: [{ lat: lot.lat, lng: lot.lng }] });
    }
  }
  return [...byId.values()];
}

/** Extras that only exist on a lot's own page: capacity, the discount badge, etc. */
export function parseDetailsPage(html) {
  const zones = (html.match(/חניון קרוב לבית<\/b><br\s*\/?>([\d,\s]+)/) || [])[1];
  return {
    spaces: num(html.match(/מקומות חנייה בחניון:\s*(\d+)/)),
    accessible: /החניון מונגש לנכים/.test(html),
    residentDiscountPct: num(html.match(/בסך\s*(\d+)%\s*מהתעריף/)),
    nearHomeZones: zones ? zones.split(',').map((z) => z.trim()).filter(Boolean) : [],
  };
}

const STATUS_BY_ICON = {
  panui: 'available',  // פנוי
  meat: 'few',         // מעט מקומות
  male: 'full',        // מלא
  sagur: 'closed',     // סגור
  pail: 'open',        // פעיל — operating, but this lot reports no live count
};

/**
 * Live occupancy, as published on a lot's page under "תפוסת החניון עכשיו".
 * `raw` is kept so an unfamiliar icon degrades to "unknown" instead of lying.
 */
export function parseStatus(html) {
  const anchor = html.indexOf('lblAhuzotIDStat');
  if (anchor < 0) return { status: 'unknown', raw: null, at: null };
  const window = html.slice(anchor, anchor + 900);
  const raw = (window.match(/ParkingIcons\/([A-Za-z0-9_]+)\.png/) || [])[1] || null;
  const at = (window.match(/dir="ltr">\s*([^<]+?)\s*</) || [])[1] || null;
  return { status: STATUS_BY_ICON[raw] || 'unknown', raw, at };
}
