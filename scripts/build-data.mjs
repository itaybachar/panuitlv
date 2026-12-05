#!/usr/bin/env node
// Rebuild public/data/lots.json from Achuzot HaHof's own public pages.
//
//   node scripts/build-data.mjs
//
// Sources (both public, no key, no scraping of anything behind a login):
//   1. https://www.ahuzot.co.il/map/ParkingMap.aspx  — the KML feed behind the
//      company's own interactive map: name, coordinates, address, hours, tariff.
//   2. https://www.ahuzot.co.il/Parking/ParkingDetails/?ID=<id> — per lot:
//      capacity, the resident-discount badge, accessibility, "near home" zones.
//
// Lot locations and prices change a few times a year, so this is a build step,
// not a runtime call. Re-run it and commit the diff.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseKml, parseDetailsPage, parseTariff } from './lib-parse.mjs';

const BASE = 'https://www.ahuzot.co.il';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data', 'lots.json');
const CONCURRENCY = 8;

async function get(url) {
  const res = await fetch(url, { headers: { 'accept-language': 'he' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.text();
}

/** Run `task` over `items`, a few at a time, so we stay a polite client. */
async function mapLimit(items, limit, task) {
  const out = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await task(items[i]);
      }
    }),
  );
  return out;
}

const main = async () => {
  process.stdout.write('Fetching the parking map feed… ');
  const lots = parseKml(await get(`${BASE}/map/ParkingMap.aspx?gx=${Date.now()}`));
  console.log(`${lots.length} lots.`);

  process.stdout.write('Fetching each lot page… ');
  const details = await mapLimit(lots, CONCURRENCY, async (lot) => {
    try {
      return parseDetailsPage(await get(`${BASE}/Parking/ParkingDetails/?ID=${lot.id}`));
    } catch (err) {
      console.warn(`\n  lot ${lot.id}: ${err.message}`);
      return null;
    }
  });
  console.log('done.');

  const records = lots.map((lot, i) => {
    const extra = details[i] || {};
    const price = parseTariff(lot.tariffText);
    // The percentage badge is missing on some pages even when the tariff text
    // spells the discount out, so take whichever source has it.
    if (extra.residentDiscountPct) price.residentDiscountPct = extra.residentDiscountPct;

    return {
      id: lot.id,
      name: lot.name,
      address: lot.address,
      lat: lot.lat,
      lng: lot.lng,
      entrances: lot.entrances.length > 1 ? lot.entrances : undefined,
      hours: lot.hours,
      area: lot.area,
      spaces: extra.spaces ?? null,
      accessible: extra.accessible ?? null,
      nearHomeZones: extra.nearHomeZones?.length ? extra.nearHomeZones : undefined,
      price,
      url: `${BASE}/Parking/ParkingDetails/?ID=${lot.id}`,
    };
  });

  records.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'he'));

  const withPerk = records.filter((r) => r.price.residentDiscountPct || r.price.residentHourly || r.price.residentEntry);
  await mkdir(dirname(OUT), { recursive: true });
  // One lot per line: small file, readable diffs when the data is re-generated.
  const body = records.map((r) => JSON.stringify(r)).join(',\n  ');
  await writeFile(
    OUT,
    `{\n "source": ${JSON.stringify(BASE)},\n "generated": ${JSON.stringify(new Date().toISOString())},\n "lots": [\n  ${body}\n ]\n}\n`,
    'utf8',
  );

  console.log(`\nWrote ${records.length} lots to ${OUT}`);
  console.log(`  ${withPerk.length} carry a Tel Aviv resident discount`);
  console.log(`  ${records.filter((r) => !r.price.hourly && !r.price.entry && !r.price.free).length} price "by the signage on site"`);
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
