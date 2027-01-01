/**
 * Pure ES Module CSV byte-slice parser, finite-transducer parallel indexer,
 * zero-copy field matcher, natural comparator, and safe formula evaluator.
 * Zero external dependencies; works identically in Main Thread, Web Workers, and Node.
 */

export const BYTE_LF = 10;
export const BYTE_CR = 13;
export const BYTE_QUOTE = 34;
export const BYTE_SPACE = 32;
export const BYTE_TAB = 9;
export const BYTE_COMMA = 44;
export const BYTE_SEMI = 59;
export const BYTE_PIPE = 124;

export const CANDIDATE_DELIMITERS = [',', '\t', ';', '|'];
export const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB
export const PHASE0_SAMPLE_BYTES = 256 * 1024; // 256 KB
export const INSERTED_ROW_BASE = 0x80000000; // High bit tags synthetic/virtual rows in Uint32Array

// RFC 4180 Security Considerations — buffer & memory-overrun defense bounds
export const MAX_CSV_COLUMNS = 16384; // Matches spreadsheet XFD / formula engine ceiling
export const MAX_CSV_FIELD_BYTES = 8 * 1024 * 1024; // 8 MB max single-field decode slice
export const MAX_CSV_PAGE_BYTES = 32 * 1024 * 1024; // 32 MB max single-page / single-record span
export const MAX_PHYSICAL_ROWS = 0x70000000; // Strictly < INSERTED_ROW_BASE (prevents Uint32 rowId tag collision)
const MAX_TRANSDUCER_CHUNK_BYTES = 0x7fffffff; // Prevents Uint32 relative-offset wrap

const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();

// Disallowed C0/DEL binary control characters in passive CSV text (preserves \t 0x09, \n 0x0A, \r 0x0D)
const UNSAFE_BINARY_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g;
// In-field line breaks (フィールド内改行) are forbidden: flatten any CR/LF/CRLF/LS/PS run to a single space
const IN_FIELD_LINE_BREAK_RE = /(?:\r\n|\r|\n|\u2028|\u2029)+/g;

export function sanitizePassiveCsvText(str) {
  if (typeof str !== 'string' || str.length === 0) return '';
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) {
      return str.replace(UNSAFE_BINARY_CTRL_RE, '');
    }
  }
  return str;
}

/**
 * Enforces the single-line cell invariant (no フィールド内改行):
 * strips unsafe binary C0/DEL control bytes and flattens any embedded CR/LF/CRLF/U+2028/U+2029 line break to ' '.
 */
export function flattenCellLineBreaks(str) {
  if (typeof str !== 'string' || str.length === 0) return '';
  let hasBadCtrl = false;
  let hasLineBreak = false;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
      hasLineBreak = true;
    } else if ((c < 32 && c !== 9) || c === 127) {
      hasBadCtrl = true;
    }
  }
  if (!hasBadCtrl && !hasLineBreak) return str;
  let out = str;
  if (hasBadCtrl) out = out.replace(UNSAFE_BINARY_CTRL_RE, '');
  if (hasLineBreak) out = out.replace(IN_FIELD_LINE_BREAK_RE, ' ');
  return out;
}

/**
 * Exact zero-allocation UTF-8 byte length of a JS string (handles UTF-16 surrogate pairs).
 */
export function utf8ByteLength(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  let bytes = 0;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Clamps a JS string to at most `maxBytes` UTF-8 bytes without splitting UTF-16 surrogate pairs.
 * Returns { text, byteLength, truncated }.
 */
export function clampStringUtf8Bytes(str, maxBytes = MAX_CSV_FIELD_BYTES) {
  if (typeof str !== 'string' || str.length === 0) {
    return { text: '', byteLength: 0, truncated: false };
  }
  // Fast path: max 3 UTF-8 bytes per UTF-16 code unit (surrogate pairs take 2 code units = 4 UTF-8 bytes -> 2 bytes/unit).
  if (str.length * 3 <= maxBytes) {
    return { text: str, byteLength: utf8ByteLength(str), truncated: false };
  }
  let bytes = 0;
  let cutIdx = str.length;
  let truncated = false;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    let stepBytes = 3;
    let nextI = i;
    if (code < 0x80) {
      stepBytes = 1;
    } else if (code < 0x800) {
      stepBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        stepBytes = 4;
        nextI = i + 1;
      }
    }
    if (!truncated && bytes + stepBytes > maxBytes) {
      cutIdx = i;
      truncated = true;
    }
    bytes += stepBytes;
    i = nextI;
  }
  return {
    text: truncated ? str.slice(0, cutIdx) : str,
    byteLength: bytes,
    truncated
  };
}

/**
 * Computes a safe end byte offset <= start + maxBytes that never splits a multi-byte UTF-8 sequence.
 */
export function safeUtf8SliceEnd(bytes, start, end, maxBytes = MAX_CSV_FIELD_BYTES) {
  if (end - start <= maxBytes) return end;
  let cut = start + maxBytes;
  const minCut = Math.max(start, cut - 3);
  while (cut > minCut && (bytes[cut] & 0xc0) === 0x80) {
    cut--;
  }
  return cut;
}

function matchPrefixBytes(bytes, sig) {
  if (bytes.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Inspects a raw byte sample for malicious/non-CSV binary payloads (RFC 4180 Security Considerations).
 * Detects executable/archive/image/database magic headers, auto-identifies BOM-less UTF-16LE/BE text
 * when `allowUtf16` is true, and rejects NUL (0x00) / dense C0 binary control streams.
 */
export function inspectBinaryOrNonTextSample(bytes, { allowUtf16 = false, allowIso2022Esc = false } = {}) {
  if (!bytes || bytes.length === 0) {
    return { isBinary: false, reason: null, detectedUtf16: null };
  }

  // 1. UTF-16 BOMs are valid Unicode text encodings (transcoded to UTF-8 by caller).
  if (allowUtf16 && bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      // Distinguish UTF-16LE BOM from JPEG (FF D8 FF) already handled; check UTF-32LE BOM FF FE 00 00
      if (bytes.length >= 4 && bytes[2] === 0x00 && bytes[3] === 0x00) {
        return { isBinary: true, reason: 'UTF-32 / binary NUL header is not supported passive CSV text', detectedUtf16: null };
      }
      return { isBinary: false, reason: null, detectedUtf16: 'utf-16le' };
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return { isBinary: false, reason: null, detectedUtf16: 'utf-16be' };
    }
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) {
    return { isBinary: true, reason: 'UTF-32 / binary NUL header is not supported passive CSV text', detectedUtf16: null };
  }

  // 2. Known binary executable, archive, database, media, and document magic headers.
  if (matchPrefixBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
    return { isBinary: true, reason: 'ELF executable binary detected', detectedUtf16: null };
  }
  if (matchPrefixBytes(bytes, [0x00, 0x61, 0x73, 0x6d])) {
    return { isBinary: true, reason: 'WebAssembly binary detected', detectedUtf16: null };
  }
  if (
    matchPrefixBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) ||
    matchPrefixBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
    matchPrefixBytes(bytes, [0xce, 0xfa, 0xed, 0xfe]) ||
    matchPrefixBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe]) ||
    matchPrefixBytes(bytes, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return { isBinary: true, reason: 'Mach-O / Java bytecode binary detected', detectedUtf16: null };
  }
  if (bytes.length >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    // Windows/DOS MZ executable header contains NUL bytes in DOS stub header (unlike plain CSV starting with "MZ,...")
    let headerNuls = 0;
    for (let i = 2; i < 64; i++) {
      if (bytes[i] === 0x00) headerNuls++;
    }
    if (headerNuls >= 4) {
      return { isBinary: true, reason: 'PE/DOS executable binary detected', detectedUtf16: null };
    }
  }
  if (matchPrefixBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { isBinary: true, reason: 'PDF binary document detected', detectedUtf16: null };
  }
  if (
    matchPrefixBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    matchPrefixBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    matchPrefixBytes(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return { isBinary: true, reason: 'ZIP / XLSX binary archive detected', detectedUtf16: null };
  }
  if (matchPrefixBytes(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return { isBinary: true, reason: 'Legacy OLE2 (.xls / .doc) binary document detected', detectedUtf16: null };
  }
  if (matchPrefixBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { isBinary: true, reason: 'PNG image binary detected', detectedUtf16: null };
  }
  if (matchPrefixBytes(bytes, [0xff, 0xd8, 0xff])) {
    return { isBinary: true, reason: 'JPEG image binary detected', detectedUtf16: null };
  }
  if (
    bytes.length >= 13 &&
    (matchPrefixBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      matchPrefixBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
  ) {
    for (let i = 6; i < 13; i++) {
      if (bytes[i] === 0x00 || (bytes[i] < 0x09)) {
        return { isBinary: true, reason: 'GIF image binary detected', detectedUtf16: null };
      }
    }
  }
  if (
    bytes.length >= 12 &&
    matchPrefixBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    ( (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) ||
      (bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) ||
      (bytes[8] === 0x41 && bytes[9] === 0x56 && bytes[10] === 0x49 && bytes[11] === 0x20) )
  ) {
    return { isBinary: true, reason: 'RIFF media binary detected', detectedUtf16: null };
  }
  if (
    matchPrefixBytes(bytes, [0x1f, 0x8b]) ||
    matchPrefixBytes(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) ||
    matchPrefixBytes(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) ||
    matchPrefixBytes(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) ||
    matchPrefixBytes(bytes, [0x28, 0xb5, 0x2f, 0xfd]) ||
    (bytes.length >= 10 &&
      bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68 &&
      bytes[3] >= 0x31 && bytes[3] <= 0x39 &&
      bytes[4] === 0x31 && bytes[5] === 0x41 && bytes[6] === 0x59 && bytes[7] === 0x26 && bytes[8] === 0x53 && bytes[9] === 0x59)
  ) {
    return { isBinary: true, reason: 'Compressed binary archive detected', detectedUtf16: null };
  }
  if (matchPrefixBytes(bytes, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00])) {
    return { isBinary: true, reason: 'SQLite binary database detected', detectedUtf16: null };
  }
  if (bytes.length >= 16 && matchPrefixBytes(bytes, [0x50, 0x41, 0x52, 0x31])) {
    for (let i = 4; i < Math.min(bytes.length, 64); i++) {
      if (bytes[i] === 0x00) {
        return { isBinary: true, reason: 'Apache Parquet binary file detected', detectedUtf16: null };
      }
    }
  }

  // 3. Detect BOM-less UTF-16LE / UTF-16BE text before checking NUL bytes.
  if (allowUtf16 && bytes.length >= 6 && (bytes.length & 1) === 0) {
    const u16Scan = Math.min(bytes.length, 4096) & ~1;
    const pairs = u16Scan >>> 1;
    if (pairs >= 3) {
      let evenNuls = 0;
      let oddNuls = 0;
      let evenAsciiText = 0;
      let oddAsciiText = 0;
      const isAsciiCsvByte = (b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126);
      for (let i = 0; i < u16Scan; i += 2) {
        const b0 = bytes[i];
        const b1 = bytes[i + 1];
        if (b0 === 0) evenNuls++;
        else if (isAsciiCsvByte(b0)) evenAsciiText++;
        if (b1 === 0) oddNuls++;
        else if (isAsciiCsvByte(b1)) oddAsciiText++;
      }
      if (oddNuls >= pairs * 0.4 && evenNuls === 0 && evenAsciiText >= pairs * 0.7) {
        return { isBinary: false, reason: null, detectedUtf16: 'utf-16le' };
      }
      if (evenNuls >= pairs * 0.4 && oddNuls === 0 && oddAsciiText >= pairs * 0.7) {
        return { isBinary: false, reason: null, detectedUtf16: 'utf-16be' };
      }
    }
  }

  // 4. Reject NUL (0x00) bytes and dense C0 binary control streams.
  const scanLen = Math.min(bytes.length, 65536);
  let nulCount = 0;
  let binaryCtrlCount = 0;
  for (let i = 0; i < scanLen; i++) {
    const b = bytes[i];
    if (b === 0x00) {
      nulCount++;
    } else if (
      (b >= 0x01 && b <= 0x08) ||
      (b >= 0x0e && b <= 0x1a) ||
      (b >= 0x1c && b <= 0x1f) ||
      (b === 0x1b && !allowIso2022Esc)
    ) {
      binaryCtrlCount++;
    }
  }
  if (nulCount > 0) {
    return { isBinary: true, reason: 'NUL (0x00) binary bytes detected', detectedUtf16: null };
  }
  if (
    (binaryCtrlCount >= 8 && binaryCtrlCount / scanLen > 0.02) ||
    (scanLen <= 64 && binaryCtrlCount >= 3 && binaryCtrlCount / scanLen > 0.10)
  ) {
    return { isBinary: true, reason: 'Non-text binary control data detected', detectedUtf16: null };
  }

  return { isBinary: false, reason: null, detectedUtf16: null };
}

export function isInsertedRowId(rowId) {
  return (rowId >>> 0) >= INSERTED_ROW_BASE;
}

export function encodeUtf8(str) {
  return utf8Encoder.encode(str);
}

export function decodeUtf8(bytes, start = 0, end = bytes.length) {
  if (start >= end) return '';
  return utf8Decoder.decode(bytes.subarray(start, end));
}

/**
 * Returns byte offset after UTF-8 BOM (3) if present, else 0.
 */
export function stripBomOffset(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 3;
  }
  return 0;
}

/**
 * Auto-detect CSV delimiter from the first up to 16 complete records
 * using the 4-state RFC 4180 field automaton (0=FIELD_START, 1=IN_UNQUOTED, 2=IN_QUOTE, 3=AFTER_QUOTE).
 */
export function detectDelimiter(bytes, startOffset = 0) {
  const effStart = startOffset === 0 ? stripBomOffset(bytes) : startOffset;
  const limit = Math.min(bytes.length, effStart + 65536);
  let bestDelim = ',';
  let bestScore = -Infinity;

  for (const delim of CANDIDATE_DELIMITERS) {
    const db = delim.charCodeAt(0);
    const counts = [];
    let state = 0; // 0=FIELD_START, 1=IN_UNQUOTED, 2=IN_QUOTE, 3=AFTER_QUOTE
    let fieldCount = 1;
    let hasContent = false;

    for (let i = effStart; i < limit; i++) {
      const b = bytes[i];
      if (state === 2) {
        if (b === BYTE_QUOTE) state = 3;
      } else if (state === 0) {
        if (b === BYTE_QUOTE) {
          state = 2;
          hasContent = true;
        } else if (b === db) {
          fieldCount++;
          hasContent = true;
        } else if (b === BYTE_LF || b === BYTE_CR) {
          if (b === BYTE_CR && i + 1 < limit && bytes[i + 1] === BYTE_LF) {
            i++;
          }
          if (hasContent || fieldCount > 1) {
            counts.push(fieldCount);
            if (counts.length >= 16) break;
          }
          fieldCount = 1;
          hasContent = false;
          state = 0;
        } else {
          state = 1;
          if (b !== BYTE_SPACE && b !== BYTE_TAB) hasContent = true;
        }
      } else {
        // state === 1 (IN_UNQUOTED) or state === 3 (AFTER_QUOTE)
        if (state === 3 && b === BYTE_QUOTE) {
          state = 2;
        } else if (b === db) {
          fieldCount++;
          hasContent = true;
          state = 0;
        } else if (b === BYTE_LF || b === BYTE_CR) {
          if (b === BYTE_CR && i + 1 < limit && bytes[i + 1] === BYTE_LF) {
            i++;
          }
          if (hasContent || fieldCount > 1) {
            counts.push(fieldCount);
            if (counts.length >= 16) break;
          }
          fieldCount = 1;
          hasContent = false;
          state = 0;
        } else {
          state = 1;
          if (b !== BYTE_SPACE && b !== BYTE_TAB) hasContent = true;
        }
      }
    }
    if (counts.length === 0 && (hasContent || fieldCount > 1)) {
      counts.push(fieldCount);
    }
    if (counts.length === 0) continue;

    let minC = Infinity;
    let maxC = -Infinity;
    let sum = 0;
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i];
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
      sum += c;
    }
    const avg = sum / counts.length;
    if (avg <= 1.0) continue;

    // Reward high multi-column consistency; penalize variance across rows.
    const freqMap = new Map();
    let modeCount = 0;
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i];
      const n = (freqMap.get(c) || 0) + 1;
      freqMap.set(c, n);
      if (n > modeCount) modeCount = n;
    }
    const consistency = modeCount / counts.length;
    const spread = maxC - minC;
    const commaBonus = delim === ',' ? 0.05 : delim === '\t' ? 0.02 : 0;
    const score = consistency * 100 + Math.min(avg, 50) * 1.5 - spread * 8 + commaBonus;

    if (score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }

  return bestDelim;
}

/**
 * Decode a single CSV field from byte range [start, end), unescaping RFC 4180 doubled quotes ("")
 * when `isQuoted` is true, bounding maximum field byte length against buffer/string overrun DoS,
 * stripping disallowed binary C0/NUL control bytes, and flattening any in-field line breaks (フィールド内改行) to ' '.
 */
function asciiBytesToString(bytes, start, end) {
  const len = end - start;
  switch (len) {
    case 0: return '';
    case 1: return String.fromCharCode(bytes[start]);
    case 2: return String.fromCharCode(bytes[start], bytes[start + 1]);
    case 3: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2]);
    case 4: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
    case 5: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4]);
    case 6: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5]);
    case 7: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5], bytes[start + 6]);
    case 8: return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4], bytes[start + 5], bytes[start + 6], bytes[start + 7]);
    default: {
      let s = '';
      for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
      return s;
    }
  }
}

export function decodeField(bytes, start, end, isQuoted) {
  if (start >= end) return '';
  const safeEnd = safeUtf8SliceEnd(bytes, start, end, MAX_CSV_FIELD_BYTES);
  let hasQuote = false;
  let needsFlattenOrCtrlStrip = false;
  let isAscii = true;
  for (let i = start; i < safeEnd; i++) {
    const b = bytes[i];
    if (b >= 0x80) {
      isAscii = false;
      if (b === 0xe2) needsFlattenOrCtrlStrip = true;
    } else if (isQuoted && b === BYTE_QUOTE) {
      hasQuote = true;
    } else if ((b < 32 && b !== 9) || b === 127) {
      needsFlattenOrCtrlStrip = true;
    }
  }
  let out = isAscii && safeEnd - start <= 64
    ? asciiBytesToString(bytes, start, safeEnd)
    : utf8Decoder.decode(bytes.subarray(start, safeEnd));
  if (isQuoted && (hasQuote || (safeEnd < end && bytes[safeEnd] === BYTE_QUOTE))) {
    let closeQuoteIdx = -1;
    const quoteLimit = Math.min(end, start + MAX_CSV_FIELD_BYTES + 1);
    for (let i = start; i < quoteLimit; i++) {
      if (bytes[i] === BYTE_QUOTE) {
        if (i + 1 < end && bytes[i + 1] === BYTE_QUOTE) {
          i++;
          continue;
        }
        closeQuoteIdx = i;
        break;
      }
    }
    if (closeQuoteIdx >= 0) {
      let value = decodeField(bytes, start, closeQuoteIdx, true);
      const extraStart = closeQuoteIdx + 1;
      if (extraStart < end && closeQuoteIdx - start <= MAX_CSV_FIELD_BYTES) {
        const remBytes = MAX_CSV_FIELD_BYTES - utf8ByteLength(value);
        if (remBytes > 0) {
          const safeExtraEnd = safeUtf8SliceEnd(bytes, extraStart, end, remBytes);
          if (safeExtraEnd > extraStart) {
            value += decodeField(bytes, extraStart, safeExtraEnd, false);
          }
        }
      }
      return value;
    }
    out = out.replace(/""/g, '"');
  }
  if (needsFlattenOrCtrlStrip) {
    out = flattenCellLineBreaks(out);
  }
  return out;
}

/**
 * Parse a single RFC 4180 CSV record starting at `start` (outside quotes), bounded by `end`.
 * Stops at first unquoted CR/LF/CRLF or `end`. Preserves all leading/trailing spaces inside fields
 * per RFC 4180 Section 2 Rule 4, unescapes `""` per Rule 7, caps emitted columns at MAX_CSV_COLUMNS,
 * and reports `rawColCount`, `truncatedFields`, and `maxFieldBytes` so callers can warn users on overflow.
 */
export function parseRecord(bytes, start, end, delimByte) {
  const fields = [];
  let i = start;
  let terminated = false;
  let rawColCount = 0;
  let truncatedFields = 0;
  let maxFieldBytes = 0;

  while (i <= end) {
    const canPushField = fields.length < MAX_CSV_COLUMNS;
    rawColCount++;
    // Trim nothing inside field content — RFC 4180 Section 2 Rule 4 preserves whitespace.
    if (i < end && bytes[i] === BYTE_QUOTE) {
      const contentStart = i + 1;
      i = contentStart;
      let contentEnd = end;
      let hasEscape = false;
      while (i < end) {
        if (bytes[i] === BYTE_QUOTE) {
          if (i + 1 < end && bytes[i + 1] === BYTE_QUOTE) {
            hasEscape = true;
            i += 2;
            continue;
          }
          contentEnd = i;
          i++;
          break;
        }
        i++;
      }
      // Consume optional trailing chars until delimiter or newline (lenient recovery for malformed quotes).
      const extraStart = i;
      while (i < end && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      const quotedBytes = contentEnd - contentStart;
      const extraBytes = Math.max(0, i - extraStart);
      const rawLen = quotedBytes + extraBytes;
      if (rawLen > maxFieldBytes) maxFieldBytes = rawLen;
      if (canPushField) {
        let value = decodeField(bytes, contentStart, contentEnd, hasEscape);
        let wasTrunc = quotedBytes > MAX_CSV_FIELD_BYTES;
        if (extraBytes > 0 && !wasTrunc) {
          const remBytes = MAX_CSV_FIELD_BYTES - utf8ByteLength(value);
          if (remBytes <= 0) {
            wasTrunc = true;
          } else {
            const safeExtraEnd = safeUtf8SliceEnd(bytes, extraStart, i, remBytes);
            if (safeExtraEnd < i) wasTrunc = true;
            if (safeExtraEnd > extraStart) {
              value += decodeField(bytes, extraStart, safeExtraEnd, false);
            }
          }
        }
        if (wasTrunc) truncatedFields++;
        fields.push(value);
      } else if (rawLen > MAX_CSV_FIELD_BYTES) {
        truncatedFields++;
      }
    } else {
      const fStart = i;
      while (i < end && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      const rawLen = i - fStart;
      if (rawLen > maxFieldBytes) maxFieldBytes = rawLen;
      if (rawLen > MAX_CSV_FIELD_BYTES) truncatedFields++;
      if (canPushField) {
        fields.push(decodeField(bytes, fStart, i, false));
      }
    }

    if (i >= end) {
      break;
    }
    const b = bytes[i];
    if (b === delimByte) {
      i++;
      // If delimiter is right before newline or end, next iteration emits the empty trailing field.
      continue;
    }
    if (b === BYTE_CR) {
      terminated = true;
      i++;
      if (i < end && bytes[i] === BYTE_LF) i++;
      break;
    }
    if (b === BYTE_LF) {
      terminated = true;
      i++;
      break;
    }
  }

  return { fields, nextOffset: i, terminated, rawColCount, truncatedFields, maxFieldBytes };
}

/**
 * Parse up to `maxRows` CSV records from `bytes` starting at `startOffset`.
 * If `isEof` is false, any trailing unterminated record is ignored.
 * Returns { rows, rowOffsets, nextOffset, bytesConsumed, maxRawCols, truncatedFields, maxFieldBytes }.
 */
export function parseRowsInSlice(bytes, delimByte, startOffset = 0, maxRows = Infinity, isEof = true) {
  const rows = [];
  const rowOffsets = [];
  const len = bytes.length;
  let pos = startOffset;
  let maxRawCols = 0;
  let truncatedFields = 0;
  let maxFieldBytes = 0;

  while (pos < len && rows.length < maxRows) {
    const recStart = pos;
    const rec = parseRecord(bytes, pos, len, delimByte);
    if (!rec.terminated && !isEof) {
      // Truncated record at end of slice — stop before it.
      break;
    }
    rowOffsets.push(recStart);
    rows.push(rec.fields);
    if (rec.rawColCount > maxRawCols) maxRawCols = rec.rawColCount;
    truncatedFields += rec.truncatedFields;
    if (rec.maxFieldBytes > maxFieldBytes) maxFieldBytes = rec.maxFieldBytes;
    pos = rec.nextOffset;
  }

  return {
    rows,
    rowOffsets,
    nextOffset: pos,
    bytesConsumed: pos - startOffset,
    maxRawCols,
    truncatedFields,
    maxFieldBytes
  };
}

/**
 * Parse a single row strictly into string[] (convenience wrapper).
 */
export function parseCsvLine(bytesOrStr, delim = ',') {
  const bytes = typeof bytesOrStr === 'string' ? utf8Encoder.encode(bytesOrStr) : bytesOrStr;
  const delimByte = typeof delim === 'number' ? delim : delim.charCodeAt(0);
  return parseRecord(bytes, 0, bytes.length, delimByte).fields;
}

/**
 * Zero-copy single-column byte span extractor for late-materialization scans.
 * Returns { start, end, isQuoted, hasEscape, found } referencing `bytes` directly.
 */
export function extractFieldSpan(bytes, recordStart, recordEnd, delimByte, targetCol) {
  let col = 0;
  let i = recordStart;

  while (i <= recordEnd) {
    const isTarget = col === targetCol;
    if (i < recordEnd && bytes[i] === BYTE_QUOTE) {
      const fStart = i + 1;
      i = fStart;
      let fEnd = recordEnd;
      let hasEscape = false;
      while (i < recordEnd) {
        if (bytes[i] === BYTE_QUOTE) {
          if (i + 1 < recordEnd && bytes[i + 1] === BYTE_QUOTE) {
            hasEscape = true;
            i += 2;
            continue;
          }
          fEnd = i;
          i++;
          break;
        }
        i++;
      }
      const extraStart = i;
      while (i < recordEnd && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      if (i > extraStart) {
        fEnd = i;
        hasEscape = true;
      }
      if (isTarget) {
        return { start: fStart, end: fEnd, isQuoted: true, hasEscape, found: true };
      }
    } else {
      const fStart = i;
      while (i < recordEnd && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      if (isTarget) {
        return { start: fStart, end: i, isQuoted: false, hasEscape: false, found: true };
      }
    }

    if (i >= recordEnd || bytes[i] === BYTE_LF || bytes[i] === BYTE_CR) {
      break;
    }
    // bytes[i] === delimByte
    i++;
    col++;
  }

  return { start: 0, end: 0, isQuoted: false, hasEscape: false, found: false };
}

/**
 * Extract byte spans for all fields of a single record in one linear pass.
 * Reuses caller-provided typed arrays to minimize GC pressure during 1M-row scans.
 */
export function scanRecordFieldSpans(bytes, recordStart, recordEnd, delimByte, outStarts, outEnds, outFlags) {
  let col = 0;
  let i = recordStart;
  const maxCols = outStarts.length;

  while (i <= recordEnd) {
    if (i < recordEnd && bytes[i] === BYTE_QUOTE) {
      const fStart = i + 1;
      i = fStart;
      let fEnd = recordEnd;
      let flag = 1; // bit 0: quoted, bit 1: hasEscape
      while (i < recordEnd) {
        if (bytes[i] === BYTE_QUOTE) {
          if (i + 1 < recordEnd && bytes[i + 1] === BYTE_QUOTE) {
            flag = 3;
            i += 2;
            continue;
          }
          fEnd = i;
          i++;
          break;
        }
        i++;
      }
      const extraStart = i;
      while (i < recordEnd && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      if (i > extraStart) {
        fEnd = i;
        flag = 3;
      }
      if (col < maxCols) {
        outStarts[col] = fStart;
        outEnds[col] = fEnd;
        outFlags[col] = flag;
      }
      col++;
    } else {
      const fStart = i;
      while (i < recordEnd && bytes[i] !== delimByte && bytes[i] !== BYTE_LF && bytes[i] !== BYTE_CR) {
        i++;
      }
      if (col < maxCols) {
        outStarts[col] = fStart;
        outEnds[col] = i;
        outFlags[col] = 0;
      }
      col++;
    }

    if (i >= recordEnd || bytes[i] === BYTE_LF || bytes[i] === BYTE_CR) {
      break;
    }
    i++; // skip delimiter
  }

  return col;
}

/**
 * Find the end offset (excluding trailing CR/LF) and next record start offset from `startOffset`
 * using the 4-state RFC 4180 field automaton (0=FIELD_START, 1=IN_UNQUOTED, 2=IN_QUOTE, 3=AFTER_QUOTE).
 */
export function findNextRecordBoundary(bytes, startOffset, limit = bytes.length, delimByte = BYTE_COMMA) {
  let state = 0;
  let i = startOffset;
  while (i < limit) {
    const b = bytes[i];
    if (state === 2) {
      if (b === BYTE_QUOTE) state = 3;
    } else if (state === 0) {
      if (b === BYTE_QUOTE) {
        state = 2;
      } else if (b === delimByte) {
        // remain in FIELD_START
      } else if (b === BYTE_LF) {
        return { recordEnd: i, nextStart: i + 1, terminated: true };
      } else if (b === BYTE_CR) {
        const nextStart = i + 1 < limit && bytes[i + 1] === BYTE_LF ? i + 2 : i + 1;
        return { recordEnd: i, nextStart, terminated: true };
      } else {
        state = 1;
      }
    } else {
      // state === 1 (IN_UNQUOTED) or state === 3 (AFTER_QUOTE)
      if (state === 3 && b === BYTE_QUOTE) {
        state = 2; // RFC 4180 Rule 7: escaped 2DQUOTE ""
      } else if (b === delimByte) {
        state = 0;
      } else if (b === BYTE_LF) {
        return { recordEnd: i, nextStart: i + 1, terminated: true };
      } else if (b === BYTE_CR) {
        const nextStart = i + 1 < limit && bytes[i + 1] === BYTE_LF ? i + 2 : i + 1;
        return { recordEnd: i, nextStart, terminated: true };
      } else {
        state = 1;
      }
    }
    i++;
  }
  return { recordEnd: limit, nextStart: limit, terminated: false };
}

// ============================================================================
// Single-Pass 4-State RFC 4180 Finite-Transducer Parallel CSV Indexer
// ============================================================================

function growUint32(arr, needed) {
  let nextCap = arr.length * 2;
  if (nextCap < needed) nextCap = needed;
  if (nextCap <= 0 || nextCap > 0x3fffffff) {
    throw new RangeError('CSV chunk offset table exceeds safe typed-array capacity');
  }
  const out = new Uint32Array(nextCap);
  out.set(arr);
  return out;
}

/**
 * Scans one chunk simultaneously for all 4 RFC 4180 entry states:
 *   0 = FIELD_START (at record start, after unquoted delimiter, or after line break)
 *   1 = IN_UNQUOTED (inside non-escaped field)
 *   2 = IN_QUOTE    (inside escaped DQUOTE field)
 *   3 = AFTER_QUOTE (immediately after DQUOTE inside escaped field; next DQUOTE -> 2 for 2DQUOTE "")
 *
 * Returns exact relative row-start offsets, exit states, pending trailing-CR flags, column delimiter
 * counts, and NUL-byte security counters across arbitrary chunk boundaries (including split "" and CRLF).
 */
export function scanChunkTransducer(bytes, chunkIndex = 0, delimByte = BYTE_COMMA) {
  const len = bytes.length;
  if (len > MAX_TRANSDUCER_CHUNK_BYTES) {
    throw new RangeError(`CSV chunk length (${len}) exceeds maximum 2 GB buffer bound`);
  }
  const effDelim = delimByte > 0 ? delimByte : BYTE_COMMA;
  const startsWithLf = len > 0 && bytes[0] === BYTE_LF;

  const estLines = Math.max(256, Math.min(len >>> 4, 262144));
  let off0 = new Uint32Array(estLines);
  let off1 = new Uint32Array(estLines);
  let off2 = new Uint32Array(Math.max(256, estLines >>> 1));
  let off3 = new Uint32Array(estLines);
  let len0 = 0;
  let len1 = 0;
  let len2 = 0;
  let len3 = 0;

  let s0 = 0;
  let s1 = 1;
  let s2 = 2;
  let s3 = 3;
  let trailingCr0 = false;
  let trailingCr1 = false;
  let trailingCr2 = false;
  let trailingCr3 = false;

  let curDelims0 = 0, hasRowEnd0 = false, headDelims0 = 0, maxDelims0 = 0;
  let curDelims1 = 0, hasRowEnd1 = false, headDelims1 = 0, maxDelims1 = 0;
  let curDelims2 = 0, hasRowEnd2 = false, headDelims2 = 0, maxDelims2 = 0;
  let curDelims3 = 0, hasRowEnd3 = false, headDelims3 = 0, maxDelims3 = 0;
  let fieldStart0 = 0, sawFieldEnd0 = false, headFieldBytes0 = 0, maxFieldBytes0 = 0;
  let fieldStart1 = 0, sawFieldEnd1 = false, headFieldBytes1 = 0, maxFieldBytes1 = 0;
  let fieldStart2 = 0, sawFieldEnd2 = false, headFieldBytes2 = 0, maxFieldBytes2 = 0;
  let fieldStart3 = 0, sawFieldEnd3 = false, headFieldBytes3 = 0, maxFieldBytes3 = 0;
  let nulBytes = 0;

  for (let i = 0; i < len; i++) {
    const b = bytes[i];
    if (b === 0) nulBytes++;

    if (b === BYTE_QUOTE) {
      s0 = s0 === 0 || s0 === 3 ? 2 : (s0 === 2 ? 3 : 1);
      s1 = s1 === 0 || s1 === 3 ? 2 : (s1 === 2 ? 3 : 1);
      s2 = s2 === 0 || s2 === 3 ? 2 : (s2 === 2 ? 3 : 1);
      s3 = s3 === 0 || s3 === 3 ? 2 : (s3 === 2 ? 3 : 1);
      continue;
    }

    if (b === effDelim) {
      const nextF = i + 1;
      if (s0 !== 2) {
        const fl = i - fieldStart0;
        if (!sawFieldEnd0) { headFieldBytes0 = fl; sawFieldEnd0 = true; }
        else if (fl > maxFieldBytes0) { maxFieldBytes0 = fl; }
        fieldStart0 = nextF;
        curDelims0++;
        s0 = 0;
      }
      if (s1 !== 2) {
        const fl = i - fieldStart1;
        if (!sawFieldEnd1) { headFieldBytes1 = fl; sawFieldEnd1 = true; }
        else if (fl > maxFieldBytes1) { maxFieldBytes1 = fl; }
        fieldStart1 = nextF;
        curDelims1++;
        s1 = 0;
      }
      if (s2 !== 2) {
        const fl = i - fieldStart2;
        if (!sawFieldEnd2) { headFieldBytes2 = fl; sawFieldEnd2 = true; }
        else if (fl > maxFieldBytes2) { maxFieldBytes2 = fl; }
        fieldStart2 = nextF;
        curDelims2++;
        s2 = 0;
      }
      if (s3 !== 2) {
        const fl = i - fieldStart3;
        if (!sawFieldEnd3) { headFieldBytes3 = fl; sawFieldEnd3 = true; }
        else if (fl > maxFieldBytes3) { maxFieldBytes3 = fl; }
        fieldStart3 = nextF;
        curDelims3++;
        s3 = 0;
      }
      continue;
    }

    if (b === BYTE_LF) {
      const nextPos = i + 1;
      if (s0 !== 2) {
        const fl = i - fieldStart0;
        if (!sawFieldEnd0) { headFieldBytes0 = fl; sawFieldEnd0 = true; }
        else if (fl > maxFieldBytes0) { maxFieldBytes0 = fl; }
        fieldStart0 = nextPos;
        if (len0 >= off0.length) off0 = growUint32(off0, len0 + 1);
        off0[len0++] = nextPos;
        if (!hasRowEnd0) { headDelims0 = curDelims0; hasRowEnd0 = true; }
        else if (curDelims0 > maxDelims0) { maxDelims0 = curDelims0; }
        curDelims0 = 0;
        s0 = 0;
      }
      if (s1 !== 2) {
        const fl = i - fieldStart1;
        if (!sawFieldEnd1) { headFieldBytes1 = fl; sawFieldEnd1 = true; }
        else if (fl > maxFieldBytes1) { maxFieldBytes1 = fl; }
        fieldStart1 = nextPos;
        if (len1 >= off1.length) off1 = growUint32(off1, len1 + 1);
        off1[len1++] = nextPos;
        if (!hasRowEnd1) { headDelims1 = curDelims1; hasRowEnd1 = true; }
        else if (curDelims1 > maxDelims1) { maxDelims1 = curDelims1; }
        curDelims1 = 0;
        s1 = 0;
      }
      if (s2 !== 2) {
        const fl = i - fieldStart2;
        if (!sawFieldEnd2) { headFieldBytes2 = fl; sawFieldEnd2 = true; }
        else if (fl > maxFieldBytes2) { maxFieldBytes2 = fl; }
        fieldStart2 = nextPos;
        if (len2 >= off2.length) off2 = growUint32(off2, len2 + 1);
        off2[len2++] = nextPos;
        if (!hasRowEnd2) { headDelims2 = curDelims2; hasRowEnd2 = true; }
        else if (curDelims2 > maxDelims2) { maxDelims2 = curDelims2; }
        curDelims2 = 0;
        s2 = 0;
      }
      if (s3 !== 2) {
        const fl = i - fieldStart3;
        if (!sawFieldEnd3) { headFieldBytes3 = fl; sawFieldEnd3 = true; }
        else if (fl > maxFieldBytes3) { maxFieldBytes3 = fl; }
        fieldStart3 = nextPos;
        if (len3 >= off3.length) off3 = growUint32(off3, len3 + 1);
        off3[len3++] = nextPos;
        if (!hasRowEnd3) { headDelims3 = curDelims3; hasRowEnd3 = true; }
        else if (curDelims3 > maxDelims3) { maxDelims3 = curDelims3; }
        curDelims3 = 0;
        s3 = 0;
      }
      continue;
    }

    if (b === BYTE_CR) {
      if (i + 1 < len) {
        const nextIsLf = bytes[i + 1] === BYTE_LF;
        const nextPos = nextIsLf ? i + 2 : i + 1;
        if (s0 !== 2) {
          const fl = i - fieldStart0;
          if (!sawFieldEnd0) { headFieldBytes0 = fl; sawFieldEnd0 = true; }
          else if (fl > maxFieldBytes0) { maxFieldBytes0 = fl; }
          fieldStart0 = nextPos;
          if (len0 >= off0.length) off0 = growUint32(off0, len0 + 1);
          off0[len0++] = nextPos;
          if (!hasRowEnd0) { headDelims0 = curDelims0; hasRowEnd0 = true; }
          else if (curDelims0 > maxDelims0) { maxDelims0 = curDelims0; }
          curDelims0 = 0;
          s0 = 0;
        }
        if (s1 !== 2) {
          const fl = i - fieldStart1;
          if (!sawFieldEnd1) { headFieldBytes1 = fl; sawFieldEnd1 = true; }
          else if (fl > maxFieldBytes1) { maxFieldBytes1 = fl; }
          fieldStart1 = nextPos;
          if (len1 >= off1.length) off1 = growUint32(off1, len1 + 1);
          off1[len1++] = nextPos;
          if (!hasRowEnd1) { headDelims1 = curDelims1; hasRowEnd1 = true; }
          else if (curDelims1 > maxDelims1) { maxDelims1 = curDelims1; }
          curDelims1 = 0;
          s1 = 0;
        }
        if (s2 !== 2) {
          const fl = i - fieldStart2;
          if (!sawFieldEnd2) { headFieldBytes2 = fl; sawFieldEnd2 = true; }
          else if (fl > maxFieldBytes2) { maxFieldBytes2 = fl; }
          fieldStart2 = nextPos;
          if (len2 >= off2.length) off2 = growUint32(off2, len2 + 1);
          off2[len2++] = nextPos;
          if (!hasRowEnd2) { headDelims2 = curDelims2; hasRowEnd2 = true; }
          else if (curDelims2 > maxDelims2) { maxDelims2 = curDelims2; }
          curDelims2 = 0;
          s2 = 0;
        }
        if (s3 !== 2) {
          const fl = i - fieldStart3;
          if (!sawFieldEnd3) { headFieldBytes3 = fl; sawFieldEnd3 = true; }
          else if (fl > maxFieldBytes3) { maxFieldBytes3 = fl; }
          fieldStart3 = nextPos;
          if (len3 >= off3.length) off3 = growUint32(off3, len3 + 1);
          off3[len3++] = nextPos;
          if (!hasRowEnd3) { headDelims3 = curDelims3; hasRowEnd3 = true; }
          else if (curDelims3 > maxDelims3) { maxDelims3 = curDelims3; }
          curDelims3 = 0;
          s3 = 0;
        }
        if (nextIsLf) {
          // Safe across all 4 states: IN_QUOTE (2) ignores LF as well, and outside-quote states (0, 1, 3) all consume CRLF -> 0.
          i++;
        }
      } else {
        if (s0 !== 2) {
          const fl = i - fieldStart0;
          if (!sawFieldEnd0) { headFieldBytes0 = fl; sawFieldEnd0 = true; }
          else if (fl > maxFieldBytes0) { maxFieldBytes0 = fl; }
          fieldStart0 = len;
          trailingCr0 = true;
          if (!hasRowEnd0) { headDelims0 = curDelims0; hasRowEnd0 = true; }
          else if (curDelims0 > maxDelims0) { maxDelims0 = curDelims0; }
          curDelims0 = 0;
          s0 = 0;
        }
        if (s1 !== 2) {
          const fl = i - fieldStart1;
          if (!sawFieldEnd1) { headFieldBytes1 = fl; sawFieldEnd1 = true; }
          else if (fl > maxFieldBytes1) { maxFieldBytes1 = fl; }
          fieldStart1 = len;
          trailingCr1 = true;
          if (!hasRowEnd1) { headDelims1 = curDelims1; hasRowEnd1 = true; }
          else if (curDelims1 > maxDelims1) { maxDelims1 = curDelims1; }
          curDelims1 = 0;
          s1 = 0;
        }
        if (s2 !== 2) {
          const fl = i - fieldStart2;
          if (!sawFieldEnd2) { headFieldBytes2 = fl; sawFieldEnd2 = true; }
          else if (fl > maxFieldBytes2) { maxFieldBytes2 = fl; }
          fieldStart2 = len;
          trailingCr2 = true;
          if (!hasRowEnd2) { headDelims2 = curDelims2; hasRowEnd2 = true; }
          else if (curDelims2 > maxDelims2) { maxDelims2 = curDelims2; }
          curDelims2 = 0;
          s2 = 0;
        }
        if (s3 !== 2) {
          const fl = i - fieldStart3;
          if (!sawFieldEnd3) { headFieldBytes3 = fl; sawFieldEnd3 = true; }
          else if (fl > maxFieldBytes3) { maxFieldBytes3 = fl; }
          fieldStart3 = len;
          trailingCr3 = true;
          if (!hasRowEnd3) { headDelims3 = curDelims3; hasRowEnd3 = true; }
          else if (curDelims3 > maxDelims3) { maxDelims3 = curDelims3; }
          curDelims3 = 0;
          s3 = 0;
        }
      }
      continue;
    }

    // Any other passive text byte transitions FIELD_START (0) and AFTER_QUOTE (3) -> IN_UNQUOTED (1), while IN_QUOTE (2) stays 2.
    if (s0 !== 2) s0 = 1;
    if (s1 !== 2) s1 = 1;
    if (s2 !== 2) s2 = 1;
    if (s3 !== 2) s3 = 1;
  }

  const slice0 = off0.subarray(0, len0).slice();
  const slice1 = off1.subarray(0, len1).slice();
  const slice2 = off2.subarray(0, len2).slice();
  const slice3 = off3.subarray(0, len3).slice();

  return {
    chunkIndex,
    byteLength: len,
    startsWithLf,
    nulBytes,
    exitStates: [s0, s1, s2, s3],
    trailingCrs: [trailingCr0, trailingCr1, trailingCr2, trailingCr3],
    hasRowEnds: [hasRowEnd0, hasRowEnd1, hasRowEnd2, hasRowEnd3],
    headDelims: [headDelims0, headDelims1, headDelims2, headDelims3],
    maxDelims: [maxDelims0, maxDelims1, maxDelims2, maxDelims3],
    tailDelims: [curDelims0, curDelims1, curDelims2, curDelims3],
    sawFieldEnds: [sawFieldEnd0, sawFieldEnd1, sawFieldEnd2, sawFieldEnd3],
    headFieldBytes: [headFieldBytes0, headFieldBytes1, headFieldBytes2, headFieldBytes3],
    maxFieldBytes: [maxFieldBytes0, maxFieldBytes1, maxFieldBytes2, maxFieldBytes3],
    tailFieldBytes: [len - fieldStart0, len - fieldStart1, len - fieldStart2, len - fieldStart3],
    offsetsByState: [slice0, slice1, slice2, slice3],
    // Legacy aliases for direct callers inspecting state 0 / state 2
    exitQuote0: s0 === 2 ? 1 : 0,
    exitQuote1: s2 === 2 ? 1 : 0,
    trailingCr0,
    trailingCr1: trailingCr2,
    offsets0: slice0,
    offsets1: slice2
  };
}

/**
 * Composes 4-state chunk transducer results sequentially in O(chunks) to produce exact global
 * `pageOffsets` (`Float64Array`), `totalPhysicalRows`, `maxCols`, `rawMaxCols`, `maxFieldBytes`,
 * `maxPageBytes`, and `nulBytes`.
 */
export class TransducerStitcher {
  constructor(firstDataByteOffset, totalBytes, pageSize = 256) {
    this.firstDataByteOffset = firstDataByteOffset;
    this.totalBytes = totalBytes;
    this.pageSize = pageSize;
    this.state = 0; // 0=FIELD_START, 1=IN_UNQUOTED, 2=IN_QUOTE, 3=AFTER_QUOTE
    this.inQuote = 0;
    this.prevTrailingCr = false;
    this.currentByteOffset = firstDataByteOffset;
    this.rowsCompleted = 0;
    this.runningDelims = 0;
    this.runningFieldBytes = 0;
    this.maxCols = 0;
    this.rawMaxCols = 0;
    this.maxFieldBytes = 0;
    this.nulBytes = 0;
    this.pageOffsetsList = firstDataByteOffset < totalBytes ? [firstDataByteOffset] : [];
  }

  pushChunk(res) {
    if (res.byteLength === 0) return;
    const chunkStart = this.currentByteOffset;
    if (res.nulBytes > 0) this.nulBytes += res.nulBytes;

    let offsets;
    let nextState;
    let nextTrailingCr;
    let hasRowEnd;
    let headDelims;
    let maxDelims;
    let tailDelims;

    if (Array.isArray(res.offsetsByState)) {
      const st = this.state;
      offsets = res.offsetsByState[st];
      nextState = res.exitStates[st];
      nextTrailingCr = Boolean(res.trailingCrs[st]);
      hasRowEnd = Boolean(res.hasRowEnds[st]);
      headDelims = res.headDelims[st] || 0;
      maxDelims = res.maxDelims[st] || 0;
      tailDelims = res.tailDelims[st] || 0;
      if (Array.isArray(res.sawFieldEnds)) {
        if (res.sawFieldEnds[st]) {
          const firstFLen = this.runningFieldBytes + (res.headFieldBytes[st] || 0);
          if (firstFLen > this.maxFieldBytes) this.maxFieldBytes = firstFLen;
          const chunkMaxF = res.maxFieldBytes[st] || 0;
          if (chunkMaxF > this.maxFieldBytes) this.maxFieldBytes = chunkMaxF;
          this.runningFieldBytes = res.tailFieldBytes[st] || 0;
        } else {
          this.runningFieldBytes += res.byteLength;
          if (this.runningFieldBytes > this.maxFieldBytes) this.maxFieldBytes = this.runningFieldBytes;
        }
      }
    } else {
      const useState1 = this.inQuote === 1;
      offsets = useState1 ? res.offsets1 : res.offsets0;
      const nq = useState1 ? res.exitQuote1 : res.exitQuote0;
      nextState = nq === 1 ? 2 : 0;
      nextTrailingCr = useState1 ? res.trailingCr1 : res.trailingCr0;
      hasRowEnd = useState1 ? Boolean(res.hasRowEnd1) : Boolean(res.hasRowEnd0);
      headDelims = useState1 ? (res.headDelims1 || 0) : (res.headDelims0 || 0);
      maxDelims = useState1 ? (res.maxDelims1 || 0) : (res.maxDelims0 || 0);
      tailDelims = useState1 ? (res.tailDelims1 || 0) : (res.tailDelims0 || 0);
    }

    if (hasRowEnd) {
      const rawFirstRowCols = this.runningDelims + headDelims + 1;
      if (rawFirstRowCols > this.rawMaxCols) this.rawMaxCols = rawFirstRowCols;
      const rawChunkMaxCols = maxDelims + 1;
      if (rawChunkMaxCols > this.rawMaxCols) this.rawMaxCols = rawChunkMaxCols;
      const firstRowCols = Math.min(MAX_CSV_COLUMNS, rawFirstRowCols);
      if (firstRowCols > this.maxCols) this.maxCols = firstRowCols;
      const chunkMaxCols = Math.min(MAX_CSV_COLUMNS, rawChunkMaxCols);
      if (chunkMaxCols > this.maxCols) this.maxCols = chunkMaxCols;
      this.runningDelims = tailDelims;
    } else {
      this.runningDelims += tailDelims;
    }

    // If previous chunk ended with a pending CR outside quotes and this chunk does NOT start
    // with LF, then chunkStart is the exact start of the next row.
    if (this.prevTrailingCr && !res.startsWithLf && chunkStart < this.totalBytes) {
      this._recordRowStart(chunkStart);
    }

    for (let i = 0; i < offsets.length; i++) {
      const globalOffset = chunkStart + offsets[i];
      if (globalOffset < this.totalBytes) {
        this._recordRowStart(globalOffset);
      }
    }

    this.state = nextState;
    this.inQuote = nextState === 2 ? 1 : 0;
    this.prevTrailingCr = nextTrailingCr;
    this.currentByteOffset = chunkStart + res.byteLength;
  }

  _recordRowStart(globalOffset) {
    this.rowsCompleted++;
    if (this.rowsCompleted >= MAX_PHYSICAL_ROWS) {
      throw new RangeError(`CSV physical row count exceeds safe 32-bit index limit (${MAX_PHYSICAL_ROWS})`);
    }
    if (this.rowsCompleted % this.pageSize === 0) {
      this.pageOffsetsList.push(globalOffset);
    }
  }

  getIndexedRowCount() {
    if (this.firstDataByteOffset >= this.totalBytes) return 0;
    return this.rowsCompleted + 1;
  }

  finalize() {
    if (this.firstDataByteOffset >= this.totalBytes) {
      return {
        pageOffsets: new Float64Array([this.totalBytes]),
        totalPhysicalRows: 0,
        pageCount: 0,
        unclosedQuoteAtEof: this.state === 2,
        maxCols: 0,
        rawMaxCols: 0,
        maxFieldBytes: 0,
        maxPageBytes: 0,
        nulBytes: this.nulBytes
      };
    }
    if (this.runningFieldBytes > this.maxFieldBytes) {
      this.maxFieldBytes = this.runningFieldBytes;
    }
    this.rawMaxCols = Math.max(1, this.rawMaxCols, this.runningDelims + 1);
    this.maxCols = Math.min(MAX_CSV_COLUMNS, this.rawMaxCols);
    const totalPhysicalRows = this.rowsCompleted + 1;
    if (totalPhysicalRows > MAX_PHYSICAL_ROWS) {
      throw new RangeError(`CSV physical row count (${totalPhysicalRows}) exceeds safe 32-bit index limit`);
    }
    const expectedCheckpoints = Math.ceil(totalPhysicalRows / this.pageSize) + 1;
    const arr = new Float64Array(expectedCheckpoints);
    for (let i = 0; i < this.pageOffsetsList.length && i < expectedCheckpoints - 1; i++) {
      arr[i] = this.pageOffsetsList[i];
    }
    arr[expectedCheckpoints - 1] = this.totalBytes;
    let maxPageBytes = 0;
    for (let i = 0; i < expectedCheckpoints - 1; i++) {
      const span = arr[i + 1] - arr[i];
      if (span > maxPageBytes) maxPageBytes = span;
    }
    return {
      pageOffsets: arr,
      totalPhysicalRows,
      pageCount: expectedCheckpoints - 1,
      unclosedQuoteAtEof: this.state === 2,
      maxCols: this.maxCols,
      rawMaxCols: this.rawMaxCols,
      maxFieldBytes: this.maxFieldBytes,
      maxPageBytes,
      nulBytes: this.nulBytes
    };
  }
}

export function stitchTransducerResults(chunkResults, firstDataByteOffset, totalBytes, pageSize = 256) {
  const stitcher = new TransducerStitcher(firstDataByteOffset, totalBytes, pageSize);
  for (let i = 0; i < chunkResults.length; i++) {
    stitcher.pushChunk(chunkResults[i]);
  }
  return stitcher.finalize();
}

// ============================================================================
// Phase-0 Instant Sample Parsing & Column Type Inference
// ============================================================================

const DATE_ISO_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const DATE_US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const NUMBER_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

function isAsciiWhitespace(b) {
  return b === 32 || (b >= 9 && b <= 13);
}

function hasOversizedNonZeroExponent(s) {
  if (s.length <= 1002) return false;
  let eIdx = s.indexOf('e');
  if (eIdx === -1) eIdx = s.indexOf('E');
  if (eIdx === -1) return false;
  let expStart = eIdx + 1;
  if (expStart < s.length && (s[expStart] === '+' || s[expStart] === '-')) expStart++;
  while (expStart < s.length && s.charCodeAt(expStart) === 48) expStart++;
  if (s.length - expStart <= 1000) return false;
  for (let i = 0; i < eIdx; i++) {
    const ch = s.charCodeAt(i);
    if (ch >= 49 && ch <= 57) return true;
  }
  return false;
}

export function parseNumericValue(str) {
  if (str == null) return NaN;
  const s = String(str).trim();
  if (s.length === 0) return NaN;
  if (NUMBER_RE.test(s)) {
    if (hasOversizedNonZeroExponent(s)) return NaN;
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

const _f64Buf = new ArrayBuffer(8);
const _f64View = new DataView(_f64Buf);

/**
 * Lossless order-preserving bijection from finite IEEE-754 float64 to unsigned
 * 64-bit integer pair (keyHi, keyLo) for WebGPU numeric & date-ms sorting.
 */
export function float64ToSortableU64(num, outBuf, offset) {
  _f64View.setFloat64(0, num === 0 ? 0 : num, false);
  const hi = _f64View.getUint32(0, false);
  const lo = _f64View.getUint32(4, false);
  if ((hi & 0x80000000) !== 0) {
    outBuf[offset] = (~hi) >>> 0;
    outBuf[offset + 1] = (~lo) >>> 0;
  } else {
    outBuf[offset] = (hi ^ 0x80000000) >>> 0;
    outBuf[offset + 1] = lo >>> 0;
  }
}

/**
 * Zero-allocation numeric parser directly on UTF-8 byte span [start, end).
 * Returns NaN if empty or non-numeric.
 */
export function parseNumericBytes(bytes, start, end) {
  let s = start;
  let e = end;
  while (s < e && isAsciiWhitespace(bytes[s])) s++;
  while (e > s && isAsciiWhitespace(bytes[e - 1])) e--;
  if (s >= e) return NaN;
  const trimmedStart = s;

  let neg = false;
  let b = bytes[s];
  if (b === 45) { // '-'
    neg = true;
    s++;
  } else if (b === 43) { // '+'
    s++;
  }
  if (s >= e) return NaN;

  // Fast integer / decimal path with zero string allocation and single IEEE-754 rounding.
  let combined = 0;
  let digits = 0;
  let i = s;
  while (i < e) {
    const c = bytes[i] - 48;
    if (c < 0 || c > 9) break;
    if (digits < 15) combined = combined * 10 + c;
    digits++;
    i++;
  }
  if (i === e && digits > 0 && digits <= 15) {
    return neg ? -combined : combined;
  }
  if (i < e && bytes[i] === 46 && digits <= 15) { // '.'
    const intDigits = digits;
    i++;
    let scale = 1;
    let fracDigits = 0;
    while (i < e) {
      const c = bytes[i] - 48;
      if (c < 0 || c > 9) break;
      if (digits < 15) {
        combined = combined * 10 + c;
        scale *= 10;
      }
      fracDigits++;
      digits++;
      i++;
    }
    if (i === e && digits > 0 && digits <= 15 && (intDigits > 0 || fracDigits > 0)) {
      const val = combined / scale;
      return neg ? -val : val;
    }
  }
  // Fall back for scientific notation or very long decimals; preserve leading sign.
  return parseNumericValue(utf8Decoder.decode(bytes.subarray(trimmedStart, e)));
}

export function parseDateValue(str) {
  if (str == null) return NaN;
  const s = String(str).trim();
  if (s.length < 8) return NaN;
  let year;
  let month;
  let day;
  let hour = 0;
  let min = 0;
  let sec = 0;
  let fracStr;
  let tzStr;
  let m = DATE_ISO_RE.exec(s);
  if (m) {
    year = Number(m[1]);
    month = Number(m[2]);
    day = Number(m[3]);
    if (m[4] !== undefined) hour = Number(m[4]);
    if (m[5] !== undefined) min = Number(m[5]);
    if (m[6] !== undefined) sec = Number(m[6]);
    fracStr = m[7];
    tzStr = m[8];
  } else {
    m = DATE_US_RE.exec(s);
    if (!m) return NaN;
    month = Number(m[1]);
    day = Number(m[2]);
    year = Number(m[3]);
    if (m[4] !== undefined) hour = Number(m[4]);
    if (m[5] !== undefined) min = Number(m[5]);
    if (m[6] !== undefined) sec = Number(m[6]);
    fracStr = m[7];
    tzStr = m[8];
  }
  if (month < 1 || month > 12) return NaN;
  let maxDay = 31;
  if (month === 2) {
    maxDay = ((year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0)) ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30;
  }
  if (day < 1 || day > maxDay) return NaN;
  if (hour > 23 || min > 59 || sec > 59) return NaN;
  const msFrac = fracStr ? Number(fracStr.slice(1, 4).padEnd(3, '0')) : 0;
  let tzOffsetMs = 0;
  if (tzStr && tzStr !== 'Z' && tzStr !== 'z') {
    const tzSign = tzStr.charCodeAt(0) === 45 ? -1 : 1;
    const tzDigits = tzStr.indexOf(':') !== -1 ? tzStr.slice(1).replace(':', '') : tzStr.slice(1);
    const tzHour = Number(tzDigits.slice(0, 2));
    const tzMin = Number(tzDigits.slice(2, 4));
    if (tzHour > 23 || tzMin > 59) return NaN;
    tzOffsetMs = tzSign * (tzHour * 60 + tzMin) * 60000;
  }
  let utcMs = Date.UTC(year, month - 1, day, hour, min, sec, msFrac);
  if (year >= 0 && year < 100) {
    const d = new Date(utcMs);
    d.setUTCFullYear(year);
    utcMs = d.getTime();
  }
  return Number.isNaN(utcMs) ? NaN : utcMs - tzOffsetMs;
}

export function inferColumnTypes(rows, colCount) {
  const types = new Array(colCount).fill('string');
  if (!rows || rows.length === 0) return types;

  for (let c = 0; c < colCount; c++) {
    let nonEmpty = 0;
    let numOk = 0;
    let dateOk = 0;
    let sawFormula = false;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      let v = c < row.length ? row[c] : '';
      if (v === '' || v == null) continue;
      if (typeof v === 'string' && v.trim().length === 0) continue;
      if (typeof v === 'string' && v.length > 1 && v.charCodeAt(0) === 61 && FORMULA_LIKE_CELL_RE.test(v)) {
        sawFormula = true;
        const spans = extractFormulaRowSpans(v);
        const outOfSample = spans.some((sp) => sp.r2 >= rows.length);
        const evalV = evaluateFormula(
          v,
          (rr, cc) => (rr >= 0 && rr < rows.length && cc >= 0 && cc < rows[rr].length ? rows[rr][cc] : ''),
          { currentKey: `${r}:${c}` }
        );
        if (outOfSample && (evalV === '' || evalV === '0' || (typeof evalV === 'string' && evalV.startsWith('#')))) {
          continue;
        }
        if (evalV === '' || evalV == null || (typeof evalV === 'string' && evalV.trim().length === 0)) continue;
        v = evalV;
      }
      nonEmpty++;
      if (!Number.isNaN(parseNumericValue(v))) {
        numOk++;
      } else if (!Number.isNaN(parseDateValue(v))) {
        dateOk++;
      }
    }
    if (nonEmpty === 0) {
      types[c] = sawFormula ? 'number' : 'string';
    } else if (numOk / nonEmpty >= 0.85) {
      types[c] = 'number';
    } else if (dateOk / nonEmpty >= 0.85) {
      types[c] = 'date';
    } else {
      types[c] = 'string';
    }
  }

  return types;
}

export function inferBinaryBoolCols(rows, colCount) {
  const binary = new Array(colCount).fill(false);
  if (!rows || rows.length === 0) return binary;

  for (let c = 0; c < colCount; c++) {
    let nonEmpty = 0;
    let sawZero = false;
    let sawOne = false;
    let allBin = true;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const raw = c < row.length ? row[c] : '';
      if (raw === '' || raw == null) continue;
      const v = String(raw).trim();
      if (v === '') continue;
      nonEmpty++;
      if (v === '0') {
        sawZero = true;
      } else if (v === '1') {
        sawOne = true;
      } else {
        allBin = false;
        break;
      }
    }
    binary[c] = allBin && nonEmpty >= 2 && sawZero && sawOne;
  }

  return binary;
}

const ISO_DATE_LIKE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2})?/;
export const FORMULA_LIKE_CELL_RE = /^=\s*[+-]*\s*(?:\d|\.\d|\$?[A-Za-z]{1,3}\$?\d+\b|[A-Za-z_][A-Za-z0-9_]*\s*\(|\()/;

export function detectHasHeader(firstRow, sampleRows = []) {
  if (!Array.isArray(firstRow) || firstRow.length === 0) return false;
  let nonEmpty = 0;
  let numericOrDateInFirst = 0;
  let floatOrSignedOrDateInFirst = 0;
  const seenNonEmpty = new Set();
  let hasDuplicateHeader = false;

  const isDataValueLike = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return false;
    if (ISO_DATE_LIKE_RE.test(s)) return true;
    if (s.length > 1 && s.charCodeAt(0) === 61 && FORMULA_LIKE_CELL_RE.test(s)) return true;
    const n = parseNumericValue(s);
    return Number.isFinite(n);
  };

  for (let c = 0; c < firstRow.length; c++) {
    const s = String(firstRow[c] ?? '').trim();
    if (!s) continue;
    nonEmpty++;
    const lower = s.toLowerCase();
    if (seenNonEmpty.has(lower)) hasDuplicateHeader = true;
    seenNonEmpty.add(lower);

    if (ISO_DATE_LIKE_RE.test(s)) {
      numericOrDateInFirst++;
      floatOrSignedOrDateInFirst++;
    } else if (s.length > 1 && s.charCodeAt(0) === 61 && FORMULA_LIKE_CELL_RE.test(s)) {
      numericOrDateInFirst++;
      floatOrSignedOrDateInFirst++;
    } else {
      const n = parseNumericValue(s);
      if (Number.isFinite(n)) {
        numericOrDateInFirst++;
        if (/[.eE+-]/.test(s)) {
          floatOrSignedOrDateInFirst++;
        }
      }
    }
  }

  if (nonEmpty === 0) return false;
  if (floatOrSignedOrDateInFirst > 0) return false;
  if (numericOrDateInFirst === nonEmpty) return false;

  // Compare firstRow types against subsequent data rows when available.
  if (sampleRows.length > 0) {
    let typeMismatchCols = 0;
    for (let c = 0; c < firstRow.length; c++) {
      const h = String(firstRow[c] ?? '').trim();
      const headerIsData = isDataValueLike(h);
      let bodyNonEmpty = 0;
      let bodyDataLike = 0;
      const limit = Math.min(sampleRows.length, 24);
      for (let r = 0; r < limit; r++) {
        const v = String(sampleRows[r]?.[c] ?? '').trim();
        if (!v) continue;
        bodyNonEmpty++;
        if (isDataValueLike(v)) bodyDataLike++;
      }
      if (bodyNonEmpty > 0 && bodyDataLike / bodyNonEmpty >= 0.75 && h && !headerIsData) {
        typeMismatchCols++;
      }
    }
    if (typeMismatchCols > 0) return true;
  }

  if (hasDuplicateHeader && numericOrDateInFirst > 0) return false;
  if (numericOrDateInFirst > 0 && numericOrDateInFirst / nonEmpty >= 0.5) {
    // Allow pivot year headers like "Product,2024,2025,2026" when col 0 is text and numbers are sequential 4-digit years.
    const firstIsText = String(firstRow[0] ?? '').trim() !== '' && !isDataValueLike(firstRow[0]);
    let allYears = firstIsText;
    let prevYear = -Infinity;
    for (let c = 1; c < firstRow.length && allYears; c++) {
      const s = String(firstRow[c] ?? '').trim();
      if (!/^\d{4}$/.test(s)) {
        allYears = false;
        break;
      }
      const yr = Number(s);
      if (yr < 1900 || yr > 2150 || yr <= prevYear) allYears = false;
      prevYear = yr;
    }
    if (!allYears) return false;
  }

  return true;
}

export function parseFirstPage(bytes, options = {}) {
  const { hasHeader = true, delimiter = 'auto', pageSize = 256, isEof = true } = options;
  const bomOffset = stripBomOffset(bytes);
  const resolvedDelim = delimiter === 'auto' || !delimiter ? detectDelimiter(bytes, bomOffset) : delimiter;
  const delimByte = resolvedDelim.charCodeAt(0);

  let resolvedHasHeader = hasHeader === 'auto' ? true : Boolean(hasHeader);
  if (hasHeader === 'auto' && bomOffset < bytes.length) {
    const probeHdr = parseRecord(bytes, bomOffset, bytes.length, delimByte);
    const probeBody = parseRowsInSlice(bytes, delimByte, probeHdr.nextOffset, 24, isEof);
    resolvedHasHeader = detectHasHeader(probeHdr.fields, probeBody.rows);
  }

  let headerRow = [];
  let firstDataByteOffset = bomOffset;
  let hdrRawCols = 0;
  let hdrTruncated = 0;
  let hdrMaxFieldBytes = 0;

  if (resolvedHasHeader && bomOffset < bytes.length) {
    const hdr = parseRecord(bytes, bomOffset, bytes.length, delimByte);
    headerRow = hdr.fields;
    firstDataByteOffset = hdr.nextOffset;
    hdrRawCols = hdr.rawColCount || headerRow.length;
    hdrTruncated = hdr.truncatedFields || 0;
    hdrMaxFieldBytes = hdr.maxFieldBytes || 0;
    // Empty file with header only (unterminated and EOF)
    if (!hdr.terminated && isEof && firstDataByteOffset >= bytes.length) {
      return {
        hasHeader: true,
        delimiter: resolvedDelim,
        delimByte,
        hasBom: bomOffset === 3,
        bomOffset,
        headerRow,
        firstDataByteOffset,
        rows: [],
        rowOffsets: [],
        nextPageByteOffset: firstDataByteOffset,
        avgRowBytes: 64,
        colCount: headerRow.length,
        maxRawCols: hdrRawCols,
        truncatedFields: hdrTruncated,
        maxFieldBytes: hdrMaxFieldBytes,
        columnTypes: new Array(headerRow.length).fill('string'),
        binaryCols: new Array(headerRow.length).fill(false)
      };
    }
  }

  const parsed = parseRowsInSlice(bytes, delimByte, firstDataByteOffset, pageSize, isEof);
  const rows = parsed.rows;
  let colCount = headerRow.length;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].length > colCount) colCount = rows[i].length;
  }
  if (!resolvedHasHeader) {
    headerRow = new Array(colCount).fill('');
  }

  const bytesUsed = Math.max(0, parsed.nextOffset - firstDataByteOffset);
  const avgRowBytes = rows.length > 0 && bytesUsed > 0 ? Math.max(4, bytesUsed / rows.length) : 80;
  const columnTypes = inferColumnTypes(rows, colCount);
  const binaryCols = inferBinaryBoolCols(rows, colCount);

  return {
    hasHeader: resolvedHasHeader,
    delimiter: resolvedDelim,
    delimByte,
    hasBom: bomOffset === 3,
    bomOffset,
    headerRow,
    firstDataByteOffset,
    rows,
    rowOffsets: parsed.rowOffsets,
    nextPageByteOffset: parsed.nextOffset,
    avgRowBytes,
    colCount,
    maxRawCols: Math.max(hdrRawCols, parsed.maxRawCols || colCount),
    truncatedFields: hdrTruncated + (parsed.truncatedFields || 0),
    maxFieldBytes: Math.max(hdrMaxFieldBytes, parsed.maxFieldBytes || 0),
    columnTypes,
    binaryCols
  };
}

// ============================================================================
// Zero-Copy Byte Comparison & Filter Matching
// ============================================================================

function toLowerAscii(b) {
  return b >= 65 && b <= 90 ? b + 32 : b;
}

export function isAsciiSlice(bytes, start, end) {
  for (let i = start; i < end; i++) {
    if (bytes[i] >= 128) return false;
  }
  return true;
}

function isCleanAsciiSlice(bytes, start, end) {
  if (end - start > MAX_CSV_FIELD_BYTES) return false;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    if (b >= 128 || (b < 32 && b !== 9) || b === 127) return false;
  }
  return true;
}

function isCleanUnquotedBytes(bytes, start, end) {
  if (end - start > MAX_CSV_FIELD_BYTES) return false;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    if (b < 0x80) {
      if ((b < 32 && b !== 9) || b === 127) return false;
      continue;
    }
    if (b === 0xe2) return false;
    if (b >= 0xc2 && b <= 0xdf) {
      if (i + 1 >= end) return false;
      const b1 = bytes[++i];
      if ((b1 & 0xc0) !== 0x80) return false;
    } else if (b >= 0xe0 && b <= 0xef) {
      if (i + 2 >= end) return false;
      const b1 = bytes[++i];
      const b2 = bytes[++i];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b === 0xe0 && b1 < 0xa0) return false;
      if (b === 0xed && b1 > 0x9f) return false;
    } else if (b >= 0xf0 && b <= 0xf4) {
      if (i + 3 >= end) return false;
      const b1 = bytes[++i];
      const b2 = bytes[++i];
      const b3 = bytes[++i];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b === 0xf0 && b1 < 0x90) return false;
      if (b === 0xf4 && b1 > 0x8f) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Fast ASCII case-insensitive substring test on raw byte slice without string allocation.
 * Caller passes pre-lowercased ASCII needle `Uint8Array` (or non-ASCII fallback via `needleStr`).
 */
export function containsBytesCI(bytes, start, end, needleLowerBytes, needleLowerStr, isQuoted = false) {
  const nLen = needleLowerBytes.length;
  if (nLen === 0) return true;
  if (!isQuoted && isCleanAsciiSlice(bytes, start, end)) {
    if (end - start < nLen) return false;
    const first = needleLowerBytes[0];
    const limit = end - nLen;
    outer: for (let i = start; i <= limit; i++) {
      if (toLowerAscii(bytes[i]) !== first) continue;
      for (let j = 1; j < nLen; j++) {
        if (toLowerAscii(bytes[i + j]) !== needleLowerBytes[j]) continue outer;
      }
      return true;
    }
    return false;
  }
  const str = decodeField(bytes, start, end, isQuoted).toLowerCase();
  return str.includes(needleLowerStr);
}

export function containsBytesCS(bytes, start, end, needleBytes, needleStr, isQuoted = false) {
  const nLen = needleBytes.length;
  if (nLen === 0) return true;
  if (!isQuoted && isCleanUnquotedBytes(bytes, start, end)) {
    if (end - start < nLen) return false;
    const first = needleBytes[0];
    const limit = end - nLen;
    outer: for (let i = start; i <= limit; i++) {
      if (bytes[i] !== first) continue;
      for (let j = 1; j < nLen; j++) {
        if (bytes[i + j] !== needleBytes[j]) continue outer;
      }
      return true;
    }
    return false;
  }
  return decodeField(bytes, start, end, isQuoted).includes(needleStr);
}

export function equalsBytesCI(bytes, start, end, targetLowerBytes, targetLowerStr, isQuoted = false) {
  const tLen = targetLowerBytes.length;
  if (!isQuoted && isCleanAsciiSlice(bytes, start, end)) {
    if (end - start !== tLen) return false;
    for (let i = 0; i < tLen; i++) {
      if (toLowerAscii(bytes[start + i]) !== targetLowerBytes[i]) return false;
    }
    return true;
  }
  return decodeField(bytes, start, end, isQuoted).toLowerCase() === targetLowerStr;
}

export function equalsBytesCS(bytes, start, end, targetBytes, targetStr, isQuoted = false) {
  const tLen = targetBytes.length;
  if (!isQuoted && isCleanUnquotedBytes(bytes, start, end)) {
    if (end - start !== tLen) return false;
    for (let i = 0; i < tLen; i++) {
      if (bytes[start + i] !== targetBytes[i]) return false;
    }
    return true;
  }
  return decodeField(bytes, start, end, isQuoted) === targetStr;
}

export function hasMoreThan15Digits(raw) {
  if (raw == null) return false;
  const s = typeof raw === 'string' ? raw : String(raw);
  if (s.length <= 15) return false;
  let digits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      digits++;
      if (digits > 15) return true;
    }
  }
  return false;
}

const GROUPED_SORT_NUM_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/;
const UNSIGNED_SORT_NUM_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseExactDecimalParts(raw) {
  if (raw == null) return null;
  let s = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (s.length === 0) return null;

  let isNeg = false;
  let hasDollar = false;
  let idx = 0;
  if (s[idx] === '$') {
    hasDollar = true;
    idx++;
    while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx++;
  }
  if (idx < s.length && (s[idx] === '+' || s[idx] === '-')) {
    if (s[idx] === '-') isNeg = true;
    idx++;
    let sp = idx;
    while (sp < s.length && (s[sp] === ' ' || s[sp] === '\t')) sp++;
    if (hasDollar || (sp < s.length && s[sp] === '$')) idx = sp;
  }
  if (!hasDollar && idx < s.length && s[idx] === '$') {
    hasDollar = true;
    idx++;
    while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx++;
  }
  if (idx > 0) s = s.slice(idx);
  if (s.length === 0) return null;

  // Strip thousands commas if present (strict 3-digit grouping on integer part; no scientific notation with commas).
  if (s.indexOf(',') !== -1) {
    if (!GROUPED_SORT_NUM_RE.test(s)) return null;
    s = s.replace(/,/g, '');
  } else if (!UNSIGNED_SORT_NUM_RE.test(s)) {
    return null;
  }

  // Enforce finiteness validity for scientific notation (reject e.g. '1e309' overflow to Infinity),
  // while permitting arbitrary-length pure decimal strings (e.g. 310-digit integers).
  const eIdx = s.indexOf('e') !== -1 ? s.indexOf('e') : s.indexOf('E');
  const numVal = Number(s);
  if (!Number.isFinite(numVal) && eIdx !== -1) return null;

  const mantissa = eIdx !== -1 ? s.slice(0, eIdx) : s;
  const dotIdx = mantissa.indexOf('.');
  const rawIntLen = dotIdx === -1 ? mantissa.length : dotIdx;
  const rawDigits = dotIdx === -1 ? mantissa : (mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1));

  let firstNZ = 0;
  while (firstNZ < rawDigits.length && rawDigits.charCodeAt(firstNZ) === 48) firstNZ++;
  if (firstNZ >= rawDigits.length) {
    return { sign: 0, sigDigits: '', exp: 0n };
  }
  let expShift = 0n;
  if (eIdx !== -1) {
    const expStr = s.slice(eIdx + 1);
    const expSign = (expStr[0] === '+' || expStr[0] === '-') ? expStr[0] : '';
    const expBody = (expSign ? expStr.slice(1) : expStr).replace(/^0+/, '') || '0';
    if (expBody.length > 1000) return null;
    try {
      expShift = BigInt(expSign + expBody);
    } catch {
      return null;
    }
  }
  let lastNZ = rawDigits.length - 1;
  while (lastNZ > firstNZ && rawDigits.charCodeAt(lastNZ) === 48) lastNZ--;

  const sigDigits = (firstNZ === 0 && lastNZ === rawDigits.length - 1)
    ? rawDigits
    : rawDigits.slice(firstNZ, lastNZ + 1);
  const exp = BigInt(rawIntLen - firstNZ) + expShift;
  return { sign: isNeg ? -1 : 1, sigDigits, exp };
}

/**
 * Arbitrary-precision decimal comparator (preserves full precision well beyond IEEE-754's 15-digit limit).
 * Returns -1, 0, 1, or NaN if either input is not a valid number.
 */
export function compareExactDecimalStrings(aRaw, bRaw) {
  const pa = parseExactDecimalParts(aRaw);
  const pb = parseExactDecimalParts(bRaw);
  if (pa && pb) {
    if (pa.sign !== pb.sign) return pa.sign < pb.sign ? -1 : 1;
    if (pa.sign === 0) return 0;

    let magCmp = 0;
    if (pa.exp !== pb.exp) {
      magCmp = pa.exp < pb.exp ? -1 : 1;
    } else if (pa.sigDigits !== pb.sigDigits) {
      magCmp = pa.sigDigits < pb.sigDigits ? -1 : 1;
    }
    return magCmp === 0 ? 0 : magCmp * pa.sign;
  }

  const na = parseNumericValue(aRaw);
  const nb = parseNumericValue(bRaw);
  if (Number.isNaN(na) || Number.isNaN(nb)) return NaN;
  return na === nb ? 0 : (na < nb ? -1 : 1);
}

const BOOL_TRUE_SET = new Set([
  'true', 't', 'yes', 'y', '1',
  '係', '堅', '實', '陽', '陽性', '真性'
]);
const BOOL_FALSE_SET = new Set([
  'false', 'f', 'no', 'n', '0',
  '唔係', '流', '偽', '虛', '陰', '陰性', '假性'
]);

export function parseBooleanSortRank(raw) {
  if (raw == null) return -1;
  const s = String(raw).trim().toLowerCase();
  if (!s) return -1;
  if (BOOL_FALSE_SET.has(s)) return 0;
  if (BOOL_TRUE_SET.has(s)) return 1;
  return -1;
}

function matchSingleFilterClause(str, op, s1, s2, caseSensitive, colType) {
  if (!op || op === 'none') return true;
  if (op === 'empty') return str.trim().length === 0;
  if (op === 'notEmpty') return str.trim().length > 0;

  if (op === 'contains') {
    return caseSensitive ? str.includes(s1) : str.toLowerCase().includes(s1.toLowerCase());
  }
  if (op === 'notContains') {
    return caseSensitive ? !str.includes(s1) : !str.toLowerCase().includes(s1.toLowerCase());
  }
  if (op === 'starts') {
    return caseSensitive ? str.startsWith(s1) : str.toLowerCase().startsWith(s1.toLowerCase());
  }
  if (op === 'ends') {
    return caseSensitive ? str.endsWith(s1) : str.toLowerCase().endsWith(s1.toLowerCase());
  }
  if (op === 'eq') {
    if (colType === 'number') {
      const cmp = compareExactDecimalStrings(str, s1);
      if (!Number.isNaN(cmp)) return cmp === 0;
    } else if (colType === 'date') {
      const a = parseDateValue(str);
      const b = parseDateValue(s1);
      if (!Number.isNaN(a) && !Number.isNaN(b)) return a === b;
    } else if (colType === 'boolean') {
      const ra = parseBooleanSortRank(str);
      const rb = parseBooleanSortRank(s1);
      if (ra >= 0 && rb >= 0) return ra === rb;
    }
    return caseSensitive ? str === s1 : str.toLowerCase() === s1.toLowerCase();
  }
  if (op === 'neq') {
    if (colType === 'number') {
      const cmp = compareExactDecimalStrings(str, s1);
      if (!Number.isNaN(cmp)) return cmp !== 0;
    } else if (colType === 'date') {
      const a = parseDateValue(str);
      const b = parseDateValue(s1);
      if (!Number.isNaN(a) && !Number.isNaN(b)) return a !== b;
    } else if (colType === 'boolean') {
      const ra = parseBooleanSortRank(str);
      const rb = parseBooleanSortRank(s1);
      if (ra >= 0 && rb >= 0) return ra !== rb;
    }
    return caseSensitive ? str !== s1 : str.toLowerCase() !== s1.toLowerCase();
  }

  // Range / relational comparisons: exact numeric > date > lexicographic fallback
  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte' || op === 'between') {
    if (str.trim().length === 0) return false;
    const isNum = colType === 'number' || (!Number.isNaN(parseNumericValue(s1)) && !Number.isNaN(parseNumericValue(str)));
    if (isNum) {
      const cmp1 = compareExactDecimalStrings(str, s1);
      if (Number.isNaN(cmp1)) return false;
      if (op === 'gt') return cmp1 > 0;
      if (op === 'gte') return cmp1 >= 0;
      if (op === 'lt') return cmp1 < 0;
      if (op === 'lte') return cmp1 <= 0;
      const cmpB2 = compareExactDecimalStrings(s1, s2);
      if (Number.isNaN(cmpB2)) return false;
      const loStr = cmpB2 <= 0 ? s1 : s2;
      const hiStr = cmpB2 <= 0 ? s2 : s1;
      const cmpLo = compareExactDecimalStrings(str, loStr);
      const cmpHi = compareExactDecimalStrings(str, hiStr);
      return !Number.isNaN(cmpLo) && !Number.isNaN(cmpHi) && cmpLo >= 0 && cmpHi <= 0;
    }
    const isDate = colType === 'date' || (!Number.isNaN(parseDateValue(s1)) && !Number.isNaN(parseDateValue(str)));
    if (isDate) {
      const a = parseDateValue(str);
      const b = parseDateValue(s1);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      if (op === 'gt') return a > b;
      if (op === 'gte') return a >= b;
      if (op === 'lt') return a < b;
      if (op === 'lte') return a <= b;
      const c = parseDateValue(s2);
      if (Number.isNaN(c)) return false;
      const lo = Math.min(b, c);
      const hi = Math.max(b, c);
      return a >= lo && a <= hi;
    }
    const cmpA = caseSensitive ? str : str.toLowerCase();
    const cmpB = caseSensitive ? s1 : s1.toLowerCase();
    if (op === 'gt') return cmpA > cmpB;
    if (op === 'gte') return cmpA >= cmpB;
    if (op === 'lt') return cmpA < cmpB;
    if (op === 'lte') return cmpA <= cmpB;
    const cmpC = caseSensitive ? s2 : s2.toLowerCase();
    const lo = cmpB <= cmpC ? cmpB : cmpC;
    const hi = cmpB <= cmpC ? cmpC : cmpB;
    return cmpA >= lo && cmpA <= hi;
  }

  return true;
}

function parseInlineTermOperator(term, fallbackOp) {
  const t = term.trim();
  const prefixes = [
    ['>=', 'gte'],
    ['<=', 'lte'],
    ['!=', 'neq'],
    ['<>', 'neq'],
    ['>', 'gt'],
    ['<', 'lt'],
    ['=', 'eq'],
  ];
  for (let i = 0; i < prefixes.length; i++) {
    const [pfx, op] = prefixes[i];
    if (t.startsWith(pfx)) {
      const rest = t.slice(pfx.length).trim();
      if (rest.length > 0) return { op, value: rest };
    }
  }
  return { op: fallbackOp, value: t };
}

function matchSingleConditionObject(str, cond, defaultCaseSensitive, colType) {
  if (!cond) return true;
  const op = cond.op || cond.operator || cond.type;
  if (!op || op === 'none') return true;
  if (op === 'empty') return str.trim().length === 0;
  if (op === 'notEmpty') return str.trim().length > 0;

  const caseSensitive = cond.caseSensitive !== undefined ? Boolean(cond.caseSensitive) : defaultCaseSensitive;
  const v1 = cond.value !== undefined ? cond.value : cond.min;
  const v2 = cond.value2 !== undefined ? cond.value2 : cond.max;
  const s1 = v1 == null ? '' : String(v1);
  const s2 = v2 == null ? '' : String(v2);

  // Inline explicit uppercase " AND " / " OR " expressions (e.g. "Apple OR Banana", ">100 AND <500").
  // Lowercase "and"/"or" (e.g. "Salt and Pepper") is never split.
  if (op !== 'between' && /\s+(?:AND|OR)\s+/.test(s1)) {
    const orBranches = s1.split(/(?:^|(?<=\s))OR(?=\s|$)/);
    let anyTerm = false;
    for (let bi = 0; bi < orBranches.length; bi++) {
      const andTerms = orBranches[bi].split(/(?:^|(?<=\s))AND(?=\s|$)/);
      let branchMatch = true;
      let hasTerm = false;
      for (let ti = 0; ti < andTerms.length; ti++) {
        if (andTerms[ti].trim().length === 0) continue;
        hasTerm = true;
        anyTerm = true;
        const parsed = parseInlineTermOperator(andTerms[ti], op);
        if (!matchSingleFilterClause(str, parsed.op, parsed.value, '', caseSensitive, colType)) {
          branchMatch = false;
          break;
        }
      }
      if (hasTerm && branchMatch) return true;
    }
    return anyTerm ? false : true;
  }

  return matchSingleFilterClause(str, op, s1, s2, caseSensitive, colType);
}

export function matchFilterCondition(rawValue, cond, colType = 'string') {
  if (!cond) return true;
  const str = rawValue == null ? '' : String(rawValue);

  if (Array.isArray(cond.clauses)) {
    const active = [];
    for (let i = 0; i < cond.clauses.length; i++) {
      const c = cond.clauses[i];
      const op = c && (c.op || c.operator || c.type);
      if (!op || op === 'none') continue;
      if (op !== 'empty' && op !== 'notEmpty') {
        const v1 = c.value !== undefined ? c.value : c.min;
        if (v1 == null || String(v1) === '') continue;
      }
      active.push(c);
    }
    if (active.length === 0) return true;

    const defaultCase = Boolean(cond.caseSensitive);
    const defaultLogic = String(cond.logic || 'AND').toUpperCase();

    // Standard boolean precedence: AND binds tighter than OR.
    // Split into OR-groups; return true if ANY OR-group has ALL clauses true.
    let groupMatched = matchSingleConditionObject(str, active[0], defaultCase, colType);
    for (let i = 1; i < active.length; i++) {
      const clause = active[i];
      const join = String(clause.join || defaultLogic).toUpperCase();
      if (join === 'OR') {
        if (groupMatched) return true;
        groupMatched = matchSingleConditionObject(str, clause, defaultCase, colType);
      } else {
        if (groupMatched) {
          groupMatched = matchSingleConditionObject(str, clause, defaultCase, colType);
        }
      }
    }
    return groupMatched;
  }

  return matchSingleConditionObject(str, cond, Boolean(cond.caseSensitive), colType);
}

export function matchFilterSpec(rawValue, filterSpec, colType = 'string') {
  if (!filterSpec) return true;
  const str = rawValue == null ? '' : String(rawValue);
  const isBlank = str.length === 0;

  if (filterSpec.allowedValues != null) {
    const allowed = filterSpec.allowedValues instanceof Set
      ? filterSpec.allowedValues
      : new Set(filterSpec.allowedValues);
    if (isBlank) {
      const allowBlank = filterSpec.includeBlanks !== undefined
        ? Boolean(filterSpec.includeBlanks)
        : allowed.has('');
      if (!allowBlank) return false;
    } else if (!allowed.has(str)) {
      return false;
    }
  } else if (filterSpec.includeBlanks === false && isBlank) {
    return false;
  }

  if (filterSpec.excludedValues != null) {
    const excluded = filterSpec.excludedValues instanceof Set
      ? filterSpec.excludedValues
      : new Set(filterSpec.excludedValues);
    if (isBlank) {
      if (filterSpec.includeBlanks === undefined && excluded.has('')) return false;
    } else if (excluded.has(str)) {
      return false;
    }
  }

  if (filterSpec.condition) {
    return matchFilterCondition(str, filterSpec.condition, colType);
  }
  return true;
}

// ============================================================================
// Natural Case-Insensitive Comparator (fast, zero-Intl overhead)
// ============================================================================

export function compareNaturalCI(a, b) {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  let ia = 0;
  let ib = 0;

  while (ia < al && ib < bl) {
    const ca = a.charCodeAt(ia);
    const cb = b.charCodeAt(ib);
    const aIsDigit = ca >= 48 && ca <= 57;
    const bIsDigit = cb >= 48 && cb <= 57;

    if (aIsDigit && bIsDigit) {
      let ja = ia;
      while (ja < al && a.charCodeAt(ja) === 48) ja++;
      let jb = ib;
      while (jb < bl && b.charCodeAt(jb) === 48) jb++;

      let ka = ja;
      while (ka < al) {
        const d = a.charCodeAt(ka);
        if (d < 48 || d > 57) break;
        ka++;
      }
      let kb = jb;
      while (kb < bl) {
        const d = b.charCodeAt(kb);
        if (d < 48 || d > 57) break;
        kb++;
      }

      const lenA = ka - ja;
      const lenB = kb - jb;
      if (lenA !== lenB) return lenA - lenB;

      for (let p = 0; p < lenA; p++) {
        const diff = a.charCodeAt(ja + p) - b.charCodeAt(jb + p);
        if (diff !== 0) return diff;
      }
      // Equal numeric value; prefer fewer leading zeros deterministically if raw runs differ.
      const runA = ka - ia;
      const runB = kb - ib;
      if (runA !== runB) return runA - runB;
      ia = ka;
      ib = kb;
      continue;
    }

    const la = ca >= 65 && ca <= 90 ? ca + 32 : ca;
    const lb = cb >= 65 && cb <= 90 ? cb + 32 : cb;
    if (la !== lb) return la - lb;
    ia++;
    ib++;
  }

  if (al !== bl) return al - bl;
  // Deterministic case-sensitive tie-break
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseSortableNumber(val) {
  const direct = parseNumericValue(val);
  if (!Number.isNaN(direct)) return direct;
  if (val == null) return NaN;
  let s = String(val).trim();
  if (s.length === 0 || (s.indexOf('$') === -1 && s.indexOf(',') === -1)) return NaN;
  let neg = false;
  let hasDollar = false;
  let idx = 0;
  if (s[idx] === '$') {
    hasDollar = true;
    idx++;
    while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx++;
  }
  if (idx < s.length && (s[idx] === '+' || s[idx] === '-')) {
    if (s[idx] === '-') neg = true;
    idx++;
    let ws = idx;
    while (ws < s.length && (s[ws] === ' ' || s[ws] === '\t')) ws++;
    if (hasDollar || (ws < s.length && s[ws] === '$')) idx = ws;
  }
  if (!hasDollar && idx < s.length && s[idx] === '$') {
    hasDollar = true;
    idx++;
    while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx++;
  }
  if (idx > 0) s = s.slice(idx);
  if (s.length === 0) return NaN;
  if (s.indexOf(',') !== -1) {
    if (!GROUPED_SORT_NUM_RE.test(s)) return NaN;
    s = s.replace(/,/g, '');
  } else if (hasDollar) {
    if (!UNSIGNED_SORT_NUM_RE.test(s)) return NaN;
  } else {
    return NaN;
  }
  if (hasOversizedNonZeroExponent(s)) return NaN;
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return neg ? (n === 0 ? 0 : -n) : n;
}

/**
 * Counts Unicode code points (surrogate-pair aware, zero heap allocation).
 */
export function unicodeCodePointLength(str) {
  if (!str) return 0;
  const s = typeof str === 'string' ? str : String(str);
  const n = s.length;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
      const c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/**
 * Compares two cell strings with empty values ALWAYS sorted last regardless of direction.
 */
export function compareSortValues(a, b, colType = 'string', dir = 'asc') {
  if (colType === 'length') {
    const sa = a == null ? '' : String(a);
    const sb = b == null ? '' : String(b);
    const aEmpty = sa.length === 0;
    const bEmpty = sb.length === 0;
    if (aEmpty && bEmpty) return 0;
    if (aEmpty) return 1;
    if (bEmpty) return -1;
    const mult = dir === 'desc' ? -1 : 1;
    const la = unicodeCodePointLength(sa);
    const lb = unicodeCodePointLength(sb);
    return la === lb ? 0 : (la < lb ? -1 : 1) * mult;
  }

  const aEmpty = a == null || a === '' || (typeof a === 'string' && a.trim().length === 0);
  const bEmpty = b == null || b === '' || (typeof b === 'string' && b.trim().length === 0);
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  const mult = dir === 'desc' ? -1 : 1;

  if (colType === 'number') {
    const exactCmp = compareExactDecimalStrings(a, b);
    if (!Number.isNaN(exactCmp)) {
      return exactCmp === 0 ? 0 : exactCmp * mult;
    }
    const na = parseSortableNumber(a);
    const nb = parseSortableNumber(b);
    const aIsNum = !Number.isNaN(na) || parseExactDecimalParts(a) !== null;
    const bIsNum = !Number.isNaN(nb) || parseExactDecimalParts(b) !== null;
    if (aIsNum && bIsNum && !Number.isNaN(na) && !Number.isNaN(nb)) {
      return na === nb ? 0 : (na < nb ? -1 : 1) * mult;
    }
    if (!aIsNum && bIsNum) return 1;
    if (aIsNum && !bIsNum) return -1;
    return compareNaturalCI(String(a), String(b)) * mult;
  }

  if (colType === 'date') {
    const da = parseDateValue(a);
    const db = parseDateValue(b);
    const aNaN = Number.isNaN(da);
    const bNaN = Number.isNaN(db);
    if (!aNaN && !bNaN) {
      return da === db ? 0 : (da < db ? -1 : 1) * mult;
    }
    if (aNaN && !bNaN) return 1;
    if (!aNaN && bNaN) return -1;
    return compareNaturalCI(String(a), String(b)) * mult;
  }

  if (colType === 'boolean') {
    const ra = parseBooleanSortRank(a);
    const rb = parseBooleanSortRank(b);
    if (ra >= 0 && rb >= 0) {
      if (ra !== rb) return (ra < rb ? -1 : 1) * mult;
      return compareNaturalCI(String(a), String(b)) * mult;
    }
    if (ra < 0 && rb >= 0) return 1;
    if (ra >= 0 && rb < 0) return -1;
    return compareNaturalCI(String(a), String(b)) * mult;
  }

  return compareNaturalCI(String(a), String(b)) * mult;
}

// ============================================================================
// CSV Serialization (Streaming Export)
// ============================================================================

export function escapeCsvField(value, delimiter = ',') {
  const str = value == null ? '' : flattenCellLineBreaks(String(value));
  if (
    str.indexOf(delimiter) !== -1 ||
    str.indexOf('"') !== -1 ||
    str.indexOf('\t') !== -1
  ) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export function serializeCsvRow(values, delimiter = ',') {
  let out = '';
  for (let i = 0; i < values.length; i++) {
    if (i > 0) out += delimiter;
    out += escapeCsvField(values[i], delimiter);
  }
  return out;
}

/**
 * Serializes a 2D row matrix into modern LF-delimited RFC 4180 CSV:
 * - Uniform field count across all lines (Rule 3 & Rule 4)
 * - No trailing comma after the final field (Rule 4)
 * - Modern LF (\n) line breaks only (legacy CRLF accepted on input, never emitted)
 */
export function serializeRfc4180Csv(rows, delimiter = ',', { trailingLf = false, trailingCrlf = false } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  let colCount = 0;
  for (let r = 0; r < rows.length; r++) {
    const len = Array.isArray(rows[r]) ? rows[r].length : 0;
    if (len > colCount) colCount = len;
  }
  if (colCount === 0) return '';
  const lines = new Array(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const src = Array.isArray(rows[r]) ? rows[r] : [];
    let line = '';
    for (let c = 0; c < colCount; c++) {
      if (c > 0) line += delimiter;
      line += escapeCsvField(c < src.length ? src[c] : '', delimiter);
    }
    lines[r] = line;
  }
  if (colCount === 1 && !(trailingLf || trailingCrlf) && lines[lines.length - 1] === '') {
    lines[lines.length - 1] = '""';
  }
  const joined = lines.join('\n');
  return (trailingLf || trailingCrlf) ? joined + '\n' : joined;
}

// ============================================================================
// Safe Recursive-Descent Formula Evaluator (NO eval / NO new Function)
// ============================================================================

export function colLettersToIndex(letters) {
  const s = letters.toUpperCase();
  let col = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    col = col * 26 + (code - 64);
  }
  return col - 1;
}

export function indexToColLetters(colIndex) {
  let n = colIndex + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseCellRef(token) {
  const m = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)$/.exec(token);
  if (!m) return null;
  const col = colLettersToIndex(m[1]);
  let row;
  if (m[2].length >= 16) {
    const bigRow = BigInt(m[2]) - 1n;
    if (bigRow < 0n || bigRow > 9007199254740991n) return null;
    row = Number(bigRow);
  } else {
    row = parseInt(m[2], 10) - 1; // 1-based Excel row -> 0-based data row
  }
  if (col < 0 || col >= MAX_CSV_COLUMNS || row < 0 || !Number.isSafeInteger(row)) return null;
  return { row, col };
}

export const FORMULA_OPERATORS_HINT = '+  -  *  /  ^  ( )  A1:B10';

export const FORMULA_FUNCTIONS = [
  { name: 'SUM', signature: 'SUM(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Sum numbers or cell ranges (exact >15-digit integers)' },
  { name: 'AVERAGE', signature: 'AVERAGE(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Arithmetic mean of numeric values' },
  { name: 'AVG', signature: 'AVG(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Shorthand alias for AVERAGE' },
  { name: 'MIN', signature: 'MIN(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Smallest numeric value in range' },
  { name: 'MAX', signature: 'MAX(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Largest numeric value in range' },
  { name: 'COUNT', signature: 'COUNT(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Count cells containing numbers' },
  { name: 'COUNTA', signature: 'COUNTA(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Count non-empty cells' },
  { name: 'MEDIAN', signature: 'MEDIAN(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Middle value of numeric values' },
  { name: 'STDEV', signature: 'STDEV(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Sample standard deviation (n - 1)' },
  { name: 'STD', signature: 'STD(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Shorthand alias for STDEV' },
  { name: 'VAR', signature: 'VAR(value1, [value2, ...])', argsHint: 'value1, [value2, ...]', desc: 'Sample variance (n - 1)' },
  { name: 'ROUND', signature: 'ROUND(number, [digits])', argsHint: 'number, [digits]', desc: 'Round number to specified decimal places' },
  { name: 'ABS', signature: 'ABS(number)', argsHint: 'number', desc: 'Absolute value of a number' },
  { name: 'SQRT', signature: 'SQRT(number)', argsHint: 'number', desc: 'Non-negative square root' },
  { name: 'POW', signature: 'POW(base, exponent)', argsHint: 'base, exponent', desc: 'Raise base to exponent power' },
  { name: 'MOD', signature: 'MOD(number, divisor)', argsHint: 'number, divisor', desc: 'Remainder after division' },
  { name: 'FLOOR', signature: 'FLOOR(number)', argsHint: 'number', desc: 'Round down toward negative infinity' },
  { name: 'CEIL', signature: 'CEIL(number)', argsHint: 'number', desc: 'Round up toward positive infinity' },
  { name: 'CEILING', signature: 'CEILING(number)', argsHint: 'number', desc: 'Smallest integer ≥ x (alias of CEIL)' },
];

const AGGREGATE_FUNCTIONS = new Set([
  'SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'MEDIAN', 'VAR', 'STDEV', 'STD'
]);

const FORMULA_ERROR_LITERALS = [
  '#DIV/0!',
  '#VALUE!',
  '#CYCLE!',
  '#ERROR!',
  '#LIMIT!',
  '#NAME?',
  '#REF!',
  '#NUM!',
  '#N/A',
];
function matchFormulaErrorPrefix(src, pos) {
  const slice = src.slice(pos, pos + 8).toUpperCase();
  for (let k = 0; k < FORMULA_ERROR_LITERALS.length; k++) {
    const lit = FORMULA_ERROR_LITERALS[k];
    if (slice.startsWith(lit)) return lit;
  }
  return null;
}
function normalizeFormulaErrorCell(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toUpperCase();
  if (!t.startsWith('#')) return null;
  return FORMULA_ERROR_LITERALS.includes(t) ? t : null;
}

function tokenizeFormula(src) {
  const tokens = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i;
      while (i < len && ((src[i] >= '0' && src[i] <= '9') || src[i] === '.')) i++;
      if (i < len && (src[i] === 'e' || src[i] === 'E')) {
        i++;
        if (i < len && (src[i] === '+' || src[i] === '-')) i++;
        while (i < len && src[i] >= '0' && src[i] <= '9') i++;
      }
      const rawText = src.slice(start, i);
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawText)) {
        throw new Error('#ERROR!');
      }
      const val = parseFloat(rawText);
      if (!Number.isFinite(val) && !(hasMoreThan15Digits(rawText) && PURE_SCALED_DEC_RE.test(rawText))) {
        throw new Error('#ERROR!');
      }
      tokens.push({ type: 'NUM', value: val, rawText });
      continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '$') {
      const start = i;
      while (
        i < len &&
        ((src[i] >= 'A' && src[i] <= 'Z') ||
          (src[i] >= 'a' && src[i] <= 'z') ||
          (src[i] >= '0' && src[i] <= '9') ||
          src[i] === '$' ||
          src[i] === '_')
      ) {
        i++;
      }
      tokens.push({ type: 'IDENT', value: src.slice(start, i) });
      continue;
    }
    if (ch === '#') {
      const errLit = matchFormulaErrorPrefix(src, i);
      if (errLit) {
        tokens.push({ type: 'ERR', value: errLit });
        i += errLit.length;
        continue;
      }
    }
    if (
      ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' ||
      ch === '(' || ch === ')' || ch === ':' || ch === ','
    ) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    throw new Error('#ERROR!');
  }
  tokens.push({ type: 'EOF', value: '' });
  return tokens;
}

const MAX_RANGE_CELLS = 50000;
const MAX_FORMULA_DEPTH = 64;
const PURE_SIGNED_INT_RE = /^[+-]?\d+$/;
const PURE_SCALED_DEC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const PURE_SCALED_OR_SCI_DEC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function unwrapFormulaNum(v) {
  return (v !== null && typeof v === 'object') ? v.num : v;
}

function unwrapFormulaRaw(v) {
  if (v !== null && typeof v === 'object' && typeof v.exactStr === 'string') {
    return v.exactStr;
  }
  return String(v);
}

function makeExactVal(exactStr, num) {
  return { exactStr, num };
}

function tryParseExactScaled(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  let signPrefix = '';
  if (s[0] === '-' || s[0] === '+') {
    signPrefix = s[0] === '-' ? '-' : '';
    s = s.slice(1).trim();
  }
  if (s[0] === '$') {
    s = s.slice(1).trim();
    if (!signPrefix && (s[0] === '-' || s[0] === '+')) {
      signPrefix = s[0] === '-' ? '-' : '';
      s = s.slice(1).trim();
    }
  }
  if (!s) return null;
  if (s.indexOf(',') !== -1) {
    if (!/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(s)) return null;
    s = s.replace(/,/g, '');
  }
  s = signPrefix + s;
  if (!PURE_SCALED_DEC_RE.test(s)) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$/.test(s)) return null;
    let neg = false;
    if (s[0] === '-') {
      neg = true;
      s = s.slice(1);
    } else if (s[0] === '+') {
      s = s.slice(1);
    }
    const eIdx = s.search(/[eE]/);
    const mantissa = s.slice(0, eIdx);
    const expPart = s.slice(eIdx + 1);
    const exp = parseInt(expPart, 10);
    if (!Number.isFinite(exp)) return null;
    const dotIdx = mantissa.indexOf('.');
    let intStr;
    let fracStr;
    if (dotIdx === -1) {
      intStr = mantissa;
      fracStr = '';
    } else {
      intStr = mantissa.slice(0, dotIdx);
      fracStr = mantissa.slice(dotIdx + 1);
    }
    let fEnd = fracStr.length;
    while (fEnd > 0 && fracStr.charCodeAt(fEnd - 1) === 48) fEnd--;
    if (fEnd < fracStr.length) fracStr = fracStr.slice(0, fEnd);
    const digits = (intStr || '0') + fracStr;
    if (/^0+$/.test(digits)) return { val: 0n, scale: 0 };
    if (!Number.isFinite(Number(s))) return null;
    const effectiveScale = fracStr.length - exp;
    if (effectiveScale > 100 || (intStr.length + fracStr.length + Math.max(0, -effectiveScale)) > 320) {
      return null;
    }
    try {
      let val = BigInt(digits);
      if (val === 0n) return { val: 0n, scale: 0 };
      if (neg) val = -val;
      if (effectiveScale >= 0) {
        return { val, scale: effectiveScale };
      }
      return { val: val * (10n ** BigInt(-effectiveScale)), scale: 0 };
    } catch {
      return null;
    }
  }
  let neg = false;
  if (s[0] === '-') {
    neg = true;
    s = s.slice(1);
  } else if (s[0] === '+') {
    s = s.slice(1);
  }
  const dotIdx = s.indexOf('.');
  let intStr;
  let fracStr;
  if (dotIdx === -1) {
    intStr = s;
    fracStr = '';
  } else {
    intStr = s.slice(0, dotIdx);
    fracStr = s.slice(dotIdx + 1);
  }
  let fEnd = fracStr.length;
  while (fEnd > 0 && fracStr.charCodeAt(fEnd - 1) === 48) fEnd--;
  if (fEnd < fracStr.length) fracStr = fracStr.slice(0, fEnd);
  const digits = (intStr || '0') + fracStr;
  try {
    let val = BigInt(digits);
    if (neg && val !== 0n) val = -val;
    return { val, scale: fracStr.length };
  } catch {
    return null;
  }
}

function formatExactScaled(val, scale) {
  if (val === 0n) return '0';
  const neg = val < 0n;
  let digits = (neg ? -val : val).toString();
  if (scale <= 0) {
    return neg ? `-${digits}` : digits;
  }
  if (digits.length <= scale) {
    digits = '0'.repeat(scale - digits.length + 1) + digits;
  }
  const split = digits.length - scale;
  const intPart = digits.slice(0, split);
  let fracPart = digits.slice(split);
  let fEnd = fracPart.length;
  while (fEnd > 0 && fracPart.charCodeAt(fEnd - 1) === 48) fEnd--;
  if (fEnd < fracPart.length) fracPart = fracPart.slice(0, fEnd);
  const res = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return neg ? `-${res}` : res;
}

function wrapExactOrNum(str) {
  const num = Number(str);
  return hasMoreThan15Digits(str) ? makeExactVal(str, num) : num;
}

const EXACT_ZERO_STR_RE = /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d+)?$/;

function canonicalizeExactOrNum(rawStr, fallbackNum) {
  const sc = tryParseExactScaled(rawStr);
  if (sc !== null) {
    return wrapExactOrNum(formatExactScaled(sc.val, sc.scale));
  }
  const trimmed = String(rawStr).trim();
  const clean = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  if (EXACT_ZERO_STR_RE.test(clean)) return 0;
  return hasMoreThan15Digits(clean) ? makeExactVal(clean, fallbackNum) : fallbackNum;
}

function operandToExactScaled(v) {
  if (v !== null && typeof v === 'object' && typeof v.exactStr === 'string') {
    return tryParseExactScaled(v.exactStr);
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return tryParseExactScaled(String(v));
  }
  return null;
}

function addOrSubExact(left, right, isSub) {
  const ln = unwrapFormulaNum(left);
  const rn = unwrapFormulaNum(right);
  const lObj = left !== null && typeof left === 'object';
  const rObj = right !== null && typeof right === 'object';
  if (lObj || rObj || (Number.isFinite(ln) && Number.isFinite(rn) && Math.abs(ln) + Math.abs(rn) >= 1e15)) {
    const ls = operandToExactScaled(left);
    const rs = operandToExactScaled(right);
    if (ls !== null && rs !== null) {
      const scale = Math.max(ls.scale, rs.scale);
      const lv = ls.scale < scale ? ls.val * (10n ** BigInt(scale - ls.scale)) : ls.val;
      const rv = rs.scale < scale ? rs.val * (10n ** BigInt(scale - rs.scale)) : rs.val;
      const res = isSub ? (lv - rv) : (lv + rv);
      return wrapExactOrNum(formatExactScaled(res, scale));
    }
  }
  return isSub ? ln - rn : ln + rn;
}

function mulOrDivExact(left, right, isDiv) {
  const ln = unwrapFormulaNum(left);
  const rn = unwrapFormulaNum(right);
  const lObj = left !== null && typeof left === 'object';
  const rObj = right !== null && typeof right === 'object';
  if (lObj || rObj || (!isDiv && Number.isFinite(ln) && Number.isFinite(rn) && Math.abs(ln * rn) >= 1e15)) {
    const ls = operandToExactScaled(left);
    const rs = operandToExactScaled(right);
    if (ls !== null && rs !== null) {
      if (!isDiv) {
        const res = ls.val * rs.val;
        const scale = ls.scale + rs.scale;
        return wrapExactOrNum(formatExactScaled(res, scale));
      }
      if (rs.val === 0n) throw new Error('#DIV/0!');
      const numBase = ls.val * (10n ** BigInt(rs.scale));
      const denBase = rs.val * (10n ** BigInt(ls.scale));
      if (numBase % denBase === 0n) {
        return wrapExactOrNum(formatExactScaled(numBase / denBase, 0));
      }
      if (numBase % rs.val === 0n) {
        return wrapExactOrNum(formatExactScaled(numBase / rs.val, ls.scale));
      }
      const neg = (numBase < 0n) !== (denBase < 0n);
      const absNum = numBase < 0n ? -numBase : numBase;
      if (absNum === 0n) return 0;
      const absDen = denBase < 0n ? -denBase : denBase;
      const magDiff = Math.max(0, absDen.toString().length - absNum.toString().length);
      const targetScale = Math.min(400, 18 + magDiff);
      const scaledNum = absNum * (10n ** BigInt(targetScale));
      let q = scaledNum / absDen;
      const rem = scaledNum % absDen;
      if (rem * 2n >= absDen) q += 1n;
      return wrapExactOrNum(formatExactScaled(neg ? -q : q, targetScale));
    }
  }
  if (!isDiv) return ln * rn;
  if (rn === 0) throw new Error('#DIV/0!');
  return ln / rn;
}

function evalExactOrFloatPower(base, expRaw) {
  const exp = unwrapFormulaNum(expRaw);
  if (base !== null && Number.isInteger(exp) && exp >= 0) {
    if (exp === 0) {
      const bNum = unwrapFormulaNum(base);
      if (!Number.isFinite(bNum) && !(typeof base === 'object' && base.exactStr)) throw new Error('#NUM!');
      return 1;
    }
    const sc = operandToExactScaled(base);
    if (sc !== null) {
      if (sc.scale === 0) {
        if (sc.val === 0n) return 0;
        if (sc.val === 1n) return 1;
        if (sc.val === -1n) return (exp % 2 === 0) ? 1 : -1;
      }
      if (exp <= 1024 && sc.scale * exp <= 36) {
        const absVal = sc.val < 0n ? -sc.val : sc.val;
        const bitLen = absVal === 0n ? 1 : absVal.toString(2).length;
        if (bitLen * exp <= 1024) {
          const powVal = sc.val ** BigInt(exp);
          return wrapExactOrNum(formatExactScaled(powVal, sc.scale * exp));
        }
      }
    }
  }
  const res = unwrapFormulaNum(base) ** exp;
  if (!Number.isFinite(res)) throw new Error('#NUM!');
  return res;
}

function formatFormulaResult(val) {
  if (val !== null && typeof val === 'object' && typeof val.exactStr === 'string') {
    if (EXACT_ZERO_STR_RE.test(val.exactStr)) return '0';
    return val.exactStr;
  }
  if (typeof val !== 'number') return String(val);
  if (!Number.isFinite(val)) return '#NUM!';
  if (Object.is(val, -0)) return '0';
  const cleaned = (Number.isInteger(val) || Math.abs(val) >= 1e14)
    ? val
    : parseFloat(val.toPrecision(15));
  return String(cleaned);
}

/**
 * Safely evaluates a spreadsheet formula starting with `=`.
 * Supports: SUM, AVERAGE/AVG, MIN, MAX, COUNT, COUNTA, MEDIAN, STDEV/STD, VAR,
 * ROUND, ABS, SQRT, POW, MOD, FLOOR, CEIL, +, -, *, /, ^, (), cell refs (A1), ranges (A1:B10).
 *
 * `getCellRaw(row, col)` should return the raw cell string (or '⋯' if unloaded).
 */
export function evaluateFormula(formula, getCellRaw, opts = {}) {
  const { maxRangeCells = MAX_RANGE_CELLS, currentKey = null, visited = new Set(), depth = 0, isFormulaCol = null, memo = new Map() } = opts;
  if (typeof formula !== 'string' || !formula.startsWith('=')) return formula;
  if (formula.slice(1).trim().length === 0) return formula;
  if (depth > MAX_FORMULA_DEPTH) return '#CYCLE!';
  if (currentKey != null) {
    if (visited.has(currentKey)) return '#CYCLE!';
    visited.add(currentKey);
  }

  const parseCellValue = (rawStr) => {
    let num = parseNumericValue(rawStr);
    if (
      Number.isNaN(num) &&
      (rawStr.indexOf(',') !== -1 || rawStr.indexOf('$') !== -1 || (hasMoreThan15Digits(rawStr) && PURE_SCALED_DEC_RE.test(rawStr.trim())))
    ) {
      const sc = tryParseExactScaled(rawStr);
      if (sc !== null) {
        const canonical = formatExactScaled(sc.val, sc.scale);
        const parsedNum = Number(canonical);
        if (Number.isFinite(parsedNum) || (hasMoreThan15Digits(canonical) && PURE_SCALED_DEC_RE.test(canonical))) {
          return { raw: canonical, num: parsedNum };
        }
      }
    }
    return { raw: rawStr, num };
  };

  const resolveCell = (row, col) => {
    const key = `${row}:${col}`;
    if (visited.has(key)) throw new Error('#CYCLE!');
    if (memo.has(key)) {
      const cached = memo.get(key);
      if (cached.error != null) throw new Error(cached.error);
      return cached.value;
    }
    const raw = getCellRaw(row, col);
    if (raw === '⋯') {
      throw new Error('⋯');
    }
    if (raw == null || raw === '') {
      return { raw: '', num: NaN };
    }
    if (typeof raw === 'string' && raw.startsWith('=') && raw.slice(1).trim().length > 0 && (!isFormulaCol || isFormulaCol(col))) {
      const evaluated = evaluateFormula(raw, getCellRaw, {
        maxRangeCells,
        currentKey: key,
        visited,
        depth: depth + 1,
        isFormulaCol,
        memo
      });
      if (evaluated === '⋯') {
        throw new Error('⋯');
      }
      if (typeof evaluated === 'string' && evaluated.startsWith('#')) {
        if (evaluated !== '#CYCLE!') {
          memo.set(key, { error: evaluated });
        }
        throw new Error(evaluated);
      }
      const parsed = parseCellValue(String(evaluated));
      memo.set(key, { value: parsed });
      return parsed;
    }
    const rawStr = String(raw);
    const literalErr = normalizeFormulaErrorCell(rawStr);
    if (literalErr) {
      throw new Error(literalErr);
    }
    return parseCellValue(rawStr);
  };

  try {
    const tokens = tokenizeFormula(formula.slice(1));
    let pos = 0;

    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    const collectValues = () => {
      const values = [];
      if (peek().type === ')') return values;
      while (true) {
        const tok = peek();
        if (tok.type === 'IDENT' && tokens[pos + 1] && tokens[pos + 1].type === ':') {
          const startRef = parseCellRef(consume().value);
          consume(); // ':'
          const endTok = consume();
          const endRef = endTok.type === 'IDENT' ? parseCellRef(endTok.value) : null;
          if (!startRef || !endRef) throw new Error('#REF!');
          const r1 = Math.min(startRef.row, endRef.row);
          const r2 = Math.max(startRef.row, endRef.row);
          const c1 = Math.min(startRef.col, endRef.col);
          const c2 = Math.max(startRef.col, endRef.col);
          const totalCells = (r2 - r1 + 1) * (c2 - c1 + 1);
          if (totalCells > maxRangeCells) throw new Error('#LIMIT!');
          for (let r = r1; r <= r2; r++) {
            for (let c = c1; c <= c2; c++) {
              values.push(resolveCell(r, c));
            }
          }
        } else if (
          tok.type === 'IDENT' &&
          tokens[pos + 1] &&
          (tokens[pos + 1].type === ',' || tokens[pos + 1].type === ')')
        ) {
          const ref = parseCellRef(tok.value);
          if (!ref) throw new Error('#NAME?');
          consume();
          values.push(resolveCell(ref.row, ref.col));
        } else {
          const argStartPos = pos;
          const v = parseExpr();
          const argTokCount = pos - argStartPos;
          const isPlainLiteral =
            (argTokCount === 1 && tokens[argStartPos]?.type === 'NUM') ||
            (argTokCount === 2 && (tokens[argStartPos]?.type === '+' || tokens[argStartPos]?.type === '-') && tokens[argStartPos + 1]?.type === 'NUM');
          const fromFloatExpr = typeof v === 'number' && !Number.isInteger(v) && !isPlainLiteral;
          values.push({ raw: unwrapFormulaRaw(v), num: unwrapFormulaNum(v), fromFloatExpr });
        }
        if (peek().type === ',') {
          consume();
          continue;
        }
        break;
      }
      return values;
    };

    const collectScalarArgs = (minArgs, maxArgs) => {
      const args = [];
      if (peek().type !== ')') {
        while (true) {
          args.push(unwrapFormulaNum(parseExpr()));
          if (peek().type === ',') {
            consume();
            continue;
          }
          break;
        }
      }
      if (args.length < minArgs || args.length > maxArgs) throw new Error('#ERROR!');
      for (let i = 0; i < args.length; i++) {
        if (Number.isNaN(args[i])) throw new Error('#VALUE!');
      }
      return args;
    };

    const collectRawArgs = (minArgs, maxArgs) => {
      const args = [];
      if (peek().type !== ')') {
        while (true) {
          args.push(parseExpr());
          if (peek().type === ',') {
            consume();
            continue;
          }
          break;
        }
      }
      if (args.length < minArgs || args.length > maxArgs) throw new Error('#ERROR!');
      for (let i = 0; i < args.length; i++) {
        if (Number.isNaN(unwrapFormulaNum(args[i]))) throw new Error('#VALUE!');
      }
      return args;
    };

    const parsePrimary = () => {
      const tok = peek();
      if (tok.type === 'ERR') {
        consume();
        throw new Error(tok.value);
      }
      if (tok.type === 'NUM') {
        consume();
        if (tok.rawText && hasMoreThan15Digits(tok.rawText) && PURE_SCALED_OR_SCI_DEC_RE.test(tok.rawText)) {
          return canonicalizeExactOrNum(tok.rawText, tok.value);
        }
        return tok.value;
      }
      if (tok.type === '(') {
        consume();
        const v = parseExpr();
        if (peek().type !== ')') throw new Error('#ERROR!');
        consume();
        return v;
      }
      if (tok.type === 'IDENT') {
        const name = consume().value;
        if (peek().type === '(') {
          consume(); // '('
          const fn = name.toUpperCase();

          if (fn === 'ROUND') {
            const rawArgs = collectRawArgs(1, 2);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            const arg = rawArgs[0];
            const digits = rawArgs.length === 2 ? Math.trunc(unwrapFormulaNum(rawArgs[1])) : 0;
            if (arg !== null) {
              const sc = operandToExactScaled(arg);
              if (sc !== null) {
                if (sc.val === 0n) return 0;
                const neg = sc.val < 0n;
                const absVal = neg ? -sc.val : sc.val;
                if (digits >= sc.scale) {
                  return wrapExactOrNum(formatExactScaled(sc.val, sc.scale));
                }
                const intDigits = absVal.toString().length - sc.scale;
                if (digits < 0 && -digits > intDigits) {
                  return 0;
                }
                const drop = sc.scale - digits;
                if (drop > 0 && drop <= 4000) {
                  const div = 10n ** BigInt(drop);
                  let q = absVal / div;
                  const r = absVal % div;
                  if (r * 2n >= div) q += 1n;
                  const signedQ = neg ? -q : q;
                  if (digits >= 0) {
                    return wrapExactOrNum(formatExactScaled(signedQ, digits));
                  }
                  return wrapExactOrNum(formatExactScaled(signedQ * (10n ** BigInt(-digits)), 0));
                }
              }
            }
            const x = unwrapFormulaNum(arg);
            const factor = 10 ** Math.abs(digits);
            if (!Number.isFinite(factor) || factor === 0) return digits >= 0 ? x : 0;
            const sgn = x < 0 ? -1 : 1;
            const ax = Math.abs(x);
            return digits >= 0
              ? (sgn * Math.round(ax * factor)) / factor
              : sgn * Math.round(ax / factor) * factor;
          }
          if (fn === 'ABS') {
            const rawArgs = collectRawArgs(1, 1);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            const arg = rawArgs[0];
            if (arg !== null && typeof arg === 'object' && typeof arg.exactStr === 'string') {
              const sc = operandToExactScaled(arg);
              if (sc !== null) {
                return wrapExactOrNum(formatExactScaled(sc.val < 0n ? -sc.val : sc.val, sc.scale));
              }
              const s = arg.exactStr.trim();
              const absStr = s.startsWith('-') ? s.slice(1) : (s.startsWith('+') ? s.slice(1) : s);
              return canonicalizeExactOrNum(absStr, Math.abs(arg.num));
            }
            return Math.abs(unwrapFormulaNum(arg));
          }
          if (fn === 'SQRT') {
            const args = collectScalarArgs(1, 1);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            if (args[0] < 0) throw new Error('#NUM!');
            return Math.sqrt(args[0]);
          }
          if (fn === 'POW') {
            const rawArgs = collectRawArgs(2, 2);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            return evalExactOrFloatPower(rawArgs[0], rawArgs[1]);
          }
          if (fn === 'MOD') {
            const rawArgs = collectRawArgs(2, 2);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            const a = rawArgs[0];
            const b = rawArgs[1];
            if (a !== null && b !== null) {
              const sa = operandToExactScaled(a);
              const sb = operandToExactScaled(b);
              if (sa !== null && sb !== null) {
                if (sb.val === 0n) throw new Error('#DIV/0!');
                const scale = Math.max(sa.scale, sb.scale);
                const av = sa.scale < scale ? sa.val * (10n ** BigInt(scale - sa.scale)) : sa.val;
                const bv = sb.scale < scale ? sb.val * (10n ** BigInt(scale - sb.scale)) : sb.val;
                let rem = av % bv;
                if (rem !== 0n && (rem < 0n) !== (bv < 0n)) {
                  rem += bv;
                }
                return wrapExactOrNum(formatExactScaled(rem, scale));
              }
            }
            const an = unwrapFormulaNum(a);
            const bn = unwrapFormulaNum(b);
            if (bn === 0) throw new Error('#DIV/0!');
            return an - bn * Math.floor(an / bn);
          }
          if (fn === 'FLOOR') {
            const rawArgs = collectRawArgs(1, 1);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            const arg = rawArgs[0];
            if (arg !== null && typeof arg === 'object') {
              const sc = operandToExactScaled(arg);
              if (sc !== null) {
                if (sc.scale === 0) return wrapExactOrNum(formatExactScaled(sc.val, 0));
                const div = 10n ** BigInt(sc.scale);
                let q = sc.val / div;
                const r = sc.val % div;
                if (r < 0n) q -= 1n;
                return wrapExactOrNum(formatExactScaled(q, 0));
              }
            }
            return Math.floor(unwrapFormulaNum(arg));
          }
          if (fn === 'CEIL' || fn === 'CEILING') {
            const rawArgs = collectRawArgs(1, 1);
            if (peek().type !== ')') throw new Error('#ERROR!');
            consume();
            const arg = rawArgs[0];
            if (arg !== null && typeof arg === 'object') {
              const sc = operandToExactScaled(arg);
              if (sc !== null) {
                if (sc.scale === 0) return wrapExactOrNum(formatExactScaled(sc.val, 0));
                const div = 10n ** BigInt(sc.scale);
                let q = sc.val / div;
                const r = sc.val % div;
                if (r > 0n) q += 1n;
                return wrapExactOrNum(formatExactScaled(q, 0));
              }
            }
            return Math.ceil(unwrapFormulaNum(arg));
          }

          if (!AGGREGATE_FUNCTIONS.has(fn)) {
            throw new Error('#NAME?');
          }

          const vals = collectValues();
          if (peek().type !== ')') throw new Error('#ERROR!');
          consume();

          if (fn === 'SUM') {
            let hasLong = false;
            let allParseableScaled = true;
            let hasNonFiniteExact = false;
            let anyFromFloatExpr = false;
            let absSum = 0;
            let hasDecimal = false;
            let numericCount = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) {
                numericCount++;
                if (!vals[i].fromFloatExpr && hasMoreThan15Digits(vals[i].raw)) hasLong = true;
                if (vals[i].fromFloatExpr) anyFromFloatExpr = true;
                const scCheck = tryParseExactScaled(vals[i].raw);
                if (scCheck === null) {
                  allParseableScaled = false;
                } else if (!Number.isFinite(vals[i].num)) {
                  hasNonFiniteExact = true;
                }
                absSum += Math.abs(vals[i].num);
                if (!vals[i].fromFloatExpr && typeof vals[i].raw === 'string' && vals[i].raw.indexOf('.') !== -1) {
                  hasDecimal = true;
                }
              }
            }
            const useBigInt = numericCount > 0 && (
              (allParseableScaled && (hasLong || absSum >= 1e15 || (hasDecimal && !anyFromFloatExpr))) ||
              hasNonFiniteExact
            );
            if (useBigInt) {
              let bigSum = 0n;
              let curScale = 0;
              let residualFloat = 0;
              for (let i = 0; i < vals.length; i++) {
                if (!Number.isNaN(vals[i].num)) {
                  const sc = tryParseExactScaled(vals[i].raw);
                  if (sc !== null) {
                    if (sc.scale > curScale) {
                      bigSum *= 10n ** BigInt(sc.scale - curScale);
                      curScale = sc.scale;
                      bigSum += sc.val;
                    } else if (sc.scale < curScale) {
                      bigSum += sc.val * (10n ** BigInt(curScale - sc.scale));
                    } else {
                      bigSum += sc.val;
                    }
                  } else if (Number.isFinite(vals[i].num)) {
                    residualFloat += vals[i].num;
                  }
                }
              }
              if (bigSum === 0n && residualFloat !== 0) {
                return residualFloat;
              }
              return wrapExactOrNum(formatExactScaled(bigSum, curScale));
            }
            let sum = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) sum += vals[i].num;
            }
            return sum;
          }
          if (fn === 'AVG' || fn === 'AVERAGE') {
            let hasLong = false;
            let allParseableScaled = true;
            let hasNonFiniteExact = false;
            let anyFromFloatExpr = false;
            let absSum = 0;
            let hasDecimal = false;
            let numericCount = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) {
                numericCount++;
                if (!vals[i].fromFloatExpr && hasMoreThan15Digits(vals[i].raw)) hasLong = true;
                if (vals[i].fromFloatExpr) anyFromFloatExpr = true;
                const scCheck = tryParseExactScaled(vals[i].raw);
                if (scCheck === null) {
                  allParseableScaled = false;
                } else if (!Number.isFinite(vals[i].num)) {
                  hasNonFiniteExact = true;
                }
                absSum += Math.abs(vals[i].num);
                if (!vals[i].fromFloatExpr && typeof vals[i].raw === 'string' && vals[i].raw.indexOf('.') !== -1) {
                  hasDecimal = true;
                }
              }
            }
            if (numericCount === 0) throw new Error('#DIV/0!');
            const useBigInt = numericCount > 0 && (
              (allParseableScaled && (hasLong || absSum >= 1e15 || (hasDecimal && !anyFromFloatExpr))) ||
              hasNonFiniteExact
            );
            if (useBigInt) {
              let bigSum = 0n;
              let curScale = 0;
              let residualFloat = 0;
              for (let i = 0; i < vals.length; i++) {
                if (!Number.isNaN(vals[i].num)) {
                  const sc = tryParseExactScaled(vals[i].raw);
                  if (sc !== null) {
                    if (sc.scale > curScale) {
                      bigSum *= 10n ** BigInt(sc.scale - curScale);
                      curScale = sc.scale;
                      bigSum += sc.val;
                    } else if (sc.scale < curScale) {
                      bigSum += sc.val * (10n ** BigInt(curScale - sc.scale));
                    } else {
                      bigSum += sc.val;
                    }
                  } else if (Number.isFinite(vals[i].num)) {
                    residualFloat += vals[i].num;
                  }
                }
              }
              if (bigSum === 0n && residualFloat !== 0) {
                return residualFloat / numericCount;
              }
              const sumStr = formatExactScaled(bigSum, curScale);
              if (hasLong || hasNonFiniteExact || hasMoreThan15Digits(sumStr)) {
                const countBig = BigInt(numericCount);
                if (bigSum % countBig === 0n) {
                  const avgStr = formatExactScaled(bigSum / countBig, curScale);
                  return wrapExactOrNum(avgStr);
                }
                return mulOrDivExact(makeExactVal(sumStr, Number(sumStr)), numericCount, true);
              }
              return Number(sumStr) / numericCount;
            }
            let sum = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) sum += vals[i].num;
            }
            return sum / numericCount;
          }
          if (fn === 'MIN' || fn === 'MAX') {
            const wantMax = fn === 'MAX';
            let bestRaw = null;
            let bestNum = wantMax ? -Infinity : Infinity;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) {
                if (bestRaw === null) {
                  bestRaw = vals[i].raw;
                  bestNum = vals[i].num;
                } else {
                  const cmp = compareExactDecimalStrings(vals[i].raw, bestRaw);
                  const better = !Number.isNaN(cmp)
                    ? (wantMax ? cmp > 0 : cmp < 0)
                    : (wantMax ? vals[i].num > bestNum : vals[i].num < bestNum);
                  if (better) {
                    bestRaw = vals[i].raw;
                    bestNum = vals[i].num;
                  }
                }
              }
            }
            if (bestRaw === null) return 0;
            if (hasMoreThan15Digits(bestRaw)) {
              return canonicalizeExactOrNum(bestRaw, bestNum);
            }
            return bestNum;
          }
          if (fn === 'COUNT') {
            let count = 0;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) count++;
            }
            return count;
          }
          if (fn === 'COUNTA') {
            let count = 0;
            for (let i = 0; i < vals.length; i++) {
              if (vals[i].raw != null && String(vals[i].raw).trim().length > 0) count++;
            }
            return count;
          }
          if (fn === 'MEDIAN') {
            const items = [];
            let hasLong = false;
            for (let i = 0; i < vals.length; i++) {
              if (!Number.isNaN(vals[i].num)) {
                if (!vals[i].fromFloatExpr && hasMoreThan15Digits(vals[i].raw)) hasLong = true;
                items.push(vals[i]);
              }
            }
            if (items.length === 0) throw new Error('#NUM!');
            if (!hasLong) {
              items.sort((a, b) => a.num - b.num);
              const mid = items.length >>> 1;
              if ((items.length & 1) === 1) return items[mid].num;
              const a = items[mid - 1];
              const b = items[mid];
              if (!a.fromFloatExpr && !b.fromFloatExpr && Math.abs(a.num) + Math.abs(b.num) >= 1e15) {
                const sa = tryParseExactScaled(a.raw);
                const sb = tryParseExactScaled(b.raw);
                if (sa !== null && sb !== null) {
                  const scale = Math.max(sa.scale, sb.scale);
                  const av = sa.scale < scale ? sa.val * (10n ** BigInt(scale - sa.scale)) : sa.val;
                  const bv = sb.scale < scale ? sb.val * (10n ** BigInt(scale - sb.scale)) : sb.val;
                  const sum = av + bv;
                  if (sum % 2n === 0n) {
                    return wrapExactOrNum(formatExactScaled(sum / 2n, scale));
                  }
                  return wrapExactOrNum(formatExactScaled(sum * 5n, scale + 1));
                }
              }
              return (a.num + b.num) * 0.5;
            }
            items.sort((a, b) => {
              const cmp = compareExactDecimalStrings(a.raw, b.raw);
              if (!Number.isNaN(cmp)) return cmp;
              return a.num < b.num ? -1 : (a.num > b.num ? 1 : 0);
            });
            const mid = items.length >>> 1;
            if ((items.length & 1) === 1) {
              const m = items[mid];
              const sc = tryParseExactScaled(m.raw);
              if (sc !== null) {
                return wrapExactOrNum(formatExactScaled(sc.val, sc.scale));
              }
              return m.num;
            }
            const a = items[mid - 1];
            const b = items[mid];
            const sa = tryParseExactScaled(a.raw);
            const sb = tryParseExactScaled(b.raw);
            if (sa !== null && sb !== null) {
              const scale = Math.max(sa.scale, sb.scale);
              const av = sa.scale < scale ? sa.val * (10n ** BigInt(scale - sa.scale)) : sa.val;
              const bv = sb.scale < scale ? sb.val * (10n ** BigInt(scale - sb.scale)) : sb.val;
              const sum = av + bv;
              if (sum % 2n === 0n) {
                return wrapExactOrNum(formatExactScaled(sum / 2n, scale));
              }
              return wrapExactOrNum(formatExactScaled(sum * 5n, scale + 1));
            }
            return (a.num + b.num) * 0.5;
          }
          if (fn === 'VAR' || fn === 'STDEV' || fn === 'STD') {
            let count = 0;
            let hasLong = false;
            let allParseableScaled = true;
            let maxScale = 0;
            const parsedScaled = [];
            for (let i = 0; i < vals.length; i++) {
              const x = vals[i].num;
              if (!Number.isNaN(x)) {
                count++;
                if (!vals[i].fromFloatExpr && hasMoreThan15Digits(vals[i].raw)) hasLong = true;
                if (allParseableScaled) {
                  const sc = tryParseExactScaled(vals[i].raw);
                  if (sc === null) {
                    allParseableScaled = false;
                  } else {
                    if (sc.scale > maxScale) maxScale = sc.scale;
                    parsedScaled.push(sc);
                  }
                }
              }
            }
            if (count < 2) throw new Error('#DIV/0!');
            if (allParseableScaled && maxScale <= 18) {
              const curScale = maxScale;
              const sc0 = parsedScaled[0];
              const anchor = sc0.scale < curScale
                ? sc0.val * (10n ** BigInt(curScale - sc0.scale))
                : sc0.val;
              let sumD = 0n;
              let sumD2 = 0n;
              for (let i = 1; i < parsedScaled.length; i++) {
                const sc = parsedScaled[i];
                const vi = sc.scale < curScale
                  ? sc.val * (10n ** BigInt(curScale - sc.scale))
                  : sc.val;
                const d = vi - anchor;
                sumD += d;
                sumD2 += d * d;
              }
              const nBig = BigInt(count);
              const vNum = nBig * sumD2 - sumD * sumD;
              if (vNum === 0n) return 0;
              const vDen = nBig * BigInt(count - 1);
              if (fn === 'VAR' && vNum % vDen === 0n) {
                return wrapExactOrNum(formatExactScaled(vNum / vDen, 2 * curScale));
              }
              const numStr = formatExactScaled(vNum, 2 * curScale);
              const exactVar = mulOrDivExact(
                makeExactVal(numStr, Number(numStr)),
                makeExactVal(vDen.toString(), Number(vDen)),
                true
              );
              if (fn === 'VAR') {
                if (hasLong || (typeof exactVar === 'object' && exactVar !== null && Math.abs(exactVar.num) >= 1e15)) {
                  return exactVar;
                }
                return unwrapFormulaNum(exactVar);
              }
              const varFloat = unwrapFormulaNum(exactVar);
              if (Number.isFinite(varFloat)) {
                return Math.sqrt(Math.max(0, varFloat));
              }
              const vNumStr = vNum.toString();
              const vDenStr = vDen.toString();
              const numMant = Number(vNumStr.length > 1 ? `${vNumStr[0]}.${vNumStr.slice(1, 18)}` : vNumStr);
              const denMant = Number(vDenStr.length > 1 ? `${vDenStr[0]}.${vDenStr.slice(1, 18)}` : vDenStr);
              let mant = numMant / denMant;
              let exp10 = (vNumStr.length - 1) - (vDenStr.length - 1) - 2 * curScale;
              if ((exp10 & 1) !== 0) {
                mant *= 10;
                exp10 -= 1;
              }
              let sMant = Math.sqrt(Math.max(0, mant));
              let sExp = exp10 / 2;
              while (sMant >= 10) {
                sMant /= 10;
                sExp++;
              }
              while (sMant > 0 && sMant < 1) {
                sMant *= 10;
                sExp--;
              }
              const scaledFloat = Number(`${sMant}e${sExp}`);
              if (Number.isFinite(scaledFloat)) return scaledFloat;
              if (Number.isFinite(sMant)) {
                let mantCleaned = parseFloat(sMant.toPrecision(15));
                if (mantCleaned >= 10) {
                  mantCleaned /= 10;
                  sExp++;
                }
                if (sExp <= 400) {
                  return makeExactVal(`${mantCleaned}e+${sExp}`, Infinity);
                }
              }
              throw new Error('#NUM!');
            }
            // Welford's single-pass numerically stable sample variance (n - 1)
            let wCount = 0;
            let mean = 0;
            let m2 = 0;
            for (let i = 0; i < vals.length; i++) {
              const x = vals[i].num;
              if (!Number.isNaN(x)) {
                wCount++;
                const delta = x - mean;
                mean += delta / wCount;
                m2 += delta * (x - mean);
              }
            }
            const variance = m2 / (wCount - 1);
            return fn === 'VAR' ? variance : Math.sqrt(variance);
          }
          throw new Error('#NAME?');
        }
        const ref = parseCellRef(name);
        if (!ref) throw new Error('#NAME?');
        const cell = resolveCell(ref.row, ref.col);
        if (cell.raw === '') return 0;
        if (Number.isNaN(cell.num)) throw new Error('#VALUE!');
        if (hasMoreThan15Digits(cell.raw)) {
          return canonicalizeExactOrNum(cell.raw, cell.num);
        }
        return cell.num;
      }
      throw new Error('#ERROR!');
    };

    const parsePower = () => {
      const base = parsePrimary();
      if (peek().type === '^') {
        consume();
        return evalExactOrFloatPower(base, parseUnary());
      }
      return base;
    };

    const parseUnary = () => {
      const tok = peek();
      if (tok.type === '+') {
        consume();
        return parseUnary();
      }
      if (tok.type === '-') {
        consume();
        const inner = parseUnary();
        if (inner !== null && typeof inner === 'object' && typeof inner.exactStr === 'string') {
          if (EXACT_ZERO_STR_RE.test(inner.exactStr)) return 0;
          const s = inner.exactStr.startsWith('-')
            ? inner.exactStr.slice(1)
            : `-${inner.exactStr.startsWith('+') ? inner.exactStr.slice(1) : inner.exactStr}`;
          return makeExactVal(s, -inner.num);
        }
        return -inner;
      }
      return parsePower();
    };

    const parseMulDiv = () => {
      let left = parseUnary();
      while (peek().type === '*' || peek().type === '/') {
        const op = consume().type;
        const right = parseUnary();
        left = mulOrDivExact(left, right, op === '/');
      }
      return left;
    };

    const parseExpr = () => {
      let left = parseMulDiv();
      while (peek().type === '+' || peek().type === '-') {
        const op = consume().type;
        const right = parseMulDiv();
        left = addOrSubExact(left, right, op === '-');
      }
      return left;
    };

    const result = parseExpr();
    if (peek().type !== 'EOF') throw new Error('#ERROR!');
    return formatFormulaResult(result);
  } catch (err) {
    const msg = err && err.message ? err.message : '#ERROR!';
    if (msg === '⋯') return '⋯';
    return msg.startsWith('#') ? msg : '#ERROR!';
  } finally {
    if (currentKey != null) {
      visited.delete(currentKey);
    }
  }
}

function colIdxToAlpha(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseFormulaRefParts(token) {
  const m = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]*)$/.exec(token);
  if (!m) return null;
  const parsed = parseCellRef(m[2] + m[4]);
  if (!parsed || parsed.col < 0 || parsed.col >= 16384 || parsed.row < 0) return null;
  return {
    col: parsed.col,
    row: parsed.row,
    colDollar: m[1],
    rowDollar: m[3],
    rowPart: m[3] + m[4]
  };
}

function isIdentStartChar(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
}

function isIdentPartChar(ch) {
  return isIdentStartChar(ch) || (ch >= '0' && ch <= '9');
}

function transformFormulaRefs(formula, onRange, onRef) {
  const body = formula.slice(1);
  const len = body.length;
  let out = '';
  let i = 0;
  let changed = false;

  while (i < len) {
    const ch = body[i];

    // Preserve string literals verbatim
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (body[i] === '"') {
          i++;
          if (i < len && body[i] === '"') {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      out += body.slice(start, i);
      continue;
    }

    // Preserve #REF! / #... error tokens verbatim
    if (ch === '#') {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_/?!]/.test(body[i])) {
        i++;
      }
      out += body.slice(start, i);
      continue;
    }

    // Preserve numeric literals (including scientific notation like 1e5, 1.5e-3, .5e+2) verbatim
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < len && body[i + 1] >= '0' && body[i + 1] <= '9')) {
      const start = i;
      while (i < len && ((body[i] >= '0' && body[i] <= '9') || body[i] === '.')) i++;
      if (i < len && (body[i] === 'e' || body[i] === 'E')) {
        let expEnd = i + 1;
        if (expEnd < len && (body[expEnd] === '+' || body[expEnd] === '-')) expEnd++;
        if (expEnd < len && body[expEnd] >= '0' && body[expEnd] <= '9') {
          while (expEnd < len && body[expEnd] >= '0' && body[expEnd] <= '9') expEnd++;
          i = expEnd;
        }
      }
      out += body.slice(start, i);
      continue;
    }

    // Match identifier or cell-reference spans
    if (isIdentStartChar(ch)) {
      const start = i;
      while (i < len && isIdentPartChar(body[i])) i++;
      const tok = body.slice(start, i);

      // If followed (ignoring spaces) by '(', it is a function name — output verbatim
      let k = i;
      while (k < len && (body[k] === ' ' || body[k] === '\t')) k++;
      if (k < len && body[k] === '(') {
        out += tok;
        continue;
      }

      const ref1 = parseFormulaRefParts(tok);
      if (!ref1) {
        out += tok;
        continue;
      }

      // Check for range REF1:REF2 (allowing optional spaces/tabs around ':')
      let colonPos = i;
      while (colonPos < len && (body[colonPos] === ' ' || body[colonPos] === '\t')) colonPos++;
      if (colonPos < len && body[colonPos] === ':') {
        let afterColon = colonPos + 1;
        while (afterColon < len && (body[afterColon] === ' ' || body[afterColon] === '\t')) afterColon++;
        if (afterColon < len && isIdentStartChar(body[afterColon])) {
          let j = afterColon;
          const start2 = j;
          while (j < len && isIdentPartChar(body[j])) j++;
          const tok2 = body.slice(start2, j);
          let k2 = j;
          while (k2 < len && (body[k2] === ' ' || body[k2] === '\t')) k2++;
          const isFn2 = k2 < len && body[k2] === '(';
          const ref2 = !isFn2 ? parseFormulaRefParts(tok2) : null;
          if (ref2) {
            const sep = body.slice(i, afterColon); // e.g. ':' or ' : '
            const orig = body.slice(start, j);
            i = j;
            const rep = onRange(ref1, ref2, orig, tok, tok2, sep);
            if (rep !== orig) changed = true;
            out += rep;
            continue;
          }
        }
      }

      // Standalone cell reference
      const rep = onRef(ref1, tok);
      if (rep !== tok) changed = true;
      out += rep;
      continue;
    }

    out += ch;
    i++;
  }

  return changed ? '=' + out : formula;
}

export function shiftFormulaColumnsOnDelete(formula, delColStart, delCount) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(delCount > 0)) {
    return formula;
  }
  const delEnd = delColStart + delCount - 1;
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, _tok1, _tok2, sep) => {
      const cMin = Math.min(ref1.col, ref2.col);
      const cMax = Math.max(ref1.col, ref2.col);
      if (cMin >= delColStart && cMax <= delEnd) {
        return '#REF!';
      }
      if (cMax < delColStart) {
        return orig;
      }
      const nextMin = cMin < delColStart ? cMin : (cMin > delEnd ? cMin - delCount : delColStart);
      const nextMax = cMax < delColStart ? cMax : (cMax > delEnd ? cMax - delCount : delColStart - 1);
      const newCol1 = ref1.col <= ref2.col ? nextMin : nextMax;
      const newCol2 = ref1.col <= ref2.col ? nextMax : nextMin;
      return `${ref1.colDollar}${colIdxToAlpha(newCol1)}${ref1.rowPart}${sep || ':'}${ref2.colDollar}${colIdxToAlpha(newCol2)}${ref2.rowPart}`;
    },
    (ref1, tok) => {
      if (ref1.col >= delColStart && ref1.col <= delEnd) {
        return '#REF!';
      }
      if (ref1.col > delEnd) {
        return `${ref1.colDollar}${colIdxToAlpha(ref1.col - delCount)}${ref1.rowPart}`;
      }
      return tok;
    }
  );
}

export function shiftFormulaColumnsOnInsert(formula, insCol, insCount) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(insCount > 0)) {
    return formula;
  }
  const shiftRef = (ref, tok) => {
    if (ref.col >= insCol) {
      const newCol = ref.col + insCount;
      if (newCol > 16383) {
        return '#REF!';
      }
      return `${ref.colDollar}${colIdxToAlpha(newCol)}${ref.rowPart}`;
    }
    return tok;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, tok1, tok2, sep) => {
      if (ref1.col < insCol && ref2.col < insCol) return orig;
      const s1 = shiftRef(ref1, tok1);
      const s2 = shiftRef(ref2, tok2);
      if (s1 === '#REF!' || s2 === '#REF!') return '#REF!';
      return `${s1}${sep || ':'}${s2}`;
    },
    shiftRef
  );
}

/**
 * Permutes column references in `formula` when a contiguous column block `[fromCol .. fromCol + count - 1]`
 * is spliced out and re-inserted at `toCol` (0-indexed post-removal destination index).
 */
export function permuteFormulaColumns(formula, fromCol, count, toCol) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(count > 0) || fromCol === toCol) {
    return formula;
  }
  const srcEnd = fromCol + count - 1;
  const affMin = Math.min(fromCol, toCol);
  const affMax = Math.max(srcEnd, toCol + count - 1);
  const mapCol = (c) => {
    if (c >= fromCol && c <= srcEnd) {
      return toCol + (c - fromCol);
    }
    if (toCol < fromCol) {
      if (c >= toCol && c < fromCol) return c + count;
      return c;
    }
    // toCol > fromCol
    if (c > srcEnd && c <= affMax) return c - count;
    return c;
  };
  const mapRef = (ref, tok) => {
    const nc = mapCol(ref.col);
    if (nc === ref.col) return tok;
    if (nc < 0 || nc > 16383) return '#REF!';
    return `${ref.colDollar}${colIdxToAlpha(nc)}${ref.rowPart}`;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, _tok1, _tok2, sep) => {
      const cMin = Math.min(ref1.col, ref2.col);
      const cMax = Math.max(ref1.col, ref2.col);
      if (cMax < affMin || cMin > affMax) return orig;
      if (cMin <= affMin && cMax >= affMax) return orig;
      let delta = 0;
      if (cMin >= fromCol && cMax <= srcEnd) {
        delta = toCol - fromCol;
      } else if (toCol < fromCol && cMin >= toCol && cMax < fromCol) {
        delta = count;
      } else if (toCol > fromCol && cMin > srcEnd && cMax <= affMax) {
        delta = -count;
      } else {
        return orig;
      }
      if (delta === 0) return orig;
      const nc1 = ref1.col + delta;
      const nc2 = ref2.col + delta;
      if (nc1 < 0 || nc1 > 16383 || nc2 < 0 || nc2 > 16383) return '#REF!';
      const s1 = `${ref1.colDollar}${colIdxToAlpha(nc1)}${ref1.rowPart}`;
      const s2 = `${ref2.colDollar}${colIdxToAlpha(nc2)}${ref2.rowPart}`;
      return `${s1}${sep || ':'}${s2}`;
    },
    mapRef
  );
}

const CASE_CAMEL_BOUNDARY_1_RE = /([\p{Ll}\p{Nd}]\p{M}*)(\p{Lu}\p{M}*)/gu;
const CASE_CAMEL_BOUNDARY_2_RE = /((?:\p{Lu}\p{M}*)+)(\p{Lu}\p{M}*\p{Ll}\p{M}*)/gu;
const CASE_WORD_TOKENS_RE = /[\p{L}\p{M}\p{N}]+/gu;
const CASE_HAS_LETTER_RE = /\p{L}/u;
const CASE_IDENT_ONLY_RE = /^[\p{L}\p{M}\p{N}_]+$/u;
const CASE_HAS_CAMEL_OR_UNDERSCORE_RE = /_|[\p{Ll}\p{Nd}]\p{M}*\p{Lu}|(?:\p{Lu}\p{M}*){2,}\p{Ll}/u;
const CASE_TITLE_WORD_RE = /\p{L}[\p{L}\p{M}]*(?:['’][\p{L}\p{M}]+)*/gu;
const CASE_SENTENCE_START_RE = /(^\s*|[.!?…]+[\s"”')\]»]+)(\p{L})/gu;

export const TEXT_CASE_MODES = Object.freeze([
  'lower',
  'upper',
  'title',
  'sentence',
  'camel',
  'pascal',
  'snake',
  'kebab'
]);

function capitalizeWordFirst(word) {
  if (!word) return '';
  const cp = word.codePointAt(0);
  const firstLen = cp !== undefined && cp > 0xffff ? 2 : 1;
  return word.slice(0, firstLen).toUpperCase() + word.slice(firstLen).toLowerCase();
}

export function applyTextCaseTransform(text, mode) {
  const s = text == null ? '' : String(text);
  if (!s || !CASE_HAS_LETTER_RE.test(s)) return s;
  switch (mode) {
    case 'lower':
      return s.toLowerCase();
    case 'upper':
      return s.toUpperCase();
    case 'title': {
      let base = s;
      if (!/\s/.test(s) && CASE_IDENT_ONLY_RE.test(s) && CASE_HAS_CAMEL_OR_UNDERSCORE_RE.test(s)) {
        base = s
          .replace(/_+/g, ' ')
          .replace(CASE_CAMEL_BOUNDARY_1_RE, '$1 $2')
          .replace(CASE_CAMEL_BOUNDARY_2_RE, '$1 $2')
          .trim();
      }
      return base.replace(CASE_TITLE_WORD_RE, (w) => capitalizeWordFirst(w));
    }
    case 'sentence': {
      let base = s;
      if (!/\s/.test(s) && CASE_IDENT_ONLY_RE.test(s) && CASE_HAS_CAMEL_OR_UNDERSCORE_RE.test(s)) {
        base = s
          .replace(/_+/g, ' ')
          .replace(CASE_CAMEL_BOUNDARY_1_RE, '$1 $2')
          .replace(CASE_CAMEL_BOUNDARY_2_RE, '$1 $2')
          .trim();
      }
      return base
        .toLowerCase()
        .replace(CASE_SENTENCE_START_RE, (_, prefix, ch) => prefix + ch.toUpperCase());
    }
    case 'camel':
    case 'pascal':
    case 'snake':
    case 'kebab': {
      const expanded = s
        .replace(CASE_CAMEL_BOUNDARY_1_RE, '$1 $2')
        .replace(CASE_CAMEL_BOUNDARY_2_RE, '$1 $2');
      const words = expanded.match(CASE_WORD_TOKENS_RE);
      if (!words || words.length === 0) return s;
      if (mode === 'camel') {
        let out = words[0].toLowerCase();
        for (let i = 1; i < words.length; i++) out += capitalizeWordFirst(words[i]);
        return out;
      }
      if (mode === 'pascal') {
        let out = '';
        for (let i = 0; i < words.length; i++) out += capitalizeWordFirst(words[i]);
        return out;
      }
      const joiner = mode === 'snake' ? '_' : '-';
      let out = words[0].toLowerCase();
      for (let i = 1; i < words.length; i++) out += joiner + words[i].toLowerCase();
      return out;
    }
    default:
      return s;
  }
}

export function extractSplitPart(str, sep, partIndex, mergeRemainder = false) {
  const s = str == null ? '' : String(str);
  const d = sep == null ? '' : String(sep);
  const pIdx = partIndex | 0;
  if (!d || pIdx < 0) return pIdx === 0 ? s : '';
  if (!s) return '';
  const dLen = d.length;
  let start = 0;
  for (let p = 0; p < pIdx; p++) {
    const idx = s.indexOf(d, start);
    if (idx === -1) return '';
    start = idx + dLen;
  }
  if (mergeRemainder) {
    return start === 0 ? s : s.slice(start);
  }
  const nextIdx = s.indexOf(d, start);
  return nextIdx === -1 ? (start === 0 ? s : s.slice(start)) : s.slice(start, nextIdx);
}

export function countSplitParts(str, sep, maxCap = 64) {
  const s = str == null ? '' : String(str);
  const d = sep == null ? '' : String(sep);
  if (!d || !s) return 1;
  const dLen = d.length;
  let count = 1;
  let pos = 0;
  while (count < maxCap) {
    const idx = s.indexOf(d, pos);
    if (idx === -1) break;
    count++;
    pos = idx + dLen;
  }
  return count;
}

export function countEveryCharParts(str, charCount, maxParts = 64) {
  const s = str == null ? '' : String(str);
  if (!s) return 1;
  const k = Math.max(1, Math.abs(charCount | 0));
  const cpLen = unicodeCodePointLength(s);
  if (cpLen <= k) return 1;
  const cap = Math.max(2, maxParts | 0);
  return Math.min(cap, Math.ceil(cpLen / k));
}

export function extractFixedCharSplitPart(str, splitMode, charCount, partIndex, mergeRemainder = false, totalParts = 0) {
  const s = str == null ? '' : String(str);
  const rawK = charCount | 0;
  const pIdx = partIndex | 0;
  if (splitMode === 'everyChars') {
    if (rawK === 0 || pIdx < 0 || !s) return '';
    const len = s.length;
    if (rawK < 0) {
      const step = -rawK;
      const cpLen = unicodeCodePointLength(s);
      const nParts = totalParts > 0 ? (totalParts | 0) : Math.ceil(cpLen / step);
      if (pIdx >= nParts) return '';
      const rFromEnd = (nParts - 1) - pIdx;
      const cEnd = cpLen - rFromEnd * step;
      if (cEnd <= 0) return '';
      const cStart = mergeRemainder ? 0 : Math.max(0, cEnd - step);
      if (cStart >= cEnd) return '';
      let pos = 0;
      let cp = 0;
      while (pos < len && cp < cStart) {
        const code = s.charCodeAt(pos);
        pos += (code >= 0xD800 && code <= 0xDBFF && pos + 1 < len && (s.charCodeAt(pos + 1) & 0xFC00) === 0xDC00) ? 2 : 1;
        cp++;
      }
      const uStart = pos;
      if (cEnd >= cpLen) return uStart === 0 ? s : s.slice(uStart);
      while (pos < len && cp < cEnd) {
        const code = s.charCodeAt(pos);
        pos += (code >= 0xD800 && code <= 0xDBFF && pos + 1 < len && (s.charCodeAt(pos + 1) & 0xFC00) === 0xDC00) ? 2 : 1;
        cp++;
      }
      return s.slice(uStart, pos);
    }
    const k = rawK;
    const skipTarget = pIdx * k;
    let pos = 0;
    let skipped = 0;
    while (pos < len && skipped < skipTarget) {
      const code = s.charCodeAt(pos);
      pos += (code >= 0xD800 && code <= 0xDBFF && pos + 1 < len && (s.charCodeAt(pos + 1) & 0xFC00) === 0xDC00) ? 2 : 1;
      skipped++;
    }
    if (pos >= len) return '';
    if (mergeRemainder) return s.slice(pos);
    let end = pos;
    let taken = 0;
    while (end < len && taken < k) {
      const code = s.charCodeAt(end);
      end += (code >= 0xD800 && code <= 0xDBFF && end + 1 < len && (s.charCodeAt(end + 1) & 0xFC00) === 0xDC00) ? 2 : 1;
      taken++;
    }
    return s.slice(pos, end);
  }
  const k = Math.max(1, rawK);
  if (pIdx !== 0 && pIdx !== 1) return '';
  if (!s) return '';
  if (splitMode === 'lastChars') {
    let cut = s.length;
    let count = 0;
    while (cut > 0 && count < k) {
      const prev = s.charCodeAt(cut - 1);
      if ((prev & 0xFC00) === 0xDC00 && cut - 2 >= 0) {
        const hi = s.charCodeAt(cut - 2);
        if (hi >= 0xD800 && hi <= 0xDBFF) {
          cut -= 2;
          count++;
          continue;
        }
      }
      cut -= 1;
      count++;
    }
    return pIdx === 0 ? (cut <= 0 ? '' : s.slice(0, cut)) : (cut <= 0 ? s : s.slice(cut));
  }
  let cut = 0;
  let count = 0;
  const len = s.length;
  while (cut < len && count < k) {
    const code = s.charCodeAt(cut);
    cut += (code >= 0xD800 && code <= 0xDBFF && cut + 1 < len && (s.charCodeAt(cut + 1) & 0xFC00) === 0xDC00) ? 2 : 1;
    count++;
  }
  return pIdx === 0 ? (cut >= len ? s : s.slice(0, cut)) : (cut >= len ? '' : s.slice(cut));
}

export function cloneConcatSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  if (spec.kind === 'leaf') {
    return {
      kind: 'leaf',
      origCol: spec.origCol | 0,
      clearedBitmap: spec.clearedBitmap ? new Uint8Array(spec.clearedBitmap) : null
    };
  }
  if (spec.kind === 'concat' && Array.isArray(spec.children)) {
    return {
      kind: 'concat',
      separator: String(spec.separator ?? ''),
      clearedBitmap: spec.clearedBitmap ? new Uint8Array(spec.clearedBitmap) : null,
      children: spec.children.map((ch) => cloneConcatSpec(ch)).filter(Boolean)
    };
  }
  if (spec.kind === 'splitPart' && spec.child) {
    const normalizedMode = (spec.splitMode === 'firstChars' || spec.splitMode === 'lastChars' || spec.splitMode === 'everyChars')
      ? spec.splitMode
      : 'separator';
    return {
      kind: 'splitPart',
      splitMode: normalizedMode,
      charCount: normalizedMode === 'everyChars' ? (spec.charCount | 0) : Math.max(0, spec.charCount | 0),
      separator: String(spec.separator ?? ''),
      partIndex: spec.partIndex | 0,
      totalParts: spec.totalParts | 0,
      mergeRemainder: Boolean(spec.mergeRemainder),
      clearedBitmap: spec.clearedBitmap ? new Uint8Array(spec.clearedBitmap) : null,
      child: cloneConcatSpec(spec.child)
    };
  }
  if (spec.kind === 'case' && spec.child) {
    return {
      kind: 'case',
      caseMode: String(spec.caseMode ?? 'lower'),
      clearedBitmap: spec.clearedBitmap ? new Uint8Array(spec.clearedBitmap) : null,
      child: cloneConcatSpec(spec.child)
    };
  }
  return null;
}

export function maxOrigColInConcatSpec(spec) {
  if (!spec || typeof spec !== 'object') return -1;
  if (spec.kind === 'leaf') return typeof spec.origCol === 'number' ? (spec.origCol | 0) : -1;
  if ((spec.kind === 'splitPart' || spec.kind === 'case') && spec.child) {
    return maxOrigColInConcatSpec(spec.child);
  }
  if (spec.kind === 'concat' && Array.isArray(spec.children)) {
    let mx = -1;
    for (let i = 0; i < spec.children.length; i++) {
      const cm = maxOrigColInConcatSpec(spec.children[i]);
      if (cm > mx) mx = cm;
    }
    return mx;
  }
  return -1;
}

export function evalLazyConcatSpec(spec, rowId, readOrigColFn) {
  if (!spec || typeof spec !== 'object') return '';
  const bm = spec.clearedBitmap;
  if (bm && rowId >= 0) {
    const byteIdx = rowId >>> 3;
    if (byteIdx < bm.length && ((bm[byteIdx] >>> (rowId & 7)) & 1) !== 0) {
      return '';
    }
  }
  if (spec.kind === 'leaf') {
    const oc = spec.origCol | 0;
    if (oc < 0) return '';
    const v = readOrigColFn(oc);
    return v == null ? '' : String(v);
  }
  if (spec.kind === 'splitPart' && spec.child) {
    const base = evalLazyConcatSpec(spec.child, rowId, readOrigColFn);
    if (spec.splitMode === 'firstChars' || spec.splitMode === 'lastChars' || spec.splitMode === 'everyChars') {
      return extractFixedCharSplitPart(base, spec.splitMode, spec.charCount | 0, spec.partIndex | 0, Boolean(spec.mergeRemainder), spec.totalParts | 0);
    }
    return extractSplitPart(base, spec.separator, spec.partIndex | 0, Boolean(spec.mergeRemainder));
  }
  if (spec.kind === 'case' && spec.child) {
    const base = evalLazyConcatSpec(spec.child, rowId, readOrigColFn);
    return applyTextCaseTransform(base, spec.caseMode);
  }
  if (spec.kind === 'concat' && Array.isArray(spec.children)) {
    const sep = String(spec.separator ?? '');
    const n = spec.children.length;
    if (n === 0) return '';
    let out = evalLazyConcatSpec(spec.children[0], rowId, readOrigColFn);
    for (let i = 1; i < n; i++) {
      out += sep + evalLazyConcatSpec(spec.children[i], rowId, readOrigColFn);
    }
    if (out.length * 3 > MAX_CSV_FIELD_BYTES) {
      return clampStringUtf8Bytes(out, MAX_CSV_FIELD_BYTES).text;
    }
    return out;
  }
  return '';
}

export function shiftFormulaRowsOnDelete(formula, delRowStart, delCount) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(delCount > 0)) {
    return formula;
  }
  const delEnd = delRowStart + delCount - 1;
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, _tok1, _tok2, sep) => {
      const rMin = Math.min(ref1.row, ref2.row);
      const rMax = Math.max(ref1.row, ref2.row);
      if (rMin >= delRowStart && rMax <= delEnd) {
        return '#REF!';
      }
      if (rMax < delRowStart) {
        return orig;
      }
      const nextMin = rMin < delRowStart ? rMin : (rMin > delEnd ? rMin - delCount : delRowStart);
      const nextMax = rMax < delRowStart ? rMax : (rMax > delEnd ? rMax - delCount : delRowStart - 1);
      const newRow1 = ref1.row <= ref2.row ? nextMin : nextMax;
      const newRow2 = ref1.row <= ref2.row ? nextMax : nextMin;
      return `${ref1.colDollar}${colIdxToAlpha(ref1.col)}${ref1.rowDollar}${newRow1 + 1}${sep || ':'}${ref2.colDollar}${colIdxToAlpha(ref2.col)}${ref2.rowDollar}${newRow2 + 1}`;
    },
    (ref1, tok) => {
      if (ref1.row >= delRowStart && ref1.row <= delEnd) {
        return '#REF!';
      }
      if (ref1.row > delEnd) {
        return `${ref1.colDollar}${colIdxToAlpha(ref1.col)}${ref1.rowDollar}${ref1.row - delCount + 1}`;
      }
      return tok;
    }
  );
}

export function shiftFormulaRowsOnInsert(formula, insRow, insCount) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(insCount > 0)) {
    return formula;
  }
  const shiftRef = (ref, tok) => {
    if (ref.row >= insRow) {
      return `${ref.colDollar}${colIdxToAlpha(ref.col)}${ref.rowDollar}${ref.row + insCount + 1}`;
    }
    return tok;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, tok1, tok2, sep) => {
      if (ref1.row < insRow && ref2.row < insRow) return orig;
      return `${shiftRef(ref1, tok1)}${sep || ':'}${shiftRef(ref2, tok2)}`;
    },
    shiftRef
  );
}

/**
 * Permutes formula row references when a contiguous block of rows `[fromRow .. fromRow + count - 1]`
 * is spliced out and re-inserted at `toRow` (0-indexed post-removal destination index).
 */
export function permuteFormulaRows(formula, fromRow, count, toRow) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !(count > 0) || fromRow === toRow) {
    return formula;
  }
  const srcEnd = fromRow + count - 1;
  const affMin = Math.min(fromRow, toRow);
  const affMax = Math.max(srcEnd, toRow + count - 1);
  const mapRow = (r) => {
    if (r >= fromRow && r <= srcEnd) {
      return toRow + (r - fromRow);
    }
    if (toRow < fromRow) {
      if (r >= toRow && r < fromRow) return r + count;
      return r;
    }
    if (r > srcEnd && r <= affMax) return r - count;
    return r;
  };
  const mapRef = (ref, tok) => {
    const nr = mapRow(ref.row);
    if (nr === ref.row) return tok;
    if (nr < 0) return '#REF!';
    return `${ref.colDollar}${colIdxToAlpha(ref.col)}${ref.rowDollar}${nr + 1}`;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, _tok1, _tok2, sep) => {
      const rMin = Math.min(ref1.row, ref2.row);
      const rMax = Math.max(ref1.row, ref2.row);
      if (rMax < affMin || rMin > affMax) return orig;
      if (rMin <= affMin && rMax >= affMax) return orig;
      let delta = 0;
      if (rMin >= fromRow && rMax <= srcEnd) {
        delta = toRow - fromRow;
      } else if (toRow < fromRow && rMin >= toRow && rMax < fromRow) {
        delta = count;
      } else if (toRow > fromRow && rMin > srcEnd && rMax <= affMax) {
        delta = -count;
      } else {
        return orig;
      }
      if (delta === 0) return orig;
      const nr1 = ref1.row + delta;
      const nr2 = ref2.row + delta;
      if (nr1 < 0 || nr2 < 0) return '#REF!';
      const s1 = `${ref1.colDollar}${colIdxToAlpha(ref1.col)}${ref1.rowDollar}${nr1 + 1}`;
      const s2 = `${ref2.colDollar}${colIdxToAlpha(ref2.col)}${ref2.rowDollar}${nr2 + 1}`;
      return `${s1}${sep || ':'}${s2}`;
    },
    mapRef
  );
}

export function translateFormulaReferences(formula, deltaRow, deltaCol) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || ((deltaRow | 0) === 0 && (deltaCol | 0) === 0)) {
    return formula;
  }
  const dr = deltaRow | 0;
  const dc = deltaCol | 0;
  const translateRef = (ref, tok) => {
    const nextCol = ref.colDollar === '$' ? ref.col : ref.col + dc;
    const nextRow = ref.rowDollar === '$' ? ref.row : ref.row + dr;
    if (nextCol < 0 || nextCol >= 16384 || nextRow < 0) {
      return '#REF!';
    }
    if (nextCol === ref.col && nextRow === ref.row) {
      return tok;
    }
    return `${ref.colDollar}${colIdxToAlpha(nextCol)}${ref.rowDollar}${nextRow + 1}`;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, tok1, tok2, sep) => {
      const t1 = translateRef(ref1, tok1);
      const t2 = translateRef(ref2, tok2);
      if (t1 === '#REF!' || t2 === '#REF!') return '#REF!';
      if (t1 === tok1 && t2 === tok2) return orig;
      return `${t1}${sep || ':'}${t2}`;
    },
    translateRef
  );
}

export function transposeFormulaReferences(formula, srcRow, srcCol, dstRow, dstCol) {
  if (typeof formula !== 'string' || !formula.startsWith('=')) {
    return formula;
  }
  const sR = srcRow | 0;
  const sC = srcCol | 0;
  const dR = dstRow | 0;
  const dC = dstCol | 0;
  const transposeRef = (ref, tok) => {
    const offR = ref.row - sR;
    const offC = ref.col - sC;
    const nextRow = ref.rowDollar === '$' ? ref.row : dR + offC;
    const nextCol = ref.colDollar === '$' ? ref.col : dC + offR;
    if (nextCol < 0 || nextCol >= 16384 || nextRow < 0) {
      return '#REF!';
    }
    if (nextCol === ref.col && nextRow === ref.row) {
      return tok;
    }
    return `${ref.colDollar}${colIdxToAlpha(nextCol)}${ref.rowDollar}${nextRow + 1}`;
  };
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, tok1, tok2, sep) => {
      const t1 = transposeRef(ref1, tok1);
      const t2 = transposeRef(ref2, tok2);
      if (t1 === '#REF!' || t2 === '#REF!') return '#REF!';
      if (t1 === tok1 && t2 === tok2) return orig;
      return `${t1}${sep || ':'}${t2}`;
    },
    transposeRef
  );
}

export function remapFormulaRowReferences(formula, mapRowFn) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || typeof mapRowFn !== 'function') {
    return formula;
  }
  return transformFormulaRefs(
    formula,
    (ref1, ref2, orig, _tok1, _tok2, sep) => {
      const rMin = Math.min(ref1.row, ref2.row);
      const rMax = Math.max(ref1.row, ref2.row);
      const spanLen = rMax - rMin + 1;
      if (spanLen > 4096) return orig;
      let mMin = Infinity;
      let mMax = -Infinity;
      for (let r = rMin; r <= rMax; r++) {
        const m = mapRowFn(r);
        if (!(typeof m === 'number' && m >= 0)) return orig;
        if (m < mMin) mMin = m;
        if (m > mMax) mMax = m;
      }
      if (mMax - mMin + 1 !== spanLen) return orig;
      const newRow1 = ref1.row <= ref2.row ? mMin : mMax;
      const newRow2 = ref1.row <= ref2.row ? mMax : mMin;
      if (newRow1 === ref1.row && newRow2 === ref2.row) return orig;
      const s1 = `${ref1.colDollar ? '$' : ''}${indexToColLetters(ref1.col)}${ref1.rowDollar ? '$' : ''}${newRow1 + 1}`;
      const s2 = `${ref2.colDollar ? '$' : ''}${indexToColLetters(ref2.col)}${ref2.rowDollar ? '$' : ''}${newRow2 + 1}`;
      return `${s1}${sep || ':'}${s2}`;
    },
    (ref, tok) => {
      const mapped = mapRowFn(ref.row);
      if (typeof mapped === 'number' && mapped >= 0) {
        if (mapped === ref.row) return tok;
        return `${ref.colDollar ? '$' : ''}${indexToColLetters(ref.col)}${ref.rowDollar ? '$' : ''}${mapped + 1}`;
      }
      return tok;
    }
  );
}

export function extractFormulaRowSpans(formula) {
  if (typeof formula !== 'string' || !formula.startsWith('=')) {
    return [];
  }
  const spans = [];
  const body = formula.slice(1);
  const len = body.length;
  let i = 0;

  while (i < len) {
    const ch = body[i];

    if (ch === '"') {
      i++;
      while (i < len) {
        if (body[i] === '"') {
          i++;
          if (i < len && body[i] === '"') {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '#') {
      i++;
      while (i < len && /[A-Za-z0-9_/?!]/.test(body[i])) {
        i++;
      }
      continue;
    }

    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < len && body[i + 1] >= '0' && body[i + 1] <= '9')) {
      while (i < len && ((body[i] >= '0' && body[i] <= '9') || body[i] === '.')) i++;
      if (i < len && (body[i] === 'e' || body[i] === 'E')) {
        let expEnd = i + 1;
        if (expEnd < len && (body[expEnd] === '+' || body[expEnd] === '-')) expEnd++;
        if (expEnd < len && body[expEnd] >= '0' && body[expEnd] <= '9') {
          while (expEnd < len && body[expEnd] >= '0' && body[expEnd] <= '9') expEnd++;
          i = expEnd;
        }
      }
      continue;
    }

    if (isIdentStartChar(ch)) {
      const start = i;
      while (i < len && isIdentPartChar(body[i])) i++;
      const tok = body.slice(start, i);

      let k = i;
      while (k < len && (body[k] === ' ' || body[k] === '\t')) k++;
      if (k < len && body[k] === '(') {
        continue;
      }

      const ref1 = parseFormulaRefParts(tok);
      if (!ref1) {
        continue;
      }

      let colonPos = i;
      while (colonPos < len && (body[colonPos] === ' ' || body[colonPos] === '\t')) colonPos++;
      if (colonPos < len && body[colonPos] === ':') {
        let afterColon = colonPos + 1;
        while (afterColon < len && (body[afterColon] === ' ' || body[afterColon] === '\t')) afterColon++;
        if (afterColon < len && isIdentStartChar(body[afterColon])) {
          let j = afterColon;
          const start2 = j;
          while (j < len && isIdentPartChar(body[j])) j++;
          const tok2 = body.slice(start2, j);
          let k2 = j;
          while (k2 < len && (body[k2] === ' ' || body[k2] === '\t')) k2++;
          const isFn2 = k2 < len && body[k2] === '(';
          const ref2 = !isFn2 ? parseFormulaRefParts(tok2) : null;
          if (ref2) {
            i = j;
            spans.push({
              r1: Math.min(ref1.row, ref2.row),
              r2: Math.max(ref1.row, ref2.row),
              c1: Math.min(ref1.col, ref2.col),
              c2: Math.max(ref1.col, ref2.col)
            });
            continue;
          }
        }
      }

      spans.push({
        r1: ref1.row,
        r2: ref1.row,
        c1: ref1.col,
        c2: ref1.col
      });
      continue;
    }

    i++;
  }

  return spans;
}


