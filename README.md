# Panui TLV · פנוי

*Panui* is Hebrew for **vacant** — the word on the green chip, and the only
thing you actually want to know.

Type a destination in Tel Aviv–Yafo, get the nearest Achuzot HaHof parking lots
ranked by walking distance, each with **what a Tel Aviv resident actually pays**
and the lot's **live occupancy**.

Achuzot HaHof already publishes all of this, but only one lot at a time: you
have to know which lot you want before you can look it up. Residents therefore
underuse a discount they are entitled to — 50–75% off at 59 of the 88 lots.
This closes that gap with a single search box.

```
destination  ──▶  8 nearest lots  ──▶  36 ₪ → 9 ₪   ● פנוי   [ניווט ב-Waze]
```

## What it does

- **Search by destination** — address, landmark or business, in Hebrew, with
  type-ahead suggestions as you type and results bounded to Tel Aviv–Yafo. Or
  one tap for the device's location.
- **Nearest lots, ranked** — approximate walking distance and minutes, measured
  to the closest *entrance* (lots like גולדה have three). See
  [How far is it, really](#how-far-is-it-really) for what the figure is worth.
- **The resident price, up front** — `18 ₪ לכניסה` with `36 ₪` struck through,
  from the percentage discount or the university lots' `תו אזורי` rate.
  Toggle it off to see list prices.
- **The rate that applies right now** — 26 lots charge by the hour during the
  working day and a flat entry fee the rest of the time. The one in force in
  Israel *at this moment* is listed first in full strength; the other is dimmed
  and marked `לא כעת`, with a line saying when it changes. See
  [Two rates, one lot](#two-rates-one-lot).
- **Live occupancy** — פנוי / מעט מקומות / מלא, read from the lot's own page,
  shown as a coloured chip and matching map pin. Refreshes itself every minute
  while you're looking at the page, and says how long ago it checked.
- **Filter to lots with a resident discount** — on by default, since the perk
  is the point; one checkbox turns it off. When it is hiding lots that are
  *nearer* than the ones listed, the list says so and offers to include them —
  otherwise the map, which draws all 88, flatly contradicts the list.
- **Navigate out** — Waze and Google Maps deep links, plus the official page.
- **Shareable** — `?q=שוק+הכרמל` re-runs the search, so a link is a destination.
- **Themes** — light, dark, and the municipality's own blue, picked from the
  header and remembered. "Auto" follows the operating system.

Hebrew, RTL, mobile-first. No tracking, no cookies, no accounts, no build step.

## Telling the user what is happening

Every wait says so in two places at once, driven by a single `setState` call so
they can never disagree:

| | |
| --- | --- |
| **The state line** | inside the search card, directly under the input — above the map on every screen size, so "did it work?" is never below the fold. A coloured dot and `data-state` of `busy`, `ok` or `error`. |
| **The map loader** | line art of a Bauhaus block, the three Azrieli towers and a palm, drawn by animating `stroke-dashoffset`. Only for waits the user is actually waiting on: first load, a search, geolocation — never the background occupancy poll. |

Failures name the next move and offer *נסו שוב*; the overlay can be dismissed,
because a failed search should not cover a map that still works. **The drawing
loops only while something is actually happening** — on a failure it draws once
and holds, since a picture redrawing itself forever next to "we didn't find it"
implies work that has stopped. The base state is *finished*, so
`prefers-reduced-motion` leaves a complete picture rather than a blank box.
Tapping it replays it, in whichever mode it is in.

When there is a name and a logo, swap the `<g class="loader__ink">` in
`index.html` for the logo's paths — the animation is attached to the group, so
nothing else changes.

The suggestion icons are the same hand: one `<symbol>` sprite at the top of
`index.html`, 24×24, stroke-only, `currentColor`, no fills — so they take the
active theme and sit beside the loader rather than against it. No emoji, no
icon font, no extra request.

## Run it locally

With Node (full fidelity, functions included):

```powershell
npx wrangler pages dev public
```

Without Node, static only — search falls back to calling Nominatim directly and
the occupancy chips are hidden:

```powershell
python -m http.server 8787 --directory public
```

## Deploy to Cloudflare Pages

Free tier is enough, and the numbers are in *What this costs* below rather
than asserted. The site is static files plus three small functions, and there
is no build step to go wrong.

**From Git (recommended)** — connect the repo in the Cloudflare dashboard.
`wrangler.toml` already declares the output directory, so the only thing to
confirm is the production branch:

| Setting | Value |
| --- | --- |
| Project name | `panui-tlv` — must equal `name` in `wrangler.toml`, or the build fails on the mismatch |
| Production branch | `main` |
| Build command | *(none — leave empty)* |
| Build output directory | `public` *(from `wrangler.toml`)* |
| Functions directory | `functions` *(detected automatically)* |

Every push to `main` then deploys to production on its own; every push to any
other branch gets its own preview URL. No GitHub Action, no deploy key, no
secret to rotate — Cloudflare watches the repo itself.

> **Start from the Pages flow, not the generic "import a repository".**
> The dashboard now funnels repo imports into Workers Builds, which attaches
> a deploy command of `npx wrangler deploy`. That is the Workers command, and
> because `wrangler.toml` declares `pages_build_output_dir`, wrangler
> correctly identifies this as a Pages project and refuses:
>
> ```
> ✘ [ERROR] It looks like you've run a Workers-specific command in a Pages project.
>   For Pages, please run `wrangler pages deploy` instead.
> ```
>
> Nothing in the repo is wrong when that happens — the two halves simply
> disagree about which product this is. Go to
> `dash.cloudflare.com/<account-id>/pages/new/provider/github` instead. You
> are in the right flow when the steps read *Select repository → Set up
> builds and deployments → Deploy site* and there is **no deploy command
> field at all**: Pages does not run one.

**From your machine**, when you want to ship without committing:

```powershell
npx wrangler pages deploy public
```

There is nothing to configure. Nominatim's usage policy asks every client to
identify itself, and `functions/api/geocode.js` does that with a `CONTACT`
constant it puts in the `User-Agent`. Change it to your own address if you
fork this. The policy accepts a URL or an email; prefer a URL, which
identifies the service just as well without putting a personal address in a
public repo for crawlers to collect.

> **Do not move it into a `[vars]` block in `wrangler.toml`.** Pages applies
> those as build variables *and* as Function bindings, so the deploy fails
> with `Binding name 'GEOCODER_CONTACT' already in use` — and it fails late,
> after `Success: Assets published!`, which leaves the static files updated
> and the functions still on the previous version. A dashboard secret of that
> name still overrides the constant, if a fork wants one.

## What this costs

Nothing, with a wide margin — but the margin is worth knowing, because the
thing that would end it is a design change, not traffic.

Static files on Pages are unlimited and free. Only the three functions draw
on a budget, and only when someone is actually using the page:

| What the visitor does | Function calls |
| --- | --- |
| Loads the page | **0** — HTML, CSS, JS and `lots.json` are static assets |
| Types a destination | ~3–5 `/api/suggest`, debounced at 180 ms |
| Picks a suggestion | **0** — the coordinates came with the suggestion |
| Types an address and hits search | 1 `/api/geocode` |
| Keeps the tab open | 1 `/api/status` per minute, plus retries for lots that did not answer |

A three-minute visit is roughly ten calls. The Workers free plan allows
**100,000 a day**, so the ceiling is on the order of **10,000 visits a day**
— far more than a city parking page needs, and Cloudflare simply stops
rather than billing you.

Two other free-plan limits are already designed around, and are the ones to
watch if you change things:

- **50 subrequests per invocation.** `status.js` caps at 20 lot ids for this
  reason. Raising `MAX_IDS` past 50 breaks it outright.
- **500 builds a month.** Every push to `main` is a build, so this only
  matters at more than ~16 pushes a day.

The edge caches are not really about our bill. `/api/suggest` holds answers
for a week and `/api/status` holds each lot's page for 30 seconds, which is
what keeps our traffic to **Photon** and **ahuzot.co.il** modest — two free
services that owe us nothing. That is the budget most worth protecting.

### And if the limit is hit anyway

Cloudflare stops running the functions and answers them with its own error
page. It keeps serving the static files, which are free and unbudgeted — so
the page still loads, still lists and prices all 88 lots, and still maps
them. Each function then degrades on its own terms, and each is tested:

| Function | What happens |
| --- | --- |
| `/api/suggest` | The client sees a non-JSON reply, concludes there is no working function, and calls Photon straight from the browser for the rest of the session — exactly what it did before this proxy existed. |
| `/api/geocode` | Same idea: the client falls through to calling Nominatim directly. |
| `/api/status` | Occupancy switches itself off and the chips disappear. There is no fallback and there cannot be one — `ahuzot.co.il` sends no CORS headers, which is the only reason this function exists. |

The distinction the client draws is worth knowing if you touch it: a **502
carrying JSON** is our own function reporting that *Photon* failed, so it
falls back for that one query and keeps using the proxy afterwards. Only a
reply that is not ours at all — a 404, or Cloudflare's HTML — makes it give
up on the proxy for the session. Treating those the same would mean one
upstream blip cost the edge cache for the whole visit, sending every later
keystroke to the very service the cache exists to spare.

## Refresh the data

Lot locations, capacities and tariffs change a few times a year. They are baked
into `public/data/lots.json` at build time rather than fetched at runtime, so a
visitor loads one 81 KB file instead of 88 requests.

```powershell
npm run build:data   # node scripts/build-data.mjs
```

It re-reads Achuzot HaHof's public pages and rewrites `lots.json`, one lot per
line so the diff is readable. Commit the result. Monthly is plenty, or whenever
the city announces a tariff change.

Occupancy is the opposite: never baked in, always read live.

| Data | Refreshed | Cost control |
| --- | --- | --- |
| Lots, prices, capacity | Manually, monthly | one 81 KB file, `max-age=600` |
| Live occupancy | Every 60s, only while the tab is visible, only the ≤20 lots on screen | 30s edge cache per upstream page |
| Suggestions | While typing | 260 ms debounce — one request per pause, not per keystroke |
| Geocoding | Per search | 24h edge cache |

### Why 60 seconds is the ceiling

Measured, not assumed. Sampling two lots every 12 seconds shows the timestamp
Achuzot publishes moving in **whole-minute steps**, independent of when you ask:

```
polled     published   lot 29
16:10:17   16:09       meat
16:10:43   16:10       meat     ← published time holds while polled time runs on
16:11:19   16:10       meat
16:11:31   16:11       panui    ← real change, on the minute
```

So the source recomputes once a minute and publishes 30–90s behind real time.
Polling faster than that just re-reads identical bytes.

The 30s edge cache is deliberately *shorter* than the source's minute: our cache
window lands at an arbitrary phase relative to theirs, so a 60s cache could add
up to a full extra minute of staleness. The cost is about two requests per lot
per minute upstream, **whatever the traffic.**

A scheduled poller writing to KV or D1 would *not* make this fresher. It buys
lower latency and, more usefully, **history** — "this lot is usually full
Thursday at 19:00", which nobody offers today. Build it for that, not for
freshness. Two free-tier edges if you do: Workers allow 50 subrequests per
invocation (88 lots needs chunking), and KV allows 1,000 writes/day, so a
per-minute poller overruns it — D1's 100k/day fits comfortably.

### When occupancy can't be reached

Upstream is erratic. Measured through this app's own endpoint: a cold batch of
eight lots came back in 2.6 s with every lot answered, while the next two
batches each took 20.0 s — exactly the per-lot timeout — with **five of eight**
and **four of eight** lots unanswered. Fetched one at a time moments later, the
very same lots returned in 69–478 ms. The site evidently rate-limits bursts.

Three rules follow from that, and getting any of them wrong is visible:

**1. One slow lot must not hold up the batch.** `Promise.all` waits for the
worst member, so a single hung lot turned an eight-lot poll into a 20-second
stall and all eight chips appeared at once, late. Each upstream read now has
its own `LOT_TIMEOUT_MS` (6 s) budget. Better eight chips in two seconds with
one gap than eight chips in twenty.

**2. "No reading" is two different facts, and the API has to say which.**
Both used to arrive as a bare `unknown`:

| `reason` | Means | Weight |
| --- | --- | --- |
| `no-icon` | We read the page fine; it carries no occupancy icon | Evidence about the *lot* |
| `unreachable` | We never got through | Evidence about *our luck* |

Conflating them was the original bug: one timed-out request made a
well-monitored lot look like it had no sensor. Verified both exist —
חניון לסקוב's page has the occupancy block and no icon inside it, while
חניון מכללה למינהל 2 was being written off despite reporting `pail` every time
it was asked directly.

**3. One empty answer is not a verdict.** A missing lot keeps its *checking*
chip, and a ticker re-asks whatever is outstanding every `STATUS_RETRY_MS`
(6 s) — only the lots still owed an answer, not the whole list, which is both
lighter on the source and less likely to catch another slow lot.

That retry is a steady tick rather than a timer scheduled by each response,
and the difference matters: the scheduled version broke whenever a request was
superseded and returned early without re-arming, stranding a chip on a spinner
until the next full poll. A ticker cannot lose its place. A lot is called unmonitored
after two `no-icon` answers or six `unreachable` ones, and that verdict expires
after ten minutes so a lot whose feed returns is picked up. Blanking the chip
on the first miss is what made cards look like they had decided not to have a
status until a click fetched the one lot on its own and it appeared.

A reading we already have is never blanked by a failure: the last real value is
held for `STATUS_HOLD_MS` (5 minutes), with the lot's own timestamp on hover so
a held chip never claims to be newer than it is.

The freshness line follows the same rule. "Checked just now" beside a row of
lots we know nothing about is two true statements that together say something
false, so when nothing on screen has a reading it says *נתוני תפוסה אינם
זמינים כרגע* instead, and when only some lots answered it adds *N מתוך M
חניונים דיווחו*.

Polls refuse to overlap, but only a *duplicate* is dropped: a request for a
different set of lots means the user searched somewhere new, so it cancels the
running poll rather than waiting behind it. (Getting this wrong made occupancy
feel slow to arrive after a search.) A cancelled poll is not counted as a
failure.

Beyond that, the front end would rather say nothing than show a stale chip as
current:

- **Cold failure** (no function deployed) — occupancy drops immediately and
  silently; everything else works.
- **Transient failure**, with data already on screen — tolerated for up to three
  consecutive whole-request failures, while the age label keeps counting up and
  turns amber past three minutes. (A lot answering `unknown` inside a successful
  response is not a failure; rule 3 above covers it.)
- **Sustained failure** — chips and the age label are removed entirely rather
  than left to imply currency.

Polling suspends whenever the tab is hidden and catches up on return.

## How it is put together

```
public/
  index.html        markup; Leaflet from CDN, pinned + SRI
  styles.css        theme tokens at the top, no framework
  app.js            the whole app: ranking, pricing, map, status, suggestions
  data/lots.json    88 lots, generated — do not hand-edit
  _headers          CSP and cache policy
functions/api/
  status.js         live occupancy for up to 20 lots, edge-cached 30s
  suggest.js        Photon proxy for the type-ahead, edge-cached 7d
  geocode.js        Nominatim proxy, bounded to Tel Aviv, edge-cached 24h
scripts/
  lib-parse.mjs     the parsers, shared and documented
  build-data.mjs    regenerates lots.json
  devserve.py       stands in for the three functions, locally
wrangler.toml       Pages output dir and compatibility date
```

**All three functions are optional.** If you deploy `public/` to any static
host with no functions at all, suggestions and search still work — the client
tries `/api/suggest`, takes a 404 as "this host has no functions", and goes to
Photon directly from then on — and only the occupancy chips disappear.
Everything else works. This is tested, not hoped for.

**Colour is only tokens.** `styles.css` opens with one `:root` block of custom
properties — the Tel Aviv-Yafo municipal palette — and no component below it
names a colour, so re-skinning the app is that one block. There is deliberately
no theme switcher: the app wears the city's colours, which is also what makes
it droppable into a municipal product.

**Why a function for occupancy.** `ahuzot.co.il` sends no CORS headers, so a
browser cannot read it. `status.js` fetches only the lots currently on screen
(at most 20, which also keeps it under the free plan's 50-subrequest cap) and
edge-caches each upstream page for 30s. See *Refresh the data* above for why
those numbers are what they are.

## How far is it, really

Distances are straight-line to the lot's nearest entrance, multiplied by a
detour factor. There is no routing engine here — that is the honest trade for
a site that costs nothing to run.

To calibrate it rather than guess, the straight-line figure was compared with
real pedestrian routes (Valhalla on OSM data) for 20 lot/destination pairs
under 1.8 km across four parts of the city:

| | |
| --- | --- |
| Walking speed | 82 m/min median — the old 80 was already right |
| Detour factor | **1.44 median**, 1.53 mean, range 1.05–3.05 |

So the distance was the part that was wrong: understated by about a quarter on
average. The app now applies **1.45** — the median rather than the mean, since
the mean is dragged up by a few severe cases and inflating every ordinary walk
to cover them would be its own kind of wrong. Figures are prefixed `~`.

**Where this still misleads.** The factor is an average, and barriers do not
average. Near Tel Baruch, חניון ברזאני is 655 m straight-line but a 2,001 m
walk — the railway and the superblocks force a long way round, a factor of
3.05. The app will say `~950 מ׳`. Nothing short of real routing fixes that, and
it affects ranking as well as the label: a lot can be listed above another that
is genuinely quicker to reach on foot.

For a municipal deployment this is the first thing to replace: swap
`distanceToLot` for the city's own GIS walking-distance service and both the
figures and the ordering become exact. The rest of the app depends only on
getting metres back.

## Two rates, one lot

Most of the bigger lots carry two prices at once, and which one you pay depends
on when you arrive:

- **`תעריף שעתי`** — a per-hour rate during the working day, billed by the
  minute. At `24 ₪` an hour, a three-hour visit is `72 ₪`.
- **`תעריף לכניסה חד פעמית`** — a flat one-time entry fee the rest of the time:
  evenings, nights, Saturdays, holidays and holiday eves. `36 ₪` and you can
  stay until morning.

Showing both side by side invites reading the wrong one — a `24 ₪ לשעה` on a
Saturday card is a number nobody will be charged. So the app works out which
rate is in force in Israel right now, lists it first at full strength, dims the
other and tags it `לא כעת`, and adds a line saying when it changes
(`עכשיו תעריף כניסה חד-פעמית עד 07:00`). It re-checks every 30 seconds, so a
page left open across the switch-over corrects itself.

**The schedule is per lot, not citywide.** Achuzot HaHof's own tariffs page says
only that rates are "as per the signage at the lot", and the lots genuinely
differ — ten distinct shapes across the 26 two-rate lots:

| Lot | Hourly window | Flat fee otherwise |
| --- | --- | --- |
| גולדמן | Sun–Sat 07:00–21:00 | nights only |
| שרתון | Sun–Sat 06:00–18:00 | evenings, every day |
| בני דן | Sun–Fri 07:00–18:00 | evenings + Saturday |
| בית הדר | Sun–Thu 07:00–18:00 | evenings + Friday + Saturday |
| גולדה | Sun–Thu 07:00–16:00, Fri 07:00–11:00 | evenings + Fri afternoon + Saturday |

So the window is read out of each lot's own tariff text at runtime rather than
hardcoded. The entry fee is treated as covering whatever the hourly window does
not, which is exactly how the source text words it: every lot's entry clause is
the precise complement of its hourly clause. All 26 parse; a lot whose text does
not spell out a window simply shows both rates undimmed, as before.

Time of day is read in `Asia/Jerusalem` via `Intl.DateTimeFormat`, so a visitor
whose laptop is still on another timezone sees Tel Aviv's answer, not their own.

## Where the data comes from

| What | Source |
| --- | --- |
| Lot name, coordinates, address, hours, tariff text | `ahuzot.co.il/map/ParkingMap.aspx` — the KML feed behind the company's own interactive map |
| Capacity, resident-discount %, accessibility, "near home" zones | each lot's `ParkingDetails` page |
| Live occupancy | the occupancy icon on the same page, read at request time |
| Destination suggestions and geocoding | [Photon](https://photon.komoot.io), OpenStreetMap's own autocomplete geocoder — free, no key, CORS-open, and it answers in Hebrew with `lang=default` |

All of it is public and unauthenticated.

**On Photon.** Nominatim has no autocomplete and its usage policy discourages
type-ahead; Photon exists for exactly this and is the reason suggestions could
be added without a Google Maps key. Three things to know.

*Ranking.* Its location bias is weak — it will put a Bat Yam street above a Tel
Aviv one — so results are re-sorted client-side: Tel Aviv first, real places
before bus stops, then nearest to the centre.

*Latency.* Measured on the public instance: a cached query returns in about
3 ms, a cold one in **1.9–2.8 seconds**. That is long enough that a silent box
looks broken, so the list opens with a *מחפשים הצעות…* row the moment the
request starts, keeps the previous results on screen while refetching, and says
so when nothing matches. There is also a `preconnect` for the TLS handshake.
Self-hosting Photon removes the problem entirely.

*Fair use.* Typed destinations go to a volunteer-run public instance, so the
app is deliberately frugal with it. Three things stack up: the 180 ms
debounce, a two-character minimum, and `/api/suggest`, which answers from
Cloudflare's edge for a week. Autocomplete prefixes repeat enormously —
everyone typing *רוטשילד* sends ר, רו, רוט, רוטש, and so does the next person
— so the proxy absorbs most of that traffic in the same city as the user and
never troubles Photon. The 1.9–2.8 s cold latency above is also the *first*
person to type a given prefix; everyone after them gets the edge.

Anyone deploying this at city scale should still self-host Photon or swap in
the municipal address service. The app links back to the official page for
every lot and states, in the footer, that the binding tariff is the one
signposted at the lot — matching Achuzot HaHof's own disclaimer.

## Known limits

- **Prices are parsed from prose.** The site writes tariffs as free text with
  per-lot exceptions ("hourly 07:00–18:00, flat rate otherwise, except Fridays").
  The headline numbers are extracted conservatively; the full original text is
  always one tap away under *התעריף המלא*, and the 27 lots that only say
  "בהתאם לשילוט במקום" are shown as exactly that rather than guessed at.
- **Holidays are not detected.** Holiday eves and holidays are charged the flat
  entry fee, and nothing in the feed carries the Hebrew calendar, so on a
  working-day window the app shows the hourly rate and notes in the tooltip
  that holidays fall under the entry fee. Reading the Hebrew date would mean
  shipping a calendar library for an edge case the full text already covers.
- **The resident discount needs a valid resident permit** registered with
  Achuzot HaHof. The app shows what you would pay with one; it cannot check
  whether you have one.
- **`פעיל` is not `פנוי`.** Many lots report only "operating" with no live
  count. Those get a neutral chip, never a green one.
- **OpenStreetMap does not know every business.** Streets, landmarks and
  institutions are covered well; small venues are hit and miss. *קפה בקיבוץ*,
  for instance, returns nothing from either Photon or Nominatim, while other
  Tel Aviv cafés resolve fine — the place simply is not mapped. A commercial
  places API (Google, Mapbox) would find it, at the cost of a key, a billing
  account and a terms-of-service that restricts storing results. For a search
  box whose job is "get me near there", street-and-landmark coverage is
  usually enough, and the user can always type the street instead.
- **OpenStreetMap tiles and Nominatim** are fine for this scale but are
  volunteer infrastructure. See below before a municipal launch.

## Taking this into the Tel Aviv app

It was built to be lifted. Four swaps, each isolated to one place:

1. **Basemap** — one `L.tileLayer(...)` call in `app.js`. Point it at the city's
   own tile service. (That also retires the dark-theme tile inversion, which is
   a filter standing in for real dark cartography.)
2. **Geocoder** — point `PHOTON` in `app.js` at a self-hosted Photon or the
   municipal address service, and replace the upstream block in
   `functions/api/geocode.js`. `suggestionFrom()` is the only place that reads
   the response shape.
3. **Chrome** — `index.html` and the theme blocks at the top of `styles.css`.
   The `tlv` theme is already the city's `#0072bc` on `#2e2e2e`, read off
   `tel-aviv.gov.il`; the city's own Blender typeface is not bundled, so
   `--font` still falls back to system faces.
4. **The loader drawing** — one `<g>` in `index.html`.

The data layer (`scripts/`, `data/lots.json`, `functions/api/status.js`) is
independent of the UI, so it can also just be used as a feed: `/api/status` is
CORS-open and returns plain JSON for any client, native app included.

## Licence

MIT. Add a `LICENSE` file with your name before publishing.

Not affiliated with or endorsed by Achuzot HaHof or the Tel Aviv–Yafo
Municipality. Informational only.
