/* Achuzot HaHof parking finder — one file, no build step, no framework.
 *
 * Flow: pick a destination (typed address, a suggestion, or device location) ->
 * rank the lots by walking distance -> show price for a Tel Aviv resident ->
 * pull live occupancy for the handful of lots on screen.
 *
 * Three network dependencies, all optional:
 *   api/status    Cloudflare Pages Function, live occupancy (../functions).
 *                 No fallback is possible: ahuzot.co.il sends no CORS headers,
 *                 so a browser cannot read it. The chips simply go away.
 *   api/suggest   Cloudflare Pages Function, cached Photon proxy — falls back
 *                 to calling Photon straight from the browser
 *   api/geocode   Cloudflare Pages Function, Nominatim proxy — falls back to
 *                 calling Nominatim straight from the browser
 * Without any of them the app still loads, lists and prices all 88 lots, and
 * both geocoders stay reachable: the functions are a cache and a courtesy to
 * the services behind them, never a single point of failure.
 */

const TLV = { lat: 32.0775, lng: 34.7820 };
const NEAREST_COUNT = 8;              // lots listed for a destination

/* Walking speed and the straight-line-to-pavement correction.
 *
 * We measure straight-line distance to the lot's nearest entrance, which is
 * free and instant but always shorter than the walk. Checked against real
 * pedestrian routes (Valhalla on OSM data) for 20 lot/destination pairs under
 * 1.8 km across four parts of the city: the route is 1.05x to 3.05x the
 * straight line, median 1.44. Walking speed came out at 82 m/min, so the old
 * 80 was fine — it was the distance that was understated, by a quarter on
 * average and far more where a railway or a superblock forces a detour.
 *
 * 1.45 is the median rather than the 1.53 mean: the mean is dragged up by a
 * few severe-barrier cases, and inflating every ordinary walk to cover them
 * would be its own kind of wrong. Distances are shown as approximate.
 */
const WALK_METRES_PER_MIN = 82;
const WALK_DETOUR = 1.45;

/* Achuzot republishes occupancy once a minute (measured: the timestamp they
 * print moves in whole-minute steps, 30–90s behind real time). So a one-minute
 * poll is the ceiling — anything faster just re-reads identical bytes. */
const STATUS_TTL_MS = 60 * 1000;      // consider what we hold stale after this
const STATUS_POLL_MS = 60 * 1000;     // ...and re-ask, but only while visible
const FRESHNESS_TICK_MS = 15 * 1000;  // how often the "checked N ago" label redraws
const RATE_TICK_MS = 30 * 1000;       // how often we re-check which tariff is in force
const STALE_AFTER_MS = 3 * 60 * 1000; // past this the label turns amber
const MAX_STATUS_FAILURES = 3;        // consecutive failures before we stop claiming to know

/* A lot that answers "no reading" is usually a lot whose upstream request ran
 * out of time, not a lot without a sensor — so one empty answer is not a
 * verdict. We keep saying "checking" and ask again soon, and only call it
 * genuinely unmonitored after STATUS_MISS_LIMIT answers in a row say nothing.
 * That verdict then expires, so a lot whose feed comes back is picked up. */
const STATUS_MISS_LIMIT = 2;   // ...when the page loaded and carried no icon
const STATUS_UNREACHABLE_LIMIT = 6;        // ...when we never got through at all
const STATUS_RETRY_MS = 6 * 1000;          // re-ask a lot that came back empty
const STATUS_WRITEOFF_MS = 10 * 60 * 1000; // ...and re-check a written-off lot this often
const AD_HOC_TIMEOUT_MS = 8 * 1000;        // cap on a single-lot fetch from an opened pin

/* ahuzot.co.il answers one lot in 80 ms and the next in 15 s, and sometimes
 * not at all — in which case that lot comes back "unknown". Treating that as
 * "no occupancy" makes a chip blink out and return on the next poll, which
 * looks broken and is a claim we never meant to make: the lot did not become
 * unknown, *our request* failed. So keep the last real reading for a while
 * and let it age out, rather than flickering. */
const STATUS_HOLD_MS = 5 * 60 * 1000;

/* Type-ahead. Photon is OpenStreetMap's own autocomplete geocoder: free, no
 * key, CORS-open, and it answers in Hebrew when asked for the default name.
 * SUGGEST_DEBOUNCE_MS is a courtesy to a volunteer-run service as much as a
 * performance choice — one request per pause, not one per keystroke. */
const PHOTON = 'https://photon.komoot.io/api/';
const TLV_BBOX = '34.70,32.00,34.88,32.17';  // minLon,minLat,maxLon,maxLat
const SUGGEST_DEBOUNCE_MS = 180;
const SUGGEST_MIN_CHARS = 2;
const SUGGEST_COUNT = 6;

const el = {
  form: document.getElementById('search-form'),
  q: document.getElementById('q'),
  suggest: document.getElementById('suggest'),
  geo: document.getElementById('use-location'),
  resident: document.getElementById('resident'),
  onlyDiscount: document.getElementById('only-discount'),
  state: document.getElementById('state'),
  freshness: document.getElementById('freshness'),
  results: document.getElementById('results'),
  dataDate: document.getElementById('data-date'),
  loader: document.getElementById('loader'),
  loaderArt: document.getElementById('loader-art'),
  loaderText: document.getElementById('loader-text'),
  loaderSub: document.getElementById('loader-sub'),
  loaderRetry: document.getElementById('loader-retry'),
  facts: document.getElementById('facts'),
  factTotal: document.getElementById('fact-total'),
  factPerk: document.getElementById('fact-perk'),
};

const state = {
  lots: [],
  destination: null,   // { lat, lng, label }
  shown: [],           // the lots currently listed, in order
  status: new Map(),   // lot id -> { status, at, seenAt } — real readings only
  statusMiss: new Map(), // lot id -> { count, at } — consecutive empty answers

  statusFetchedAt: 0,
  statusAvailable: true,
  statusInFlight: false,
  statusAbort: null,   // cancels an in-flight poll that a new search supersedes
  statusIds: '',       // the lot ids that in-flight poll is for
  statusAdHoc: new Set(), // single lots being fetched because a pin was opened
  lingerTimer: null,
  lingerCap: null,
  lingerHide: null,
  statusTimer: null,
  freshnessTimer: null,
  missTimer: null,     // ticker re-asking lots whose last answer was empty
  statusFailures: 0,
  markers: new Map(),  // lot id -> L.Marker
  destMarker: null,
  activeId: null,
  suggestions: [],
  suggestIndex: -1,
  suggestTimer: null,
  suggestAbort: null,
  suggestSeq: 0,       // bumped whenever a late reply must be ignored
  suggestProxy: true,  // cleared for good if /api/suggest isn't deployed here
  lastSearch: null,    // retried by the loader's "try again" button
};

/* ------------------------------------------------------------------ helpers */

const fmt = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 });
const money = (n) => `${fmt.format(n)} ₪`;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Is this node inside `selector`? `closest` only exists on Elements, and an
 *  event target is not always one — document and text nodes reach here too. */
const within = (node, selector) =>
  Boolean(node instanceof Element ? node.closest(selector) : null);

/** Metres between two points (haversine — plenty accurate at city scale). */
function distance(a, b) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Distance to the closest entrance of a lot (some lots have several). */
function distanceToLot(lot, point) {
  const points = lot.entrances?.length ? lot.entrances : [{ lat: lot.lat, lng: lot.lng }];
  return Math.min(...points.map((p) => distance(p, point)));
}

/** Straight-line metres -> the distance actually walked, approximately. */
const walkMetres = (metres) => metres * WALK_DETOUR;

const walkMinutes = (metres) => Math.max(1, Math.round(walkMetres(metres) / WALK_METRES_PER_MIN));

function formatDistance(metres) {
  const walk = walkMetres(metres);
  return walk < 950
    ? `~${Math.round(walk / 10) * 10} מ׳`
    : `~${fmt.format(walk / 1000)} ק״מ`;
}

/* Everything here is Achuzot HaHof's 88 lots, all inside Tel Aviv–Yafo. A
 * destination well outside the city is not a search we can answer: ranking
 * still "works", so without this check the app cheerfully reported the nearest
 * lot to Haifa as a 112 km walk, with the destination pin clamped off-screen
 * by the map's own bounds. Say we can't help instead. The radius is generous
 * on purpose — Bat Yam and Ramat Gan are a plausible walk-or-short-drive and
 * should still get an answer. */
const SERVICE_RADIUS_M = 15000;

const outsideServiceArea = (point) => distance(point, TLV) > SERVICE_RADIUS_M;

const hasResidentPerk = (lot) =>
  Boolean(lot.price.residentDiscountPct || lot.price.residentHourly || lot.price.residentEntry);

/** What a resident actually pays, derived from whichever form the data uses. */
function residentPrice(price) {
  const pct = price.residentDiscountPct;
  if (pct) {
    const off = (n) => (n == null ? null : Math.round(n * (1 - pct / 100) * 10) / 10);
    return { hourly: off(price.hourly), entry: off(price.entry), pct };
  }
  if (price.residentHourly || price.residentEntry) {
    return { hourly: price.residentHourly, entry: price.residentEntry, pct: null };
  }
  return null;
}

/* ------------------------------------------------- which of the two rates now
 *
 * Achuzot HaHof charge two different rates at the same lot:
 *
 *   - a per-hour rate ("תעריף שעתי") during the working day, billed by the
 *     actual minutes parked;
 *   - a flat one-time entry fee ("תעריף לכניסה חד פעמית") the rest of the
 *     time — evenings, nights, Saturdays, holidays and holiday eves.
 *
 * The switch-over is per lot, not citywide: Golda turns flat at 16:00, most
 * lots at 18:00, a couple at 21:00 or 22:00, and some count Friday as a
 * working day while others do not. Their own tariffs page says only that the
 * rates are "as per the signage at the lot", so the lot's own tariff text is
 * the authority — we read the window out of it instead of hardcoding one
 * schedule that would be wrong for most lots.
 */
const HEB_DAY = { א: 0, ב: 1, ג: 2, ד: 3, ה: 4, ו: 5, ש: 6 };
const GERESH = "[`'׳’‘]?";
const ISRAEL_TZ = 'Asia/Jerusalem';

/** Day-of-week and minutes-since-midnight in Israel, whatever the device is set to. */
const israelClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: ISRAEL_TZ,
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function israelNow() {
  const part = {};
  for (const piece of israelClock.formatToParts(new Date())) part[piece.type] = piece.value;
  return {
    day: WEEKDAY_INDEX[part.weekday],
    minutes: (Number(part.hour) % 24) * 60 + Number(part.minute),
  };
}

const hhmm = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** The windows in which the hourly rate applies. Entry fee covers the rest. */
function parseHourlyWindows(text) {
  if (!text) return null;
  // Scope to the hourly clause: the entry clause repeats the same day words.
  const cut = text.search(/כניסה חד פעמית/);
  const head = cut > 0 ? text.slice(0, cut) : text;
  if (!/שעתי/.test(head)) return null;

  const windows = [];
  const days = head.match(new RegExp(`בימים\\s*(.)${GERESH}\\s*[-–]\\s*(.)${GERESH}`));
  const span = head.match(/בין השעות\s*(\d{1,2}):(\d{2})\D*?עד\s*(\d{1,2}):(\d{2})/);
  if (days && span) {
    const first = HEB_DAY[days[1]];
    const last = HEB_DAY[days[2]];
    if (first != null && last != null) {
      const run = [];
      for (let d = first; run.length < 7; d = (d + 1) % 7) {
        run.push(d);
        if (d === last) break;
      }
      windows.push({
        days: run,
        from: Number(span[1]) * 60 + Number(span[2]),
        to: Number(span[3]) * 60 + Number(span[4]),
      });
    }
  }

  // A handful of lots carve Friday out with its own shorter window.
  const friday = head.match(/ובימי שישי\D*(\d{1,2}):(\d{2})\D*?עד\s*(\d{1,2}):(\d{2})/);
  if (friday) {
    for (const window of windows) window.days = window.days.filter((d) => d !== 5);
    windows.push({
      days: [5],
      from: Number(friday[1]) * 60 + Number(friday[2]),
      to: Number(friday[3]) * 60 + Number(friday[4]),
    });
  }

  const usable = windows.filter((window) => window.days.length);
  return usable.length ? usable : null;
}

const windowCache = new Map();
function hourlyWindows(lot) {
  if (!windowCache.has(lot.id)) windowCache.set(lot.id, parseHourlyWindows(lot.price.text));
  return windowCache.get(lot.id);
}

/**
 * Which rate a driver arriving now would pay: 'hourly', 'entry', or null when
 * the lot has only one rate or its text does not spell the window out.
 *
 * Holidays and holiday eves are charged the entry fee, and nothing in the feed
 * tells us the Hebrew calendar, so on a working-day window we say so in the
 * note rather than claim more certainty than we have.
 */
function activeRate(lot, now) {
  const p = lot.price;
  if (p.hourly == null || p.entry == null) return null;
  const windows = hourlyWindows(lot);
  if (!windows) return null;

  const clock = now || israelNow();
  const open = windows.find(
    (window) =>
      window.days.includes(clock.day) && clock.minutes >= window.from && clock.minutes < window.to,
  );
  if (open) return { kind: 'hourly', until: open.to };

  // Next hourly window start, so we can say when the flat rate stops applying.
  let next = null;
  for (let ahead = 0; ahead < 8 && next == null; ahead += 1) {
    const day = (clock.day + ahead) % 7;
    for (const window of windows) {
      if (!window.days.includes(day)) continue;
      if (ahead === 0 && clock.minutes >= window.from) continue;
      next = window.from;
      break;
    }
  }
  return { kind: 'entry', until: next };
}

const STATUS_LABEL = {
  available: 'פנוי',
  few: 'מעט מקומות',
  full: 'מלא',
  open: 'פעיל',
  closed: 'סגור',
  unknown: '',
};

/* ------------------------------------------------------- loading / feedback
 *
 * Two surfaces, always in agreement:
 *   the state line  inside the search card, above the map, never off screen
 *   the map loader  the line-art drawing, for waits the user is waiting *on*
 *
 * setState is the only way either changes, so "searching", "found" and
 * "failed" can never contradict each other.
 */
function setState(kind, html, { loader = null, sub = '', retry = false } = {}) {
  el.state.dataset.state = kind;
  el.state.innerHTML = html;

  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'state__retry';
    button.textContent = 'נסו שוב';
    button.addEventListener('click', retrySearch);
    el.state.append(document.createTextNode(' '), button);
  }

  el.form.dataset.busy = String(kind === 'busy');

  if (loader === null) {
    el.loader.hidden = true;
    el.loader.removeAttribute('data-anim');
    return;
  }

  el.loader.hidden = false;
  el.loader.dataset.kind = kind === 'error' ? 'error' : 'busy';
  setLoaderAnim(kind === 'error' ? 'once' : 'run');
  el.loaderText.textContent = loader;
  el.loaderSub.textContent = sub;
  el.loaderRetry.hidden = !retry;
}

function retrySearch() {
  if (state.lastSearch === 'geolocate') return locate();
  if (state.lastSearch) return runSearch(state.lastSearch);
  return boot();
}

el.loaderRetry.addEventListener('click', retrySearch);

/** "run" loops while we wait; "once" draws a single time and holds.
 *  Re-applying the same mode has to restart it, hence the reflow. */
function setLoaderAnim(mode) {
  el.loader.removeAttribute('data-anim');
  void el.loaderArt.getBoundingClientRect();   // force a reflow so the restart takes
  el.loader.dataset.anim = mode;
}

// The one bit of play: tap the drawing and it draws itself again — in
// whichever mode it is already in, so a failure replays once, not forever.
el.loaderArt.addEventListener('click', (event) => {
  event.stopPropagation();
  setLoaderAnim(el.loader.dataset.anim || 'run');
});

/* Picking a suggestion needs no geocoding — the coordinates came with it, so
 * the list appears instantly and the app can feel like it did nothing. Hold
 * the drawing over the map for a beat: it is the moment the app says "heard
 * you", and the occupancy behind it really is still loading. Floor so the
 * animation reads, cap so a ready result is never held hostage to decoration. */
const PICK_LOADER_MIN_MS = 850;
const PICK_LOADER_MAX_MS = 2600;   // one full pass of the drawing

function showBusyLoader(text, sub = '') {
  el.loader.hidden = false;
  el.loader.dataset.kind = 'busy';
  setLoaderAnim('run');
  el.loaderText.textContent = text;
  el.loaderSub.textContent = sub;
  el.loaderRetry.hidden = true;
}

function hideLoader() {
  if (el.loader.dataset.kind === 'error') return;   // a real failure owns it now
  el.loader.hidden = true;
  el.loader.removeAttribute('data-anim');
}

function lingerLoader(label) {
  showBusyLoader('מאתרים חניונים פנויים…', label);
  const started = Date.now();

  const finish = () => {
    clearTimeout(state.lingerTimer);
    state.lingerTimer = setTimeout(hideLoader,
      Math.max(0, PICK_LOADER_MIN_MS - (Date.now() - started)));
  };

  // Whichever happens first: occupancy arrives (paintStatus calls this), or
  // we stop waiting.
  state.lingerHide = finish;
  clearTimeout(state.lingerCap);
  state.lingerCap = setTimeout(() => {
    state.lingerHide = null;
    finish();
  }, PICK_LOADER_MAX_MS);
}

/** The overlay must never be something the user is stuck behind — the map is
 *  still usable underneath, whether we failed or are simply slow. */
function dismissLoader() {
  el.loader.hidden = true;
  el.loader.removeAttribute('data-anim');
}

/** Only clear an error overlay on retype; a running search keeps its loader. */
function dismissErrorLoader() {
  if (el.loader.dataset.kind !== 'error') return;
  dismissLoader();
}

el.loader.addEventListener('click', (event) => {
  if (!event.target.closest('.loader__retry')) dismissLoader();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.loader.hidden) dismissLoader();
});

/* --------------------------------------------------------------------- map */

const map = L.map('map', {
  center: [TLV.lat, TLV.lng],
  zoom: 13,
  zoomControl: true,
  // The map sits inside a scrolling page, so the wheel scrolls the page until
  // the user actually engages with the map.
  scrollWheelZoom: false,
  // Keep the whole city reachable but stop people from drifting to Berlin.
  maxBounds: [[31.95, 34.65], [32.25, 34.95]],
  maxBoundsViscosity: 0.7,
});

/* Wheel zoom starts off so the page scrolls past the map, and turns on once
 * the user engages with it. It used to turn off again on every `mouseout` —
 * which Leaflet fires when the pointer crosses onto a marker or popup, so
 * zooming died mid-gesture. Only leaving the map for somewhere else on the
 * page should switch it back off. */
map.on('click focus', () => map.scrollWheelZoom.enable());
map.getContainer().addEventListener('pointerleave', () => map.scrollWheelZoom.disable());

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);

// The map shares a grid row with a column that grows as results render.
new ResizeObserver(() => map.invalidateSize()).observe(document.getElementById('map'));

/** Popup for a lot, including its live occupancy chip when we have one. */
function popupHtml(lot) {
  const where = [lot.address, lot.hours].filter(Boolean).join(' · ');
  const chip = chipHtml(lot);
  return `<b>חניון ${escapeHtml(lot.name)}</b>` +
    (where ? `<span class="popup__where">${escapeHtml(where)}</span>` : '') +
    (chip ? `<div>${chip}</div>` : '');
}

function iconFor(lot, rank) {
  const status = state.status.get(lot.id)?.status;
  return rank
    ? L.divIcon({
        className: '',
        html: `<div class="pin pin--${status || 'plain'}">${rank}</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
      })
    // Lots outside the ranked list start plain — we deliberately don't fetch
    // occupancy for all 88 — but once one has been opened and asked about,
    // its dot carries the answer like any other.
    : L.divIcon({
        className: '',
        html: `<div class="dot dot--${status || 'plain'}"></div>`,
        iconSize: [11, 11],
        iconAnchor: [6, 6],
      });
}

/**
 * Create the 88 markers, once.
 *
 * The lot set never changes during a session — only which lots are ranked,
 * and what we know about them. Rebuilding the markers on every render tore
 * down any popup the user had open and threw away the map's own state, so a
 * filter checkbox would shut the popup you were reading. Everything that does
 * change is applied by paintMarkers, in place.
 */
function ensureMarkers() {
  if (state.markers.size) return;

  for (const lot of state.lots) {
    const marker = L.marker([lot.lat, lot.lng], {
      icon: iconFor(lot, null),
      title: `חניון ${lot.name}`,
      keyboard: false,
    })
      .addTo(map)
      .bindPopup(popupHtml(lot));

    marker.on('click', () => focusLot(lot.id, { fromMap: true }));
    // Opening a pin is the user asking about that specific lot, so that is
    // when we go and find out — rather than fetching all 88 up front.
    marker.on('popupopen', () => loadStatusForLot(lot.id));
    state.markers.set(lot.id, marker);
  }
}

/** Apply rank and occupancy to the existing markers, without replacing them. */
function paintMarkers() {
  const ranked = new Map(state.shown.map((lot, i) => [lot.id, i + 1]));

  for (const [id, marker] of state.markers) {
    const lot = state.lots.find((l) => l.id === id);
    if (!lot) continue;
    const rank = ranked.get(id);
    marker.setIcon(iconFor(lot, rank));
    marker.setZIndexOffset(rank ? 1000 - rank : 0);
    const popup = marker.getPopup();
    const html = popupHtml(lot);
    if (popup && popup.getContent() !== html) popup.setContent(html);
  }
}

function focusLot(id, { fromMap = false } = {}) {
  state.activeId = id;
  for (const card of el.results.children) {
    card.classList.toggle('is-active', Number(card.dataset.id) === id);
  }

  const card = el.results.querySelector(`[data-id="${id}"]`);
  if (card && fromMap) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  if (!fromMap) {
    const marker = state.markers.get(id);
    if (marker) {
      map.panTo(marker.getLatLng());
      marker.openPopup();
    }
  }
}

/* ----------------------------------------------------------------- rendering */

/** The one price line a resident reads first. */
function priceHtml(lot) {
  const p = lot.price;
  if (p.free) return '<div class="price"><span class="price__now">ללא תשלום</span></div>';
  if (p.bySignage || (p.hourly == null && p.entry == null)) {
    return '<div class="price"><span class="price__plain">תעריף לפי השילוט בחניון</span></div>';
  }

  const resident = el.resident.checked ? residentPrice(p) : null;
  const active = activeRate(lot);

  const rate = (kind, full, discounted, unit) => {
    if (full == null) return null;
    const dim = active && active.kind !== kind;
    const amount = discounted != null && discounted !== full
      ? `<span class="price__now">${money(discounted)}</span>` +
        `<span class="price__unit"> ${unit}</span>` +
        `<span class="price__was">${money(full)}</span>`
      : `<span class="price__now">${money(full)}</span><span class="price__unit"> ${unit}</span>`;
    // Dimming alone is easy to miss on a quick scan, so the rate that is not
    // in force is also labelled outright.
    const tag = dim ? '<span class="price__tag">לא כעת</span>' : '';
    return `<span class="price__rate${dim ? ' price__rate--off' : ''}">${amount}${tag}</span>`;
  };

  const hourly = rate('hourly', p.hourly, resident?.hourly, 'לשעה');
  const entry = rate('entry', p.entry, resident?.entry, 'לכניסה');

  // The rate that applies right now leads; the other follows, greyed out.
  const order = active?.kind === 'entry' ? [entry, hourly] : [hourly, entry];
  const rates = order.filter(Boolean).join('<span class="price__unit"> · </span>');

  return `<div class="price">${rates}${rateNoteHtml(active)}</div>`;
}

/** One line saying which rate is live and when it changes. */
function rateNoteHtml(active) {
  if (!active) return '';
  if (active.kind === 'hourly') {
    const until = active.until != null ? ` עד ${hhmm(active.until)}` : '';
    return `<span class="price__when" title="בערבי חג, בחגים ובשבת חל תעריף הכניסה החד-פעמית">` +
      `עכשיו תעריף שעתי${until}</span>`;
  }
  const until = active.until != null ? ` עד ${hhmm(active.until)}` : '';
  return `<span class="price__when">עכשיו תעריף כניסה חד-פעמית${until}</span>`;
}

function badgesHtml(lot) {
  const p = lot.price;
  const badges = [];

  if (p.residentDiscountPct) badges.push(`<span class="badge badge--perk">הנחת תושב ${p.residentDiscountPct}%</span>`);
  else if (p.residentHourly || p.residentEntry) badges.push('<span class="badge badge--perk">תעריף תו אזורי</span>');

  if (p.free) badges.push('<span class="badge badge--free">חניה חופשית</span>');
  if (p.freeMinutes) badges.push(`<span class="badge">${p.freeMinutes} דק׳ ראשונות ללא תשלום</span>`);
  if (p.dailyCap) badges.push(`<span class="badge">מקסימום ${money(p.dailyCap)} ליום</span>`);
  if (lot.spaces) badges.push(`<span class="badge">${fmt.format(lot.spaces)} מקומות</span>`);

  return badges.length ? `<div class="badges">${badges.join('')}</div>` : '';
}

function chipHtml(lot) {
  if (!state.statusAvailable) return '';

  const live = state.status.get(lot.id);
  if (live) {
    const label = STATUS_LABEL[live.status];
    if (!label) return '';
    const when = live.at ? ` title="עודכן ${escapeHtml(live.at)}"` : '';
    return `<span class="chip chip--${live.status}"${when}>${label}</span>`;
  }

  // No reading yet. This is *not* the "lot reports no live count" case — that
  // comes back as `open`/`closed` above and keeps its chip.
  //
  // One empty answer means almost nothing: upstream drops requests under load,
  // and the lot that timed out in this batch usually answers in the next one.
  // Blanking the chip on the first miss is what made cards look like they had
  // simply decided not to have a status, until a click fetched the one lot on
  // its own and it appeared. So we go on saying "checking" until the misses
  // pile up, and only then conclude the lot is genuinely unmonitored.
  if (writtenOff(lot.id)) return '';

  // Only say "checking" if we are actually asking — the ranked lots we poll,
  // or a lot whose pin was just opened. Every other pin on the map was never
  // asked about, and used to sit on a spinner that would never resolve.
  const asking = state.statusAdHoc.has(lot.id)
    || state.shown.some((shownLot) => shownLot.id === lot.id);
  return asking ? '<span class="chip chip--loading">תפוסה…</span>' : '';
}

/**
 * Asked enough times, told nothing every time — treat the lot as unmonitored.
 *
 * Two thresholds, because the two kinds of empty answer carry different
 * weight. `no-icon` means we read the lot's page and it simply has no
 * occupancy icon: good evidence, so two in a row settles it. `unreachable`
 * means we never got through — no evidence at all about the lot, so we keep
 * trying far longer, and only stop so the chip can't spin forever.
 *
 * Getting this wrong in the obvious direction is what caused the original
 * bug: a lot that times out once is not a lot without a sensor.
 */
function writtenOff(id) {
  const miss = state.statusMiss.get(id);
  if (!miss) return false;
  if (Date.now() - miss.at >= STATUS_WRITEOFF_MS) return false;  // verdict expired, look again
  const limit = miss.definitive ? STATUS_MISS_LIMIT : STATUS_UNREACHABLE_LIMIT;
  return miss.count >= limit;
}

/** Record an empty answer for a lot without declaring it hopeless yet. */
function noteMiss(id, reason) {
  const miss = state.statusMiss.get(id);
  state.statusMiss.set(id, {
    count: (miss?.count || 0) + 1,
    at: Date.now(),
    // One clean read showing no icon outweighs any number of failed reads.
    definitive: reason === 'no-icon' || Boolean(miss?.definitive),
  });
}

/* Lots we are still waiting on an answer for — the ones worth re-asking.
 *
 * Defined as "shown, and we have no answer", NOT as "has a miss recorded".
 * That distinction is the whole bug: a miss is only recorded when a response
 * actually arrives saying the lot came back empty. A lot can end up with no
 * answer and no miss — the commonest way is a request superseded mid-flight,
 * which discards the entire batch including lots the server had already read.
 * Such a lot was invisible to this function, so the retry ticker never asked
 * for it again and its chip span until the next full poll, or until the user
 * clicked the card and the ad-hoc fetch rescued it. Asking "who has no answer"
 * instead of "who failed" is self-healing: it cannot be wrong about a case we
 * failed to think of.
 */
function pendingMisses() {
  return state.shown.filter((lot) =>
    !state.status.has(lot.id) && !state.statusAdHoc.has(lot.id) && !writtenOff(lot.id));
}

function cardHtml(lot, rank) {
  const metres = state.destination ? distanceToLot(lot, state.destination) : null;
  const meta = [
    lot.address && escapeHtml(lot.address),
    metres != null && `<b>${formatDistance(metres)}</b> · ${walkMinutes(metres)} דק׳ הליכה`,
  ].filter(Boolean).join(' · ');

  const target = lot.entrances?.length
    ? lot.entrances.reduce((best, p) =>
        !state.destination || distance(p, state.destination) < distance(best, state.destination) ? p : best)
    : { lat: lot.lat, lng: lot.lng };

  return `
    <li class="lot" data-id="${lot.id}" tabindex="0">
      <span class="lot__rank" aria-hidden="true">${rank}</span>
      <div class="lot__body">
      <div class="lot__head">
        <h2 class="lot__name">חניון ${escapeHtml(lot.name)}</h2>
        ${chipHtml(lot)}
      </div>
      <p class="lot__meta">${meta}</p>
      ${priceHtml(lot)}
      ${badgesHtml(lot)}
      <div class="actions">
        <a class="is-primary" href="https://waze.com/ul?ll=${target.lat},${target.lng}&navigate=yes"
           target="_blank" rel="noopener">ניווט ב-Waze</a>
        <a href="https://www.google.com/maps/dir/?api=1&destination=${target.lat},${target.lng}"
           target="_blank" rel="noopener">Google Maps</a>
        <a href="${escapeHtml(lot.url)}" target="_blank" rel="noopener">באתר אחוזות החוף</a>
      </div>
      ${lot.price.text ? `
      <details class="tariff">
        <summary>התעריף המלא ושעות הפעילות</summary>
        <p>${escapeHtml(lot.price.text)}${lot.hours ? `<br><br><b>שעות פעילות:</b> ${escapeHtml(lot.hours)}` : ''}</p>
      </details>` : ''}
      </div>
    </li>`;
}

/** Says what the resident-discount filter is keeping off the list, and undoes it. */
function hiddenNoticeHtml(count) {
  if (!count) return '';
  const [what, why, cta] = count === 1
    ? ['חניון אחד קרוב יותר לא מופיע', 'אין בו הנחת תושב', 'הציגו גם אותו']
    : [`${count} חניונים קרובים יותר לא מופיעים`, 'אין בהם הנחת תושב', 'הציגו גם אותם'];
  return `<li class="note">
      <span>${what} ברשימה — ${why}.</span>
      <button type="button" class="note__show">${cta}</button>
    </li>`;
}

function render() {
  const filtered = el.onlyDiscount.checked;
  let candidates = filtered ? state.lots.filter(hasResidentPerk) : state.lots;

  // How many lots the filter is holding back that are nearer than the last one
  // we do list. Without this the map flatly contradicts the list — in north
  // Tel Aviv the six nearest lots to some destinations have no resident
  // discount, so they sit there as grey pins, plainly closer, with nothing to
  // say why they were passed over.
  let hiddenNearer = 0;

  if (state.destination) {
    const away = (lot) => distanceToLot(lot, state.destination);
    candidates = [...candidates].sort((a, b) => away(a) - away(b)).slice(0, NEAREST_COUNT);

    if (filtered && candidates.length) {
      const furthestShown = away(candidates[candidates.length - 1]);
      hiddenNearer = state.lots.filter(
        (lot) => !hasResidentPerk(lot) && away(lot) < furthestShown,
      ).length;
    }
  } else {
    candidates = [];
  }

  state.shown = candidates;

  if (!state.destination) {
    el.results.innerHTML = `
      <li class="empty">
        הזינו יעד למעלה, או לחצו על “השתמשו במיקום שלי”.
        נדרג את חניוני אחוזות החוף לפי מרחק הליכה — כולל המחיר לתושב והתפוסה עכשיו.
      </li>`;
  } else if (!candidates.length) {
    el.results.innerHTML = '<li class="empty">לא נמצאו חניונים מתאימים. נסו לבטל את סינון הנחת התושב.</li>';
  } else {
    el.results.innerHTML =
      candidates.map((lot, i) => cardHtml(lot, i + 1)).join('') + hiddenNoticeHtml(hiddenNearer);
  }

  ensureMarkers();
  paintMarkers();
  if (state.activeId) focusLot(state.activeId, { fromMap: true });

  if (candidates.length) {
    loadStatus(candidates);
    startStatusPolling();
  } else {
    stopStatusPolling();
  }
  renderFreshness();
}

/* ------------------------------------------------------------ live occupancy */

/** "נבדק לפני 2 דק׳" — deliberately about when *we* last checked, which is a
 *  claim we can always make truthfully, rather than when the lot last counted. */
function renderFreshness() {
  if (!state.statusAvailable || !state.statusFetchedAt || !state.shown.length) {
    el.freshness.hidden = true;
    return;
  }

  // "Checked just now" alongside eight chips reading "no data" is two true
  // statements that together say something false. If nothing on screen has a
  // reading, say that instead.
  const known = state.shown.filter((lot) => state.status.has(lot.id)).length;
  if (!known) {
    el.freshness.hidden = false;
    el.freshness.dataset.stale = 'true';
    el.freshness.textContent = 'נתוני תפוסה אינם זמינים כרגע';
    return;
  }

  const age = Date.now() - state.statusFetchedAt;
  const minutes = Math.floor(age / 60000);
  const ago = minutes < 1 ? 'כרגע' : minutes === 1 ? 'לפני דקה' : `לפני ${minutes} דק׳`;
  const partial = known < state.shown.length ? ` · ${known} מתוך ${state.shown.length} חניונים דיווחו` : '';

  el.freshness.hidden = false;
  el.freshness.dataset.stale = String(age > STALE_AFTER_MS);
  el.freshness.textContent = `נתוני התפוסה נבדקו ${ago}${partial}`;
}

/** Repaint each card's chip, the map pins and the open popup from state.status. */
function paintStatus() {
  for (const card of el.results.children) {
    const lot = state.lots.find((l) => l.id === Number(card.dataset.id));
    const head = card.querySelector('.lot__head');
    if (!head) continue;
    head.querySelector('.chip')?.remove();
    const html = lot ? chipHtml(lot) : '';
    if (html) head.insertAdjacentHTML('beforeend', html);
  }
  paintMarkers();
  renderFreshness();

  // Occupancy landed, so the "heard you" overlay has done its job.
  if (state.lingerHide) {
    const finish = state.lingerHide;
    state.lingerHide = null;
    finish();
  }
}

/* The two rates swap over at a fixed time of day, so a card left open across
 * the boundary would keep showing yesterday's answer. Repaint just the price
 * block — a full render() would rebuild the markers and shut an open popup. */
function rateSignature() {
  const clock = israelNow();
  return state.shown.map((lot) => activeRate(lot, clock)?.kind || '-').join(',');
}

function paintPrices() {
  for (const card of el.results.children) {
    const lot = state.lots.find((l) => l.id === Number(card.dataset.id));
    const price = card.querySelector('.price');
    if (lot && price) price.outerHTML = priceHtml(lot);
  }
}

function watchRateSwitch() {
  let last = rateSignature();
  setInterval(() => {
    const next = rateSignature();
    if (next === last) return;
    last = next;
    paintPrices();
  }, RATE_TICK_MS);
}

async function loadStatus(lots, { force = false } = {}) {
  if (!state.statusAvailable || !lots.length) return;

  const ids = lots.map((lot) => lot.id).join(',');

  const fresh = Date.now() - state.statusFetchedAt < STATUS_TTL_MS;
  const missing = lots.some((lot) => !state.status.has(lot.id));
  if (!force && fresh && !missing) return;

  // Upstream can take longer than one poll interval, so requests must not
  // stack and land out of order. But only a *duplicate* may be dropped: if
  // the lots differ the user has searched somewhere new, and making them
  // wait for the old request to finish is how occupancy felt slow to arrive.
  // Supersede it instead.
  if (state.statusInFlight) {
    if (ids === state.statusIds) return;
    state.statusAbort?.abort();
  }

  const controller = new AbortController();
  state.statusAbort = controller;
  state.statusIds = ids;
  state.statusInFlight = true;

  try {
    const res = await fetch(`api/status?ids=${ids}`, { signal: controller.signal });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();

    const now = Date.now();
    for (const [key, value] of Object.entries(data.lots || {})) {
      const id = Number(key);

      if (value.status === 'unknown') {
        // Our read of that lot failed. Hold the last real answer so the chip
        // doesn't strobe, but only for STATUS_HOLD_MS — after that we admit
        // we don't know. The tooltip still shows when the lot itself
        // reported, so a held chip never claims to be newer than it is.
        const held = state.status.get(id);
        if (held && now - held.seenAt <= STATUS_HOLD_MS) continue;

        // Past the hold, or never had a reading at all. Count the miss rather
        // than writing the lot off: the chip keeps saying "checking" and
        // scheduleMissRetry asks again in a few seconds.
        state.status.delete(id);
        noteMiss(id, value.reason);
        continue;
      }

      state.status.set(id, { ...value, seenAt: now });
      state.statusMiss.delete(id);
    }

    state.statusFetchedAt = now;
    state.statusFailures = 0;
  } catch (error) {
    // We cancelled this one ourselves to serve a newer set of lots. Not a
    // failure, and it must not count toward giving up on occupancy.
    if (error.name === 'AbortError') return;

    state.statusFailures += 1;

    // Give up on occupancy rather than leave chips on screen that we can no
    // longer verify — a lot shown as פנוי forever is worse than no chip at all.
    // One blip is tolerated if we already have data; a cold failure (no
    // function deployed) drops the feature immediately.
    if (!state.status.size || state.statusFailures >= MAX_STATUS_FAILURES) {
      state.statusAvailable = false;
      state.status.clear();
      state.statusMiss.clear();
      stopStatusPolling();
    }
  } finally {
    // Only the request still in charge may clear the flag; a superseded one
    // must not unlock the guard for the request that replaced it.
    if (state.statusAbort === controller) state.statusInFlight = false;
  }

  paintStatus();
}

/* A lot that came back empty is re-asked within seconds rather than at the
 * next minute boundary. This is the case that actually recovers: the miss was
 * usually a timed-out upstream read, and the retry lands on a warm cache.
 *
 * Deliberately a steady tick rather than a chain of one-shot timers scheduled
 * by each response. The chain had too many ways to break — a superseded
 * request returns early and never re-arms, a response lands while the pending
 * set belongs to a previous search — and every break stranded a chip on a
 * spinner until the next full poll. A ticker cannot lose its place: it asks
 * what is outstanding right now, and does nothing when the answer is nothing.
 */
function retryPendingMisses() {
  if (document.visibilityState !== 'visible') return;

  // Never interrupt a request already on its way. loadStatus supersedes an
  // in-flight request whenever the id set differs — right for a new search,
  // disastrous here: our pending set is by definition a subset of the poll's,
  // so the tick would abort a batch that was about to answer these very lots,
  // throwing away every other lot's answer with it. Whatever is in flight
  // already covers us; wait for it.
  if (state.statusInFlight) return;

  const pending = pendingMisses();
  if (!pending.length) return;
  // Only the lots still owed an answer, not the whole list: the rest are
  // cached and unchanged, and a smaller batch is both lighter on a source
  // that rate-limits us and less likely to contain another slow lot.
  loadStatus(pending, { force: true });
}

/**
 * One lot, fetched because the user opened its pin. Deliberately outside the
 * polling cycle: it must not cancel a poll, be cancelled by one, or count
 * toward the consecutive-failure budget. Only lots we have no answer for.
 */
async function loadStatusForLot(id) {
  if (!state.statusAvailable) return;
  if (state.status.has(id) || state.statusAdHoc.has(id)) return;
  // Already asked enough times to be sure there is nothing to show.
  if (writtenOff(id)) return;
  // A poll in flight already covers this lot — asking again would duplicate a
  // request that is on its way, and hit a source that rate-limits us twice for
  // one answer. (It also made clicking a card look like what "fixed" the chip:
  // the single-lot request simply beat the eight-lot one it was racing.)
  if (state.statusInFlight && state.statusIds.split(',').includes(String(id))) return;

  state.statusAdHoc.add(id);
  paintStatus();   // show the loading chip in the open popup straight away

  // Without a cap this spinner could outlive the popup, and on a lot upstream
  // is sitting on it would simply never resolve.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AD_HOC_TIMEOUT_MS);

  try {
    const res = await fetch(`api/status?ids=${id}`, { signal: controller.signal });
    if (!res.ok) throw new Error(String(res.status));
    const value = (await res.json()).lots?.[id];
    if (value && value.status !== 'unknown') {
      state.status.set(id, { ...value, seenAt: Date.now() });
      state.statusMiss.delete(id);
    } else {
      noteMiss(id, value?.reason);
    }
  } catch {
    noteMiss(id, 'unreachable');
  } finally {
    clearTimeout(timer);
    state.statusAdHoc.delete(id);
    paintStatus();
  }
}

/* Polling runs only while the tab is actually being looked at — a backgrounded
 * phone shouldn't spend battery, and we shouldn't spend requests, on a page
 * nobody is reading. Coming back to the tab triggers an immediate catch-up. */
function stopStatusPolling() {
  clearInterval(state.statusTimer);
  clearInterval(state.freshnessTimer);
  clearInterval(state.missTimer);
  state.statusTimer = null;
  state.freshnessTimer = null;
  state.missTimer = null;
  renderFreshness();
}

function startStatusPolling() {
  // Already running: leave the existing interval alone. Restarting it on every
  // render meant each filter toggle pushed the next poll a full minute away,
  // so a user flicking the checkboxes never got fresh occupancy at all.
  if (state.statusTimer) return;

  stopStatusPolling();
  if (!state.statusAvailable) return;

  state.statusTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && state.shown.length) {
      loadStatus(state.shown, { force: true });
    }
  }, STATUS_POLL_MS);

  state.freshnessTimer = setInterval(renderFreshness, FRESHNESS_TICK_MS);
  state.missTimer = setInterval(retryPendingMisses, STATUS_RETRY_MS);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  renderFreshness();
  if (state.shown.length && Date.now() - state.statusFetchedAt > STATUS_TTL_MS) {
    loadStatus(state.shown, { force: true });
  }
});

/* -------------------------------------------------------------- destination */

function setDestination(lat, lng, label) {
  if (outsideServiceArea({ lat, lng })) {
    state.destination = null;
    state.activeId = null;
    if (state.destMarker) { state.destMarker.remove(); state.destMarker = null; }
    render();
    map.setView([TLV.lat, TLV.lng], 13);
    setState('error', `“${escapeHtml(label || 'המיקום הזה')}” נמצא מחוץ לתל-אביב–יפו. ` +
      'החניונים כאן הם של אחוזות החוף בעיר בלבד.', {
      loader: 'היעד מחוץ לתל-אביב–יפו',
      sub: 'החניונים כאן הם של אחוזות החוף בעיר בלבד.',
      retry: false,
    });
    return;
  }

  state.destination = { lat, lng, label };
  state.activeId = null;

  if (state.destMarker) state.destMarker.remove();
  state.destMarker = L.marker([lat, lng], {
    icon: L.divIcon({ className: '', html: '<div class="pin-dest"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
    zIndexOffset: 2000,
    title: label || 'היעד שלי',
  }).addTo(map).bindPopup(`<b>${escapeHtml(label || 'היעד שלי')}</b>`);

  render();

  // Framing the result is for a *new* destination only. Re-fitting on a filter
  // change threw away whatever the user had panned or zoomed to.
  const points = [[lat, lng], ...state.shown.map((lot) => [lot.lat, lot.lng])];
  map.fitBounds(L.latLngBounds(points).pad(0.18), { maxZoom: 16 });

  announceDestination();
}

/** The headline under the search box. Safe to call without touching the map. */
function announceDestination() {
  const nearest = state.shown[0];
  if (nearest) {
    // The destination is already in the input directly above, so don't echo
    // it: quoting it back inside an RTL sentence only tangles the line.
    setState('ok',
      `הקרוב ביותר: <b>${escapeHtml(nearest.name)}</b>, ` +
      `${formatDistance(distanceToLot(nearest, state.destination))} הליכה · ` +
      `<b>${state.shown.length}</b> חניונים ברשימה`);
  } else {
    setState('error',
      `לא נמצאו חניונים ליד “${escapeHtml(state.destination?.label ?? '')}”` +
      (el.onlyDiscount.checked ? ' עם הנחת תושב. נסו לבטל את הסינון.' : '.'));
  }
}

/* ----------------------------------------------------- type-ahead (Photon) */

/* Line-art icons from the sprite in index.html, in the same hand as the
 * loader drawing. First match wins, so order matters. */
const SUGGEST_ICON = [
  [/^amenity\/marketplace$/, 'market'],
  [/^shop\//, 'shop'],
  [/^amenity\/(theatre|cinema|arts_centre)$/, 'culture'],
  [/^(tourism|historic)\//, 'culture'],
  [/^amenity\/(restaurant|cafe|fast_food|bar|pub|ice_cream)$/, 'cafe'],
  [/^amenity\/(hospital|clinic|doctors|pharmacy)$/, 'health'],
  [/^amenity\/(school|university|college|library|kindergarten)$/, 'school'],
  [/^(leisure\/(park|garden|pitch)|natural\/(wood|tree))/, 'park'],
  [/^(natural\/beach|leisure\/beach_resort)$/, 'beach'],
  [/^railway\//, 'train'],
  [/^highway\/bus_stop$/, 'bus'],
  [/^amenity\/bicycle_rental$/, 'bus'],
  [/^highway\//, 'street'],
];

function suggestIcon(key) {
  for (const [pattern, name] of SUGGEST_ICON) if (pattern.test(key)) return name;
  return 'pin';
}

const iconSvg = (name) =>
  `<svg class="suggest__ic" aria-hidden="true" focusable="false"><use href="#ic-${name}"/></svg>`;

const IS_TLV = /תל.?אביב|יפו/;

/** Photon gives structured fields; turn them into a name and a "where". */
function suggestionFrom(feature) {
  const p = feature.properties || {};
  const [lng, lat] = feature.geometry?.coordinates || [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  // OSM sometimes carries a bare number in `street` (a mall's internal unit,
  // say). It is never useful to a reader, so drop it.
  const streetName = p.street && !/^\d+$/.test(p.street.trim()) ? p.street : '';
  const street = [streetName, p.housenumber].filter(Boolean).join(' ');
  const name = p.name || street || p.district || p.city;
  if (!name) return null;

  // Districts are written out in full ("הצפון הישן - החלק הדרומי") and swamp
  // the line; the street is what actually helps someone recognise a place.
  const where = [...new Set([p.name && street, p.district || p.city].filter(Boolean))]
    .filter((part) => part !== name)
    .slice(0, 2)
    .join(' · ');

  const key = `${p.osm_key || ''}/${p.osm_value || ''}`;
  return {
    lat, lng, name, where, key,
    label: name,
    icon: suggestIcon(key),
    // Bus stops and bike docks match a lot of landmark names; keep them, but
    // never above the actual place the user was thinking of.
    minor: /^(highway\/bus_stop|amenity\/bicycle_rental)$/.test(key),
    inTlv: IS_TLV.test(p.city || ''),
  };
}

const photonUrl = (query) =>
  `${PHOTON}?q=${encodeURIComponent(query)}&lang=default&limit=12` +
  `&bbox=${TLV_BBOX}&lat=${TLV.lat}&lon=${TLV.lng}`;

/* Ask our cached proxy, returning null if it is not usable here.
 *
 * Two different failures hide behind "the proxy did not answer", and they
 * deserve opposite reactions:
 *
 *   - The function ran and Photon failed. It answers JSON either way, so we
 *     know it is alive. Fall back for THIS query, but keep using the proxy:
 *     abandoning it over one upstream blip would cost us the edge cache for
 *     the rest of the session and send every later keystroke to the service
 *     we were trying to be gentle with.
 *   - There is no working function in front of us: a 404 on a static host, or
 *     Cloudflare's own HTML error page once the free plan's daily budget is
 *     spent. Nothing here will start working later in this session, so stop
 *     asking and go direct from now on.
 *
 * Content type is what separates them. Our function always replies JSON;
 * Cloudflare's limit and error pages are HTML.
 */
async function askSuggestProxy(query, signal) {
  let res;
  try {
    res = await fetch(`api/suggest?q=${encodeURIComponent(query)}`, { signal });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    state.suggestProxy = false;   // no function, or no network to reach it
    return null;
  }

  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    state.suggestProxy = false;
    return null;
  }
  if (!res.ok) return null;       // ours, and it told us upstream failed

  return res.json().catch(() => null);
}

async function fetchSuggestionsRaw(query, signal) {
  if (state.suggestProxy) {
    const body = await askSuggestProxy(query, signal);
    if (body) return body;
  }

  const res = await fetch(photonUrl(query), { signal });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

async function fetchSuggestions(query, signal) {
  const body = await fetchSuggestionsRaw(query, signal);

  const anchor = state.destination || TLV;
  const seen = new Set();

  return (body.features || [])
    .map(suggestionFrom)
    .filter(Boolean)
    .filter((s) => {
      const key = `${s.name}|${s.where}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    // Photon's location bias is weak: it will happily put a Bat Yam street
    // above a Tel Aviv one. Tel Aviv first, real places before transit stops,
    // then nearest to the city centre.
    .sort((a, b) =>
      (b.inTlv - a.inTlv) ||
      (a.minor - b.minor) ||
      (distance(a, anchor) - distance(b, anchor)))
    .slice(0, SUGGEST_COUNT);
}

/* Photon's public instance answers a cached query in milliseconds and a cold
 * one in two to three seconds. Without a placeholder the box looks broken for
 * those seconds and people give up and hit "search" — so open the list the
 * moment we start asking, rather than when the answer lands. */
function showSuggestionsPending() {
  if (state.suggestions.length) return;   // keep real results on screen
  el.suggest.innerHTML =
    `<li class="suggest__pending" aria-disabled="true">
       ${iconSvg('search')}<span>מחפשים הצעות…</span>
     </li>`;
  el.suggest.hidden = false;
  el.q.setAttribute('aria-expanded', 'true');
}

function renderSuggestions() {
  const items = state.suggestions;
  if (!items.length) {
    closeSuggestions();
    return;
  }

  el.suggest.innerHTML = items.map((s, i) => `
    <li role="option" id="suggest-${i}" data-index="${i}" aria-selected="${i === state.suggestIndex}">
      ${iconSvg(s.icon)}
      <span class="suggest__lines">
        <span class="suggest__name">${escapeHtml(s.name)}</span>
        ${s.where ? `<span class="suggest__where">${escapeHtml(s.where)}</span>` : ''}
      </span>
    </li>`).join('');

  el.suggest.hidden = false;
  el.q.setAttribute('aria-expanded', 'true');
  const active = items[state.suggestIndex];
  if (active) el.q.setAttribute('aria-activedescendant', `suggest-${state.suggestIndex}`);
  else el.q.removeAttribute('aria-activedescendant');
}

/** Nothing came back — say so, instead of a box that silently stays shut. */
function showSuggestionsEmpty(query) {
  state.suggestions = [];
  state.suggestIndex = -1;
  el.suggest.innerHTML =
    `<li class="suggest__pending" aria-disabled="true">
       ${iconSvg('pin')}<span>אין הצעות ל“${escapeHtml(query)}”. אפשר ללחוץ “חפשו” בכל זאת.</span>
     </li>`;
  el.suggest.hidden = false;
  el.q.setAttribute('aria-expanded', 'true');
}

/**
 * Close the list *and* call off any request still coming. Closing alone was
 * not enough: a debounced lookup fired by the last keystroke would land after
 * the search had finished and pop the list open again over the results.
 */
function closeSuggestions() {
  clearTimeout(state.suggestTimer);
  state.suggestTimer = null;
  state.suggestAbort?.abort();
  state.suggestAbort = null;
  state.suggestSeq += 1;          // invalidates any reply already in flight

  el.suggest.hidden = true;
  el.suggest.innerHTML = '';
  el.q.setAttribute('aria-expanded', 'false');
  el.q.removeAttribute('aria-activedescendant');
  state.suggestions = [];
  state.suggestIndex = -1;
}

function moveSuggestion(delta) {
  const n = state.suggestions.length;
  if (!n) return;
  let next = state.suggestIndex + delta;
  if (next < 0) next = n - 1;        // ArrowUp from nothing selected -> last
  if (next >= n) next = 0;
  state.suggestIndex = next;
  renderSuggestions();
}

/* A phone keyboard stays up for as long as the field has focus, so after a
 * search it sits over the results the search just produced and the user has
 * to dismiss it by hand. Blur to put it away.
 *
 * Only where the primary pointer is coarse. On a desktop the field keeps
 * focus deliberately: nothing is covering anything, and leaving the cursor
 * where it is means a query can be refined without reaching for the mouse.
 * Blurring everywhere would take that away to fix a problem that only
 * exists on touch. A laptop with a touchscreen still reports `fine`, since
 * the query asks about the primary pointer.
 */
const coarsePointer = window.matchMedia?.('(pointer: coarse)');

function dismissKeyboard() {
  if (!coarsePointer?.matches) return;
  if (document.activeElement === el.q) el.q.blur();
}

function pickSuggestion(index) {
  const choice = state.suggestions[index];
  if (!choice) return false;
  el.q.value = choice.name;
  closeSuggestions();
  dismissKeyboard();
  state.lastSearch = choice.name;
  // Coordinates already in hand — no geocoding round trip needed.
  setDestination(choice.lat, choice.lng, choice.name);
  rememberQuery(choice.name);
  lingerLoader(choice.name);
  return true;
}

el.q.addEventListener('input', () => {
  const query = el.q.value.trim();
  dismissErrorLoader();
  clearTimeout(state.suggestTimer);
  state.suggestAbort?.abort();

  if (query.length < SUGGEST_MIN_CHARS) {
    closeSuggestions();
    return;
  }

  const seq = ++state.suggestSeq;
  state.suggestTimer = setTimeout(async () => {
    const controller = new AbortController();
    state.suggestAbort = controller;
    showSuggestionsPending();
    try {
      const items = await fetchSuggestions(query, controller.signal);
      // Anything that closed the list while we waited — a search, a pick, a
      // newer keystroke — bumped the sequence. Drop this reply on the floor.
      if (controller.signal.aborted || seq !== state.suggestSeq) return;
      state.suggestions = items;
      state.suggestIndex = -1;
      if (items.length) renderSuggestions();
      else showSuggestionsEmpty(query);
    } catch (error) {
      if (error.name === 'AbortError') return;   // a newer keystroke won
      if (seq !== state.suggestSeq) return;
      // Suggestions are a convenience; submitting still geocodes. Stay quiet.
      closeSuggestions();
    }
  }, SUGGEST_DEBOUNCE_MS);
});

el.q.addEventListener('keydown', (event) => {
  if (el.suggest.hidden) return;
  if (event.key === 'ArrowDown') { event.preventDefault(); moveSuggestion(1); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); moveSuggestion(-1); }
  else if (event.key === 'Escape') { event.preventDefault(); closeSuggestions(); }
  else if (event.key === 'Enter' && state.suggestIndex >= 0) {
    event.preventDefault();
    pickSuggestion(state.suggestIndex);
  }
});

/* Acting on pointerdown closes the list before the matching pointerup, so the
 * click that follows is delivered to whatever is now under the cursor. The
 * suggestion list overlays the rest of the search card, and "use my location"
 * sits directly beneath it — so picking a suggestion there immediately fired
 * the geolocation button and threw away the destination just chosen.
 *
 * Nothing legitimate wants that click: it belongs to a list item that no
 * longer exists. Swallow exactly one, in the capture phase, before it can
 * reach any handler. The timeout matters because a pointerdown does not
 * always produce a click (pointercancel on a scroll, a pen lifted away) and a
 * trap left armed would eat an unrelated click later.
 */
function swallowOrphanedClick() {
  const kill = (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(disarm);
  };
  const disarm = setTimeout(() => {
    document.removeEventListener('click', kill, true);
  }, 400);
  document.addEventListener('click', kill, { capture: true, once: true });
}

/* pointerdown, not click: the input's blur would otherwise close the list
 * before the click landed. Using pointer events rather than mousedown covers
 * mouse, touch and pen with one path. */
el.suggest.addEventListener('pointerdown', (event) => {
  const item = within(event.target, '[data-index]')
    ? event.target.closest('[data-index]')
    : null;
  if (!item) return;
  event.preventDefault();   // keep focus in the input, so nothing blurs
  swallowOrphanedClick();
  pickSuggestion(Number(item.dataset.index));
});

/* Close when focus genuinely leaves the search field. The old version was a
 * 120ms race against blur, which on touch could shut the list out from under
 * a scroll of it. */
el.q.addEventListener('focusout', (event) => {
  if (within(event.relatedTarget, '.search__field')) return;
  closeSuggestions();
});

document.addEventListener('pointerdown', (event) => {
  if (el.suggest.hidden || within(event.target, '.search__field')) return;
  closeSuggestions();
});

/* --------------------------------------------------------------- searching */

/**
 * Photon labels are structured, Nominatim's are long administrative chains
 * ("שוק הכרמל, 48, הכרמל, כרם התימנים, תל־אביב–יפו, …"). Keep the first two
 * meaningful parts, dropping bare house numbers and the city itself.
 */
function shortLabel(displayName, fallback) {
  const parts = (displayName || '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !/^\d+$/.test(part) && !/^(תל־אביב–יפו|תל אביב-יפו|ישראל)$/.test(part));
  const unique = [...new Set(parts)].slice(0, 2);
  return unique.join(', ') || fallback;
}

/** Geocode a free-text query: Photon, then our function, then Nominatim. */
async function geocode(query) {
  try {
    const items = await fetchSuggestions(query);
    if (items.length) return items;
  } catch { /* fall through */ }

  const bbox = 'viewbox=34.70,32.17,34.88,32.00&bounded=1';
  const urls = [
    `api/geocode?q=${encodeURIComponent(query)}`,
    `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=he&${bbox}&q=${encodeURIComponent(query + ', תל אביב יפו')}`,
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const body = await res.json();
      const rows = Array.isArray(body) ? body : body.results || [];
      const matches = rows
        .map((row) => ({
          lat: Number(row.lat),
          lng: Number(row.lon ?? row.lng),
          name: shortLabel(row.display_name || row.label, query),
        }))
        .filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lng));
      if (matches.length) return matches;
    } catch {
      // try the next source
    }
  }
  return [];
}

function rememberQuery(query) {
  const url = new URL(location.href);
  url.searchParams.set('q', query);
  history.replaceState(null, '', url);
}

/** A location-based search has no query to share; don't leave a stale one. */
function forgetQuery() {
  const url = new URL(location.href);
  url.searchParams.delete('q');
  history.replaceState(null, '', url);
}

async function runSearch(query) {
  state.lastSearch = query;
  closeSuggestions();
  setState('busy', 'מחפשים את היעד…', { loader: 'מחפשים את היעד…', sub: `“${query}”` });

  let matches = [];
  try {
    matches = await geocode(query);
  } catch {
    matches = [];
  }

  if (!matches.length) {
    setState('error', 'לא מצאנו את הכתובת. נסו שם רחוב ומספר, או שם של מקום מוכר בעיר.', {
      loader: 'לא מצאנו את הכתובת',
      sub: 'נסו שם רחוב ומספר, או מקום מוכר בעיר.',
      retry: true,
    });
    return;
  }

  setDestination(matches[0].lat, matches[0].lng, matches[0].name);
  rememberQuery(query);
}

el.form.addEventListener('submit', (event) => {
  event.preventDefault();
  dismissKeyboard();

  // A suggestion the user actually highlighted wins. Otherwise search what
  // they typed: silently substituting the top suggestion meant a fully typed
  // address could be swapped for something else on Enter.
  if (state.suggestIndex >= 0 && pickSuggestion(state.suggestIndex)) return;

  const query = el.q.value.trim();
  if (query) runSearch(query);
});

function locate() {
  dismissKeyboard();   // same reason as a search: the results land behind it
  state.lastSearch = 'geolocate';
  if (!navigator.geolocation) {
    setState('error', 'הדפדפן הזה לא מאפשר שיתוף מיקום. אפשר להזין כתובת במקום.');
    return;
  }

  setState('busy', 'מאתרים את המיקום שלך…', {
    loader: 'מאתרים את המיקום שלך…',
    sub: 'אשרו את בקשת המיקום בדפדפן.',
  });

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      closeSuggestions();
      el.q.value = '';
      // The old ?q= would otherwise still be in the URL, so a reload or a
      // shared link gave a different answer from the one on screen.
      forgetQuery();
      setDestination(pos.coords.latitude, pos.coords.longitude, 'המיקום שלי');
    },
    () => {
      setState('error', 'לא הצלחנו לאתר את המיקום.', {
        loader: 'לא הצלחנו לאתר את המיקום',
        sub: 'בדקו את הרשאת המיקום, או הזינו כתובת.',
        retry: true,
      });
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
  );
}

el.geo.addEventListener('click', locate);

/* A filter is not a new destination: redraw the list and restate the headline,
 * but leave the map where the user put it. Routing this through setDestination
 * rendered twice and re-framed the map on every checkbox click. */
function applyFilterChange() {
  render();
  if (state.destination) announceDestination();
}

for (const input of [el.resident, el.onlyDiscount]) {
  input.addEventListener('change', applyFilterChange);
}

el.results.addEventListener('click', (event) => {
  // "Show them too" drops the resident-discount filter for this search.
  if (event.target.closest('.note__show')) {
    el.onlyDiscount.checked = false;
    applyFilterChange();
    return;
  }
  if (event.target.closest('a, summary, details')) return;
  const card = event.target.closest('.lot');
  if (card) focusLot(Number(card.dataset.id));
});

el.results.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = event.target.closest('.lot');
  if (!card || event.target !== card) return;
  event.preventDefault();
  focusLot(Number(card.dataset.id));
});

/* -------------------------------------------------------------------- boot */

async function boot() {
  setState('busy', 'טוענים את רשימת החניונים…', { loader: 'טוענים את רשימת החניונים…' });

  try {
    const res = await fetch('data/lots.json');
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    state.lots = data.lots;
    el.dataDate.dateTime = data.generated;
    el.dataDate.textContent = new Date(data.generated).toLocaleDateString('he-IL');
  } catch {
    setState('error', 'לא הצלחנו לטעון את רשימת החניונים.', {
      loader: 'לא הצלחנו לטעון את רשימת החניונים',
      sub: 'בדקו את החיבור לאינטרנט ונסו שוב.',
      retry: true,
    });
    return;
  }

  // The figures go in the chips, where they cannot be clipped; the line below
  // is left to say only what to do next.
  el.factTotal.textContent = fmt.format(state.lots.length);
  el.factPerk.textContent = fmt.format(state.lots.filter(hasResidentPerk).length);
  el.facts.hidden = false;

  setState('ok', 'הזינו יעד כדי לדרג את החניונים לפי מרחק הליכה.');
  render();
  watchRateSwitch();

  const q = new URLSearchParams(location.search).get('q');
  if (q) {
    el.q.value = q;
    runSearch(q);
  }
}

boot();
