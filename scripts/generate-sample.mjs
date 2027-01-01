#!/usr/bin/env node
/**
 * Deterministic streaming RFC 4180 sample CSV generator for TurnixVeloxField.
 * Uses pure Node.js built-ins and ~1 MB chunked buffered writes with backpressure.
 */

import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLES_DIR = path.resolve(__dirname, '..', 'samples');

const HEADER = 'OrderID,Timestamp,Region,Category,Product,UnitPrice,Quantity,DiscountPct,Revenue,Status\n';
const FLUSH_THRESHOLD_BYTES = 1024 * 1024; // ~1 MB per chunk

const REGIONS = ['APAC', 'EMEA', 'NA', 'LATAM'];
const CATEGORIES = ['Hardware', 'Software', 'Cloud', 'Services', 'Accessories'];
const STATUSES = ['Shipped', 'Delivered', 'Pending', 'Cancelled', 'Refunded'];

// Weighted so common states feel realistic while covering all statuses
const STATUS_POOL = [
  'Delivered', 'Delivered', 'Delivered', 'Delivered', 'Delivered',
  'Shipped', 'Shipped', 'Shipped',
  'Pending', 'Pending',
  'Cancelled',
  'Refunded',
];

const REGION_POOL = [
  'NA', 'NA', 'NA',
  'EMEA', 'EMEA', 'EMEA',
  'APAC', 'APAC', 'APAC',
  'LATAM', 'LATAM',
];

// Product catalog per category; includes commas and embedded quotes for RFC 4180 testing.
const CATALOG = {
  Hardware: [
    { name: 'Monitor 27", 4K', minPrice: 320, maxPrice: 890 },
    { name: 'Laptop 16", OLED', minPrice: 1290, maxPrice: 2890 },
    { name: 'Workstation Tower', minPrice: 1850, maxPrice: 4600 },
    { name: 'Rack Server 2U', minPrice: 2400, maxPrice: 6900 },
    { name: 'NVMe Array 8TB', minPrice: 650, maxPrice: 1850 },
    { name: 'Edge Gateway Pro', minPrice: 420, maxPrice: 1250 },
  ],
  Software: [
    { name: 'DevOps Platform, Ent', minPrice: 240, maxPrice: 1600 },
    { name: 'Query Engine, SQL', minPrice: 180, maxPrice: 1100 },
    { name: 'Analytics Suite', minPrice: 150, maxPrice: 980 },
    { name: 'BI Studio License', minPrice: 95, maxPrice: 620 },
    { name: 'Security Shield', minPrice: 120, maxPrice: 850 },
    { name: 'Backup Agent Pro', minPrice: 45, maxPrice: 280 },
  ],
  Cloud: [
    { name: 'GPU Node, H100', minPrice: 950, maxPrice: 4200 },
    { name: 'CDN Edge, Global', minPrice: 110, maxPrice: 780 },
    { name: 'Compute Cluster', minPrice: 340, maxPrice: 2600 },
    { name: 'Object Storage TB', minPrice: 28, maxPrice: 240 },
    { name: 'Managed Database', minPrice: 210, maxPrice: 1850 },
    { name: 'Event Stream Mesh', minPrice: 140, maxPrice: 990 },
  ],
  Services: [
    { name: 'Training, On-Site', minPrice: 1200, maxPrice: 4800 },
    { name: 'Advisory, 24/7 SLA', minPrice: 900, maxPrice: 3900 },
    { name: 'Migration Audit', minPrice: 1500, maxPrice: 6200 },
    { name: 'Architecture Review', minPrice: 800, maxPrice: 3200 },
    { name: 'Security PenTest', minPrice: 1800, maxPrice: 5400 },
    { name: 'Data Ops Workshop', minPrice: 600, maxPrice: 2100 },
  ],
  Accessories: [
    { name: 'Headphones, Pro', minPrice: 120, maxPrice: 440 },
    { name: 'Webcam 4K, HDR', minPrice: 89, maxPrice: 299 },
    { name: 'Mechanical Keyboard', minPrice: 79, maxPrice: 269 },
    { name: 'USB-C Dock 12-Port', minPrice: 65, maxPrice: 249 },
    { name: 'Ergonomic Mouse', minPrice: 39, maxPrice: 159 },
    { name: 'Thunderbolt 4 Cable', minPrice: 22, maxPrice: 79 },
  ],
};

// RFC 4180 minimal quoting
function escapeCsvField(value) {
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

// Precompute escaped product strings and numeric bounds indexed by category id
const CATEGORY_ITEMS = CATEGORIES.map((cat) =>
  CATALOG[cat].map((item) => ({
    csvName: escapeCsvField(item.name),
    minCents: item.minPrice * 100,
    spanCents: (item.maxPrice - item.minPrice) * 100 + 1,
  }))
);

// Precompute two-digit lookup table for fast timestamp construction
const TWO_DIGIT = Array.from({ length: 60 }, (_, i) => (i < 10 ? `0${i}` : `${i}`));

// Precompute date strings from 2024-01-01 through 2026-12-24 inclusive
const START_UTC = Date.UTC(2024, 0, 1);
const END_UTC = Date.UTC(2026, 11, 24);
const MS_PER_DAY = 86_400_000;
const DAY_COUNT = Math.floor((END_UTC - START_UTC) / MS_PER_DAY) + 1;
const DAY_STRINGS = Array.from({ length: DAY_COUNT }, (_, dayIdx) => {
  const d = new Date(START_UTC + dayIdx * MS_PER_DAY);
  return `${d.getUTCFullYear()}-${TWO_DIGIT[d.getUTCMonth() + 1]}-${TWO_DIGIT[d.getUTCDate()]}`;
});

// Precompute discount percentages (0% to 30% in 0.5% steps, with 0% weighted)
const DISCOUNT_TENTHS = [
  0, 0, 0, 0, 0, 0,
  25, 50, 50, 75, 100, 100, 125, 150, 175, 200, 250, 300,
];
const DISCOUNT_LABELS = DISCOUNT_TENTHS.map((bp) => (bp / 10).toFixed(1));

// Deterministic fast PRNG (Mulberry32)
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fast integer-to-two-decimal formatter avoiding toFixed allocation quirks
function formatCents(cents) {
  const whole = Math.floor(cents / 100);
  const frac = cents - whole * 100;
  return frac < 10 ? `${whole}.0${frac}` : `${whole}.${frac}`;
}

async function generateCsv({ fileName, rowCount, seed, startOrderId }) {
  const filePath = path.join(SAMPLES_DIR, fileName);
  const tmpPath = `${filePath}.tmp`;
  const startMs = performance.now();
  const rng = createRng(seed);

  const stream = fs.createWriteStream(tmpPath, {
    encoding: 'utf8',
    highWaterMark: FLUSH_THRESHOLD_BYTES,
  });

  let streamError = null;
  stream.on('error', (err) => {
    streamError = err;
  });

  const writeChunk = async (chunk) => {
    if (streamError) throw streamError;
    if (!stream.write(chunk)) {
      await once(stream, 'drain');
      if (streamError) throw streamError;
    }
  };

  try {
    let buffer = HEADER;
    let approxLen = HEADER.length;
    const regionLen = REGION_POOL.length;
    const catLen = CATEGORIES.length;
    const statusLen = STATUS_POOL.length;
    const discLen = DISCOUNT_TENTHS.length;
    const dayLen = DAY_STRINGS.length;

    let blankDiscounts = 0;
    let blankStatuses = 0;
    let quotedRows = 0;

    for (let i = 0; i < rowCount; i++) {
      const orderId = startOrderId + i;

      // Date + time within 2024-01-01T00:00:00Z .. 2026-12-24T23:59:59Z
      const dayIdx = (rng() * dayLen) | 0;
      const secOfDay = (rng() * 86400) | 0;
      const hour = (secOfDay / 3600) | 0;
      const rem = secOfDay - hour * 3600;
      const min = (rem / 60) | 0;
      const sec = rem - min * 60;
      const timestamp = `${DAY_STRINGS[dayIdx]}T${TWO_DIGIT[hour]}:${TWO_DIGIT[min]}:${TWO_DIGIT[sec]}Z`;

      const region = REGION_POOL[(rng() * regionLen) | 0];
      const catIdx = (rng() * catLen) | 0;
      const category = CATEGORIES[catIdx];
      const items = CATEGORY_ITEMS[catIdx];
      const item = items[(rng() * items.length) | 0];
      if (item.csvName.charCodeAt(0) === 34) quotedRows++;

      const unitCents = item.minCents + ((rng() * item.spanCents) | 0);
      const quantity = 1 + ((rng() * (catIdx === 4 ? 40 : 18)) | 0);

      // ~1% blank DiscountPct
      let discountStr;
      let discountBp;
      if (rng() < 0.01) {
        discountStr = '';
        discountBp = 0;
        blankDiscounts++;
      } else {
        const dIdx = (rng() * discLen) | 0;
        discountBp = DISCOUNT_TENTHS[dIdx]; // tenths of percent * 10 (e.g. 125 = 12.5%, 1000 = 100%)
        discountStr = DISCOUNT_LABELS[dIdx];
      }

      // Exact integer arithmetic: revenueCents = round(unitCents * quantity * (1000 - discountBp) / 1000)
      const revenueCents = Math.round((unitCents * quantity * (1000 - discountBp)) / 1000);

      // ~1% blank Status
      let status;
      if (rng() < 0.01) {
        status = '';
        blankStatuses++;
      } else {
        status = STATUS_POOL[(rng() * statusLen) | 0];
      }

      const row =
        `${orderId},${timestamp},${region},${category},${item.csvName},` +
        `${formatCents(unitCents)},${quantity},${discountStr},${formatCents(revenueCents)},${status}\n`;

      buffer += row;
      approxLen += row.length;

      if (approxLen >= FLUSH_THRESHOLD_BYTES) {
        await writeChunk(buffer);
        buffer = '';
        approxLen = 0;
      }
    }

    if (buffer.length > 0) {
      await writeChunk(buffer);
    }

    stream.end();
    await once(stream, 'finish');
    if (streamError) throw streamError;

    fs.renameSync(tmpPath, filePath);

    const stat = fs.statSync(filePath);
    const elapsedMs = performance.now() - startMs;
    const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
    const throughput = (stat.size / (1024 * 1024) / (elapsedMs / 1000)).toFixed(1);

    console.log(
      `[generate-sample] ${fileName}: ${rowCount.toLocaleString()} rows, ${stat.size.toLocaleString()} bytes (${sizeMb} MB) ` +
        `in ${elapsedMs.toFixed(0)} ms (${throughput} MB/s) | quoted=${quotedRows.toLocaleString()}, ` +
        `blankDiscount=${blankDiscounts.toLocaleString()}, blankStatus=${blankStatuses.toLocaleString()}`
    );
  } catch (err) {
    stream.destroy();
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    throw err;
  }
}

async function main() {
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });

  await generateCsv({
    fileName: 'overview_10k.csv',
    rowCount: 10_000,
    seed: 20261224,
    startOrderId: 10_001,
  });

  await generateCsv({
    fileName: 'trades_1m.csv',
    rowCount: 1_000_000,
    seed: 42_100_000,
    startOrderId: 1_000_001,
  });
}

main().catch((err) => {
  console.error('[generate-sample] Failed:', err);
  process.exit(1);
});
