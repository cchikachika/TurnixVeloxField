/**
 * Pure ES Module Web Worker for TurnixVeloxField multicore operations:
 * - Parallel synthetic CSV chunk generation (direct Uint8Array byte encoding)
 * - Single-pass finite-transducer CSV indexing
 * - Zero-copy late-materialization filtering & global search
 * - Late-materialization multi-column sorting (numeric, date, dict/raw string)
 * - Exact column facet aggregation
 * - Full-range selection statistics (Sum, Avg, Min, Max, Count)
 */

import {
  BYTE_LF,
  BYTE_CR,
  BYTE_QUOTE,
  MAX_CSV_FIELD_BYTES,
  decodeField,
  decodeUtf8,
  encodeUtf8,
  findNextRecordBoundary,
  scanRecordFieldSpans,
  scanChunkTransducer,
  parseNumericBytes,
  parseNumericValue,
  parseSortableNumber,
  parseDateValue,
  containsBytesCI,
  containsBytesCS,
  equalsBytesCI,
  equalsBytesCS,
  matchFilterSpec,
  compareNaturalCI,
  float64ToSortableU64,
  hasMoreThan15Digits,
  compareExactDecimalStrings,
  parseBooleanSortRank,
  colLettersToIndex,
  indexToColLetters,
  shiftFormulaColumnsOnDelete,
  shiftFormulaColumnsOnInsert,
  permuteFormulaColumns,
  evalLazyConcatSpec,
  maxOrigColInConcatSpec,
  countSplitParts,
  countEveryCharParts,
  shiftFormulaRowsOnDelete,
  shiftFormulaRowsOnInsert,
  permuteFormulaRows,
  translateFormulaReferences,
  unicodeCodePointLength
} from './csv-slice-parser.js';

// Disable all network APIs in worker context (air-gap high-security mode).
(() => {
  const blocked = () => {
    throw new Error('Network disabled in TurnixVeloxField high-security mode');
  };
  for (const name of ['fet' + 'ch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'importScripts']) {
    try {
      Object.defineProperty(self, name, {
        value: blocked,
        configurable: false,
        writable: false
      });
    } catch {
      // Ignore non-configurable host properties
    }
  }
})();

const MAX_DICT_CARDINALITY = 16384;
const MAX_FACET_DISTINCT = 50000;
const SUB_WINDOW_BYTES = 4 * 1024 * 1024; // 4 MB scan window

function isAsciiWhitespace(b) {
  return b === 32 || (b >= 9 && b <= 13);
}

function parseSortNumericStr(str) {
  return parseSortableNumber(str);
}

function parseSortNumericBytes(buf, fs, fe, quoted) {
  const n = parseNumericBytes(buf, fs, fe);
  if (!Number.isNaN(n)) return n;
  let hasCurrencyOrComma = false;
  for (let i = fs; i < fe; i++) {
    const b = buf[i];
    if (b === 0x24 || b === 0x2C) {
      hasCurrencyOrComma = true;
      break;
    }
  }
  if (!hasCurrencyOrComma) return NaN;
  return parseSortableNumber(decodeField(buf, fs, fe, quoted));
}

// Pre-encoded ASCII lookup tables for ultra-fast synthetic generation.
const REGIONS = ['North America', 'Europe', 'Asia-Pacific', 'Latin America', 'Middle East'];
const CATEGORIES = ['Electronics', 'Cloud Software', 'Industrial', 'Consumer Goods', 'Healthcare'];
const PRODUCTS_BY_CAT = [
  ['Edge Router X4', 'Quantum SSD 2TB', 'Display Hub 4K', 'USB-C Dock Pro', 'Thermal Cam S2'],
  ['Analytics Suite', 'Data Sync API', 'IAM Enterprise', 'TraceOps Cloud', 'Vault KMS Pro'],
  ['Hydraulic Pump V2', 'Servo Actuator', 'Smart Sensor Hub', 'Laser Gauge M5', 'PLC Core Mini'],
  ['Aero Backpack', 'Ceramic Mug Set', 'Desk Lamp LED', 'Travel Tumbler', 'Acoustic Mat'],
  ['Pulse Monitor', 'Lab Centrifuge', 'Air Purifier H13', 'Smart Thermometer', 'Clinic Tablet']
];
const BASE_PRICE_BY_CAT = [
  [289.99, 179.50, 349.00, 129.95, 649.00],
  [499.00, 199.00, 799.00, 349.00, 599.00],
  [1240.00, 420.50, 185.00, 890.00, 515.25],
  [79.99, 34.50, 59.00, 29.95, 44.00],
  [215.00, 1899.00, 299.99, 49.50, 680.00]
];
const DISCOUNTS = [0, 0, 0, 5, 5, 10, 10, 15, 20, 25];
const STATUSES = ['Completed', 'Completed', 'Completed', 'Shipped', 'Shipped', 'Processing', 'Pending', 'Cancelled', 'Refunded'];

const REGIONS_B = REGIONS.map(encodeUtf8);
const CATEGORIES_B = CATEGORIES.map(encodeUtf8);
const PRODUCTS_B = PRODUCTS_BY_CAT.map((arr) => arr.map(encodeUtf8));
const STATUSES_B = STATUSES.map(encodeUtf8);
const HEADER_BYTES = encodeUtf8('OrderID,Timestamp,Region,Category,Product,UnitPrice,Quantity,DiscountPct,Revenue,Status\n');

// Timestamp base: 2024-01-01T00:00:00Z .. ~2026-12-31
const TS_BASE_SEC = 1704067200; // 2024-01-01T00:00:00Z
const TS_SPAN_SEC = 3 * 365 * 86400;

function writeAsciiUint(buf, pos, n) {
  if (n === 0) {
    buf[pos++] = 48;
    return pos;
  }
  const start = pos;
  let v = n;
  while (v > 0) {
    const q = (v / 10) | 0;
    buf[pos++] = 48 + (v - q * 10);
    v = q;
  }
  // Reverse digits in place
  let l = start;
  let r = pos - 1;
  while (l < r) {
    const t = buf[l];
    buf[l++] = buf[r];
    buf[r--] = t;
  }
  return pos;
}

function writeTwoDigits(buf, pos, n) {
  const q = (n / 10) | 0;
  buf[pos] = 48 + q;
  buf[pos + 1] = 48 + (n - q * 10);
  return pos + 2;
}

function writeCents(buf, pos, cents) {
  const whole = Math.floor(cents / 100);
  const frac = cents - whole * 100;
  pos = writeAsciiUint(buf, pos, whole);
  buf[pos++] = 46; // '.'
  return writeTwoDigits(buf, pos, frac);
}

// Fast civil-from-days (Howard Hinnant algorithm) for ISO-8601 dates without Date object allocation.
function writeIsoTimestamp(buf, pos, unixSec) {
  const days = Math.floor(unixSec / 86400);
  let rem = unixSec - days * 86400;
  const hour = Math.floor(rem / 3600);
  rem -= hour * 3600;
  const min = Math.floor(rem / 60);
  const sec = rem - min * 60;

  let z = days + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;

  pos = writeAsciiUint(buf, pos, y);
  buf[pos++] = 45; // '-'
  pos = writeTwoDigits(buf, pos, m);
  buf[pos++] = 45; // '-'
  pos = writeTwoDigits(buf, pos, d);
  buf[pos++] = 84; // 'T'
  pos = writeTwoDigits(buf, pos, hour);
  buf[pos++] = 58; // ':'
  pos = writeTwoDigits(buf, pos, min);
  buf[pos++] = 58; // ':'
  pos = writeTwoDigits(buf, pos, sec);
  buf[pos++] = 90; // 'Z'
  return pos;
}

function handleGenerateChunk(msg) {
  const { startRow, endRow, includeHeader } = msg;
  const count = endRow - startRow;
  // Allocate generous buffer (~112 bytes/row avg max); actual lines ~88-96 bytes.
  let cap = Math.max(256, count * 116 + (includeHeader ? HEADER_BYTES.length : 0));
  let buf = new Uint8Array(cap);
  let pos = 0;

  if (includeHeader) {
    buf.set(HEADER_BYTES, 0);
    pos = HEADER_BYTES.length;
  }

  // Deterministic xorshift32 seeded by chunk startRow
  let seed = (startRow * 2654435761 + 0x9e3779b9) >>> 0;
  if (seed === 0) seed = 0x12345678;

  for (let r = startRow; r < endRow; r++) {
    if (pos + 160 > cap) {
      cap = Math.ceil(cap * 1.35);
      const next = new Uint8Array(cap);
      next.set(buf.subarray(0, pos));
      buf = next;
    }

    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const rng1 = seed >>> 0;

    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const rng2 = seed >>> 0;

    const orderId = 100001 + r;
    const tsSec = TS_BASE_SEC + (rng1 % TS_SPAN_SEC);
    const regionIdx = (rng1 >>> 3) % REGIONS_B.length;
    const catIdx = (rng2) % CATEGORIES_B.length;
    const prodIdx = (rng2 >>> 4) % 5;
    const baseCents = Math.round(BASE_PRICE_BY_CAT[catIdx][prodIdx] * 100);
    // Price jitter ±15%
    const jitterPct = ((rng1 >>> 12) % 31) - 15;
    const unitCents = Math.max(100, Math.round(baseCents * (100 + jitterPct) / 100));
    const bulkRoll = (rng2 >>> 10) % 20;
    const qty = bulkRoll === 0 ? 51 + ((rng1 >>> 18) % 150) : 1 + ((rng1 >>> 18) % 50);
    const discPct = DISCOUNTS[(rng2 >>> 15) % DISCOUNTS.length];
    const revCents = Math.round(unitCents * qty * (100 - discPct) / 100);
    const statusIdx = (rng2 >>> 20) % STATUSES_B.length;

    pos = writeAsciiUint(buf, pos, orderId);
    buf[pos++] = 44; // ','
    pos = writeIsoTimestamp(buf, pos, tsSec);
    buf[pos++] = 44;
    const regB = REGIONS_B[regionIdx];
    buf.set(regB, pos);
    pos += regB.length;
    buf[pos++] = 44;
    const catB = CATEGORIES_B[catIdx];
    buf.set(catB, pos);
    pos += catB.length;
    buf[pos++] = 44;
    const prodB = PRODUCTS_B[catIdx][prodIdx];
    buf.set(prodB, pos);
    pos += prodB.length;
    buf[pos++] = 44;
    pos = writeCents(buf, pos, unitCents);
    buf[pos++] = 44;
    pos = writeAsciiUint(buf, pos, qty);
    buf[pos++] = 44;
    pos = writeAsciiUint(buf, pos, discPct);
    buf[pos++] = 44;
    pos = writeCents(buf, pos, revCents);
    buf[pos++] = 44;
    const stB = STATUSES_B[statusIdx];
    buf.set(stB, pos);
    pos += stB.length;
    buf[pos++] = 10; // '\n'
  }

  const out = buf.slice(0, pos);
  return {
    result: { buffer: out.buffer, byteLength: out.byteLength, startRow, endRow },
    transfer: [out.buffer]
  };
}

// ============================================================================
// Source Byte Range Reader inside Worker (zero-copy local Blob slice / buffer)
// ============================================================================

const MAX_WORKER_READ_BYTES = 64 * 1024 * 1024; // 64 MB hard safety ceiling per worker slice read

async function readByteRange(source, start, end) {
  if (start >= end) return new Uint8Array(0);
  if (end - start > MAX_WORKER_READ_BYTES) {
    throw new RangeError(`Worker CSV byte slice (${end - start} B) exceeds ${MAX_WORKER_READ_BYTES} B safety bound`);
  }
  if (source.kind === 'blob') {
    const ab = await source.blob.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }
  if (source.kind === 'buffer') {
    const full = new Uint8Array(source.buffer);
    const relStart = Math.max(0, start - (source.baseOffset || 0));
    const relEnd = Math.min(full.length, Math.max(relStart, end - (source.baseOffset || 0)));
    return full.subarray(relStart, relEnd);
  }
  throw new Error(`Unknown source kind: ${source.kind}`);
}

async function handleIndexChunk(msg) {
  const { chunkIndex, source, chunkStart, chunkEnd } = msg;
  const bytes = msg.buffer ? new Uint8Array(msg.buffer) : await readByteRange(source, chunkStart, chunkEnd);
  const res = scanChunkTransducer(bytes, chunkIndex, msg.delimByte || 0);
  const transfer = Array.isArray(res.offsetsByState)
    ? [
        res.offsetsByState[0].buffer,
        res.offsetsByState[1].buffer,
        res.offsetsByState[2].buffer,
        res.offsetsByState[3].buffer
      ]
    : [res.offsets0.buffer, res.offsets1.buffer];
  return {
    result: res,
    transfer
  };
}

// ============================================================================
// Helpers for Overlay Reconstruction inside Workers
// ============================================================================

function buildClearedBitmapLookup(clearedColBitmaps, logicalColCount) {
  if (!Array.isArray(clearedColBitmaps) || clearedColBitmaps.length === 0) return null;
  const arr = new Array(Math.max(0, logicalColCount)).fill(null);
  for (let i = 0; i < clearedColBitmaps.length; i++) {
    const entry = clearedColBitmaps[i];
    if (entry && entry.col >= 0 && entry.bits && entry.bits.length > 0) {
      while (arr.length <= entry.col) arr.push(null);
      arr[entry.col] = { baseByte: entry.baseByte | 0, bits: entry.bits };
    }
  }
  return arr;
}

function isBitmapCleared(clearedLookup, logicalCol, physRowId) {
  if (!clearedLookup || logicalCol < 0 || logicalCol >= clearedLookup.length) return false;
  const entry = clearedLookup[logicalCol];
  if (!entry) return false;
  const byteIdx = (physRowId >>> 3) - entry.baseByte;
  if (byteIdx < 0 || byteIdx >= entry.bits.length) return false;
  return ((entry.bits[byteIdx] >>> (physRowId & 7)) & 1) !== 0;
}

function buildOverlayMaps(deletedRows, cellOverrides) {
  const deletedSet = deletedRows && deletedRows.length > 0 ? new Set(deletedRows) : null;
  let editMap = null;
  if (cellOverrides && cellOverrides.length > 0) {
    editMap = new Map();
    for (let i = 0; i < cellOverrides.length; i++) {
      const [rowId, col, val] = cellOverrides[i];
      let rowEdits = editMap.get(rowId);
      if (!rowEdits) {
        rowEdits = new Map();
        editMap.set(rowId, rowEdits);
      }
      rowEdits.set(col, val);
    }
  }
  return { deletedSet, editMap };
}

function getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, logicalCol) {
  if (!colConcatFormulaBaseOpIds || logicalCol < 0 || logicalCol >= colConcatFormulaBaseOpIds.length) return 0;
  return colConcatFormulaBaseOpIds[logicalCol] | 0;
}

function applyPhysFormulaOps(str, ops, logicalCol = -1, minOpId = 0) {
  if (!ops || ops.length === 0 || !str || typeof str !== 'string' || str.length < 2 || str.charCodeAt(0) !== 61) {
    return str;
  }
  let cur = str;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (minOpId > 0 && (op.id | 0) <= minOpId) continue;
    if (op.type === 'delete' || op.type === 'deleteCol') {
      cur = shiftFormulaColumnsOnDelete(cur, op.atCol, op.count);
    } else if (op.type === 'insert' || op.type === 'insertCol') {
      cur = shiftFormulaColumnsOnInsert(cur, op.atCol, op.count);
    } else if (op.type === 'moveCol') {
      cur = permuteFormulaColumns(cur, op.fromCol, op.count, op.toCol);
    } else if (op.type === 'deleteRows') {
      cur = shiftFormulaRowsOnDelete(cur, op.atRow, op.count);
    } else if (op.type === 'insertRow') {
      cur = shiftFormulaRowsOnInsert(cur, op.atRow, op.count);
    } else if (op.type === 'moveRows') {
      cur = permuteFormulaRows(cur, op.fromRow, op.count, op.toRow);
    } else if (op.type === 'translateCol') {
      if (logicalCol >= 0 && Array.isArray(op.targetCols) && op.targetCols.includes(logicalCol)) {
        cur = translateFormulaReferences(cur, 0, op.deltaCol | 0);
      }
    }
  }
  return cur;
}

function isColFormulaEnabled(colFormulaFlags, logicalCol) {
  if (!colFormulaFlags || logicalCol < 0 || logicalCol >= colFormulaFlags.length) return true;
  return colFormulaFlags[logicalCol] !== 0;
}

function evalWorkerConcatSpec(spec, rowId, buf, starts, ends, flags, fieldCount) {
  return evalLazyConcatSpec(spec, rowId, (oc) => {
    if (oc < 0 || oc >= fieldCount) return '';
    return decodeField(buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0);
  });
}

function hasPhysFormulaEqPrefix(buf, start, end, isQuoted) {
  if (start >= end) return false;
  if (buf[start] === 61) return true;
  if (isQuoted && buf[start] === BYTE_QUOTE && start + 1 < end && buf[start + 1] === 61) return true;
  return false;
}

function hasRawFormulaBytes(buf, start, end) {
  return end - start > 1 && buf[start] === 61;
}

function tryRecordPhysFormula(outArr, rowId, logicalCol, buf, fs, fe, isQ, physFormulaColOps) {
  if (!hasRawFormulaBytes(buf, fs, fe)) return null;
  const raw = decodeField(buf, fs, fe, isQ);
  if (raw.length <= 1 || raw.charCodeAt(0) !== 61 || raw.slice(1).trim().length === 0) return null;
  const rewritten = physFormulaColOps ? applyPhysFormulaOps(raw, physFormulaColOps, logicalCol, 0) : raw;
  const list = outArr || [];
  list.push([rowId, logicalCol, rewritten]);
  return list;
}

function tryRecordConcatFormula(outArr, rowId, logicalCol, val, physFormulaColOps = null, colConcatFormulaBaseOpIds = null) {
  if (!val || typeof val !== 'string' || val.length <= 1 || val.charCodeAt(0) !== 61 || val.slice(1).trim().length === 0) {
    return null;
  }
  const rewritten = physFormulaColOps
    ? applyPhysFormulaOps(val, physFormulaColOps, logicalCol, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, logicalCol))
    : val;
  const list = outArr || [];
  list.push([rowId, logicalCol, rewritten]);
  return list;
}

function hasUnquotedFlattenOrClampBytes(buf, start, end) {
  if (end - start > MAX_CSV_FIELD_BYTES) return true;
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b < 0x80) {
      if ((b < 32 && b !== 9) || b === 127) return true;
    } else if (b === 0xe2 && i + 2 < end && buf[i + 1] === 0x80 && (buf[i + 2] === 0xa8 || buf[i + 2] === 0xa9)) {
      return true;
    }
  }
  return false;
}

function countCleanUnquotedUtf8CodePoints(buf, start, end) {
  if (end - start > MAX_CSV_FIELD_BYTES) return -1;
  let cp = 0;
  let i = start;
  while (i < end) {
    const b0 = buf[i];
    if (b0 < 0x80) {
      if ((b0 < 32 && b0 !== 9) || b0 === 127) return -1;
      cp++;
      i++;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= end || (buf[i + 1] & 0xc0) !== 0x80) return -1;
      cp++;
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= end) return -1;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xe0 && b1 < 0xa0) return -1;
      if (b0 === 0xed && b1 >= 0xa0) return -1;
      if (b0 === 0xe2 && b1 === 0x80 && (b2 === 0xa8 || b2 === 0xa9)) return -1;
      cp++;
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= end) return -1;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
      if (b0 === 0xf0 && b1 < 0x90) return -1;
      if (b0 === 0xf4 && b1 >= 0x90) return -1;
      cp++;
      i += 4;
    } else {
      return -1;
    }
  }
  return cp;
}

function getLogicalFieldValue(
  bytes,
  starts,
  ends,
  flags,
  fieldCount,
  colMapping,
  logicalCol,
  rowEdits,
  clearedLookup = null,
  rowId = -1,
  physFormulaColOps = null,
  colConcatSpecs = null,
  colFormulaFlags = null,
  colConcatFormulaBaseOpIds = null
) {
  if (rowEdits && rowEdits.has(logicalCol)) {
    return rowEdits.get(logicalCol);
  }
  if (clearedLookup && isBitmapCleared(clearedLookup, logicalCol, rowId)) {
    return '';
  }
  const cSpec = colConcatSpecs && logicalCol >= 0 && logicalCol < colConcatSpecs.length ? colConcatSpecs[logicalCol] : null;
  if (cSpec) {
    const val = evalWorkerConcatSpec(cSpec, rowId, bytes, starts, ends, flags, fieldCount);
    const formulaOk = isColFormulaEnabled(colFormulaFlags, logicalCol);
    return formulaOk && physFormulaColOps && physFormulaColOps.length > 0
      ? applyPhysFormulaOps(val, physFormulaColOps, logicalCol, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, logicalCol))
      : val;
  }
  const origCol = colMapping[logicalCol];
  if (origCol < 0 || origCol >= fieldCount) return '';
  const f = flags[origCol];
  const decoded = decodeField(bytes, starts[origCol], ends[origCol], (f & 1) !== 0);
  const formulaOk = isColFormulaEnabled(colFormulaFlags, logicalCol);
  return formulaOk && physFormulaColOps && physFormulaColOps.length > 0
    ? applyPhysFormulaOps(decoded, physFormulaColOps, logicalCol, 0)
    : decoded;
}

/**
 * Helper to iterate physical rows in `[startPhysRow, endPhysRow)` grouped into ~4 MB byte windows,
 * using `pageOffsets` (either SharedArrayBuffer Float64Array or local slice starting at `basePageIdx`).
 */
async function forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startPhysRow, endPhysRow, targetRowSet, onRow, delimByte = 44) {
  if (startPhysRow >= endPhysRow) return;
  const firstPage = Math.floor(startPhysRow / pageSize);
  const lastPage = Math.floor((endPhysRow - 1) / pageSize);

  let p = firstPage;
  while (p <= lastPage) {
    const winStartPage = p;
    const winStartByte = pageOffsetsView[winStartPage - basePageIdx];
    let winEndPage = p;
    while (
      winEndPage < lastPage &&
      pageOffsetsView[winEndPage + 1 - basePageIdx] - winStartByte < SUB_WINDOW_BYTES
    ) {
      winEndPage++;
    }
    const winEndByte = pageOffsetsView[winEndPage + 1 - basePageIdx];
    const buf = await readByteRange(source, winStartByte, winEndByte);

    for (let page = winStartPage; page <= winEndPage; page++) {
      const pageRowStart = page * pageSize;
      const pageRowEnd = Math.min(totalPhysicalRows, pageRowStart + pageSize);
      const localStart = pageOffsetsView[page - basePageIdx] - winStartByte;
      const localEnd = pageOffsetsView[page + 1 - basePageIdx] - winStartByte;
      let cursor = localStart;

      for (let rowId = pageRowStart; rowId < pageRowEnd; rowId++) {
        const b = findNextRecordBoundary(buf, cursor, localEnd, delimByte);
        if (rowId >= startPhysRow && rowId < endPhysRow) {
          if (!targetRowSet || targetRowSet.has(rowId)) {
            onRow(rowId, buf, cursor, b.recordEnd);
          }
        }
        cursor = b.nextStart;
      }
    }

    p = winEndPage + 1;
  }
}

/**
 * Iterate over an explicit sorted `Uint32Array` of physical row IDs in sequential windows.
 */
async function forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, rowIds, onRow, delimByte = 44) {
  const n = rowIds.length;
  if (n === 0) return;

  let idx = 0;
  while (idx < n) {
    const winStartPage = Math.floor(rowIds[idx] / pageSize);
    const winStartByte = pageOffsetsView[winStartPage - basePageIdx];
    let winEndPage = winStartPage;

    // Extend window while next row's page is within SUB_WINDOW_BYTES and close enough (avoid downloading huge empty gaps)
    let look = idx + 1;
    while (look < n) {
      const nextPage = Math.floor(rowIds[look] / pageSize);
      const nextEndByte = pageOffsetsView[nextPage + 1 - basePageIdx];
      if (nextPage - winEndPage > 4 && nextEndByte - pageOffsetsView[winEndPage + 1 - basePageIdx] > 262144) {
        break;
      }
      if (nextEndByte - winStartByte > SUB_WINDOW_BYTES) break;
      winEndPage = nextPage;
      look++;
    }
    const winEndByte = pageOffsetsView[winEndPage + 1 - basePageIdx];
    const buf = await readByteRange(source, winStartByte, winEndByte);

    let cursorPage = -1;
    let cursorRow = 0;
    let cursorPos = 0;
    let pageLocalEnd = 0;

    while (idx < look) {
      const rowId = rowIds[idx];
      const page = Math.floor(rowId / pageSize);
      if (page !== cursorPage || rowId < cursorRow) {
        cursorPage = page;
        cursorRow = page * pageSize;
        cursorPos = pageOffsetsView[page - basePageIdx] - winStartByte;
        pageLocalEnd = pageOffsetsView[page + 1 - basePageIdx] - winStartByte;
      }
      while (cursorRow < rowId) {
        const skip = findNextRecordBoundary(buf, cursorPos, pageLocalEnd, delimByte);
        cursorPos = skip.nextStart;
        cursorRow++;
      }
      const b = findNextRecordBoundary(buf, cursorPos, pageLocalEnd, delimByte);
      onRow(rowId, buf, cursorPos, b.recordEnd, idx);
      cursorPos = b.nextStart;
      cursorRow++;
      idx++;
    }
  }
}

// ============================================================================
// Filter & Global Search (Zero-Copy Byte Predicates on Unedited Rows)
// ============================================================================

const MIN_NORMAL_F64 = 2.2250738585072014e-308;
function isNonZeroSubnormal(n) {
  return n !== 0 && Math.abs(n) < MIN_NORMAL_F64;
}

async function handleScanFilter(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    delimByte,
    colMapping,
    colTypes,
    filters,
    globalQuery,
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;
  const logicalColCount = colMapping.length;
  let maxOrigCol = 0;
  let hasAnyConcatSpec = false;
  for (let i = 0; i < logicalColCount; i++) {
    if (colMapping[i] + 1 > maxOrigCol) maxOrigCol = colMapping[i] + 1;
    if (colConcatSpecs && colConcatSpecs[i]) {
      hasAnyConcatSpec = true;
      const mc = maxOrigColInConcatSpec(colConcatSpecs[i]) + 1;
      if (mc > maxOrigCol) maxOrigCol = mc;
    }
  }
  const maxSpanCols = Math.max(1, maxOrigCol);
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  const queryStr = globalQuery ? String(globalQuery).trim() : '';
  const queryLower = queryStr.toLowerCase();
  const queryLowerBytes = queryLower ? encodeUtf8(queryLower) : null;

  // Pre-compile column filters (zero-copy byte needles for fast contains/eq/starts/ends).
  const compiledFilters = (filters || []).map((f) => {
    const allowedSet = f.allowedValues != null ? new Set(f.allowedValues) : null;
    const excludedSet = f.excludedValues != null ? new Set(f.excludedValues) : null;
    const cond = f.condition || null;
    const concatSpec = colConcatSpecs && colConcatSpecs[f.col] ? colConcatSpecs[f.col] : null;
    const formulaEnabled = isColFormulaEnabled(colFormulaFlags, f.col);
    let fastOp = null;
    let fastBytes = null;
    let fastStr = '';
    let fastCS = false;
    let fastNum1 = NaN;
    let fastNum2 = NaN;

    const resolvedColType = f.colType || (colTypes && colTypes[f.col]) || 'string';
    if (!concatSpec && cond && !allowedSet && !excludedSet && !Array.isArray(cond.clauses)) {
      const op = cond.op || cond.operator || cond.type;
      const v1 = cond.value !== undefined ? cond.value : cond.min;
      const v2 = cond.value2 !== undefined ? cond.value2 : cond.max;
      fastCS = Boolean(cond.caseSensitive);
      const s1 = v1 == null ? '' : String(v1);
      const isInlineCompound = op !== 'between' && /\s+(?:AND|OR)\s+/.test(s1);
      if (!isInlineCompound && (op === 'contains' || op === 'eq') && s1.length > 0 && resolvedColType !== 'number' && resolvedColType !== 'date' && resolvedColType !== 'boolean') {
        fastOp = op;
        fastStr = fastCS ? s1 : s1.toLowerCase();
        fastBytes = encodeUtf8(fastStr);
      } else if (
        !isInlineCompound &&
        (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte' || op === 'between' || op === 'eq' || op === 'neq') &&
        resolvedColType === 'number' &&
        !hasMoreThan15Digits(v1) &&
        (op !== 'between' || !hasMoreThan15Digits(v2))
      ) {
        fastNum1 = parseNumericValue(v1);
        fastNum2 = op === 'between' ? parseNumericValue(v2) : NaN;
        if (
          !Number.isNaN(fastNum1) &&
          Math.abs(fastNum1) < 9e15 &&
          !isNonZeroSubnormal(fastNum1) &&
          (op !== 'between' || (!Number.isNaN(fastNum2) && Math.abs(fastNum2) < 9e15 && !isNonZeroSubnormal(fastNum2)))
        ) {
          fastOp = `num_${op}`;
        }
      }
    }

    return {
      col: f.col,
      origCol: colMapping[f.col],
      concatSpec,
      formulaEnabled,
      colType: f.colType || colTypes[f.col] || 'string',
      allowedValues: allowedSet,
      excludedValues: excludedSet,
      includeBlanks: f.includeBlanks,
      condition: cond,
      fastOp,
      fastBytes,
      fastStr,
      fastCS,
      fastNum1,
      fastNum2
    };
  });

  // Pre-compile fast allowed-value byte check only when string set is small
  const matches = [];

  await forEachPhysicalRowBatch(
    source,
    pageOffsetsView,
    basePageIdx,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    null,
    (rowId, buf, recStart, recEnd) => {
      if (deletedSet && deletedSet.has(rowId)) return;
      const rowEdits = editMap ? editMap.get(rowId) : null;
      const fieldCount = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);

      // 1. Check column filters
      for (let fi = 0; fi < compiledFilters.length; fi++) {
        const cf = compiledFilters[fi];
        const hasEdit = rowEdits && rowEdits.has(cf.col);
        const isCleared = !hasEdit && clearedLookup && isBitmapCleared(clearedLookup, cf.col, rowId);

        if (!allowRawFormulas && cf.formulaEnabled && !hasEdit && !isCleared) {
          if (cf.concatSpec) {
            let cVal = evalWorkerConcatSpec(cf.concatSpec, rowId, buf, starts, ends, flags, fieldCount);
            const nextPf = tryRecordConcatFormula(physFormulas, rowId, cf.col, cVal, physFormulaColOps, colConcatFormulaBaseOpIds);
            if (nextPf) {
              physFormulas = nextPf;
              continue;
            }
            if (physFormulaColOps && cVal.length > 1 && cVal.charCodeAt(0) === 61) {
              cVal = applyPhysFormulaOps(cVal, physFormulaColOps, cf.col, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, cf.col));
            }
            if (!matchFilterSpec(cVal, cf, cf.colType)) return;
            continue;
          }
          const oc = cf.origCol;
          if (oc >= 0 && oc < fieldCount && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
            const nextPf = tryRecordPhysFormula(physFormulas, rowId, cf.col, buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0, physFormulaColOps);
            if (nextPf) {
              physFormulas = nextPf;
              continue;
            }
          }
        }

        if (!hasEdit && !isCleared && cf.fastOp) {
          const oc = cf.origCol;
          const exists = oc >= 0 && oc < fieldCount;
          const fs = exists ? starts[oc] : 0;
          const fe = exists ? ends[oc] : 0;
          const isQ = exists ? (flags[oc] & 1) !== 0 : false;

          if (cf.formulaEnabled && physFormulaColOps && exists && hasPhysFormulaEqPrefix(buf, fs, fe, isQ)) {
            const val = getLogicalFieldValue(buf, starts, ends, flags, fieldCount, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
            if (!matchFilterSpec(val, cf, cf.colType)) return;
            continue;
          }

          if (cf.fastOp === 'contains') {
            if (!exists) return;
            if (!isQ && hasUnquotedFlattenOrClampBytes(buf, fs, fe)) {
              const val = getLogicalFieldValue(buf, starts, ends, flags, fieldCount, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
              if (!matchFilterSpec(val, cf, cf.colType)) return;
              continue;
            }
            const ok = cf.fastCS
              ? containsBytesCS(buf, fs, fe, cf.fastBytes, cf.fastStr, isQ)
              : containsBytesCI(buf, fs, fe, cf.fastBytes, cf.fastStr, isQ);
            if (!ok) return;
            continue;
          }
          if (cf.fastOp === 'eq') {
            if (exists && !isQ && hasUnquotedFlattenOrClampBytes(buf, fs, fe)) {
              const val = getLogicalFieldValue(buf, starts, ends, flags, fieldCount, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
              if (!matchFilterSpec(val, cf, cf.colType)) return;
              continue;
            }
            const ok = cf.fastCS
              ? equalsBytesCS(buf, fs, fe, cf.fastBytes, cf.fastStr, isQ)
              : equalsBytesCI(buf, fs, fe, cf.fastBytes, cf.fastStr, isQ);
            if (!ok) return;
            continue;
          }
          // Numeric fast-path directly on Uint8Array bytes
          if (!exists || fs >= fe) {
            if (cf.fastOp === 'num_neq' && cf.includeBlanks !== false) continue;
            return;
          }
          let ts = fs;
          let te = fe;
          while (ts < te && (buf[ts] === 32 || buf[ts] === 9)) ts++;
          while (te > ts && (buf[te - 1] === 32 || buf[te - 1] === 9)) te--;
          if (ts >= te) {
            if (cf.fastOp === 'num_neq') continue;
            return;
          }
          let digitCount = 0;
          let needsSlowPath = isQ;
          if (!needsSlowPath) {
            for (let bi = ts; bi < te; bi++) {
              const ch = buf[bi];
              if (ch >= 48 && ch <= 57) {
                digitCount++;
                if (digitCount > 15) {
                  needsSlowPath = true;
                  break;
                }
              } else if (ch === 36 || ch === 44 || ch === 34 || ch >= 128 || (ch < 32 && ch !== 9) || ch === 127) {
                needsSlowPath = true;
                break;
              }
            }
          }
          if (needsSlowPath) {
            const val = getLogicalFieldValue(buf, starts, ends, flags, fieldCount, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
            if (!matchFilterSpec(val, cf, cf.colType)) return;
            continue;
          }
          const num = parseNumericBytes(buf, ts, te);
          if (Number.isNaN(num)) {
            if (cf.fastOp === 'num_neq') continue;
            return;
          }
          if (cf.fastOp === 'num_gt' && !(num > cf.fastNum1)) return;
          if (cf.fastOp === 'num_gte' && !(num >= cf.fastNum1)) return;
          if (cf.fastOp === 'num_lt' && !(num < cf.fastNum1)) return;
          if (cf.fastOp === 'num_lte' && !(num <= cf.fastNum1)) return;
          if (cf.fastOp === 'num_eq' && !(num === cf.fastNum1)) return;
          if (cf.fastOp === 'num_neq' && !(num !== cf.fastNum1)) return;
          if (cf.fastOp === 'num_between') {
            const lo = Math.min(cf.fastNum1, cf.fastNum2);
            const hi = Math.max(cf.fastNum1, cf.fastNum2);
            if (!(num >= lo && num <= hi)) return;
          }
          continue;
        }

        const val = getLogicalFieldValue(buf, starts, ends, flags, fieldCount, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
        if (!matchFilterSpec(val, cf, cf.colType)) return;
      }

      // 2. Check global search across all logical columns
      if (queryLowerBytes) {
        let hit = false;
        let rowGlobalFormula = false;
        if (!rowEdits && !clearedLookup && !hasAnyConcatSpec && maxOrigCol === logicalColCount) {
          // Ultra-fast raw record byte scan when no inserted/deleted columns or edits affect this row.
          // Note: check field by field so query won't accidentally match across delimiters unless quoted.
          for (let c = 0; c < logicalColCount; c++) {
            const oc = colMapping[c];
            if (oc < 0 || oc >= fieldCount) continue;
            const isQ = (flags[oc] & 1) !== 0;
            const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
            if (!allowRawFormulas && fEnabled && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
              const nextPf = tryRecordPhysFormula(physFormulas, rowId, c, buf, starts[oc], ends[oc], isQ, physFormulaColOps);
              if (nextPf) {
                physFormulas = nextPf;
                rowGlobalFormula = true;
                continue;
              }
            }
            if (fEnabled && physFormulaColOps && hasPhysFormulaEqPrefix(buf, starts[oc], ends[oc], isQ)) {
              const v = applyPhysFormulaOps(decodeField(buf, starts[oc], ends[oc], isQ), physFormulaColOps, c, 0);
              if (v.toLowerCase().includes(queryLower)) {
                hit = true;
                break;
              }
            } else if (containsBytesCI(buf, starts[oc], ends[oc], queryLowerBytes, queryLower, isQ)) {
              hit = true;
              break;
            }
          }
        } else {
          for (let c = 0; c < logicalColCount; c++) {
            if (rowEdits && rowEdits.has(c)) {
              if (String(rowEdits.get(c)).toLowerCase().includes(queryLower)) {
                hit = true;
                break;
              }
            } else if (clearedLookup && isBitmapCleared(clearedLookup, c, rowId)) {
              continue;
            } else if (colConcatSpecs && colConcatSpecs[c]) {
              let v = evalWorkerConcatSpec(colConcatSpecs[c], rowId, buf, starts, ends, flags, fieldCount);
              const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
              if (!allowRawFormulas && fEnabled) {
                const nextPf = tryRecordConcatFormula(physFormulas, rowId, c, v, physFormulaColOps, colConcatFormulaBaseOpIds);
                if (nextPf) {
                  physFormulas = nextPf;
                  rowGlobalFormula = true;
                  continue;
                }
              }
              if (fEnabled && physFormulaColOps && v.length > 1 && v.charCodeAt(0) === 61) {
                v = applyPhysFormulaOps(v, physFormulaColOps, c, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, c));
              }
              if (v.toLowerCase().includes(queryLower)) {
                hit = true;
                break;
              }
            } else {
              const oc = colMapping[c];
              if (oc >= 0 && oc < fieldCount) {
                const isQ = (flags[oc] & 1) !== 0;
                const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
                if (!allowRawFormulas && fEnabled && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
                  const nextPf = tryRecordPhysFormula(physFormulas, rowId, c, buf, starts[oc], ends[oc], isQ, physFormulaColOps);
                  if (nextPf) {
                    physFormulas = nextPf;
                    rowGlobalFormula = true;
                    continue;
                  }
                }
                if (fEnabled && physFormulaColOps && hasPhysFormulaEqPrefix(buf, starts[oc], ends[oc], isQ)) {
                  const v = applyPhysFormulaOps(decodeField(buf, starts[oc], ends[oc], isQ), physFormulaColOps, c, 0);
                  if (v.toLowerCase().includes(queryLower)) {
                    hit = true;
                    break;
                  }
                } else if (containsBytesCI(buf, starts[oc], ends[oc], queryLowerBytes, queryLower, isQ)) {
                  hit = true;
                  break;
                }
              }
            }
          }
        }
        if (!hit && !rowGlobalFormula) return;
      }

      matches.push(rowId);
    },
    delimByte
  );

  const out = Uint32Array.from(matches);
  return {
    result: { rowIds: out, startRow, endRow, physFormulas },
    transfer: [out.buffer]
  };
}

// ============================================================================
// Late-Materialization Multi-Column Sort
// ============================================================================

async function handleSortChunk(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    rowIdsInput, // optional Uint32Array subset (sorted ascending physical IDs!)
    delimByte,
    colMapping,
    sortSpecs, // [{ col, dir, colType }]
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;

  let maxOrigCol = 0;
  for (let i = 0; i < sortSpecs.length; i++) {
    const oc = colMapping[sortSpecs[i].col];
    if (oc + 1 > maxOrigCol) maxOrigCol = oc + 1;
    const cSpec = colConcatSpecs && colConcatSpecs[sortSpecs[i].col];
    if (cSpec) {
      const mc = maxOrigColInConcatSpec(cSpec) + 1;
      if (mc > maxOrigCol) maxOrigCol = mc;
    }
  }
  const maxSpanCols = Math.max(1, maxOrigCol);
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  const rowIdsList = [];
  // Per-spec key builders
  const specBuilders = sortSpecs.map((spec) => {
    const ct = spec.colType || 'string';
    const concatSpec = colConcatSpecs && colConcatSpecs[spec.col] ? colConcatSpecs[spec.col] : null;
    const formulaEnabled = isColFormulaEnabled(colFormulaFlags, spec.col);
    if (ct === 'number' || ct === 'date' || ct === 'boolean' || ct === 'length') {
      return {
        kind: ct,
        dir: spec.dir === 'desc' ? 'desc' : 'asc',
        col: spec.col,
        origCol: colMapping[spec.col],
        concatSpec,
        formulaEnabled,
        nums: [],
        tags: [], // 0 = valid, 1 = non-numeric/text, 2 = blank
        bigStrs: null, // Map<localIdx, rawStr> allocated lazily ONLY if >15-digit numbers appear
        boolStrs: ct === 'boolean' ? [] : null,
        textFallbacks: null // Map<localIdx, string> allocated lazily when a row gets tag = 1
      };
    }
    return {
      kind: 'string',
      dir: spec.dir === 'desc' ? 'desc' : 'asc',
      col: spec.col,
      origCol: colMapping[spec.col],
      concatSpec,
      formulaEnabled,
      useDict: true,
      dictMap: new Map(),
      dictStrings: [],
      codes: [],
      rawStrings: null
    };
  });

  const recordRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const fieldCount = maxOrigCol > 0
      ? scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags)
      : 0;

    const localIdx = rowIdsList.length;
    rowIdsList.push(rowId);

    for (let s = 0; s < specBuilders.length; s++) {
      const sb = specBuilders[s];
      const hasEdit = rowEdits && rowEdits.has(sb.col);
      const isCleared = !hasEdit && clearedLookup && isBitmapCleared(clearedLookup, sb.col, rowId);
      const oc = sb.origCol;

      if (!allowRawFormulas && sb.formulaEnabled && !sb.concatSpec && !hasEdit && !isCleared && oc >= 0 && oc < fieldCount && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
        const nextPf = tryRecordPhysFormula(physFormulas, rowId, sb.col, buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0, physFormulaColOps);
        if (nextPf) {
          physFormulas = nextPf;
          if (sb.kind === 'number' || sb.kind === 'date' || sb.kind === 'length') {
            sb.nums.push(NaN);
            sb.tags.push(2);
          } else if (sb.kind === 'boolean') {
            sb.nums.push(NaN);
            sb.tags.push(2);
            sb.boolStrs.push('');
          } else if (sb.useDict) {
            sb.codes.push(0);
          } else {
            sb.rawStrings.push('');
          }
          continue;
        }
      }

      let preConcatVal = null;
      if (sb.concatSpec && !hasEdit && !isCleared) {
        preConcatVal = evalWorkerConcatSpec(sb.concatSpec, rowId, buf, starts, ends, flags, fieldCount);
        if (!allowRawFormulas && sb.formulaEnabled) {
          const nextPf = tryRecordConcatFormula(physFormulas, rowId, sb.col, preConcatVal, physFormulaColOps, colConcatFormulaBaseOpIds);
          if (nextPf) {
            physFormulas = nextPf;
            if (sb.kind === 'number' || sb.kind === 'date' || sb.kind === 'length') {
              sb.nums.push(NaN);
              sb.tags.push(2);
            } else if (sb.kind === 'boolean') {
              sb.nums.push(NaN);
              sb.tags.push(2);
              sb.boolStrs.push('');
            } else if (sb.useDict) {
              sb.codes.push(0);
            } else {
              sb.rawStrings.push('');
            }
            continue;
          }
        }
        if (sb.formulaEnabled && physFormulaColOps && preConcatVal.length > 1 && preConcatVal.charCodeAt(0) === 61) {
          preConcatVal = applyPhysFormulaOps(preConcatVal, physFormulaColOps, sb.col, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, sb.col));
        }
      }

      if (sb.kind === 'length') {
        if (hasEdit || (!isCleared && sb.concatSpec)) {
          const str = hasEdit
            ? String(rowEdits.get(sb.col))
            : preConcatVal;
          if (str.length === 0) {
            sb.nums.push(NaN);
            sb.tags.push(2);
          } else {
            sb.nums.push(unicodeCodePointLength(str));
            sb.tags.push(0);
          }
        } else if (isCleared || oc < 0 || oc >= fieldCount || starts[oc] >= ends[oc]) {
          sb.nums.push(NaN);
          sb.tags.push(2);
        } else {
          const isQ = (flags[oc] & 1) !== 0;
          const fastCp = (!isQ && !(sb.formulaEnabled && physFormulaColOps && hasPhysFormulaEqPrefix(buf, starts[oc], ends[oc], false)))
            ? countCleanUnquotedUtf8CodePoints(buf, starts[oc], ends[oc])
            : -1;
          if (fastCp >= 0) {
            sb.nums.push(fastCp);
            sb.tags.push(0);
          } else {
            const d0 = decodeField(buf, starts[oc], ends[oc], isQ);
            const d = sb.formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d0, physFormulaColOps, sb.col, 0) : d0;
            if (d.length === 0) {
              sb.nums.push(NaN);
              sb.tags.push(2);
            } else {
              sb.nums.push(unicodeCodePointLength(d));
              sb.tags.push(0);
            }
          }
        }
      } else if (sb.kind === 'number') {
        if (hasEdit || (!isCleared && sb.concatSpec)) {
          const v = hasEdit
            ? String(rowEdits.get(sb.col))
            : preConcatVal;
          if (v.trim() === '') {
            sb.nums.push(NaN);
            sb.tags.push(2);
          } else {
            const n = parseSortNumericStr(v);
            sb.nums.push(n);
            if (Number.isNaN(n)) {
              sb.tags.push(1);
              (sb.textFallbacks || (sb.textFallbacks = new Map())).set(localIdx, v);
            } else {
              sb.tags.push(0);
              if (hasMoreThan15Digits(v) || isNonZeroSubnormal(n)) {
                if (!sb.bigStrs) sb.bigStrs = new Map();
                sb.bigStrs.set(localIdx, v);
              }
            }
          }
        } else if (isCleared || oc < 0 || oc >= fieldCount || starts[oc] >= ends[oc]) {
          sb.nums.push(NaN);
          sb.tags.push(2);
        } else {
          let fs = starts[oc];
          let fe = ends[oc];
          while (fs < fe && isAsciiWhitespace(buf[fs])) fs++;
          while (fe > fs && isAsciiWhitespace(buf[fe - 1])) fe--;
          if (fs >= fe) {
            sb.nums.push(NaN);
            sb.tags.push(2);
          } else {
            const isQ = (flags[oc] & 1) !== 0;
            const n = parseSortNumericBytes(buf, fs, fe, isQ);
            if (Number.isNaN(n)) {
              const rawStr = decodeField(buf, starts[oc], ends[oc], isQ);
              if (rawStr.trim().length === 0) {
                sb.nums.push(NaN);
                sb.tags.push(2);
              } else {
                const n2 = parseSortNumericStr(rawStr);
                if (!Number.isNaN(n2)) {
                  sb.nums.push(n2);
                  sb.tags.push(0);
                  if (hasMoreThan15Digits(rawStr) || isNonZeroSubnormal(n2)) {
                    if (!sb.bigStrs) sb.bigStrs = new Map();
                    sb.bigStrs.set(localIdx, rawStr);
                  }
                } else {
                  sb.nums.push(NaN);
                  sb.tags.push(1);
                  (sb.textFallbacks || (sb.textFallbacks = new Map())).set(localIdx, rawStr);
                }
              }
            } else {
              sb.nums.push(n);
              sb.tags.push(0);
              const isSub = isNonZeroSubnormal(n);
              if ((fe - fs) > 15 || isSub) {
                const rawStr = decodeField(buf, fs, fe, isQ);
                if (isSub || hasMoreThan15Digits(rawStr)) {
                  if (!sb.bigStrs) sb.bigStrs = new Map();
                  sb.bigStrs.set(localIdx, rawStr);
                }
              }
            }
          }
        }
      } else if (sb.kind === 'date') {
        const str = hasEdit
          ? String(rowEdits.get(sb.col))
          : isCleared
            ? ''
            : sb.concatSpec
              ? preConcatVal
              : oc >= 0 && oc < fieldCount
                ? (() => {
                    const d = decodeField(buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0);
                    return sb.formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d, physFormulaColOps, sb.col, 0) : d;
                  })()
                : '';
        if (str.trim() === '') {
          sb.nums.push(NaN);
          sb.tags.push(2);
        } else {
          const ms = parseDateValue(str);
          sb.nums.push(ms);
          if (Number.isNaN(ms)) {
            sb.tags.push(1);
            (sb.textFallbacks || (sb.textFallbacks = new Map())).set(localIdx, str);
          } else {
            sb.tags.push(0);
          }
        }
      } else if (sb.kind === 'boolean') {
        const str = hasEdit
          ? String(rowEdits.get(sb.col))
          : isCleared
            ? ''
            : sb.concatSpec
              ? preConcatVal
              : oc >= 0 && oc < fieldCount
                ? (() => {
                    const d = decodeField(buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0);
                    return sb.formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d, physFormulaColOps, sb.col, 0) : d;
                  })()
                : '';
        if (str.trim() === '') {
          sb.nums.push(NaN);
          sb.tags.push(2);
          sb.boolStrs.push('');
        } else {
          const br = parseBooleanSortRank(str);
          sb.nums.push(br >= 0 ? br : NaN);
          if (br >= 0) {
            sb.tags.push(0);
            sb.boolStrs.push(str);
          } else {
            sb.tags.push(1);
            sb.boolStrs.push('');
            (sb.textFallbacks || (sb.textFallbacks = new Map())).set(localIdx, str);
          }
        }
      } else {
        const rawStr = hasEdit
          ? String(rowEdits.get(sb.col))
          : isCleared
            ? ''
            : sb.concatSpec
              ? preConcatVal
              : oc >= 0 && oc < fieldCount
                ? (() => {
                    const d = decodeField(buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0);
                    return sb.formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d, physFormulaColOps, sb.col, 0) : d;
                  })()
                : '';
        const str = rawStr.trim().length === 0 ? '' : rawStr;
        if (sb.useDict) {
          let code = sb.dictMap.get(str);
          if (code === undefined) {
            if (sb.dictStrings.length >= MAX_DICT_CARDINALITY) {
              // Promote to raw strings array to avoid unbounded dictionary overhead.
              sb.useDict = false;
              sb.rawStrings = new Array(sb.codes.length);
              for (let k = 0; k < sb.codes.length; k++) {
                sb.rawStrings[k] = sb.dictStrings[sb.codes[k]];
              }
              sb.dictMap = null;
              sb.dictStrings = null;
              sb.codes = null;
              sb.rawStrings.push(str);
            } else {
              code = sb.dictStrings.length;
              sb.dictStrings.push(str);
              sb.dictMap.set(str, code);
              sb.codes.push(code);
            }
          } else {
            sb.codes.push(code);
          }
        } else {
          sb.rawStrings.push(str);
        }
      }
    }
  };

  if (rowIdsInput) {
    const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput);
    await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, recordRow, delimByte);
  } else {
    await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, recordRow, delimByte);
  }

  if (physFormulas !== null) {
    return { result: { rowIds: new Uint32Array(0), colKeys: [], physFormulas }, transfer: [] };
  }

  const n = rowIdsList.length;
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;

  // Prepare fast rank tables for dict string columns and fallback raw text arrays for NaN numbers/dates.
  for (let s = 0; s < specBuilders.length; s++) {
    const sb = specBuilders[s];
    if (sb.kind === 'string' && sb.useDict) {
      const m = sb.dictStrings.length;
      const perm = new Int32Array(m);
      for (let i = 0; i < m; i++) perm[i] = i;
      const emptyIdx = sb.dictMap.get('');
      perm.sort((a, b) => {
        if (a === emptyIdx) return 1;
        if (b === emptyIdx) return -1;
        return compareNaturalCI(sb.dictStrings[a], sb.dictStrings[b]);
      });
      const ranks = new Uint32Array(m);
      for (let rank = 0; rank < m; rank++) {
        ranks[perm[rank]] = rank;
      }
      sb.ranks = ranks;
      sb.emptyCode = emptyIdx === undefined ? 0xffffffff : emptyIdx;
    }
  }

  // Sort indices locally using multi-column comparator.
  order.sort((ia, ib) => {
    for (let s = 0; s < specBuilders.length; s++) {
      const sb = specBuilders[s];
      const mult = sb.dir === 'desc' ? -1 : 1;

      if (sb.kind === 'number' || sb.kind === 'date' || sb.kind === 'boolean' || sb.kind === 'length') {
        const ta = sb.tags[ia];
        const tb = sb.tags[ib];
        if (ta !== tb) {
          // 0 (valid) < 1 (text) < 2 (blank always last)
          return ta < tb ? -1 : 1;
        }
        if (ta === 0) {
          const va = sb.nums[ia];
          const vb = sb.nums[ib];
          if (va !== vb) return (va < vb ? -1 : 1) * mult;
          if (sb.kind === 'boolean' && sb.boolStrs !== null) {
            const cmp = compareNaturalCI(sb.boolStrs[ia] || '', sb.boolStrs[ib] || '');
            if (cmp !== 0) return cmp * mult;
          }
          if (sb.bigStrs !== null) {
            const sa = sb.bigStrs.get(ia);
            const sbRaw = sb.bigStrs.get(ib);
            if (sa !== undefined || sbRaw !== undefined) {
              const exactCmp = compareExactDecimalStrings(sa ?? String(va), sbRaw ?? String(vb));
              if (!Number.isNaN(exactCmp) && exactCmp !== 0) return exactCmp * mult;
            }
          }
        } else if (ta === 1 && sb.textFallbacks !== null) {
          const sa = sb.textFallbacks.get(ia) || '';
          const sbStr = sb.textFallbacks.get(ib) || '';
          const cmp = compareNaturalCI(sa, sbStr);
          if (cmp !== 0) return cmp * mult;
        }
        continue;
      }

      if (sb.useDict) {
        const ca = sb.codes[ia];
        const cb = sb.codes[ib];
        if (ca === cb) continue;
        if (ca === sb.emptyCode) return 1;
        if (cb === sb.emptyCode) return -1;
        const ra = sb.ranks[ca];
        const rb = sb.ranks[cb];
        if (ra !== rb) return (ra < rb ? -1 : 1) * mult;
      } else {
        const sa = sb.rawStrings[ia];
        const sbStr = sb.rawStrings[ib];
        if (sa === sbStr) continue;
        if (sa === '') return 1;
        if (sbStr === '') return -1;
        const cmp = compareNaturalCI(sa, sbStr);
        if (cmp !== 0) return cmp * mult;
      }
    }
    return rowIdsList[ia] - rowIdsList[ib];
  });

  // Pack sorted rowIds + sorted column keys for zero-copy k-way merge on main thread.
  const transfer = [];
  const sortedRowIds = new Uint32Array(n);
  for (let i = 0; i < n; i++) sortedRowIds[i] = rowIdsList[order[i]];
  transfer.push(sortedRowIds.buffer);

  const MAX_SORT_KEY_UTF8_BYTES = 16384;
  const MAX_PACKED_SORT_BYTES = 0x7fffffff;
  let sortKeyTruncated = false;
  let maxSortKeyBytes = 0;
  const colKeys = specBuilders.map((sb) => {
    if (sb.kind === 'number' || sb.kind === 'date' || sb.kind === 'boolean' || sb.kind === 'length') {
      const vals = new Float64Array(n);
      const tags = new Uint8Array(n);
      let bigEntries = null;
      let textEntries = null;
      const sortedBoolStrs = sb.boolStrs !== null ? new Array(n) : null;
      for (let i = 0; i < n; i++) {
        const idx = order[i];
        vals[i] = sb.nums[idx];
        tags[i] = sb.tags[idx];
        if (sb.bigStrs !== null) {
          const rawStr = sb.bigStrs.get(idx);
          if (rawStr !== undefined) {
            if (!bigEntries) bigEntries = [];
            bigEntries.push([i, rawStr]);
          }
        }
        if (sb.textFallbacks !== null) {
          const tfStr = sb.textFallbacks.get(idx);
          if (tfStr !== undefined) {
            if (!textEntries) textEntries = [];
            textEntries.push([i, tfStr]);
          }
        }
        if (sortedBoolStrs !== null) {
          sortedBoolStrs[i] = sb.boolStrs[idx] || '';
        }
      }
      transfer.push(vals.buffer, tags.buffer);
      return { kind: sb.kind, dir: sb.dir, vals, tags, bigEntries, textEntries, boolStrs: sortedBoolStrs };
    }
    if (sb.useDict) {
      const codes = new Uint32Array(n);
      for (let i = 0; i < n; i++) codes[i] = sb.codes[order[i]];
      transfer.push(codes.buffer);
      return { kind: 'dict', dir: sb.dir, dictStrings: sb.dictStrings, codes };
    }
    // High-cardinality string: pack UTF-8 bytes + offsets (guarded against Uint32 offset wrap).
    const offsets = new Uint32Array(n + 1);
    let totalBytes = 0;
    const encoded = new Array(n);
    for (let i = 0; i < n; i++) {
      let eb = encodeUtf8(sb.rawStrings[order[i]]);
      if (eb.length > MAX_SORT_KEY_UTF8_BYTES) {
        sortKeyTruncated = true;
        if (eb.length > maxSortKeyBytes) maxSortKeyBytes = eb.length;
        let cut = MAX_SORT_KEY_UTF8_BYTES;
        while (cut > 0 && (eb[cut] & 0xc0) === 0x80) cut--;
        eb = eb.subarray(0, cut);
      }
      if (totalBytes + eb.length > MAX_PACKED_SORT_BYTES) {
        throw new RangeError('Packed sort key buffer exceeds safe 2 GB typed-array bound');
      }
      encoded[i] = eb;
      offsets[i] = totalBytes;
      totalBytes += eb.length;
    }
    offsets[n] = totalBytes;
    const packed = new Uint8Array(totalBytes);
    let off = 0;
    for (let i = 0; i < n; i++) {
      packed.set(encoded[i], off);
      off += encoded[i].length;
    }
    transfer.push(packed.buffer, offsets.buffer);
    return { kind: 'raw', dir: sb.dir, bytes: packed, offsets };
  });

  return {
    result: { rowIds: sortedRowIds, colKeys, sortKeyTruncated, maxSortKeyBytes, physFormulas: null },
    transfer
  };
}

// ============================================================================
// Exact Column Facets Aggregation
// ============================================================================

async function handleComputeFacets(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    delimByte,
    logicalCol,
    origCol,
    colMapping,
    colTypes,
    otherFilters,
    globalQuery,
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const targetConcatSpec = (colConcatSpecs && colConcatSpecs[logicalCol]) || msg.concatSpec || null;
  const targetFormulaEnabled = isColFormulaEnabled(colFormulaFlags, logicalCol);
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;
  const counts = new Map();
  let blanksCount = 0;
  let overflowed = false;

  const queryStr = globalQuery ? String(globalQuery).trim() : '';
  const queryLower = queryStr.toLowerCase();
  const queryLowerBytes = queryLower ? encodeUtf8(queryLower) : null;
  const compiledFilters = Array.isArray(otherFilters) && otherFilters.length > 0 && Array.isArray(colMapping)
    ? otherFilters.map((f) => ({
        col: f.col,
        origCol: colMapping[f.col],
        concatSpec: colConcatSpecs && colConcatSpecs[f.col] ? colConcatSpecs[f.col] : null,
        formulaEnabled: isColFormulaEnabled(colFormulaFlags, f.col),
        colType: f.colType || (colTypes && colTypes[f.col]) || 'string',
        allowedValues: f.allowedValues != null ? new Set(f.allowedValues) : null,
        excludedValues: f.excludedValues != null ? new Set(f.excludedValues) : null,
        includeBlanks: f.includeBlanks,
        condition: f.condition || null
      }))
    : null;
  const hasOtherConstraints = Boolean((compiledFilters && compiledFilters.length > 0) || (queryLowerBytes && Array.isArray(colMapping)));

  let maxSpanCols = Math.max(1, origCol + 1, targetConcatSpec ? maxOrigColInConcatSpec(targetConcatSpec) + 1 : 0);
  if (hasOtherConstraints) {
    for (let i = 0; i < colMapping.length; i++) {
      if (colMapping[i] + 1 > maxSpanCols) maxSpanCols = colMapping[i] + 1;
      if (colConcatSpecs && colConcatSpecs[i]) {
        const mc = maxOrigColInConcatSpec(colConcatSpecs[i]) + 1;
        if (mc > maxSpanCols) maxSpanCols = mc;
      }
    }
  }
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  await forEachPhysicalRowBatch(
    source,
    pageOffsetsView,
    basePageIdx,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    null,
    (rowId, buf, recStart, recEnd) => {
      if (deletedSet && deletedSet.has(rowId)) return;
      const rowEdits = editMap ? editMap.get(rowId) : null;
      let fc = -1;

      if (hasOtherConstraints) {
        fc = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);
        if (compiledFilters) {
          for (let fi = 0; fi < compiledFilters.length; fi++) {
            const cf = compiledFilters[fi];
            const hasEdit = rowEdits && rowEdits.has(cf.col);
            const isCleared = !hasEdit && clearedLookup && isBitmapCleared(clearedLookup, cf.col, rowId);
            if (!allowRawFormulas && cf.formulaEnabled && !hasEdit && !isCleared) {
              if (cf.concatSpec) {
                let cVal = evalWorkerConcatSpec(cf.concatSpec, rowId, buf, starts, ends, flags, fc);
                const nextPf = tryRecordConcatFormula(physFormulas, rowId, cf.col, cVal, physFormulaColOps, colConcatFormulaBaseOpIds);
                if (nextPf) {
                  physFormulas = nextPf;
                  continue;
                }
                if (physFormulaColOps && cVal.length > 1 && cVal.charCodeAt(0) === 61) {
                  cVal = applyPhysFormulaOps(cVal, physFormulaColOps, cf.col, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, cf.col));
                }
                if (!matchFilterSpec(cVal, cf, cf.colType)) return;
                continue;
              }
              if (cf.origCol >= 0 && cf.origCol < fc && hasRawFormulaBytes(buf, starts[cf.origCol], ends[cf.origCol])) {
                const nextPf = tryRecordPhysFormula(physFormulas, rowId, cf.col, buf, starts[cf.origCol], ends[cf.origCol], (flags[cf.origCol] & 1) !== 0, physFormulaColOps);
                if (nextPf) {
                  physFormulas = nextPf;
                  continue;
                }
              }
            }
            const fv = getLogicalFieldValue(buf, starts, ends, flags, fc, colMapping, cf.col, rowEdits, clearedLookup, rowId, physFormulaColOps, colConcatSpecs, colFormulaFlags, colConcatFormulaBaseOpIds);
            if (!matchFilterSpec(fv, cf, cf.colType)) return;
          }
        }
        if (queryLowerBytes) {
          let hit = false;
          let rowGlobalFormula = false;
          for (let c = 0; c < colMapping.length; c++) {
            if (rowEdits && rowEdits.has(c)) {
              if (String(rowEdits.get(c)).toLowerCase().includes(queryLower)) {
                hit = true;
                break;
              }
            } else if (clearedLookup && isBitmapCleared(clearedLookup, c, rowId)) {
              continue;
            } else if (colConcatSpecs && colConcatSpecs[c]) {
              let v = evalWorkerConcatSpec(colConcatSpecs[c], rowId, buf, starts, ends, flags, fc);
              const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
              if (!allowRawFormulas && fEnabled) {
                const nextPf = tryRecordConcatFormula(physFormulas, rowId, c, v, physFormulaColOps, colConcatFormulaBaseOpIds);
                if (nextPf) {
                  physFormulas = nextPf;
                  rowGlobalFormula = true;
                  continue;
                }
              }
              if (fEnabled && physFormulaColOps && v.length > 1 && v.charCodeAt(0) === 61) {
                v = applyPhysFormulaOps(v, physFormulaColOps, c, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, c));
              }
              if (v.toLowerCase().includes(queryLower)) {
                hit = true;
                break;
              }
            } else {
              const oc = colMapping[c];
              if (oc >= 0 && oc < fc) {
                const isQ = (flags[oc] & 1) !== 0;
                const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
                if (!allowRawFormulas && fEnabled && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
                  const nextPf = tryRecordPhysFormula(physFormulas, rowId, c, buf, starts[oc], ends[oc], isQ, physFormulaColOps);
                  if (nextPf) {
                    physFormulas = nextPf;
                    rowGlobalFormula = true;
                    continue;
                  }
                }
                if (fEnabled && physFormulaColOps && hasPhysFormulaEqPrefix(buf, starts[oc], ends[oc], isQ)) {
                  const v = applyPhysFormulaOps(decodeField(buf, starts[oc], ends[oc], isQ), physFormulaColOps, c, 0);
                  if (v.toLowerCase().includes(queryLower)) {
                    hit = true;
                    break;
                  }
                } else if (containsBytesCI(buf, starts[oc], ends[oc], queryLowerBytes, queryLower, isQ)) {
                  hit = true;
                  break;
                }
              }
            }
          }
          if (!hit && !rowGlobalFormula) return;
        }
      }

      let val;
      if (rowEdits && rowEdits.has(logicalCol)) {
        val = String(rowEdits.get(logicalCol));
      } else if (clearedLookup && isBitmapCleared(clearedLookup, logicalCol, rowId)) {
        val = '';
      } else if (targetConcatSpec) {
        if (fc < 0) {
          fc = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);
        }
        val = evalWorkerConcatSpec(targetConcatSpec, rowId, buf, starts, ends, flags, fc);
        if (!allowRawFormulas && targetFormulaEnabled) {
          const nextPf = tryRecordConcatFormula(physFormulas, rowId, logicalCol, val, physFormulaColOps, colConcatFormulaBaseOpIds);
          if (nextPf) {
            physFormulas = nextPf;
            return;
          }
        }
        if (targetFormulaEnabled && physFormulaColOps && val.length > 1 && val.charCodeAt(0) === 61) {
          val = applyPhysFormulaOps(val, physFormulaColOps, logicalCol, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, logicalCol));
        }
      } else if (origCol < 0) {
        val = '';
      } else {
        if (fc < 0) {
          fc = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);
        }
        if (origCol >= fc) {
          val = '';
        } else {
          if (!allowRawFormulas && targetFormulaEnabled && hasRawFormulaBytes(buf, starts[origCol], ends[origCol])) {
            const nextPf = tryRecordPhysFormula(physFormulas, rowId, logicalCol, buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0, physFormulaColOps);
            if (nextPf) {
              physFormulas = nextPf;
              return;
            }
          }
          val = decodeField(buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0);
          if (targetFormulaEnabled && physFormulaColOps) val = applyPhysFormulaOps(val, physFormulaColOps, logicalCol, 0);
        }
      }
      if (val === '') {
        blanksCount++;
      } else {
        const prev = counts.get(val);
        if (prev !== undefined) {
          counts.set(val, prev + 1);
        } else if (counts.size < MAX_FACET_DISTINCT) {
          counts.set(val, 1);
        } else {
          overflowed = true;
        }
      }
    },
    delimByte
  );

  if (physFormulas !== null) {
    return { result: { entries: [], blanksCount: 0, overflowed: false, physFormulas }, transfer: [] };
  }

  return {
    result: { entries: Array.from(counts.entries()), blanksCount, overflowed, physFormulas: null },
    transfer: []
  };
}

// ============================================================================
// Selection Rectangle Statistics (Full-Range Multicore Aggregation)
// ============================================================================

const EXACT_DECIMAL_STATS_RE = /^[+-]?\d+(?:\.\d+)?$/;

function parseExactDecimalForStats(raw) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  if (!EXACT_DECIMAL_STATS_RE.test(s)) return null;
  const neg = s.charCodeAt(0) === 45;
  const body = (neg || s.charCodeAt(0) === 43) ? s.slice(1) : s;
  const dotIdx = body.indexOf('.');
  let intPart = body;
  let fracPart = '';
  if (dotIdx !== -1) {
    intPart = body.slice(0, dotIdx);
    let end = body.length;
    while (end > dotIdx + 1 && body.charCodeAt(end - 1) === 48) end--;
    fracPart = body.slice(dotIdx + 1, end);
  }
  const scale = fracPart.length;
  let val = BigInt(intPart + fracPart);
  if (neg && val !== 0n) val = -val;
  return { val, scale, highPrec: hasMoreThan15Digits(s) };
}

async function handleComputeStats(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    rowIdsInput,
    delimByte,
    colMapping,
    c1,
    c2,
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;

  let maxOrigCol = 0;
  for (let c = c1; c <= c2; c++) {
    const oc = colMapping[c];
    if (oc + 1 > maxOrigCol) maxOrigCol = oc + 1;
    if (colConcatSpecs && colConcatSpecs[c]) {
      const mc = maxOrigColInConcatSpec(colConcatSpecs[c]) + 1;
      if (mc > maxOrigCol) maxOrigCol = mc;
    }
  }
  const maxSpanCols = Math.max(1, maxOrigCol);
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  let count = 0;
  let nonEmptyCount = 0;
  let numericCount = 0;
  let sum = 0;
  let mean = 0;
  let m2 = 0;
  let min = Infinity;
  let max = -Infinity;

  let exactValid = true;
  let hasHighPrec = false;
  let exactScale = 0;
  let exactSum = 0n;
  let exactMin = null;
  let exactMax = null;
  let exactAnchor = null;
  let sMean = 0;
  let sM2 = 0;

  const scaledBigIntToFloat = (bigVal, scale) => {
    if (scale === 0 && bigVal >= -9007199254740991n && bigVal <= 9007199254740991n) {
      return Number(bigVal);
    }
    if (scale <= 18 && bigVal >= -9007199254740991n && bigVal <= 9007199254740991n) {
      return Number(bigVal) / (10 ** scale);
    }
    if (bigVal === 0n) return 0;
    const neg = bigVal < 0n;
    const s = (neg ? -bigVal : bigVal).toString();
    if (scale <= 0) return Number(neg ? `-${s}` : s);
    let decStr;
    if (s.length <= scale) {
      const lead = s[0];
      const rest = s.slice(1, 20);
      const exp = s.length - 1 - scale;
      decStr = `${neg ? '-' : ''}${lead}${rest ? `.${rest}` : ''}e${exp}`;
    } else {
      const split = s.length - scale;
      const intPart = s.slice(0, split);
      const fracPart = s.slice(split, split + 20);
      decStr = `${neg ? '-' : ''}${intPart}.${fracPart}`;
    }
    return Number(decStr);
  };

  const pushNumeric = (num, rawStr) => {
    numericCount++;
    sum += num;
    const delta = num - mean;
    mean += delta / numericCount;
    m2 += delta * (num - mean);
    if (num < min) min = num;
    if (num > max) max = num;

    if (exactValid) {
      const parsed = parseExactDecimalForStats(rawStr);
      if (!parsed) {
        exactValid = false;
      } else {
        if (parsed.highPrec) hasHighPrec = true;
        let val = parsed.val;
        if (parsed.scale > exactScale) {
          const mul = 10n ** BigInt(parsed.scale - exactScale);
          exactSum *= mul;
          if (exactMin !== null) exactMin *= mul;
          if (exactMax !== null) exactMax *= mul;
          if (exactAnchor !== null) exactAnchor *= mul;
          exactScale = parsed.scale;
        } else if (parsed.scale < exactScale) {
          val *= 10n ** BigInt(exactScale - parsed.scale);
        }
        exactSum += val;
        if (exactMin === null || val < exactMin) exactMin = val;
        if (exactMax === null || val > exactMax) exactMax = val;
        if (exactAnchor === null) {
          exactAnchor = val;
          sMean = 0;
          sM2 = 0;
        } else {
          const diffBig = val - exactAnchor;
          const xShifted = scaledBigIntToFloat(diffBig, exactScale);
          const sd = xShifted - sMean;
          sMean += sd / numericCount;
          sM2 += sd * (xShifted - sMean);
        }
      }
    }
  };

  const onRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const fc = maxOrigCol > 0
      ? scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags)
      : 0;

    for (let c = c1; c <= c2; c++) {
      count++;
      if (rowEdits && rowEdits.has(c)) {
        const v = String(rowEdits.get(c));
        if (v.trim() !== '') {
          nonEmptyCount++;
          const num = parseNumericValue(v);
          if (!Number.isNaN(num)) {
            pushNumeric(num, v);
          }
        }
        continue;
      }
      if (clearedLookup && isBitmapCleared(clearedLookup, c, rowId)) {
        continue;
      }
      const cSpec = colConcatSpecs && colConcatSpecs[c] ? colConcatSpecs[c] : null;
      if (cSpec) {
        let v = evalWorkerConcatSpec(cSpec, rowId, buf, starts, ends, flags, fc);
        const fEnabled = isColFormulaEnabled(colFormulaFlags, c);
        if (!allowRawFormulas && fEnabled) {
          const nextPf = tryRecordConcatFormula(physFormulas, rowId, c, v, physFormulaColOps, colConcatFormulaBaseOpIds);
          if (nextPf) {
            physFormulas = nextPf;
            continue;
          }
        }
        if (fEnabled && physFormulaColOps && v.length > 1 && v.charCodeAt(0) === 61) {
          v = applyPhysFormulaOps(v, physFormulaColOps, c, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, c));
        }
        if (v.trim() !== '') {
          nonEmptyCount++;
          const num = parseNumericValue(v);
          if (!Number.isNaN(num)) {
            pushNumeric(num, v);
          }
        }
        continue;
      }
      const oc = colMapping[c];
      if (oc < 0 || oc >= fc) continue;
      const fs = starts[oc];
      const fe = ends[oc];
      if (fs >= fe) continue;
      const isQ = (flags[oc] & 1) !== 0;
      if (!allowRawFormulas && isColFormulaEnabled(colFormulaFlags, c) && hasRawFormulaBytes(buf, fs, fe)) {
        const nextPf = tryRecordPhysFormula(physFormulas, rowId, c, buf, fs, fe, isQ, physFormulaColOps);
        if (nextPf) {
          physFormulas = nextPf;
          continue;
        }
      }
      if (isQ) {
        const decoded = decodeField(buf, fs, fe, true);
        if (decoded.trim().length === 0) continue;
        nonEmptyCount++;
        const num = parseNumericValue(decoded);
        if (!Number.isNaN(num)) {
          pushNumeric(num, decoded);
        }
        continue;
      }
      let ts = fs;
      let te = fe;
      while (ts < te && (buf[ts] === 32 || buf[ts] === 9)) ts++;
      while (te > ts && (buf[te - 1] === 32 || buf[te - 1] === 9)) te--;
      if (ts >= te) continue;
      if (buf[ts] >= 128 || buf[te - 1] >= 128 || hasUnquotedFlattenOrClampBytes(buf, ts, te)) {
        const decoded = decodeField(buf, fs, fe, false);
        if (decoded.trim().length === 0) continue;
        nonEmptyCount++;
        const num = parseNumericValue(decoded);
        if (!Number.isNaN(num)) {
          pushNumeric(num, decoded);
        }
        continue;
      }
      nonEmptyCount++;
      const num = parseNumericBytes(buf, ts, te);
      if (!Number.isNaN(num)) {
        const rawStr = exactValid ? decodeField(buf, ts, te, false) : '';
        pushNumeric(num, rawStr);
      }
    }
  };

  if (rowIdsInput) {
    const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput);
    await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, onRow, delimByte);
  } else {
    await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, onRow, delimByte);
  }

  if (physFormulas !== null) {
    return {
      result: {
        count: 0,
        nonEmptyCount: 0,
        numericCount: 0,
        sum: 0,
        mean: 0,
        m2: 0,
        min: Infinity,
        max: -Infinity,
        exactValid: true,
        exact: null,
        physFormulas
      },
      transfer: []
    };
  }

  return {
    result: {
      count,
      nonEmptyCount,
      numericCount,
      sum,
      mean,
      m2,
      min,
      max,
      exactValid,
      exact: exactValid && numericCount > 0 ? {
        hasHighPrec,
        scale: exactScale,
        sum: exactSum.toString(),
        min: exactMin.toString(),
        max: exactMax.toString(),
        anchor: exactAnchor.toString(),
        sMean,
        sM2
      } : null,
      physFormulas: null
    },
    transfer: []
  };
}

// ============================================================================
// Worker Message Router
// ============================================================================

function encodeTextPrefixU64(str, outBuf, offset) {
  let hi = 0;
  let lo = 0;
  const len = str.length;
  for (let i = 0; i < 4; i++) {
    let c = i < len ? str.charCodeAt(i) : 0;
    if (c >= 0x41 && c <= 0x5A) c += 32;
    else if (c > 0xFF) c = 0xFF;
    hi = ((hi << 8) | (c & 0xFF)) >>> 0;
  }
  for (let i = 4; i < 8; i++) {
    let c = i < len ? str.charCodeAt(i) : 0;
    if (c >= 0x41 && c <= 0x5A) c += 32;
    else if (c > 0xFF) c = 0xFF;
    lo = ((lo << 8) | (c & 0xFF)) >>> 0;
  }
  outBuf[offset] = hi;
  outBuf[offset + 1] = lo;
}

function encodeBooleanSortKeyU64(rank, rawStr, outBuf, offset) {
  const len = rawStr.length;
  const lc = [0, 0, 0];
  for (let i = 0; i < 3 && i < len; i++) {
    const c = rawStr.charCodeAt(i);
    lc[i] = c >= 65 && c <= 90 ? c + 32 : c;
  }
  let caseMask = 0;
  for (let i = 0; i < 5; i++) {
    const c = i < len ? rawStr.charCodeAt(i) : 0;
    const isUpper = c >= 65 && c <= 90;
    caseMask = (caseMask << 1) | (isUpper ? 0 : 1);
  }
  outBuf[offset] = (((rank & 1) << 31) | ((lc[0] & 0xffff) << 15) | ((lc[1] >>> 1) & 0x7fff)) >>> 0;
  outBuf[offset + 1] = (((lc[1] & 1) << 31) | ((lc[2] & 0xffff) << 15) | (Math.min(len, 0x3ff) << 5) | (caseMask & 0x1f)) >>> 0;
}

async function handleExtractSortKeys(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    rowIdsInput,
    delimByte,
    colMapping,
    sortSpec, // { col, colType }
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;

  const logicalCol = sortSpec.col;
  const origCol = colMapping[logicalCol];
  const concatSpec = colConcatSpecs && colConcatSpecs[logicalCol] ? colConcatSpecs[logicalCol] : null;
  const formulaEnabled = isColFormulaEnabled(colFormulaFlags, logicalCol);
  const isDate = sortSpec.colType === 'date';
  const isBoolean = sortSpec.colType === 'boolean';
  const isLength = sortSpec.colType === 'length';
  const maxSpanCols = Math.max(1, origCol + 1, concatSpec ? maxOrigColInConcatSpec(concatSpec) + 1 : 0);
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  const estimatedCount = rowIdsInput
    ? rowIdsInput.length
    : Math.max(0, (endRow || 0) - (startRow || 0));
  let cap = Math.max(16, estimatedCount);
  let out = new Uint32Array(cap * 4);
  let count = 0;
  let longNumPairs = null;
  const textPairs = [];

  const ensureCap = () => {
    if (count < cap) return;
    cap *= 2;
    const next = new Uint32Array(cap * 4);
    next.set(out);
    out = next;
  };

  const recordRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    ensureCap();
    const base = count * 4;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const hasEdit = rowEdits && rowEdits.has(logicalCol);
    const isCleared = !hasEdit && clearedLookup && isBitmapCleared(clearedLookup, logicalCol, rowId);
    const fieldCount = (origCol >= 0 || concatSpec) && !hasEdit && !isCleared
      ? scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags)
      : 0;

    if (!allowRawFormulas && formulaEnabled && !concatSpec && !hasEdit && !isCleared && origCol >= 0 && origCol < fieldCount && hasRawFormulaBytes(buf, starts[origCol], ends[origCol])) {
      const nextPf = tryRecordPhysFormula(physFormulas, rowId, logicalCol, buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0, physFormulaColOps);
      if (nextPf) {
        physFormulas = nextPf;
        return;
      }
    }

    let preConcatVal = null;
    if (concatSpec && !hasEdit && !isCleared) {
      preConcatVal = evalWorkerConcatSpec(concatSpec, rowId, buf, starts, ends, flags, fieldCount);
      if (!allowRawFormulas && formulaEnabled) {
        const nextPf = tryRecordConcatFormula(physFormulas, rowId, logicalCol, preConcatVal, physFormulaColOps, colConcatFormulaBaseOpIds);
        if (nextPf) {
          physFormulas = nextPf;
          return;
        }
      }
      if (formulaEnabled && physFormulaColOps && preConcatVal.length > 1 && preConcatVal.charCodeAt(0) === 61) {
        preConcatVal = applyPhysFormulaOps(preConcatVal, physFormulaColOps, logicalCol, getConcatFormulaBaseOpId(colConcatFormulaBaseOpIds, logicalCol));
      }
    }

    let num = NaN;
    let isEmpty = true;
    let rawText = '';
    let trimmedText = '';
    if (isCleared) {
      // Bitmap-cleared cell: treat identically to empty string override (blank -> tag 2)
    } else if (isLength) {
      if (hasEdit || concatSpec) {
        const str = hasEdit
          ? String(rowEdits.get(logicalCol))
          : preConcatVal;
        isEmpty = str.length === 0;
        if (!isEmpty) {
          num = unicodeCodePointLength(str);
        }
      } else if (origCol >= 0 && origCol < fieldCount && starts[origCol] < ends[origCol]) {
        const isQ = (flags[origCol] & 1) !== 0;
        const fastCp = (!isQ && !(formulaEnabled && physFormulaColOps && hasPhysFormulaEqPrefix(buf, starts[origCol], ends[origCol], false)))
          ? countCleanUnquotedUtf8CodePoints(buf, starts[origCol], ends[origCol])
          : -1;
        if (fastCp >= 0) {
          isEmpty = false;
          num = fastCp;
        } else {
          const d0 = decodeField(buf, starts[origCol], ends[origCol], isQ);
          const d = formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d0, physFormulaColOps, logicalCol, 0) : d0;
          isEmpty = d.length === 0;
          if (!isEmpty) {
            num = unicodeCodePointLength(d);
          }
        }
      }
    } else if (isDate) {
      const str = hasEdit
        ? String(rowEdits.get(logicalCol))
        : concatSpec
          ? preConcatVal
          : (origCol >= 0 && origCol < fieldCount
              ? (() => {
                  const d = decodeField(buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0);
                  return formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d, physFormulaColOps, logicalCol, 0) : d;
                })()
              : '');
      const trimmed = str.trim();
      isEmpty = trimmed.length === 0;
      if (!isEmpty) {
        num = parseDateValue(trimmed);
        if (!Number.isFinite(num)) {
          rawText = str;
          trimmedText = trimmed;
        }
      }
    } else if (isBoolean) {
      const str = hasEdit
        ? String(rowEdits.get(logicalCol))
        : concatSpec
          ? preConcatVal
          : (origCol >= 0 && origCol < fieldCount
              ? (() => {
                  const d = decodeField(buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0);
                  return formulaEnabled && physFormulaColOps ? applyPhysFormulaOps(d, physFormulaColOps, logicalCol, 0) : d;
                })()
              : '');
      const trimmed = str.trim();
      isEmpty = trimmed.length === 0;
      if (!isEmpty) {
        const br = parseBooleanSortRank(trimmed);
        if (br >= 0) {
          encodeBooleanSortKeyU64(br, str, out, base);
          out[base + 2] = rowId >>> 0;
          out[base + 3] = 0;
          count++;
          return;
        }
        rawText = str;
        trimmedText = trimmed;
      }
    } else if (hasEdit || concatSpec) {
      const rawStr = hasEdit
        ? String(rowEdits.get(logicalCol))
        : preConcatVal;
      const v = rawStr.trim();
      isEmpty = v.length === 0;
      if (!isEmpty) {
        num = parseSortNumericStr(v);
        if (Number.isFinite(num)) {
          if (hasMoreThan15Digits(v) || Math.abs(num) >= 1e15 || isNonZeroSubnormal(num)) {
            if (!longNumPairs) longNumPairs = [];
            longNumPairs.push([rowId >>> 0, v, num]);
          }
        } else {
          rawText = rawStr;
          trimmedText = v;
        }
      }
    } else if (origCol >= 0 && origCol < fieldCount && starts[origCol] < ends[origCol]) {
      let s = starts[origCol];
      let e = ends[origCol];
      while (s < e && isAsciiWhitespace(buf[s])) s++;
      while (e > s && isAsciiWhitespace(buf[e - 1])) e--;
      isEmpty = s >= e;
      if (!isEmpty) {
        const isQ = (flags[origCol] & 1) !== 0;
        num = parseSortNumericBytes(buf, s, e, isQ);
        if (Number.isFinite(num)) {
          const isSub = isNonZeroSubnormal(num);
          if ((e - s) > 15 || Math.abs(num) >= 1e15 || isSub) {
            const rawStr = decodeField(buf, starts[origCol], ends[origCol], isQ).trim();
            if (((e - s) > 15 && hasMoreThan15Digits(rawStr)) || Math.abs(num) >= 1e15 || isSub) {
              if (!longNumPairs) longNumPairs = [];
              longNumPairs.push([rowId >>> 0, rawStr, num]);
            }
          }
        } else {
          rawText = decodeField(buf, starts[origCol], ends[origCol], isQ);
          trimmedText = rawText.trim();
          if (trimmedText.length === 0) {
            isEmpty = true;
          } else {
            const n2 = parseSortNumericStr(trimmedText);
            if (Number.isFinite(n2)) {
              num = n2;
              if (hasMoreThan15Digits(trimmedText) || Math.abs(num) >= 1e15 || isNonZeroSubnormal(num)) {
                if (!longNumPairs) longNumPairs = [];
                longNumPairs.push([rowId >>> 0, trimmedText, num]);
              }
            }
          }
        }
      }
    }

    if (Number.isFinite(num)) {
      float64ToSortableU64(num, out, base);
      out[base + 2] = rowId >>> 0;
      out[base + 3] = 0;
    } else if (!isEmpty) {
      encodeTextPrefixU64(trimmedText, out, base);
      out[base + 2] = rowId >>> 0;
      out[base + 3] = 1; // 1 = non-numeric text
      textPairs.push([rowId >>> 0, rawText]);
    } else {
      out[base] = 0;
      out[base + 1] = 0;
      out[base + 2] = rowId >>> 0;
      out[base + 3] = 2; // 2 = blank (always after text)
    }
    count++;
  };

  if (rowIdsInput) {
    const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput);
    await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, recordRow, delimByte);
  } else {
    await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, recordRow, delimByte);
  }

  if (physFormulas !== null) {
    return { result: { entries: new Uint32Array(0), count: 0, longNumPairs: null, textPairs: [], physFormulas }, transfer: [] };
  }

  const trimmed = count === cap ? out : out.slice(0, count * 4);
  return {
    result: { entries: trimmed, count, longNumPairs, textPairs, physFormulas: null },
    transfer: [trimmed.buffer]
  };
}

function finalizeMix32(h) {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function hashTuple128Into(values, outBuf, baseOffset) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x517cc1b7;
  let totalLen = 0;
  const n = values.length;
  for (let c = 0; c < n; c++) {
    const s = values[c];
    const len = s.length;
    totalLen = (totalLen + len) >>> 0;
    h1 = Math.imul(h1 ^ (len + 0x101), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((len << 3) ^ (c + 1)), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (len ^ Math.imul(c + 7, 0x27d4eb2d)), 0xc2b2ae35) >>> 0;
    for (let i = 0; i < len; i++) {
      const code = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + code) >>> 0, 0x85ebca6b) >>> 0;
      h3 = Math.imul(h3 ^ ((code << 5) | (code >>> 11)), 0xc2b2ae35) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
    h3 = (h3 ^ (h3 >>> 15)) >>> 0;
  }
  outBuf[baseOffset] = finalizeMix32(h1);
  outBuf[baseOffset + 1] = finalizeMix32(h2);
  outBuf[baseOffset + 2] = finalizeMix32(h3);
  outBuf[baseOffset + 3] = finalizeMix32(totalLen ^ Math.imul(n, 0x9e3779b1) ^ h1);
}

function buildCanonicalTupleKey(values) {
  let out = '';
  for (let i = 0; i < values.length; i++) {
    const s = values[i];
    out += `${s.length}:${s};`;
  }
  return out;
}

async function handleScanColumnSplitParts(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    rowIdsInput,
    delimByte,
    colMapping,
    logicalCol,
    separator,
    splitMode = 'separator',
    charCount = 1,
    maxCap = 64,
    deletedRows,
    cellOverrides
  } = msg;

  const isFixedTwoPart = splitMode === 'firstChars' || splitMode === 'lastChars';
  const isEveryChars = splitMode === 'everyChars';
  const isCharCountMode = isFixedTwoPart || isEveryChars;
  const kChars = Math.max(1, Math.abs(charCount | 0));
  const sep = String(separator ?? '');
  if (!isCharCountMode && !sep) {
    return { result: { maxParts: 1, rowsWithSep: 0, physFormulas: null }, transfer: [] };
  }

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;

  const origCol = colMapping[logicalCol];
  const concatSpec = colConcatSpecs && colConcatSpecs[logicalCol] ? colConcatSpecs[logicalCol] : null;
  const formulaEnabled = isColFormulaEnabled(colFormulaFlags, logicalCol);
  const maxSpanCols = Math.max(1, origCol + 1, concatSpec ? maxOrigColInConcatSpec(concatSpec) + 1 : 0);
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);

  let maxParts = 1;
  let rowsWithSep = 0;

  const visitRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const hasEdit = rowEdits && rowEdits.has(logicalCol);
    const isCleared = !hasEdit && clearedLookup && isBitmapCleared(clearedLookup, logicalCol, rowId);
    if (isCleared) return;

    const fieldCount = (origCol >= 0 || concatSpec) && !hasEdit
      ? scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags)
      : 0;

    if (!allowRawFormulas && formulaEnabled && !concatSpec && !hasEdit && origCol >= 0 && origCol < fieldCount && hasRawFormulaBytes(buf, starts[origCol], ends[origCol])) {
      const nextPf = tryRecordPhysFormula(physFormulas, rowId, logicalCol, buf, starts[origCol], ends[origCol], (flags[origCol] & 1) !== 0, physFormulaColOps);
      if (nextPf) {
        physFormulas = nextPf;
        return;
      }
    }

    const val = getLogicalFieldValue(
      buf,
      starts,
      ends,
      flags,
      fieldCount,
      colMapping,
      logicalCol,
      rowEdits,
      clearedLookup,
      rowId,
      physFormulaColOps,
      colConcatSpecs,
      colFormulaFlags,
      colConcatFormulaBaseOpIds
    );
    if (!allowRawFormulas && formulaEnabled && concatSpec && !hasEdit) {
      const nextPf = tryRecordConcatFormula(physFormulas, rowId, logicalCol, val);
      if (nextPf) {
        physFormulas = nextPf;
        return;
      }
    }
    if (!val) return;
    if (isFixedTwoPart) {
      rowsWithSep++;
      if (maxParts < 2) maxParts = 2;
      return;
    }
    const parts = isEveryChars
      ? countEveryCharParts(val, kChars, maxCap)
      : countSplitParts(val, sep, maxCap);
    if (parts > 1) {
      rowsWithSep++;
      if (parts > maxParts) maxParts = parts;
    }
  };

  if (rowIdsInput) {
    const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput);
    await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, visitRow, delimByte);
  } else {
    await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, visitRow, delimByte);
  }

  if (physFormulas !== null) {
    return { result: { maxParts: 1, rowsWithSep: 0, physFormulas }, transfer: [] };
  }
  return { result: { maxParts, rowsWithSep, physFormulas: null }, transfer: [] };
}

async function handleScanPhysFormulas(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    delimByte,
    colMapping,
    targetCols,
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;

  const cols = Array.isArray(targetCols)
    ? targetCols.filter((lc) => isColFormulaEnabled(colFormulaFlags, lc))
    : [];
  if (cols.length === 0) {
    return { result: { physFormulas: null }, transfer: [] };
  }

  let maxSpanCols = 1;
  for (let i = 0; i < cols.length; i++) {
    const lc = cols[i];
    const oc = colMapping[lc] ?? -1;
    const cs = colConcatSpecs && colConcatSpecs[lc] ? colConcatSpecs[lc] : null;
    const need = Math.max(oc + 1, cs ? maxOrigColInConcatSpec(cs) + 1 : 0);
    if (need > maxSpanCols) maxSpanCols = need;
  }
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);
  let physFormulas = null;

  const visitRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    let needScan = false;
    for (let i = 0; i < cols.length; i++) {
      const lc = cols[i];
      if (rowEdits && rowEdits.has(lc)) continue;
      if (clearedLookup && isBitmapCleared(clearedLookup, lc, rowId)) continue;
      needScan = true;
      break;
    }
    if (!needScan) return;

    const fieldCount = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);
    for (let i = 0; i < cols.length; i++) {
      const lc = cols[i];
      if (rowEdits && rowEdits.has(lc)) continue;
      if (clearedLookup && isBitmapCleared(clearedLookup, lc, rowId)) continue;
      const cs = colConcatSpecs && colConcatSpecs[lc] ? colConcatSpecs[lc] : null;
      if (cs) {
        const cv = evalWorkerConcatSpec(cs, rowId, buf, starts, ends, flags, fieldCount);
        const nextPf = tryRecordConcatFormula(physFormulas, rowId, lc, cv, physFormulaColOps, colConcatFormulaBaseOpIds);
        if (nextPf) physFormulas = nextPf;
      } else {
        const oc = colMapping[lc];
        if (oc >= 0 && oc < fieldCount && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
          const nextPf = tryRecordPhysFormula(physFormulas, rowId, lc, buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0, physFormulaColOps);
          if (nextPf) physFormulas = nextPf;
        }
      }
    }
  };

  await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, visitRow, delimByte);
  return { result: { physFormulas }, transfer: [] };
}

async function handleHashRowsForDedupe(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    startRow,
    endRow,
    rowIdsInput,
    delimByte,
    colMapping,
    keyCols,
    caseInsensitive = false,
    trimWhitespace = false,
    deletedRows,
    cellOverrides
  } = msg;

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;
  const allowRawFormulas = Boolean(msg.allowRawFormulas);
  let physFormulas = null;

  const cols = Array.isArray(keyCols) ? keyCols : [];
  const kLen = cols.length;
  let maxSpanCols = 1;
  for (let i = 0; i < kLen; i++) {
    const lc = cols[i];
    const oc = colMapping[lc] ?? -1;
    const cs = colConcatSpecs && colConcatSpecs[lc] ? colConcatSpecs[lc] : null;
    const need = Math.max(oc + 1, cs ? maxOrigColInConcatSpec(cs) + 1 : 0);
    if (need > maxSpanCols) maxSpanCols = need;
  }
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);
  const tupleVals = new Array(kLen);

  const estimatedCount = rowIdsInput
    ? rowIdsInput.length
    : Math.max(0, (endRow || 0) - (startRow || 0));
  let cap = Math.max(16, estimatedCount);
  let out = new Uint32Array(cap * 5);
  let count = 0;

  const ensureCap = () => {
    if (count < cap) return;
    cap *= 2;
    const next = new Uint32Array(cap * 5);
    next.set(out);
    out = next;
  };

  const visitRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const fieldCount = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);

    if (!allowRawFormulas) {
      let hitPhysFormula = false;
      for (let i = 0; i < kLen; i++) {
        const lc = cols[i];
        const hasEdit = rowEdits && rowEdits.has(lc);
        if (hasEdit) continue;
        const isCleared = clearedLookup && isBitmapCleared(clearedLookup, lc, rowId);
        if (isCleared) continue;
        const cs = colConcatSpecs && colConcatSpecs[lc] ? colConcatSpecs[lc] : null;
        if (!isColFormulaEnabled(colFormulaFlags, lc)) continue;
        if (cs) {
          const cv = evalWorkerConcatSpec(cs, rowId, buf, starts, ends, flags, fieldCount);
          const nextPf = tryRecordConcatFormula(physFormulas, rowId, lc, cv, physFormulaColOps, colConcatFormulaBaseOpIds);
          if (nextPf) {
            physFormulas = nextPf;
            hitPhysFormula = true;
          }
          continue;
        }
        const oc = colMapping[lc];
        if (oc >= 0 && oc < fieldCount && hasRawFormulaBytes(buf, starts[oc], ends[oc])) {
          const nextPf = tryRecordPhysFormula(physFormulas, rowId, lc, buf, starts[oc], ends[oc], (flags[oc] & 1) !== 0, physFormulaColOps);
          if (nextPf) {
            physFormulas = nextPf;
            hitPhysFormula = true;
          }
        }
      }
      if (hitPhysFormula) return;
    }

    for (let i = 0; i < kLen; i++) {
      const lc = cols[i];
      let v = getLogicalFieldValue(
        buf,
        starts,
        ends,
        flags,
        fieldCount,
        colMapping,
        lc,
        rowEdits,
        clearedLookup,
        rowId,
        physFormulaColOps,
        colConcatSpecs,
        colFormulaFlags,
        colConcatFormulaBaseOpIds
      );
      if (v == null) v = '';
      else v = String(v);
      if (trimWhitespace && v) v = v.trim();
      if (caseInsensitive && v) v = v.toLowerCase();
      tupleVals[i] = v;
    }

    ensureCap();
    const base = count * 5;
    out[base] = rowId >>> 0;
    hashTuple128Into(tupleVals, out, base + 1);
    count++;
  };

  if (rowIdsInput) {
    const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput);
    await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, visitRow, delimByte);
  } else {
    await forEachPhysicalRowBatch(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, startRow, endRow, null, visitRow, delimByte);
  }

  if (physFormulas !== null) {
    return { result: { entries: new Uint32Array(0), count: 0, physFormulas }, transfer: [] };
  }
  const trimmed = count === cap ? out : out.slice(0, count * 5);
  return {
    result: { entries: trimmed, count, physFormulas: null },
    transfer: [trimmed.buffer]
  };
}

async function handleFetchRowTupleKeys(msg) {
  const {
    source,
    pageOffsets,
    basePageIdx = 0,
    pageSize,
    totalPhysicalRows,
    rowIdsInput,
    delimByte,
    colMapping,
    keyCols,
    caseInsensitive = false,
    trimWhitespace = false,
    deletedRows,
    cellOverrides
  } = msg;

  const subset = rowIdsInput instanceof Uint32Array ? rowIdsInput : new Uint32Array(rowIdsInput || []);
  if (subset.length === 0) {
    return { result: { rowIds: new Uint32Array(0), keys: [] }, transfer: [] };
  }

  const pageOffsetsView = pageOffsets instanceof Float64Array ? pageOffsets : new Float64Array(pageOffsets);
  const { deletedSet, editMap } = buildOverlayMaps(deletedRows, cellOverrides);
  const clearedLookup = buildClearedBitmapLookup(msg.clearedColBitmaps, colMapping ? colMapping.length : 0);
  const physFormulaColOps = Array.isArray(msg.physFormulaColOps) && msg.physFormulaColOps.length > 0
    ? msg.physFormulaColOps
    : null;
  const colConcatSpecs = Array.isArray(msg.colConcatSpecs) ? msg.colConcatSpecs : null;
  const colFormulaFlags = msg.colFormulaFlags || null;
  const colConcatFormulaBaseOpIds = msg.colConcatFormulaBaseOpIds || null;

  const cols = Array.isArray(keyCols) ? keyCols : [];
  const kLen = cols.length;
  let maxSpanCols = 1;
  for (let i = 0; i < kLen; i++) {
    const lc = cols[i];
    const oc = colMapping[lc] ?? -1;
    const cs = colConcatSpecs && colConcatSpecs[lc] ? colConcatSpecs[lc] : null;
    const need = Math.max(oc + 1, cs ? maxOrigColInConcatSpec(cs) + 1 : 0);
    if (need > maxSpanCols) maxSpanCols = need;
  }
  const starts = new Int32Array(maxSpanCols);
  const ends = new Int32Array(maxSpanCols);
  const flags = new Uint8Array(maxSpanCols);
  const tupleVals = new Array(kLen);

  const outRowIds = new Uint32Array(subset.length);
  const outKeys = new Array(subset.length);
  let count = 0;

  const visitRow = (rowId, buf, recStart, recEnd) => {
    if (deletedSet && deletedSet.has(rowId)) return;
    const rowEdits = editMap ? editMap.get(rowId) : null;
    const fieldCount = scanRecordFieldSpans(buf, recStart, recEnd, delimByte, starts, ends, flags);
    for (let i = 0; i < kLen; i++) {
      const lc = cols[i];
      let v = getLogicalFieldValue(
        buf,
        starts,
        ends,
        flags,
        fieldCount,
        colMapping,
        lc,
        rowEdits,
        clearedLookup,
        rowId,
        physFormulaColOps,
        colConcatSpecs,
        colFormulaFlags,
        colConcatFormulaBaseOpIds
      );
      if (v == null) v = '';
      else v = String(v);
      if (trimWhitespace && v) v = v.trim();
      if (caseInsensitive && v) v = v.toLowerCase();
      tupleVals[i] = v;
    }
    outRowIds[count] = rowId >>> 0;
    outKeys[count] = buildCanonicalTupleKey(tupleVals);
    count++;
  };

  await forEachSelectedRowId(source, pageOffsetsView, basePageIdx, pageSize, totalPhysicalRows, subset, visitRow, delimByte);
  const finalIds = count === outRowIds.length ? outRowIds : outRowIds.slice(0, count);
  if (count < outKeys.length) outKeys.length = count;
  return {
    result: { rowIds: finalIds, keys: outKeys },
    transfer: [finalIds.buffer]
  };
}

self.onmessage = async (event) => {
  const msg = event.data;
  const { taskId, type } = msg;
  try {
    let out;
    switch (type) {
      case 'generateChunk':
        out = handleGenerateChunk(msg);
        break;
      case 'indexChunk':
        out = await handleIndexChunk(msg);
        break;
      case 'scanFilter':
        out = await handleScanFilter(msg);
        break;
      case 'sortChunk':
        out = await handleSortChunk(msg);
        break;
      case 'extractSortKeys':
        out = await handleExtractSortKeys(msg);
        break;
      case 'computeFacets':
        out = await handleComputeFacets(msg);
        break;
      case 'computeStats':
        out = await handleComputeStats(msg);
        break;
      case 'scanColumnSplitParts':
        out = await handleScanColumnSplitParts(msg);
        break;
      case 'scanPhysFormulas':
        out = await handleScanPhysFormulas(msg);
        break;
      case 'hashRowsForDedupe':
        out = await handleHashRowsForDedupe(msg);
        break;
      case 'fetchRowTupleKeys':
        out = await handleFetchRowTupleKeys(msg);
        break;
      default:
        throw new Error(`Unknown worker task type: ${type}`);
    }
    self.postMessage({ taskId, ok: true, result: out.result }, out.transfer || []);
  } catch (err) {
    self.postMessage({
      taskId,
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
};
