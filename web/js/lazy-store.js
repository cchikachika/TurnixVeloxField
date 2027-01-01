/**
 * TurnixVeloxField LazyCsvStore — True O(1) RAM, multicore Web Worker CSV engine.
 *
 * Features:
 * - Unified ByteRangeSource (local File/Blob)
 * - Phase-0 instant first paint (< 25 ms) from first 256 KB
 * - Single-pass finite-transducer parallel chunk indexing (4 MB windows)
 * - Two-tier lazy cache: (20 MB byte-budgeted pageCache + parsedRowLRU)
 * - Adjacent byte-range fetch coalescing
 * - Optional SharedArrayBuffer pageOffsets when crossOriginIsolated === true
 * - Late-materialization multicore sort, filter, global search, facets & selection stats
 * - Sparse EditOverlay (survives sort/filter/column mutations) + full Undo/Redo stack
 * - Safe recursive-descent formula evaluator (no eval / no new Function)
 * - Parallel synthetic dataset generator (Blob wrapped, 0 main-thread giant string)
 */

import {
  DEFAULT_CHUNK_SIZE,
  PHASE0_SAMPLE_BYTES,
  INSERTED_ROW_BASE,
  MAX_CSV_COLUMNS,
  MAX_CSV_FIELD_BYTES,
  MAX_CSV_PAGE_BYTES,
  flattenCellLineBreaks,
  clampStringUtf8Bytes,
  inspectBinaryOrNonTextSample,
  isInsertedRowId,
  parseFirstPage,
  parseRowsInSlice,
  encodeUtf8,
  escapeCsvField,
  serializeCsvRow,
  evaluateFormula,
  FORMULA_LIKE_CELL_RE,
  shiftFormulaColumnsOnDelete,
  shiftFormulaColumnsOnInsert,
  permuteFormulaColumns,
  cloneConcatSpec,
  evalLazyConcatSpec,
  applyTextCaseTransform,
  extractSplitPart,
  extractFixedCharSplitPart,
  countSplitParts,
  countEveryCharParts,
  TEXT_CASE_MODES,
  shiftFormulaRowsOnDelete,
  shiftFormulaRowsOnInsert,
  permuteFormulaRows,
  translateFormulaReferences,
  remapFormulaRowReferences,
  extractFormulaRowSpans,
  colLettersToIndex,
  indexToColLetters,
  compareNaturalCI,
  compareSortValues,
  compareExactDecimalStrings,
  hasMoreThan15Digits,
  inferColumnTypes,
  inferBinaryBoolCols,
  matchFilterSpec,
  parseNumericValue,
  scanChunkTransducer,
  TransducerStitcher
} from './csv-slice-parser.js';
import {
  GpuComputeEngine,
  GPU_SORT_ROW_THRESHOLD
} from './gpu-compute.js';

const LOADING_SENTINEL = '⋯';
const BACKING_VALUE_REF = Symbol('BACKING_VALUE_REF');
const DEFAULT_MAX_CACHE_BYTES = 20 * 1024 * 1024; // 20 MB total two-tier resident cache budget
const DEFAULT_MAX_CACHED_PAGES = 1024; // Safety page-count ceiling (byte cap governs eviction first)
const PARSED_ROW_LRU_CAP = 32768; // Safety row-count ceiling for post-sort scattered row LRU (~4 MB byte budget)
const MAX_UNDO_STACK = 500;
const MAX_UNDO_CHANGES = 200_000;
const MAX_DIFF_SESSION_CACHE = 8;
const COALESCE_GAP_BYTES = 32 * 1024; // Coalesce nearby page fetches within 32 KB gap
const MAX_COALESCED_BYTES = 2 * 1024 * 1024; // 2 MB cap per coalesced read
const WORKER_STATS_THRESHOLD_CELLS = 20000;
const VIRTUAL_TAIL_ROW_BASE = 0xC0000000; // >= INSERTED_ROW_BASE so page reads & workers ignore it automatically
const INITIAL_TAIL_ROWS = 60;
const INITIAL_TAIL_COLS = 12;
const MAX_GRID_ROWS = 10_000_000;
const MAX_GRID_COLS = 16_384;

const POPCOUNT8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let c = 0;
  while (x) {
    x &= x - 1;
    c++;
  }
  POPCOUNT8[i] = c;
}

function buildBitmapPopIndex(bits, blockBytes = 256) {
  const len = bits ? bits.length : 0;
  const numBlocks = Math.ceil(len / blockBytes);
  const prefix = new Uint32Array(numBlocks + 1);
  let acc = 0;
  for (let b = 0; b < numBlocks; b++) {
    const start = b * blockBytes;
    const end = Math.min(len, start + blockBytes);
    for (let i = start; i < end; i++) {
      acc += POPCOUNT8[bits[i]];
    }
    prefix[b + 1] = acc;
  }
  return { prefix, totalSet: acc };
}

function selectKthSetBit(bits, prefix, k, blockBytes = 256) {
  if (!bits || !prefix || prefix.length < 2 || k < 0) return -1;
  let lo = 0;
  let hi = prefix.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (prefix[mid] <= k) lo = mid;
    else hi = mid - 1;
  }
  let rem = k - prefix[lo];
  const start = lo * blockBytes;
  const end = Math.min(bits.length, start + blockBytes);
  for (let i = start; i < end; i++) {
    const byte = bits[i];
    if (byte === 0) continue;
    const c = POPCOUNT8[byte];
    if (rem < c) {
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (1 << bit)) !== 0) {
          if (rem === 0) return (i << 3) + bit;
          rem--;
        }
      }
    }
    rem -= c;
  }
  return -1;
}

function isBitSet(bits, rowId) {
  if (!bits || rowId < 0 || isInsertedRowId(rowId)) return false;
  const byteIdx = rowId >>> 3;
  return byteIdx < bits.length && ((bits[byteIdx] >>> (rowId & 7)) & 1) !== 0;
}

function isVirtualTailRowId(rowId) {
  return (rowId >>> 0) >= VIRTUAL_TAIL_ROW_BASE;
}

function virtualTailOffset(rowId) {
  return (rowId >>> 0) - VIRTUAL_TAIL_ROW_BASE;
}

function colIdxToLetters(index) {
  let n = (index | 0) + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isSharedMemorySupported() {
  return (
    typeof globalThis.crossOriginIsolated === 'boolean' &&
    globalThis.crossOriginIsolated === true &&
    typeof SharedArrayBuffer === 'function'
  );
}

function estimateStringBytes(str) {
  const len = str.length;
  // V8 stores pure ASCII/Latin-1 strings at 1 byte/char; sample head to avoid O(n) scan on huge cells.
  if (len === 0) return 8;
  const probe = Math.min(len, 16);
  for (let i = 0; i < probe; i++) {
    if (str.charCodeAt(i) > 255) return 8 + len * 2;
  }
  return 8 + len;
}

function estimateRowBytes(row) {
  let bytes = 32;
  for (let i = 0; i < row.length; i++) {
    bytes += estimateStringBytes(row[i]);
  }
  return bytes;
}

// ============================================================================
// Unified ByteRangeSource Abstraction
// ============================================================================

const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

const SUPPORTED_ENCODINGS = new Set([
  'utf-8',
  'utf-16le',
  'utf-16be',
  'big5',
  'gb18030',
  'shift_jis',
  'iso-2022-jp',
  'euc-jp',
  'euc-kr',
  'windows-1252'
]);

function normalizeEncoding(enc) {
  const s = String(enc || 'utf-8').trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'utf8') return 'utf-8';
  if (s === 'utf16le' || s === 'utf-16') return 'utf-16le';
  if (s === 'utf16be') return 'utf-16be';
  if (s === 'big-5' || s === 'big5-hkscs' || s === 'hkscs') return 'big5';
  if (s === 'sjis' || s === 'shift-jis' || s === 'cp932' || s === 'ms932') return 'shift_jis';
  if (s === 'jis' || s === 'iso2022jp') return 'iso-2022-jp';
  if (s === 'eucjp') return 'euc-jp';
  if (s === 'euckr') return 'euc-kr';
  if (s === 'gbk' || s === 'gb2312' || s === 'cp936') return 'gb18030';
  if (s === 'latin1' || s === 'iso-8859-1' || s === 'iso8859-1' || s === 'iso_8859-1' || s === 'latin-1' || s === 'win-1252' || s === 'cp1252') return 'windows-1252';
  return SUPPORTED_ENCODINGS.has(s) ? s : 'utf-8';
}

function detectEncodingFromSample(sampleBytes, isTruncated = false) {
  if (!sampleBytes || sampleBytes.length === 0) {
    return { encoding: 'utf-8', hasBom: false, invalidUtf8: false };
  }
  if (sampleBytes.length >= 3 && sampleBytes[0] === 0xef && sampleBytes[1] === 0xbb && sampleBytes[2] === 0xbf) {
    return { encoding: 'utf-8', hasBom: true, invalidUtf8: false };
  }
  if (sampleBytes.length >= 2 && sampleBytes[0] === 0xff && sampleBytes[1] === 0xfe) {
    return { encoding: 'utf-16le', hasBom: true, invalidUtf8: false };
  }
  if (sampleBytes.length >= 2 && sampleBytes[0] === 0xfe && sampleBytes[1] === 0xff) {
    return { encoding: 'utf-16be', hasBom: true, invalidUtf8: false };
  }
  // Auto-detect genuine 7-bit ISO-2022-JP shift-in escape sequences across the full sample before accepting as ASCII UTF-8.
  let all7Bit = true;
  let hasIso2022JpEsc = false;
  const isoLen = sampleBytes.length;
  for (let i = 0; i < isoLen; i++) {
    const b = sampleBytes[i];
    if (b >= 0x80) {
      all7Bit = false;
      break;
    }
    if (b === 0x1b && i + 2 < isoLen) {
      const b1 = sampleBytes[i + 1];
      const b2 = sampleBytes[i + 2];
      if (
        (b1 === 0x24 && (b2 === 0x42 || b2 === 0x40 || (b2 === 0x28 && i + 3 < isoLen && sampleBytes[i + 3] === 0x44))) ||
        (b1 === 0x28 && b2 === 0x49)
      ) {
        hasIso2022JpEsc = true;
      }
    }
  }
  if (all7Bit && hasIso2022JpEsc) {
    return { encoding: 'iso-2022-jp', hasBom: false, invalidUtf8: false };
  }
  // Check up to 64 KB with streaming fatal UTF-8 decoder (avoids false positives on split CJK chars at slice end).
  const checkLen = Math.min(sampleBytes.length, 65536);
  try {
    const dec = new TextDecoder('utf-8', { fatal: true });
    dec.decode(sampleBytes.subarray(0, checkLen), { stream: Boolean(isTruncated) || checkLen < sampleBytes.length });
    return { encoding: 'utf-8', hasBom: false, invalidUtf8: false };
  } catch {
    return { encoding: 'utf-8', hasBom: false, invalidUtf8: true };
  }
}

const DETACH_LOCAL_FILE_MAX_BYTES = 64 * 1024 * 1024; // Snapshot <= 64 MB local File handles into an immutable in-memory Blob on open so disk edits/saves never invalidate File references

function isStaleFileReferenceError(errOrMsg) {
  if (!errOrMsg) return false;
  const name = typeof errOrMsg === 'object' && errOrMsg.name ? String(errOrMsg.name) : '';
  if (name === 'NotReadableError') return true;
  const msg = typeof errOrMsg === 'string'
    ? errOrMsg
    : String(errOrMsg.message || errOrMsg);
  return /NotReadableError|reference to a file was acquired|requested file could not be read/i.test(msg);
}

function formatStaleFileReferenceMessage(fileName = '') {
  const label = fileName ? ` "${fileName}"` : '';
  return `Source file${label} was modified, overwritten, or moved on disk after opening. Please re-open the file via Open to refresh it.`;
}

class ByteRangeSource {
  constructor({ kind = 'blob', blob = null, totalBytes = 0, fileName = '', fileHandle = null }) {
    this.kind = kind; // 'blob'
    this.blob = blob;
    this.totalBytes = totalBytes;
    this.fileName = fileName || '';
    this.fileHandle = fileHandle || null;
  }

  getSourceTypeLabel() {
    return 'local-file';
  }

  /**
   * Returns a lightweight descriptor sent to Web Workers so workers can slice
   * File/Blob directly without copying 4 MB buffers through main thread.
   */
  toWorkerDescriptor() {
    return { kind: 'blob', blob: this.blob };
  }

  async readRange(start, end) {
    const s = Math.max(0, start);
    const e = this.totalBytes > 0 ? Math.min(end, this.totalBytes) : end;
    if (s >= e || !this.blob) return new Uint8Array(0);
    if (e - s > MAX_CSV_PAGE_BYTES * 2) {
      throw new RangeError(`CSV byte range read (${e - s} B) exceeds ${MAX_CSV_PAGE_BYTES * 2} B safety bound`);
    }
    const ab = await this.blob.slice(s, e).arrayBuffer();
    return new Uint8Array(ab);
  }

  static fromBlob(blob, fileName = '', fileHandle = null) {
    return new ByteRangeSource({
      kind: 'blob',
      blob,
      totalBytes: blob ? blob.size : 0,
      fileName: fileName || (blob && typeof blob.name === 'string' ? blob.name : ''),
      fileHandle
    });
  }
}

// ============================================================================
// Web Worker Pool
// ============================================================================

class WorkerPool {
  constructor(size) {
    this.size = Math.max(1, Math.min(size || 4, 16));
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.pending = new Map();
    this.nextTaskId = 1;
    this.supported = typeof Worker !== 'undefined';
    this.initialized = false;
    this.completedTasks = 0;
    this.disabledReason = null;
    this._blobUrl = null;
  }

  _revokeBlobUrl() {
    if (this._blobUrl) {
      try {
        URL.revokeObjectURL(this._blobUrl);
      } catch {
        // ignore revoke error
      }
      this._blobUrl = null;
    }
  }

  disable(reason = 'worker error') {
    if (!this.supported) return;
    // A stale OS File handle (NotReadableError when a >64 MB local file is modified/overwritten on disk)
    // is a per-file I/O condition, NOT a Web Worker failure — never permanently kill the worker pool!
    if (this.initialized && this.workers.length > 0 && isStaleFileReferenceError(reason)) {
      return;
    }
    this.supported = false;
    this.disabledReason = reason;
    console.warn('[TurnixVeloxField] Web Workers unavailable, falling back to non-blocking main-thread mode:', reason);
    for (const slot of this.workers) {
      try {
        slot.worker.terminate();
      } catch {
        // ignore terminate error
      }
    }
    this._revokeBlobUrl();
    this.workers = [];
    this.idle = [];
    this.queue = [];
    const err = new Error(`Web Workers disabled: ${reason}`);
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  _ensureInit() {
    if (this.initialized || !this.supported) return;
    this.initialized = true;
    const inlineWorkerSrc =
      typeof globalThis.__VELOX_WORKER_SOURCE === 'string' && globalThis.__VELOX_WORKER_SOURCE.length > 0
        ? globalThis.__VELOX_WORKER_SOURCE
        : null;
    if (inlineWorkerSrc !== null) {
      delete globalThis.__VELOX_WORKER_SOURCE;
    }
    try {
      if (inlineWorkerSrc) {
        const blob = new Blob([inlineWorkerSrc], { type: 'text/javascript' });
        this._blobUrl = URL.createObjectURL(blob);
        for (let i = 0; i < this.size; i++) {
          const w = new Worker(this._blobUrl);
          const slot = { index: i, worker: w, busy: false };
          w.onmessage = (e) => this._onMessage(slot, e.data);
          w.onerror = (err) => this._onError(slot, err);
          w.onmessageerror = (err) => this._onError(slot, err);
          this.workers.push(slot);
          this.idle.push(slot);
        }
        setTimeout(() => this._revokeBlobUrl(), 2000);
      } else {
        const workerUrl = new URL('./worker-task.js', import.meta.url);
        for (let i = 0; i < this.size; i++) {
          const w = new Worker(workerUrl, { type: 'module' });
          const slot = { index: i, worker: w, busy: false };
          w.onmessage = (e) => this._onMessage(slot, e.data);
          w.onerror = (err) => this._onError(slot, err);
          w.onmessageerror = (err) => this._onError(slot, err);
          this.workers.push(slot);
          this.idle.push(slot);
        }
      }
    } catch (err) {
      this._revokeBlobUrl();
      this.disable(
        inlineWorkerSrc
          ? 'Workers blocked on file:// origin; using non-blocking main-thread mode'
          : (err && err.message ? err.message : String(err))
      );
    }
  }

  _onMessage(slot, data) {
    this.completedTasks++;
    const entry = this.pending.get(data.taskId);
    if (entry) {
      this.pending.delete(data.taskId);
      if (data.ok) {
        entry.resolve(data.result);
      } else {
        const rawErr = data.error || 'Worker task failed';
        if (isStaleFileReferenceError(rawErr)) {
          const staleErr = new Error(formatStaleFileReferenceMessage());
          staleErr.name = 'NotReadableError';
          entry.reject(staleErr);
        } else {
          entry.reject(new Error(rawErr));
        }
      }
    }
    slot.busy = false;
    this.idle.push(slot);
    this._drain();
  }

  _onError(slot, err) {
    const msg = (err && err.message) ? err.message : 'Worker runtime error';
    if (this.completedTasks === 0) {
      this.disable(msg);
      return;
    }
    // Reject all tasks running on this slot (1 at a time in practice)
    for (const [taskId, entry] of this.pending.entries()) {
      if (entry.slot === slot) {
        this.pending.delete(taskId);
        entry.reject(new Error(msg));
      }
    }
    slot.busy = false;
    this.idle.push(slot);
    this._drain();
  }

  _drain() {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const slot = this.idle.pop();
      const job = this.queue.shift();
      slot.busy = true;
      const taskId = this.nextTaskId++;
      this.pending.set(taskId, { slot, resolve: job.resolve, reject: job.reject });
      try {
        slot.worker.postMessage({ ...job.msg, taskId }, job.transfer || []);
      } catch (err) {
        this.pending.delete(taskId);
        slot.busy = false;
        this.idle.push(slot);
        job.reject(err);
      }
    }
  }

  run(msg, transfer = []) {
    this._ensureInit();
    if (!this.supported) {
      return Promise.reject(new Error(`Web Workers disabled: ${this.disabledReason || 'unavailable'}`));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ msg, transfer, resolve, reject });
      this._drain();
    });
  }

  /**
   * Runs a list of jobs across all workers with bounded concurrency and optional per-result callback.
   */
  runBatch(jobs, onResult) {
    this._ensureInit();
    if (!this.supported) {
      return Promise.reject(new Error(`Web Workers disabled: ${this.disabledReason || 'unavailable'}`));
    }
    const results = new Array(jobs.length);
    let completed = 0;
    if (jobs.length === 0) return Promise.resolve(results);
    return new Promise((resolve, reject) => {
      let failed = false;
      for (let i = 0; i < jobs.length; i++) {
        const idx = i;
        const job = jobs[i];
        this.run(job.msg, job.transfer).then(
          (res) => {
            if (failed) return;
            results[idx] = res;
            if (onResult) onResult(res, idx);
            completed++;
            if (completed === jobs.length) resolve(results);
          },
          (err) => {
            if (failed) return;
            failed = true;
            reject(err);
          }
        );
      }
    });
  }

  terminate() {
    for (const slot of this.workers) {
      slot.worker.terminate();
    }
    this._revokeBlobUrl();
    this.workers = [];
    this.idle = [];
    this.queue = [];
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Worker pool terminated'));
    }
    this.pending.clear();
    this.initialized = false;
  }
}

// ============================================================================
// Min-Heap for K-Way Merge of Sorted Worker Runs
// ============================================================================

class MinHeap {
  constructor(compareFn) {
    this.items = [];
    this.compare = compareFn;
  }

  get size() {
    return this.items.length;
  }

  push(item) {
    const items = this.items;
    items.push(item);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (this.compare(items[i], items[parent]) >= 0) break;
      const tmp = items[i];
      items[i] = items[parent];
      items[parent] = tmp;
      i = parent;
    }
  }

  pop() {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      const n = items.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.compare(items[l], items[smallest]) < 0) smallest = l;
        if (r < n && this.compare(items[r], items[smallest]) < 0) smallest = r;
        if (smallest === i) break;
        const tmp = items[i];
        items[i] = items[smallest];
        items[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

const rawMergeDecoder = new TextDecoder('utf-8');

function getSortKeyString(keyObj, idx) {
  if (keyObj.kind === 'dict') {
    return keyObj.dictStrings[keyObj.codes[idx]];
  }
  // raw packed UTF-8 bytes
  const s = keyObj.offsets[idx];
  const e = keyObj.offsets[idx + 1];
  return s >= e ? '' : rawMergeDecoder.decode(keyObj.bytes.subarray(s, e));
}

// ============================================================================
// LazyCsvStore
// ============================================================================

export class LazyCsvStore {
  constructor({
    workerCount = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4,
    pageSize = 256,
    maxCachedPages = DEFAULT_MAX_CACHED_PAGES,
    maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
    onProgress = () => {},
    onInvalidate = () => {},
    onWarning = () => {}
  } = {}) {
    this._workerCount = Math.max(1, Math.min(workerCount || 4, 16));
    this._pageSize = Math.max(16, pageSize | 0);
    this._maxCachedPages = Math.max(4, maxCachedPages | 0);
    this._maxCacheBytes = Math.max(512 * 1024, Number.isFinite(maxCacheBytes) ? Math.floor(maxCacheBytes) : DEFAULT_MAX_CACHE_BYTES);
    this._maxRowLruExtraBytes = Math.max(128 * 1024, Math.floor(this._maxCacheBytes * 0.20)); // ~4 MB for Tier-1 extra scattered rows
    this._maxPageCacheBytes = Math.max(384 * 1024, this._maxCacheBytes - this._maxRowLruExtraBytes); // ~16 MB for Tier-2 pages
    this._parsedRowLruCap = PARSED_ROW_LRU_CAP;
    this._onProgress = onProgress;
    this._onInvalidate = onInvalidate;
    this._onWarning = typeof onWarning === 'function' ? onWarning : () => {};
    this._emittedFileWarnings = new Set();
    this._lastActionWarnAt = new Map();

    this._sharedMemoryEnabled = isSharedMemorySupported();
    this._pool = new WorkerPool(this._workerCount);
    this._gpuCompute = new GpuComputeEngine();
    this._generation = 0;
    this._viewVersion = 0;
    this._filterOpSeq = 0;
    this._sortOpSeq = 0;
    this._colMutationEpoch = 0;
    this._cellEditsVersion = 0;
    this._columnsVersion = 0;
    this._tailBoundsCache = null;
    this._deletedOrigCols = new Set();
    this._clearedColBitmaps = new Map();
    this._physFormulaColOps = [];
    this._evictedPhysFormulaColOps = [];
    this._physFormulaOpSeq = 0;
    this._formulaEvalCache = new Map();
    this._formulaEvalCacheStamp = '';
    this._sortFormulaMapperCache = null;
    this._sortFormulaMapperStamp = '';
    this._canonUnfilteredMapperCache = null;
    this._canonUnfilteredMapperStamp = '';
    this._formulaPendingSet = new Set();
    this._formulaResolveQueue = new Map();
    this._formulaResolveScheduled = false;
    this._pendingDeferredReconcile = false;
    this._openAttemptSeq = 0;
    this._prevSessionSnapshot = null;
    this._compoundUndoGuardRev = 0;

    this._resetState();
  }

  _captureSessionSnapshot() {
    const skip = new Set([
      '_pool', '_gpuCompute', '_onProgress', '_onInvalidate', '_onWarning',
      '_lastActionWarnAt', '_openAttemptSeq', '_compoundUndoGuardRev',
      '_workerCount', '_pageSize', '_maxCachedPages', '_maxCacheBytes',
      '_maxRowLruExtraBytes', '_maxPageCacheBytes', '_parsedRowLruCap',
      '_sharedMemoryEnabled',
    ]);
    const snap = {};
    for (const [k, v] of Object.entries(this)) {
      if (skip.has(k)) continue;
      snap[k] = (k === '_emittedFileWarnings' && v instanceof Set) ? new Set(v) : v;
    }
    return snap;
  }

  _restoreSessionSnapshot(snap) {
    if (!snap) return null;
    const prevGen = this._generation;
    const wasIndexing = Boolean(snap._isIndexing);
    const parentSnap = snap._prevSessionSnapshot || null;
    for (const [k, v] of Object.entries(snap)) {
      this[k] = v;
    }
    const restoredGen = Math.max(prevGen, snap._generation || 0) + 1;
    this._generation = restoredGen;
    this._compoundUndoGuardRev = 0;
    if (wasIndexing && this._source && this._totalBytes > this._firstDataByteOffset) {
      this._prevSessionSnapshot = parentSnap;
      this._isIndexing = true;
      this._indexingPromise = this._runBackgroundIndexing(restoredGen);
      return this._indexingPromise;
    }
    this._prevSessionSnapshot = null;
    this._isIndexing = false;
    this._indexingPromise = Promise.resolve();
    return null;
  }

  _spliceUndoSince(minEntryId) {
    const idx = this._undoStack.findIndex((e) => e && e.id >= minEntryId);
    return idx === -1 ? [] : this._undoStack.splice(idx);
  }

  _emitLimitWarning(code, message, { oncePerFile = false, level = 'error', throttleMs = 650 } = {}) {
    if (!message) return;
    if (oncePerFile) {
      if (this._emittedFileWarnings.has(code)) return;
      this._emittedFileWarnings.add(code);
    } else if (throttleMs > 0) {
      const now = nowMs();
      const prev = this._lastActionWarnAt.get(code) || 0;
      if (now - prev < throttleMs) return;
      this._lastActionWarnAt.set(code, now);
    }
    try {
      this._onWarning({ code, message, level });
    } catch {
      // Never let a UI toast callback break store operations
    }
  }

  _resetState(preserveOriginal = false) {
    this._emittedFileWarnings.clear();
    this._source = null;
    this._fileName = '';
    this._delimiter = ',';
    this._delimByte = 44;
    this._hasHeader = true;
    this._isBlankSheet = false;
    this._extraRows = 0;
    this._baseColCount = 0;
    this._discoveredCsvCols = 0;
    this._firstDataByteOffset = 0;
    this._totalBytes = 0;

    if (!preserveOriginal) {
      this._encoding = 'utf-8';
      this._fileFormat = 'csv';
      this._invalidUtf8Detected = false;
      this._fileHandle = null;
      this._originalSourceKind = null;
      this._originalBlob = null;
      this._originalFileName = '';
      this._originalOptions = { hasHeader: true, delimiter: 'auto', fileHandle: null };
    }

    // Indexing state
    this._pageOffsets = new Float64Array(0);
    this._pageOffsetsSab = null;
    this._indexedPageCount = 0;
    this._page0Partial = false;
    this._totalPhysicalRows = 0;
    this._estimatedTotalRows = 0;
    this._isIndexing = false;
    this._indexProgress = 0;
    this._indexingPromise = Promise.resolve();

    // Two-tier LRU cache
    this._pageCache = new Map(); // pageIdx -> { rows: string[][], byteSize: number }
    this._pageCacheBytes = 0;
    this._parsedRowLRU = new Map(); // physRow -> { row: string[], byteSize: number, pageIdx: number }
    this._parsedRowLRUExtraBytes = 0; // Only counts rows NOT currently resident in _pageCache
    this._inFlightPages = new Set();
    this._inFlightPagePromises = new Map(); // pageIdx -> Promise
    this._inFlightPageRows = new Map(); // pageIdx -> Set<physRow>
    this._pendingPrefetchPages = new Set();
    this._pendingPageRows = new Map(); // pageIdx -> Set<physRow>
    this._prefetchScheduled = false;
    this._cacheHits = 0;
    this._cacheMisses = 0;

    // Schema & EditOverlay (O(edits) sparse maps)
    this._columns = []; // Array<{ id: number, origCol: number, name: string, type: 'number'|'string'|'date', numberFormat?: 'raw'|'comma'|'currency', decimalPlaces?: number|null }>
    this._nextColId = 1;
    this._cellEdits = new Map(); // rowId -> Map<colId, string>
    this._insertedRows = new Set(); // logical rowIds >= INSERTED_ROW_BASE
    this._nextInsertedSeq = 0;
    this._deletedPhysicalRows = new Set(); // physical rowIds deleted
    this._deletedTailRows = new Set(); // virtual tail rowIds deleted

    // Concurrency epochs, version counters, tail cache, & lazy clear bitmaps
    this._filterOpSeq = 0;
    this._sortOpSeq = 0;
    this._colMutationEpoch = 0;
    this._cellEditsVersion = 0;
    this._columnsVersion = 0;
    this._tailBoundsCache = null;
    this._deletedOrigCols = new Set();
    this._clearedColBitmaps = new Map();
    this._physFormulaColOps = [];
    this._evictedPhysFormulaColOps = [];
    this._physFormulaOpSeq = 0;
    this._formulaEvalCache = new Map();
    this._formulaEvalCacheStamp = '';
    this._sortFormulaMapperCache = null;
    this._sortFormulaMapperStamp = '';
    this._canonUnfilteredMapperCache = null;
    this._canonUnfilteredMapperStamp = '';
    this._formulaPendingSet = new Set();
    this._formulaResolveQueue = new Map();
    this._formulaResolveScheduled = false;
    this._pendingDeferredReconcile = false;

    // View mapping (null => identity over 0..totalPhysicalRows-1 when unfiltered/unsorted/no row splice)
    this._filteredRowIds = null; // Uint32Array | null (sorted ascending physical IDs passing filter)
    this._insertedMatchingIds = []; // inserted rowIds passing current filter
    this._tailMatchingIds = []; // edited virtual tail rowIds passing current filter
    this._tailOffsetBase = 0; // offset added to newly appended virtual tail rows so they never collide with tail rows inside _viewMap
    this._viewMap = null; // Uint32Array | null (active view order -> rowId)
    this._unfilteredViewMap = null;
    this._unsortedViewMap = null;
    this._unsortedTailOffsetBase = 0;
    this._sortSpecs = []; // [{ col, dir }]
    this._filterMap = new Map(); // logical col -> FilterSpec
    this._globalQuery = '';

    // Undo / Redo stacks & undo-aware unsaved-progress revision tracking
    this._undoStack = [];
    this._redoStack = [];
    this._evictedUndoCount = 0;
    this._evictedBaseTime = 0;
    this._historyOriginTime = Date.now();
    this._historyVersion = 0;
    this._diffSessionCache = new Map();
    this._nextRev = 1;
    this._currentRev = 0;
    this._savedRev = 0;

    // Runtime stats
    this._lastOpName = 'idle';
    this._lastOpMs = 0;
    this._lastSortEngine = 'CPU';
  }

  // ==========================================================================
  // Opening, Encoding Transcode, Blank Sheet & Synthetic Generation
  // ==========================================================================

  getFileName() {
    return this._fileName || '';
  }

  setFileName(nextName = '') {
    const clean = nextName == null ? '' : flattenCellLineBreaks(String(nextName)).trim();
    this._fileName = clean;
    return this._fileName;
  }

  getEncoding() {
    return this._encoding;
  }

  getDelimiter() {
    return this._delimiter || ',';
  }

  getFileFormat() {
    if (this._fileFormat === 'markdown') return 'markdown';
    return this._delimiter === '\t' ? 'tsv' : 'csv';
  }

  _splitMarkdownFileRow(rawLine) {
    let line = rawLine.trim();
    const hasLeadingPipe = line.startsWith('|');
    if (hasLeadingPipe) line = line.slice(1);
    let hasTrailingPipe = false;
    const oddBackslashes = (str, idx) => {
      let c = 0;
      for (let i = idx; i >= 0 && str[i] === '\\'; i--) c++;
      return (c & 1) === 1;
    };
    const hasClosingTickRun = (str, startIdx, tickLen) => {
      for (let j = startIdx; j < str.length; j++) {
        if (str[j] === '`') {
          let end = j;
          while (end < str.length && str[end] === '`') end++;
          if (end - j === tickLen) return true;
          j = end - 1;
        }
      }
      return false;
    };
    if (line.endsWith('|') && !oddBackslashes(line, line.length - 2)) {
      hasTrailingPipe = true;
      line = line.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    let codeSpanTicks = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '`' && (codeSpanTicks > 0 || !oddBackslashes(line, i - 1))) {
        let runEnd = i;
        while (runEnd < line.length && line[runEnd] === '`') runEnd++;
        const runLen = runEnd - i;
        if (codeSpanTicks === 0) {
          if (hasClosingTickRun(line, runEnd, runLen)) {
            codeSpanTicks = runLen;
          }
        } else if (runLen === codeSpanTicks) {
          codeSpanTicks = 0;
        }
        cur += line.slice(i, runEnd);
        i = runEnd - 1;
      } else if (ch === '|' && codeSpanTicks === 0 && !oddBackslashes(line, i - 1)) {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return { cells, hasOuterPipes: hasLeadingPipe && hasTrailingPipe };
  }

  _isMarkdownFileSeparator(cells, hasOuterPipes) {
    if (!cells || cells.length === 0) return false;
    if (!hasOuterPipes && cells.length < 2) return false;
    for (let i = 0; i < cells.length; i++) {
      if (!/^:?-+:?$/.test(cells[i].trim())) return false;
    }
    return true;
  }

  _unescapeMarkdownFileCell(rawCell) {
    const s = String(rawCell ?? '').replace(/^[ \t]+|[ \t]+$/g, '');
    if (!s) return '';
    return flattenCellLineBreaks(
      s
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/&lt;(br)(?=\s|\/|>|$)/gi, '<$1')
        .replace(/&((?:amp;)+)lt;(br)(?=\s|\/|>|$)/gi, (_, amps, br) => `&${amps.slice(4)}lt;${br}`)
        .replace(/&#(32|9);/g, (_, code) => (code === '9' ? '\t' : ' '))
        .replace(/&((?:amp;)+)#(32|9);/g, (_, amps, code) => `&${amps.slice(4)}#${code};`)
        .replace(/\\([|\\`])/g, '$1')
    );
  }

  _detectPureMarkdownSample(sampleBytes, fileName = '') {
    if (!sampleBytes || sampleBytes.length === 0) return null;
    let text = rawMergeDecoder.decode(sampleBytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rawLines = text.split(/\r\n|\n|\r/);
    // If sample didn't hit EOF, drop partial trailing line
    if (sampleBytes.length >= PHASE0_SAMPLE_BYTES && rawLines.length > 2) {
      rawLines.pop();
    }
    const lines = [];
    for (let i = 0; i < rawLines.length && lines.length < 16; i++) {
      const t = rawLines[i].trim();
      if (!t || /^```/.test(t)) continue;
      lines.push(t);
    }
    if (lines.length < 2) return null;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('|')) return null;
    }
    const parsed = lines.map((l) => this._splitMarkdownFileRow(l));
    const isMdExt = /\.(md|markdown)$/i.test(fileName || '');

    if (this._isMarkdownFileSeparator(parsed[0].cells, parsed[0].hasOuterPipes)) {
      const colCount = parsed[0].cells.length;
      if (colCount < 1 || (colCount === 1 && !parsed[0].hasOuterPipes)) return null;
      return {
        colCount,
        sepIndex: 0,
        skipEmptyHeaderLine0: false,
        defaultHasHeader: false,
      };
    }

    if (this._isMarkdownFileSeparator(parsed[1].cells, parsed[1].hasOuterPipes)) {
      const colCount = parsed[1].cells.length;
      if (colCount < 1 || (colCount === 1 && !parsed[1].hasOuterPipes)) return null;
      const headerNonEmpty = parsed[0].cells.some((c) => this._unescapeMarkdownFileCell(c) !== '');
      return {
        colCount,
        sepIndex: 1,
        skipEmptyHeaderLine0: !headerNonEmpty,
        defaultHasHeader: headerNonEmpty,
      };
    }

    if (
      isMdExt &&
      parsed[0].cells.length >= 2 &&
      parsed.every((r) => r.hasOuterPipes && r.cells.length === parsed[0].cells.length)
    ) {
      return {
        colCount: parsed[0].cells.length,
        sepIndex: -1,
        skipEmptyHeaderLine0: false,
        defaultHasHeader: 'auto',
      };
    }

    return null;
  }

  async _transcodeMarkdownSourceToCsvBlob(utf8Source, mdInfo, gen) {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const total = utf8Source.totalBytes;
    const chunkSize = DEFAULT_CHUNK_SIZE;
    const csvChunks = [];
    let bufferLines = [];
    let bufferedChars = 0;
    const FLUSH_CHARS = 1024 * 1024;
    let carry = '';
    let nonEmptyIdx = 0;
    let stripBom = true;

    const flushCsv = () => {
      if (bufferLines.length === 0) return;
      csvChunks.push(encodeUtf8(bufferLines.join('\n') + '\n'));
      bufferLines = [];
      bufferedChars = 0;
    };

    const handleMdLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed || /^```/.test(trimmed)) return;
      const idx = nonEmptyIdx++;
      if (idx === 0 && mdInfo.skipEmptyHeaderLine0) return;
      const parsed = this._splitMarkdownFileRow(trimmed);
      if (idx === mdInfo.sepIndex && this._isMarkdownFileSeparator(parsed.cells, parsed.hasOuterPipes)) return;
      const rawWidth = Math.max(mdInfo.colCount || 0, parsed.cells.length);
      if (rawWidth > MAX_CSV_COLUMNS) {
        this._emitLimitWarning(
          'file-max-cols',
          `Column limit exceeded: Markdown table has ${rawWidth.toLocaleString()} columns, above the ${MAX_CSV_COLUMNS.toLocaleString()}-column (XFD) maximum (${(rawWidth - MAX_CSV_COLUMNS).toLocaleString()} excess columns were omitted).`,
          { oncePerFile: true }
        );
      }
      const width = Math.min(MAX_CSV_COLUMNS, rawWidth);
      const vals = new Array(width);
      for (let c = 0; c < width; c++) {
        let cellText = c < parsed.cells.length ? this._unescapeMarkdownFileCell(parsed.cells[c]) : '';
        if (cellText.length * 3 > MAX_CSV_FIELD_BYTES) {
          const clamped = clampStringUtf8Bytes(cellText, MAX_CSV_FIELD_BYTES);
          if (clamped.truncated) {
            cellText = clamped.text;
            this._emitLimitWarning(
              'file-field-bytes',
              `Field length limit exceeded: cell of ${(clamped.byteLength / 1048576).toFixed(2)} MB exceeds the 8 MB per-field maximum and was truncated.`,
              { oncePerFile: true }
            );
          }
        }
        vals[c] = cellText;
      }
      const csvLine = serializeCsvRow(vals, ',');
      bufferLines.push(csvLine);
      bufferedChars += csvLine.length + 1;
      if (bufferedChars >= FLUSH_CHARS) flushCsv();
    };

    for (let pos = 0; pos < total; pos += chunkSize) {
      if (gen !== this._generation) return null;
      const end = Math.min(total, pos + chunkSize);
      const rawBytes = await utf8Source.readRange(pos, end);
      if (gen !== this._generation) return null;
      let text = decoder.decode(rawBytes, { stream: end < total });
      if (stripBom && text.length > 0) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        stripBom = false;
      }
      const combined = carry + text;
      const parts = combined.split(/\r\n|\n|\r/);
      carry = end < total ? (parts.pop() ?? '') : '';
      for (let i = 0; i < parts.length; i++) {
        handleMdLine(parts[i]);
      }
      this._onProgress({
        phase: 'Parsing Markdown table',
        progress: Math.min(0.95, end / Math.max(1, total)),
        indexedBytes: end,
        totalBytes: total,
      });
      await yieldFrame();
    }

    const tail = carry + decoder.decode();
    if (tail) {
      const parts = tail.split(/\r\n|\n|\r/);
      for (let i = 0; i < parts.length; i++) {
        handleMdLine(parts[i]);
      }
    }
    flushCsv();
    return new Blob(csvChunks, { type: 'text/csv;charset=utf-8' });
  }

  async _transcodeSourceToUtf8Blob(rawSource, encoding, gen) {
    const decoder = new TextDecoder(encoding, { fatal: false });
    const isBig5 = String(encoding).toLowerCase().includes('big5');
    const sanitizeBig5 = (str) => {
      if (!isBig5 || (str.indexOf('\udf04') === -1 && str.indexOf('\udf0c') === -1)) return str;
      return str
        .replaceAll('\u0093\udf04', '\u00ca\u0304')
        .replaceAll('\u0093\udf0c', '\u00ca\u030c')
        .replaceAll('\u00b3\udf04', '\u00ea\u0304')
        .replaceAll('\u00b3\udf0c', '\u00ea\u030c');
    };
    const total = rawSource.totalBytes;
    const chunkSize = DEFAULT_CHUNK_SIZE;
    const utf8Chunks = [];
    let stripLeadingBom = true;

    for (let pos = 0; pos < total; pos += chunkSize) {
      if (gen !== this._generation) return null;
      const end = Math.min(total, pos + chunkSize);
      const rawBytes = await rawSource.readRange(pos, end);
      if (gen !== this._generation) return null;
      let text = sanitizeBig5(decoder.decode(rawBytes, { stream: end < total }));
      if (stripLeadingBom && text.length > 0) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        stripLeadingBom = false;
      }
      if (text.length > 0) {
        utf8Chunks.push(encodeUtf8(text));
      }
      this._onProgress({
        phase: `Decoding ${encoding.toUpperCase()}`,
        progress: Math.min(0.95, end / Math.max(1, total)),
        indexedBytes: end,
        totalBytes: total
      });
      await yieldFrame();
    }

    const tail = sanitizeBig5(decoder.decode());
    if (tail.length > 0) {
      let cleanTail = tail;
      if (stripLeadingBom && cleanTail.charCodeAt(0) === 0xfeff) cleanTail = cleanTail.slice(1);
      if (cleanTail.length > 0) utf8Chunks.push(encodeUtf8(cleanTail));
    }

    return new Blob(utf8Chunks, { type: 'text/csv;charset=utf-8' });
  }

  async setEncoding(encoding) {
    const target = normalizeEncoding(encoding);
    const resolved = target === 'auto' ? 'utf-8' : target;
    if (this._originalSourceKind === 'blob' && this._originalBlob) {
      const res = await this.openFile(this._originalBlob, this._originalFileName || this._fileName, {
        ...this._originalOptions,
        encoding: target
      });
      if (res && res.superseded) {
        return {
          encoding: this._encoding,
          reloaded: false,
          superseded: true,
          rowCount: this.getRowCount(),
          invalidUtf8: this._invalidUtf8Detected
        };
      }
      await this._indexingPromise;
      return {
        encoding: this._encoding,
        reloaded: true,
        rowCount: this.getRowCount(),
        invalidUtf8: this._invalidUtf8Detected
      };
    }
    this._encoding = resolved;
    return { encoding: this._encoding, reloaded: false, rowCount: this.getRowCount(), invalidUtf8: false };
  }

  isBlankSheet() {
    return this._isBlankSheet;
  }

  hasUnsavedChanges() {
    return this._currentRev !== this._savedRev;
  }

  markSaved() {
    this._savedRev = this._currentRev;
  }

  isFilterActive() {
    return this._isFilterActive();
  }

  _isFilterActive() {
    return this._filterMap.size > 0 || Boolean(this._globalQuery);
  }

  _getBaseViewRowCount() {
    if (this._viewMap !== null) return this._viewMap.length;
    if (this._isIndexing) return this._estimatedTotalRows + this._insertedRows.size - this._deletedPhysicalRows.size;
    return Math.max(0, this._totalPhysicalRows + this._insertedRows.size - this._deletedPhysicalRows.size);
  }

  _appendInitialVirtualRunway() {
    this._baseColCount = this._columns.length;
    this._discoveredCsvCols = this._columns.length;
    this._extraRows = INITIAL_TAIL_ROWS;
    const targetCols = Math.min(MAX_GRID_COLS, Math.max(this._baseColCount + INITIAL_TAIL_COLS, 26));
    while (this._columns.length < targetCols) {
      this._columns.push({
        id: this._nextColId++,
        origCol: -1,
        name: '',
        type: 'string',
        autoType: 'string',
        autoBinaryBool: false,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: false,
        isTrailing: true
      });
    }
  }

  _widenBaseColCount(nextCsvColCount) {
    const prevDiscovered = this._discoveredCsvCols || 0;
    const targetCsvCols = Math.min(MAX_GRID_COLS, nextCsvColCount | 0);
    if (!(targetCsvCols > prevDiscovered)) return [];
    const newlyWidenedCols = [];
    let mutated = false;
    for (let origIdx = prevDiscovered; origIdx < targetCsvCols; origIdx++) {
      if (this._deletedOrigCols.has(origIdx)) continue;
      if (this._columns.some((c) => c && c.origCol === origIdx)) continue;
      const insertAt = Math.min(this._baseColCount, this._columns.length);
      const trailingIdx = this._columns.findIndex(
        (c, idx) => idx >= this._baseColCount && c && c.isTrailing && c.origCol < 0 && !c.concatSpec && c.name === ''
      );
      if (trailingIdx !== -1) {
        const tc = this._columns[trailingIdx];
        tc.origCol = origIdx;
        tc.isTrailing = false;
        if (tc.autoType === undefined) tc.autoType = 'string';
        if (tc.autoBinaryBool === undefined) tc.autoBinaryBool = false;
        if (tc.typeManual === undefined) tc.typeManual = false;
        if (trailingIdx > insertAt) {
          this._columns.splice(trailingIdx, 1);
          this._columns.splice(insertAt, 0, tc);
          newlyWidenedCols.push(insertAt);
        } else {
          newlyWidenedCols.push(trailingIdx);
        }
        mutated = true;
      } else if (this._columns.length < MAX_GRID_COLS) {
        const newColDef = {
          id: this._nextColId++,
          origCol: origIdx,
          name: '',
          type: 'string',
          autoType: 'string',
          autoBinaryBool: false,
          typeManual: false,
          numberFormat: 'raw',
          decimalPlaces: null,
          isBinaryBool: false,
          isTrailing: false
        };
        this._columns.splice(insertAt, 0, newColDef);
        newlyWidenedCols.push(insertAt);
        mutated = true;
      }
      this._baseColCount = Math.min(this._columns.length, this._baseColCount + 1);
    }
    this._discoveredCsvCols = targetCsvCols;
    const minTotalCols = Math.min(MAX_GRID_COLS, Math.max(this._baseColCount + INITIAL_TAIL_COLS, 26));
    while (this._columns.length < minTotalCols) {
      this._columns.push({
        id: this._nextColId++,
        origCol: -1,
        name: '',
        type: 'string',
        autoType: 'string',
        autoBinaryBool: false,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: false,
        isTrailing: true
      });
      mutated = true;
    }
    if (mutated) {
      this._columnsVersion++;
      this._viewVersion++;
    }
    return newlyWidenedCols;
  }

  async createBlank(cols = 26, rows = 200, fileName = '') {
    const t0 = nowMs();
    this._openAttemptSeq++;
    this._generation++;
    this._resetState(false);

    const cCount = Math.max(26, Math.min(MAX_GRID_COLS, cols | 0));
    const rCount = Math.max(100, Math.min(MAX_GRID_ROWS, rows | 0));

    this._isBlankSheet = true;
    this._originalSourceKind = 'blank';
    this._source = null;
    this._fileName = fileName == null ? '' : flattenCellLineBreaks(String(fileName)).trim();
    this._delimiter = ',';
    this._delimByte = 44;
    this._hasHeader = false;
    this._totalBytes = 0;
    this._indexedPageCount = 0;
    this._isIndexing = false;
    this._indexProgress = 1;
    this._indexingPromise = Promise.resolve();
    this._totalPhysicalRows = 0;
    this._estimatedTotalRows = 0;
    this._baseColCount = 0;
    this._extraRows = rCount;

    this._columns = new Array(cCount);
    for (let c = 0; c < cCount; c++) {
      this._columns[c] = {
        id: this._nextColId++,
        origCol: -1,
        name: '',
        type: 'string',
        autoType: 'string',
        autoBinaryBool: false,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: false,
        isTrailing: true
      };
    }

    this._lastOpName = 'newBlank';
    this._lastOpMs = nowMs() - t0;
    this._onInvalidate();
    return { ...this.getRuntimeStats(), rowCount: this.getRowCount(), colCount: this.getColCount() };
  }

  ensureCapacity(minGridRows, minGridCols) {
    let changed = false;

    const reqCols = Math.ceil(minGridCols || 0);
    if (reqCols > this._columns.length && this._columns.length < MAX_GRID_COLS) {
      const nextCols = Math.min(MAX_GRID_COLS, Math.max(reqCols, this._columns.length + 16));
      for (let c = this._columns.length; c < nextCols; c++) {
        this._columns.push({
          id: this._nextColId++,
          origCol: -1,
          name: '',
          type: 'string',
          autoType: 'string',
          autoBinaryBool: false,
          typeManual: false,
          numberFormat: 'raw',
          decimalPlaces: null,
          isBinaryBool: false,
          isTrailing: true
        });
      }
      changed = true;
    }

    if (!this._isFilterActive() && minGridRows > 0) {
      const base = this._getBaseViewRowCount();
      const maxExtra = Math.max(0, MAX_GRID_ROWS - base);
      const neededExtra = Math.min(maxExtra, Math.ceil(minGridRows) - base);
      if (neededExtra > this._extraRows) {
        this._extraRows = neededExtra;
        changed = true;
      }
    }

    if (changed) {
      this._onInvalidate('expand');
    }
    return changed;
  }

  _getTailUsedBounds() {
    const cacheKey = `${this._viewVersion}:${this._cellEditsVersion}:${this._columnsVersion}:${this._baseColCount}`;
    if (this._tailBoundsCache && this._tailBoundsCache.key === cacheKey) {
      return this._tailBoundsCache.value;
    }
    const colIdToIdx = new Map();
    let hasNamedHeaders = false;
    let maxUsedCol = this._isBlankSheet ? -1 : this._baseColCount - 1;
    for (let c = 0; c < this._columns.length; c++) {
      const colDef = this._columns[c];
      colIdToIdx.set(colDef.id, c);
      if (colDef.name !== '') {
        hasNamedHeaders = true;
        if (c > maxUsedCol) maxUsedCol = c;
      } else if (!colDef.isTrailing && c > maxUsedCol) {
        maxUsedCol = c;
      }
    }
    let maxEditedTailOffset = -1;
    let hasAnyData = false;
    for (const [rowId, rowEdits] of this._cellEdits.entries()) {
      const isTail = isVirtualTailRowId(rowId);
      if (!isTail && !isInsertedRowId(rowId) && this._deletedPhysicalRows.has(rowId)) continue;
      for (const [colId, val] of rowEdits.entries()) {
        if (val === '' || val == null) continue;
        const colIdx = colIdToIdx.get(colId);
        if (colIdx === undefined) continue;
        hasAnyData = true;
        if (colIdx > maxUsedCol) maxUsedCol = colIdx;
        if (isTail) {
          const off = virtualTailOffset(rowId);
          if (off > maxEditedTailOffset) maxEditedTailOffset = off;
        }
      }
    }
    const value = {
      maxEditedTailOffset,
      maxUsedRow: maxEditedTailOffset,
      maxUsedCol,
      hasNamedHeaders,
      hasAnyData
    };
    this._tailBoundsCache = { key: cacheKey, value };
    return value;
  }

  _getBlankUsedBounds() {
    return this._getTailUsedBounds();
  }

  hasHeader() {
    for (let c = 0; c < this._columns.length; c++) {
      if (this._columns[c].name !== '') return true;
    }
    return false;
  }

  async setHasHeader(nextHasHeader) {
    const wantHeader = Boolean(nextHasHeader);
    if (this._columns.length === 0) return this.getRuntimeStats();

    // Zero-allocation fast path ONLY for huge (> 250k rows) completely pristine raw files with no history/mutations/sort/filter,
    // keeping _viewMap === null (0 MB) on multi-million-row raw files.
    const isPristineDataset = (
      this._currentRev === 0 &&
      this._savedRev === 0 &&
      this._undoStack.length === 0 &&
      this._redoStack.length === 0 &&
      (this._evictedUndoCount || 0) === 0 &&
      this._cellEdits.size === 0 &&
      this._insertedRows.size === 0 &&
      this._deletedPhysicalRows.size === 0 &&
      this._deletedTailRows.size === 0 &&
      this._clearedColBitmaps.size === 0 &&
      this._deletedOrigCols.size === 0 &&
      this._viewMap === null &&
      !this._columns.some((c) => c && (c.concatSpec || c.typeManual || (!c.isTrailing && c.origCol < 0)))
    );
    if (
      !this._isBlankSheet &&
      isPristineDataset &&
      this._totalPhysicalRows > 250_000 &&
      this._originalSourceKind === 'blob' &&
      this._originalBlob &&
      this._sortSpecs.length === 0 &&
      !this._isFilterActive()
    ) {
      const stats = await this.openFile(this._originalBlob, this._originalFileName || this._fileName || 'data.csv', {
        ...(this._originalOptions || {}),
        hasHeader: wantHeader,
        encoding: this._encoding || 'auto',
      });
      return { ...stats, reloadedDataset: true };
    }

    const prevHasHeader = this._hasHeader;
    const colAutoTypes = [];
    const snapshotAutoTypesBefore = new Map();
    for (let c = 0; c < this._columns.length; c++) {
      const cd = this._columns[c];
      if (!cd.typeManual) {
        snapshotAutoTypesBefore.set(cd.id, {
          prevType: cd.type,
          prevAutoType: cd.autoType,
          prevBinary: Boolean(cd.isBinaryBool),
        });
      }
    }

    if (!wantHeader) {
      if (!this.hasHeader()) {
        this._hasHeader = false;
        return { ...this.getRuntimeStats(), noOp: true };
      }
      const headerEdits = [];
      const colRenames = [];
      for (let c = 0; c < this._columns.length; c++) {
        const cd = this._columns[c];
        if (cd.name !== '') {
          headerEdits.push({ viewRow: 0, col: c, value: cd.name });
          colRenames.push({
            colId: cd.id,
            prevName: cd.name,
            nextName: '',
            prevTrailing: cd.isTrailing,
          });
        }
      }
      const undoBaseRev = this._nextRev;
      const prevRevBefore = this._currentRev;
      this._compoundUndoGuardRev = undoBaseRev;
      let subEntries;
      try {
        const insRowId = this.insertRow(0, { canonicalTop: true });
        if (insRowId === false) return this.getRuntimeStats();
        if (headerEdits.length > 0) {
          this.setCellsBatch(headerEdits, 'Demote header to Row 1', { canonicalFormulas: true });
        }
        subEntries = this._spliceUndoSince(undoBaseRev);
      } finally {
        if (this._compoundUndoGuardRev === undoBaseRev) this._compoundUndoGuardRev = 0;
      }

      for (let i = 0; i < colRenames.length; i++) {
        const cd = this._columns.find((x) => x.id === colRenames[i].colId);
        if (cd) cd.name = '';
      }
      this._hasHeader = false;

      for (let c = 0; c < this._columns.length; c++) {
        const cd = this._columns[c];
        if (cd.typeManual) continue;
        const before = snapshotAutoTypesBefore.get(cd.id);
        const autoRes = this._inferSingleColAutoType(c);
        cd.type = autoRes.type;
        cd.autoType = autoRes.type;
        cd.isBinaryBool = autoRes.isBinaryBool;
        cd.autoBinaryBool = autoRes.isBinaryBool;
        if (
          before &&
          (cd.type !== before.prevType || cd.autoType !== before.prevAutoType || Boolean(cd.isBinaryBool) !== before.prevBinary)
        ) {
          colAutoTypes.push({
            colId: cd.id,
            ...before,
            nextType: cd.type,
            nextAutoType: cd.autoType,
            nextBinary: Boolean(cd.isBinaryBool),
          });
        }
      }

      this._currentRev = prevRevBefore;
      this._pushUndo({
        type: 'headerRowMode',
        label: 'Treat header as Row 1',
        summary: `${colRenames.length} col${colRenames.length === 1 ? '' : 's'}`,
        changeCount: Math.max(1, colRenames.length),
        prevHasHeader,
        nextHasHeader: false,
        colRenames,
        colAutoTypes,
        subEntries,
      });
      this._columnsVersion++;
      this._viewVersion++;
      this._onInvalidate();
      return { ...this.getRuntimeStats(), inPlace: true };
    }

    // wantHeader === true: Promote Data Row 1 (viewRow = 0) into Column Headers
    let row0RawVals = null;
    if (this.getRowCount() > 0 && this._columns.length > 0) {
      await this.ensureRangeLoaded(0, 0);
      const row0Mat = await this.readRangeCells(0, 0, 0, this._columns.length - 1, { raw: true });
      row0RawVals = row0Mat && row0Mat[0] ? row0Mat[0] : null;
    }
    const row0Names = new Array(this._columns.length);
    let nonEmptyHeaderCount = 0;
    for (let c = 0; c < this._columns.length; c++) {
      const raw = row0RawVals
        ? row0RawVals[c]
        : (this.getRowCount() > 0 ? this.getRawCell(0, c) : '');
      let clean = raw === LOADING_SENTINEL || raw == null ? '' : flattenCellLineBreaks(String(raw)).trim();
      if (clean.length * 3 > MAX_CSV_FIELD_BYTES) {
        const clamped = clampStringUtf8Bytes(clean, MAX_CSV_FIELD_BYTES);
        if (clamped.truncated) clean = clamped.text;
      }
      row0Names[c] = clean;
      if (clean !== '') nonEmptyHeaderCount++;
    }
    if (nonEmptyHeaderCount === 0) {
      return { ...this.getRuntimeStats(), emptyRow1: true };
    }

    const colRenames = [];
    for (let c = 0; c < this._columns.length; c++) {
      const cd = this._columns[c];
      const nextName = row0Names[c];
      if (cd.name !== nextName || (nextName !== '' && cd.isTrailing)) {
        colRenames.push({
          colId: cd.id,
          prevName: cd.name,
          nextName,
          prevTrailing: cd.isTrailing,
        });
      }
    }

    const undoBaseRev = this._nextRev;
    const prevRevBefore = this._currentRev;
    this._compoundUndoGuardRev = undoBaseRev;
    let subEntries;
    try {
      if (this.getRowCount() > 0) {
        this.deleteRows(0, 0);
      }
      subEntries = this._spliceUndoSince(undoBaseRev);
    } finally {
      if (this._compoundUndoGuardRev === undoBaseRev) this._compoundUndoGuardRev = 0;
    }

    for (let i = 0; i < colRenames.length; i++) {
      const r = colRenames[i];
      const cd = this._columns.find((x) => x.id === r.colId);
      if (cd) {
        cd.name = r.nextName;
        if (r.nextName !== '') cd.isTrailing = false;
      }
    }
    this._hasHeader = this.hasHeader();

    if (this.getRowCount() > 0 && !this.isRowLoaded(0)) {
      await this.ensureRangeLoaded(0, Math.min(this.getRowCount() - 1, 32));
    }
    for (let c = 0; c < this._columns.length; c++) {
      const cd = this._columns[c];
      if (cd.typeManual) continue;
      const before = snapshotAutoTypesBefore.get(cd.id);
      const maxSample = Math.min(this.getRowCount(), 128);
      let hasAnyDataSample = false;
      for (let r = 0; r < maxSample; r++) {
        if (!this.isRowLoaded(r)) continue;
        const v = this.getCell(r, c);
        if (v !== '' && v !== LOADING_SENTINEL) {
          hasAnyDataSample = true;
          break;
        }
      }
      const autoRes = hasAnyDataSample
        ? this._inferSingleColAutoType(c)
        : { type: 'string', isBinaryBool: false };
      cd.type = autoRes.type;
      cd.autoType = autoRes.type;
      cd.isBinaryBool = autoRes.isBinaryBool;
      cd.autoBinaryBool = autoRes.isBinaryBool;
      if (
        before &&
        (cd.type !== before.prevType || cd.autoType !== before.prevAutoType || Boolean(cd.isBinaryBool) !== before.prevBinary)
      ) {
        colAutoTypes.push({
          colId: cd.id,
          ...before,
          nextType: cd.type,
          nextAutoType: cd.autoType,
          nextBinary: Boolean(cd.isBinaryBool),
        });
      }
    }

    this._currentRev = prevRevBefore;
    this._pushUndo({
      type: 'headerRowMode',
      label: 'Use Row 1 as headers',
      summary: `${nonEmptyHeaderCount} col${nonEmptyHeaderCount === 1 ? '' : 's'}`,
      changeCount: Math.max(1, colRenames.length),
      prevHasHeader,
      nextHasHeader: this._hasHeader,
      colRenames,
      colAutoTypes,
      subEntries,
    });
    this._columnsVersion++;
    this._viewVersion++;
    this._onInvalidate();
    return { ...this.getRuntimeStats(), inPlace: true };
  }

  _isLiveOsFileBlob(blob) {
    return Boolean(
      blob &&
      ((typeof File !== 'undefined' && blob instanceof File) ||
        typeof blob.lastModified === 'number')
    );
  }

  async _pinBlobChunked(srcBlob) {
    const total = srcBlob.size;
    const step = 8 * 1024 * 1024;
    const parts = [];
    for (let off = 0; off < total; off += step) {
      const end = Math.min(total, off + step);
      // Do NOT swap srcBlob mid-loop on NotReadableError; abort cleanly instead of splicing two versions.
      const ab = await srcBlob.slice(off, end).arrayBuffer();
      parts.push(new Blob([ab]));
    }
    return new Blob(parts, { type: srcBlob.type || 'text/plain' });
  }

  async pinLiveSourceBlobIfNeeded() {
    if (this._indexingPromise) {
      await this._indexingPromise;
    }
    const curBlob = this._source ? this._source.blob : null;
    if (this._isLiveOsFileBlob(curBlob)) {
      const pinned = await this._pinBlobChunked(curBlob);
      this._source = ByteRangeSource.fromBlob(pinned, this._fileName, this._fileHandle);
      if (this._originalBlob === curBlob) {
        this._originalBlob = pinned;
      }
    }
    const origBlob = this._originalBlob;
    if (origBlob && origBlob !== curBlob && this._isLiveOsFileBlob(origBlob)) {
      try {
        this._originalBlob = await this._pinBlobChunked(origBlob);
      } catch {
        // Leave stale _originalBlob unpinned so Save / Save-As using valid in-memory _source.blob is not blocked.
      }
    }
  }

  async openFile(fileOrBlob, fileName = 'data.csv', options = {}) {
    const { hasHeader = 'auto', delimiter = 'auto', encoding = 'auto', exactRowCountHint = null, fileHandle = null } = options || {};
    const t0 = nowMs();
    const safeFileName = fileName == null ? '' : flattenCellLineBreaks(String(fileName)).trim();

    // Pre-read and validate initial sample BEFORE mutating _generation or resetting current sheet state,
    // so malicious binary payloads are rejected cleanly without wiping an open spreadsheet.
    const openSeq = ++this._openAttemptSeq;
    const isSuperseded = () => openSeq !== this._openAttemptSeq;
    let backingBlob = fileOrBlob;
    let rawSource = ByteRangeSource.fromBlob(backingBlob, safeFileName, fileHandle);
    const sampleEnd = Math.min(PHASE0_SAMPLE_BYTES, rawSource.totalBytes);
    let sample;
    try {
      sample = await rawSource.readRange(0, sampleEnd);
    } catch (err) {
      if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
      throw err;
    }
    if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };

    const reqEnc = normalizeEncoding(encoding);
    const detected = detectEncodingFromSample(sample, sampleEnd < rawSource.totalBytes);
    let chosenEnc = reqEnc === 'auto' ? detected.encoding : reqEnc;

    const rawSafety = inspectBinaryOrNonTextSample(sample, {
      allowUtf16: reqEnc === 'auto' || chosenEnc === 'utf-16le' || chosenEnc === 'utf-16be',
      allowIso2022Esc: reqEnc === 'auto' || chosenEnc === 'iso-2022-jp'
    });
    if (rawSafety.isBinary) {
      throw new Error(`Blocked binary data (${rawSafety.reason}). RFC 4180 CSV only allows passive text.`);
    }
    if (reqEnc === 'auto' && rawSafety.detectedUtf16) {
      chosenEnc = rawSafety.detectedUtf16;
    }

    // Snapshot <= 64 MB local File handles immediately into an immutable browser-owned Blob
    // (larger > 64 MB local File handles are pinned across 4 MB chunks during Phase-1 indexing).
    const isLiveOsFile =
      this._isLiveOsFileBlob(backingBlob) &&
      backingBlob.size > 0 &&
      backingBlob.size <= DETACH_LOCAL_FILE_MAX_BYTES;
    if (isLiveOsFile) {
      let ab;
      try {
        ab = await backingBlob.arrayBuffer();
      } catch (err) {
        if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
        if (isStaleFileReferenceError(err) && fileHandle && typeof fileHandle.getFile === 'function') {
          try {
            const refreshed = await fileHandle.getFile();
            if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
            backingBlob = refreshed;
            ab = await refreshed.arrayBuffer();
          } catch (retryErr) {
            if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
            throw retryErr;
          }
        } else {
          throw err;
        }
      }
      if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
      backingBlob = new Blob([ab], { type: backingBlob.type || 'text/plain' });
      rawSource = ByteRangeSource.fromBlob(backingBlob, safeFileName, fileHandle);
    }

    // Run non-UTF-8 transcoding, post-transcode binary inspection, and Markdown transcoding BEFORE resetting active session.
    let activeSource = rawSource;
    if (chosenEnc !== 'utf-8') {
      const preGen = this._generation;
      let utf8Blob;
      try {
        utf8Blob = await this._transcodeSourceToUtf8Blob(rawSource, chosenEnc, preGen);
      } catch (err) {
        if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
        throw err;
      }
      if (!utf8Blob || isSuperseded()) {
        return { ...this.getRuntimeStats(), superseded: true };
      }
      activeSource = ByteRangeSource.fromBlob(utf8Blob, safeFileName, fileHandle);
      const utf8SampleEnd = Math.min(PHASE0_SAMPLE_BYTES, activeSource.totalBytes);
      try {
        sample = await activeSource.readRange(0, utf8SampleEnd);
      } catch (err) {
        if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
        throw err;
      }
      if (isSuperseded()) {
        return { ...this.getRuntimeStats(), superseded: true };
      }
      const utf8Safety = inspectBinaryOrNonTextSample(sample, {
        allowUtf16: false,
        allowIso2022Esc: chosenEnc === 'iso-2022-jp'
      });
      if (utf8Safety.isBinary) {
        throw new Error(`Blocked binary data after ${chosenEnc.toUpperCase()} decode (${utf8Safety.reason}).`);
      }
    }

    let effectiveHasHeader = hasHeader;
    let effectiveDelimiter = delimiter;
    const mdInfo = (delimiter === 'auto' || !delimiter)
      ? this._detectPureMarkdownSample(sample, safeFileName)
      : null;
    if (mdInfo) {
      const preGen = this._generation;
      let csvBlob;
      try {
        csvBlob = await this._transcodeMarkdownSourceToCsvBlob(activeSource, mdInfo, preGen);
      } catch (err) {
        if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
        throw err;
      }
      if (!csvBlob || isSuperseded()) {
        return { ...this.getRuntimeStats(), superseded: true };
      }
      activeSource = ByteRangeSource.fromBlob(csvBlob, safeFileName, fileHandle);
      const csvSampleEnd = Math.min(PHASE0_SAMPLE_BYTES, activeSource.totalBytes);
      try {
        sample = await activeSource.readRange(0, csvSampleEnd);
      } catch (err) {
        if (isSuperseded()) return { ...this.getRuntimeStats(), superseded: true };
        throw err;
      }
      if (isSuperseded()) {
        return { ...this.getRuntimeStats(), superseded: true };
      }
      effectiveDelimiter = ',';
      if (hasHeader === 'auto') {
        effectiveHasHeader = mdInfo.defaultHasHeader;
      }
    }

    const prevSession = this._captureSessionSnapshot();
    const gen = ++this._generation;
    this._resetState(true);
    this._prevSessionSnapshot = prevSession;

    try {
      this._fileHandle = fileHandle || null;
      this._originalSourceKind = 'blob';
      this._originalBlob = backingBlob;
      this._originalFileName = safeFileName;
      this._originalOptions = { hasHeader, delimiter, fileHandle: fileHandle || null };

      this._encoding = chosenEnc;
      this._invalidUtf8Detected = chosenEnc === 'utf-8' ? detected.invalidUtf8 : false;
      this._fileFormat = mdInfo ? 'markdown' : null;

      this._source = activeSource;
      this._fileName = safeFileName;
      this._totalBytes = activeSource.totalBytes;

      this._initFromSample(
        sample,
        {
          hasHeader: effectiveHasHeader,
          delimiter: effectiveDelimiter,
          isEof: sample.length >= activeSource.totalBytes,
          exactRowCountHint: mdInfo ? null : exactRowCountHint
        },
        gen
      );
      if (!this._fileFormat) {
        this._fileFormat = this._delimiter === '\t' ? 'tsv' : 'csv';
      }
      if (!this._isIndexing) {
        this._prevSessionSnapshot = null;
      }
      this._lastOpName = 'openFile';
      this._lastOpMs = nowMs() - t0;
      this._onInvalidate('file-opened');
      return this.getRuntimeStats();
    } catch (err) {
      if (gen === this._generation && prevSession) {
        this._restoreSessionSnapshot(prevSession);
        this._onInvalidate('index-error-restored');
      }
      throw err;
    }
  }

  _initFromSample(sample, { hasHeader, delimiter, isEof, exactRowCountHint = null }, gen) {
    if (this._totalBytes === 0 || sample.length === 0) {
      let emptyDelim = (delimiter && delimiter !== 'auto') ? String(delimiter) : ',';
      if ((delimiter === 'auto' || !delimiter) && /\.(tsv|tab)$/i.test(this._fileName || '')) {
        emptyDelim = '\t';
      }
      this._delimiter = emptyDelim;
      this._delimByte = emptyDelim.charCodeAt(0) || 44;
      this._hasHeader = false;
      this._baseColCount = 0;
      this._appendInitialVirtualRunway();
      this._pageOffsets = new Float64Array([0]);
      this._indexedPageCount = 0;
      this._totalPhysicalRows = 0;
      this._estimatedTotalRows = 0;
      this._isIndexing = false;
      this._indexProgress = 1;
      this._indexingPromise = Promise.resolve();
      return;
    }

    const resolvedInputDelim = (delimiter === 'auto' || !delimiter) && /\.(tsv|tab)$/i.test(this._fileName || '')
      ? '\t'
      : delimiter;

    const p0 = parseFirstPage(sample, {
      hasHeader,
      delimiter: resolvedInputDelim,
      pageSize: this._pageSize,
      isEof
    });

    if ((p0.maxRawCols || 0) > MAX_CSV_COLUMNS) {
      this._emitLimitWarning(
        'file-max-cols',
        `Column limit exceeded: file has ${p0.maxRawCols.toLocaleString()} columns, above the ${MAX_CSV_COLUMNS.toLocaleString()}-column (XFD) maximum (${(p0.maxRawCols - MAX_CSV_COLUMNS).toLocaleString()} excess columns were omitted).`,
        { oncePerFile: true }
      );
    }
    if ((p0.truncatedFields || 0) > 0) {
      this._emitLimitWarning(
        'file-field-bytes',
        `Field length limit exceeded: cell of ${((p0.maxFieldBytes || MAX_CSV_FIELD_BYTES) / 1048576).toFixed(2)} MB exceeds the 8 MB per-field maximum and was truncated.`,
        { oncePerFile: true }
      );
    }

    this._hasHeader = p0.hasHeader !== undefined ? Boolean(p0.hasHeader) : Boolean(hasHeader);
    this._delimiter = p0.delimiter;
    this._delimByte = p0.delimByte;
    this._firstDataByteOffset = p0.firstDataByteOffset;

    this._columns = new Array(p0.colCount);
    for (let c = 0; c < p0.colCount; c++) {
      const detectedType = p0.columnTypes[c] || 'string';
      const detectedBinary = Boolean(p0.binaryCols && p0.binaryCols[c]);
      this._columns[c] = {
        id: this._nextColId++,
        origCol: c,
        name: this._hasHeader ? (p0.headerRow[c] !== undefined ? p0.headerRow[c] : '') : '',
        type: detectedType,
        autoType: detectedType,
        autoBinaryBool: detectedBinary,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: detectedBinary
      };
    }
    this._appendInitialVirtualRunway();

    // Cache Page 0 immediately for instant first paint.
    if (p0.rows.length > 0) {
      this._putPage(0, p0.rows);
      const phase0SeedCap = Math.min(4096, this._parsedRowLruCap);
      for (let i = 0; i < p0.rows.length && i < phase0SeedCap; i++) {
        this._putParsedRow(i, p0.rows[i], 0);
      }
    }

    if (isEof && p0.nextPageByteOffset >= this._totalBytes) {
      // Entire file fit in Page 0 (<= pageSize rows)
      this._pageOffsets = new Float64Array([p0.firstDataByteOffset, this._totalBytes]);
      this._indexedPageCount = p0.rows.length > 0 ? 1 : 0;
      this._totalPhysicalRows = p0.rows.length;
      this._estimatedTotalRows = p0.rows.length;
      this._isIndexing = false;
      this._indexProgress = 1;
      this._indexingPromise = Promise.resolve();
      this._onProgress({
        phase: 'complete',
        progress: 1,
        indexedBytes: this._totalBytes,
        totalBytes: this._totalBytes,
        indexedRows: this._totalPhysicalRows
      });
      return;
    }

    // Phase-0 multi-page warmup: index and cache up to 4 complete pages already sitting in the 256 KB sample buffer.
    const warmupOffsets = [p0.firstDataByteOffset];
    let warmupPageCount = 0;
    let warmupNextOffset = p0.firstDataByteOffset;
    if (p0.rows.length >= this._pageSize) {
      warmupOffsets.push(p0.nextPageByteOffset);
      warmupPageCount = 1;
      warmupNextOffset = p0.nextPageByteOffset;
      const maxWarmupPages = 4;
      while (warmupPageCount < maxWarmupPages && warmupNextOffset < sample.length) {
        const extra = parseRowsInSlice(sample, this._delimByte, warmupNextOffset, this._pageSize, isEof);
        if ((extra.maxRawCols || 0) > MAX_CSV_COLUMNS) {
          this._emitLimitWarning(
            'file-max-cols',
            `Column limit exceeded: file has ${extra.maxRawCols.toLocaleString()} columns, above the ${MAX_CSV_COLUMNS.toLocaleString()}-column (XFD) maximum (${(extra.maxRawCols - MAX_CSV_COLUMNS).toLocaleString()} excess columns were omitted).`,
            { oncePerFile: true }
          );
        }
        if ((extra.truncatedFields || 0) > 0) {
          this._emitLimitWarning(
            'file-field-bytes',
            `Field length limit exceeded: cell of ${((extra.maxFieldBytes || MAX_CSV_FIELD_BYTES) / 1048576).toFixed(2)} MB exceeds the 8 MB per-field maximum and was truncated.`,
            { oncePerFile: true }
          );
        }
        if (extra.rows.length === 0) break;
        const isComplete = extra.rows.length >= this._pageSize;
        if (!isComplete && !isEof) break;
        const pIdx = warmupPageCount;
        let maxWarmupCols = this._discoveredCsvCols;
        for (let i = 0; i < extra.rows.length; i++) {
          if (extra.rows[i].length > maxWarmupCols) maxWarmupCols = extra.rows[i].length;
        }
        if (maxWarmupCols > this._discoveredCsvCols) {
          this._widenBaseColCount(maxWarmupCols);
        }
        this._putPage(pIdx, extra.rows);
        const baseRow = pIdx * this._pageSize;
        const phase0SeedCap = Math.min(4096, this._parsedRowLruCap);
        for (let i = 0; i < extra.rows.length && baseRow + i < phase0SeedCap; i++) {
          this._putParsedRow(baseRow + i, extra.rows[i], pIdx);
        }
        warmupNextOffset = extra.nextOffset;
        warmupOffsets.push(warmupNextOffset);
        warmupPageCount++;
        if (isEof && warmupNextOffset >= this._totalBytes) break;
      }
    } else {
      warmupOffsets.push(p0.nextPageByteOffset);
      warmupNextOffset = p0.nextPageByteOffset;
    }

    this._pageOffsets = new Float64Array(warmupOffsets);
    this._indexedPageCount = warmupPageCount;
    this._page0Partial = p0.rows.length < this._pageSize;
    const bodyBytes = Math.max(0, this._totalBytes - p0.firstDataByteOffset);
    const hasExactHint = Number.isInteger(exactRowCountHint) && exactRowCountHint >= 0;
    this._estimatedTotalRows = hasExactHint
      ? exactRowCountHint
      : Math.max(
          warmupPageCount * this._pageSize + (warmupPageCount === 0 ? p0.rows.length : 0),
          Math.round(bodyBytes / p0.avgRowBytes)
        );
    this._totalPhysicalRows = this._estimatedTotalRows;
    this._isIndexing = true;
    this._indexProgress = Math.min(0.99, warmupNextOffset / Math.max(1, this._totalBytes));

    this._onProgress({
      phase: 'phase0',
      progress: this._indexProgress,
      indexedBytes: warmupNextOffset,
      totalBytes: this._totalBytes,
      indexedRows: Math.max(p0.rows.length, warmupPageCount * this._pageSize)
    });

    // Launch non-blocking single-pass parallel finite-transducer indexing.
    this._indexingPromise = this._runBackgroundIndexing(gen);
  }

  async _runLenientNewlineIndex(gen, startOffset, totalBytes) {
    const chunkSize = DEFAULT_CHUNK_SIZE;
    const checkpoints = startOffset < totalBytes ? [startOffset] : [];
    let rowsCompleted = 0;
    let prevCr = false;

    for (let pos = startOffset; pos < totalBytes; pos += chunkSize) {
      if (gen !== this._generation) return null;
      const end = Math.min(totalBytes, pos + chunkSize);
      const bytes = await this._source.readRange(pos, end);
      if (gen !== this._generation) return null;
      const len = bytes.length;
      for (let i = 0; i < len; i++) {
        const b = bytes[i];
        if (prevCr) {
          prevCr = false;
          if (b === 10) {
            if (pos + i + 1 < totalBytes) {
              rowsCompleted++;
              if (rowsCompleted % this._pageSize === 0) checkpoints.push(pos + i + 1);
            }
            continue;
          }
          if (pos + i < totalBytes) {
            rowsCompleted++;
            if (rowsCompleted % this._pageSize === 0) checkpoints.push(pos + i);
          }
        }
        if (b === 10) {
          if (pos + i + 1 < totalBytes) {
            rowsCompleted++;
            if (rowsCompleted % this._pageSize === 0) checkpoints.push(pos + i + 1);
          }
        } else if (b === 13) {
          if (i + 1 < len) {
            const nextPos = bytes[i + 1] === 10 ? pos + i + 2 : pos + i + 1;
            if (bytes[i + 1] === 10) i++;
            if (nextPos < totalBytes) {
              rowsCompleted++;
              if (rowsCompleted % this._pageSize === 0) checkpoints.push(nextPos);
            }
          } else {
            prevCr = true;
          }
        }
      }
      await yieldFrame();
    }

    if (prevCr && totalBytes > startOffset) {
      // trailing CR at EOF doesn't start a new row
    }
    const totalPhysicalRows = startOffset >= totalBytes ? 0 : rowsCompleted + 1;
    const expectedCheckpoints = totalPhysicalRows === 0 ? 1 : Math.ceil(totalPhysicalRows / this._pageSize) + 1;
    const arr = new Float64Array(expectedCheckpoints);
    for (let i = 0; i < checkpoints.length && i < expectedCheckpoints - 1; i++) {
      arr[i] = checkpoints[i];
    }
    arr[expectedCheckpoints - 1] = totalBytes;
    let maxPageBytes = 0;
    for (let i = 0; i < expectedCheckpoints - 1; i++) {
      const span = arr[i + 1] - arr[i];
      if (span > maxPageBytes) maxPageBytes = span;
    }
    return {
      pageOffsets: arr,
      totalPhysicalRows,
      pageCount: totalPhysicalRows === 0 ? 0 : expectedCheckpoints - 1,
      maxPageBytes
    };
  }

  async _runBackgroundIndexing(gen) {
    const startOffset = this._firstDataByteOffset;
    const totalBytes = this._totalBytes;
    const bodyLen = totalBytes - startOffset;
    if (bodyLen <= 0) {
      this._isIndexing = false;
      this._indexProgress = 1;
      return;
    }

    const chunkSize = DEFAULT_CHUNK_SIZE;
    const chunkCount = Math.ceil(bodyLen / chunkSize);
    const stitcher = new TransducerStitcher(startOffset, totalBytes, this._pageSize);
    const pendingResults = new Map();
    let nextToStitch = 0;
    let indexedBytes = startOffset;
    let lastNotify = nowMs();

    // For > 64 MB local OS File handles, piggyback on Phase-1's sequential 4 MB chunk scan to pin
    // every chunk into browser-managed Blob storage (composite Blob, zero contiguous ArrayBuffer limit)
    // so mid-editing operations and saving over the same filename never fail regardless of file size.
    let shouldPinLiveFile = Boolean(
      this._source &&
      this._source.blob &&
      ((typeof File !== 'undefined' && this._source.blob instanceof File) ||
        typeof this._source.blob.lastModified === 'number')
    );
    let pinnedHeadBlob = null;
    const pinnedChunkBlobs = shouldPinLiveFile ? new Array(chunkCount) : null;
    if (shouldPinLiveFile && startOffset > 0) {
      try {
        const headBytes = await this._source.readRange(0, startOffset);
        pinnedHeadBlob = new Blob([headBytes]);
      } catch {
        shouldPinLiveFile = false;
      }
      if (gen !== this._generation) return;
    }

    const processStitch = () => {
      while (pendingResults.has(nextToStitch)) {
        const res = pendingResults.get(nextToStitch);
        pendingResults.delete(nextToStitch);
        stitcher.pushChunk(res);
        indexedBytes += res.byteLength;
        nextToStitch++;
      }
      // Incrementally expose newly discovered page checkpoints so scrolling works during indexing!
      const checkpoints = stitcher.pageOffsetsList;
      if (checkpoints.length > this._indexedPageCount + 1) {
        const partial = new Float64Array(checkpoints.length);
        for (let i = 0; i < checkpoints.length; i++) partial[i] = checkpoints[i];
        this._pageOffsets = partial;
        this._indexedPageCount = checkpoints.length - 1;
        this._onInvalidate('index-progress');
      }
    };

    const runMainThreadChunks = async (jobs) => {
      for (const j of jobs) {
        if (gen !== this._generation) return;
        if (j.chunkIndex < nextToStitch || pendingResults.has(j.chunkIndex)) continue;
        const bytes = await this._source.readRange(j.cStart, j.cEnd);
        if (gen !== this._generation) return;
        if (shouldPinLiveFile && pinnedChunkBlobs && !pinnedChunkBlobs[j.chunkIndex]) {
          try {
            pinnedChunkBlobs[j.chunkIndex] = new Blob([bytes]);
          } catch {
            shouldPinLiveFile = false;
          }
        }
        const res = scanChunkTransducer(bytes, j.chunkIndex, this._delimByte);
        pendingResults.set(j.chunkIndex, res);
        processStitch();
        const progress = Math.min(0.99, indexedBytes / Math.max(1, totalBytes));
        this._indexProgress = progress;
        const now = nowMs();
        if (now - lastNotify > 60) {
          lastNotify = now;
          this._onProgress({
            phase: 'indexing',
            progress,
            indexedBytes,
            totalBytes,
            indexedRows: stitcher.getIndexedRowCount()
          });
        }
        await yieldFrame();
      }
    };

    try {
      // Bound in-flight chunks to 2x workerCount so peak transient memory stays strictly O(workers).
      const windowSize = Math.max(2, this._workerCount * 2);
      for (let base = 0; base < chunkCount; base += windowSize) {
        if (gen !== this._generation) return;
        const endIdx = Math.min(chunkCount, base + windowSize);
        const jobs = [];
        for (let ci = base; ci < endIdx; ci++) {
          const cStart = startOffset + ci * chunkSize;
          const cEnd = Math.min(totalBytes, cStart + chunkSize);
          jobs.push({ chunkIndex: ci, cStart, cEnd });
        }

        if (this._pool.supported) {
          try {
            // Read each chunk on the main thread and transfer the buffer zero-copy into workers.
            // This preserves full multicore CPU scanning while eliminating Worker File/HTTP-403 failures.
            const workerJobs = [];
            for (const j of jobs) {
              if (gen !== this._generation) return;
              const bytes = await this._source.readRange(j.cStart, j.cEnd);
              if (gen !== this._generation) return;
              if (shouldPinLiveFile && pinnedChunkBlobs && !pinnedChunkBlobs[j.chunkIndex]) {
                try {
                  pinnedChunkBlobs[j.chunkIndex] = new Blob([bytes]);
                } catch {
                  shouldPinLiveFile = false;
                }
              }
              const transferableBuf =
                bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                  ? bytes.buffer
                  : bytes.slice().buffer;
              workerJobs.push({
                msg: {
                  type: 'indexChunk',
                  chunkIndex: j.chunkIndex,
                  delimByte: this._delimByte,
                  buffer: transferableBuf
                },
                transfer: [transferableBuf]
              });
            }

            await this._pool.runBatch(workerJobs, (res, i) => {
              if (gen !== this._generation) return;
              pendingResults.set(jobs[i].chunkIndex, res);
              processStitch();
              const progress = Math.min(0.99, indexedBytes / Math.max(1, totalBytes));
              this._indexProgress = progress;
              const now = nowMs();
              if (now - lastNotify > 60) {
                lastNotify = now;
                this._onProgress({
                  phase: 'indexing',
                  progress,
                  indexedBytes,
                  totalBytes,
                  indexedRows: stitcher.getIndexedRowCount()
                });
              }
            });
          } catch (workerErr) {
            if (gen !== this._generation) return;
            this._pool.disable(workerErr && workerErr.message ? workerErr.message : String(workerErr));
            // Re-read and scan any chunks in this window that didn't finish before the worker failed.
            await runMainThreadChunks(jobs);
          }
        } else {
          await runMainThreadChunks(jobs);
        }
      }

      if (gen !== this._generation) return;
      let fin = stitcher.finalize();

      // RFC 4180 Security Considerations: reject mid-file binary NUL injection (polyglot CSV+binary payloads).
      if (fin.nulBytes > 0) {
        const msg = 'Blocked mid-file binary data (NUL 0x00 bytes detected). RFC 4180 CSV only allows passive text.';
        if (this._prevSessionSnapshot) {
          const resumed = this._restoreSessionSnapshot(this._prevSessionSnapshot);
          this._onProgress({ phase: 'error', progress: 0, error: msg, restored: true });
          this._onInvalidate('index-error-restored');
          if (resumed) await resumed;
        } else {
          this._resetState(false);
          this._isBlankSheet = true;
          this._originalSourceKind = 'blank';
          this._hasHeader = false;
          this._extraRows = 200;
          this._appendInitialVirtualRunway();
          this._onProgress({ phase: 'error', progress: 0, error: msg });
          this._onInvalidate('index-error');
        }
        return;
      }

      // Guard against malformed CSVs with a stray unbalanced quote swallowing remaining lines.
      if (fin.unclosedQuoteAtEof && (fin.totalPhysicalRows < Math.max(this._pageSize, this._estimatedTotalRows * 0.25) || fin.maxPageBytes > MAX_CSV_PAGE_BYTES)) {
        const lenient = await this._runLenientNewlineIndex(gen, startOffset, totalBytes);
        if (gen !== this._generation) return;
        if (lenient && lenient.totalPhysicalRows > fin.totalPhysicalRows) {
          console.warn('[TurnixVeloxField] Detected unbalanced quote at EOF; recovered rows using lenient newline index:', lenient.totalPhysicalRows);
          fin = lenient;
        }
      }

      // Reject oversized zero-newline / giant-record memory bombs (> MAX_CSV_PAGE_BYTES per page).
      if (fin.maxPageBytes > MAX_CSV_PAGE_BYTES) {
        const msg = `Blocked oversized CSV record/page (${Math.round(fin.maxPageBytes / 1048576)} MB > 32 MB safety limit).`;
        if (this._prevSessionSnapshot) {
          const resumed = this._restoreSessionSnapshot(this._prevSessionSnapshot);
          this._onProgress({ phase: 'error', progress: 0, error: msg, restored: true });
          this._onInvalidate('index-error-restored');
          if (resumed) await resumed;
        } else {
          this._resetState(false);
          this._isBlankSheet = true;
          this._originalSourceKind = 'blank';
          this._hasHeader = false;
          this._extraRows = 200;
          this._appendInitialVirtualRunway();
          this._onProgress({ phase: 'error', progress: 0, error: msg });
          this._onInvalidate('index-error');
        }
        return;
      }

      this._prevSessionSnapshot = null;

      // Swap _source and _originalBlob to the browser-locked composite Blob now that safety checks passed.
      if (shouldPinLiveFile && pinnedChunkBlobs) {
        try {
          let allPresent = true;
          for (let ci = 0; ci < chunkCount; ci++) {
            if (!pinnedChunkBlobs[ci]) {
              allPresent = false;
              break;
            }
          }
          if (allPresent) {
            const parts = pinnedHeadBlob ? [pinnedHeadBlob, ...pinnedChunkBlobs] : pinnedChunkBlobs;
            const fullPinnedBlob = new Blob(parts, { type: 'text/plain' });
            if (fullPinnedBlob.size === totalBytes) {
              const prevBlob = this._source ? this._source.blob : null;
              this._source = ByteRangeSource.fromBlob(fullPinnedBlob, this._fileName, this._fileHandle);
              if (this._originalBlob === prevBlob) {
                this._originalBlob = fullPinnedBlob;
              }
            }
          }
        } catch {
          // Retain existing source with FileSystemFileHandle auto-refresh
        }
      }
      // Independently pin _originalBlob for >64 MB non-UTF-8 and Markdown files where _source.blob was transcoded.
      if (
        this._originalBlob &&
        (!this._source || this._originalBlob !== this._source.blob) &&
        this._isLiveOsFileBlob(this._originalBlob)
      ) {
        try {
          const pinnedOrig = await this._pinBlobChunked(this._originalBlob);
          if (gen === this._generation) {
            this._originalBlob = pinnedOrig;
          }
        } catch {
          // Leave unpinned if OS file was already invalidated
        }
      }

      if ((fin.rawMaxCols || 0) > MAX_CSV_COLUMNS) {
        this._emitLimitWarning(
          'file-max-cols',
          `Column limit exceeded: file has ${fin.rawMaxCols.toLocaleString()} columns, above the ${MAX_CSV_COLUMNS.toLocaleString()}-column (XFD) maximum (${(fin.rawMaxCols - MAX_CSV_COLUMNS).toLocaleString()} excess columns were omitted).`,
          { oncePerFile: true }
        );
      }
      if ((fin.maxFieldBytes || 0) > MAX_CSV_FIELD_BYTES + 2) {
        this._emitLimitWarning(
          'file-field-bytes',
          `Field length limit exceeded: cell of ${(fin.maxFieldBytes / 1048576).toFixed(2)} MB exceeds the 8 MB per-field maximum and will be truncated.`,
          { oncePerFile: true }
        );
      }

      if (fin.maxCols > this._discoveredCsvCols) {
        const widenedCols = this._widenBaseColCount(fin.maxCols);
        if (Array.isArray(widenedCols) && widenedCols.length > 0) {
          for (let i = 0; i < widenedCols.length; i++) {
            const c = widenedCols[i];
            const def = this._columns[c];
            if (!def || def.typeManual) continue;
            const autoRes = this._inferSingleColAutoType(c);
            def.type = autoRes.type;
            def.autoType = autoRes.type;
            def.isBinaryBool = autoRes.isBinaryBool;
            def.autoBinaryBool = autoRes.isBinaryBool;
          }
        }
      }

      // Store finalized pageOffsets in SharedArrayBuffer when crossOriginIsolated === true.
      if (this._sharedMemoryEnabled) {
        const sab = new SharedArrayBuffer(fin.pageOffsets.byteLength);
        const view = new Float64Array(sab);
        view.set(fin.pageOffsets);
        this._pageOffsetsSab = sab;
        this._pageOffsets = view;
      } else {
        this._pageOffsetsSab = null;
        this._pageOffsets = fin.pageOffsets;
      }

      this._indexedPageCount = fin.pageCount;
      this._totalPhysicalRows = fin.totalPhysicalRows;
      this._estimatedTotalRows = fin.totalPhysicalRows;
      this._isIndexing = false;
      this._indexProgress = 1;
      {
        const finalRows = fin.totalPhysicalRows;
        const isOobPhysId = (rid) =>
          typeof rid === 'number' && rid >= finalRows && !isInsertedRowId(rid) && !isVirtualTailRowId(rid);
        const remapOobPhysId = (rid) =>
          ((VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + (rid - finalRows)) >>> 0);

        const editsToRemap = [];
        for (const [rid, rowEdits] of this._cellEdits.entries()) {
          if (isOobPhysId(rid)) editsToRemap.push([rid, rowEdits]);
        }
        if (editsToRemap.length > 0) {
          for (let i = 0; i < editsToRemap.length; i++) {
            const [rid, rowEdits] = editsToRemap[i];
            const newRid = remapOobPhysId(rid);
            this._cellEdits.delete(rid);
            const existing = this._cellEdits.get(newRid);
            if (existing) {
              for (const [cid, val] of rowEdits.entries()) {
                existing.set(cid, val);
              }
            } else {
              this._cellEdits.set(newRid, rowEdits);
            }
          }
          this._cellEditsVersion++;
        }

        if (this._deletedPhysicalRows.size > 0) {
          for (const rid of this._deletedPhysicalRows) {
            if (rid >= finalRows) this._deletedPhysicalRows.delete(rid);
          }
        }

        const remapViewArr = (arr) => {
          if (!arr) return;
          for (let i = 0; i < arr.length; i++) {
            if (isOobPhysId(arr[i])) arr[i] = remapOobPhysId(arr[i]);
          }
        };
        remapViewArr(this._viewMap);
        remapViewArr(this._unfilteredViewMap);
        remapViewArr(this._unsortedViewMap);

        if (this._filteredRowIds !== null) {
          let hasOob = false;
          for (let i = 0; i < this._filteredRowIds.length; i++) {
            if (isOobPhysId(this._filteredRowIds[i])) {
              hasOob = true;
              break;
            }
          }
          if (hasOob) {
            const kept = [];
            for (let i = 0; i < this._filteredRowIds.length; i++) {
              const id = this._filteredRowIds[i];
              if (isOobPhysId(id)) {
                const newRid = remapOobPhysId(id);
                if (!this._tailMatchingIds.includes(newRid)) {
                  this._tailMatchingIds.push(newRid);
                }
              } else {
                kept.push(id);
              }
            }
            this._filteredRowIds = Uint32Array.from(kept);
          }
        }

        const allUndoEntries = [...this._undoStack, ...this._redoStack];
        for (let idx = 0; idx < allUndoEntries.length; idx++) {
          const e = allUndoEntries[idx];
          if (!e) continue;
          if (Array.isArray(e.subEntries) && e.subEntries.length > 0) {
            allUndoEntries.push(...e.subEntries);
          }
          let mutated = false;
          const remapRowIdList = (list) => {
            if (!Array.isArray(list)) return;
            for (let i = 0; i < list.length; i++) {
              const ch = list[i];
              if (ch && isOobPhysId(ch.rowId)) {
                ch.rowId = remapOobPhysId(ch.rowId);
                mutated = true;
              }
            }
          };
          remapRowIdList(e.changes);
          if (e.type === 'pasteBlock' && e.rowIds) {
            for (let i = 0; i < e.rowIds.length; i++) {
              if (isOobPhysId(e.rowIds[i])) {
                e.rowIds[i] = remapOobPhysId(e.rowIds[i]);
                e._rowIdToOff = null;
                mutated = true;
              }
            }
          }
          remapRowIdList(e.tailCleared);
          remapRowIdList(e.tailCellDeltas);
          remapRowIdList(e.formulaRewrites);
          remapRowIdList(e.srcChanges);
          remapRowIdList(e.newEdits);
          remapRowIdList(e.newColEdits);
          if (Array.isArray(e.entries)) {
            for (let i = 0; i < e.entries.length; i++) {
              const be = e.entries[i];
              if (be && isOobPhysId(be.rowId)) {
                be.rowId = remapOobPhysId(be.rowId);
                be.isTail = true;
                mutated = true;
              }
            }
          }
          if (isOobPhysId(e.anchorRowId)) {
            e.anchorRowId = remapOobPhysId(e.anchorRowId);
            mutated = true;
          }
          if (Array.isArray(e.colEntries)) {
            for (let j = 0; j < e.colEntries.length; j++) {
              const ce = e.colEntries[j];
              if (!ce || !Array.isArray(ce.prevEdits)) continue;
              let ceMutated = false;
              for (let k = 0; k < ce.prevEdits.length; k++) {
                const pe = ce.prevEdits[k];
                if (pe && isOobPhysId(pe.rowId)) {
                  pe.rowId = remapOobPhysId(pe.rowId);
                  ceMutated = true;
                  mutated = true;
                }
              }
              if (ceMutated) delete ce._prevByRowId;
            }
          }
          if (mutated) {
            delete e._byRowId;
            delete e._tailDeltaByRowId;
            delete e._tailByRowId;
            delete e._prevByRowId;
          }
        }
        this._diffSessionCache.clear();
      }
      if (this._clearedColBitmaps.size > 0) {
        const finalRows = fin.totalPhysicalRows;
        const keepBytes = Math.ceil(finalRows / 8);
        const remBits = finalRows & 7;
        const tailMask = remBits === 0 ? 0xFF : ((1 << remBits) - 1);
        for (const bm of this._clearedColBitmaps.values()) {
          if (!bm) continue;
          if (finalRows <= 0) {
            bm.fill(0);
            continue;
          }
          if (keepBytes <= bm.length) {
            if (remBits !== 0 && keepBytes > 0) {
              bm[keepBytes - 1] &= tailMask;
            }
            for (let b = keepBytes; b < bm.length; b++) {
              bm[b] = 0;
            }
          }
        }
      }
      if (this._page0Partial) {
        const p0Entry = this._pageCache.get(0);
        const purgeLimit = Math.max(p0Entry ? p0Entry.rows.length : 0, this._pageSize);
        if (p0Entry) {
          this._pageCache.delete(0);
          this._pageCacheBytes = Math.max(0, this._pageCacheBytes - p0Entry.byteSize);
        }
        for (let i = 0; i < purgeLimit; i++) {
          const lr = this._parsedRowLRU.get(i);
          if (lr) {
            this._parsedRowLRU.delete(i);
            if (!lr.inPageCache) this._parsedRowLRUExtraBytes = Math.max(0, this._parsedRowLRUExtraBytes - lr.byteSize);
          }
        }
        this._page0Partial = false;
      }

      this._onProgress({
        phase: 'complete',
        progress: 1,
        indexedBytes: totalBytes,
        totalBytes,
        indexedRows: fin.totalPhysicalRows
      });
      this._onInvalidate('index-complete');
    } catch (err) {
      if (gen !== this._generation) return;
      const msg = err && err.message ? err.message : String(err);
      if (this._prevSessionSnapshot) {
        const resumed = this._restoreSessionSnapshot(this._prevSessionSnapshot);
        this._onProgress({
          phase: 'error',
          progress: 0,
          error: msg,
          restored: true
        });
        this._onInvalidate('index-error-restored');
        if (resumed) await resumed;
        return;
      }
      this._isIndexing = false;
      this._onProgress({
        phase: 'error',
        progress: this._indexProgress,
        error: msg
      });
      this._onInvalidate('index-error');
    }
  }

  async generateSyntheticDataset(rowCount = 1_000_000) {
    const t0 = nowMs();
    const count = Math.max(0, Math.floor(rowCount));
    const rowsPerChunk = Math.max(1000, Math.min(50000, Math.ceil(count / Math.max(1, this._workerCount * 4))));
    const jobs = [];
    for (let startRow = 0; startRow < count; startRow += rowsPerChunk) {
      const endRow = Math.min(count, startRow + rowsPerChunk);
      jobs.push({
        msg: {
          type: 'generateChunk',
          startRow,
          endRow,
          includeHeader: startRow === 0
        }
      });
    }

    const generateFallbackChunks = async () => {
      const REGIONS = ['North America', 'Europe', 'Asia-Pacific', 'Latin America', 'Middle East'];
      const CATS = ['Cloud Software', 'Electronics', 'Industrial', 'Healthcare', 'Consumer Goods'];
      const PRODS = [
        'Analytics Suite', 'Vault KMS Pro', 'Data Sync API', 'IAM Enterprise',
        'Edge Router X4', 'Display Hub 4K', 'Quantum SSD 2TB', 'Thermal Cam S2',
        'Laser Gauge M5', 'Smart Sensor Hub', 'Hydraulic Pump V2', 'PLC Core Mini',
        'Pulse Monitor', 'Lab Centrifuge', 'Aero Backpack'
      ];
      const STATUSES = ['Completed', 'Completed', 'Shipped', 'Processing', 'Pending', 'Cancelled', 'Refunded'];
      const out = [encodeUtf8('OrderID,Timestamp,Region,Category,Product,UnitPrice,Quantity,DiscountPct,Revenue,Status\n')];
      const batchSize = 20000;
      let seed = 0x9e3779b9;
      const nextRand = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed >>> 0;
      };
      for (let start = 0; start < count; start += batchSize) {
        const end = Math.min(count, start + batchSize);
        const lines = new Array(end - start);
        for (let i = start; i < end; i++) {
          const r1 = nextRand();
          const r2 = nextRand();
          const yr = 2024 + (r1 % 3);
          const mo = String((r1 >>> 4) % 12 + 1).padStart(2, '0');
          const dy = String((r1 >>> 8) % 28 + 1).padStart(2, '0');
          const hr = String((r1 >>> 13) % 24).padStart(2, '0');
          const mn = String((r2 % 60)).padStart(2, '0');
          const sc = String(((r2 >>> 6) % 60)).padStart(2, '0');
          const reg = REGIONS[(r1 >>> 18) % REGIONS.length];
          const catIdx = (r2 >>> 12) % CATS.length;
          const prod = PRODS[(catIdx * 3 + ((r2 >>> 16) % 3)) % PRODS.length];
          const q = ((r2 >>> 20) % 50) + 1;
          const p = (25 + ((r1 ^ r2) % 150000) / 100);
          const d = ((r2 >>> 26) % 5) * 5;
          const rev = (p * q * (1 - d / 100)).toFixed(2);
          const st = STATUSES[(r1 >>> 24) % STATUSES.length];
          lines[i - start] = `${100001 + i},${yr}-${mo}-${dy}T${hr}:${mn}:${sc}Z,${reg},${CATS[catIdx]},${prod},${p.toFixed(2)},${q},${d},${rev},${st}`;
        }
        if (lines.length > 0) out.push(encodeUtf8(lines.join('\n') + '\n'));
        if (end < count) await yieldFrame();
      }
      return out;
    };

    let chunks;
    if (count === 0) {
      chunks = [encodeUtf8('OrderID,Timestamp,Region,Category,Product,UnitPrice,Quantity,DiscountPct,Revenue,Status\n')];
    } else if (this._pool.supported) {
      try {
        const results = await this._pool.runBatch(jobs);
        chunks = results.map((r) => new Uint8Array(r.buffer));
      } catch (err) {
        this._pool.disable(err && err.message ? err.message : String(err));
        chunks = await generateFallbackChunks();
      }
    } else {
      chunks = await generateFallbackChunks();
    }

    let totalBytes = 0;
    for (let i = 0; i < chunks.length; i++) totalBytes += chunks[i].byteLength;

    const blob = new Blob(chunks, { type: 'text/csv;charset=utf-8' });
    // Release chunk refs promptly after Blob wraps them.
    chunks.length = 0;

    const generateMs = nowMs() - t0;
    await this.openFile(blob, `synthetic_${count}.csv`, { hasHeader: true, delimiter: ',', exactRowCountHint: count });
    this._lastOpName = 'generateSyntheticDataset';
    this._lastOpMs = generateMs;
    return { generateMs, totalBytes, rowCount: count };
  }

  // ==========================================================================
  // Synchronous Viewport Read API (Never Blocks Render Loop)
  // ==========================================================================

  getRowCount() {
    const base = this._getBaseViewRowCount();
    if (this._isFilterActive()) return base;
    return base + this._extraRows;
  }

  getDataRowCount() {
    const base = this._getBaseViewRowCount();
    if (this._isFilterActive()) return base;
    const { maxEditedTailOffset } = this._getTailUsedBounds();
    return base + (maxEditedTailOffset >= this._tailOffsetBase ? (maxEditedTailOffset - this._tailOffsetBase + 1) : 0);
  }

  getDataColCount() {
    const { maxUsedCol } = this._getTailUsedBounds();
    return Math.max(this._isBlankSheet ? 0 : this._baseColCount, maxUsedCol + 1);
  }

  getTotalPhysicalRows() {
    return this._isIndexing ? this._estimatedTotalRows : this._totalPhysicalRows;
  }

  getColCount() {
    return this._columns.length;
  }

  getHeaders() {
    return this._columns.map((c) => c.name);
  }

  getColumnTypes() {
    return this._columns.map((c) => c.type);
  }

  getColumnManualFlags() {
    return this._columns.map((c) => Boolean(c.typeManual));
  }

  getColumnTypeSetting(col) {
    if (col < 0 || col >= this._columns.length) return 'auto';
    const def = this._columns[col];
    return def.typeManual ? (def.type || 'string') : 'auto';
  }

  _inferSingleColAutoType(col) {
    const def = this._columns[col];
    if (!def) return { type: 'string', isBinaryBool: false };
    const maxSample = Math.min(this._getCanonicalUnfilteredRowCount(), 128);
    const shouldRewriteTargetPhys =
      !this._isFormulaEnabledCol(def) &&
      this._physFormulaColOps.length > 0 &&
      (!def.concatSpec || def.concatFormulaBaseOpId !== undefined);
    const targetMinOpId = def.concatSpec ? (def.concatFormulaBaseOpId | 0) : 0;
    const readTargetRaw = (uRow) => {
      const v = this._peekCanonicalRawCellForFormula(uRow, col, null);
      if (v === LOADING_SENTINEL || v == null || v === '') return v;
      if (shouldRewriteTargetPhys && v.length > 1 && v.charCodeAt(0) === 61 && v.slice(1).trim().length > 0) {
        const rowId = this._getRowIdForCanonicalUnfilteredRow(uRow);
        const rowEdits = rowId !== -1 ? this._cellEdits.get(rowId) : null;
        if (!(rowEdits && rowEdits.has(def.id))) {
          return this._rewritePhysFormulaString(v, def, targetMinOpId);
        }
      }
      return v;
    };
    const sampleRows = [];
    let hasFormula = false;
    for (let r = 0; r < maxSample; r++) {
      const val = readTargetRaw(r);
      if (val !== '' && val !== LOADING_SENTINEL && val != null) {
        if (!hasFormula && val.length > 1 && val.charCodeAt(0) === 61 && val.slice(1).trim().length > 0) {
          hasFormula = true;
        }
        sampleRows.push([val]);
      }
    }
    if (sampleRows.length > 0) {
      if (hasFormula) {
        const colCount = Math.min(this._columns.length, Math.max(col + 1, this.getDataColCount()));
        const fullRows = [];
        for (let r = 0; r < maxSample; r++) {
          const tVal = readTargetRaw(r);
          if (tVal === LOADING_SENTINEL) {
            fullRows.push([]);
            continue;
          }
          const rowArr = new Array(colCount);
          for (let c = 0; c < colCount; c++) {
            const v = c === col ? tVal : this._peekCanonicalRawCellForFormula(r, c, null);
            rowArr[c] = (v === LOADING_SENTINEL || v == null) ? '' : v;
          }
          fullRows.push(rowArr);
        }
        const inferred = inferColumnTypes(fullRows, colCount)[col] || 'string';
        const bin = inferBinaryBoolCols(fullRows, colCount)[col] || false;
        return { type: inferred, isBinaryBool: bin };
      }
      const inferred = inferColumnTypes(sampleRows, 1)[0] || 'string';
      const bin = inferBinaryBoolCols(sampleRows, 1)[0] || false;
      return { type: inferred, isBinaryBool: bin };
    }
    return {
      type: def.autoType || 'string',
      isBinaryBool: Boolean(def.autoBinaryBool)
    };
  }

  async setColumnType(cols, nextType) {
    const raw = String(nextType || 'auto').trim().toLowerCase();
    const valid = (raw === 'string' || raw === 'text')
      ? 'string'
      : (raw === 'number' || raw === 'date' || raw === 'boolean' ? raw : 'auto');
    const indices = typeof cols === 'number' ? [cols] : (cols ? Array.from(cols) : []);
    let changed = false;
    let needsFilterRefresh = false;
    let needsSortRefresh = false;

    for (let i = 0; i < indices.length; i++) {
      const c = indices[i] | 0;
      if (c < 0 || c >= this._columns.length) continue;
      const def = this._columns[c];
      const prevType = def.type;
      const prevFormulaOk = this._isFormulaEnabledCol(def);
      const prevManual = Boolean(def.typeManual);
      const prevBin = Boolean(def.isBinaryBool);

      if (valid === 'auto') {
        const autoRes = this._inferSingleColAutoType(c);
        def.type = autoRes.type;
        def.isBinaryBool = autoRes.isBinaryBool;
        def.typeManual = false;
      } else {
        def.type = valid;
        def.isBinaryBool = valid === 'boolean';
        def.typeManual = true;
      }

      if (def.type !== prevType || def.typeManual !== prevManual || def.isBinaryBool !== prevBin) {
        if (!prevFormulaOk && this._isFormulaEnabledCol(def) && def.concatSpec && def.concatFormulaBaseOpId === undefined) {
          def.concatFormulaBaseOpId = this._physFormulaOpSeq;
        }
        changed = true;
        if (def.type !== 'number' && def.viz?.mode && def.viz.mode !== 'none') {
          def._savedViz = { ...def.viz };
          def.viz = { mode: 'none', palette: def.viz.palette };
        }
        if (this._filterMap.has(c)) needsFilterRefresh = true;
        if (this._sortSpecs.some((s) => s.col === c)) needsSortRefresh = true;
      }
    }

    if (!changed) return false;
    this._viewVersion++;

    if (needsFilterRefresh) {
      await this.applyFilters();
    } else if (needsSortRefresh) {
      await this._executeSort();
      this._onInvalidate();
    } else {
      this._onInvalidate();
    }
    return true;
  }

  getColumnFormat(col) {
    if (col < 0 || col >= this._columns.length) return 'raw';
    return this._columns[col].numberFormat || 'raw';
  }

  getColumnFormats() {
    return this._columns.map((c) => c.numberFormat || 'raw');
  }

  setColumnFormat(cols, format) {
    const valid = format === 'comma' || format === 'currency' ? format : 'raw';
    const indices = typeof cols === 'number' ? [cols] : (cols ? Array.from(cols) : []);
    let changed = false;
    for (let i = 0; i < indices.length; i++) {
      const c = indices[i] | 0;
      if (c < 0 || c >= this._columns.length) continue;
      if ((this._columns[c].numberFormat || 'raw') !== valid) {
        this._columns[c].numberFormat = valid;
        changed = true;
      }
    }
    if (changed) this._onInvalidate();
    return changed;
  }

  getColumnDecimalPlaces(col) {
    if (col < 0 || col >= this._columns.length) return null;
    const d = this._columns[col].decimalPlaces;
    return typeof d === 'number' && Number.isFinite(d) ? d : null;
  }

  getColumnDecimalPlacesList() {
    return this._columns.map((c) => (typeof c.decimalPlaces === 'number' && Number.isFinite(c.decimalPlaces) ? c.decimalPlaces : null));
  }

  getColumnBinaryFlags() {
    return this._columns.map((c) => Boolean(c.isBinaryBool));
  }

  setColumnDecimalPlaces(cols, places) {
    const valid = places === null || places === undefined
      ? null
      : Math.max(0, Math.min(10, Math.round(Number(places))));
    if (valid !== null && !Number.isFinite(valid)) return false;
    const indices = typeof cols === 'number' ? [cols] : (cols ? Array.from(cols) : []);
    let changed = false;
    for (let i = 0; i < indices.length; i++) {
      const c = indices[i] | 0;
      if (c < 0 || c >= this._columns.length) continue;
      const cur = typeof this._columns[c].decimalPlaces === 'number' ? this._columns[c].decimalPlaces : null;
      if (cur !== valid) {
        this._columns[c].decimalPlaces = valid;
        changed = true;
      }
    }
    if (changed) this._onInvalidate();
    return changed;
  }

  // ==========================================================================
  // Per-Column Data Visualization (Heatmap Color Scales & Inline Bar Charts)
  // ==========================================================================

  static VIZ_MODES = ['none', 'heatmap', 'bar', 'bar-only'];
  static VIZ_PALETTES = ['blue', 'green', 'orange', 'red', 'teal', 'red-green', 'green-red', 'blue-red'];
  static DEFAULT_VIZ_CYCLE_PALETTES = ['blue', 'green', 'orange', 'teal', 'red'];

  _parseVizNumeric(raw) {
    if (raw == null || raw === '' || raw === LOADING_SENTINEL) return NaN;
    const fast = parseNumericValue(raw);
    if (!Number.isNaN(fast)) return fast;
    const s = String(raw).trim();
    if (!s) return NaN;
    const negParen = s.charCodeAt(0) === 40 && s.charCodeAt(s.length - 1) === 41;
    const inner = negParen ? s.slice(1, -1) : s;
    const cleaned = inner.replace(/^(?:HK|US|NT|CA|AU)?[$¥€£₩]/, '').replace(/[,%\s]/g, '');
    if (!cleaned) return NaN;
    const n = parseNumericValue(cleaned);
    if (Number.isNaN(n)) return NaN;
    return negParen ? -Math.abs(n) : n;
  }

  _defaultPaletteForCol(col) {
    let numRank = 0;
    for (let i = 0; i < col && i < this._columns.length; i++) {
      if (this._columns[i].type === 'number') numRank++;
    }
    const list = LazyCsvStore.DEFAULT_VIZ_CYCLE_PALETTES;
    return list[numRank % list.length];
  }

  getColumnViz(col) {
    if (col < 0 || col >= this._columns.length) return { mode: 'none', palette: 'blue' };
    const v = this._columns[col].viz;
    if (!v || !v.mode || v.mode === 'none') {
      return { mode: 'none', palette: (v && v.palette) || this._defaultPaletteForCol(col) };
    }
    return { mode: v.mode, palette: v.palette || this._defaultPaletteForCol(col) };
  }

  getColumnVizList() {
    return this._columns.map((_, idx) => this.getColumnViz(idx));
  }

  hasAnyActiveColumnViz() {
    for (let c = 0; c < this._columns.length; c++) {
      const v = this._columns[c].viz;
      if (v && v.mode && v.mode !== 'none') return true;
    }
    return false;
  }

  setColumnViz(cols, spec) {
    const indices = typeof cols === 'number' ? [cols] : (cols ? Array.from(cols) : []);
    const modeIn = typeof spec === 'string' ? spec : spec?.mode;
    const paletteIn = typeof spec === 'object' && spec !== null ? spec.palette : undefined;

    let changed = false;
    for (let i = 0; i < indices.length; i++) {
      const c = indices[i] | 0;
      if (c < 0 || c >= this._columns.length) continue;
      const def = this._columns[c];
      const cur = this.getColumnViz(c);
      const nextMode = modeIn !== undefined
        ? (LazyCsvStore.VIZ_MODES.includes(modeIn) ? modeIn : 'none')
        : cur.mode;
      const nextPalette = paletteIn !== undefined && LazyCsvStore.VIZ_PALETTES.includes(paletteIn)
        ? paletteIn
        : (def._savedViz?.palette || cur.palette || this._defaultPaletteForCol(c));

      if (cur.mode !== nextMode || cur.palette !== nextPalette) {
        if (nextMode !== 'none') {
          def._savedViz = { mode: nextMode, palette: nextPalette };
        } else if (cur.mode !== 'none') {
          def._savedViz = { mode: cur.mode, palette: cur.palette };
        }
        def.viz = { mode: nextMode, palette: nextPalette };
        changed = true;
      }
      if (nextMode !== 'none') {
        this._ensureColumnVizStats(c, 0, 64);
      }
    }
    if (changed) this._onInvalidate();
    return changed;
  }

  cycleColumnViz(col) {
    if (col < 0 || col >= this._columns.length) return { mode: 'none', palette: 'blue' };
    const cur = this.getColumnViz(col);
    const order = LazyCsvStore.VIZ_MODES;
    const idx = order.indexOf(cur.mode);
    const nextMode = order[(idx + 1) % order.length];
    const palette = cur.palette || this._defaultPaletteForCol(col);
    this.setColumnViz([col], { mode: nextMode, palette });
    return this.getColumnViz(col);
  }

  toggleNumericColumnsViz(preferredMode = 'auto') {
    if (this.hasAnyActiveColumnViz()) {
      const activeCols = [];
      for (let c = 0; c < this._columns.length; c++) {
        if (this._columns[c].viz?.mode && this._columns[c].viz.mode !== 'none') {
          activeCols.push(c);
        }
      }
      this.setColumnViz(activeCols, { mode: 'none' });
      return { enabled: false, count: 0 };
    }

    const dataColCount = this.getDataColCount();
    const numericCols = [];
    for (let c = 0; c < dataColCount; c++) {
      if (this._columns[c].type === 'number') {
        numericCols.push(c);
      }
    }
    if (numericCols.length === 0) {
      return { enabled: false, count: 0 };
    }

    // If there are multiple numeric columns, skip pure sequential ID columns unless previously configured
    let targetCols = numericCols;
    if (numericCols.length >= 2) {
      const nonId = numericCols.filter((c) => {
        const def = this._columns[c];
        if (def._savedViz && def._savedViz.mode && def._savedViz.mode !== 'none') return true;
        const name = String(def.name || '').trim();
        return !/^(?:order|account|row|record|user|customer|tx|transaction|item)?[_-\s]*id$/i.test(name);
      });
      if (nonId.length > 0) targetCols = nonId;
    }

    const palettes = LazyCsvStore.DEFAULT_VIZ_CYCLE_PALETTES;
    for (let i = 0; i < targetCols.length; i++) {
      const c = targetCols[i];
      const def = this._columns[c];
      if (preferredMode === 'auto' && def._savedViz && def._savedViz.mode && def._savedViz.mode !== 'none') {
        def.viz = { mode: def._savedViz.mode, palette: def._savedViz.palette || palettes[i % palettes.length] };
      } else {
        const headerName = String(def.name || '');
        const autoMode = preferredMode !== 'auto' && LazyCsvStore.VIZ_MODES.includes(preferredMode)
          ? preferredMode
          : (/\bbar(?:s)?\b/i.test(headerName) ? 'bar-only' : 'heatmap');
        const pal = def._savedViz?.palette || palettes[i % palettes.length];
        def.viz = { mode: autoMode, palette: pal };
        def._savedViz = { ...def.viz };
      }
      this._ensureColumnVizStats(c, 0, 64);
    }

    this._onInvalidate();
    return { enabled: true, count: targetCols.length };
  }

  _buildVizStatsKey() {
    const viewTag = this._viewMap !== null ? `v${this._viewMap.length}` : 'all';
    return `${this._generation}:${this._viewVersion}:${this._currentRev}:${this._colMutationEpoch}:${this._cellEditsVersion}:${viewTag}:${this._filterMap.size}:${this._globalQuery}`;
  }

  _ensureColumnVizStats(col, hintStartRow = 0, hintEndRow = 64, precomputedDataRows = null) {
    if (col < 0 || col >= this._columns.length) return null;
    const def = this._columns[col];
    if (!def.viz || !def.viz.mode || def.viz.mode === 'none') return null;

    const key = this._buildVizStatsKey();
    if (def.vizStats && def.vizStats.key === key) {
      // Expand sample min/max incrementally if user scrolls to newly loaded rows before worker finishes
      if (!def.vizStats.exact) {
        let min = def.vizStats.min;
        let max = def.vizStats.max;
        let hasVal = Number.isFinite(min) && Number.isFinite(max);
        let updated = false;
        const dataRows = precomputedDataRows !== null ? precomputedDataRows : this.getDataRowCount();
        const r0 = Math.max(0, hintStartRow | 0);
        const r1 = Math.min(dataRows, Math.max(r0, (hintEndRow | 0) + 1));
        for (let r = r0; r < r1; r++) {
          if (!this.isRowLoaded(r)) continue;
          const n = this._parseVizNumeric(this.getCell(r, col));
          if (!Number.isNaN(n)) {
            if (!hasVal || n < min) { min = n; updated = true; hasVal = true; }
            if (!hasVal || n > max) { max = n; updated = true; hasVal = true; }
          }
        }
        if (updated && hasVal) {
          def.vizStats.min = min;
          def.vizStats.max = max;
        }
      }
      return def.vizStats;
    }

    // Phase A: Instant <0.05ms synchronous estimate from visible viewport + resident loaded rows
    const dataRows = precomputedDataRows !== null ? precomputedDataRows : this.getDataRowCount();
    let min = Infinity;
    let max = -Infinity;
    let loadedChecked = 0;
    let allChecked = dataRows > 0;

    const scanLimit = Math.min(dataRows, 512);
    for (let r = 0; r < scanLimit; r++) {
      if (!this.isRowLoaded(r)) {
        allChecked = false;
        continue;
      }
      loadedChecked++;
      const n = this._parseVizNumeric(this.getCell(r, col));
      if (!Number.isNaN(n)) {
        if (n < min) min = n;
        if (n > max) max = n;
      }
    }
    if (dataRows > scanLimit) allChecked = false;

    const rStart = Math.max(scanLimit, hintStartRow | 0);
    const rEnd = Math.min(dataRows, Math.max(rStart, (hintEndRow | 0) + 1));
    for (let r = rStart; r < rEnd; r++) {
      if (!this.isRowLoaded(r)) continue;
      loadedChecked++;
      const n = this._parseVizNumeric(this.getCell(r, col));
      if (!Number.isNaN(n)) {
        if (n < min) min = n;
        if (n > max) max = n;
      }
    }

    const hasFinite = Number.isFinite(min) && Number.isFinite(max);
    const isExactNow = allChecked && !this._isIndexing;
    def.vizStats = {
      min: hasFinite ? min : 0,
      max: hasFinite ? max : 0,
      hasData: hasFinite,
      exact: isExactNow,
      key,
    };

    // Phase B: Non-blocking exact [min, max] refinement (multicore workers or single-pass 2MB byte-stream)
    const canScanFullBlob = this._isBlankSheet || (this._source && this._source.kind === 'blob');
    if (!isExactNow && canScanFullBlob && dataRows > 0) {
      this._scheduleExactVizScan(key);
    }

    return def.vizStats;
  }

  _scheduleExactVizScan(key) {
    if (this._vizExactInFlightKey === key) return;
    this._vizExactInFlightKey = key;
    const capturedGen = this._generation;

    Promise.resolve().then(async () => {
      try {
        if (this._isIndexing) await this._indexingPromise;
        if (capturedGen !== this._generation) return;

        const activeKey = this._buildVizStatsKey();
        const targetCols = [];
        for (let c = 0; c < this._columns.length; c++) {
          const d = this._columns[c];
          if (d.viz && d.viz.mode && d.viz.mode !== 'none') {
            if (!d.vizStats || !d.vizStats.exact || d.vizStats.key !== activeKey) {
              targetCols.push(c);
            }
          }
        }
        if (targetCols.length === 0) return;

        const dr = this.getDataRowCount();
        if (dr <= 0) return;

        const kCount = targetCols.length;
        const mins = new Float64Array(kCount).fill(Infinity);
        const maxs = new Float64Array(kCount).fill(-Infinity);
        const counts = new Uint32Array(kCount);
        const validMask = new Uint8Array(kCount).fill(1);
        const colIds = targetCols.map((c) => this._columns[c].id);
        const targetColDefs = targetCols.map((c) => this._columns[c]);

        if (this._isBlankSheet) {
          for (let k = 0; k < kCount; k++) {
            const st = await this.computeSelectionStats({ r1: 0, c1: targetCols[k], r2: dr - 1, c2: targetCols[k] });
            validMask[k] = Boolean(st && !st.stale) ? 1 : 0;
            if (st && !st.stale && st.numericCount > 0 && st.min !== null && st.max !== null) {
              mins[k] = st.min;
              maxs[k] = st.max;
              counts[k] = st.numericCount;
            }
          }
        } else if (this._pool.supported && this._source) {
          const statsArr = await Promise.all(
            targetCols.map((c) => this.computeSelectionStats({ r1: 0, c1: c, r2: dr - 1, c2: c }))
          );
          for (let k = 0; k < kCount; k++) {
            const st = statsArr[k];
            validMask[k] = Boolean(st && !st.stale) ? 1 : 0;
            if (st && !st.stale && st.numericCount > 0 && st.min !== null && st.max !== null) {
              mins[k] = st.min;
              maxs[k] = st.max;
              counts[k] = st.numericCount;
            }
          }
        } else if (this._source && this._source.kind === 'blob') {
          // Single-pass 2MB coalesced byte-range scan (zero _pageCache eviction, O(1) RAM on file://)
          let includeMask = null;
          const filterActive = this._isFilterActive();
          if (filterActive && this._viewMap !== null) {
            includeMask = new Uint8Array(this._totalPhysicalRows);
            for (let i = 0; i < this._viewMap.length; i++) {
              const rid = this._viewMap[i];
              if (rid < this._totalPhysicalRows) includeMask[rid] = 1;
            }
          }

          const hasDeleted = this._deletedPhysicalRows.size > 0;
          const hasEdits = this._cellEdits.size > 0;
          let p = 0;
          let windowsDone = 0;
          while (p < this._indexedPageCount) {
            if (capturedGen !== this._generation) return;
            const winStart = this._pageOffsets[p];
            let endP = p;
            while (
              endP + 1 < this._indexedPageCount &&
              this._pageOffsets[endP + 2] - winStart <= MAX_COALESCED_BYTES
            ) {
              endP++;
            }
            const winEnd = this._pageOffsets[endP + 1];
            const buf = await this._source.readRange(winStart, winEnd);
            if (capturedGen !== this._generation) return;

            for (let curP = p; curP <= endP; curP++) {
              const pStart = this._pageOffsets[curP] - winStart;
              const pEnd = this._pageOffsets[curP + 1] - winStart;
              const isLast = curP === this._indexedPageCount - 1;
              const rows = parseRowsInSlice(buf.subarray(pStart, pEnd), this._delimByte, 0, this._pageSize, isLast).rows;
              const basePhys = curP * this._pageSize;
              for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const physRow = basePhys + rIdx;
                if (physRow >= this._totalPhysicalRows) break;
                if (hasDeleted && this._deletedPhysicalRows.has(physRow)) continue;
                if (includeMask && !includeMask[physRow]) continue;
                const row = rows[rIdx];
                const rowEdits = hasEdits ? this._cellEdits.get(physRow) : undefined;
                for (let k = 0; k < kCount; k++) {
                  const raw = rowEdits && rowEdits.has(colIds[k])
                    ? rowEdits.get(colIds[k])
                    : (this._isPhysCellClearedByBitmap(physRow, colIds[k])
                        ? ''
                        : this._evalPhysicalColValue(targetColDefs[k], physRow, row));
                  if (raw) {
                    const n = this._parseVizNumeric(raw);
                    if (!Number.isNaN(n)) {
                      if (n < mins[k]) mins[k] = n;
                      if (n > maxs[k]) maxs[k] = n;
                      counts[k]++;
                    }
                  }
                }
              }
            }
            p = endP + 1;
            windowsDone++;
            if (p < this._indexedPageCount && (windowsDone & 1) === 0) {
              await yieldFrame();
            }
          }

          // Fold in sparse inserted rows and edited virtual tail rows in O(edits)
          if (hasEdits) {
            const allowedSpecial = filterActive && this._viewMap !== null ? new Set(this._viewMap) : null;
            for (const [rowId, rowEdits] of this._cellEdits.entries()) {
              if (!isInsertedRowId(rowId) && !isVirtualTailRowId(rowId)) continue;
              if (allowedSpecial && !allowedSpecial.has(rowId)) continue;
              for (let k = 0; k < kCount; k++) {
                if (!rowEdits.has(colIds[k])) continue;
                const n = this._parseVizNumeric(rowEdits.get(colIds[k]));
                if (!Number.isNaN(n)) {
                  if (n < mins[k]) mins[k] = n;
                  if (n > maxs[k]) maxs[k] = n;
                  counts[k]++;
                }
              }
            }
          }
        }

        if (capturedGen !== this._generation) return;
        const latestKey = this._buildVizStatsKey();
        if (latestKey !== activeKey) {
          this._vizExactInFlightKey = '';
          this._scheduleExactVizScan(latestKey);
          return;
        }

        let anyChanged = false;
        for (let k = 0; k < kCount; k++) {
          if (!validMask[k]) continue;
          const curIdx = this._columns.findIndex((x) => x.id === colIds[k]);
          if (curIdx < 0) continue;
          const curDef = this._columns[curIdx];
          if (!curDef.viz || curDef.viz.mode === 'none') continue;
          const hasData = counts[k] > 0 && Number.isFinite(mins[k]) && Number.isFinite(maxs[k]);
          const nextMin = hasData ? mins[k] : 0;
          const nextMax = hasData ? maxs[k] : 0;
          const prev = curDef.vizStats;
          if (!prev || !prev.exact || prev.hasData !== hasData || prev.min !== nextMin || prev.max !== nextMax) {
            anyChanged = true;
          }
          curDef.vizStats = {
            min: nextMin,
            max: nextMax,
            hasData,
            exact: true,
            key: activeKey,
          };
        }
        if (anyChanged) {
          this._onInvalidate('viz-stats');
        }
      } catch {
        // Keep resident sample estimate on error
      } finally {
        if (this._vizExactInFlightKey === key) {
          this._vizExactInFlightKey = '';
        }
      }
    });
  }

  getColumnVizStatsList(hintStartRow = 0, hintEndRow = 64) {
    const out = new Array(this._columns.length);
    let dataRows = null;
    for (let c = 0; c < this._columns.length; c++) {
      const def = this._columns[c];
      if (def.viz && def.viz.mode && def.viz.mode !== 'none') {
        if (dataRows === null) dataRows = this.getDataRowCount();
        out[c] = this._ensureColumnVizStats(c, hintStartRow, hintEndRow, dataRows);
      } else {
        out[c] = null;
      }
    }
    return out;
  }

  _getRowIdForViewRow(viewRow) {
    if (viewRow < 0) return -1;
    const base = this._getBaseViewRowCount();
    if (viewRow < base) {
      if (this._viewMap !== null) {
        return viewRow < this._viewMap.length ? this._viewMap[viewRow] : -1;
      }
      return viewRow < this.getTotalPhysicalRows() ? viewRow : -1;
    }
    if (!this._isFilterActive() && viewRow < base + this._extraRows) {
      return (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + (viewRow - base)) >>> 0;
    }
    return -1;
  }

  isRowLoaded(viewRow) {
    if (this._isBlankSheet) {
      return viewRow >= 0 && viewRow < this.getRowCount();
    }
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return false;
    if (isInsertedRowId(rowId)) return true;
    if (this._parsedRowLRU.has(rowId)) return true;
    const pageIdx = Math.floor(rowId / this._pageSize);
    return this._pageCache.has(pageIdx);
  }

  _recordRequestedRow(map, pageIdx, physRow) {
    if (physRow < 0) return;
    let set = map.get(pageIdx);
    if (!set) {
      set = new Set();
      map.set(pageIdx, set);
    }
    set.add(physRow);
  }

  prefetchViewport(startViewRow, endViewRow) {
    if (this._isBlankSheet || !this._source || this._totalBytes === 0) return;
    const totalRows = this.getRowCount();
    if (totalRows === 0) return;

    // Keep overscan tight on scattered post-sort views so we don't fire unnecessary random Blob slice reads.
    const overscan = this._sortSpecs.length > 0 ? 6 : 32;
    const s = Math.max(0, Math.floor(startViewRow) - overscan);
    const e = Math.min(totalRows - 1, Math.ceil(endViewRow) + overscan);

    for (let vr = s; vr <= e; vr++) {
      const rowId = this._getRowIdForViewRow(vr);
      if (rowId < 0 || isInsertedRowId(rowId)) continue;
      if (this._parsedRowLRU.has(rowId)) continue;
      const pageIdx = Math.floor(rowId / this._pageSize);
      const cachedPage = this._pageCache.get(pageIdx);
      if (cachedPage) {
        const localIdx = rowId - pageIdx * this._pageSize;
        this._putParsedRow(rowId, localIdx < cachedPage.rows.length ? cachedPage.rows[localIdx] : [], pageIdx);
        continue;
      }
      if (this._inFlightPages.has(pageIdx)) {
        this._recordRequestedRow(this._inFlightPageRows, pageIdx, rowId);
        continue;
      }
      if (pageIdx < this._indexedPageCount) {
        this._pendingPrefetchPages.add(pageIdx);
        this._recordRequestedRow(this._pendingPageRows, pageIdx, rowId);
      }
    }

    if (this._pendingPrefetchPages.size > 0 && !this._prefetchScheduled) {
      this._prefetchScheduled = true;
      queueMicrotask(() => this._flushPrefetch());
    }
  }

  _queuePageFetch(pageIdx, physRow = -1) {
    if (!this._source || pageIdx < 0 || pageIdx >= this._indexedPageCount) return;
    if (this._inFlightPages.has(pageIdx)) {
      this._recordRequestedRow(this._inFlightPageRows, pageIdx, physRow);
      return;
    }
    if (this._pageCache.has(pageIdx)) {
      if (physRow >= 0 && !this._parsedRowLRU.has(physRow)) {
        const page = this._pageCache.get(pageIdx);
        const localIdx = physRow - pageIdx * this._pageSize;
        this._putParsedRow(physRow, localIdx < page.rows.length ? page.rows[localIdx] : [], pageIdx);
      }
      return;
    }
    this._pendingPrefetchPages.add(pageIdx);
    this._recordRequestedRow(this._pendingPageRows, pageIdx, physRow);
    if (!this._prefetchScheduled) {
      this._prefetchScheduled = true;
      queueMicrotask(() => this._flushPrefetch());
    }
  }

  async _flushPrefetch() {
    this._prefetchScheduled = false;
    if (this._pendingPrefetchPages.size === 0 || !this._source) return;

    const gen = this._generation;
    const sortedPages = Array.from(this._pendingPrefetchPages).sort((a, b) => a - b);
    const batchPageRows = this._pendingPageRows;
    this._pendingPrefetchPages.clear();
    this._pendingPageRows = new Map();

    // Coalesce adjacent or near-adjacent byte ranges into fewer reads.
    const groups = [];
    for (let i = 0; i < sortedPages.length; i++) {
      const p = sortedPages[i];
      const reqRows = batchPageRows.get(p);
      if (p >= this._indexedPageCount) continue;
      const existingPage = this._pageCache.get(p);
      if (existingPage) {
        if (reqRows) {
          for (const rid of reqRows) {
            const localIdx = rid - p * this._pageSize;
            this._putParsedRow(rid, localIdx >= 0 && localIdx < existingPage.rows.length ? existingPage.rows[localIdx] : [], p);
          }
        }
        continue;
      }
      if (this._inFlightPages.has(p)) {
        if (reqRows) {
          for (const rid of reqRows) this._recordRequestedRow(this._inFlightPageRows, p, rid);
        }
        continue;
      }
      const startByte = this._pageOffsets[p];
      const endByte = this._pageOffsets[p + 1];
      this._inFlightPages.add(p);
      if (reqRows) {
        this._inFlightPageRows.set(p, reqRows);
      }

      const prev = groups[groups.length - 1];
      if (
        prev &&
        startByte - prev.endByte <= COALESCE_GAP_BYTES &&
        endByte - prev.startByte <= MAX_COALESCED_BYTES
      ) {
        prev.endByte = endByte;
        prev.pages.push(p);
      } else {
        groups.push({ startByte, endByte, pages: [p] });
      }
    }

    if (groups.length === 0) return;

    let loadedAny = false;
    const groupPromises = groups.map((g) => {
      const groupPromise = (async () => {
        try {
          const buf = await this._source.readRange(g.startByte, g.endByte);
          if (gen !== this._generation) return;
          for (let i = 0; i < g.pages.length; i++) {
            const p = g.pages[i];
            const pStart = this._pageOffsets[p] - g.startByte;
            const pEnd = this._pageOffsets[p + 1] - g.startByte;
            const pageSlice = buf.subarray(pStart, pEnd);
            const isLastPage = p === this._indexedPageCount - 1 && !this._isIndexing;
            const parsed = parseRowsInSlice(pageSlice, this._delimByte, 0, this._pageSize, isLastPage);
            if ((parsed.maxRawCols || 0) > MAX_CSV_COLUMNS) {
              this._emitLimitWarning(
                'file-max-cols',
                `Column limit exceeded: row has ${parsed.maxRawCols.toLocaleString()} columns, above the ${MAX_CSV_COLUMNS.toLocaleString()}-column (XFD) maximum (${(parsed.maxRawCols - MAX_CSV_COLUMNS).toLocaleString()} excess columns were omitted).`,
                { oncePerFile: true }
              );
            }
            if ((parsed.truncatedFields || 0) > 0) {
              this._emitLimitWarning(
                'file-field-bytes',
                `Field length limit exceeded: cell of ${((parsed.maxFieldBytes || MAX_CSV_FIELD_BYTES) / 1048576).toFixed(2)} MB exceeds the 8 MB per-field maximum and was truncated.`,
                { oncePerFile: true }
              );
            }
            this._putPage(p, parsed.rows);
            // Immediately promote all requested rowIds from this page into Tier-1 parsedRowLRU
            // before subsequent pages can evict this page from the 64-page pageCache.
            const reqRows = this._inFlightPageRows.get(p);
            if (reqRows) {
              const baseRow = p * this._pageSize;
              for (const rid of reqRows) {
                const localIdx = rid - baseRow;
                const inBounds = localIdx >= 0 && localIdx < parsed.rows.length;
                this._putParsedRow(
                  rid,
                  inBounds ? parsed.rows[localIdx] : [],
                  inBounds ? p : -1
                );
              }
            }
            loadedAny = true;
          }
        } catch (err) {
          console.warn('[TurnixVeloxField] Page fetch failed:', err);
          if (gen === this._generation) {
            this._emitLimitWarning(
              'page-read-limit',
              `Page load limit exceeded: ${err && err.message ? err.message : String(err)}`,
              { oncePerFile: true }
            );
          }
        } finally {
          if (gen === this._generation) {
            for (let i = 0; i < g.pages.length; i++) {
              const p = g.pages[i];
              this._inFlightPages.delete(p);
              this._inFlightPagePromises.delete(p);
              this._inFlightPageRows.delete(p);
            }
          }
        }
      })();
      for (let i = 0; i < g.pages.length; i++) {
        this._inFlightPagePromises.set(g.pages[i], groupPromise);
      }
      return groupPromise;
    });
    await Promise.all(groupPromises);

    if (loadedAny && gen === this._generation) {
      this._onInvalidate('prefetch');
    }
  }

  _trimParsedRowLRU() {
    while (
      this._parsedRowLRU.size > 64 &&
      (this._parsedRowLRU.size > this._parsedRowLruCap ||
       this._parsedRowLRUExtraBytes > this._maxRowLruExtraBytes)
    ) {
      const evictRow = this._parsedRowLRU.keys().next().value;
      const evicted = this._parsedRowLRU.get(evictRow);
      this._parsedRowLRU.delete(evictRow);
      if (!evicted.inPageCache) {
        this._parsedRowLRUExtraBytes = Math.max(0, this._parsedRowLRUExtraBytes - evicted.byteSize);
      }
    }
  }

  _putPage(pageIdx, rows) {
    const existing = this._pageCache.get(pageIdx);
    if (existing) {
      if (existing.rows.length > rows.length) {
        const baseRow = pageIdx * this._pageSize;
        for (let i = rows.length; i < existing.rows.length; i++) {
          const lr = this._parsedRowLRU.get(baseRow + i);
          if (lr && lr.inPageCache) {
            lr.inPageCache = false;
            this._parsedRowLRUExtraBytes += lr.byteSize;
          }
        }
      }
      this._pageCacheBytes = Math.max(0, this._pageCacheBytes - existing.byteSize);
      this._pageCache.delete(pageIdx);
    }
    let byteSize = 64;
    for (let i = 0; i < rows.length; i++) {
      byteSize += estimateRowBytes(rows[i]);
    }
    this._pageCache.set(pageIdx, { rows, byteSize });
    this._pageCacheBytes += byteSize;

    // Any parsedRowLRU entry on this page now shares memory with pageCache (no duplicate byte charge).
    for (let i = 0; i < rows.length; i++) {
      const physRow = pageIdx * this._pageSize + i;
      const lr = this._parsedRowLRU.get(physRow);
      if (lr && !lr.inPageCache) {
        lr.inPageCache = true;
        this._parsedRowLRUExtraBytes = Math.max(0, this._parsedRowLRUExtraBytes - lr.byteSize);
      }
    }

    while (
      this._pageCache.size > 2 &&
      (this._pageCache.size > this._maxCachedPages ||
       this._pageCacheBytes > this._maxPageCacheBytes)
    ) {
      const evictKey = this._pageCache.keys().next().value;
      const evicted = this._pageCache.get(evictKey);
      this._pageCache.delete(evictKey);
      this._pageCacheBytes = Math.max(0, this._pageCacheBytes - evicted.byteSize);

      // Mark any surviving parsedRowLRU rows from evicted page as independently resident.
      const baseRow = evictKey * this._pageSize;
      for (let i = 0; i < evicted.rows.length; i++) {
        const lr = this._parsedRowLRU.get(baseRow + i);
        if (lr && lr.inPageCache) {
          lr.inPageCache = false;
          this._parsedRowLRUExtraBytes += lr.byteSize;
        }
      }
    }
    // If page eviction transferred surviving rows into _parsedRowLRUExtraBytes past the 4 MB Tier-1 budget, trim immediately:
    this._trimParsedRowLRU();
  }

  _putParsedRow(physRow, row, pageIdx) {
    const existing = this._parsedRowLRU.get(physRow);
    if (existing) {
      this._parsedRowLRU.delete(physRow);
      this._parsedRowLRU.set(physRow, existing);
      return;
    }
    const cachedPage = pageIdx >= 0 ? this._pageCache.get(pageIdx) : undefined;
    const localIdx = pageIdx >= 0 ? physRow - pageIdx * this._pageSize : -1;
    const inPage = Boolean(cachedPage && localIdx >= 0 && localIdx < cachedPage.rows.length);
    const byteSize = estimateRowBytes(row);
    const entry = { row, byteSize, pageIdx, inPageCache: inPage };
    this._parsedRowLRU.set(physRow, entry);
    if (!inPage) {
      this._parsedRowLRUExtraBytes += byteSize;
    }

    this._trimParsedRowLRU();
  }

  _readPhysicalRowCached(physRow) {
    // Tier 1: individual parsedRowLRU (keeps post-sort scattered lookups near 100% hit rate)
    const lr = this._parsedRowLRU.get(physRow);
    if (lr) {
      this._parsedRowLRU.delete(physRow);
      this._parsedRowLRU.set(physRow, lr);
      this._cacheHits++;
      return lr.row;
    }

    // Tier 2: 256-row pageCache (great for sequential scrolling)
    const pageIdx = Math.floor(physRow / this._pageSize);
    const page = this._pageCache.get(pageIdx);
    if (page) {
      // Promote page to MRU
      this._pageCache.delete(pageIdx);
      this._pageCache.set(pageIdx, page);
      const localIdx = physRow - pageIdx * this._pageSize;
      const row = localIdx < page.rows.length ? page.rows[localIdx] : [];
      this._putParsedRow(physRow, row, pageIdx);
      this._cacheHits++;
      return row;
    }

    // Miss — schedule async coalesced fetch and return null
    this._cacheMisses++;
    this._queuePageFetch(pageIdx, physRow);
    return null;
  }

  /**
   * Non-fetching cache peek used by lazy diffing. Never schedules I/O or mutates miss stats.
   */
  _peekPhysicalRowCached(physRow, tempPages = null) {
    const lr = this._parsedRowLRU.get(physRow);
    if (lr) return lr.row;
    const pageIdx = Math.floor(physRow / this._pageSize);
    const page = this._pageCache.get(pageIdx);
    if (page) {
      const localIdx = physRow - pageIdx * this._pageSize;
      return localIdx < page.rows.length ? page.rows[localIdx] : [];
    }
    if (tempPages) {
      const tpRows = tempPages.get(pageIdx);
      if (tpRows) {
        const localIdx = physRow - pageIdx * this._pageSize;
        return localIdx < tpRows.length ? tpRows[localIdx] : [];
      }
    }
    return null;
  }

  _isFormulaEnabledCol(colDef) {
    return Boolean(colDef && colDef.type !== 'string');
  }

  isColumnFormulaEnabled(col) {
    if (col < 0 || col >= this._columns.length) return false;
    return this._isFormulaEnabledCol(this._columns[col]);
  }

  _getFormulaEnabledColIdSet() {
    const set = new Set();
    for (let i = 0; i < this._columns.length; i++) {
      const c = this._columns[i];
      if (this._isFormulaEnabledCol(c)) set.add(c.id);
    }
    return set;
  }

  _getColFormulaFlags() {
    const out = new Uint8Array(this._columns.length);
    for (let i = 0; i < this._columns.length; i++) {
      out[i] = this._isFormulaEnabledCol(this._columns[i]) ? 1 : 0;
    }
    return out;
  }

  _getColConcatSpecs() {
    let any = false;
    for (let i = 0; i < this._columns.length; i++) {
      if (this._columns[i]?.concatSpec) {
        any = true;
        break;
      }
    }
    if (!any) return null;
    return this._columns.map((c) => (c && c.concatSpec ? c.concatSpec : null));
  }

  _getColConcatFormulaBaseOpIds() {
    let any = false;
    for (let i = 0; i < this._columns.length; i++) {
      const c = this._columns[i];
      if (c && c.concatSpec && this._isFormulaEnabledCol(c) && (c.concatFormulaBaseOpId | 0) > 0) {
        any = true;
        break;
      }
    }
    if (!any) return null;
    const out = new Int32Array(this._columns.length);
    for (let i = 0; i < this._columns.length; i++) {
      const c = this._columns[i];
      if (c && c.concatSpec && this._isFormulaEnabledCol(c)) {
        out[i] = c.concatFormulaBaseOpId | 0;
      }
    }
    return out;
  }

  _getWorkerPhysFormulaColOps() {
    const ops = this._physFormulaColOps;
    if (!ops || ops.length === 0) return ops;
    let hasTranslate = false;
    for (let i = 0; i < ops.length; i++) {
      if (ops[i] && ops[i].type === 'translateCol') {
        hasTranslate = true;
        break;
      }
    }
    if (!hasTranslate) return ops;
    const mapped = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op) continue;
      if (op.type === 'translateCol') {
        const targetCols = [];
        for (let c = 0; c < this._columns.length; c++) {
          const cd = this._columns[c];
          if (!cd) continue;
          const lin = cd.formulaLineageIds;
          if (lin ? lin.includes(op.colId) : cd.id === op.colId) {
            targetCols.push(c);
          }
        }
        if (targetCols.length > 0) {
          mapped.push({ id: op.id, type: 'translateCol', colId: op.colId, deltaCol: op.deltaCol | 0, targetCols });
        }
      } else {
        mapped.push(op);
      }
    }
    return mapped;
  }

  _forEachHistorySubStep(entry, reverse, visitFn) {
    if (!entry) return;
    if (entry.type === 'compound' || entry.type === 'headerRowMode') {
      const renames = entry.colRenames;
      const subs = entry.subEntries;
      if (reverse) {
        if (Array.isArray(renames)) {
          for (let i = 0; i < renames.length; i++) {
            const r = renames[i];
            if (r) {
              visitFn({
                type: 'renameColumn',
                colId: r.colId,
                prevName: r.prevName,
                nextName: r.nextName,
                prevTrailing: r.prevTrailing,
              });
            }
          }
        }
        if (Array.isArray(subs)) {
          for (let i = subs.length - 1; i >= 0; i--) {
            this._forEachHistorySubStep(subs[i], true, visitFn);
          }
        }
      } else {
        if (Array.isArray(subs)) {
          for (let i = 0; i < subs.length; i++) {
            this._forEachHistorySubStep(subs[i], false, visitFn);
          }
        }
        if (Array.isArray(renames)) {
          for (let i = 0; i < renames.length; i++) {
            const r = renames[i];
            if (r) {
              visitFn({
                type: 'renameColumn',
                colId: r.colId,
                prevName: r.prevName,
                nextName: r.nextName,
                prevTrailing: r.prevTrailing,
              });
            }
          }
        }
      }
      return;
    }
    visitFn(entry);
  }

  _evalPhysicalColValue(colDef, rowId, physRow, histIdx = undefined, allSteps = null) {
    if (!colDef || !physRow) return '';
    if (colDef.concatSpec) {
      let val = evalLazyConcatSpec(
        colDef.concatSpec,
        rowId,
        (oc) => (oc >= 0 && oc < physRow.length ? String(physRow[oc] ?? '') : '')
      );
      if (this._isFormulaEnabledCol(colDef) && val.length > 1 && val.charCodeAt(0) === 61) {
        const minOpId = colDef.concatFormulaBaseOpId | 0;
        if (allSteps && histIdx !== undefined) {
          val = this._rewritePhysFormulaAtHistoryIndex(val, histIdx, allSteps, colDef, minOpId);
        } else if (this._physFormulaColOps.length > 0) {
          val = this._rewritePhysFormulaString(val, colDef, minOpId);
        }
      }
      return val;
    }
    if (colDef.origCol < 0 || colDef.origCol >= physRow.length) return '';
    const raw = String(physRow[colDef.origCol] ?? '');
    if (this._isFormulaEnabledCol(colDef) && raw.length > 1 && raw.charCodeAt(0) === 61) {
      if (allSteps && histIdx !== undefined) {
        return this._rewritePhysFormulaAtHistoryIndex(raw, histIdx, allSteps, colDef, 0);
      }
      return this._physFormulaColOps.length > 0 ? this._rewritePhysFormulaString(raw, colDef, 0) : raw;
    }
    return raw;
  }

  _buildColLookupMap() {
    const map = new Map();
    const putDef = (cd) => {
      if (!cd || map.has(cd.id)) return;
      map.set(cd.id, {
        id: cd.id,
        origCol: cd.origCol,
        formulaLineageIds: Array.isArray(cd.formulaLineageIds) ? cd.formulaLineageIds.slice() : undefined,
        concatFormulaBaseOpId: cd.concatFormulaBaseOpId | 0,
        concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : null,
        name: cd.name || '',
        type: cd.type || 'string',
      });
    };
    for (let i = 0; i < this._columns.length; i++) {
      putDef(this._columns[i]);
    }
    const scanEntry = (e) => {
      if (!e) return;
      if ((e.type === 'insertColumn' || e.type === 'deleteColumn') && e.colDef) {
        putDef(e.colDef);
      } else if (e.type === 'deleteColumns' && Array.isArray(e.items)) {
        for (let j = 0; j < e.items.length; j++) putDef(e.items[j]?.colDef);
      } else if (e.type === 'concatColumns') {
        if (e.newColDef) putDef(e.newColDef);
        if (Array.isArray(e.items)) {
          for (let j = 0; j < e.items.length; j++) putDef(e.items[j]?.colDef);
        }
      } else if (e.type === 'splitColumn') {
        if (Array.isArray(e.newColDefs)) {
          for (let j = 0; j < e.newColDefs.length; j++) putDef(e.newColDefs[j]);
        }
        if (e.oldItem?.colDef) putDef(e.oldItem.colDef);
      } else if (e.type === 'copyColumns' || e.type === 'caseTransformCols') {
        if (Array.isArray(e.newItems)) {
          for (let j = 0; j < e.newItems.length; j++) putDef(e.newItems[j]?.colDef);
        }
        if (Array.isArray(e.oldItems)) {
          for (let j = 0; j < e.oldItems.length; j++) putDef(e.oldItems[j]?.colDef);
        }
      }
    };
    const scanStack = (stack) => {
      for (let i = 0; i < stack.length; i++) {
        this._forEachHistorySubStep(stack[i], false, scanEntry);
      }
    };
    scanStack(this._undoStack);
    scanStack(this._redoStack);
    return map;
  }

  _peekBackingCellValue(rowId, colDef, tempPages = null, histIdx = undefined, allSteps = null) {
    if (
      !colDef ||
      (colDef.origCol < 0 && !colDef.concatSpec) ||
      isInsertedRowId(rowId) ||
      isVirtualTailRowId(rowId) ||
      (!this._isIndexing && rowId >= this._totalPhysicalRows)
    ) {
      return { pending: false, value: '' };
    }
    if (allSteps && histIdx !== undefined) {
      if (this._isCellClearedByBitmapAtHistoryIndex(rowId, colDef.id, histIdx, allSteps)) {
        return { pending: false, value: '' };
      }
    }
    const row = this._peekPhysicalRowCached(rowId, tempPages);
    if (row === null) {
      return { pending: true, value: LOADING_SENTINEL, rowId };
    }
    return {
      pending: false,
      value: this._evalPhysicalColValue(colDef, rowId, row, histIdx, allSteps),
    };
  }

  _peekDeletedRowPreview(rowId, colsSnapshot, tempPages = null, histIdx = undefined, allSteps = null) {
    const useHist = histIdx !== undefined && Array.isArray(allSteps);
    let editMap = this._cellEdits.get(rowId) || null;
    if (useHist) {
      const curIdx = this._undoStack.length;
      if (histIdx !== curIdx) {
        editMap = editMap ? new Map(editMap) : new Map();
        if (histIdx < curIdx) {
          for (let s = curIdx - 1; s >= histIdx; s--) {
            this._forEachHistorySubStep(allSteps[s], true, (e) => {
              if (!e) return;
              if (e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
                for (let j = 0; j < e.colEntries.length; j++) {
                  const ce = e.colEntries[j];
                  const prevEdits = ce.prevEdits;
                  if (!prevEdits) continue;
                  for (let k = 0; k < prevEdits.length; k++) {
                    if (prevEdits[k].rowId === rowId) {
                      editMap.set(ce.colId, String(prevEdits[k].prevVal ?? ''));
                      break;
                    }
                  }
                }
                return;
              }
              if (e.type === 'concatColumns' && e.newColDef && Array.isArray(e.newColEdits)) {
                for (let j = 0; j < e.newColEdits.length; j++) {
                  if (e.newColEdits[j].rowId === rowId) {
                    editMap.delete(e.newColDef.id);
                    break;
                  }
                }
              } else if ((e.type === 'copyColumns' || e.type === 'splitColumn' || e.type === 'caseTransformCols') && Array.isArray(e.newEdits)) {
                for (let j = 0; j < e.newEdits.length; j++) {
                  if (e.newEdits[j].rowId === rowId) {
                    editMap.delete(e.newEdits[j].colId);
                  }
                }
              }
              if (Array.isArray(e.formulaRewrites) && e.formulaRewrites.length > 0) {
                for (let i = e.formulaRewrites.length - 1; i >= 0; i--) {
                  const fr = e.formulaRewrites[i];
                  if (fr.rowId === rowId) editMap.set(fr.colId, String(fr.prevVal ?? ''));
                }
              }
              const list = e.type === 'cells'
                ? e.changes
                : e.type === 'pasteBlock'
                  ? this._getPasteBlockChangesForRow(e, rowId)
                  : (e.type === 'splitColumn' && Array.isArray(e.srcChanges))
                    ? e.srcChanges
                    : (e.type === 'deleteRows'
                        ? (Array.isArray(e.tailCellDeltas) && e.tailCellDeltas.length > 0 ? e.tailCellDeltas : e.tailCleared)
                        : null);
              if (list && list.length > 0) {
                for (let i = list.length - 1; i >= 0; i--) {
                  const ch = list[i];
                  if (ch.rowId !== rowId) continue;
                  if (ch.hadPrev) editMap.set(ch.colId, String(ch.prev ?? ''));
                  else editMap.delete(ch.colId);
                }
              }
            });
          }
        } else {
          for (let s = curIdx; s < histIdx; s++) {
            this._forEachHistorySubStep(allSteps[s], false, (e) => {
              if (!e) return;
              if (e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
                for (let j = 0; j < e.colEntries.length; j++) {
                  const ce = e.colEntries[j];
                  const prevEdits = ce.prevEdits;
                  if (!prevEdits) continue;
                  for (let k = 0; k < prevEdits.length; k++) {
                    if (prevEdits[k].rowId === rowId) {
                      editMap.delete(ce.colId);
                      break;
                    }
                  }
                }
                return;
              }
              if (e.type === 'concatColumns' && e.newColDef && Array.isArray(e.newColEdits)) {
                for (let j = 0; j < e.newColEdits.length; j++) {
                  if (e.newColEdits[j].rowId === rowId) {
                    editMap.set(e.newColDef.id, String(e.newColEdits[j].val ?? ''));
                    break;
                  }
                }
              } else if ((e.type === 'copyColumns' || e.type === 'splitColumn' || e.type === 'caseTransformCols') && Array.isArray(e.newEdits)) {
                for (let j = 0; j < e.newEdits.length; j++) {
                  if (e.newEdits[j].rowId === rowId) {
                    editMap.set(e.newEdits[j].colId, String(e.newEdits[j].val ?? ''));
                  }
                }
              }
              const list = e.type === 'cells'
                ? e.changes
                : e.type === 'pasteBlock'
                  ? this._getPasteBlockChangesForRow(e, rowId)
                  : (e.type === 'splitColumn' && Array.isArray(e.srcChanges))
                    ? e.srcChanges
                    : (e.type === 'deleteRows'
                        ? (Array.isArray(e.tailCellDeltas) && e.tailCellDeltas.length > 0 ? e.tailCellDeltas : e.tailCleared)
                        : null);
              if (list && list.length > 0) {
                for (let i = 0; i < list.length; i++) {
                  const ch = list[i];
                  if (ch.rowId !== rowId) continue;
                  editMap.set(ch.colId, String(ch.next ?? ''));
                }
              }
              if (Array.isArray(e.formulaRewrites) && e.formulaRewrites.length > 0) {
                for (let i = 0; i < e.formulaRewrites.length; i++) {
                  const fr = e.formulaRewrites[i];
                  if (fr.rowId === rowId) editMap.set(fr.colId, String(fr.nextVal ?? ''));
                }
              }
            });
          }
        }
      }
    }
    const isPhys = !isInsertedRowId(rowId) && !isVirtualTailRowId(rowId) && (this._isIndexing || rowId < this._totalPhysicalRows);
    const physRow = isPhys ? this._peekPhysicalRowCached(rowId, tempPages) : null;
    if (isPhys && physRow === null) {
      return { pending: true, value: LOADING_SENTINEL, rowId };
    }
    const maxCols = colsSnapshot.length;
    const parts = [];
    for (let c = 0; c < maxCols && parts.length < 6; c++) {
      const colDef = colsSnapshot[c];
      let val = '';
      if (editMap && editMap.has(colDef.id)) {
        val = String(editMap.get(colDef.id) ?? '');
      } else if (
        useHist
          ? this._isCellClearedByBitmapAtHistoryIndex(rowId, colDef.id, histIdx, allSteps)
          : this._isPhysCellClearedByBitmap(rowId, colDef.id)
      ) {
        val = '';
      } else if (physRow && (colDef.origCol >= 0 || colDef.concatSpec)) {
        val = this._evalPhysicalColValue(colDef, rowId, physRow, useHist ? histIdx : undefined, useHist ? allSteps : null);
      }
      if (val !== '') {
        parts.push(`${colDef.name || colIdxToLetters(c)}: ${val}`);
      }
    }
    return { pending: false, value: parts.length > 0 ? parts.join(' · ') : 'Blank row' };
  }

  _isPhysCellClearedByBitmap(rowId, colId) {
    if (rowId < 0 || isInsertedRowId(rowId)) return false;
    const bm = this._clearedColBitmaps.get(colId);
    if (!bm) return false;
    const byteIdx = rowId >>> 3;
    return byteIdx < bm.length && ((bm[byteIdx] >>> (rowId & 7)) & 1) !== 0;
  }

  _isCellClearedByBitmapAtHistoryIndex(rowId, colId, targetHistIdx, allSteps) {
    if (rowId < 0 || isInsertedRowId(rowId)) return false;
    let cleared = this._isPhysCellClearedByBitmap(rowId, colId);
    if (!allSteps || targetHistIdx === undefined) return cleared;
    const curHistIdx = this._undoStack.length;
    const byteIdx = rowId >>> 3;
    const mask = 1 << (rowId & 7);
    if (targetHistIdx < curHistIdx) {
      for (let s = curHistIdx - 1; s >= targetHistIdx; s--) {
        this._forEachHistorySubStep(allSteps[s], true, (e) => {
          if (e && e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
            for (let j = 0; j < e.colEntries.length; j++) {
              const ce = e.colEntries[j];
              if (ce.colId === colId && ce.deltaBits && byteIdx < ce.deltaBits.length && (ce.deltaBits[byteIdx] & mask) !== 0) {
                cleared = false;
                break;
              }
            }
          } else if (e && e.type === 'copyColumns' && Array.isArray(e.newItems)) {
            for (let j = 0; j < e.newItems.length; j++) {
              if (e.newItems[j]?.colDef?.id === colId) {
                cleared = false;
                break;
              }
            }
          }
        });
      }
    } else if (targetHistIdx > curHistIdx) {
      for (let s = curHistIdx; s < targetHistIdx; s++) {
        this._forEachHistorySubStep(allSteps[s], false, (e) => {
          if (e && e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
            for (let j = 0; j < e.colEntries.length; j++) {
              const ce = e.colEntries[j];
              if (ce.colId === colId && ce.deltaBits && byteIdx < ce.deltaBits.length && (ce.deltaBits[byteIdx] & mask) !== 0) {
                cleared = true;
                break;
              }
            }
          } else if (e && e.type === 'copyColumns' && Array.isArray(e.newItems)) {
            for (let j = 0; j < e.newItems.length; j++) {
              const ni = e.newItems[j];
              if (ni?.colDef?.id === colId && ni.clearedBitmap && byteIdx < ni.clearedBitmap.length && (ni.clearedBitmap[byteIdx] & mask) !== 0) {
                cleared = true;
                break;
              }
            }
          }
        });
      }
    }
    return cleared;
  }

  _rewritePhysFormulaAtHistoryIndex(rawFormula, targetHistIdx, allSteps, colDef = null, minOpId = 0) {
    if (typeof rawFormula !== 'string' || rawFormula.length < 2 || rawFormula.charCodeAt(0) !== 61) {
      return rawFormula;
    }
    const curHistIdx = this._undoStack.length;
    let ops;
    if (!allSteps || targetHistIdx === undefined || targetHistIdx === curHistIdx) {
      ops = this._physFormulaColOps;
    } else {
      ops = this._evictedPhysFormulaColOps.slice();
      const limit = Math.max(0, Math.min(allSteps.length, targetHistIdx | 0));
      for (let s = 0; s < limit; s++) {
        this._forEachHistorySubStep(allSteps[s], false, (e) => {
          if (!e) return;
          if (e.physFormulaOp) {
            ops.push(e.physFormulaOp);
          }
          if (Array.isArray(e.physFormulaOps) && e.physFormulaOps.length > 0) {
            for (let j = 0; j < e.physFormulaOps.length; j++) {
              ops.push(e.physFormulaOps[j]);
            }
          }
        });
      }
    }
    if (!ops || ops.length === 0) return rawFormula;
    let cur = rawFormula;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (minOpId > 0 && (op.id | 0) <= minOpId) continue;
      if (op.type === 'delete') {
        cur = shiftFormulaColumnsOnDelete(cur, op.atCol, op.count);
      } else if (op.type === 'insert') {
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
        if (colDef && (Array.isArray(colDef.formulaLineageIds) ? colDef.formulaLineageIds.includes(op.colId) : colDef.id === op.colId)) {
          cur = translateFormulaReferences(cur, 0, op.deltaCol | 0);
        }
      }
    }
    return cur;
  }

  _rewritePhysFormulaString(raw, colDef = null, minOpId = 0) {
    const ops = this._physFormulaColOps;
    if (!ops || ops.length === 0 || typeof raw !== 'string' || raw.length < 2 || raw.charCodeAt(0) !== 61) {
      return raw;
    }
    let cur = raw;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (minOpId > 0 && (op.id | 0) <= minOpId) continue;
      if (op.type === 'delete') {
        cur = shiftFormulaColumnsOnDelete(cur, op.atCol, op.count);
      } else if (op.type === 'insert') {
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
        if (colDef && (Array.isArray(colDef.formulaLineageIds) ? colDef.formulaLineageIds.includes(op.colId) : colDef.id === op.colId)) {
          cur = translateFormulaReferences(cur, 0, op.deltaCol | 0);
        }
      }
    }
    return cur;
  }

  _getFormulaCacheStamp() {
    return `${this._generation}:${this._viewVersion}:${this._cellEditsVersion}:${this._colMutationEpoch}:${this._columnsVersion}`;
  }

  _syncFormulaEvalCache() {
    const stamp = this._getFormulaCacheStamp();
    if (this._formulaEvalCacheStamp !== stamp) {
      this._formulaEvalCache.clear();
      this._formulaPendingSet.clear();
      this._formulaResolveQueue.clear();
      this._formulaEvalCacheStamp = stamp;
    }
    return stamp;
  }

  _getSortFormulaMapper() {
    const stamp = `${this._generation}:${this._viewVersion}:${this._colMutationEpoch}`;
    if (this._sortFormulaMapperCache !== null && this._sortFormulaMapperStamp === stamp) {
      return this._sortFormulaMapperCache;
    }
    const totalPhys = this._totalPhysicalRows;
    let canonIds = null;
    let canonBaseLen = totalPhys;
    let canonTailBase = 0;
    if (this._unsortedViewMap !== null) {
      canonIds = this._rebuildUnsortedViewMap(this._unsortedViewMap, this._unsortedTailOffsetBase);
      canonBaseLen = canonIds ? canonIds.length : totalPhys;
      canonTailBase = this._unsortedTailOffsetBase;
    } else if (
      this._deletedPhysicalRows.size > 0 ||
      this._insertedRows.size > 0 ||
      this._unsortedTailOffsetBase !== 0
    ) {
      canonIds = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase);
      canonBaseLen = canonIds ? canonIds.length : totalPhys;
      canonTailBase = this._unsortedTailOffsetBase;
    }

    const vm = this._viewMap;
    const vmLen = vm ? vm.length : 0;
    const tailOffsetBase = this._tailOffsetBase;
    const physToSorted = new Int32Array(totalPhys);
    physToSorted.fill(-1);
    const specialToSorted = new Map();
    for (let i = 0; i < vmLen; i++) {
      const rid = vm[i];
      if (rid < totalPhys) {
        physToSorted[rid] = i;
      } else {
        specialToSorted.set(rid, i);
      }
    }

    let canonIndexBuilt = false;
    let physToCanon = null;
    let specialToCanon = null;
    const ensureCanonIndex = () => {
      if (canonIndexBuilt) return;
      canonIndexBuilt = true;
      if (canonIds === null) return;
      physToCanon = new Int32Array(totalPhys);
      physToCanon.fill(-1);
      specialToCanon = new Map();
      for (let i = 0; i < canonIds.length; i++) {
        const rid = canonIds[i];
        if (rid < totalPhys) {
          physToCanon[rid] = i;
        } else {
          specialToCanon.set(rid, i);
        }
      }
    };

    const uRowToSRow = (uRow) => {
      if (uRow < 0) return -1;
      const rid = uRow < canonBaseLen
        ? (canonIds !== null ? canonIds[uRow] : uRow)
        : ((VIRTUAL_TAIL_ROW_BASE + canonTailBase + (uRow - canonBaseLen)) >>> 0);
      if (rid < totalPhys) return physToSorted[rid];
      if (specialToSorted.has(rid)) return specialToSorted.get(rid);
      if (isVirtualTailRowId(rid)) {
        const off = virtualTailOffset(rid);
        if (off >= tailOffsetBase) return vmLen + (off - tailOffsetBase);
      }
      return -1;
    };

    const sRowToURow = (sRow) => {
      if (sRow < 0) return -1;
      let rid = this._getRowIdForViewRow(sRow);
      if (rid < 0 && sRow >= vmLen) {
        rid = (VIRTUAL_TAIL_ROW_BASE + tailOffsetBase + (sRow - vmLen)) >>> 0;
      }
      if (rid < 0) return sRow;
      if (canonIds === null) {
        if (rid < canonBaseLen) return rid;
        if (isVirtualTailRowId(rid)) {
          const off = virtualTailOffset(rid);
          if (off >= canonTailBase) return canonBaseLen + (off - canonTailBase);
        }
        return sRow;
      }
      ensureCanonIndex();
      if (rid < totalPhys) {
        const u = physToCanon[rid];
        return u >= 0 ? u : sRow;
      }
      if (specialToCanon.has(rid)) return specialToCanon.get(rid);
      if (isVirtualTailRowId(rid)) {
        const off = virtualTailOffset(rid);
        if (off >= canonTailBase) return canonBaseLen + (off - canonTailBase);
      }
      return sRow;
    };

    const mapper = { uRowToSRow, sRowToURow };
    this._sortFormulaMapperCache = mapper;
    this._sortFormulaMapperStamp = stamp;
    return mapper;
  }

  _toViewFormulaIfSorted(rawFormula) {
    if (
      this._sortSpecs.length > 0 &&
      !this._isFilterActive() &&
      this._viewMap !== null &&
      typeof rawFormula === 'string' &&
      rawFormula.length > 1 &&
      rawFormula.charCodeAt(0) === 61
    ) {
      const mapper = this._getSortFormulaMapper();
      return remapFormulaRowReferences(rawFormula, mapper.uRowToSRow);
    }
    return rawFormula;
  }

  _toCanonicalFormulaIfSorted(inputFormula) {
    if (
      this._sortSpecs.length > 0 &&
      !this._isFilterActive() &&
      this._viewMap !== null &&
      typeof inputFormula === 'string' &&
      inputFormula.length > 1 &&
      inputFormula.charCodeAt(0) === 61
    ) {
      const mapper = this._getSortFormulaMapper();
      return remapFormulaRowReferences(inputFormula, mapper.sRowToURow);
    }
    return inputFormula;
  }

  _getCanonicalUnfilteredMapper() {
    const stamp = `${this._generation}:${this._viewVersion}:${this._colMutationEpoch}`;
    if (this._canonUnfilteredMapperCache !== null && this._canonUnfilteredMapperStamp === stamp) {
      return this._canonUnfilteredMapperCache;
    }
    const totalPhys = this._totalPhysicalRows;
    let canonIds = null;
    let canonBaseLen = this.getTotalPhysicalRows();
    let canonTailBase = this._tailOffsetBase;
    if (this._sortSpecs.length > 0) {
      if (this._unsortedViewMap !== null) {
        canonIds = this._rebuildUnsortedViewMap(this._unsortedViewMap, this._unsortedTailOffsetBase);
        canonBaseLen = canonIds ? canonIds.length : totalPhys;
        canonTailBase = this._unsortedTailOffsetBase;
      } else if (
        this._deletedPhysicalRows.size > 0 ||
        this._insertedRows.size > 0 ||
        this._unsortedTailOffsetBase !== 0
      ) {
        canonIds = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase);
        canonBaseLen = canonIds ? canonIds.length : totalPhys;
        canonTailBase = this._unsortedTailOffsetBase;
      } else {
        canonIds = null;
        canonBaseLen = totalPhys;
        canonTailBase = 0;
      }
    } else if (this._isFilterActive()) {
      if (this._unfilteredViewMap !== null) {
        canonIds = this._unfilteredViewMap;
        canonBaseLen = canonIds.length;
        canonTailBase = this._tailOffsetBase;
      } else if (
        this._deletedPhysicalRows.size > 0 ||
        this._insertedRows.size > 0 ||
        this._tailOffsetBase !== 0
      ) {
        canonIds = this._rebuildUnsortedViewMap(null, this._tailOffsetBase);
        canonBaseLen = canonIds ? canonIds.length : totalPhys;
        canonTailBase = this._tailOffsetBase;
      } else {
        canonIds = null;
        canonBaseLen = totalPhys;
        canonTailBase = 0;
      }
    } else if (this._viewMap !== null) {
      canonIds = this._viewMap;
      canonBaseLen = canonIds.length;
      canonTailBase = this._tailOffsetBase;
    }

    let revBuilt = false;
    let physToCanon = null;
    let specialToCanon = null;
    const ensureRev = () => {
      if (revBuilt) return;
      revBuilt = true;
      if (canonIds === null) return;
      physToCanon = new Int32Array(totalPhys);
      physToCanon.fill(-1);
      specialToCanon = new Map();
      for (let i = 0; i < canonIds.length; i++) {
        const rid = canonIds[i];
        if (rid < totalPhys) {
          physToCanon[rid] = i;
        } else {
          specialToCanon.set(rid, i);
        }
      }
    };

    const uRowToRowId = (uRow) => {
      if (uRow < 0) return -1;
      if (uRow < canonBaseLen) {
        return canonIds !== null ? canonIds[uRow] : uRow;
      }
      return (VIRTUAL_TAIL_ROW_BASE + canonTailBase + (uRow - canonBaseLen)) >>> 0;
    };

    const rowIdToURow = (rid) => {
      if (rid < 0) return -1;
      if (canonIds === null) {
        if (rid < canonBaseLen) return rid;
        if (isVirtualTailRowId(rid)) {
          const off = virtualTailOffset(rid);
          if (off >= canonTailBase) return canonBaseLen + (off - canonTailBase);
        }
        return -1;
      }
      ensureRev();
      if (rid < totalPhys) return physToCanon[rid];
      if (specialToCanon.has(rid)) return specialToCanon.get(rid);
      if (isVirtualTailRowId(rid)) {
        const off = virtualTailOffset(rid);
        if (off >= canonTailBase) return canonBaseLen + (off - canonTailBase);
      }
      return -1;
    };

    const mapper = { canonBaseLen, uRowToRowId, rowIdToURow };
    this._canonUnfilteredMapperCache = mapper;
    this._canonUnfilteredMapperStamp = stamp;
    return mapper;
  }

  _getRowIdForCanonicalUnfilteredRow(uRow) {
    if (uRow < 0) return -1;
    return this._getCanonicalUnfilteredMapper().uRowToRowId(uRow);
  }

  _getCanonicalRowForRowId(rowId) {
    if (rowId === -1) return -1;
    return this._getCanonicalUnfilteredMapper().rowIdToURow(rowId);
  }

  _getCanonicalRowForViewRow(viewRow) {
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return -1;
    const uRow = this._getCanonicalUnfilteredMapper().rowIdToURow(rowId);
    return uRow >= 0 ? uRow : viewRow;
  }

  _getCanonicalUnfilteredRowCount() {
    const mapper = this._getCanonicalUnfilteredMapper();
    return mapper.canonBaseLen + this._extraRows;
  }

  _peekCanonicalRawCellForFormula(uRow, col, tempPages = null) {
    if (col < 0 || col >= this._columns.length) return '';
    const rowId = this._getRowIdForCanonicalUnfilteredRow(uRow);
    if (rowId === -1) return '';
    const colDef = this._columns[col];

    const rowEdits = this._cellEdits.get(rowId);
    if (rowEdits && rowEdits.has(colDef.id)) {
      return rowEdits.get(colDef.id);
    }

    if (isInsertedRowId(rowId) || (colDef.origCol === -1 && !colDef.concatSpec)) {
      return '';
    }

    if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
      return '';
    }

    const row = this._peekPhysicalRowCached(rowId, tempPages);
    if (row === null) return LOADING_SENTINEL;
    return this._evalPhysicalColValue(colDef, rowId, row);
  }

  _getCanonicalRawFormulaForViewRow(viewRow, col, tempPages = null) {
    if (col < 0 || col >= this._columns.length) return '';
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return '';
    const colDef = this._columns[col];
    const rowEdits = this._cellEdits.get(rowId);
    if (rowEdits && rowEdits.has(colDef.id)) {
      return rowEdits.get(colDef.id);
    }
    if (isInsertedRowId(rowId) || (colDef.origCol === -1 && !colDef.concatSpec)) {
      return '';
    }
    if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
      return '';
    }
    const row = this._peekPhysicalRowCached(rowId, tempPages);
    if (row === null) return LOADING_SENTINEL;
    return this._evalPhysicalColValue(colDef, rowId, row);
  }

  _peekRawCellForFormula(viewRow, col, tempPages = null) {
    if (col < 0 || col >= this._columns.length) return '';
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return '';
    const colDef = this._columns[col];
    const formulaOk = this._isFormulaEnabledCol(colDef);

    const rowEdits = this._cellEdits.get(rowId);
    if (rowEdits && rowEdits.has(colDef.id)) {
      const ev = rowEdits.get(colDef.id);
      return formulaOk ? this._toViewFormulaIfSorted(ev) : ev;
    }

    if (isInsertedRowId(rowId) || (colDef.origCol === -1 && !colDef.concatSpec)) {
      return '';
    }

    if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
      return '';
    }

    const row = this._peekPhysicalRowCached(rowId, tempPages);
    if (row === null) return LOADING_SENTINEL;
    const val = this._evalPhysicalColValue(colDef, rowId, row);
    return formulaOk ? this._toViewFormulaIfSorted(val) : val;
  }

  async _loadFormulaDepPages(initialFormulas, tempPages, maxDepth = 6, guardFn = null, forceCanonical = false) {
    if (!initialFormulas || initialFormulas.length === 0 || !this._source || this._indexedPageCount <= 0) {
      return true;
    }
    const useCanonicalEval = forceCanonical || this._isFilterActive() || this._sortSpecs.length > 0;
    const totalRows = useCanonicalEval ? this._getCanonicalUnfilteredRowCount() : this.getRowCount();
    const colCount = this.getColCount();
    const pageSize = this._pageSize;
    const indexedPages = this._indexedPageCount;
    const seenFormulas = new Set();
    let frontier = [];
    for (let i = 0; i < initialFormulas.length; i++) {
      const f = initialFormulas[i];
      if (typeof f === 'string' && f.length > 1 && f.charCodeAt(0) === 61 && !seenFormulas.has(f)) {
        seenFormulas.add(f);
        frontier.push(f);
      }
    }

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      if (guardFn && !guardFn()) return false;
      const allSpans = [];
      const missingPages = new Set();
      for (let i = 0; i < frontier.length; i++) {
        const spans = extractFormulaRowSpans(frontier[i]);
        if (!spans || spans.length === 0) continue;
        for (let s = 0; s < spans.length; s++) {
          const sp = spans[s];
          allSpans.push(sp);
          const lo = Math.max(0, sp.r1 | 0);
          const hi = Math.min(totalRows - 1, sp.r2 | 0);
          for (let vr = lo; vr <= hi; vr++) {
            const rid = useCanonicalEval
              ? this._getRowIdForCanonicalUnfilteredRow(vr)
              : this._getRowIdForViewRow(vr);
            if (rid >= 0 && !isInsertedRowId(rid) && this._peekPhysicalRowCached(rid, tempPages) === null) {
              const p = Math.floor(rid / pageSize);
              if (p >= 0 && p < indexedPages) missingPages.add(p);
            }
          }
        }
      }

      if (missingPages.size > 0) {
        const sortedPages = Array.from(missingPages).sort((a, b) => a - b);
        const CHUNK_PAGES = 64;
        for (let b = 0; b < sortedPages.length; b += CHUNK_PAGES) {
          const end = Math.min(sortedPages.length, b + CHUNK_PAGES);
          const batchSet = new Set();
          for (let k = b; k < end; k++) batchSet.add(sortedPages[k]);
          const loaded = await this._loadTempPagesMap(batchSet, false);
          if (guardFn && !guardFn()) return false;
          if (loaded && loaded.size > 0) {
            for (const [p, rows] of loaded.entries()) {
              tempPages.set(p, rows);
            }
          }
        }
      }

      const nextFrontier = [];
      for (let s = 0; s < allSpans.length; s++) {
        const sp = allSpans[s];
        const lo = Math.max(0, sp.r1 | 0);
        const hi = Math.min(totalRows - 1, sp.r2 | 0);
        const clo = Math.max(0, sp.c1 | 0);
        const chi = Math.min(colCount - 1, sp.c2 | 0);
        if (lo <= hi && clo <= chi && (hi - lo + 1) * (chi - clo + 1) <= 256) {
          for (let vr = lo; vr <= hi; vr++) {
            for (let c = clo; c <= chi; c++) {
              if (!this.isColumnFormulaEnabled(c)) continue;
              const v = useCanonicalEval
                ? this._peekCanonicalRawCellForFormula(vr, c, tempPages)
                : this._peekRawCellForFormula(vr, c, tempPages);
              if (typeof v === 'string' && v.length > 1 && v.charCodeAt(0) === 61 && !seenFormulas.has(v)) {
                seenFormulas.add(v);
                nextFrontier.push(v);
              }
            }
          }
        }
      }
      frontier = nextFrontier;
    }
    return true;
  }

  _enqueueAsyncFormulaResolve(key, viewRow, col, raw, stamp, evalCurrentKey = key) {
    if (this._formulaPendingSet.has(key)) return;
    this._formulaPendingSet.add(key);
    this._formulaResolveQueue.set(key, { key, viewRow, col, raw, stamp, evalCurrentKey });
    if (!this._formulaResolveScheduled) {
      this._formulaResolveScheduled = true;
      queueMicrotask(() => {
        void this._flushAsyncFormulaResolves();
      });
    }
  }

  async _flushAsyncFormulaResolves() {
    this._formulaResolveScheduled = false;
    if (this._formulaResolveQueue.size === 0) return;

    const gen = this._generation;
    const stamp = this._getFormulaCacheStamp();
    const batch = [];
    for (const [key, item] of this._formulaResolveQueue.entries()) {
      this._formulaResolveQueue.delete(key);
      if (item.stamp === stamp) {
        batch.push(item);
      } else {
        this._formulaPendingSet.delete(key);
      }
    }
    if (batch.length === 0) return;

    if (this._isIndexing) {
      await this._indexingPromise;
      if (gen !== this._generation || stamp !== this._getFormulaCacheStamp()) return;
    }

    const tempPages = new Map();
    const ok = await this._loadFormulaDepPages(
      batch.map((it) => it.raw),
      tempPages,
      6,
      () => gen === this._generation && stamp === this._getFormulaCacheStamp()
    );
    if (!ok || gen !== this._generation || stamp !== this._getFormulaCacheStamp()) {
      return;
    }

    const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    let resolvedAny = false;
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i];
      const val = evaluateFormula(
        item.raw,
        (r, c) => {
          const v = useCanonicalEval
            ? this._peekCanonicalRawCellForFormula(r, c, tempPages)
            : this._peekRawCellForFormula(r, c, tempPages);
          return v === LOADING_SENTINEL ? '' : v;
        },
        { currentKey: item.evalCurrentKey || item.key, isFormulaCol }
      );
      if (this._formulaEvalCache.size >= 50000) this._formulaEvalCache.clear();
      this._formulaEvalCache.set(item.key, val);
      this._formulaPendingSet.delete(item.key);
      resolvedAny = true;
    }

    if (resolvedAny) {
      this._onInvalidate('formula-eval');
    }

    if (this._formulaResolveQueue.size > 0 && !this._formulaResolveScheduled) {
      this._formulaResolveScheduled = true;
      queueMicrotask(() => {
        void this._flushAsyncFormulaResolves();
      });
    }
  }

  getRawCell(viewRow, col) {
    if (col < 0 || col >= this._columns.length) return '';
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return '';
    const colDef = this._columns[col];
    const formulaOk = this._isFormulaEnabledCol(colDef);

    const rowEdits = this._cellEdits.get(rowId);
    if (rowEdits && rowEdits.has(colDef.id)) {
      const ev = rowEdits.get(colDef.id);
      return formulaOk ? this._toViewFormulaIfSorted(ev) : ev;
    }

    if (isInsertedRowId(rowId) || (colDef.origCol === -1 && !colDef.concatSpec)) {
      return '';
    }

    if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
      return '';
    }

    const row = this._readPhysicalRowCached(rowId);
    if (row === null) return LOADING_SENTINEL;
    const val = this._evalPhysicalColValue(colDef, rowId, row);
    return formulaOk ? this._toViewFormulaIfSorted(val) : val;
  }

  getCell(viewRow, col) {
    const colDef = col >= 0 && col < this._columns.length ? this._columns[col] : null;
    const raw = this.getRawCell(viewRow, col);
    if (
      raw === LOADING_SENTINEL ||
      !this._isFormulaEnabledCol(colDef) ||
      typeof raw !== 'string' ||
      !raw.startsWith('=') ||
      raw.slice(1).trim().length === 0
    ) {
      return raw;
    }
    const stamp = this._syncFormulaEvalCache();
    const key = `${viewRow}:${col}`;
    if (this._formulaEvalCache.has(key)) {
      return this._formulaEvalCache.get(key);
    }
    const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
    const evalRaw = useCanonicalEval ? this._getCanonicalRawFormulaForViewRow(viewRow, col, null) : raw;
    const evalCurrentKey = useCanonicalEval ? `${this._getCanonicalRowForViewRow(viewRow)}:${col}` : key;
    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    const fastVal = evalRaw === LOADING_SENTINEL
      ? LOADING_SENTINEL
      : evaluateFormula(
        evalRaw,
        (r, c) => useCanonicalEval
          ? this._peekCanonicalRawCellForFormula(r, c, null)
          : this._peekRawCellForFormula(r, c, null),
        { currentKey: evalCurrentKey, isFormulaCol }
      );
    if (fastVal !== LOADING_SENTINEL) {
      if (this._formulaEvalCache.size >= 50000) this._formulaEvalCache.clear();
      this._formulaEvalCache.set(key, fastVal);
      return fastVal;
    }
    this._enqueueAsyncFormulaResolve(key, viewRow, col, evalRaw === LOADING_SENTINEL ? raw : evalRaw, stamp, evalCurrentKey);
    return LOADING_SENTINEL;
  }

  // ==========================================================================
  // Sparse EditOverlay Mutations & Full Undo/Redo Stack
  // ==========================================================================

  _estimateUndoEntryChanges(entry) {
    if (!entry) return 1;
    if (Array.isArray(entry.changes)) return Math.max(1, entry.changes.length);
    if (entry.type === 'pasteBlock' && entry.appliedSlots) {
      // Compact TypedArray block occupies ~1/13th the memory per cell of object-based changes
      return Math.max(1, Math.ceil(entry.appliedSlots.length / 12));
    }
    if (Array.isArray(entry.edits)) return Math.max(1, entry.edits.length);
    if (Array.isArray(entry.rows)) return Math.max(1, entry.rows.length);
    if (entry.type === 'clearColBitmap' && Array.isArray(entry.colEntries)) {
      return Math.max(
        1,
        entry.colEntries.reduce((s, e) => s + (e.prevEdits?.length || 0) + Math.ceil((e.deltaBits?.byteLength || 0) / 64), 0)
      );
    }
    if (entry.type === 'deleteRows') {
      return Math.max(1, (Array.isArray(entry.entries) ? entry.entries.length : 0) + (Array.isArray(entry.tailCleared) ? entry.tailCleared.length : 0));
    }
    if (entry.type === 'deleteColumns' && Array.isArray(entry.items)) {
      return Math.max(1, entry.items.length);
    }
    if (entry.type === 'concatColumns') {
      return Math.max(1, (entry.newColEdits?.length || 0) + (entry.items?.length || 1));
    }
    if (entry.type === 'splitColumn') {
      return Math.max(1, (entry.newEdits?.length || 0) + (entry.srcChanges?.length || 0) + (entry.newColDefs?.length || 1));
    }
    if (entry.type === 'copyColumns' || entry.type === 'caseTransformCols') {
      return Math.max(1, (entry.newEdits?.length || 0) + (entry.newItems?.length || 1));
    }
    if (entry.type === 'headerRowMode' || entry.type === 'compound') {
      let sum = Array.isArray(entry.colRenames) ? entry.colRenames.length : 0;
      if (Array.isArray(entry.subEntries)) {
        for (let i = 0; i < entry.subEntries.length; i++) {
          sum += this._estimateUndoEntryChanges(entry.subEntries[i]);
        }
      }
      return Math.max(1, sum);
    }
    return 1;
  }

  _collectEvictedColIds(entry, outSet) {
    if (!entry) return;
    if ((entry.type === 'headerRowMode' || entry.type === 'compound') && Array.isArray(entry.subEntries)) {
      for (let i = 0; i < entry.subEntries.length; i++) {
        this._collectEvictedColIds(entry.subEntries[i], outSet);
      }
      return;
    }
    if ((entry.type === 'deleteColumn' || entry.type === 'insertColumn') && entry.colDef) {
      outSet.add(entry.colDef.id);
    } else if (entry.type === 'deleteColumns' && Array.isArray(entry.items)) {
      for (let i = 0; i < entry.items.length; i++) {
        const cd = entry.items[i]?.colDef;
        if (cd) outSet.add(cd.id);
      }
    } else if (entry.type === 'concatColumns') {
      if (entry.newColDef) outSet.add(entry.newColDef.id);
      if (Array.isArray(entry.items)) {
        for (let i = 0; i < entry.items.length; i++) {
          const cd = entry.items[i]?.colDef;
          if (cd) outSet.add(cd.id);
        }
      }
    } else if (entry.type === 'splitColumn') {
      if (Array.isArray(entry.newColDefs)) {
        for (let i = 0; i < entry.newColDefs.length; i++) {
          const cd = entry.newColDefs[i];
          if (cd) outSet.add(cd.id);
        }
      }
      if (entry.oldItem?.colDef) outSet.add(entry.oldItem.colDef.id);
    } else if (entry.type === 'copyColumns' || entry.type === 'caseTransformCols') {
      if (Array.isArray(entry.newItems)) {
        for (let i = 0; i < entry.newItems.length; i++) {
          const cd = entry.newItems[i]?.colDef;
          if (cd) outSet.add(cd.id);
        }
      }
      if (Array.isArray(entry.oldItems)) {
        for (let i = 0; i < entry.oldItems.length; i++) {
          const cd = entry.oldItems[i]?.colDef;
          if (cd) outSet.add(cd.id);
        }
      }
    }
  }

  _recordEvictedPhysFormulaOps(entry) {
    if (!entry) return;
    if ((entry.type === 'headerRowMode' || entry.type === 'compound') && Array.isArray(entry.subEntries)) {
      for (let i = 0; i < entry.subEntries.length; i++) {
        this._recordEvictedPhysFormulaOps(entry.subEntries[i]);
      }
    }
    if (entry.physFormulaOp) {
      this._evictedPhysFormulaColOps.push(entry.physFormulaOp);
    }
    if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
      for (let i = 0; i < entry.physFormulaOps.length; i++) {
        this._evictedPhysFormulaColOps.push(entry.physFormulaOps[i]);
      }
    }
  }

  _pushUndo(entry) {
    entry.prevRev = this._currentRev;
    entry.nextRev = this._nextRev++;
    entry.id = entry.nextRev;
    entry.timestamp = Date.now();
    this._currentRev = entry.nextRev;
    this._undoStack.push(entry);
    const evictedColIds = new Set();
    while (
      this._undoStack.length > MAX_UNDO_STACK &&
      !(this._compoundUndoGuardRev > 0 && this._undoStack[0] && this._undoStack[0].id >= this._compoundUndoGuardRev)
    ) {
      const evicted = this._undoStack.shift();
      this._collectEvictedColIds(evicted, evictedColIds);
      this._recordEvictedPhysFormulaOps(evicted);
      this._evictedUndoCount++;
      if (evicted && evicted.timestamp) this._evictedBaseTime = evicted.timestamp;
    }
    let totalChanges = 0;
    for (let i = 0; i < this._undoStack.length; i++) {
      totalChanges += this._estimateUndoEntryChanges(this._undoStack[i]);
    }
    while (
      this._undoStack.length > 1 &&
      totalChanges > MAX_UNDO_CHANGES &&
      !(this._compoundUndoGuardRev > 0 && this._undoStack[0] && this._undoStack[0].id >= this._compoundUndoGuardRev)
    ) {
      const evicted = this._undoStack.shift();
      this._collectEvictedColIds(evicted, evictedColIds);
      this._recordEvictedPhysFormulaOps(evicted);
      totalChanges -= this._estimateUndoEntryChanges(evicted);
      this._evictedUndoCount++;
      if (evicted && evicted.timestamp) this._evictedBaseTime = evicted.timestamp;
    }
    this._redoStack.length = 0;
    if (evictedColIds.size > 0) {
      const activeLookup = this._buildColLookupMap();
      const orphaned = [];
      for (const cid of evictedColIds) {
        if (!activeLookup.has(cid)) orphaned.push(cid);
      }
      if (orphaned.length > 0) {
        let removedAny = false;
        for (let i = 0; i < orphaned.length; i++) {
          if (this._clearedColBitmaps.delete(orphaned[i])) removedAny = true;
        }
        if (this._cellEdits.size > 0) {
          for (const [rid, rowEdits] of this._cellEdits.entries()) {
            for (let i = 0; i < orphaned.length; i++) {
              if (rowEdits.delete(orphaned[i])) removedAny = true;
            }
            if (rowEdits.size === 0) this._cellEdits.delete(rid);
          }
        }
        if (removedAny) this._cellEditsVersion++;
      }
    }
    this._historyVersion++;
    this._diffSessionCache.clear();
  }

  _applyCellChange(rowId, colId, val, setPresent) {
    if (setPresent) {
      if (val !== '' && val != null && isVirtualTailRowId(rowId)) {
        this._deletedTailRows.delete(rowId);
      }
      let rowEdits = this._cellEdits.get(rowId);
      if (!rowEdits) {
        rowEdits = new Map();
        this._cellEdits.set(rowId, rowEdits);
      }
      rowEdits.set(colId, val);
    } else {
      const rowEdits = this._cellEdits.get(rowId);
      if (rowEdits) {
        rowEdits.delete(colId);
        if (rowEdits.size === 0) this._cellEdits.delete(rowId);
      }
    }
    this._cellEditsVersion++;
  }

  _materializeViewMapIfNeeded() {
    if (this._viewMap !== null) return;
    const n = this.getTotalPhysicalRows();
    if (this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const tailStart = this._tailOffsetBase;
      const tailCount = maxEditedTailOffset >= tailStart ? maxEditedTailOffset - tailStart + 1 : 0;
      const map = new Uint32Array(n + tailCount);
      for (let i = 0; i < n; i++) map[i] = i;
      for (let off = 0; off < tailCount; off++) {
        map[n + off] = (VIRTUAL_TAIL_ROW_BASE + tailStart + off) >>> 0;
      }
      if (tailCount > 0) {
        this._tailOffsetBase = maxEditedTailOffset + 1;
      }
      this._viewMap = map;
      return;
    }
    const map = new Uint32Array(n);
    for (let i = 0; i < n; i++) map[i] = i;
    this._viewMap = map;
  }

  _rotateUint32Block(arr, fromRow, count, toRow) {
    if (!arr || count <= 0 || fromRow === toRow) return arr;
    const moved = arr.slice(fromRow, fromRow + count);
    if (toRow < fromRow) {
      arr.copyWithin(toRow + count, toRow, fromRow);
      arr.set(moved, toRow);
    } else {
      arr.copyWithin(fromRow, fromRow + count, toRow + count);
      arr.set(moved, toRow);
    }
    return arr;
  }

  _maybeReleaseIdentityViewMap() {
    if (
      this._viewMap !== null &&
      this._sortSpecs.length === 0 &&
      this._filterMap.size === 0 &&
      !this._globalQuery &&
      this._insertedRows.size === 0 &&
      this._deletedPhysicalRows.size === 0 &&
      this._deletedTailRows.size === 0 &&
      this._tailOffsetBase === 0 &&
      this._viewMap.length === this._totalPhysicalRows
    ) {
      const vm = this._viewMap;
      for (let i = 0, len = vm.length; i < len; i++) {
        if (vm[i] !== i) return;
      }
      this._viewMap = null;
      this._filteredRowIds = null;
    }
  }

  _canAutoPromoteColToFormulaNumber(colDef) {
    if (!colDef || colDef.typeManual || colDef.type !== 'string' || colDef.concatSpec) return false;
    if (colDef.origCol >= 0) {
      const p0 = this._pageCache.get(0);
      if (!p0 || !Array.isArray(p0.rows)) return false;
      const oc = colDef.origCol;
      const limit = Math.min(p0.rows.length, 128);
      for (let r = 0; r < limit; r++) {
        if (this._deletedPhysicalRows.has(r) || this._isPhysCellClearedByBitmap(r, colDef.id)) continue;
        const re = this._cellEdits.get(r);
        if (re && re.has(colDef.id)) continue;
        const raw = oc < p0.rows[r].length ? String(p0.rows[r][oc] ?? '').trim() : '';
        if (!raw) continue;
        if (Number.isNaN(parseNumericValue(raw)) && !FORMULA_LIKE_CELL_RE.test(raw)) {
          return false;
        }
      }
    }
    for (const [rid, re] of this._cellEdits.entries()) {
      if (!re.has(colDef.id)) continue;
      if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._deletedPhysicalRows.has(rid)) continue;
      const ev = String(re.get(colDef.id) ?? '').trim();
      if (!ev) continue;
      if (Number.isNaN(parseNumericValue(ev)) && !FORMULA_LIKE_CELL_RE.test(ev)) {
        return false;
      }
    }
    return true;
  }

  setCell(viewRow, col, value, label = 'Edit cell') {
    return this.setCellsBatch([{ viewRow, col, value }], label);
  }

  setCellsBatch(edits, label = '', opts = null) {
    if (!edits || edits.length === 0) return;
    const canonicalFormulas = Boolean(opts && opts.canonicalFormulas);
    const changes = [];
    let truncatedCount = 0;
    let maxTruncatedBytes = 0;
    let outOfBoundsCols = 0;
    const autoPromoteCheckedCols = new Set();
    const autoPromotedCols = [];

    for (let i = 0; i < edits.length; i++) {
      const { viewRow, col, value } = edits[i];
      if (!(col >= 0 && col < this._columns.length)) {
        if (col >= MAX_GRID_COLS) outOfBoundsCols++;
        continue;
      }
      const rowId = this._getRowIdForViewRow(viewRow);
      if (rowId === -1) continue;
      const colDef = this._columns[col];
      const colId = colDef.id;
      let rawNextVal = value == null ? '' : flattenCellLineBreaks(String(value));
      if (rawNextVal.length * 3 > MAX_CSV_FIELD_BYTES) {
        const clamped = clampStringUtf8Bytes(rawNextVal, MAX_CSV_FIELD_BYTES);
        if (clamped.truncated) {
          truncatedCount++;
          if (clamped.byteLength > maxTruncatedBytes) maxTruncatedBytes = clamped.byteLength;
          rawNextVal = clamped.text;
        }
      }
      if (
        rawNextVal.length > 1 &&
        rawNextVal.charCodeAt(0) === 61 &&
        !autoPromoteCheckedCols.has(colId) &&
        FORMULA_LIKE_CELL_RE.test(rawNextVal)
      ) {
        autoPromoteCheckedCols.add(colId);
        if (this._canAutoPromoteColToFormulaNumber(colDef)) {
          autoPromotedCols.push({
            colId,
            prevType: colDef.type,
            prevAutoType: colDef.autoType,
            prevBinary: Boolean(colDef.isBinaryBool),
            prevAutoBinary: Boolean(colDef.autoBinaryBool),
          });
          colDef.type = 'number';
          colDef.autoType = 'number';
          this._columnsVersion++;
        }
      }
      const formulaOk = this._isFormulaEnabledCol(colDef);
      const nextVal = formulaOk && !canonicalFormulas ? this._toCanonicalFormulaIfSorted(rawNextVal) : rawNextVal;

      const rowEdits = this._cellEdits.get(rowId);
      const hadPrev = Boolean(rowEdits && rowEdits.has(colId));
      const prevVal = hadPrev ? rowEdits.get(colId) : undefined;
      if (hadPrev && prevVal === nextVal) continue;

      let prevClearedByBitmap = false;
      if (!hadPrev) {
        if (isInsertedRowId(rowId) || (colDef.origCol < 0 && !colDef.concatSpec)) {
          if (nextVal === '') continue;
        } else if (this._isPhysCellClearedByBitmap(rowId, colId)) {
          if (nextVal === '') continue;
          prevClearedByBitmap = true;
        } else {
          const cachedRow = this._peekPhysicalRowCached(rowId);
          if (cachedRow !== null) {
            const origVal = this._evalPhysicalColValue(colDef, rowId, cachedRow);
            if (nextVal === origVal) continue;
          }
        }
      }

      this._applyCellChange(rowId, colId, nextVal, true);
      changes.push(
        prevClearedByBitmap
          ? { rowId, colId, prev: prevVal, next: nextVal, hadPrev, prevClearedByBitmap: true, viewRow, col }
          : { rowId, colId, prev: prevVal, next: nextVal, hadPrev, viewRow, col }
      );
    }

    if (changes.length > 0) {
      this._pushUndo({
        type: 'cells',
        changes,
        autoPromotedCols: autoPromotedCols.length > 0 ? autoPromotedCols : undefined,
        label: label || (changes.length === 1 ? 'Edit cell' : `Edit ${changes.length} cells`)
      });
      this._viewVersion++;
      this._onInvalidate();
    } else if (autoPromotedCols.length > 0) {
      this._revertAutoPromotedCols(autoPromotedCols);
    }
    if (truncatedCount > 0) {
      this._emitLimitWarning(
        'edit-field-bytes',
        `${truncatedCount === 1 ? 'Field input' : `${truncatedCount.toLocaleString()} fields`} (${(maxTruncatedBytes / 1048576).toFixed(2)} MB) exceeded the 8 MB per-cell limit and ${truncatedCount === 1 ? 'was' : 'were'} truncated.`
      );
    } else if (outOfBoundsCols > 0) {
      this._emitLimitWarning(
        'edit-col-limit',
        `Edit exceeded the ${MAX_GRID_COLS.toLocaleString()}-column (XFD) limit (${outOfBoundsCols.toLocaleString()} cell${outOfBoundsCols === 1 ? '' : 's'} omitted).`
      );
    }
  }

  _getPasteBlockChangesForRow(entry, rowId) {
    if (!entry || entry.type !== 'pasteBlock' || !entry.rowIds || !entry.appliedSlots) return null;
    if (!entry._rowIdToOff) {
      const m = new Map();
      const rids = entry.rowIds;
      for (let i = 0; i < rids.length; i++) m.set(rids[i], i);
      entry._rowIdToOff = m;
    }
    const rOff = entry._rowIdToOff.get(rowId);
    if (rOff === undefined) return null;

    const pCols = entry.colCount || 1;
    const minSlot = rOff * pCols;
    const maxSlot = minSlot + pCols - 1;
    const slots = entry.appliedSlots;
    let lo = 0;
    let hi = slots.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (slots[mid] < minSlot) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= slots.length || slots[lo] > maxSlot) return null;

    const out = [];
    for (let idx = lo; idx < slots.length && slots[idx] <= maxSlot; idx++) {
      const slot = slots[idx];
      const cOff = slot - minSlot;
      const prevRec = entry.prevBySlot ? entry.prevBySlot.get(slot) : undefined;
      out.push({
        rowId,
        colId: entry.colIds[cOff],
        prev: prevRec && prevRec.hadPrev ? prevRec.prev : undefined,
        next: entry.nextValues[idx],
        hadPrev: Boolean(prevRec && prevRec.hadPrev),
        prevClearedByBitmap: Boolean(prevRec && prevRec.prevClearedByBitmap),
      });
    }
    return out.length > 0 ? out : null;
  }

  /**
   * High-throughput 2D matrix paste that eliminates the 3,000,000-object `{ viewRow, col, value }`
   * allocation and records a compact TypedArray `pasteBlock` undo entry for large (>50k cell) pastes.
   */
  async pasteMatrix(startViewRow, startCol, matrix, { rowLimit = matrix?.length ?? 0, label = 'Paste', canonicalFormulas = false } = {}) {
    if (!Array.isArray(matrix) || matrix.length === 0 || rowLimit <= 0) {
      return { appliedCount: 0, maxR: startViewRow, maxC: startCol, clippedGridRows: 0, maxClippedCols: 0, truncatedFieldCount: 0, maxTruncatedFieldBytes: 0 };
    }
    const startGen = this._generation;
    const totalRows = this.getRowCount();
    const gridCols = this._columns.length;
    const sr = Math.max(0, startViewRow | 0);
    const sc = Math.max(0, startCol | 0);
    const requestedRows = Math.min(matrix.length, rowLimit | 0);

    let maxRowSpan = 0;
    let maxColWidth = 0;
    let clippedGridRows = 0;
    let maxClippedCols = (matrix._rawMaxCols && matrix._rawMaxCols > MAX_CSV_COLUMNS)
      ? matrix._rawMaxCols - MAX_CSV_COLUMNS
      : 0;

    for (let dr = 0; dr < requestedRows; dr++) {
      if (sr + dr >= totalRows) {
        clippedGridRows = requestedRows - dr;
        break;
      }
      maxRowSpan = dr + 1;
      const row = matrix[dr];
      const rLen = Array.isArray(row) ? row.length : 0;
      if (sc + rLen > gridCols) {
        const overflow = sc + rLen - gridCols;
        if (overflow > maxClippedCols) maxClippedCols = overflow;
      }
      const usableCols = Math.max(0, Math.min(rLen, gridCols - sc));
      if (usableCols > maxColWidth) maxColWidth = usableCols;
    }

    if (maxRowSpan === 0 || maxColWidth === 0) {
      return { appliedCount: 0, maxR: sr, maxC: sc, clippedGridRows, maxClippedCols, truncatedFieldCount: 0, maxTruncatedFieldBytes: 0 };
    }

    const estCells = maxRowSpan * maxColWidth;
    const useCompactBlock = estCells > 50_000;
    const autoPromoteCheckedCols = new Set();
    const autoPromotedCols = [];

    const colDefs = new Array(maxColWidth);
    const colIds = new Int32Array(maxColWidth);
    const colIndices = new Int32Array(maxColWidth);
    for (let dc = 0; dc < maxColWidth; dc++) {
      const c = sc + dc;
      colDefs[dc] = this._columns[c];
      colIds[dc] = this._columns[c].id;
      colIndices[dc] = c;
    }

    const smallChanges = useCompactBlock ? null : [];
    const rowIds = useCompactBlock ? new Uint32Array(maxRowSpan) : null;
    let appliedSlotsCap = useCompactBlock ? Math.min(estCells, Math.max(65536, estCells)) : 0;
    let appliedSlots = useCompactBlock ? new Uint32Array(appliedSlotsCap) : null;
    const nextValues = useCompactBlock ? [] : null;
    const prevBySlot = useCompactBlock ? new Map() : null;
    let appliedCount = 0;
    let maxR = sr;
    let maxC = sc;
    let truncatedFieldCount = 0;
    let maxTruncatedFieldBytes = 0;

    const CHUNK_CELLS = 250_000;
    let cellsVisitedSinceYield = 0;

    for (let dr = 0; dr < maxRowSpan; dr++) {
      const vr = sr + dr;
      const rowId = this._getRowIdForViewRow(vr);
      if (useCompactBlock) rowIds[dr] = rowId >= 0 ? rowId : 0;
      if (rowId === -1) continue;

      const row = matrix[dr];
      if (!Array.isArray(row) || row.length === 0) continue;
      const rowCols = Math.min(row.length, maxColWidth);
      if (vr > maxR) maxR = vr;
      if (sc + rowCols - 1 > maxC) maxC = sc + rowCols - 1;

      let rowEdits = this._cellEdits.get(rowId);
      const isInsRow = isInsertedRowId(rowId);
      const isTailRow = isVirtualTailRowId(rowId);
      const cachedRow = (!isInsRow && !isTailRow) ? this._peekPhysicalRowCached(rowId) : null;

      for (let dc = 0; dc < rowCols; dc++) {
        const colDef = colDefs[dc];
        const colId = colIds[dc];
        const rawCell = row[dc];
        let rawNextVal = rawCell == null ? '' : flattenCellLineBreaks(String(rawCell));
        if (rawNextVal.length * 3 > MAX_CSV_FIELD_BYTES) {
          const clamped = clampStringUtf8Bytes(rawNextVal, MAX_CSV_FIELD_BYTES);
          if (clamped.truncated) {
            truncatedFieldCount++;
            if (clamped.byteLength > maxTruncatedFieldBytes) maxTruncatedFieldBytes = clamped.byteLength;
            rawNextVal = clamped.text;
          }
        }
        if (
          rawNextVal.length > 1 &&
          rawNextVal.charCodeAt(0) === 61 &&
          !autoPromoteCheckedCols.has(colId) &&
          FORMULA_LIKE_CELL_RE.test(rawNextVal)
        ) {
          autoPromoteCheckedCols.add(colId);
          if (this._canAutoPromoteColToFormulaNumber(colDef)) {
            autoPromotedCols.push({
              colId,
              prevType: colDef.type,
              prevAutoType: colDef.autoType,
              prevBinary: Boolean(colDef.isBinaryBool),
              prevAutoBinary: Boolean(colDef.autoBinaryBool),
            });
            colDef.type = 'number';
            colDef.autoType = 'number';
            this._columnsVersion++;
          }
        }
        const formulaOk = this._isFormulaEnabledCol(colDef);
        const nextVal = formulaOk && !canonicalFormulas ? this._toCanonicalFormulaIfSorted(rawNextVal) : rawNextVal;

        const hadPrev = Boolean(rowEdits && rowEdits.has(colId));
        const prevVal = hadPrev ? rowEdits.get(colId) : undefined;
        if (hadPrev && prevVal === nextVal) continue;

        let prevClearedByBitmap = false;
        if (!hadPrev) {
          if (isInsRow || (colDef.origCol < 0 && !colDef.concatSpec)) {
            if (nextVal === '') continue;
          } else if (this._isPhysCellClearedByBitmap(rowId, colId)) {
            if (nextVal === '') continue;
            prevClearedByBitmap = true;
          } else if (cachedRow !== null) {
            const origVal = this._evalPhysicalColValue(colDef, rowId, cachedRow);
            if (nextVal === origVal) continue;
          }
        }

        if (nextVal !== '' && isTailRow) {
          this._deletedTailRows.delete(rowId);
        }
        if (!rowEdits) {
          rowEdits = new Map();
          this._cellEdits.set(rowId, rowEdits);
        }
        rowEdits.set(colId, nextVal);

        if (useCompactBlock) {
          const slot = dr * maxColWidth + dc;
          if (appliedCount >= appliedSlots.length) {
            const grown = new Uint32Array(Math.max(appliedCount + 1, appliedSlots.length * 2));
            grown.set(appliedSlots, 0);
            appliedSlots = grown;
          }
          appliedSlots[appliedCount] = slot;
          nextValues.push(nextVal);
          if (hadPrev || prevClearedByBitmap) {
            prevBySlot.set(slot, { prev: prevVal, hadPrev, prevClearedByBitmap });
          }
          appliedCount++;
        } else {
          const c = sc + dc;
          smallChanges.push(
            prevClearedByBitmap
              ? { rowId, colId, prev: prevVal, next: nextVal, hadPrev, prevClearedByBitmap: true, viewRow: vr, col: c }
              : { rowId, colId, prev: prevVal, next: nextVal, hadPrev, viewRow: vr, col: c }
          );
          appliedCount++;
        }
      }

      cellsVisitedSinceYield += rowCols;
      if (useCompactBlock && cellsVisitedSinceYield >= CHUNK_CELLS && dr + 1 < maxRowSpan) {
        cellsVisitedSinceYield = 0;
        await yieldFrame();
        if (startGen !== this._generation) {
          return { appliedCount: 0, stale: true, maxR, maxC, clippedGridRows, maxClippedCols, truncatedFieldCount, maxTruncatedFieldBytes };
        }
      }
    }

    if (appliedCount > 0) {
      this._cellEditsVersion++;
      if (useCompactBlock) {
        const trimmedSlots = appliedCount === appliedSlots.length ? appliedSlots : appliedSlots.subarray(0, appliedCount);
        this._pushUndo({
          type: 'pasteBlock',
          label: label || 'Paste',
          startViewRow: sr,
          startCol: sc,
          rowCount: maxRowSpan,
          colCount: maxColWidth,
          rowIds,
          colIds,
          colIndices,
          appliedSlots: trimmedSlots,
          nextValues,
          prevBySlot,
          autoPromotedCols: autoPromotedCols.length > 0 ? autoPromotedCols : undefined,
        });
      } else {
        this._pushUndo({
          type: 'cells',
          changes: smallChanges,
          autoPromotedCols: autoPromotedCols.length > 0 ? autoPromotedCols : undefined,
          label: label || (smallChanges.length === 1 ? 'Edit cell' : `Edit ${smallChanges.length} cells`),
        });
      }
      this._viewVersion++;
      this._onInvalidate();
    } else if (autoPromotedCols.length > 0) {
      this._revertAutoPromotedCols(autoPromotedCols);
    }

    return {
      appliedCount,
      maxR,
      maxC,
      clippedGridRows,
      maxClippedCols,
      truncatedFieldCount,
      maxTruncatedFieldBytes,
    };
  }

  _getCanonicalUnsortedIndexMap(targetRowIdSet) {
    const map = new Map();
    if (!targetRowIdSet || targetRowIdSet.size === 0) return map;
    if (this._unsortedViewMap !== null) {
      const uns = this._unsortedViewMap;
      let rank = 0;
      for (let i = 0; i < uns.length; i++) {
        const rid = uns[i];
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
        if (targetRowIdSet.has(rid)) {
          map.set(rid, rank);
          if (map.size === targetRowIdSet.size) return map;
        }
        rank++;
      }
      if (map.size < targetRowIdSet.size && this._insertedRows.size > 0) {
        const present = new Set(uns);
        const ins = Array.from(this._insertedRows).sort((a, b) => a - b);
        for (let i = 0; i < ins.length; i++) {
          const id = ins[i];
          if (present.has(id) || this._deletedPhysicalRows.has(id) || this._deletedTailRows.has(id)) continue;
          if (targetRowIdSet.has(id)) {
            map.set(id, rank);
            if (map.size === targetRowIdSet.size) return map;
          }
          rank++;
        }
      }
      return map;
    }
    const totalPhys = this._totalPhysicalRows;
    let rank = 0;
    for (let p = 0; p < totalPhys; p++) {
      if (this._deletedPhysicalRows.has(p)) continue;
      if (targetRowIdSet.has(p)) {
        map.set(p, rank);
        if (map.size === targetRowIdSet.size) return map;
      }
      rank++;
    }
    if (this._unsortedTailOffsetBase > 0) {
      for (let off = 0; off < this._unsortedTailOffsetBase; off++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (targetRowIdSet.has(rid)) {
          map.set(rid, rank);
          if (map.size === targetRowIdSet.size) return map;
        }
        rank++;
      }
    }
    if (this._insertedRows.size > 0) {
      const ins = Array.from(this._insertedRows).sort((a, b) => a - b);
      for (let i = 0; i < ins.length; i++) {
        const id = ins[i];
        if (this._deletedPhysicalRows.has(id) || this._deletedTailRows.has(id)) continue;
        if (targetRowIdSet.has(id)) {
          map.set(id, rank);
          if (map.size === targetRowIdSet.size) return map;
        }
        rank++;
      }
    }
    return map;
  }

  insertRow(atViewRow, opts = null) {
    const canonicalTop = Boolean(opts && opts.canonicalTop);
    if (this._getBaseViewRowCount() >= MAX_GRID_ROWS) {
      this._emitLimitWarning(
        'insert-row-limit',
        `Cannot insert row: maximum grid limit of ${MAX_GRID_ROWS.toLocaleString()} rows reached.`
      );
      return false;
    }
    const prevViewMapWasNull = this._viewMap === null;
    const prevTailOffsetBase = this._tailOffsetBase;
    const prevUnfilteredWasNull = this._unfilteredViewMap === null;
    const prevUnsortedWasNull = this._unsortedViewMap === null;
    const prevUnsortedTailOffsetBase = this._unsortedTailOffsetBase;
    this._materializeViewMapIfNeeded();
    const reqIdx = Math.max(0, Math.min(this.getRowCount(), Math.floor(atViewRow)));
    if (!this._isFilterActive() && reqIdx > this._viewMap.length) {
      const extraCount = reqIdx - this._viewMap.length;
      const prevLen = this._viewMap.length;
      const grown = new Uint32Array(prevLen + extraCount);
      grown.set(this._viewMap, 0);
      for (let off = 0; off < extraCount; off++) {
        grown[prevLen + off] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + off) >>> 0;
      }
      this._viewMap = grown;
      this._tailOffsetBase += extraCount;
    }
    let promotedTailBase = this._tailOffsetBase;
    const n = this._viewMap.length;
    const idx = Math.max(0, Math.min(n, reqIdx));
    const anchorRowId = idx < n ? this._viewMap[idx] : null;
    const rowId = INSERTED_ROW_BASE + this._nextInsertedSeq++;
    this._insertedRows.add(rowId);

    const next = new Uint32Array(n + 1);
    next.set(this._viewMap.subarray(0, idx), 0);
    next[idx] = rowId;
    next.set(this._viewMap.subarray(idx), idx + 1);
    this._viewMap = next;

    let unfilteredInsAt = -1;
    if (this._filterMap.size > 0 || this._globalQuery) {
      this._insertedMatchingIds.push(rowId);
      if (this._unfilteredViewMap === null) {
        const unfList = [];
        for (let r = 0; r < this._totalPhysicalRows; r++) {
          if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
        }
        for (let off = 0; off < this._tailOffsetBase; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) unfList.push(rid);
        }
        this._unfilteredViewMap = Uint32Array.from(unfList);
      }
      if (!canonicalTop && anchorRowId !== null && isVirtualTailRowId(anchorRowId)) {
        const targetTail = virtualTailOffset(anchorRowId) + 1;
        if (targetTail > this._tailOffsetBase) {
          const present = new Set(this._unfilteredViewMap);
          const toAppend = [];
          for (let off = this._tailOffsetBase; off < targetTail; off++) {
            const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
            if (!this._deletedTailRows.has(rid) && !present.has(rid)) {
              toAppend.push(rid);
            }
          }
          if (toAppend.length > 0) {
            const grownUnf = new Uint32Array(this._unfilteredViewMap.length + toAppend.length);
            grownUnf.set(this._unfilteredViewMap, 0);
            for (let i = 0; i < toAppend.length; i++) {
              grownUnf[this._unfilteredViewMap.length + i] = toAppend[i];
            }
            this._unfilteredViewMap = grownUnf;
          }
          this._tailOffsetBase = targetTail;
          promotedTailBase = this._tailOffsetBase;
        }
      }
      const anchorPos = !canonicalTop && anchorRowId !== null ? this._unfilteredViewMap.indexOf(anchorRowId) : -1;
      const insAt = canonicalTop ? 0 : (anchorPos >= 0 ? anchorPos : this._unfilteredViewMap.length);
      unfilteredInsAt = insAt;
      const nextUnfiltered = new Uint32Array(this._unfilteredViewMap.length + 1);
      nextUnfiltered.set(this._unfilteredViewMap.subarray(0, insAt), 0);
      nextUnfiltered[insAt] = rowId;
      nextUnfiltered.set(this._unfilteredViewMap.subarray(insAt), insAt + 1);
      this._unfilteredViewMap = nextUnfiltered;
    }

    let sortedShiftRow = -1;
    if (this._sortSpecs.length > 0) {
      if (this._unsortedViewMap === null) {
        const rebuilt = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase) || new Uint32Array(0);
        this._unsortedViewMap = rebuilt.filter((id) => id !== rowId);
      }
      const targetUnsTail = Math.max(
        this._unsortedTailOffsetBase,
        promotedTailBase,
        (!canonicalTop && anchorRowId !== null && isVirtualTailRowId(anchorRowId)) ? (virtualTailOffset(anchorRowId) + 1) : 0
      );
      if (targetUnsTail > this._unsortedTailOffsetBase) {
        const present = new Set(this._unsortedViewMap);
        const toAppend = [];
        for (let off = this._unsortedTailOffsetBase; off < targetUnsTail; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid) && !present.has(rid)) {
            toAppend.push(rid);
          }
        }
        if (toAppend.length > 0) {
          const grownUns = new Uint32Array(this._unsortedViewMap.length + toAppend.length);
          grownUns.set(this._unsortedViewMap, 0);
          for (let i = 0; i < toAppend.length; i++) {
            grownUns[this._unsortedViewMap.length + i] = toAppend[i];
          }
          this._unsortedViewMap = grownUns;
        }
        this._unsortedTailOffsetBase = targetUnsTail;
      }
      const anchorPos = !canonicalTop && anchorRowId !== null ? this._unsortedViewMap.indexOf(anchorRowId) : -1;
      const insAt = canonicalTop ? 0 : (anchorPos >= 0 ? anchorPos : this._unsortedViewMap.length);
      sortedShiftRow = 0;
      for (let k = 0; k < insAt; k++) {
        const rid = this._unsortedViewMap[k];
        if (
          !this._deletedPhysicalRows.has(rid) &&
          !this._deletedTailRows.has(rid) &&
          (!isInsertedRowId(rid) || isVirtualTailRowId(rid) || this._insertedRows.has(rid))
        ) {
          sortedShiftRow++;
        }
      }
      const nextUnsorted = new Uint32Array(this._unsortedViewMap.length + 1);
      nextUnsorted.set(this._unsortedViewMap.subarray(0, insAt), 0);
      nextUnsorted[insAt] = rowId;
      nextUnsorted.set(this._unsortedViewMap.subarray(insAt), insAt + 1);
      this._unsortedViewMap = nextUnsorted;
    }

    const shiftRow = canonicalTop
      ? 0
      : (this._sortSpecs.length > 0
          ? sortedShiftRow
          : ((this._isFilterActive() && unfilteredInsAt >= 0) ? unfilteredInsAt : idx));
    const formulaColIds = this._getFormulaEnabledColIdSet();
    const formulaRewrites = [];
    for (const [eRowId, rowEdits] of this._cellEdits.entries()) {
      for (const [colId, val] of rowEdits.entries()) {
        if (!formulaColIds.has(colId)) continue;
        if (typeof val === 'string' && val.startsWith('=')) {
          const nextFormula = shiftFormulaRowsOnInsert(val, shiftRow, 1);
          if (nextFormula !== val) {
            rowEdits.set(colId, nextFormula);
            formulaRewrites.push({ rowId: eRowId, colId, prevVal: val, nextVal: nextFormula });
          }
        }
      }
    }
    if (formulaRewrites.length > 0) this._cellEditsVersion++;
    const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insertRow', atRow: shiftRow, count: 1 };
    this._physFormulaColOps.push(physFormulaOp);

    this._colMutationEpoch++;
    this._pushUndo({
      type: 'insertRow',
      atViewRow: idx,
      rowId,
      anchorRowId,
      canonicalTop,
      unfilteredInsAt,
      prevViewMapWasNull,
      prevTailOffsetBase,
      promotedTailBase,
      prevUnfilteredWasNull,
      prevUnsortedWasNull,
      prevUnsortedTailOffsetBase,
      promotedUnsortedTailBase: this._unsortedTailOffsetBase,
      formulaRewrites,
      physFormulaOp
    });
    this._viewVersion++;
    this._onInvalidate();
    return rowId;
  }

  /**
   * Deletes rows in inclusive range [startViewRow, endViewRow].
   */
  deleteRows(startViewRow, endViewRow = startViewRow) {
    const rLow = Math.max(0, Math.min(startViewRow, endViewRow));
    const rHigh = Math.max(startViewRow, endViewRow);
    const totalRows = this.getRowCount();
    if (totalRows === 0 || rLow >= totalRows) return;
    const clampedHigh = Math.min(totalRows - 1, rHigh);

    const base = this._getBaseViewRowCount();
    const prevTailOffsetBase = this._tailOffsetBase;
    const baseEntries = [];
    const tailCleared = [];
    const tailCellDeltas = [];
    const formulaRewrites = [];
    let physFormulaOps = [];
    let tailShift = null;
    let hadTailShift = false;
    let deletedIdsSet = new Set();
    let canonMap = null;
    let beforeTailMap = null;
    let tailDelStartOffSaved = -1;

    const clearTailRowEdits = (rid, vr) => {
      const rowEdits = this._cellEdits.get(rid);
      if (rowEdits && rowEdits.size > 0) {
        for (const [colId, val] of rowEdits.entries()) {
          const colIdx = this._columns.findIndex((c) => c.id === colId);
          tailCleared.push({
            rowId: rid,
            colId,
            prev: val,
            next: '',
            hadPrev: true,
            viewRow: vr,
            col: colIdx >= 0 ? colIdx : 0
          });
        }
        this._cellEdits.delete(rid);
        this._cellEditsVersion++;
      }
    };

    // 1. Virtual tail rows (>= base): clear edits on deleted tail rows and shift lower tail rows upward.
    if (!this._isFilterActive() && clampedHigh >= base) {
      const tailStartVr = Math.max(base, rLow);
      const tailDelCount = clampedHigh - tailStartVr + 1;
      const tailDelStartOff = this._tailOffsetBase + (tailStartVr - base);
      const tailDelEndOff = tailDelStartOff + tailDelCount - 1;
      tailDelStartOffSaved = tailDelStartOff;
      beforeTailMap = new Map();
      for (const [rid, rowEdits] of this._cellEdits.entries()) {
        if (!isVirtualTailRowId(rid)) continue;
        if (virtualTailOffset(rid) < tailDelStartOff) continue;
        let snap = null;
        for (const [colId, val] of rowEdits.entries()) {
          if (val !== '' && val != null) {
            if (!snap) snap = new Map();
            snap.set(colId, String(val));
          }
        }
        if (snap) beforeTailMap.set(rid, snap);
      }
      for (let vr = tailStartVr; vr <= clampedHigh; vr++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + (vr - base)) >>> 0;
        clearTailRowEdits(rid, vr);
      }
      const toShift = [];
      for (const [rid, rowEdits] of this._cellEdits.entries()) {
        if (!isVirtualTailRowId(rid)) continue;
        const off = virtualTailOffset(rid);
        if (off > tailDelEndOff) {
          toShift.push({ off, rid, rowEdits });
        }
      }
      if (toShift.length > 0) {
        toShift.sort((a, b) => a.off - b.off);
        for (let i = 0; i < toShift.length; i++) {
          const item = toShift[i];
          this._cellEdits.delete(item.rid);
          const newRid = (VIRTUAL_TAIL_ROW_BASE + (item.off - tailDelCount)) >>> 0;
          this._cellEdits.set(newRid, item.rowEdits);
        }
        tailShift = { startOff: tailDelStartOff, count: tailDelCount };
        hadTailShift = true;
        this._cellEditsVersion++;
      }
    }

    // 2. Base rows (< base): splice from _viewMap.
    if (rLow < base) {
      this._materializeViewMapIfNeeded();
      const n = this._viewMap.length;
      const r1 = rLow;
      const r2 = Math.min(n - 1, clampedHigh);
      if (r1 <= r2) {
        const delCount = r2 - r1 + 1;
        let maxDelTailOff = -1;
        for (let i = r1; i <= r2; i++) {
          const id = this._viewMap[i];
          deletedIdsSet.add(id);
          if (isVirtualTailRowId(id)) {
            const off = virtualTailOffset(id);
            if (off > maxDelTailOff) maxDelTailOff = off;
          }
        }
        const materializeUnfilteredIfNeeded = () => {
          if (this._isFilterActive() && this._unfilteredViewMap === null) {
            const unfList = [];
            for (let r = 0; r < this._totalPhysicalRows; r++) {
              if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
            }
            for (let off = 0; off < this._tailOffsetBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid)) unfList.push(rid);
            }
            this._unfilteredViewMap = Uint32Array.from(unfList);
          }
        };
        if (maxDelTailOff >= this._tailOffsetBase) {
          const { maxEditedTailOffset } = this._getTailUsedBounds();
          const promoteEnd = Math.max(this._tailOffsetBase, maxEditedTailOffset + 1, maxDelTailOff + 1);
          if (this._isFilterActive()) {
            materializeUnfilteredIfNeeded();
            if (this._unfilteredViewMap !== null) {
              const toAppend = [];
              for (let off = this._tailOffsetBase; off < promoteEnd; off++) {
                const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
                if (!this._deletedTailRows.has(rid)) toAppend.push(rid);
              }
              if (toAppend.length > 0) {
                const prevLen = this._unfilteredViewMap.length;
                const grown = new Uint32Array(prevLen + toAppend.length);
                grown.set(this._unfilteredViewMap, 0);
                for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
                this._unfilteredViewMap = grown;
              }
            }
          }
          if (this._sortSpecs.length > 0 && this._unsortedViewMap !== null) {
            const unsStart = this._unsortedTailOffsetBase;
            if (promoteEnd > unsStart) {
              const toAppend = [];
              for (let off = unsStart; off < promoteEnd; off++) {
                const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
                if (!this._deletedTailRows.has(rid)) toAppend.push(rid);
              }
              if (toAppend.length > 0) {
                const prevLen = this._unsortedViewMap.length;
                const grown = new Uint32Array(prevLen + toAppend.length);
                grown.set(this._unsortedViewMap, 0);
                for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
                this._unsortedViewMap = grown;
              }
              this._unsortedTailOffsetBase = promoteEnd;
            }
          }
          this._tailOffsetBase = promoteEnd;
        }
        if (this._sortSpecs.length > 0 && deletedIdsSet.size > 0) {
          canonMap = this._getCanonicalUnsortedIndexMap(deletedIdsSet);
        }
        if (this._isFilterActive() && this._unfilteredViewMap === null && deletedIdsSet.size > 0) {
          materializeUnfilteredIfNeeded();
        }
        let unfilteredIdxMap = null;
        if (this._unfilteredViewMap !== null && deletedIdsSet.size > 0) {
          unfilteredIdxMap = new Map();
          const unf = this._unfilteredViewMap;
          const unfLen = unf.length;
          const nextUnf = new Uint32Array(unfLen);
          let uDst = 0;
          for (let u = 0; u < unfLen; u++) {
            const id = unf[u];
            if (deletedIdsSet.has(id)) {
              unfilteredIdxMap.set(id, u);
            } else {
              nextUnf[uDst++] = id;
            }
          }
          this._unfilteredViewMap = uDst === unfLen ? unf : nextUnf.slice(0, uDst);
        }
        let unsortedIdxMap = null;
        if (this._unsortedViewMap !== null && deletedIdsSet.size > 0) {
          unsortedIdxMap = new Map();
          const uns = this._unsortedViewMap;
          const unsLen = uns.length;
          const nextUns = new Uint32Array(unsLen);
          let sDst = 0;
          for (let u = 0; u < unsLen; u++) {
            const id = uns[u];
            if (deletedIdsSet.has(id)) {
              unsortedIdxMap.set(id, u);
            } else {
              nextUns[sDst++] = id;
            }
          }
          this._unsortedViewMap = sDst === unsLen ? uns : nextUns.slice(0, sDst);
        }
        let physDeleted = false;
        for (let i = r1; i <= r2; i++) {
          const rowId = this._viewMap[i];
          const isTail = isVirtualTailRowId(rowId);
          const isIns = !isTail && isInsertedRowId(rowId);
          const unfilteredIdx = unfilteredIdxMap !== null ? (unfilteredIdxMap.get(rowId) ?? -1) : -1;
          const unsortedIdx = unsortedIdxMap !== null ? (unsortedIdxMap.get(rowId) ?? -1) : -1;
          baseEntries.push({ viewRow: i, rowId, isInserted: isIns, isTail, unfilteredIdx, unsortedIdx });
          if (isTail) {
            this._deletedTailRows.add(rowId);
            const tPos = this._tailMatchingIds.indexOf(rowId);
            if (tPos !== -1) this._tailMatchingIds.splice(tPos, 1);
            clearTailRowEdits(rowId, i);
          } else if (isIns) {
            this._insertedRows.delete(rowId);
            if (this._insertedMatchingIds.length > 0) {
              const pos = this._insertedMatchingIds.indexOf(rowId);
              if (pos !== -1) this._insertedMatchingIds.splice(pos, 1);
            }
          } else {
            this._deletedPhysicalRows.add(rowId);
            physDeleted = true;
          }
        }
        if (physDeleted) this._cellEditsVersion++;
        if (this._filteredRowIds !== null && deletedIdsSet.size > 0) {
          this._filteredRowIds = this._filteredRowIds.filter((id) => !deletedIdsSet.has(id));
        }
        const next = new Uint32Array(n - delCount);
        next.set(this._viewMap.subarray(0, r1), 0);
        next.set(this._viewMap.subarray(r2 + 1), r1);
        this._viewMap = next;
      }
    }

    if (beforeTailMap !== null) {
      const baseAfterDelete = base - baseEntries.length;
      const affectedRids = new Set(beforeTailMap.keys());
      for (const rid of this._cellEdits.keys()) {
        if (isVirtualTailRowId(rid) && virtualTailOffset(rid) >= tailDelStartOffSaved) {
          affectedRids.add(rid);
        }
      }
      const sortedRids = Array.from(affectedRids).sort((a, b) => a - b);
      for (let i = 0; i < sortedRids.length; i++) {
        const rid = sortedRids[i];
        const prevRowMap = beforeTailMap.get(rid);
        const nextRowMap = this._cellEdits.get(rid);
        const colIds = new Set();
        if (prevRowMap) {
          for (const cid of prevRowMap.keys()) colIds.add(cid);
        }
        if (nextRowMap) {
          for (const cid of nextRowMap.keys()) colIds.add(cid);
        }
        const offRel = virtualTailOffset(rid) - this._tailOffsetBase;
        for (const colId of colIds) {
          const prevVal = prevRowMap && prevRowMap.has(colId) ? prevRowMap.get(colId) : '';
          const nextRaw = nextRowMap && nextRowMap.has(colId) ? nextRowMap.get(colId) : '';
          const nextVal = nextRaw != null ? String(nextRaw) : '';
          if (prevVal !== nextVal) {
            const colIdx = this._columns.findIndex((c) => c.id === colId);
            if (colIdx < 0) continue;
            tailCellDeltas.push({
              rowId: rid,
              colId,
              prev: prevVal,
              next: nextVal,
              hadPrev: true,
              viewRow: baseAfterDelete + offRel,
              prevViewRow: base + offRel,
              col: colIdx
            });
          }
        }
      }
    }

    if (baseEntries.length > 0 || tailCleared.length > 0 || hadTailShift) {
      const runs = [];
      if (this._sortSpecs.length > 0 && baseEntries.length > 0) {
        const idxs = [];
        for (let i = 0; i < baseEntries.length; i++) {
          const be = baseEntries[i];
          const ci = canonMap ? canonMap.get(be.rowId) : undefined;
          if (ci !== undefined) idxs.push(ci);
        }
        if (idxs.length > 0) {
          idxs.sort((a, b) => a - b);
          let runStart = idxs[0];
          let runLen = 1;
          for (let k = 1; k < idxs.length; k++) {
            if (idxs[k] === runStart + runLen) {
              runLen++;
            } else if (idxs[k] > runStart + runLen) {
              runs.push({ atRow: runStart, count: runLen });
              runStart = idxs[k];
              runLen = 1;
            }
          }
          runs.push({ atRow: runStart, count: runLen });
          runs.reverse();
        }
      } else if (!this._isFilterActive()) {
        runs.push({ atRow: rLow, count: clampedHigh - rLow + 1 });
      } else if (baseEntries.length > 0) {
        const idxs = baseEntries
          .map((be) => (be.unfilteredIdx >= 0 ? be.unfilteredIdx : be.viewRow))
          .sort((a, b) => a - b);
        let runStart = idxs[0];
        let runLen = 1;
        for (let k = 1; k < idxs.length; k++) {
          if (idxs[k] === runStart + runLen) {
            runLen++;
          } else if (idxs[k] > runStart + runLen) {
            runs.push({ atRow: runStart, count: runLen });
            runStart = idxs[k];
            runLen = 1;
          }
        }
        runs.push({ atRow: runStart, count: runLen });
        runs.reverse();
      }

      if (runs.length > 0) {
        const formulaColIds = this._getFormulaEnabledColIdSet();
        for (const [eRowId, rowEdits] of this._cellEdits.entries()) {
          if (deletedIdsSet.has(eRowId)) continue;
          for (const [colId, val] of rowEdits.entries()) {
            if (!formulaColIds.has(colId)) continue;
            if (typeof val === 'string' && val.startsWith('=')) {
              let cur = val;
              for (let k = 0; k < runs.length; k++) {
                cur = shiftFormulaRowsOnDelete(cur, runs[k].atRow, runs[k].count);
              }
              if (cur !== val) {
                rowEdits.set(colId, cur);
                formulaRewrites.push({ rowId: eRowId, colId, prevVal: val, nextVal: cur });
              }
            }
          }
        }
        if (formulaRewrites.length > 0) this._cellEditsVersion++;
        physFormulaOps = runs.map((run) => ({
          id: ++this._physFormulaOpSeq,
          type: 'deleteRows',
          atRow: run.atRow,
          count: run.count
        }));
        for (let k = 0; k < physFormulaOps.length; k++) {
          this._physFormulaColOps.push(physFormulaOps[k]);
        }
      }

      this._colMutationEpoch++;
      this._pushUndo({
        type: 'deleteRows',
        entries: baseEntries,
        baseRowDelta: -baseEntries.length,
        tailCleared,
        tailCellDeltas,
        tailShift,
        prevTailOffsetBase,
        promotedTailBase: this._tailOffsetBase,
        formulaRewrites,
        physFormulaOps
      });
      this._viewVersion++;
      this._onInvalidate();
    }
  }

  deleteViewRows(viewRowsInput, { customLabel = '' } = {}) {
    if (!viewRowsInput || viewRowsInput.length === 0) return 0;
    const totalRows = this.getRowCount();
    if (totalRows === 0) return 0;

    const rawArr = Array.from(viewRowsInput);
    rawArr.sort((a, b) => a - b);
    const vRows = [];
    let prevVr = -1;
    for (let i = 0; i < rawArr.length; i++) {
      const vr = rawArr[i] | 0;
      if (vr < 0 || vr >= totalRows || vr === prevVr) continue;
      vRows.push(vr);
      prevVr = vr;
    }
    if (vRows.length === 0) return 0;

    const prevTailOffsetBase = this._tailOffsetBase;
    const baseEntries = [];
    const tailCleared = [];
    const formulaRewrites = [];
    let physFormulaOps = [];
    const deletedIdsSet = new Set();
    let canonMap = null;

    const clearTailRowEdits = (rid, vr) => {
      const rowEdits = this._cellEdits.get(rid);
      if (rowEdits && rowEdits.size > 0) {
        for (const [colId, val] of rowEdits.entries()) {
          const colIdx = this._columns.findIndex((c) => c.id === colId);
          tailCleared.push({
            rowId: rid,
            colId,
            prev: val,
            next: '',
            hadPrev: true,
            viewRow: vr,
            col: colIdx >= 0 ? colIdx : 0
          });
        }
        this._cellEdits.delete(rid);
        this._cellEditsVersion++;
      }
    };

    this._materializeViewMapIfNeeded();
    const maxTargetVr = vRows[vRows.length - 1];
    if (!this._isFilterActive() && maxTargetVr >= this._viewMap.length) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const neededExtra = (maxTargetVr - this._viewMap.length) + 1;
      const promoteEnd = Math.max(
        this._tailOffsetBase + neededExtra,
        maxEditedTailOffset + 1
      );
      if (promoteEnd > this._tailOffsetBase) {
        const addCount = promoteEnd - this._tailOffsetBase;
        const prevLen = this._viewMap.length;
        const grown = new Uint32Array(prevLen + addCount);
        grown.set(this._viewMap, 0);
        for (let k = 0; k < addCount; k++) {
          grown[prevLen + k] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + k) >>> 0;
        }
        this._viewMap = grown;
        if (this._sortSpecs.length > 0 && this._unsortedViewMap !== null && promoteEnd > this._unsortedTailOffsetBase) {
          const toAppend = [];
          for (let off = this._unsortedTailOffsetBase; off < promoteEnd; off++) {
            const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
            if (!this._deletedTailRows.has(rid)) toAppend.push(rid);
          }
          if (toAppend.length > 0) {
            const uPrev = this._unsortedViewMap.length;
            const uGrown = new Uint32Array(uPrev + toAppend.length);
            uGrown.set(this._unsortedViewMap, 0);
            for (let k = 0; k < toAppend.length; k++) uGrown[uPrev + k] = toAppend[k];
            this._unsortedViewMap = uGrown;
          }
          this._unsortedTailOffsetBase = promoteEnd;
        }
        this._tailOffsetBase = promoteEnd;
      }
    }

    const n = this._viewMap.length;
    let maxDelTailOff = -1;
    for (let i = 0; i < vRows.length; i++) {
      const vr = vRows[i];
      if (vr >= n) break;
      const id = this._viewMap[vr];
      deletedIdsSet.add(id);
      if (isVirtualTailRowId(id)) {
        const off = virtualTailOffset(id);
        if (off > maxDelTailOff) maxDelTailOff = off;
      }
    }
    if (deletedIdsSet.size === 0) return 0;

    const materializeUnfilteredIfNeeded = () => {
      if (this._isFilterActive() && this._unfilteredViewMap === null) {
        const unfList = [];
        for (let r = 0; r < this._totalPhysicalRows; r++) {
          if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
        }
        for (let off = 0; off < this._tailOffsetBase; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) unfList.push(rid);
        }
        this._unfilteredViewMap = Uint32Array.from(unfList);
      }
    };

    if (maxDelTailOff >= this._tailOffsetBase) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const promoteEnd = Math.max(this._tailOffsetBase, maxEditedTailOffset + 1, maxDelTailOff + 1);
      if (this._isFilterActive()) {
        materializeUnfilteredIfNeeded();
        if (this._unfilteredViewMap !== null) {
          const toAppend = [];
          for (let off = this._tailOffsetBase; off < promoteEnd; off++) {
            const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
            if (!this._deletedTailRows.has(rid)) toAppend.push(rid);
          }
          if (toAppend.length > 0) {
            const prevLen = this._unfilteredViewMap.length;
            const grown = new Uint32Array(prevLen + toAppend.length);
            grown.set(this._unfilteredViewMap, 0);
            for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
            this._unfilteredViewMap = grown;
          }
        }
      }
      if (this._sortSpecs.length > 0 && this._unsortedViewMap !== null && promoteEnd > this._unsortedTailOffsetBase) {
        const toAppend = [];
        for (let off = this._unsortedTailOffsetBase; off < promoteEnd; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) toAppend.push(rid);
        }
        if (toAppend.length > 0) {
          const prevLen = this._unsortedViewMap.length;
          const grown = new Uint32Array(prevLen + toAppend.length);
          grown.set(this._unsortedViewMap, 0);
          for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
          this._unsortedViewMap = grown;
        }
        this._unsortedTailOffsetBase = promoteEnd;
      }
      this._tailOffsetBase = promoteEnd;
    }

    if (this._sortSpecs.length > 0) {
      canonMap = this._getCanonicalUnsortedIndexMap(deletedIdsSet);
    }
    if (this._isFilterActive() && this._unfilteredViewMap === null) {
      materializeUnfilteredIfNeeded();
    }
    let unfilteredIdxMap = null;
    if (this._unfilteredViewMap !== null) {
      unfilteredIdxMap = new Map();
      const unf = this._unfilteredViewMap;
      const unfLen = unf.length;
      const nextUnf = new Uint32Array(unfLen);
      let uDst = 0;
      for (let u = 0; u < unfLen; u++) {
        const id = unf[u];
        if (deletedIdsSet.has(id)) {
          unfilteredIdxMap.set(id, u);
        } else {
          nextUnf[uDst++] = id;
        }
      }
      this._unfilteredViewMap = uDst === unfLen ? unf : nextUnf.slice(0, uDst);
    }
    let unsortedIdxMap = null;
    if (this._unsortedViewMap !== null) {
      unsortedIdxMap = new Map();
      const uns = this._unsortedViewMap;
      const unsLen = uns.length;
      const nextUns = new Uint32Array(unsLen);
      let sDst = 0;
      for (let u = 0; u < unsLen; u++) {
        const id = uns[u];
        if (deletedIdsSet.has(id)) {
          unsortedIdxMap.set(id, u);
        } else {
          nextUns[sDst++] = id;
        }
      }
      this._unsortedViewMap = sDst === unsLen ? uns : nextUns.slice(0, sDst);
    }

    const nextView = new Uint32Array(Math.max(0, n - deletedIdsSet.size));
    let vPtr = 0;
    let dst = 0;
    let physDeleted = false;
    for (let i = 0; i < n; i++) {
      if (vPtr < vRows.length && i === vRows[vPtr]) {
        vPtr++;
        const rowId = this._viewMap[i];
        const isTail = isVirtualTailRowId(rowId);
        const isIns = !isTail && isInsertedRowId(rowId);
        const unfilteredIdx = unfilteredIdxMap !== null ? (unfilteredIdxMap.get(rowId) ?? -1) : -1;
        const unsortedIdx = unsortedIdxMap !== null ? (unsortedIdxMap.get(rowId) ?? -1) : -1;
        baseEntries.push({ viewRow: i, rowId, isInserted: isIns, isTail, unfilteredIdx, unsortedIdx });
        if (isTail) {
          this._deletedTailRows.add(rowId);
          const tPos = this._tailMatchingIds.indexOf(rowId);
          if (tPos !== -1) this._tailMatchingIds.splice(tPos, 1);
          clearTailRowEdits(rowId, i);
        } else if (isIns) {
          this._insertedRows.delete(rowId);
          if (this._insertedMatchingIds.length > 0) {
            const pos = this._insertedMatchingIds.indexOf(rowId);
            if (pos !== -1) this._insertedMatchingIds.splice(pos, 1);
          }
        } else {
          this._deletedPhysicalRows.add(rowId);
          physDeleted = true;
        }
      } else {
        nextView[dst++] = this._viewMap[i];
      }
    }
    this._viewMap = dst === nextView.length ? nextView : nextView.slice(0, dst);
    if (physDeleted) this._cellEditsVersion++;
    if (this._filteredRowIds !== null) {
      this._filteredRowIds = this._filteredRowIds.filter((id) => !deletedIdsSet.has(id));
    }

    const idxs = [];
    if (this._sortSpecs.length > 0) {
      for (let i = 0; i < baseEntries.length; i++) {
        const ci = canonMap ? canonMap.get(baseEntries[i].rowId) : undefined;
        if (ci !== undefined) idxs.push(ci);
      }
    } else if (this._isFilterActive()) {
      for (let i = 0; i < baseEntries.length; i++) {
        const be = baseEntries[i];
        idxs.push(be.unfilteredIdx >= 0 ? be.unfilteredIdx : be.viewRow);
      }
    } else {
      for (let i = 0; i < baseEntries.length; i++) {
        idxs.push(baseEntries[i].viewRow);
      }
    }

    const runs = [];
    if (idxs.length > 0) {
      idxs.sort((a, b) => a - b);
      let runStart = idxs[0];
      let runLen = 1;
      for (let k = 1; k < idxs.length; k++) {
        if (idxs[k] === runStart + runLen) {
          runLen++;
        } else if (idxs[k] > runStart + runLen) {
          runs.push({ atRow: runStart, count: runLen });
          runStart = idxs[k];
          runLen = 1;
        }
      }
      runs.push({ atRow: runStart, count: runLen });
      runs.reverse();
    }

    if (runs.length > 0) {
      const formulaColIds = this._getFormulaEnabledColIdSet();
      for (const [eRowId, rowEdits] of this._cellEdits.entries()) {
        if (deletedIdsSet.has(eRowId)) continue;
        for (const [colId, val] of rowEdits.entries()) {
          if (!formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            let cur = val;
            for (let k = 0; k < runs.length; k++) {
              cur = shiftFormulaRowsOnDelete(cur, runs[k].atRow, runs[k].count);
            }
            if (cur !== val) {
              rowEdits.set(colId, cur);
              formulaRewrites.push({ rowId: eRowId, colId, prevVal: val, nextVal: cur });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
      physFormulaOps = runs.map((run) => ({
        id: ++this._physFormulaOpSeq,
        type: 'deleteRows',
        atRow: run.atRow,
        count: run.count
      }));
      for (let k = 0; k < physFormulaOps.length; k++) {
        this._physFormulaColOps.push(physFormulaOps[k]);
      }
    }

    this._colMutationEpoch++;
    this._pushUndo({
      type: 'deleteRows',
      customLabel: customLabel || undefined,
      entries: baseEntries,
      baseRowDelta: -baseEntries.length,
      tailCleared,
      tailCellDeltas: [],
      tailShift: null,
      prevTailOffsetBase,
      promotedTailBase: this._tailOffsetBase,
      formulaRewrites,
      physFormulaOps
    });
    this._viewVersion++;
    this._onInvalidate();
    return baseEntries.length;
  }

  _canInsertColumnAt(atCol) {
    const idx = Math.max(0, Math.min(this._columns.length, Math.floor(atCol)));
    if (idx >= MAX_GRID_COLS) return false;
    if (this._columns.length < MAX_GRID_COLS) return true;
    const lastCol = this._columns[this._columns.length - 1];
    if (!lastCol || !lastCol.isTrailing || lastCol.name) return false;
    for (const rowEdits of this._cellEdits.values()) {
      const v = rowEdits.get(lastCol.id);
      if (v !== undefined && v !== '') return false;
    }
    return idx < this._columns.length;
  }

  insertColumn(atCol, headerName = '') {
    let idx = Math.max(0, Math.min(this._columns.length, Math.floor(atCol)));
    let poppedTrailingCol = null;
    if (this._columns.length >= MAX_GRID_COLS) {
      const lastCol = this._columns[this._columns.length - 1];
      let lastHasEdits = false;
      if (lastCol) {
        for (const rowEdits of this._cellEdits.values()) {
          const v = rowEdits.get(lastCol.id);
          if (v !== undefined && v !== '') {
            lastHasEdits = true;
            break;
          }
        }
      }
      if (lastCol && lastCol.isTrailing && !lastCol.name && !lastHasEdits && idx < this._columns.length) {
        poppedTrailingCol = { ...this._columns.pop() };
      } else {
        this._emitLimitWarning(
          'insert-col-limit',
          `Cannot insert column: maximum of ${MAX_GRID_COLS.toLocaleString()} columns (XFD) reached.`
        );
        return false;
      }
    }
    let cleanHeader = headerName ? flattenCellLineBreaks(String(headerName)) : '';
    if (cleanHeader.length * 3 > MAX_CSV_FIELD_BYTES) {
      const clamped = clampStringUtf8Bytes(cleanHeader, MAX_CSV_FIELD_BYTES);
      if (clamped.truncated) {
        cleanHeader = clamped.text;
        this._emitLimitWarning(
          'header-field-bytes',
          `Column header (${(clamped.byteLength / 1048576).toFixed(2)} MB) exceeded the 8 MB limit and was truncated.`
        );
      }
    }
    const colDef = {
      id: this._nextColId++,
      origCol: -1,
      name: cleanHeader,
      type: 'string',
      autoType: 'string',
      autoBinaryBool: false,
      typeManual: false,
      numberFormat: 'raw',
      decimalPlaces: null,
      isBinaryBool: false,
      isTrailing: false
    };
    this._columns.splice(idx, 0, colDef);
    const baseColDelta = idx <= this._baseColCount ? 1 : 0;
    this._baseColCount += baseColDelta;
    this._shiftColIndicesInState(idx, +1);
    this._colMutationEpoch++;
    this._columnsVersion++;
    const formulaColIds = this._getFormulaEnabledColIdSet();
    const formulaRewrites = [];
    for (const [rowId, rowEdits] of this._cellEdits.entries()) {
      for (const [colId, val] of rowEdits.entries()) {
        if (!formulaColIds.has(colId)) continue;
        if (typeof val === 'string' && val.startsWith('=')) {
          const nextFormula = shiftFormulaColumnsOnInsert(val, idx, 1);
          if (nextFormula !== val) {
            rowEdits.set(colId, nextFormula);
            formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
          }
        }
      }
    }
    if (formulaRewrites.length > 0) this._cellEditsVersion++;
    const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insert', atCol: idx, count: 1 };
    this._physFormulaColOps.push(physFormulaOp);
    this._pushUndo({ type: 'insertColumn', atCol: idx, colDef: { ...colDef }, poppedTrailingCol, baseColDelta, formulaRewrites, physFormulaOp });
    this._viewVersion++;
    this._onInvalidate();
  }

  clearColumnsInRange(r1, r2, c1, c2, label = '') {
    const totalRows = this.getRowCount();
    const colCount = this.getColCount();
    if (totalRows === 0 || colCount === 0) {
      return { changedCells: 0, rowCount: 0, colCount: 0 };
    }
    const rowLow = Math.max(0, Math.min(r1, r2) | 0);
    const rowHigh = Math.min(totalRows - 1, Math.max(r1, r2) | 0);
    const colLow = Math.max(0, Math.min(c1, c2) | 0);
    const colHigh = Math.min(colCount - 1, Math.max(c1, c2) | 0);
    if (rowLow > rowHigh || colLow > colHigh) {
      return { changedCells: 0, rowCount: 0, colCount: 0 };
    }

    const spanCells = (rowHigh - rowLow + 1) * (colHigh - colLow + 1);
    if (spanCells <= 50_000) {
      const changes = [];
      for (let vr = rowLow; vr <= rowHigh; vr++) {
        const rowId = this._getRowIdForViewRow(vr);
        if (rowId === -1) continue;
        const rowEdits = this._cellEdits.get(rowId);
        const isInsOrTail = isInsertedRowId(rowId);
        let cachedRow;
        let cachedRowLookedUp = false;

        for (let c = colLow; c <= colHigh; c++) {
          const colDef = this._columns[c];
          if (!colDef) continue;
          const colId = colDef.id;
          const hadPrev = Boolean(rowEdits && rowEdits.has(colId));
          const prevVal = hadPrev ? rowEdits.get(colId) : undefined;
          if (hadPrev && prevVal === '') continue;

          if (!hadPrev) {
            if (isInsOrTail || (colDef.origCol < 0 && !colDef.concatSpec)) continue;
            if (this._isPhysCellClearedByBitmap(rowId, colId)) continue;
            if (!cachedRowLookedUp) {
              cachedRow = this._peekPhysicalRowCached(rowId);
              cachedRowLookedUp = true;
            }
            if (cachedRow !== null) {
              const origVal = this._evalPhysicalColValue(colDef, rowId, cachedRow);
              if (origVal === '') continue;
            }
          }

          changes.push({ rowId, colId, prev: prevVal, next: '', hadPrev, viewRow: vr, col: c });
        }
      }

      if (changes.length > 0) {
        for (let i = 0; i < changes.length; i++) {
          const ch = changes[i];
          this._applyCellChange(ch.rowId, ch.colId, '', true);
        }
        this._pushUndo({
          type: 'cells',
          changes,
          label: label || (changes.length === 1 ? 'Delete column cell' : `Delete column values (${changes.length} cells)`),
        });
        this._viewVersion++;
        this._onInvalidate();
      }

      return {
        changedCells: changes.length,
        rowCount: rowHigh - rowLow + 1,
        colCount: colHigh - colLow + 1,
      };
    }

    // Large range (> 50,000 cells): O(rows/8) lazy per-column bitmap
    const bmRows = Math.max(1, this._totalPhysicalRows, this._isIndexing ? (this._estimatedTotalRows || 0) : 0);
    const bmBytes = Math.ceil(bmRows / 8);
    const colEntries = [];
    const hasCellEdits = this._cellEdits.size > 0;
    const hasCachedRows = this._pageCache.size > 0 || this._parsedRowLRU.size > 0;
    const viewMap = this._viewMap;
    const deletedPhys = this._deletedPhysicalRows;
    const pageSize = this._pageSize;

    for (let c = colLow; c <= colHigh; c++) {
      const colDef = this._columns[c];
      if (!colDef) continue;
      const colId = colDef.id;
      const hasBacking = colDef.origCol >= 0 || Boolean(colDef.concatSpec);
      if (!hasBacking && !hasCellEdits) continue;
      let deltaBits = hasBacking ? new Uint8Array(bmBytes) : null;
      const prevEdits = [];
      let clearedCount = 0;

      let bm = null;
      if (hasBacking) {
        bm = this._clearedColBitmaps.get(colId);
        if (!bm || bm.length < bmBytes) {
          const nextBm = new Uint8Array(bmBytes);
          if (bm) nextBm.set(bm);
          bm = nextBm;
          this._clearedColBitmaps.set(colId, bm);
        }
      }

      const ensureBitCapacity = (byteIdx) => {
        if (!hasBacking) return;
        if (byteIdx >= bm.length) {
          const nextLen = Math.max(byteIdx + 1, bm.length * 2);
          const nextBm = new Uint8Array(nextLen);
          nextBm.set(bm);
          bm = nextBm;
          this._clearedColBitmaps.set(colId, bm);
        }
        if (byteIdx >= deltaBits.length) {
          const nextLen = Math.max(byteIdx + 1, deltaBits.length * 2);
          const nextDelta = new Uint8Array(nextLen);
          nextDelta.set(deltaBits);
          deltaBits = nextDelta;
        }
      };

      if (viewMap === null && !hasCellEdits && hasBacking) {
        const physStart = rowLow;
        const physEnd = Math.min(rowHigh, bmRows - 1);
        if (physStart <= physEnd) {
          const startByte = physStart >>> 3;
          const endByte = physEnd >>> 3;
          const startMask = (0xFF << (physStart & 7)) & 0xFF;
          const endMask = (1 << ((physEnd & 7) + 1)) - 1;
          if (startByte === endByte) {
            const mask = startMask & endMask;
            const newly = (~bm[startByte]) & mask;
            if (newly) {
              bm[startByte] |= newly;
              deltaBits[startByte] |= newly;
              clearedCount += POPCOUNT8[newly];
            }
          } else {
            let newly = (~bm[startByte]) & startMask;
            if (newly) {
              bm[startByte] |= newly;
              deltaBits[startByte] |= newly;
              clearedCount += POPCOUNT8[newly];
            }
            for (let b = startByte + 1; b < endByte; b++) {
              const m = (~bm[b]) & 0xFF;
              if (m) {
                bm[b] = 0xFF;
                deltaBits[b] |= m;
                clearedCount += POPCOUNT8[m];
              }
            }
            newly = (~bm[endByte]) & endMask;
            if (newly) {
              bm[endByte] |= newly;
              deltaBits[endByte] |= newly;
              clearedCount += POPCOUNT8[newly];
            }
          }

          if (deletedPhys.size > 0) {
            for (const rid of deletedPhys) {
              if (rid < physStart || rid > physEnd) continue;
              const byteIdx = rid >>> 3;
              const bitMask = 1 << (rid & 7);
              if ((deltaBits[byteIdx] & bitMask) !== 0) {
                bm[byteIdx] &= ~bitMask;
                deltaBits[byteIdx] &= ~bitMask;
                clearedCount--;
              }
            }
          }

          if (hasCachedRows) {
            for (const [pageIdx, entry] of this._pageCache.entries()) {
              const rows = entry.rows;
              if (!rows || rows.length === 0) continue;
              const pageStart = pageIdx * pageSize;
              const pageEnd = pageStart + rows.length - 1;
              if (pageEnd < physStart || pageStart > physEnd) continue;
              const lo = physStart > pageStart ? physStart : pageStart;
              const hi = physEnd < pageEnd ? physEnd : pageEnd;
              for (let rid = lo; rid <= hi; rid++) {
                const byteIdx = rid >>> 3;
                const bitMask = 1 << (rid & 7);
                if ((deltaBits[byteIdx] & bitMask) === 0) continue;
                const row = rows[rid - pageStart];
                const origVal = row ? this._evalPhysicalColValue(colDef, rid, row) : '';
                if (origVal === '') {
                  bm[byteIdx] &= ~bitMask;
                  deltaBits[byteIdx] &= ~bitMask;
                  clearedCount--;
                }
              }
            }
            for (const [rid, entry] of this._parsedRowLRU.entries()) {
              if (rid < physStart || rid > physEnd) continue;
              const byteIdx = rid >>> 3;
              const bitMask = 1 << (rid & 7);
              if ((deltaBits[byteIdx] & bitMask) === 0) continue;
              const row = entry.row;
              const origVal = row ? this._evalPhysicalColValue(colDef, rid, row) : '';
              if (origVal === '') {
                bm[byteIdx] &= ~bitMask;
                deltaBits[byteIdx] &= ~bitMask;
                clearedCount--;
              }
            }
          }
        }
      } else {
        for (let vr = rowLow; vr <= rowHigh; vr++) {
          const rowId = this._getRowIdForViewRow(vr);
          if (rowId === -1) continue;
          const rowEdits = hasCellEdits ? this._cellEdits.get(rowId) : undefined;
          const hadPrev = Boolean(rowEdits && rowEdits.has(colId));
          if (hadPrev) {
            const prevVal = rowEdits.get(colId);
            if (prevVal === '') continue;
            this._applyCellChange(rowId, colId, '', false);
            if (!isInsertedRowId(rowId) && hasBacking) {
              const byteIdx = rowId >>> 3;
              const mask = 1 << (rowId & 7);
              ensureBitCapacity(byteIdx);
              if ((bm[byteIdx] & mask) === 0) {
                bm[byteIdx] |= mask;
                deltaBits[byteIdx] |= mask;
              }
            }
            prevEdits.push({ rowId, prevVal, viewRow: vr });
            clearedCount++;
          } else if (!isInsertedRowId(rowId) && hasBacking) {
            const byteIdx = rowId >>> 3;
            const mask = 1 << (rowId & 7);
            ensureBitCapacity(byteIdx);
            if ((bm[byteIdx] & mask) === 0) {
              const cachedRow = hasCachedRows ? this._peekPhysicalRowCached(rowId) : null;
              if (cachedRow !== null) {
                const origVal = this._evalPhysicalColValue(colDef, rowId, cachedRow);
                if (origVal === '') continue;
              }
              bm[byteIdx] |= mask;
              deltaBits[byteIdx] |= mask;
              clearedCount++;
            }
          }
        }
      }

      if (clearedCount > 0 || prevEdits.length > 0) {
        colEntries.push({ colId, col: c, deltaBits, prevEdits, clearedCount });
      }
    }

    let totalCleared = 0;
    if (colEntries.length > 0) {
      totalCleared = colEntries.reduce((s, e) => s + e.clearedCount, 0);
      this._cellEditsVersion++;
      this._pushUndo({
        type: 'clearColBitmap',
        label: label || `Delete column values (${totalCleared} cells)`,
        colEntries,
        totalCleared,
      });
      this._viewVersion++;
      this._onInvalidate();
    }

    return {
      changedCells: totalCleared,
      rowCount: rowHigh - rowLow + 1,
      colCount: colHigh - colLow + 1,
    };
  }

  deleteColumn(atCol) {
    return this.deleteColumns(atCol, atCol);
  }

  deleteColumns(startCol, endCol = startCol) {
    if (this._columns.length === 0) return 0;
    const c1 = Math.max(0, Math.min(startCol, endCol) | 0);
    const c2 = Math.min(this._columns.length - 1, Math.max(startCol, endCol) | 0);
    if (c1 > c2 || c1 >= this._columns.length) return 0;
    const count = c2 - c1 + 1;

    const rewriteFormulas = (deletedColIds, delStart, delCount) => {
      const formulaColIds = this._getFormulaEnabledColIdSet();
      const rewrites = [];
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (deletedColIds.has(colId) || !formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = shiftFormulaColumnsOnDelete(val, delStart, delCount);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              this._cellEditsVersion++;
              rewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      return rewrites;
    };

    if (count === 1 && this._columns.length > 1) {
      const atCol = c1;
      const removedFilter = this._filterMap.has(atCol) ? this._filterMap.get(atCol) : null;
      const removedSorts = this._collectRemovedSortsForCol(atCol);
      const removedSort = removedSorts.length > 0 ? removedSorts[0] : null;
      const [colDef] = this._columns.splice(atCol, 1);
      let addedDeletedOrigCol = false;
      if (colDef && colDef.origCol >= 0 && !this._deletedOrigCols.has(colDef.origCol) && !this._columns.some((c) => c && c.origCol === colDef.origCol)) {
        this._deletedOrigCols.add(colDef.origCol);
        addedDeletedOrigCol = true;
      }
      const baseColDelta = atCol < this._baseColCount && this._baseColCount > 0 ? -1 : 0;
      this._baseColCount += baseColDelta;
      this._shiftColIndicesInState(atCol, -1);
      this._colMutationEpoch++;
      this._columnsVersion++;
      const formulaRewrites = rewriteFormulas(new Set([colDef.id]), atCol, 1);
      const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'delete', atCol, count: 1 };
      this._physFormulaColOps.push(physFormulaOp);
      const clonedDef = colDef ? { ...colDef, concatSpec: colDef.concatSpec ? cloneConcatSpec(colDef.concatSpec) : undefined } : colDef;
      this._pushUndo({ type: 'deleteColumn', atCol, colDef: clonedDef, addedDeletedOrigCol, baseColDelta, removedFilter, removedSort, removedSorts, formulaRewrites, physFormulaOp });
      if (removedFilter !== null || removedSorts.length > 0 || Boolean(this._globalQuery)) {
        this._reconcileViewAfterRemovedFilter();
      }
      this._viewVersion++;
      this._onInvalidate();
      return 1;
    }

    const items = [];
    const deletedColIds = new Set();
    let baseRemoved = 0;
    let hadRemovedFilterOrSort = false;
    for (let c = c1; c <= c2; c++) {
      const removedFilter = this._filterMap.has(c) ? this._filterMap.get(c) : null;
      const removedSorts = this._collectRemovedSortsForCol(c);
      const removedSort = removedSorts.length > 0 ? removedSorts[0] : null;
      if (removedFilter !== null || removedSorts.length > 0) hadRemovedFilterOrSort = true;
      if (c < this._baseColCount) baseRemoved++;
      const cd = this._columns[c];
      if (cd) {
        deletedColIds.add(cd.id);
      }
      items.push({
        offset: c - c1,
        colDef: cd ? { ...cd, concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : undefined } : cd,
        addedDeletedOrigCol: false,
        removedFilter,
        removedSort,
        removedSorts,
      });
    }

    const baseColDelta = -Math.min(this._baseColCount, baseRemoved);
    this._columns.splice(c1, count);
    for (let i = 0; i < items.length; i++) {
      const cd = items[i].colDef;
      if (cd && cd.origCol >= 0 && !this._deletedOrigCols.has(cd.origCol) && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
        this._deletedOrigCols.add(cd.origCol);
        items[i].addedDeletedOrigCol = true;
      }
    }
    this._baseColCount = Math.max(0, this._baseColCount + baseColDelta);
    this._shiftColIndicesOnRangeDelete(c1, count);
    this._colMutationEpoch++;
    this._columnsVersion++;

    const fallbackCols = [];
    if (this._columns.length === 0) {
      const fallbackCount = Math.max(1, Math.min(26, count));
      for (let i = 0; i < fallbackCount; i++) {
        const fb = {
          id: this._nextColId++,
          origCol: -1,
          name: '',
          type: 'string',
          autoType: 'string',
          autoBinaryBool: false,
          typeManual: false,
          numberFormat: 'raw',
          decimalPlaces: null,
          isBinaryBool: false,
          isTrailing: true,
        };
        this._columns.push(fb);
        fallbackCols.push({ ...fb });
      }
    }

    const formulaRewrites = rewriteFormulas(deletedColIds, c1, count);
    const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'delete', atCol: c1, count };
    this._physFormulaColOps.push(physFormulaOp);
    this._pushUndo({
      type: 'deleteColumns',
      atCol: c1,
      items,
      baseColDelta,
      fallbackCols,
      formulaRewrites,
      physFormulaOp,
    });
    if (hadRemovedFilterOrSort || Boolean(this._globalQuery)) {
      this._reconcileViewAfterRemovedFilter();
    }
    this._viewVersion++;
    this._onInvalidate();
    return count;
  }

  renameColumn(col, newName) {
    if (col < 0 || col >= this._columns.length) return;
    const colDef = this._columns[col];
    const prevName = colDef.name;
    const prevTrailing = colDef.isTrailing;
    let nextName = flattenCellLineBreaks(String(newName ?? ''));
    if (nextName.length * 3 > MAX_CSV_FIELD_BYTES) {
      const clamped = clampStringUtf8Bytes(nextName, MAX_CSV_FIELD_BYTES);
      if (clamped.truncated) {
        nextName = clamped.text;
        this._emitLimitWarning(
          'header-field-bytes',
          `Column header (${(clamped.byteLength / 1048576).toFixed(2)} MB) exceeded the 8 MB limit and was truncated.`
        );
      }
    }
    if (prevName === nextName) return;
    colDef.name = nextName;
    if (nextName !== '') colDef.isTrailing = false;
    this._hasHeader = this.hasHeader();
    this._columnsVersion++;
    this._pushUndo({ type: 'renameColumn', colId: colDef.id, prevName, nextName, prevTrailing });
    this._viewVersion++;
    this._onInvalidate();
  }

  /**
   * Moves/reorders a contiguous column block `[c1 .. c2]` to be positioned before `insertBeforeCol`
   * (0-indexed pre-removal slot `0 .. colCount`) in O(1) lazy RAM with full formula reference permutation
   * and single-step Undo/Redo.
   */
  moveColumns(c1, c2, insertBeforeCol) {
    const colLen = this._columns.length;
    if (colLen <= 1) return null;
    const srcC1 = Math.max(0, Math.min(c1, c2) | 0);
    const srcC2 = Math.min(colLen - 1, Math.max(c1, c2) | 0);
    if (srcC1 > srcC2) return null;
    const count = srcC2 - srcC1 + 1;
    const clampedSlot = Math.max(0, Math.min(colLen, insertBeforeCol | 0));
    if (clampedSlot >= srcC1 && clampedSlot <= srcC2 + 1) {
      return null; // No-op move to current position
    }
    const toCol = clampedSlot > srcC2 ? clampedSlot - count : clampedSlot;
    if (toCol === srcC1) return null;

    const prevBaseColCount = this._baseColCount;
    const prevTrailingById = new Map();
    for (let i = 0; i < colLen; i++) {
      prevTrailingById.set(this._columns[i].id, Boolean(this._columns[i].isTrailing));
    }

    const moved = this._columns.splice(srcC1, count);
    this._columns.splice(toCol, 0, ...moved);

    // Ensure any active/moved column and any column now seated to the left of an active data column is marked non-trailing.
    let editedColIds = null;
    if (this._cellEdits.size > 0) {
      editedColIds = new Set();
      for (const re of this._cellEdits.values()) {
        for (const [cid, v] of re.entries()) {
          if (v !== '' && v != null) editedColIds.add(cid);
        }
      }
    }
    let lastActiveIdx = this._isBlankSheet ? -1 : Math.min(this._columns.length - 1, prevBaseColCount - 1);
    for (let i = 0; i < this._columns.length; i++) {
      const cd = this._columns[i];
      if (!cd.isTrailing || cd.origCol >= 0 || cd.concatSpec || cd.name !== '' || (editedColIds && editedColIds.has(cd.id))) {
        if (i > lastActiveIdx) lastActiveIdx = i;
      }
    }
    for (let i = 0; i <= lastActiveIdx && i < this._columns.length; i++) {
      this._columns[i].isTrailing = false;
    }
    if (!this._isBlankSheet) {
      this._baseColCount = Math.max(0, lastActiveIdx + 1);
    }

    const nextTrailingById = new Map();
    for (let i = 0; i < this._columns.length; i++) {
      nextTrailingById.set(this._columns[i].id, Boolean(this._columns[i].isTrailing));
    }

    const mapCol = (c) => {
      if (c >= srcC1 && c <= srcC2) return toCol + (c - srcC1);
      if (toCol < srcC1) return c >= toCol && c < srcC1 ? c + count : c;
      return c > srcC2 && c <= toCol + count - 1 ? c - count : c;
    };

    if (this._sortSpecs.length > 0) {
      this._sortSpecs = this._sortSpecs.map((s) => ({ ...s, col: mapCol(s.col) }));
    }
    if (this._filterMap.size > 0) {
      const nextFilters = new Map();
      for (const [c, spec] of this._filterMap.entries()) {
        nextFilters.set(mapCol(c), spec);
      }
      this._filterMap = nextFilters;
    }

    const formulaColIds = this._getFormulaEnabledColIdSet();
    const formulaRewrites = [];
    for (const [rowId, rowEdits] of this._cellEdits.entries()) {
      for (const [colId, val] of rowEdits.entries()) {
        if (!formulaColIds.has(colId)) continue;
        if (typeof val === 'string' && val.startsWith('=')) {
          const nextFormula = permuteFormulaColumns(val, srcC1, count, toCol);
          if (nextFormula !== val) {
            rowEdits.set(colId, nextFormula);
            formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
          }
        }
      }
    }
    if (formulaRewrites.length > 0) this._cellEditsVersion++;

    const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'moveCol', fromCol: srcC1, count, toCol };
    this._physFormulaColOps.push(physFormulaOp);

    this._colMutationEpoch++;
    this._columnsVersion++;
    this._pushUndo({
      type: 'moveColumns',
      fromCol: srcC1,
      count,
      toCol,
      prevBaseColCount,
      nextBaseColCount: this._baseColCount,
      prevTrailingEntries: Array.from(prevTrailingById.entries()),
      nextTrailingEntries: Array.from(nextTrailingById.entries()),
      movedColIds: moved.map((c) => c.id),
      movedColNames: moved.map((c) => c.name || ''),
      formulaRewrites,
      physFormulaOp,
    });
    this._viewVersion++;
    this._onInvalidate();
    return { fromCol: srcC1, toCol, count };
  }

  /**
   * Moves contiguous row(s) `[r1 .. r2]` so they appear before `insertBeforeRow` (0..rowCount)
   * in O(1) undo memory via native Uint32Array block rotation, preserving lazy backing pages,
   * formula row references, and single-step Undo/Redo.
   */
  moveRows(r1, r2, insertBeforeRow) {
    if (this._isFilterActive()) return null;
    const totalViewRows = this.getRowCount();
    if (totalViewRows <= 1) return null;
    const srcR1 = Math.max(0, Math.min(r1, r2) | 0);
    const srcR2 = Math.min(totalViewRows - 1, Math.max(r1, r2) | 0);
    if (srcR1 > srcR2) return null;
    const count = srcR2 - srcR1 + 1;
    const clampedSlot = Math.max(0, Math.min(totalViewRows, insertBeforeRow | 0));
    if (clampedSlot >= srcR1 && clampedSlot <= srcR2 + 1) {
      return null; // No-op move to current position
    }
    const toRow = clampedSlot > srcR2 ? clampedSlot - count : clampedSlot;
    if (toRow === srcR1) return null;

    const prevViewMapWasNull = this._viewMap === null;
    const prevTailOffsetBase = this._tailOffsetBase;
    const sortedOnly = this._sortSpecs.length > 0;

    this._materializeViewMapIfNeeded();
    if (this._unsortedViewMap === this._viewMap || this._unfilteredViewMap === this._viewMap) {
      this._viewMap = this._viewMap.slice();
    }

    const reqLen = Math.max(srcR2 + 1, clampedSlot);
    if (reqLen > this._viewMap.length) {
      const extraCount = reqLen - this._viewMap.length;
      const prevLen = this._viewMap.length;
      const grown = new Uint32Array(prevLen + extraCount);
      grown.set(this._viewMap, 0);
      for (let off = 0; off < extraCount; off++) {
        grown[prevLen + off] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + off) >>> 0;
      }
      this._viewMap = grown;
      this._tailOffsetBase += extraCount;
    }
    const promotedTailBase = this._tailOffsetBase;

    const movedRowIds = this._viewMap.slice(srcR1, srcR1 + count);
    this._rotateUint32Block(this._viewMap, srcR1, count, toRow);

    const formulaRewrites = [];
    let physFormulaOp = null;
    if (!sortedOnly) {
      const formulaColIds = this._getFormulaEnabledColIdSet();
      for (const [eRowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (!formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = permuteFormulaRows(val, srcR1, count, toRow);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              formulaRewrites.push({ rowId: eRowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
      physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'moveRows', fromRow: srcR1, count, toRow };
      this._physFormulaColOps.push(physFormulaOp);
    }

    this._maybeReleaseIdentityViewMap();
    this._colMutationEpoch++;
    this._pushUndo({
      type: 'moveRows',
      fromRow: srcR1,
      count,
      toRow,
      sortedOnly,
      prevViewMapWasNull,
      prevTailOffsetBase,
      promotedTailBase,
      movedRowIds,
      formulaRewrites,
      physFormulaOp,
    });
    this._viewVersion++;
    this._onInvalidate();
    return { fromRow: srcR1, toRow, count };
  }

  /**
   * Lazily copies whole column(s) `[srcC1 .. srcC2]` onto target column(s) starting at `dstCol`
   * in O(sparse edits) RAM — works instantaneously even on 5,000,000-row datasets.
   */
  copyColumnsTo(srcC1, srcC2, dstCol) {
    const lo = Math.max(0, Math.min(srcC1, srcC2) | 0);
    const hi = Math.min(this._columns.length - 1, Math.max(srcC1, srcC2) | 0);
    if (lo > hi) return null;
    const count = hi - lo + 1;
    const targetStart = Math.max(0, dstCol | 0);
    if (targetStart + count > MAX_GRID_COLS) {
      this._emitLimitWarning(
        'paste-col-limit',
        `Paste exceeded the ${MAX_GRID_COLS.toLocaleString()}-column (XFD) limit.`
      );
      return null;
    }
    if (targetStart === lo) return { atCol: targetStart, count, noOp: true };

    this.ensureCapacity(0, targetStart + count + 4);

    // Snapshot source descriptors, cleared bitmaps, and sparse edits BEFORE mutating overlapping destinations.
    const snapshots = [];
    for (let k = 0; k < count; k++) {
      const srcIdx = lo + k;
      const srcDef = this._columns[srcIdx];
      const srcBm = this._clearedColBitmaps.get(srcDef.id);
      const formulaOk = this._isFormulaEnabledCol(srcDef);
      const deltaCol = (targetStart + k) - srcIdx;
      const edits = [];
      for (const [rid, re] of this._cellEdits.entries()) {
        if (!re.has(srcDef.id)) continue;
        let val = String(re.get(srcDef.id) ?? '');
        if (formulaOk && deltaCol !== 0 && val.length > 1 && val.charCodeAt(0) === 61) {
          val = translateFormulaReferences(val, 0, deltaCol);
        }
        edits.push({ rowId: rid, val });
      }
      snapshots.push({
        srcDef: {
          ...srcDef,
          formulaLineageIds: Array.isArray(srcDef.formulaLineageIds) ? srcDef.formulaLineageIds.slice() : undefined,
          concatFormulaBaseOpId: srcDef.concatSpec && formulaOk ? (srcDef.concatFormulaBaseOpId | 0) : undefined,
          concatSpec: srcDef.concatSpec ? cloneConcatSpec(srcDef.concatSpec) : undefined,
          viz: srcDef.viz ? { ...srcDef.viz } : undefined,
          _savedViz: srcDef._savedViz ? { ...srcDef._savedViz } : undefined,
        },
        formulaOk,
        deltaCol,
        clearedBitmap: srcBm ? new Uint8Array(srcBm) : null,
        edits,
      });
    }

    const prevBaseColCount = this._baseColCount;
    const oldItems = [];
    const newItems = [];
    const newEdits = [];
    const physFormulaOps = [];
    let hadFilterOrSort = false;

    for (let k = 0; k < count; k++) {
      const at = targetStart + k;
      const oldDef = this._columns[at];
      const removedFilter = this._filterMap.has(at) ? this._filterMap.get(at) : null;
      const removedSorts = this._collectRemovedSortsForCol(at);
      const removedSort = removedSorts.length > 0 ? removedSorts[0] : null;
      if (removedFilter !== null || removedSorts.length > 0) {
        hadFilterOrSort = true;
        this._filterMap.delete(at);
        for (let si = this._sortSpecs.length - 1; si >= 0; si--) {
          if (this._sortSpecs[si].col === at) this._sortSpecs.splice(si, 1);
        }
      }

      const snap = snapshots[k];
      const newColId = this._nextColId++;
      const needsTranslateOp =
        snap.formulaOk &&
        snap.deltaCol !== 0 &&
        !this._isBlankSheet &&
        (snap.srcDef.origCol >= 0 || Boolean(snap.srcDef.concatSpec));
      const baseLineage = Array.isArray(snap.srcDef.formulaLineageIds)
        ? snap.srcDef.formulaLineageIds.slice()
        : [snap.srcDef.id];
      const nextLineage = (needsTranslateOp || Array.isArray(snap.srcDef.formulaLineageIds))
        ? [...baseLineage, newColId]
        : undefined;
      const newColDef = {
        ...snap.srcDef,
        id: newColId,
        formulaLineageIds: nextLineage,
        concatSpec: snap.srcDef.concatSpec ? cloneConcatSpec(snap.srcDef.concatSpec) : undefined,
        isTrailing: false,
      };
      delete newColDef.physFormulaDelta;
      delete newColDef.vizStats;
      if (needsTranslateOp) {
        const op = { id: ++this._physFormulaOpSeq, type: 'translateCol', colId: newColDef.id, deltaCol: snap.deltaCol };
        this._physFormulaColOps.push(op);
        physFormulaOps.push(op);
      }
      this._columns[at] = newColDef;
      if (newColDef.origCol >= 0) {
        this._deletedOrigCols.delete(newColDef.origCol);
      }
      if (snap.clearedBitmap) {
        this._clearedColBitmaps.set(newColDef.id, new Uint8Array(snap.clearedBitmap));
      }
      for (let j = 0; j < snap.edits.length; j++) {
        const { rowId, val } = snap.edits[j];
        this._applyCellChange(rowId, newColDef.id, val, true);
        newEdits.push({ rowId, colId: newColDef.id, val });
      }

      oldItems.push({
        offset: k,
        colDef: oldDef ? { ...oldDef, concatSpec: oldDef.concatSpec ? cloneConcatSpec(oldDef.concatSpec) : undefined } : oldDef,
        addedDeletedOrigCol: false,
        removedFilter,
        removedSort,
        removedSorts,
      });
      newItems.push({
        offset: k,
        colDef: {
          ...newColDef,
          formulaLineageIds: Array.isArray(newColDef.formulaLineageIds) ? newColDef.formulaLineageIds.slice() : undefined,
          concatSpec: newColDef.concatSpec ? cloneConcatSpec(newColDef.concatSpec) : undefined,
        },
        clearedBitmap: snap.clearedBitmap ? new Uint8Array(snap.clearedBitmap) : null,
      });
    }

    for (let k = 0; k < oldItems.length; k++) {
      const cd = oldItems[k].colDef;
      if (cd && cd.origCol >= 0 && !this._deletedOrigCols.has(cd.origCol) && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
        this._deletedOrigCols.add(cd.origCol);
        oldItems[k].addedDeletedOrigCol = true;
      }
    }

    if (!this._isBlankSheet && targetStart + count > this._baseColCount) {
      for (let i = 0; i < targetStart + count && i < this._columns.length; i++) {
        this._columns[i].isTrailing = false;
      }
      this._baseColCount = Math.min(this._columns.length, targetStart + count);
    }

    this._colMutationEpoch++;
    this._columnsVersion++;
    this._pushUndo({
      type: 'copyColumns',
      srcC1: lo,
      srcC2: hi,
      atCol: targetStart,
      count,
      prevBaseColCount,
      nextBaseColCount: this._baseColCount,
      oldItems,
      newItems,
      newEdits,
      physFormulaOps,
    });
    if (hadFilterOrSort || Boolean(this._globalQuery)) {
      this._reconcileViewAfterRemovedFilter();
    }
    this._viewVersion++;
    this._onInvalidate();
    return { atCol: targetStart, count };
  }

  /**
   * Lazily concatenates 2+ columns `[c1 .. c2]` using `separator` in O(1) RAM:
   * - `replaceSource === false`: inserts the concatenated column right after `c2` (at `c2 + 1`).
   * - `replaceSource === true`: replaces `[c1 .. c2]` with the single concatenated column at `c1`.
   */
  async concatColumns(c1, c2, { separator = '', replaceSource = false, headerName = '', r1 = null, r2 = null, wholeCol = true } = {}) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    if (this._isIndexing) {
      await this._indexingPromise;
      if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return null;
      }
    }

    const colLow = Math.max(0, Math.min(c1, c2) | 0);
    const colHigh = Math.min(this._columns.length - 1, Math.max(c1, c2) | 0);
    if (colHigh <= colLow || colHigh >= this._columns.length) return null;
    const count = colHigh - colLow + 1;
    const isScoped = !wholeCol && r1 !== null && r2 !== null;

    let poppedTrailingCol = null;
    if (!replaceSource && this._columns.length >= MAX_GRID_COLS) {
      const lastCol = this._columns[this._columns.length - 1];
      let lastHasEdits = false;
      if (lastCol) {
        for (const rowEdits of this._cellEdits.values()) {
          const v = rowEdits.get(lastCol.id);
          if (v !== undefined && v !== '') {
            lastHasEdits = true;
            break;
          }
        }
      }
      if (lastCol && lastCol.isTrailing && !lastCol.name && !lastHasEdits && colHigh + 1 < this._columns.length) {
        poppedTrailingCol = { ...lastCol };
      } else {
        this._emitLimitWarning(
          'insert-col-limit',
          `Cannot insert concatenated column: maximum of ${MAX_GRID_COLS.toLocaleString()} columns (XFD) reached.`
        );
        return null;
      }
    }

    const sep = flattenCellLineBreaks(String(separator ?? ''));
    let cleanHeader = headerName != null ? flattenCellLineBreaks(String(headerName)) : '';
    if (cleanHeader.length * 3 > MAX_CSV_FIELD_BYTES) {
      const clamped = clampStringUtf8Bytes(cleanHeader, MAX_CSV_FIELD_BYTES);
      if (clamped.truncated) {
        cleanHeader = clamped.text;
        this._emitLimitWarning(
          'header-field-bytes',
          `Column header (${(clamped.byteLength / 1048576).toFixed(2)} MB) exceeded the 8 MB limit and was truncated.`
        );
      }
    }

    if (isScoped) {
      const maxViewRow = this.getRowCount() - 1;
      if (maxViewRow < 0) return null;
      const rLow = Math.max(0, Math.min(r1, r2) | 0);
      const rHigh = Math.min(maxViewRow, Math.max(r1, r2) | 0);
      if (rLow > rHigh) return null;
      const rowSpan = rHigh - rLow + 1;
      const joinedVals = new Array(rowSpan);
      let fieldTruncatedCount = 0;
      let maxFieldBytesSeen = 0;
      const CHUNK_ROWS = 4096;
      for (let cs = rLow; cs <= rHigh; cs += CHUNK_ROWS) {
        const ce = Math.min(rHigh, cs + CHUNK_ROWS - 1);
        const rowsChunk = await this.readRangeCells(cs, colLow, ce, colHigh, { raw: false });
        if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return null;
        }
        for (let i = 0; i < rowsChunk.length; i++) {
          const rowArr = rowsChunk[i];
          let joined = Array.isArray(rowArr) ? rowArr.join(sep) : '';
          if (joined.length * 3 > MAX_CSV_FIELD_BYTES) {
            const clamped = clampStringUtf8Bytes(joined, MAX_CSV_FIELD_BYTES);
            if (clamped.truncated) {
              fieldTruncatedCount++;
              if (clamped.byteLength > maxFieldBytesSeen) maxFieldBytesSeen = clamped.byteLength;
              joined = clamped.text;
            }
          }
          joinedVals[(cs - rLow) + i] = joined;
        }
      }

      if (replaceSource) {
        const matrix = new Array(rowSpan);
        for (let dr = 0; dr < rowSpan; dr++) {
          const rowOut = new Array(count);
          rowOut[0] = joinedVals[dr] ?? '';
          for (let k = 1; k < count; k++) rowOut[k] = '';
          matrix[dr] = rowOut;
        }
        const pasteRes = await this.pasteMatrix(rLow, colLow, matrix, {
          rowLimit: rowSpan,
          label: 'Concat range',
        });
        if (fieldTruncatedCount > 0) {
          this._emitLimitWarning(
            'concat-field-bytes',
            `Concatenated output (${(maxFieldBytesSeen / 1048576).toFixed(2)} MB) exceeded the 8 MB per-cell limit on ${fieldTruncatedCount.toLocaleString()} row${fieldTruncatedCount === 1 ? '' : 's'} and was truncated.`
          );
        }
        return {
          atCol: colLow,
          r1: rLow,
          r2: rHigh,
          scoped: true,
          mode: 'replace',
          replacedCount: count,
          changedCells: pasteRes ? pasteRes.appliedCount : 0,
        };
      }

      if (poppedTrailingCol) {
        this._columns.pop();
      }
      const newColDef = {
        id: this._nextColId++,
        origCol: -1,
        concatSpec: null,
        name: cleanHeader,
        type: 'string',
        autoType: 'string',
        autoBinaryBool: false,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: false,
        isTrailing: false,
      };
      const newColEdits = [];
      for (let dr = 0; dr < rowSpan; dr++) {
        const val = joinedVals[dr] ?? '';
        if (val === '') continue;
        const rid = this._getRowIdForViewRow(rLow + dr);
        if (rid < 0) continue;
        newColEdits.push({ rowId: rid, val });
        this._applyCellChange(rid, newColDef.id, val, true);
      }

      const insertAt = colHigh + 1;
      const prevBaseColCount = this._baseColCount;
      this._columns.splice(insertAt, 0, newColDef);
      if (!this._isBlankSheet) {
        if (insertAt <= this._baseColCount) {
          this._baseColCount += 1;
        } else {
          for (let i = 0; i <= insertAt; i++) this._columns[i].isTrailing = false;
          this._baseColCount = insertAt + 1;
        }
      }
      this._shiftColIndicesInState(insertAt, +1);
      this._colMutationEpoch++;
      this._columnsVersion++;

      const formulaColIds = this._getFormulaEnabledColIdSet();
      const formulaRewrites = [];
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (colId === newColDef.id || !formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = shiftFormulaColumnsOnInsert(val, insertAt, 1);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
      const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insert', atCol: insertAt, count: 1 };
      this._physFormulaColOps.push(physFormulaOp);

      this._pushUndo({
        type: 'concatColumns',
        mode: 'insert',
        c1: colLow,
        c2: colHigh,
        atCol: insertAt,
        scopedRange: { r1: rLow, r2: rHigh },
        newColDef: { ...newColDef, concatSpec: null },
        newColEdits,
        poppedTrailingCol,
        prevBaseColCount,
        nextBaseColCount: this._baseColCount,
        formulaRewrites,
        physFormulaOp,
      });
      if (Boolean(this._globalQuery)) {
        void this.applyFilters();
      }
      this._viewVersion++;
      this._onInvalidate();
      if (fieldTruncatedCount > 0) {
        this._emitLimitWarning(
          'concat-field-bytes',
          `Concatenated output (${(maxFieldBytesSeen / 1048576).toFixed(2)} MB) exceeded the 8 MB per-cell limit on ${fieldTruncatedCount.toLocaleString()} row${fieldTruncatedCount === 1 ? '' : 's'} and was truncated.`
        );
      }
      return { atCol: insertAt, colId: newColDef.id, r1: rLow, r2: rHigh, scoped: true, mode: 'insert' };
    }

    const mergeBitmaps = (a, b) => {
      if (!a && !b) return null;
      if (!a) return new Uint8Array(b);
      if (!b) return new Uint8Array(a);
      const out = new Uint8Array(Math.max(a.length, b.length));
      out.set(a);
      for (let i = 0; i < b.length; i++) out[i] |= b[i];
      return out;
    };

    const srcDefs = [];
    const srcColIdSet = new Set();
    const children = [];
    for (let c = colLow; c <= colHigh; c++) {
      const sd = this._columns[c];
      srcDefs.push(sd);
      srcColIdSet.add(sd.id);
      const bm = this._clearedColBitmaps.get(sd.id) || null;
      if (sd.concatSpec) {
        const cloned = cloneConcatSpec(sd.concatSpec);
        cloned.clearedBitmap = mergeBitmaps(cloned.clearedBitmap, bm);
        children.push(cloned);
      } else {
        children.push({
          kind: 'leaf',
          origCol: sd.origCol,
          clearedBitmap: bm ? new Uint8Array(bm) : null,
        });
      }
    }

    const concatSpec = this._isBlankSheet
      ? null
      : {
          kind: 'concat',
          separator: sep,
          clearedBitmap: null,
          children,
        };

    // Collect sparse rowIds that need explicit overrides (any row with an edit in [colLow..colHigh], plus inserted rows / blank sheet active rows).
    const sparseRowIds = new Set();
    for (const [rid, re] of this._cellEdits.entries()) {
      if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._deletedPhysicalRows.has(rid)) continue;
      if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) continue;
      for (let i = 0; i < srcDefs.length; i++) {
        if (re.has(srcDefs[i].id)) {
          sparseRowIds.add(rid);
          break;
        }
      }
    }
    for (const rid of this._insertedRows) {
      if (!this._deletedPhysicalRows.has(rid)) sparseRowIds.add(rid);
    }
    if (this._isBlankSheet) {
      const { maxEditedTailOffset, hasAnyData } = this._getTailUsedBounds();
      if (hasAnyData && maxEditedTailOffset >= 0) {
        for (let off = 0; off <= maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) sparseRowIds.add(rid);
        }
      }
    }

    const formulaSrcCols = [];
    for (let i = 0; i < srcDefs.length; i++) {
      if (this._isFormulaEnabledCol(srcDefs[i])) {
        formulaSrcCols.push(colLow + i);
      }
    }
    let tempPages = null;
    let physPreEvalMap = null;
    if (formulaSrcCols.length > 0 && !this._isBlankSheet && this._totalPhysicalRows > 0) {
      tempPages = new Map();
      physPreEvalMap = await this._scanPhysicalFormulasInCols(
        formulaSrcCols,
        tempPages,
        () => startGen !== this._generation || startColEpoch !== this._colMutationEpoch
      );
      if (!physPreEvalMap) return null;
      for (const fk of physPreEvalMap.keys()) {
        const colonIdx = fk.indexOf(':');
        if (colonIdx <= 0) continue;
        const rid = Number(fk.slice(0, colonIdx));
        if (!Number.isInteger(rid) || rid < 0) continue;
        if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
          if (this._deletedPhysicalRows.has(rid)) continue;
        } else if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) {
          continue;
        }
        sparseRowIds.add(rid);
      }
    }

    if (sparseRowIds.size > 0) {
      const missingPages = new Set();
      for (const rid of sparseRowIds) {
        if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid, tempPages) === null) {
          const p = Math.floor(rid / this._pageSize);
          if (p >= 0 && p < this._indexedPageCount) missingPages.add(p);
        }
      }
      if (missingPages.size > 0) {
        const loaded = await this._loadTempPagesMap(missingPages, false);
        if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return null;
        }
        if (loaded && loaded.size > 0) {
          if (!tempPages) {
            tempPages = loaded;
          } else {
            for (const [p, rows] of loaded.entries()) {
              tempPages.set(p, rows);
            }
          }
        }
      }

      const formulasToPreload = [];
      for (const rid of sparseRowIds) {
        const re = this._cellEdits.get(rid);
        const physRow = (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) ? this._peekPhysicalRowCached(rid, tempPages) : null;
        for (let i = 0; i < srcDefs.length; i++) {
          const sd = srcDefs[i];
          if (!this._isFormulaEnabledCol(sd)) continue;
          const lc = colLow + i;
          if (!(re && re.has(sd.id)) && physPreEvalMap && physPreEvalMap.has(`${rid}:${lc}`)) {
            continue;
          }
          const rawV = re && re.has(sd.id)
            ? String(re.get(sd.id) ?? '')
            : (this._isPhysCellClearedByBitmap(rid, sd.id) ? '' : (physRow ? this._evalPhysicalColValue(sd, rid, physRow) : ''));
          if (rawV.length > 1 && rawV.charCodeAt(0) === 61 && rawV.slice(1).trim().length > 0) {
            formulasToPreload.push(rawV);
          }
        }
      }
      if (formulasToPreload.length > 0) {
        if (!tempPages) tempPages = new Map();
        const ok = await this._loadFormulaDepPages(
          formulasToPreload,
          tempPages,
          4,
          () => startGen === this._generation && startColEpoch === this._colMutationEpoch,
          true
        );
        if (!ok || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return null;
        }
      }
    }

    if (poppedTrailingCol) {
      this._columns.pop();
    }

    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    const newColEdits = [];
    let fieldTruncatedCount = 0;
    let maxFieldBytesSeen = 0;
    for (const rid of sparseRowIds) {
      const re = this._cellEdits.get(rid);
      const physRow = (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) ? this._peekPhysicalRowCached(rid, tempPages) : null;
      const parts = new Array(srcDefs.length);
      for (let i = 0; i < srcDefs.length; i++) {
        const sd = srcDefs[i];
        const lc = colLow + i;
        const fk = `${rid}:${lc}`;
        let v = '';
        if (re && re.has(sd.id)) {
          v = String(re.get(sd.id) ?? '');
        } else if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
          if (this._isPhysCellClearedByBitmap(rid, sd.id)) {
            v = '';
          } else if (physPreEvalMap && physPreEvalMap.has(fk)) {
            v = String(physPreEvalMap.get(fk) ?? '');
          } else {
            v = physRow ? this._evalPhysicalColValue(sd, rid, physRow) : '';
          }
        }
        if (
          !(physPreEvalMap && physPreEvalMap.has(fk) && !(re && re.has(sd.id))) &&
          this._isFormulaEnabledCol(sd) &&
          v.length > 1 &&
          v.charCodeAt(0) === 61 &&
          v.slice(1).trim().length > 0
        ) {
          const uRow = this._getCanonicalRowForRowId(rid);
          const curKey = uRow >= 0 ? `${uRow}:${lc}` : `phys:${rid}:${lc}`;
          const ev = evaluateFormula(
            v,
            (rr, cc) => {
              const cv = this._peekCanonicalRawCellForFormula(rr, cc, tempPages);
              return cv === LOADING_SENTINEL ? '' : cv;
            },
            { currentKey: curKey, isFormulaCol }
          );
          v = ev === LOADING_SENTINEL ? '' : String(ev ?? '');
        }
        parts[i] = v;
      }
      let joined = parts.join(sep);
      if (joined.length * 3 > MAX_CSV_FIELD_BYTES) {
        const clamped = clampStringUtf8Bytes(joined, MAX_CSV_FIELD_BYTES);
        if (clamped.truncated) {
          fieldTruncatedCount++;
          if (clamped.byteLength > maxFieldBytesSeen) maxFieldBytesSeen = clamped.byteLength;
          joined = clamped.text;
        }
      }
      if (this._isBlankSheet && joined === '') continue;
      newColEdits.push({ rowId: rid, val: joined });
    }

    const newColDef = {
      id: this._nextColId++,
      origCol: -1,
      concatSpec,
      name: cleanHeader,
      type: 'string',
      autoType: 'string',
      autoBinaryBool: false,
      typeManual: false,
      numberFormat: 'raw',
      decimalPlaces: null,
      isBinaryBool: false,
      isTrailing: false,
    };

    for (let i = 0; i < newColEdits.length; i++) {
      this._applyCellChange(newColEdits[i].rowId, newColDef.id, newColEdits[i].val, true);
    }

    if (!replaceSource) {
      const insertAt = colHigh + 1;
      const prevBaseColCount = this._baseColCount;
      this._columns.splice(insertAt, 0, newColDef);
      if (!this._isBlankSheet) {
        if (insertAt <= this._baseColCount) {
          this._baseColCount += 1;
        } else {
          for (let i = 0; i <= insertAt; i++) this._columns[i].isTrailing = false;
          this._baseColCount = insertAt + 1;
        }
      }
      this._shiftColIndicesInState(insertAt, +1);
      this._colMutationEpoch++;
      this._columnsVersion++;

      const formulaColIds = this._getFormulaEnabledColIdSet();
      const formulaRewrites = [];
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (colId === newColDef.id || !formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = shiftFormulaColumnsOnInsert(val, insertAt, 1);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
      const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insert', atCol: insertAt, count: 1 };
      this._physFormulaColOps.push(physFormulaOp);

      this._pushUndo({
        type: 'concatColumns',
        mode: 'insert',
        c1: colLow,
        c2: colHigh,
        atCol: insertAt,
        newColDef: { ...newColDef, concatSpec: concatSpec ? cloneConcatSpec(concatSpec) : null },
        newColEdits,
        poppedTrailingCol,
        prevBaseColCount,
        nextBaseColCount: this._baseColCount,
        formulaRewrites,
        physFormulaOp,
      });
      if (Boolean(this._globalQuery)) {
        void this.applyFilters();
      }
      this._viewVersion++;
      this._onInvalidate();
      if (fieldTruncatedCount > 0) {
        this._emitLimitWarning(
          'concat-field-bytes',
          `Concatenated output (${(maxFieldBytesSeen / 1048576).toFixed(2)} MB) exceeded the 8 MB per-cell limit on ${fieldTruncatedCount.toLocaleString()} row${fieldTruncatedCount === 1 ? '' : 's'} and was truncated.`
        );
      }
      return { atCol: insertAt, colId: newColDef.id, mode: 'insert' };
    }

    // replaceSource === true: replace [colLow .. colHigh] with [newColDef] at colLow
    const prevBaseColCount = this._baseColCount;
    const items = [];
    let baseRemoved = 0;
    let hadRemovedFilterOrSort = false;
    for (let c = colLow; c <= colHigh; c++) {
      const removedFilter = this._filterMap.has(c) ? this._filterMap.get(c) : null;
      const removedSorts = this._collectRemovedSortsForCol(c);
      const removedSort = removedSorts.length > 0 ? removedSorts[0] : null;
      if (removedFilter !== null || removedSorts.length > 0) hadRemovedFilterOrSort = true;
      if (c < this._baseColCount) baseRemoved++;
      const cd = this._columns[c];
      items.push({
        offset: c - colLow,
        colDef: cd ? { ...cd, concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : undefined } : cd,
        addedDeletedOrigCol: false,
        removedFilter,
        removedSort,
        removedSorts,
      });
    }

    this._columns.splice(colLow, count, newColDef);
    for (let i = 0; i < items.length; i++) {
      const cd = items[i].colDef;
      if (cd && cd.origCol >= 0 && !this._deletedOrigCols.has(cd.origCol) && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
        this._deletedOrigCols.add(cd.origCol);
        items[i].addedDeletedOrigCol = true;
      }
    }

    if (!this._isBlankSheet) {
      if (colLow <= prevBaseColCount) {
        this._baseColCount = Math.max(1, prevBaseColCount - baseRemoved + 1);
      } else {
        for (let i = 0; i <= colLow; i++) this._columns[i].isTrailing = false;
        this._baseColCount = colLow + 1;
      }
    }

    // Update sortSpecs and filterMap: remove [colLow..colHigh], shift > colHigh by -(count - 1)
    const netShift = count - 1;
    const nextSort = [];
    for (const s of this._sortSpecs) {
      if (s.col >= colLow && s.col <= colHigh) continue;
      nextSort.push({ ...s, col: s.col > colHigh ? s.col - netShift : s.col });
    }
    this._sortSpecs = nextSort;

    const nextFilters = new Map();
    for (const [c, spec] of this._filterMap.entries()) {
      if (c >= colLow && c <= colHigh) continue;
      nextFilters.set(c > colHigh ? c - netShift : c, spec);
    }
    this._filterMap = nextFilters;

    this._colMutationEpoch++;
    this._columnsVersion++;

    const formulaColIds = this._getFormulaEnabledColIdSet();
    const formulaRewrites = [];
    for (const [rowId, rowEdits] of this._cellEdits.entries()) {
      for (const [colId, val] of rowEdits.entries()) {
        if (srcColIdSet.has(colId) || colId === newColDef.id || !formulaColIds.has(colId)) continue;
        if (typeof val === 'string' && val.startsWith('=')) {
          const afterDel = shiftFormulaColumnsOnDelete(val, colLow, count);
          const nextFormula = shiftFormulaColumnsOnInsert(afterDel, colLow, 1);
          if (nextFormula !== val) {
            rowEdits.set(colId, nextFormula);
            formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
          }
        }
      }
    }
    if (formulaRewrites.length > 0) this._cellEditsVersion++;

    const physFormulaOps = [
      { id: ++this._physFormulaOpSeq, type: 'delete', atCol: colLow, count },
      { id: ++this._physFormulaOpSeq, type: 'insert', atCol: colLow, count: 1 },
    ];
    this._physFormulaColOps.push(physFormulaOps[0], physFormulaOps[1]);

    this._pushUndo({
      type: 'concatColumns',
      mode: 'replace',
      c1: colLow,
      c2: colHigh,
      atCol: colLow,
      items,
      newColDef: { ...newColDef, concatSpec: concatSpec ? cloneConcatSpec(concatSpec) : null },
      newColEdits,
      prevBaseColCount,
      nextBaseColCount: this._baseColCount,
      formulaRewrites,
      physFormulaOps,
    });
    if (hadRemovedFilterOrSort || Boolean(this._globalQuery)) {
      this._reconcileViewAfterRemovedFilter();
    }
    this._viewVersion++;
    this._onInvalidate();
    if (fieldTruncatedCount > 0) {
      this._emitLimitWarning(
        'concat-field-bytes',
        `Concatenated output (${(maxFieldBytesSeen / 1048576).toFixed(2)} MB) exceeded the 8 MB per-cell limit on ${fieldTruncatedCount.toLocaleString()} row${fieldTruncatedCount === 1 ? '' : 's'} and was truncated.`
      );
    }
    return { atCol: colLow, colId: newColDef.id, mode: 'replace', replacedCount: count };
  }

  async scanColumnSplitParts(colIdx, separator, maxCap = 64, options = null) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    if (this._isIndexing) {
      await this._indexingPromise;
      if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return null;
      }
    }
    const col = colIdx | 0;
    if (col < 0 || col >= this._columns.length) return { maxParts: 1, rowsWithSep: 0 };
    const splitMode = (options && (options.splitMode === 'firstChars' || options.splitMode === 'lastChars' || options.splitMode === 'everyChars'))
      ? options.splitMode
      : 'separator';
    const isFixedTwoPart = splitMode === 'firstChars' || splitMode === 'lastChars';
    const isEveryChars = splitMode === 'everyChars';
    const isCharCountMode = isFixedTwoPart || isEveryChars;
    const kChars = Math.max(1, Math.abs((options && options.charCount) | 0));
    const sep = flattenCellLineBreaks(String(separator ?? ''));
    if (!isCharCountMode && !sep) return { maxParts: 1, rowsWithSep: 0 };
    const cap = isFixedTwoPart ? 2 : Math.max(2, Math.min(256, maxCap | 0));
    const colDef = this._columns[col];
    const isStale = () => startGen !== this._generation || startColEpoch !== this._colMutationEpoch;

    const isScoped = Boolean(options && options.wholeCol !== true && options.r1 != null && options.r2 != null);
    if (isScoped) {
      const maxViewRow = this.getRowCount() - 1;
      if (maxViewRow < 0) return { maxParts: 1, rowsWithSep: 0, scoped: true };
      const rLow = Math.max(0, Math.min(options.r1, options.r2) | 0);
      const rHigh = Math.min(maxViewRow, Math.max(options.r1, options.r2) | 0);
      if (rLow > rHigh) return { maxParts: 1, rowsWithSep: 0, scoped: true };

      let maxParts = 1;
      let rowsWithSep = 0;
      const CHUNK_ROWS = 4096;
      for (let cs = rLow; cs <= rHigh; cs += CHUNK_ROWS) {
        const ce = Math.min(rHigh, cs + CHUNK_ROWS - 1);
        const rowsChunk = await this.readRangeCells(cs, col, ce, col, { raw: false });
        if (isStale()) return null;
        for (let i = 0; i < rowsChunk.length; i++) {
          const v = String(rowsChunk[i]?.[0] ?? '');
          if (!v) continue;
          if (isFixedTwoPart) {
            rowsWithSep++;
            maxParts = 2;
          } else {
            const p = isEveryChars
              ? countEveryCharParts(v, kChars, cap)
              : countSplitParts(v, sep, cap);
            if (p > 1) {
              rowsWithSep++;
              if (p > maxParts) maxParts = p;
            }
          }
        }
      }
      return { maxParts: Math.min(cap, maxParts), rowsWithSep, scoped: true };
    }

    const wantPreEval = Boolean(options && options.includePreEval);
    let maxParts = 1;
    let rowsWithSep = 0;

    // 1. Check sparse main-thread overrides / inserted rows / blank-sheet tail rows
    const formulaTempPages = new Map();
    const preEvalCols = this._isFormulaEnabledCol(colDef) ? new Set([col]) : null;
    let preEvalFormulas = preEvalCols
      ? await this._preEvalEditedFormulasForCols(preEvalCols, formulaTempPages, () => !isStale())
      : null;
    if (isStale()) return null;

    const isWholeCol = !options || options.wholeCol !== false;
    const workerDesc = this._source ? this._source.toWorkerDescriptor() : null;
    const canUseWorkerPool = Boolean(workerDesc && this._pool.supported && !this._isBlankSheet && this._totalPhysicalRows > 0);
    const countOverlayCell = (rid, re) => {
      let v = String(re.get(colDef.id) ?? '');
      if (preEvalFormulas && v.length > 1 && v.charCodeAt(0) === 61) {
        const key = `${rid}:${col}`;
        if (preEvalFormulas.has(key)) v = String(preEvalFormulas.get(key) ?? '');
      }
      if (!v) return;
      if (isFixedTwoPart) {
        rowsWithSep++;
        maxParts = 2;
      } else {
        const p = isEveryChars
          ? countEveryCharParts(v, kChars, cap)
          : countSplitParts(v, sep, cap);
        if (p > 1) {
          rowsWithSep++;
          if (p > maxParts) maxParts = p;
        }
      }
    };

    for (const [rid, re] of this._cellEdits.entries()) {
      if (!re.has(colDef.id)) continue;
      const isNonPhys = isInsertedRowId(rid) || isVirtualTailRowId(rid);
      if (canUseWorkerPool && !isNonPhys) continue;
      if (!isNonPhys && this._deletedPhysicalRows.has(rid)) continue;
      if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) continue;
      countOverlayCell(rid, re);
    }

    if (this._isBlankSheet || this._totalPhysicalRows === 0) {
      return wantPreEval
        ? { maxParts: Math.min(cap, maxParts), rowsWithSep, preEvalFormulas }
        : { maxParts, rowsWithSep };
    }

    // 2. Scan physical rows via worker pool (or chunked page reads if pool unavailable)
    if (canUseWorkerPool) {
      try {
        const colMapping = this._getColMapping();
        const colFormulaFlags = this._getColFormulaFlags();
        const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
        const useSubset = !isWholeCol && this._filteredRowIds !== null;
        const subsetArr = useSubset ? this._filteredRowIds : null;
        const totalTarget = useSubset ? subsetArr.length : this._totalPhysicalRows;
        if (totalTarget > 0) {
          const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(totalTarget / Math.max(1, this._pageSize * 4))));
          const buildJobs = (preMap, physByRow, allowRaw) => {
            const jobs = [];
            for (let i = 0; i < partCount; i++) {
              const s = Math.floor((i * totalTarget) / partCount);
              const e = Math.floor(((i + 1) * totalTarget) / partCount);
              if (s >= e) continue;
              if (useSubset) {
                const subset = subsetArr.slice(s, e);
                const minRow = subset[0];
                const maxRow = subset[subset.length - 1] + 1;
                const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
                const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(minRow, maxRow, subset, preMap, physByRow);
                jobs.push({
                  msg: {
                    type: 'scanColumnSplitParts',
                    source: workerDesc,
                    pageOffsets,
                    basePageIdx,
                    pageSize: this._pageSize,
                    totalPhysicalRows: this._totalPhysicalRows,
                    rowIdsInput: subset,
                    delimByte: this._delimByte,
                    colMapping,
                    colFormulaFlags,
                    colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                    logicalCol: col,
                    separator: sep,
                    splitMode,
                    charCount: kChars,
                    maxCap: cap,
                    deletedRows,
                    cellOverrides,
                    clearedColBitmaps,
                    physFormulaColOps: workerPhysFormulaColOps,
                    allowRawFormulas: allowRaw
                  },
                  transfer: [subset.buffer]
                });
              } else {
                const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
                const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
                jobs.push({
                  msg: {
                    type: 'scanColumnSplitParts',
                    source: workerDesc,
                    pageOffsets,
                    basePageIdx,
                    pageSize: this._pageSize,
                    totalPhysicalRows: this._totalPhysicalRows,
                    startRow: s,
                    endRow: e,
                    delimByte: this._delimByte,
                    colMapping,
                    colFormulaFlags,
                    colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                    logicalCol: col,
                    separator: sep,
                    splitMode,
                    charCount: kChars,
                    maxCap: cap,
                    deletedRows,
                    cellOverrides,
                    clearedColBitmaps,
                    physFormulaColOps: workerPhysFormulaColOps,
                    allowRawFormulas: allowRaw
                  }
                });
              }
            }
            return jobs;
          };

          let results = await this._pool.runBatch(buildJobs(preEvalFormulas, null, false));
          if (isStale()) return null;
          const foundPhys = this._extractWorkerPhysFormulas(results);
          if (foundPhys && foundPhys.length > 0) {
            preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
              foundPhys,
              preEvalFormulas || new Map(),
              formulaTempPages,
              () => !isStale()
            );
            if (!preEvalFormulas || isStale()) return null;
            const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
            results = await this._pool.runBatch(buildJobs(preEvalFormulas, physOverridesByRow, true));
            if (isStale()) return null;
          }
          for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (!r) continue;
            if (r.maxParts > maxParts) maxParts = r.maxParts;
            rowsWithSep += r.rowsWithSep || 0;
          }
        }
        return wantPreEval
          ? { maxParts: Math.min(cap, maxParts), rowsWithSep, preEvalFormulas }
          : { maxParts: Math.min(cap, maxParts), rowsWithSep };
      } catch (err) {
        if (isStale()) return null;
        this._pool.disable(err && err.message ? err.message : String(err));
        for (const [rid, re] of this._cellEdits.entries()) {
          if (!re.has(colDef.id)) continue;
          if (isInsertedRowId(rid) || isVirtualTailRowId(rid)) continue;
          if (this._deletedPhysicalRows.has(rid)) continue;
          countOverlayCell(rid, re);
        }
      }
    }

    // Fallback chunked scan
    const colFormulaOk = this._isFormulaEnabledCol(colDef);
    const subsetSet = (!isWholeCol && this._filteredRowIds !== null) ? new Set(this._filteredRowIds) : null;
    const totalPages = this._indexedPageCount;
    for (let pStart = 0; pStart < totalPages; pStart += 32) {
      const pageSet = new Set();
      for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) pageSet.add(p);
      const tMap = await this._loadTempPagesMap(pageSet, false);
      if (isStale()) return null;
      if (colFormulaOk) {
        const batchFormulas = [];
        for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
          const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
          if (!rows) continue;
          const baseRid = p * this._pageSize;
          for (let r = 0; r < rows.length; r++) {
            const rid = baseRid + r;
            if (this._deletedPhysicalRows.has(rid) || (subsetSet && !subsetSet.has(rid))) continue;
            const re = this._cellEdits.get(rid);
            if ((re && re.has(colDef.id)) || this._isPhysCellClearedByBitmap(rid, colDef.id)) continue;
            const raw = this._evalPhysicalColValue(colDef, rid, rows[r]);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61 && raw.slice(1).trim().length > 0) {
              const fk = `${rid}:${col}`;
              if (!preEvalFormulas || !preEvalFormulas.has(fk)) {
                batchFormulas.push([rid, col, raw]);
              }
            }
          }
        }
        if (batchFormulas.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            batchFormulas,
            preEvalFormulas || new Map(),
            formulaTempPages,
            () => !isStale()
          );
          if (!preEvalFormulas || isStale()) return null;
        }
      }
      for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
        const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
        if (!rows) continue;
        const baseRid = p * this._pageSize;
        for (let r = 0; r < rows.length; r++) {
          const rid = baseRid + r;
          if (this._deletedPhysicalRows.has(rid) || (subsetSet && !subsetSet.has(rid))) continue;
          const re = this._cellEdits.get(rid);
          if (re && re.has(colDef.id)) continue;
          if (this._isPhysCellClearedByBitmap(rid, colDef.id)) continue;
          let v = this._evalPhysicalColValue(colDef, rid, rows[r]);
          if (colFormulaOk && preEvalFormulas && v.length > 1 && v.charCodeAt(0) === 61) {
            const fk = `${rid}:${col}`;
            if (preEvalFormulas.has(fk)) v = String(preEvalFormulas.get(fk) ?? '');
          }
          if (!v) continue;
          if (isFixedTwoPart) {
            rowsWithSep++;
            maxParts = 2;
          } else {
            const cnt = isEveryChars
              ? countEveryCharParts(v, kChars, cap)
              : countSplitParts(v, sep, cap);
            if (cnt > 1) {
              rowsWithSep++;
              if (cnt > maxParts) maxParts = cnt;
            }
          }
        }
      }
    }
    return wantPreEval
      ? { maxParts: Math.min(cap, maxParts), rowsWithSep, preEvalFormulas }
      : { maxParts: Math.min(cap, maxParts), rowsWithSep };
  }

  /**
   * Splits `colIdx` by `separator` or fixed `firstChars` / `lastChars` / `everyChars` (`charCount`):
   * - Whole column (`wholeCol === true`): O(1) lazy `splitPart` AST across all rows.
   * - Scoped range (`wholeCol === false`, `[r1..r2]`): splits only rows `[r1..r2]`, leaving outside rows untouched.
   */
  async splitColumn(colIdx, {
    separator = '',
    splitMode = 'separator',
    charCount = 1,
    replaceSource = false,
    maxCols = 64,
    r1 = null,
    r2 = null,
    wholeCol = true,
  } = {}) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    if (this._isIndexing) {
      await this._indexingPromise;
      if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return null;
      }
    }
    const col = colIdx | 0;
    if (col < 0 || col >= this._columns.length) return null;
    const mode = (splitMode === 'firstChars' || splitMode === 'lastChars' || splitMode === 'everyChars') ? splitMode : 'separator';
    const isFixedTwoPart = mode === 'firstChars' || mode === 'lastChars';
    const isCharCountMode = isFixedTwoPart || mode === 'everyChars';
    const rawK = charCount | 0;
    if (mode === 'everyChars' && rawK === 0) return null;
    const kChars = mode === 'everyChars'
      ? (rawK < 0 ? Math.max(-100000, rawK) : Math.max(1, Math.min(100000, rawK)))
      : Math.max(1, rawK);
    const sep = flattenCellLineBreaks(String(separator ?? ''));
    if (!isCharCountMode && !sep) return null;
    const cap = isFixedTwoPart ? 2 : Math.max(2, Math.min(256, maxCols | 0));
    const isScoped = !wholeCol && r1 !== null && r2 !== null;
    const isEveryMergePart = (partIdx, totalParts) =>
      (kChars < 0 ? partIdx === 0 : partIdx === totalParts - 1);
    const getPart = (val, partIdx, totalParts) =>
      isCharCountMode
        ? extractFixedCharSplitPart(
            val,
            mode,
            kChars,
            partIdx,
            mode === 'everyChars' && isEveryMergePart(partIdx, totalParts),
            totalParts
          )
        : extractSplitPart(val, sep, partIdx, partIdx === totalParts - 1);

    let rLow = 0;
    let rHigh = -1;
    if (isScoped) {
      const maxViewRow = this.getRowCount() - 1;
      if (maxViewRow < 0) return null;
      rLow = Math.max(0, Math.min(r1, r2) | 0);
      rHigh = Math.min(maxViewRow, Math.max(r1, r2) | 0);
      if (rLow > rHigh) return null;
    }

    const scanRes = await this.scanColumnSplitParts(
      col,
      sep,
      cap,
      isScoped
        ? { r1: rLow, r2: rHigh, wholeCol: false, splitMode: mode, charCount: kChars }
        : { wholeCol: true, splitMode: mode, charCount: kChars, includePreEval: true }
    );
    if (!scanRes || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return null;
    }
    if (scanRes.maxParts <= 1) {
      return isScoped ? { splitCount: 0, noMatch: true, scoped: true } : { splitCount: 0, noMatch: true };
    }
    const numParts = isFixedTwoPart ? 2 : scanRes.maxParts;
    const extraNeeded = replaceSource ? (numParts - 1) : numParts;

    const poppedTrailingCols = [];
    if (this._columns.length + extraNeeded > MAX_GRID_COLS) {
      const editedColIds = new Set();
      for (const rowEdits of this._cellEdits.values()) {
        for (const [cid, val] of rowEdits.entries()) {
          if (val !== undefined && val !== '') editedColIds.add(cid);
        }
      }
      let cursor = this._columns.length - 1;
      const minKeepIdx = (replaceSource && !isScoped) ? col : col + 1;
      while (
        cursor >= minKeepIdx &&
        (this._columns.length - poppedTrailingCols.length) + extraNeeded > MAX_GRID_COLS
      ) {
        const tc = this._columns[cursor];
        if (tc && tc.isTrailing && !tc.name && tc.origCol < 0 && !tc.concatSpec && !editedColIds.has(tc.id)) {
          poppedTrailingCols.push({ ...tc });
          cursor--;
        } else {
          break;
        }
      }
      if ((this._columns.length - poppedTrailingCols.length) + extraNeeded > MAX_GRID_COLS) {
        this._emitLimitWarning(
          'split-col-limit',
          `Cannot split into ${numParts} columns: maximum of ${MAX_GRID_COLS.toLocaleString()} columns (XFD) reached.`
        );
        return null;
      }
    }

    const srcDef = this._columns[col];
    const useHeaders = this.hasHeader();
    const baseName = useHeaders && srcDef.name ? String(srcDef.name).trim() : '';

    if (isScoped) {
      const rowSpan = rHigh - rLow + 1;
      const srcValues = new Array(rowSpan);
      const CHUNK_ROWS = 4096;
      for (let cs = rLow; cs <= rHigh; cs += CHUNK_ROWS) {
        const ce = Math.min(rHigh, cs + CHUNK_ROWS - 1);
        const rowsChunk = await this.readRangeCells(cs, col, ce, col, { raw: false });
        if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return null;
        }
        for (let i = 0; i < rowsChunk.length; i++) {
          srcValues[(cs - rLow) + i] = String(rowsChunk[i]?.[0] ?? '');
        }
      }

      for (let i = 0; i < poppedTrailingCols.length; i++) {
        this._columns.pop();
      }
      poppedTrailingCols.reverse();

      const insertCount = replaceSource ? (numParts - 1) : numParts;
      const newColDefs = [];
      for (let k = 0; k < insertCount; k++) {
        const partNumber = replaceSource ? (k + 2) : (k + 1);
        const hdr = useHeaders ? (baseName ? `${baseName} ${partNumber}` : '') : '';
        newColDefs.push({
          id: this._nextColId++,
          origCol: -1,
          concatSpec: null,
          name: hdr,
          type: 'string',
          autoType: 'string',
          autoBinaryBool: false,
          typeManual: false,
          numberFormat: 'raw',
          decimalPlaces: null,
          isBinaryBool: false,
          isTrailing: false,
        });
      }

      const newEdits = [];
      const srcChanges = [];
      for (let dr = 0; dr < rowSpan; dr++) {
        const vr = rLow + dr;
        const rid = this._getRowIdForViewRow(vr);
        if (rid < 0) continue;
        const v = srcValues[dr] ?? '';
        if (replaceSource) {
          const part0 = getPart(v, 0, numParts);
          const re = this._cellEdits.get(rid);
          const hadPrev = Boolean(re && re.has(srcDef.id));
          const prevVal = hadPrev ? re.get(srcDef.id) : undefined;
          const prevClearedByBitmap = !hadPrev && this._isPhysCellClearedByBitmap(rid, srcDef.id);
          const unchanged = hadPrev ? (v === part0 || prevVal === part0) : (v === part0);
          if (!unchanged) {
            this._applyCellChange(rid, srcDef.id, part0, true);
            srcChanges.push(
              prevClearedByBitmap
                ? { rowId: rid, colId: srcDef.id, prev: prevVal, next: part0, hadPrev, prevClearedByBitmap: true, viewRow: vr, col }
                : { rowId: rid, colId: srcDef.id, prev: prevVal, next: part0, hadPrev, viewRow: vr, col }
            );
          }
          for (let p = 1; p < numParts; p++) {
            const pv = getPart(v, p, numParts);
            if (pv === '') continue;
            const targetDef = newColDefs[p - 1];
            newEdits.push({ rowId: rid, colId: targetDef.id, val: pv });
            this._applyCellChange(rid, targetDef.id, pv, true);
          }
        } else {
          for (let p = 0; p < numParts; p++) {
            const pv = getPart(v, p, numParts);
            if (pv === '') continue;
            const targetDef = newColDefs[p];
            newEdits.push({ rowId: rid, colId: targetDef.id, val: pv });
            this._applyCellChange(rid, targetDef.id, pv, true);
          }
        }
      }

      const insertAt = col + 1;
      const prevBaseColCount = this._baseColCount;
      if (insertCount > 0) {
        this._columns.splice(insertAt, 0, ...newColDefs);
        if (!this._isBlankSheet) {
          if (insertAt <= this._baseColCount) {
            this._baseColCount += insertCount;
          } else {
            for (let i = 0; i < insertAt + insertCount; i++) this._columns[i].isTrailing = false;
            this._baseColCount = insertAt + insertCount;
          }
        }
        this._shiftColIndicesInState(insertAt, +insertCount);
      }
      this._colMutationEpoch++;
      this._columnsVersion++;

      const newColIdSet = new Set(newColDefs.map((cd) => cd.id));
      const formulaColIds = this._getFormulaEnabledColIdSet();
      const formulaRewrites = [];
      let physFormulaOp = null;
      if (insertCount > 0) {
        for (const [rowId, rowEdits] of this._cellEdits.entries()) {
          for (const [colId, val] of rowEdits.entries()) {
            if (newColIdSet.has(colId) || !formulaColIds.has(colId)) continue;
            if (typeof val === 'string' && val.startsWith('=')) {
              const nextFormula = shiftFormulaColumnsOnInsert(val, insertAt, insertCount);
              if (nextFormula !== val) {
                rowEdits.set(colId, nextFormula);
                formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
              }
            }
          }
        }
        if (formulaRewrites.length > 0) this._cellEditsVersion++;
        physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insert', atCol: insertAt, count: insertCount };
        this._physFormulaColOps.push(physFormulaOp);
      }

      this._pushUndo({
        type: 'splitColumn',
        mode: 'insert',
        srcCol: col,
        atCol: insertAt,
        count: insertCount,
        splitMode: mode,
        charCount: isCharCountMode ? kChars : 0,
        scopedRange: { r1: rLow, r2: rHigh, replaceInRange: replaceSource },
        newColDefs: newColDefs.map((cd) => ({ ...cd, concatSpec: null })),
        newEdits,
        srcChanges: srcChanges.length > 0 ? srcChanges : null,
        poppedTrailingCols,
        prevBaseColCount,
        nextBaseColCount: this._baseColCount,
        formulaRewrites,
        physFormulaOp,
      });
      if (Boolean(this._globalQuery) || (replaceSource && this._filterMap.has(col))) {
        void this.applyFilters();
      }
      this._viewVersion++;
      this._onInvalidate();
      return replaceSource
        ? { atCol: col, splitCount: numParts, insertedCols: insertCount, r1: rLow, r2: rHigh, scoped: true, mode: 'replace', splitMode: mode }
        : { atCol: insertAt, splitCount: numParts, insertedCols: insertCount, r1: rLow, r2: rHigh, scoped: true, mode: 'insert', splitMode: mode };
    }

    const mergeBitmaps = (a, b) => {
      if (!a && !b) return null;
      if (!a) return new Uint8Array(b);
      if (!b) return new Uint8Array(a);
      const out = new Uint8Array(Math.max(a.length, b.length));
      out.set(a);
      for (let i = 0; i < b.length; i++) out[i] |= b[i];
      return out;
    };

    const srcBm = this._clearedColBitmaps.get(srcDef.id) || null;
    let srcChildSpec = null;
    if (!this._isBlankSheet) {
      if (srcDef.concatSpec) {
        srcChildSpec = cloneConcatSpec(srcDef.concatSpec);
        srcChildSpec.clearedBitmap = mergeBitmaps(srcChildSpec.clearedBitmap, srcBm);
      } else {
        srcChildSpec = {
          kind: 'leaf',
          origCol: srcDef.origCol,
          clearedBitmap: srcBm ? new Uint8Array(srcBm) : null,
        };
      }
    }

    // Collect sparse rowIds with explicit overrides on srcDef (plus inserted rows and blank-sheet active rows)
    const sparseRowIds = new Set();
    for (const [rid, re] of this._cellEdits.entries()) {
      if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._deletedPhysicalRows.has(rid)) continue;
      if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) continue;
      if (re.has(srcDef.id)) sparseRowIds.add(rid);
    }
    for (const rid of this._insertedRows) {
      if (!this._deletedPhysicalRows.has(rid)) sparseRowIds.add(rid);
    }
    if (this._isBlankSheet) {
      const { maxEditedTailOffset, hasAnyData } = this._getTailUsedBounds();
      if (hasAnyData && maxEditedTailOffset >= 0) {
        for (let off = 0; off <= maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) sparseRowIds.add(rid);
        }
      }
    }

    const preEvalMap = (!isScoped && this._isFormulaEnabledCol(srcDef) && scanRes.preEvalFormulas instanceof Map)
      ? scanRes.preEvalFormulas
      : null;
    if (preEvalMap && preEvalMap.size > 0) {
      for (const fk of preEvalMap.keys()) {
        const colonIdx = fk.indexOf(':');
        if (colonIdx <= 0) continue;
        const rid = Number(fk.slice(0, colonIdx));
        if (!Number.isInteger(rid) || rid < 0) continue;
        if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
          if (this._deletedPhysicalRows.has(rid) || this._isPhysCellClearedByBitmap(rid, srcDef.id)) continue;
        } else if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) {
          continue;
        }
        sparseRowIds.add(rid);
      }
    }

    let tempPages = null;
    if (sparseRowIds.size > 0 && this._isFormulaEnabledCol(srcDef)) {
      const formulasToPreload = [];
      for (const rid of sparseRowIds) {
        if (preEvalMap && preEvalMap.has(`${rid}:${col}`)) continue;
        const re = this._cellEdits.get(rid);
        if (!re || !re.has(srcDef.id)) continue;
        const rawV = String(re.get(srcDef.id) ?? '');
        if (rawV.length > 1 && rawV.charCodeAt(0) === 61 && rawV.slice(1).trim().length > 0) {
          formulasToPreload.push(rawV);
        }
      }
      if (formulasToPreload.length > 0) {
        tempPages = new Map();
        const ok = await this._loadFormulaDepPages(
          formulasToPreload,
          tempPages,
          4,
          () => startGen === this._generation && startColEpoch === this._colMutationEpoch,
          true
        );
        if (!ok || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return null;
        }
      }
    }

    for (let i = 0; i < poppedTrailingCols.length; i++) {
      this._columns.pop();
    }
    poppedTrailingCols.reverse();

    const newColDefs = [];
    for (let k = 0; k < numParts; k++) {
      const hdr = useHeaders ? (baseName ? `${baseName} ${k + 1}` : '') : '';
      const partSpec = srcChildSpec
        ? {
            kind: 'splitPart',
            splitMode: mode,
            charCount: isCharCountMode ? kChars : 0,
            separator: sep,
            partIndex: k,
            totalParts: numParts,
            mergeRemainder: mode === 'everyChars' ? isEveryMergePart(k, numParts) : (k === numParts - 1),
            clearedBitmap: null,
            child: cloneConcatSpec(srcChildSpec),
          }
        : null;
      newColDefs.push({
        id: this._nextColId++,
        origCol: -1,
        concatSpec: partSpec,
        name: hdr,
        type: 'string',
        autoType: 'string',
        autoBinaryBool: false,
        typeManual: false,
        numberFormat: 'raw',
        decimalPlaces: null,
        isBinaryBool: false,
        isTrailing: false,
      });
    }

    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    const newEdits = [];
    for (const rid of sparseRowIds) {
      const re = this._cellEdits.get(rid);
      const fk = `${rid}:${col}`;
      let v = '';
      if (re && re.has(srcDef.id)) {
        v = String(re.get(srcDef.id) ?? '');
        if (this._isFormulaEnabledCol(srcDef) && v.length > 1 && v.charCodeAt(0) === 61 && v.slice(1).trim().length > 0) {
          if (preEvalMap && preEvalMap.has(fk)) {
            v = String(preEvalMap.get(fk) ?? '');
          } else {
            const uRow = this._getCanonicalRowForRowId(rid);
            const curKey = uRow >= 0 ? `${uRow}:${col}` : `phys:${rid}:${col}`;
            const ev = evaluateFormula(
              v,
              (rr, cc) => {
                const cv = this._peekCanonicalRawCellForFormula(rr, cc, tempPages);
                return cv === LOADING_SENTINEL ? '' : cv;
              },
              { currentKey: curKey, isFormulaCol }
            );
            v = ev === LOADING_SENTINEL ? '' : String(ev ?? '');
          }
        }
      } else if (preEvalMap && preEvalMap.has(fk)) {
        v = String(preEvalMap.get(fk) ?? '');
      }
      for (let k = 0; k < numParts; k++) {
        const partVal = getPart(v, k, numParts);
        if (this._isBlankSheet && partVal === '') continue;
        newEdits.push({ rowId: rid, colId: newColDefs[k].id, val: partVal });
      }
    }

    for (let i = 0; i < newEdits.length; i++) {
      this._applyCellChange(newEdits[i].rowId, newEdits[i].colId, newEdits[i].val, true);
    }
    const newColIdSet = new Set(newColDefs.map((cd) => cd.id));

    if (!replaceSource) {
      const insertAt = col + 1;
      const prevBaseColCount = this._baseColCount;
      this._columns.splice(insertAt, 0, ...newColDefs);
      if (!this._isBlankSheet) {
        if (insertAt <= this._baseColCount) {
          this._baseColCount += numParts;
        } else {
          for (let i = 0; i < insertAt + numParts; i++) this._columns[i].isTrailing = false;
          this._baseColCount = insertAt + numParts;
        }
      }
      this._shiftColIndicesInState(insertAt, +numParts);
      this._colMutationEpoch++;
      this._columnsVersion++;

      const formulaColIds = this._getFormulaEnabledColIdSet();
      const formulaRewrites = [];
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (newColIdSet.has(colId) || !formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = shiftFormulaColumnsOnInsert(val, insertAt, numParts);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
      const physFormulaOp = { id: ++this._physFormulaOpSeq, type: 'insert', atCol: insertAt, count: numParts };
      this._physFormulaColOps.push(physFormulaOp);

      this._pushUndo({
        type: 'splitColumn',
        mode: 'insert',
        srcCol: col,
        atCol: insertAt,
        count: numParts,
        splitMode: mode,
        charCount: isCharCountMode ? kChars : 0,
        newColDefs: newColDefs.map((cd) => ({ ...cd, concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : null })),
        newEdits,
        poppedTrailingCols,
        prevBaseColCount,
        nextBaseColCount: this._baseColCount,
        formulaRewrites,
        physFormulaOp,
      });
      if (Boolean(this._globalQuery)) {
        void this.applyFilters();
      }
      this._viewVersion++;
      this._onInvalidate();
      return { atCol: insertAt, splitCount: numParts, mode: 'insert', splitMode: mode };
    }

    // replaceSource === true: replace col with newColDefs[0 .. numParts - 1]
    const prevBaseColCount = this._baseColCount;
    const removedFilter = this._filterMap.has(col) ? this._filterMap.get(col) : null;
    const removedSorts = this._collectRemovedSortsForCol(col);
    const removedSort = removedSorts.length > 0 ? removedSorts[0] : null;
    const hadRemovedFilterOrSort = removedFilter !== null || removedSorts.length > 0;
    const oldItem = {
      colDef: { ...srcDef, concatSpec: srcDef.concatSpec ? cloneConcatSpec(srcDef.concatSpec) : undefined },
      addedDeletedOrigCol: false,
      removedFilter,
      removedSort,
      removedSorts,
    };

    this._columns.splice(col, 1, ...newColDefs);
    if (srcDef.origCol >= 0 && !this._deletedOrigCols.has(srcDef.origCol) && !this._columns.some((c) => c && c.origCol === srcDef.origCol)) {
      this._deletedOrigCols.add(srcDef.origCol);
      oldItem.addedDeletedOrigCol = true;
    }

    if (!this._isBlankSheet) {
      if (col < prevBaseColCount) {
        this._baseColCount = prevBaseColCount - 1 + numParts;
      } else {
        for (let i = 0; i < col + numParts; i++) this._columns[i].isTrailing = false;
        this._baseColCount = col + numParts;
      }
    }

    const netShift = numParts - 1;
    const nextSort = [];
    for (const s of this._sortSpecs) {
      if (s.col === col) continue;
      nextSort.push({ ...s, col: s.col > col ? s.col + netShift : s.col });
    }
    this._sortSpecs = nextSort;

    const nextFilters = new Map();
    for (const [c, spec] of this._filterMap.entries()) {
      if (c === col) continue;
      nextFilters.set(c > col ? c + netShift : c, spec);
    }
    this._filterMap = nextFilters;

    this._colMutationEpoch++;
    this._columnsVersion++;

    const formulaColIds = this._getFormulaEnabledColIdSet();
    const formulaRewrites = [];
    if (netShift > 0) {
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, val] of rowEdits.entries()) {
          if (colId === srcDef.id || newColIdSet.has(colId) || !formulaColIds.has(colId)) continue;
          if (typeof val === 'string' && val.startsWith('=')) {
            const nextFormula = shiftFormulaColumnsOnInsert(val, col + 1, netShift);
            if (nextFormula !== val) {
              rowEdits.set(colId, nextFormula);
              formulaRewrites.push({ rowId, colId, prevVal: val, nextVal: nextFormula });
            }
          }
        }
      }
      if (formulaRewrites.length > 0) this._cellEditsVersion++;
    }
    const physFormulaOp = netShift > 0
      ? { id: ++this._physFormulaOpSeq, type: 'insert', atCol: col + 1, count: netShift }
      : null;
    if (physFormulaOp) this._physFormulaColOps.push(physFormulaOp);

    this._pushUndo({
      type: 'splitColumn',
      mode: 'replace',
      srcCol: col,
      atCol: col,
      count: numParts,
      oldItem,
      newColDefs: newColDefs.map((cd) => ({ ...cd, concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : null })),
      newEdits,
      poppedTrailingCols,
      prevBaseColCount,
      nextBaseColCount: this._baseColCount,
      formulaRewrites,
      physFormulaOp,
    });
    if (hadRemovedFilterOrSort || Boolean(this._globalQuery)) {
      this._reconcileViewAfterRemovedFilter();
    }
    this._viewVersion++;
    this._onInvalidate();
    return { atCol: col, splitCount: numParts, mode: 'replace' };
  }

  /**
   * Transforms text case (`lower`, `upper`, `title`, `sentence`, `camel`, `pascal`, `snake`, `kebab`)
   * on `[T]` (`type === 'string'`) text fields in the target selection:
   * - Whole-column selection on backed files runs in O(1) RAM via lazy `case` AST column wrapping.
   * - Partial cell selection (or blank sheet) updates selected `[T]` cells via `setCellsBatch`.
   */
  async transformTextCase({ r1 = 0, c1 = 0, r2 = 0, c2 = 0, wholeCol = false } = {}, mode = 'lower') {
    if (!TEXT_CASE_MODES.includes(mode)) return null;
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    if (this._isIndexing) {
      await this._indexingPromise;
      if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return null;
      }
    }
    if (this._columns.length === 0) return null;

    const colLow = Math.max(0, Math.min(c1, c2) | 0);
    const colHigh = Math.min(this._columns.length - 1, Math.max(c1, c2) | 0);
    if (colLow > colHigh) return null;

    const textCols = [];
    for (let c = colLow; c <= colHigh; c++) {
      const cd = this._columns[c];
      if (!cd || cd.type !== 'string') continue;
      if (wholeCol && cd.isTrailing && cd.origCol < 0 && !cd.concatSpec && !cd.name) {
        // Check if trailing blank col has any edits
        let hasEdit = false;
        for (const re of this._cellEdits.values()) {
          const v = re.get(cd.id);
          if (v !== undefined && v !== '') {
            hasEdit = true;
            break;
          }
        }
        if (!hasEdit) continue;
      }
      textCols.push(c);
    }
    if (textCols.length === 0) {
      return { changedCols: 0, changedCells: 0, noTextCols: true };
    }

    const CASE_LABEL_MAP = {
      lower: 'lowercase',
      upper: 'UPPERCASE',
      title: 'Title Case',
      sentence: 'Sentence case',
      camel: 'camelCase',
      pascal: 'PascalCase',
      snake: 'snake_case',
      kebab: 'kebab-case',
    };
    const modeLabel = CASE_LABEL_MAP[mode] || mode;

    const dataRows = this.getDataRowCount();
    const rLow = Math.max(0, Math.min(r1, r2) | 0);
    const rHigh = Math.max(r1, r2) | 0;
    const isFullColSpan = wholeCol || (dataRows > 1000 && rLow === 0 && rHigh >= dataRows - 1);

    if (!this._isBlankSheet && isFullColSpan) {
      const mergeBitmaps = (a, b) => {
        if (!a && !b) return null;
        if (!a) return new Uint8Array(b);
        if (!b) return new Uint8Array(a);
        const out = new Uint8Array(Math.max(a.length, b.length));
        out.set(a);
        for (let i = 0; i < b.length; i++) out[i] |= b[i];
        return out;
      };

      const prevBaseColCount = this._baseColCount;
      const oldItems = [];
      const newItems = [];
      const newEdits = [];
      let touchedSort = false;
      let touchedFilter = Boolean(this._globalQuery);

      for (let i = 0; i < textCols.length; i++) {
        const at = textCols[i];
        const oldDef = this._columns[at];
        const oldBm = this._clearedColBitmaps.get(oldDef.id) || null;
        let childSpec;
        if (oldDef.concatSpec) {
          childSpec = cloneConcatSpec(oldDef.concatSpec);
          childSpec.clearedBitmap = mergeBitmaps(childSpec.clearedBitmap, oldBm);
        } else {
          childSpec = {
            kind: 'leaf',
            origCol: oldDef.origCol,
            clearedBitmap: oldBm ? new Uint8Array(oldBm) : null,
          };
        }
        const caseSpec = {
          kind: 'case',
          caseMode: mode,
          clearedBitmap: null,
          child: childSpec,
        };
        const newColDef = {
          ...oldDef,
          id: this._nextColId++,
          origCol: -1,
          concatSpec: caseSpec,
          viz: oldDef.viz ? { ...oldDef.viz } : undefined,
          _savedViz: oldDef._savedViz ? { ...oldDef._savedViz } : undefined,
          isTrailing: false,
        };
        delete newColDef.vizStats;

        for (const [rid, re] of this._cellEdits.entries()) {
          if (!re.has(oldDef.id)) continue;
          if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._deletedPhysicalRows.has(rid)) continue;
          if (isVirtualTailRowId(rid) && this._deletedTailRows.has(rid)) continue;
          const prevVal = String(re.get(oldDef.id) ?? '');
          const nextVal = applyTextCaseTransform(prevVal, mode);
          this._applyCellChange(rid, newColDef.id, nextVal, true);
          newEdits.push({ rowId: rid, colId: newColDef.id, val: nextVal });
        }

        if (this._filterMap.has(at)) touchedFilter = true;
        if (this._sortSpecs.some((s) => s.col === at)) touchedSort = true;

        this._columns[at] = newColDef;
        oldItems.push({
          colIdx: at,
          colDef: { ...oldDef, concatSpec: oldDef.concatSpec ? cloneConcatSpec(oldDef.concatSpec) : undefined },
          addedDeletedOrigCol: false,
        });
        newItems.push({
          colIdx: at,
          colDef: { ...newColDef, concatSpec: cloneConcatSpec(caseSpec) },
        });
      }

      for (let i = 0; i < oldItems.length; i++) {
        const cd = oldItems[i].colDef;
        if (cd && cd.origCol >= 0 && !this._deletedOrigCols.has(cd.origCol) && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
          this._deletedOrigCols.add(cd.origCol);
          oldItems[i].addedDeletedOrigCol = true;
        }
      }

      const maxTargetCol = textCols[textCols.length - 1];
      if (maxTargetCol + 1 > this._baseColCount) {
        for (let i = 0; i <= maxTargetCol && i < this._columns.length; i++) {
          this._columns[i].isTrailing = false;
        }
        this._baseColCount = Math.min(this._columns.length, maxTargetCol + 1);
      }

      this._colMutationEpoch++;
      this._columnsVersion++;
      this._pushUndo({
        type: 'caseTransformCols',
        caseMode: mode,
        modeLabel,
        oldItems,
        newItems,
        newEdits,
        prevBaseColCount,
        nextBaseColCount: this._baseColCount,
      });

      if (touchedFilter) {
        void this.applyFilters();
      } else if (touchedSort) {
        void this._executeSort().then((applied) => {
          if (applied !== false) {
            this._viewVersion++;
            this._onInvalidate();
          }
        });
      }
      this._viewVersion++;
      this._onInvalidate();
      return { mode: 'column', caseMode: mode, modeLabel, changedCols: textCols.length, changedCells: dataRows * textCols.length };
    }

    // Cell-range / blank-sheet batch transform
    const totalRows = this.getRowCount();
    if (totalRows === 0) return { mode: 'cells', caseMode: mode, modeLabel, changedCols: textCols.length, changedCells: 0 };
    const effHigh = wholeCol
      ? Math.max(0, dataRows - 1)
      : Math.min(totalRows - 1, rHigh);
    if (rLow > effHigh) return { mode: 'cells', caseMode: mode, modeLabel, changedCols: textCols.length, changedCells: 0 };

    const edits = [];
    const CHUNK_ROWS = 4096;
    for (let chunkStart = rLow; chunkStart <= effHigh; chunkStart += CHUNK_ROWS) {
      const chunkEnd = Math.min(effHigh, chunkStart + CHUNK_ROWS - 1);
      let tempPages = null;
      if (!this._isBlankSheet) {
        const missingPages = new Set();
        for (let vr = chunkStart; vr <= chunkEnd; vr++) {
          const rid = this._getRowIdForViewRow(vr);
          if (rid >= 0 && !isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
            const p = Math.floor(rid / this._pageSize);
            if (p >= 0 && p < this._indexedPageCount) missingPages.add(p);
          }
        }
        if (missingPages.size > 0) {
          tempPages = await this._loadTempPagesMap(missingPages, false);
          if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
            return null;
          }
        }
      }

      for (let vr = chunkStart; vr <= chunkEnd; vr++) {
        const rid = this._getRowIdForViewRow(vr);
        if (rid < 0) continue;
        const re = this._cellEdits.get(rid);
        const physRow = (!this._isBlankSheet && !isInsertedRowId(rid) && !isVirtualTailRowId(rid))
          ? this._peekPhysicalRowCached(rid, tempPages)
          : null;
        for (let i = 0; i < textCols.length; i++) {
          const c = textCols[i];
          const cd = this._columns[c];
          let curVal = '';
          if (re && re.has(cd.id)) {
            curVal = String(re.get(cd.id) ?? '');
          } else if (!this._isBlankSheet && !isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
            curVal = this._isPhysCellClearedByBitmap(rid, cd.id)
              ? ''
              : (physRow ? this._evalPhysicalColValue(cd, rid, physRow) : '');
          }
          if (!curVal) continue;
          const nextVal = applyTextCaseTransform(curVal, mode);
          if (nextVal !== curVal) {
            edits.push({ viewRow: vr, col: c, value: nextVal });
          }
        }
      }
    }

    if (edits.length > 0) {
      this.setCellsBatch(edits, `Change case (${modeLabel})`);
    }
    return { mode: 'cells', caseMode: mode, modeLabel, changedCols: textCols.length, changedCells: edits.length };
  }

  /**
   * Scans data rows in current view order (`startVr .. endVr`, defaulting to `0 .. getDataRowCount() - 1`)
   * for duplicate rows across `keyCols` using parallel Web Worker 128-bit tuple fingerprinting + exact string verification
   * (with an instant O(range) direct fast path for scoped selections `<= 4,096` rows).
   */
  async scanDuplicateRows({
    keyCols = null,
    keep = 'first',
    caseInsensitive = false,
    trimWhitespace = false,
    r1 = null,
    r2 = null,
  } = {}) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    const startViewVer = this._viewVersion;
    const startEditVer = this._cellEditsVersion;
    if (this._isIndexing) {
      await this._indexingPromise;
      if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return null;
      }
    }
    const isStale = () => (
      startGen !== this._generation ||
      startColEpoch !== this._colMutationEpoch ||
      startViewVer !== this._viewVersion ||
      startEditVer !== this._cellEditsVersion
    );

    const hasExplicitRange = Number.isInteger(r1) && Number.isInteger(r2);
    const totalViewRows = this.getRowCount();
    const activeDataRows = this.getDataRowCount();
    const startVr = hasExplicitRange
      ? Math.max(0, Math.min(r1 | 0, r2 | 0))
      : 0;
    const endVr = hasExplicitRange
      ? (totalViewRows > 0 ? Math.min(totalViewRows - 1, Math.max(r1 | 0, r2 | 0)) : -1)
      : (activeDataRows - 1);
    const scanCount = endVr >= startVr ? (endVr - startVr + 1) : 0;

    const maxDataCols = Math.max(1, Math.min(this._columns.length, this.getDataColCount()));
    let cols = [];
    if (Array.isArray(keyCols) && keyCols.length > 0) {
      const seen = new Set();
      for (let i = 0; i < keyCols.length; i++) {
        const c = keyCols[i] | 0;
        if (c >= 0 && c < this._columns.length && !seen.has(c)) {
          seen.add(c);
          cols.push(c);
        }
      }
    } else {
      for (let c = 0; c < maxDataCols; c++) cols.push(c);
    }

    if (scanCount <= 1 || cols.length === 0) {
      return {
        totalScanned: scanCount,
        duplicateCount: 0,
        uniqueCount: scanCount,
        duplicateViewRows: new Uint32Array(0),
        r1: startVr,
        r2: endVr,
        generation: this._generation,
        viewVersion: this._viewVersion,
        editVersion: this._cellEditsVersion,
        columnsVersion: this._columnsVersion,
      };
    }

    const mix32 = (h) => {
      let x = h >>> 0;
      x ^= x >>> 16;
      x = Math.imul(x, 0x85ebca6b) >>> 0;
      x ^= x >>> 13;
      x = Math.imul(x, 0xc2b2ae35) >>> 0;
      x ^= x >>> 16;
      return x >>> 0;
    };
    const hashTupleLocal = (values, outBuf, baseOffset) => {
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
      outBuf[baseOffset] = mix32(h1);
      outBuf[baseOffset + 1] = mix32(h2);
      outBuf[baseOffset + 2] = mix32(h3);
      outBuf[baseOffset + 3] = mix32(totalLen ^ Math.imul(n, 0x9e3779b1) ^ h1);
    };
    const buildCanonicalLocal = (values) => {
      let out = '';
      for (let i = 0; i < values.length; i++) {
        const s = values[i];
        out += `${s.length}:${s};`;
      }
      return out;
    };

    const kLen = cols.length;
    const formulaColsSet = new Set();
    for (let i = 0; i < kLen; i++) {
      if (this._isFormulaEnabledCol(this._columns[cols[i]])) {
        formulaColsSet.add(cols[i]);
      }
    }

    // Collect localIdx (0 .. scanCount - 1) -> rowId mapping
    const viewRowIds = new Uint32Array(scanCount);
    let hasPhysical = false;
    const nonPhysIdxs = [];
    const physRids = [];
    for (let idx = 0; idx < scanCount; idx++) {
      const vr = startVr + idx;
      const rid = this._getRowIdForViewRow(vr) >>> 0;
      viewRowIds[idx] = rid;
      if (!this._isBlankSheet && !isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
        hasPhysical = true;
        if (hasExplicitRange) physRids.push(rid);
      } else {
        nonPhysIdxs.push(idx);
      }
    }

    // Per-scanned-row 128-bit fingerprints: fpFlat[idx * 4 + 0..3]
    const fpFlat = new Uint32Array(scanCount * 4);
    const localKeyMap = new Map(); // rowId -> canonical string key
    const tupleScratch = new Array(kLen);

    // Direct O(range) fast path for scoped selections <= 4,096 rows (zero full-file worker scan on 5M-row CSVs!)
    if (scanCount <= 4096) {
      const missingPages = new Set();
      if (hasPhysical) {
        for (let idx = 0; idx < scanCount; idx++) {
          const rid = viewRowIds[idx];
          if (!this._isBlankSheet && !isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
            const p = Math.floor(rid / this._pageSize);
            if (p < this._indexedPageCount) missingPages.add(p);
          }
        }
      }
      const tempPages = missingPages.size > 0
        ? await this._loadTempPagesMap(missingPages, false)
        : new Map();
      if (isStale()) return null;

      const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
      const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
      if (formulaColsSet.size > 0) {
        const formulas = [];
        for (let idx = 0; idx < scanCount; idx++) {
          const vr = startVr + idx;
          for (let i = 0; i < kLen; i++) {
            const lc = cols[i];
            if (!formulaColsSet.has(lc)) continue;
            const rawVal = useCanonicalEval
              ? this._getCanonicalRawFormulaForViewRow(vr, lc, tempPages)
              : this._getRawCellWithTempPages(vr, lc, tempPages, false);
            if (typeof rawVal === 'string' && rawVal.length > 1 && rawVal.charCodeAt(0) === 61) {
              formulas.push(rawVal);
            }
          }
        }
        if (formulas.length > 0) {
          const ok = await this._loadFormulaDepPages(formulas, tempPages, 6, () => !isStale());
          if (!ok || isStale()) return null;
        }
      }

      for (let idx = 0; idx < scanCount; idx++) {
        const vr = startVr + idx;
        const rid = viewRowIds[idx];
        for (let i = 0; i < kLen; i++) {
          const lc = cols[i];
          let v = String(this._getRawCellWithTempPages(vr, lc, tempPages, false) ?? '');
          if (formulaColsSet.has(lc) && v.length > 1 && v.charCodeAt(0) === 61) {
            const evalFormulaStr = useCanonicalEval
              ? String(this._getCanonicalRawFormulaForViewRow(vr, lc, tempPages) ?? '')
              : v;
            const evalKey = useCanonicalEval ? `${this._getCanonicalRowForViewRow(vr)}:${lc}` : `${vr}:${lc}`;
            const ev = evaluateFormula(
              evalFormulaStr,
              (rr, cc) => useCanonicalEval
                ? this._peekCanonicalRawCellForFormula(rr, cc, tempPages)
                : this._getRawCellWithTempPages(rr, cc, tempPages, false),
              { currentKey: evalKey, isFormulaCol }
            );
            v = ev === LOADING_SENTINEL ? '' : String(ev ?? '');
          }
          if (trimWhitespace && v) v = v.trim();
          if (caseInsensitive && v) v = v.toLowerCase();
          tupleScratch[i] = v;
        }
        hashTupleLocal(tupleScratch, fpFlat, idx * 4);
        localKeyMap.set(rid, buildCanonicalLocal(tupleScratch));
      }
    } else {
      const formulaTempPages = new Map();
      let preEvalFormulas = formulaColsSet.size > 0
        ? await this._preEvalEditedFormulasForCols(formulaColsSet, formulaTempPages, () => !isStale())
        : null;
      if (isStale()) return null;

      const readNonPhysTuple = (rid) => {
        const re = this._cellEdits.get(rid);
        for (let i = 0; i < kLen; i++) {
          const lc = cols[i];
          const cd = this._columns[lc];
          let v = re && re.has(cd.id) ? String(re.get(cd.id) ?? '') : '';
          if (preEvalFormulas && v.length > 1 && v.charCodeAt(0) === 61) {
            const fk = `${rid}:${lc}`;
            if (preEvalFormulas.has(fk)) v = String(preEvalFormulas.get(fk) ?? '');
          }
          if (trimWhitespace && v) v = v.trim();
          if (caseInsensitive && v) v = v.toLowerCase();
          tupleScratch[i] = v;
        }
      };

      for (let m = 0; m < nonPhysIdxs.length; m++) {
        const localIdx = nonPhysIdxs[m];
        const rid = viewRowIds[localIdx];
        readNonPhysTuple(rid);
        hashTupleLocal(tupleScratch, fpFlat, localIdx * 4);
        localKeyMap.set(rid, buildCanonicalLocal(tupleScratch));
      }

      let physOverridesByRow = null;
      const workerDesc = this._source ? this._source.toWorkerDescriptor() : null;
      if (hasPhysical) {
        if (workerDesc && this._pool.supported) {
          const colMapping = this._getColMapping();
          const colFormulaFlags = this._getColFormulaFlags();
          const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
          const useExplicitSubset = hasExplicitRange && physRids.length < this._totalPhysicalRows * 0.6;
          let subsetArr = null;
          if (useExplicitSubset) {
            physRids.sort((a, b) => a - b);
            subsetArr = Uint32Array.from(physRids);
          } else if (this._filteredRowIds !== null) {
            subsetArr = this._filteredRowIds;
          }
          const useSubset = subsetArr !== null;
          const totalTarget = useSubset ? subsetArr.length : this._totalPhysicalRows;

          // Build rowId -> localIdx (0 .. scanCount - 1) lookup for active physical rows in scope
          let physRidToIdx = null;
          let physRidToIdxArr = null;
          if (!useSubset && this._totalPhysicalRows <= scanCount * 2 + 4096) {
            physRidToIdxArr = new Int32Array(this._totalPhysicalRows);
            physRidToIdxArr.fill(-1);
            for (let idx = 0; idx < scanCount; idx++) {
              const rid = viewRowIds[idx];
              if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && rid < this._totalPhysicalRows) {
                physRidToIdxArr[rid] = idx;
              }
            }
          } else {
            physRidToIdx = new Map();
            for (let idx = 0; idx < scanCount; idx++) {
              const rid = viewRowIds[idx];
              if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
                physRidToIdx.set(rid, idx);
              }
            }
          }

          const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(totalTarget / Math.max(1, this._pageSize * 4))));
          const buildHashJobs = (preMap, physByRow, allowRaw) => {
            const jobs = [];
            for (let i = 0; i < partCount; i++) {
              const s = Math.floor((i * totalTarget) / partCount);
              const e = Math.floor(((i + 1) * totalTarget) / partCount);
              if (s >= e) continue;
              if (useSubset) {
                const subset = subsetArr.slice(s, e);
                const minRow = subset[0];
                const maxRow = subset[subset.length - 1] + 1;
                const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
                const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(minRow, maxRow, subset, preMap, physByRow);
                jobs.push({
                  msg: {
                    type: 'hashRowsForDedupe',
                    source: workerDesc,
                    pageOffsets,
                    basePageIdx,
                    pageSize: this._pageSize,
                    totalPhysicalRows: this._totalPhysicalRows,
                    rowIdsInput: subset,
                    delimByte: this._delimByte,
                    colMapping,
                    colFormulaFlags,
                    colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                    keyCols: cols,
                    caseInsensitive,
                    trimWhitespace,
                    deletedRows,
                    cellOverrides,
                    clearedColBitmaps,
                    physFormulaColOps: workerPhysFormulaColOps,
                    allowRawFormulas: allowRaw,
                  },
                  transfer: [subset.buffer],
                });
              } else {
                const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
                const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
                jobs.push({
                  msg: {
                    type: 'hashRowsForDedupe',
                    source: workerDesc,
                    pageOffsets,
                    basePageIdx,
                    pageSize: this._pageSize,
                    totalPhysicalRows: this._totalPhysicalRows,
                    startRow: s,
                    endRow: e,
                    delimByte: this._delimByte,
                    colMapping,
                    colFormulaFlags,
                    colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                    keyCols: cols,
                    caseInsensitive,
                    trimWhitespace,
                    deletedRows,
                    cellOverrides,
                    clearedColBitmaps,
                    physFormulaColOps: workerPhysFormulaColOps,
                    allowRawFormulas: allowRaw,
                  },
                });
              }
            }
            return jobs;
          };

          const runFallbackPhysHash = async (ridMap) => {
            const totalPages = this._indexedPageCount;
            const fbMap = ridMap || new Map();
            if (!ridMap) {
              for (let idx = 0; idx < scanCount; idx++) {
                const rid = viewRowIds[idx];
                if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) fbMap.set(rid, idx);
              }
            }
            for (let pStart = 0; pStart < totalPages; pStart += 32) {
              const pageSet = new Set();
              for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) pageSet.add(p);
              const tMap = await this._loadTempPagesMap(pageSet, false);
              if (isStale()) return false;
              if (formulaColsSet.size > 0) {
                const batchFormulas = [];
                for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
                  const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
                  if (!rows) continue;
                  const baseRid = p * this._pageSize;
                  for (let r = 0; r < rows.length; r++) {
                    const rid = baseRid + r;
                    if (!fbMap.has(rid)) continue;
                    const re = this._cellEdits.get(rid);
                    for (let i = 0; i < kLen; i++) {
                      const lc = cols[i];
                      if (!formulaColsSet.has(lc)) continue;
                      const cd = this._columns[lc];
                      if (!cd || (re && re.has(cd.id)) || this._isPhysCellClearedByBitmap(rid, cd.id)) continue;
                      const raw = this._evalPhysicalColValue(cd, rid, rows[r]);
                      if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
                        const fk = `${rid}:${lc}`;
                        if (!preEvalFormulas || !preEvalFormulas.has(fk)) {
                          batchFormulas.push([rid, lc, raw]);
                        }
                      }
                    }
                  }
                }
                if (batchFormulas.length > 0) {
                  preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
                    batchFormulas,
                    preEvalFormulas || new Map(),
                    formulaTempPages,
                    () => !isStale()
                  );
                  if (!preEvalFormulas || isStale()) return false;
                }
              }
              for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
                const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
                if (!rows) continue;
                const baseRid = p * this._pageSize;
                for (let r = 0; r < rows.length; r++) {
                  const rid = baseRid + r;
                  const localIdx = fbMap.get(rid);
                  if (localIdx === undefined) continue;
                  const re = this._cellEdits.get(rid);
                  for (let i = 0; i < kLen; i++) {
                    const lc = cols[i];
                    const cd = this._columns[lc];
                    let v = re && re.has(cd.id)
                      ? String(re.get(cd.id) ?? '')
                      : (this._isPhysCellClearedByBitmap(rid, cd.id) ? '' : this._evalPhysicalColValue(cd, rid, rows[r]));
                    if (preEvalFormulas && formulaColsSet.has(lc) && v.length > 1 && v.charCodeAt(0) === 61) {
                      const fk = `${rid}:${lc}`;
                      if (preEvalFormulas.has(fk)) v = String(preEvalFormulas.get(fk) ?? '');
                    }
                    if (trimWhitespace && v) v = v.trim();
                    if (caseInsensitive && v) v = v.toLowerCase();
                    tupleScratch[i] = v;
                  }
                  hashTupleLocal(tupleScratch, fpFlat, localIdx * 4);
                  if (scanCount <= 200000) {
                    localKeyMap.set(rid, buildCanonicalLocal(tupleScratch));
                  }
                }
              }
            }
            return true;
          };

          try {
            let hashResults = await this._pool.runBatch(buildHashJobs(preEvalFormulas, null, false));
            if (isStale()) return null;
            const foundPhys = this._extractWorkerPhysFormulas(hashResults);
            if (foundPhys && foundPhys.length > 0) {
              preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
                foundPhys,
                preEvalFormulas || new Map(),
                formulaTempPages,
                () => !isStale()
              );
              if (!preEvalFormulas || isStale()) return null;
              physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
              hashResults = await this._pool.runBatch(buildHashJobs(preEvalFormulas, physOverridesByRow, true));
              if (isStale()) return null;
            }

            for (let b = 0; b < hashResults.length; b++) {
              const res = hashResults[b];
              if (!res || !res.entries) continue;
              const arr = res.entries;
              const cnt = res.count | 0;
              for (let j = 0; j < cnt; j++) {
                const off = j * 5;
                const rid = arr[off];
                const localIdx = physRidToIdxArr
                  ? (rid < physRidToIdxArr.length ? physRidToIdxArr[rid] : -1)
                  : (physRidToIdx.get(rid) ?? -1);
                if (localIdx < 0) continue;
                const dstOff = localIdx * 4;
                fpFlat[dstOff] = arr[off + 1];
                fpFlat[dstOff + 1] = arr[off + 2];
                fpFlat[dstOff + 2] = arr[off + 3];
                fpFlat[dstOff + 3] = arr[off + 4];
              }
            }
          } catch (err) {
            if (isStale()) return null;
            this._pool.disable(err && err.message ? err.message : String(err));
            if (!(await runFallbackPhysHash(physRidToIdx))) return null;
          }
        } else {
          // Fallback chunked main-thread physical scan
          const totalPages = this._indexedPageCount;
          const physRidToIdx = new Map();
          for (let idx = 0; idx < scanCount; idx++) {
            const rid = viewRowIds[idx];
            if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) physRidToIdx.set(rid, idx);
          }
          for (let pStart = 0; pStart < totalPages; pStart += 32) {
            const pageSet = new Set();
            for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) pageSet.add(p);
            const tMap = await this._loadTempPagesMap(pageSet, false);
            if (isStale()) return null;
            if (formulaColsSet.size > 0) {
              const batchFormulas = [];
              for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
                const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
                if (!rows) continue;
                const baseRid = p * this._pageSize;
                for (let r = 0; r < rows.length; r++) {
                  const rid = baseRid + r;
                  if (!physRidToIdx.has(rid)) continue;
                  const re = this._cellEdits.get(rid);
                  for (let i = 0; i < kLen; i++) {
                    const lc = cols[i];
                    if (!formulaColsSet.has(lc)) continue;
                    const cd = this._columns[lc];
                    if (!cd || (re && re.has(cd.id)) || this._isPhysCellClearedByBitmap(rid, cd.id)) continue;
                    const raw = this._evalPhysicalColValue(cd, rid, rows[r]);
                    if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
                      const fk = `${rid}:${lc}`;
                      if (!preEvalFormulas || !preEvalFormulas.has(fk)) {
                        batchFormulas.push([rid, lc, raw]);
                      }
                    }
                  }
                }
              }
              if (batchFormulas.length > 0) {
                preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
                  batchFormulas,
                  preEvalFormulas || new Map(),
                  formulaTempPages,
                  () => !isStale()
                );
                if (!preEvalFormulas || isStale()) return null;
              }
            }
            for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
              const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
              if (!rows) continue;
              const baseRid = p * this._pageSize;
              for (let r = 0; r < rows.length; r++) {
                const rid = baseRid + r;
                const localIdx = physRidToIdx.get(rid);
                if (localIdx === undefined) continue;
                const re = this._cellEdits.get(rid);
                for (let i = 0; i < kLen; i++) {
                  const lc = cols[i];
                  const cd = this._columns[lc];
                  let v = re && re.has(cd.id)
                    ? String(re.get(cd.id) ?? '')
                    : (this._isPhysCellClearedByBitmap(rid, cd.id) ? '' : this._evalPhysicalColValue(cd, rid, rows[r]));
                  if (preEvalFormulas && formulaColsSet.has(lc) && v.length > 1 && v.charCodeAt(0) === 61) {
                    const fk = `${rid}:${lc}`;
                    if (preEvalFormulas.has(fk)) v = String(preEvalFormulas.get(fk) ?? '');
                  }
                  if (trimWhitespace && v) v = v.trim();
                  if (caseInsensitive && v) v = v.toLowerCase();
                  tupleScratch[i] = v;
                }
                hashTupleLocal(tupleScratch, fpFlat, localIdx * 4);
                if (scanCount <= 200000) {
                  localKeyMap.set(rid, buildCanonicalLocal(tupleScratch));
                }
              }
            }
          }
        }
      }

      // Populate exact verification strings for candidate duplicate physical rows (when scanCount > 4096)
      // after grouping 128-bit fingerprints below, keeping preEvalFormulas & physOverridesByRow available via closure
      this._lastDedupePreEval = { preEvalFormulas, physOverridesByRow, workerDesc };
    }

    const preEvalCtx = this._lastDedupePreEval || null;
    this._lastDedupePreEval = null;

    // Group 128-bit fingerprints via linear-probing open-addressing hash table in Int32Array
    let tableCap = 16;
    const minCap = Math.ceil(scanCount * 1.6);
    while (tableCap < minCap) tableCap *= 2;
    const tableMask = tableCap - 1;
    const slotFirstIdx = new Int32Array(tableCap);
    slotFirstIdx.fill(-1);
    const groupCounts = new Uint32Array(scanCount);
    const idxGroupRep = new Int32Array(scanCount);

    for (let idx = 0; idx < scanCount; idx++) {
      const base = idx * 4;
      const h1 = fpFlat[base];
      const h2 = fpFlat[base + 1];
      const h3 = fpFlat[base + 2];
      const h4 = fpFlat[base + 3];
      let slot = (h1 ^ (h2 >>> 9)) & tableMask;
      while (true) {
        const rep = slotFirstIdx[slot];
        if (rep === -1) {
          slotFirstIdx[slot] = idx;
          idxGroupRep[idx] = idx;
          groupCounts[idx] = 1;
          break;
        }
        const rBase = rep * 4;
        if (
          fpFlat[rBase] === h1 &&
          fpFlat[rBase + 1] === h2 &&
          fpFlat[rBase + 2] === h3 &&
          fpFlat[rBase + 3] === h4
        ) {
          idxGroupRep[idx] = rep;
          groupCounts[rep]++;
          break;
        }
        slot = (slot + 1) & tableMask;
      }
    }

    // Collect candidate rows whose 128-bit fingerprint occurred >= 2 times
    let candidateCount = 0;
    for (let idx = 0; idx < scanCount; idx++) {
      if (groupCounts[idxGroupRep[idx]] >= 2) candidateCount++;
    }

    if (candidateCount === 0) {
      return {
        totalScanned: scanCount,
        duplicateCount: 0,
        uniqueCount: scanCount,
        duplicateViewRows: new Uint32Array(0),
        keptCounts: null,
        r1: startVr,
        r2: endVr,
        generation: this._generation,
        viewVersion: this._viewVersion,
        editVersion: this._cellEditsVersion,
        columnsVersion: this._columnsVersion,
      };
    }

    const keepLast = keep === 'last';
    const dupVrs = [];
    const keptCountsList = [];

    // Exact character-by-character verification when candidateCount <= 200,000
    if (candidateCount <= 200000) {
      const candPhysRids = [];
      for (let idx = 0; idx < scanCount; idx++) {
        if (groupCounts[idxGroupRep[idx]] < 2) continue;
        const rid = viewRowIds[idx];
        if (!localKeyMap.has(rid) && !this._isBlankSheet && !isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
          candPhysRids.push(rid);
        }
      }

      const workerDesc = preEvalCtx ? preEvalCtx.workerDesc : (this._source ? this._source.toWorkerDescriptor() : null);
      let fetchedInWorkers = false;
      if (candPhysRids.length > 0 && workerDesc && this._pool.supported) {
        try {
          candPhysRids.sort((a, b) => a - b);
          const sortedSubset = Uint32Array.from(candPhysRids);
          const colMapping = this._getColMapping();
          const colFormulaFlags = this._getColFormulaFlags();
          const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
          const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(sortedSubset.length / 4096)));
          const fetchJobs = [];
          for (let i = 0; i < partCount; i++) {
            const s = Math.floor((i * sortedSubset.length) / partCount);
            const e = Math.floor(((i + 1) * sortedSubset.length) / partCount);
            if (s >= e) continue;
            const sub = sortedSubset.slice(s, e);
            const minRow = sub[0];
            const maxRow = sub[sub.length - 1] + 1;
            const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
            const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(
              minRow,
              maxRow,
              sub,
              preEvalCtx ? preEvalCtx.preEvalFormulas : null,
              preEvalCtx ? preEvalCtx.physOverridesByRow : null
            );
            fetchJobs.push({
              msg: {
                type: 'fetchRowTupleKeys',
                source: workerDesc,
                pageOffsets,
                basePageIdx,
                pageSize: this._pageSize,
                totalPhysicalRows: this._totalPhysicalRows,
                rowIdsInput: sub,
                delimByte: this._delimByte,
                colMapping,
                colFormulaFlags,
                colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                keyCols: cols,
                caseInsensitive,
                trimWhitespace,
                deletedRows,
                cellOverrides,
                clearedColBitmaps,
                physFormulaColOps: workerPhysFormulaColOps,
              },
              transfer: [sub.buffer],
            });
          }
          const keyBatches = await this._pool.runBatch(fetchJobs);
          if (isStale()) return null;
          for (let b = 0; b < keyBatches.length; b++) {
            const kb = keyBatches[b];
            if (!kb || !kb.rowIds || !kb.keys) continue;
            for (let j = 0; j < kb.rowIds.length; j++) {
              localKeyMap.set(kb.rowIds[j], kb.keys[j]);
            }
          }
          fetchedInWorkers = true;
        } catch (err) {
          if (isStale()) return null;
          this._pool.disable(err && err.message ? err.message : String(err));
        }
      }
      if (candPhysRids.length > 0 && !fetchedInWorkers) {
        const pageSet = new Set();
        for (let i = 0; i < candPhysRids.length; i++) pageSet.add(Math.floor(candPhysRids[i] / this._pageSize));
        const tMap = await this._loadTempPagesMap(pageSet, false);
        if (isStale()) return null;
        const preF = preEvalCtx ? preEvalCtx.preEvalFormulas : null;
        for (let i = 0; i < candPhysRids.length; i++) {
          const rid = candPhysRids[i];
          const p = Math.floor(rid / this._pageSize);
          const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
          const localR = rid - p * this._pageSize;
          const physRow = rows && localR >= 0 && localR < rows.length ? rows[localR] : null;
          const re = this._cellEdits.get(rid);
          for (let k = 0; k < kLen; k++) {
            const lc = cols[k];
            const cd = this._columns[lc];
            let v = re && re.has(cd.id)
              ? String(re.get(cd.id) ?? '')
              : (this._isPhysCellClearedByBitmap(rid, cd.id) ? '' : (physRow ? this._evalPhysicalColValue(cd, rid, physRow) : ''));
            if (preF && formulaColsSet.has(lc) && v.length > 1 && v.charCodeAt(0) === 61) {
              const fk = `${rid}:${lc}`;
              if (preF.has(fk)) v = String(preF.get(fk) ?? '');
            }
            if (trimWhitespace && v) v = v.trim();
            if (caseInsensitive && v) v = v.toLowerCase();
            tupleScratch[k] = v;
          }
          localKeyMap.set(rid, buildCanonicalLocal(tupleScratch));
        }
      }

      const exactCounts = new Map();
      for (let idx = 0; idx < scanCount; idx++) {
        const rep = idxGroupRep[idx];
        if (groupCounts[rep] < 2) continue;
        const key = localKeyMap.get(viewRowIds[idx]) ?? (`#fp:${rep}`);
        exactCounts.set(key, (exactCounts.get(key) || 0) + 1);
      }

      const seenExact = new Set();
      if (!keepLast) {
        for (let idx = 0; idx < scanCount; idx++) {
          const rep = idxGroupRep[idx];
          if (groupCounts[rep] < 2) {
            keptCountsList.push(1);
            continue;
          }
          const key = localKeyMap.get(viewRowIds[idx]) ?? (`#fp:${rep}`);
          if (seenExact.has(key)) {
            dupVrs.push(startVr + idx);
          } else {
            seenExact.add(key);
            keptCountsList.push(exactCounts.get(key) || 1);
          }
        }
      } else {
        for (let idx = scanCount - 1; idx >= 0; idx--) {
          const rep = idxGroupRep[idx];
          if (groupCounts[rep] < 2) {
            keptCountsList.push(1);
            continue;
          }
          const key = localKeyMap.get(viewRowIds[idx]) ?? (`#fp:${rep}`);
          if (seenExact.has(key)) {
            dupVrs.push(startVr + idx);
          } else {
            seenExact.add(key);
            keptCountsList.push(exactCounts.get(key) || 1);
          }
        }
        dupVrs.reverse();
        keptCountsList.reverse();
      }
    } else {
      // Multi-million-row high-duplicate path: 128-bit fingerprint group deduplication in O(1) extra RAM
      const seenRep = new Uint8Array(scanCount);
      if (!keepLast) {
        for (let idx = 0; idx < scanCount; idx++) {
          const rep = idxGroupRep[idx];
          if (groupCounts[rep] < 2) {
            keptCountsList.push(1);
            continue;
          }
          if (seenRep[rep]) {
            dupVrs.push(startVr + idx);
          } else {
            seenRep[rep] = 1;
            keptCountsList.push(groupCounts[rep]);
          }
        }
      } else {
        for (let idx = scanCount - 1; idx >= 0; idx--) {
          const rep = idxGroupRep[idx];
          if (groupCounts[rep] < 2) {
            keptCountsList.push(1);
            continue;
          }
          if (seenRep[rep]) {
            dupVrs.push(startVr + idx);
          } else {
            seenRep[rep] = 1;
            keptCountsList.push(groupCounts[rep]);
          }
        }
        dupVrs.reverse();
        keptCountsList.reverse();
      }
    }

    const duplicateViewRows = Uint32Array.from(dupVrs);
    const keptCounts = Uint32Array.from(keptCountsList);
    return {
      totalScanned: scanCount,
      duplicateCount: duplicateViewRows.length,
      uniqueCount: scanCount - duplicateViewRows.length,
      duplicateViewRows,
      keptCounts,
      r1: startVr,
      r2: endVr,
      generation: this._generation,
      viewVersion: this._viewVersion,
      editVersion: this._cellEditsVersion,
      columnsVersion: this._columnsVersion,
    };
  }

  async removeDuplicateRows(opts = {}) {
    const wantCountCol = Boolean(opts.outputCountCol);
    const countHeader = flattenCellLineBreaks(String(opts.countHeader ?? 'Count')).trim() || 'Count';
    const hasExplicitRange = Number.isInteger(opts.r1) && Number.isInteger(opts.r2);
    const totalViewRows = this.getRowCount();
    const expectedR1 = hasExplicitRange
      ? Math.max(0, Math.min(opts.r1 | 0, opts.r2 | 0))
      : 0;
    const expectedR2 = hasExplicitRange
      ? (totalViewRows > 0 ? Math.min(totalViewRows - 1, Math.max(opts.r1 | 0, opts.r2 | 0)) : -1)
      : (this.getDataRowCount() - 1);

    let res = opts.precomputedResult || null;
    if (
      !res ||
      res.generation !== this._generation ||
      res.viewVersion !== this._viewVersion ||
      res.editVersion !== this._cellEditsVersion ||
      res.columnsVersion !== this._columnsVersion ||
      res.r1 !== expectedR1 ||
      res.r2 !== expectedR2 ||
      (wantCountCol && res.duplicateCount > 0 && !res.keptCounts)
    ) {
      res = await this.scanDuplicateRows(opts);
    }
    if (!res) return null;
    const hasDuplicates = res.duplicateCount > 0 && res.duplicateViewRows && res.duplicateViewRows.length > 0;
    if (wantCountCol && res.totalScanned > 0) {
      let precheckInsertAt;
      if (opts.compactRange) {
        const colCountNow = this.getColCount();
        const sc2Pre = colCountNow > 0
          ? Math.min(colCountNow - 1, Math.max(opts.compactRange.c1 | 0, opts.compactRange.c2 | 0))
          : 0;
        precheckInsertAt = sc2Pre + 1;
      } else {
        const keyList = Array.isArray(opts.keyCols) && opts.keyCols.length > 0 ? opts.keyCols : [0];
        const maxKeyCol = Math.max(0, ...keyList);
        precheckInsertAt = Math.max(this.getDataColCount(), maxKeyCol + 1);
      }
      if (precheckInsertAt >= MAX_GRID_COLS || !this._canInsertColumnAt(precheckInsertAt)) {
        this._emitLimitWarning(
          'max-columns',
          `Column limit reached (${MAX_GRID_COLS.toLocaleString()} columns, A..XFD). Cannot add occurrence count column.`
        );
        return {
          removedCount: 0,
          remainingCount: res.totalScanned,
          totalScanned: res.totalScanned,
          scopedRange: Boolean(opts.compactRange),
          countCol: -1,
          colLimitReached: true,
          r1: res.r1,
          r2: res.r2,
        };
      }
    }
    if (!hasDuplicates && (!wantCountCol || res.totalScanned <= 0)) {
      return {
        removedCount: 0,
        remainingCount: res.uniqueCount,
        totalScanned: res.totalScanned,
        scopedRange: Boolean(opts.compactRange),
        countCol: -1,
        r1: res.r1,
        r2: res.r2,
      };
    }

    const firstRemovedViewRow = hasDuplicates ? (res.duplicateViewRows[0] ?? -1) : -1;
    const undoBaseRev = wantCountCol ? this._nextRev : -1;
    const prevRevBefore = this._currentRev;
    if (undoBaseRev > 0) {
      this._compoundUndoGuardRev = undoBaseRev;
    }

    const insertAndPopulateCountCol = async (insertAtCol, startRow, uniqueCount, colHeaderName, customLabel) => {
      const clampedAt = Math.max(0, Math.min(this._columns.length, insertAtCol | 0));
      if (this.insertColumn(clampedAt, colHeaderName) === false) return -1;
      const cd = this._columns[clampedAt];
      if (cd) {
        cd.type = 'number';
        cd.autoType = 'number';
        cd.isTrailing = false;
      }
      const lastUndo = this._undoStack[this._undoStack.length - 1];
      if (lastUndo && lastUndo.type === 'insertColumn' && lastUndo.colDef) {
        lastUndo.colDef.type = 'number';
        lastUndo.colDef.autoType = 'number';
        lastUndo.colDef.isTrailing = false;
      }
      if (uniqueCount > 0) {
        const countMatrix = new Array(uniqueCount);
        const kc = res.keptCounts;
        for (let k = 0; k < uniqueCount; k++) {
          countMatrix[k] = [String(kc ? (kc[k] ?? 1) : 1)];
        }
        await this.pasteMatrix(startRow, clampedAt, countMatrix, {
          rowLimit: uniqueCount,
          label: customLabel,
        });
      }
      return clampedAt;
    };

    const finalizeCompoundUndo = (label, uniqueCount, removedCount) => {
      if (!wantCountCol || undoBaseRev < 0) return;
      if (this._compoundUndoGuardRev === undoBaseRev) this._compoundUndoGuardRev = 0;
      const subEntries = this._spliceUndoSince(undoBaseRev);
      if (subEntries.length === 1) {
        this._undoStack.push(subEntries[0]);
      } else if (subEntries.length > 1) {
        this._currentRev = prevRevBefore;
        this._pushUndo({
          type: 'compound',
          label,
          summary: `${uniqueCount.toLocaleString()} unique + count`,
          changeCount: Math.max(1, removedCount + uniqueCount),
          subEntries,
        });
      }
    };

    try {
    // In-place scoped rectangular compaction (`opts.compactRange = { r1, c1, r2, c2 }`):
    // Compacts surviving unique sub-rows upward inside `[r1..r2, c1..c2]`, translates shifted relative formulas
    // inside `[c1..c2]`, clears vacated bottom slots in `[c1..c2]` to `""`, and leaves every cell outside
    // `[r1..r2, c1..c2]` completely untouched (inserting an adjacent new Count column at `sc2 + 1` when requested)!
    if (opts.compactRange) {
      const startGen = this._generation;
      const startColEpoch = this._colMutationEpoch;
      const colCount = this.getColCount();
      const sr1 = res.r1;
      const sr2 = res.r2;
      const sc1 = Math.max(0, Math.min(opts.compactRange.c1 | 0, opts.compactRange.c2 | 0));
      const sc2 = Math.min(colCount - 1, Math.max(opts.compactRange.c1 | 0, opts.compactRange.c2 | 0));
      if (sr1 > sr2 || sc1 > sc2 || colCount <= 0) {
        return {
          removedCount: 0,
          remainingCount: res.uniqueCount,
          totalScanned: res.totalScanned,
          scopedRange: true,
          countCol: -1,
          r1: sr1,
          r2: sr2,
          c1: sc1,
          c2: sc2,
        };
      }

      const dupVrs = res.duplicateViewRows || new Uint32Array(0);
      const totalSpan = sr2 - sr1 + 1;
      const uniqueCount = Math.max(0, totalSpan - dupVrs.length);
      const customLabel = opts.customLabel || (wantCountCol ? 'Unique rows + count' : 'Unique rows');

      if (dupVrs.length > 0 && firstRemovedViewRow >= 0) {
        const keptVrs = new Uint32Array(uniqueCount);
        let di = 0;
        let ki = 0;
        for (let vr = sr1; vr <= sr2; vr++) {
          if (di < dupVrs.length && dupVrs[di] === vr) {
            di++;
          } else {
            keptVrs[ki++] = vr;
          }
        }

        const mutStartVr = firstRemovedViewRow;
        const mutRowSpan = sr2 - mutStartVr + 1;
        const width = sc2 - sc1 + 1;
        const keptStartIdx = mutStartVr - sr1;
        const keptCountInMut = Math.max(0, uniqueCount - keptStartIdx);
        const matrix = new Array(mutRowSpan);
        const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
        const formulaColsMask = new Uint8Array(width);
        for (let dc = 0; dc < width; dc++) {
          const colIdx = sc1 + dc;
          formulaColsMask[dc] = (
            this.isColumnFormulaEnabled(colIdx) ||
            this._canAutoPromoteColToFormulaNumber(this._columns[colIdx])
          ) ? 1 : 0;
        }

        const extractShiftedRow = (k, tempPages) => {
          const dstVr = mutStartVr + k;
          const srcVr = keptVrs[keptStartIdx + k];
          const rowOut = new Array(width);
          for (let dc = 0; dc < width; dc++) {
            const colIdx = sc1 + dc;
            let val = String(
              (useCanonicalEval && formulaColsMask[dc]
                ? this._getCanonicalRawFormulaForViewRow(srcVr, colIdx, tempPages)
                : this._getRawCellWithTempPages(srcVr, colIdx, tempPages, false)) ?? ''
            );
            if (formulaColsMask[dc] && srcVr !== dstVr && val.length > 1 && val.charCodeAt(0) === 61) {
              val = this._translateCanonicalFormulaForViewMove(val, srcVr, dstVr);
            }
            rowOut[dc] = val;
          }
          matrix[k] = rowOut;
        };

        const uncachedByPage = new Map();
        const emptyTemp = new Map();
        for (let k = 0; k < keptCountInMut; k++) {
          const srcVr = keptVrs[keptStartIdx + k];
          const rid = this._getRowIdForViewRow(srcVr);
          if (rid >= 0 && !isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
            const p = Math.floor(rid / this._pageSize);
            if (p < this._indexedPageCount) {
              let list = uncachedByPage.get(p);
              if (!list) {
                list = [];
                uncachedByPage.set(p, list);
              }
              list.push(k);
              continue;
            }
          }
          extractShiftedRow(k, emptyTemp);
        }

        if (uncachedByPage.size > 0) {
          const sortedPages = Array.from(uncachedByPage.keys()).sort((a, b) => a - b);
          for (let i = 0; i < sortedPages.length; i += 32) {
            const winSet = new Set();
            for (let j = i; j < Math.min(sortedPages.length, i + 32); j++) winSet.add(sortedPages[j]);
            const tMap = await this._loadTempPagesMap(winSet, false);
            if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) return null;
            for (let j = i; j < Math.min(sortedPages.length, i + 32); j++) {
              const ks = uncachedByPage.get(sortedPages[j]);
              for (let m = 0; m < ks.length; m++) {
                extractShiftedRow(ks[m], tMap);
              }
            }
          }
        }

        const emptyRow = new Array(width).fill('');
        for (let k = keptCountInMut; k < mutRowSpan; k++) {
          matrix[k] = emptyRow;
        }

        await this.pasteMatrix(mutStartVr, sc1, matrix, { label: customLabel, canonicalFormulas: true });
      }

      let countCol = -1;
      if (wantCountCol) {
        const insertAtCol = Math.min(this._columns.length, sc2 + 1);
        const colHdr = (this.hasHeader() && Boolean(opts.wholeCols)) ? countHeader : '';
        countCol = await insertAndPopulateCountCol(insertAtCol, sr1, uniqueCount, colHdr, customLabel);
        finalizeCompoundUndo(customLabel, uniqueCount, dupVrs.length);
      }

      return {
        removedCount: dupVrs.length,
        remainingCount: uniqueCount,
        totalScanned: res.totalScanned,
        firstRemovedViewRow,
        scopedRange: true,
        countCol,
        r1: sr1,
        r2: sr2,
        c1: sc1,
        c2: sc2,
      };
    }

    const customLabel = opts.customLabel || (wantCountCol ? 'Unique rows + count' : 'Unique rows');
    const removedCount = hasDuplicates
      ? this.deleteViewRows(res.duplicateViewRows, { customLabel })
      : 0;
    const remainingCount = Math.max(0, res.totalScanned - removedCount);
    let countCol = -1;
    if (wantCountCol) {
      const keyList = Array.isArray(opts.keyCols) && opts.keyCols.length > 0 ? opts.keyCols : [0];
      const maxKeyCol = Math.max(0, ...keyList);
      const insertAtCol = Math.min(this._columns.length, Math.max(this.getDataColCount(), maxKeyCol + 1));
      const colHdr = this.hasHeader() ? countHeader : '';
      countCol = await insertAndPopulateCountCol(insertAtCol, res.r1, remainingCount, colHdr, customLabel);
      finalizeCompoundUndo(customLabel, remainingCount, removedCount);
    }

    return {
      removedCount,
      remainingCount,
      totalScanned: res.totalScanned,
      firstRemovedViewRow,
      scopedRange: false,
      countCol,
      r1: res.r1,
      r2: res.r2,
    };
    } finally {
      if (undoBaseRev > 0 && this._compoundUndoGuardRev === undoBaseRev) {
        this._compoundUndoGuardRev = 0;
      }
    }
  }

  _reconcileViewAfterRemovedFilter() {
    if (!this._isFilterActive()) {
      this._filterOpSeq++;
      if (this._sortSpecs.length === 0) {
        this._sortOpSeq++;
      }
      const savedUnfiltered = this._unfilteredViewMap;
      this._unfilteredViewMap = null;
      this._filteredRowIds = null;
      this._insertedMatchingIds = [];
      this._tailMatchingIds = [];
      if (this._sortSpecs.length > 0) {
        void this._executeSort().then((applied) => {
          if (applied !== false) {
            this._viewVersion++;
            this._onInvalidate();
          }
        });
      } else if (this._unsortedViewMap !== null || this._unsortedTailOffsetBase > 0) {
        const savedTailBase = this._unsortedTailOffsetBase;
        const restored = this._rebuildUnsortedViewMap(this._unsortedViewMap, savedTailBase);
        this._unsortedViewMap = null;
        this._unsortedTailOffsetBase = 0;
        this._tailOffsetBase = savedTailBase;
        this._viewMap = restored;
        this._maybeReleaseIdentityViewMap();
      } else if (savedUnfiltered !== null) {
        const list = [];
        const seen = new Set();
        for (let i = 0; i < savedUnfiltered.length; i++) {
          const rid = savedUnfiltered[i];
          if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
          if (isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
          list.push(rid);
          seen.add(rid);
        }
        for (const rid of this._insertedRows) {
          if (!seen.has(rid)) list.push(rid);
        }
        this._viewMap = Uint32Array.from(list);
        this._maybeReleaseIdentityViewMap();
      } else if (this._isBlankSheet) {
        const { maxEditedTailOffset } = this._getTailUsedBounds();
        if (this._insertedRows.size > 0 && this._viewMap !== null) {
          if (this._viewMap.length === 0 && maxEditedTailOffset >= 0) {
            this._tailOffsetBase = 0;
            this._viewMap = null;
          }
        } else {
          this._tailOffsetBase = 0;
          this._viewMap = null;
        }
      } else if (this._insertedRows.size > 0 || this._deletedPhysicalRows.size > 0) {
        if (this._viewMap !== null && this._insertedRows.size > 0) {
          const physList = [];
          for (let r = 0; r < this._totalPhysicalRows; r++) {
            if (!this._deletedPhysicalRows.has(r)) physList.push(r);
          }
          const insEntries = [];
          for (let i = 0; i < this._viewMap.length; i++) {
            const rid = this._viewMap[i];
            if (this._insertedRows.has(rid)) insEntries.push({ rid, idx: i });
          }
          for (let k = 0; k < insEntries.length; k++) {
            const pos = Math.min(physList.length, insEntries[k].idx);
            physList.splice(pos, 0, insEntries[k].rid);
          }
          this._viewMap = Uint32Array.from(physList);
        } else {
          this._tailOffsetBase = 0;
          const list = [];
          for (let r = 0; r < this._totalPhysicalRows; r++) {
            if (!this._deletedPhysicalRows.has(r)) list.push(r);
          }
          this._viewMap = Uint32Array.from(list);
        }
        this._maybeReleaseIdentityViewMap();
      } else {
        this._tailOffsetBase = 0;
        this._viewMap = null;
      }
    } else {
      void this.applyFilters();
    }
  }

  _shiftColIndicesInState(atCol, delta) {
    // Keep sortSpecs and filterMap column indices consistent after column insert/delete.
    const nextSort = [];
    for (const s of this._sortSpecs) {
      if (delta === -1 && s.col === atCol) continue;
      nextSort.push({ ...s, col: s.col >= atCol ? s.col + delta : s.col });
    }
    this._sortSpecs = nextSort;

    const nextFilters = new Map();
    for (const [c, spec] of this._filterMap.entries()) {
      if (delta === -1 && c === atCol) continue;
      nextFilters.set(c >= atCol ? c + delta : c, spec);
    }
    this._filterMap = nextFilters;
  }

  _shiftColIndicesOnRangeDelete(atCol, count) {
    const endExcl = atCol + count;
    const nextSort = [];
    for (const s of this._sortSpecs) {
      if (s.col >= atCol && s.col < endExcl) continue;
      nextSort.push({ ...s, col: s.col >= endExcl ? s.col - count : s.col });
    }
    this._sortSpecs = nextSort;

    const nextFilters = new Map();
    for (const [c, spec] of this._filterMap.entries()) {
      if (c >= atCol && c < endExcl) continue;
      nextFilters.set(c >= endExcl ? c - count : c, spec);
    }
    this._filterMap = nextFilters;
  }

  canUndo() {
    return this._undoStack.length > 0;
  }

  canRedo() {
    return this._redoStack.length > 0;
  }

  getUndoCount() {
    return this._undoStack.length;
  }

  getRedoCount() {
    return this._redoStack.length;
  }

  getMaxUndoSteps() {
    return MAX_UNDO_STACK;
  }

  _describeHistoryEntry(entry) {
    if (!entry) return { label: 'Edit', summary: '', changeCount: 0 };
    switch (entry.type) {
      case 'cells': {
        const changes = entry.changes || [];
        if (changes.length === 1) {
          const ch = changes[0];
          const target = `${colIdxToLetters(ch.col ?? 0)}${(ch.viewRow ?? 0) + 1}`;
          return {
            label: entry.label || 'Edit cell',
            summary: target,
            changeCount: 1
          };
        }
        return {
          label: entry.label || 'Edit cells',
          summary: `${changes.length} cells`,
          changeCount: changes.length
        };
      }
      case 'pasteBlock': {
        const cnt = entry.appliedSlots ? entry.appliedSlots.length : 0;
        return {
          label: entry.label || 'Paste',
          summary: `${cnt.toLocaleString()} cells`,
          changeCount: cnt
        };
      }
      case 'clearColBitmap':
        return {
          label: entry.label || 'Delete column values',
          summary: `${entry.totalCleared || 0} cells`,
          changeCount: entry.totalCleared || 0
        };
      case 'insertRow':
        return {
          label: 'Insert row',
          summary: `Row ${(entry.atViewRow ?? 0) + 1}`,
          changeCount: 1
        };
      case 'deleteRows': {
        const baseIds = new Set((entry.entries || []).map((e) => e.rowId));
        if (entry.tailCleared) {
          for (let i = 0; i < entry.tailCleared.length; i++) {
            baseIds.add(entry.tailCleared[i].rowId);
          }
        }
        const shiftedTailCount = entry.tailShift && entry.tailShift.count > 0 ? (entry.tailShift.count | 0) : 0;
        const entryBaseCount = Array.isArray(entry.entries) ? entry.entries.length : 0;
        const n = Math.max(baseIds.size, entryBaseCount + shiftedTailCount);
        return {
          label: entry.customLabel || 'Delete rows',
          summary: `${n} row${n === 1 ? '' : 's'}`,
          changeCount: n
        };
      }
      case 'insertColumn':
        return {
          label: 'Insert column',
          summary: `Col ${colIdxToLetters(entry.atCol ?? 0)}`,
          changeCount: 1
        };
      case 'deleteColumn':
        return {
          label: 'Delete column',
          summary: entry.colDef?.name ? `"${entry.colDef.name}"` : `Col ${colIdxToLetters(entry.atCol ?? 0)}`,
          changeCount: 1
        };
      case 'deleteColumns': {
        const items = entry.items || [];
        const n = items.length;
        const at = entry.atCol ?? 0;
        if (n <= 1) {
          const cd = items[0]?.colDef;
          return {
            label: 'Delete column',
            summary: cd?.name ? `"${cd.name}"` : `Col ${colIdxToLetters(at)}`,
            changeCount: 1,
          };
        }
        return {
          label: 'Delete columns',
          summary: `Cols ${colIdxToLetters(at)}–${colIdxToLetters(at + n - 1)} (${n})`,
          changeCount: n,
        };
      }
      case 'renameColumn':
        return {
          label: 'Rename column',
          summary: `"${entry.prevName || '(untitled)'}" → "${entry.nextName || '(untitled)'}"`,
          changeCount: 1
        };
      case 'moveColumns': {
        const cnt = entry.count || 1;
        const fromStr = cnt <= 1
          ? colIdxToLetters(entry.fromCol ?? 0)
          : `${colIdxToLetters(entry.fromCol ?? 0)}–${colIdxToLetters((entry.fromCol ?? 0) + cnt - 1)}`;
        const toStr = cnt <= 1
          ? colIdxToLetters(entry.toCol ?? 0)
          : `${colIdxToLetters(entry.toCol ?? 0)}–${colIdxToLetters((entry.toCol ?? 0) + cnt - 1)}`;
        return {
          label: cnt <= 1 ? 'Move column' : 'Move columns',
          summary: `Col ${fromStr} → ${toStr}`,
          changeCount: cnt,
        };
      }
      case 'moveRows': {
        const cnt = entry.count || 1;
        const fromStr = cnt <= 1
          ? `${(entry.fromRow ?? 0) + 1}`
          : `${(entry.fromRow ?? 0) + 1}–${(entry.fromRow ?? 0) + cnt}`;
        const toStr = cnt <= 1
          ? `${(entry.toRow ?? 0) + 1}`
          : `${(entry.toRow ?? 0) + 1}–${(entry.toRow ?? 0) + cnt}`;
        return {
          label: cnt <= 1 ? 'Move row' : 'Move rows',
          summary: `Row ${fromStr} → ${toStr}`,
          changeCount: cnt,
        };
      }
      case 'copyColumns': {
        const cnt = entry.count || 1;
        const dstStr = cnt <= 1
          ? colIdxToLetters(entry.atCol ?? 0)
          : `${colIdxToLetters(entry.atCol ?? 0)}–${colIdxToLetters((entry.atCol ?? 0) + cnt - 1)}`;
        return {
          label: cnt <= 1 ? 'Paste column' : 'Paste columns',
          summary: `Col ${dstStr}`,
          changeCount: cnt,
        };
      }
      case 'concatColumns': {
        const sr = entry.scopedRange;
        const srcStr = sr
          ? `${colIdxToLetters(entry.c1 ?? 0)}${sr.r1 + 1}:${colIdxToLetters(entry.c2 ?? 0)}${sr.r2 + 1}`
          : `${colIdxToLetters(entry.c1 ?? 0)}–${colIdxToLetters(entry.c2 ?? 0)}`;
        const dstLetter = colIdxToLetters(entry.atCol ?? 0);
        const hdr = entry.newColDef?.name ? ` "${entry.newColDef.name}"` : '';
        return {
          label: entry.mode === 'replace' ? 'Concat & replace columns' : (sr ? 'Concat range' : 'Concat columns'),
          summary: `${srcStr} → Col ${dstLetter}${hdr}`,
          changeCount: entry.mode === 'replace' ? ((entry.items?.length || 0) + 1) : Math.max(1, entry.newColEdits?.length || 1),
        };
      }
      case 'splitColumn': {
        const srcLetter = colIdxToLetters(entry.srcCol ?? 0);
        const sr = entry.scopedRange;
        const srcLabel = sr
          ? `${srcLetter}${sr.r1 + 1}:${srcLetter}${sr.r2 + 1}`
          : `Col ${srcLetter}`;
        const cnt = entry.count || (entry.newColDefs?.length || 1);
        const at = entry.atCol ?? 0;
        const dstStart = sr && sr.replaceInRange ? (entry.srcCol ?? 0) : at;
        const totalOutCols = sr && sr.replaceInRange ? (cnt + 1) : cnt;
        const dstStr = totalOutCols <= 1
          ? `Col ${colIdxToLetters(dstStart)}`
          : `Cols ${colIdxToLetters(dstStart)}–${colIdxToLetters(dstStart + totalOutCols - 1)} (${totalOutCols})`;
        const isReplace = entry.mode === 'replace' || Boolean(sr && sr.replaceInRange);
        return {
          label: isReplace
            ? (sr ? 'Split & replace range' : 'Split & replace column')
            : (sr ? 'Split range' : 'Split column'),
          summary: `${srcLabel} → ${dstStr}`,
          changeCount: isReplace ? (cnt + 1) : Math.max(1, cnt),
        };
      }
      case 'caseTransformCols': {
        const items = entry.newItems || [];
        const cnt = items.length || 1;
        const firstCol = items[0]?.colIdx ?? 0;
        const lastCol = items[items.length - 1]?.colIdx ?? firstCol;
        const colStr = cnt <= 1
          ? `Col ${colIdxToLetters(firstCol)}`
          : `Cols ${colIdxToLetters(firstCol)}–${colIdxToLetters(lastCol)} (${cnt})`;
        return {
          label: `Change case (${entry.modeLabel || entry.caseMode || 'text'})`,
          summary: colStr,
          changeCount: cnt,
        };
      }
      case 'compound':
      case 'headerRowMode':
        return {
          label: entry.label || 'Toggle header row',
          summary: entry.summary || '',
          changeCount: entry.changeCount || 1,
        };
      default:
        return { label: entry.type || 'Edit', summary: '', changeCount: 1 };
    }
  }

  getHistoryTimeline() {
    const all = [...this._undoStack, ...this._redoStack.slice().reverse()];
    const currentIndex = this._undoStack.length;
    const originTime = this._historyOriginTime || Date.now();
    const evictedCount = this._evictedUndoCount || 0;
    const baseTimestamp = evictedCount > 0 && this._evictedBaseTime ? this._evictedBaseTime : originTime;
    return {
      originTime,
      baseTimestamp,
      truncated: evictedCount > 0,
      evictedCount,
      currentIndex,
      undoCount: this._undoStack.length,
      redoCount: this._redoStack.length,
      maxSteps: MAX_UNDO_STACK,
      entries: all.map((entry, i) => ({
        index: i + 1,
        id: entry.id ?? (evictedCount + i + 1),
        timestamp: entry.timestamp || originTime,
        type: entry.type,
        ...this._describeHistoryEntry(entry),
        state: (i + 1) <= currentIndex ? 'applied' : 'undone',
        isCurrent: (i + 1) === currentIndex
      }))
    };
  }

  _buildEntryDiffColumns(colsSnapshot, colMap, extraColIds = null, maxChangedColIdx = -1, baseColCountOverride = undefined) {
    const tailMaxUsedCol = baseColCountOverride !== undefined ? 0 : this._getTailUsedBounds().maxUsedCol;
    let maxNamedIdx = -1;
    for (let i = 0; i < colsSnapshot.length; i++) {
      if (colsSnapshot[i].name && String(colsSnapshot[i].name).trim() !== '') {
        maxNamedIdx = i;
      }
    }
    const minBlankCols = this._isBlankSheet ? Math.min(colsSnapshot.length, 8) : 1;
    const baseColCount = baseColCountOverride !== undefined ? baseColCountOverride : this._baseColCount;
    const count = Math.min(
      colsSnapshot.length,
      Math.max(
        minBlankCols,
        baseColCount,
        tailMaxUsedCol + 1,
        maxNamedIdx + 1,
        maxChangedColIdx + 1
      )
    );

    const entryCols = [];
    const seenIds = new Set();
    for (let c = 0; c < count; c++) {
      const cd = colsSnapshot[c];
      seenIds.add(cd.id);
      entryCols.push({
        colIdx: c,
        colLetter: colIdxToLetters(c),
        colName: cd.name || '',
        colId: cd.id,
        origCol: cd.origCol,
        concatSpec: cd?.concatSpec || null,
        colType: cd?.type || 'string',
        isDeletedCol: false,
      });
    }

    if (extraColIds && extraColIds.size > 0) {
      for (const [colId, hintColIdx] of extraColIds.entries()) {
        if (seenIds.has(colId)) continue;
        seenIds.add(colId);
        const cd = colMap.get(colId);
        const idx = typeof hintColIdx === 'number' && hintColIdx >= 0 ? hintColIdx : entryCols.length;
        entryCols.push({
          colIdx: idx,
          colLetter: `${colIdxToLetters(idx)} (del)`,
          colName: cd && cd.name ? `${cd.name} (deleted)` : 'Deleted col',
          colId,
          origCol: cd ? cd.origCol : -1,
          concatSpec: cd?.concatSpec || null,
          colType: cd?.type || 'string',
          isDeletedCol: true,
        });
      }
    }

    return entryCols;
  }

  _resolveEntryDiffFields(rowId, changedColsMap, kind, entryCols, colsSnapshot, allSteps, compareEndIdx, tempPages = null, compareStartIdx = undefined, leftColIdSet = null, rightColIdSet = null) {
    const cols = Array.isArray(entryCols) && entryCols.length > 0
      ? entryCols
      : colsSnapshot.map((cd, c) => ({
          colIdx: c,
          colLetter: colIdxToLetters(c),
          colName: cd.name || '',
          colId: cd.id,
          origCol: cd.origCol,
          concatSpec: cd?.concatSpec || null,
          colType: cd?.type || 'string',
          isDeletedCol: false,
        }));

    const isPhys = !isInsertedRowId(rowId) && !isVirtualTailRowId(rowId) && (this._isIndexing || rowId < this._totalPhysicalRows);
    const physRow = isPhys ? this._peekPhysicalRowCached(rowId, tempPages) : null;
    if (isPhys && physRow === null) {
      const placeholderCells = new Array(cols.length);
      let firstChangedCol = -1;
      let prelimChanged = 0;
      for (let i = 0; i < cols.length; i++) {
        const ec = cols[i];
        const chRec = changedColsMap ? changedColsMap.get(ec.colId) : undefined;
        if (chRec) {
          const l = chRec.left === BACKING_VALUE_REF ? LOADING_SENTINEL : String(chRec.left ?? '');
          const r = chRec.right === BACKING_VALUE_REF ? LOADING_SENTINEL : String(chRec.right ?? '');
          placeholderCells[i] = { left: l, right: r, changed: true };
          if (firstChangedCol === -1) firstChangedCol = i;
          prelimChanged++;
        } else {
          placeholderCells[i] = {
            left: kind === 'insertRow' ? '' : LOADING_SENTINEL,
            right: kind === 'deleteRow' ? '' : LOADING_SENTINEL,
            changed: false,
          };
        }
      }
      return {
        pending: true,
        rowId,
        cells: placeholderCells,
        fields: [],
        changedCount: prelimChanged || (changedColsMap ? changedColsMap.size : 0),
        firstChangedCol: firstChangedCol >= 0 ? firstChangedCol : 0,
        hiddenContextCount: 0,
      };
    }

    const colDefById = new Map();
    for (let i = 0; i < cols.length; i++) {
      const ec = cols[i];
      colDefById.set(ec.colId, {
        id: ec.colId,
        origCol: ec.origCol,
        concatSpec: ec.concatSpec || null,
        type: ec.colType || 'string',
      });
    }
    const readPhysColAt = (colId, histIdx = compareEndIdx) => {
      if (!physRow) return '';
      const cd = colDefById.get(colId);
      if (!cd) return '';
      return this._evalPhysicalColValue(cd, rowId, physRow, histIdx, allSteps);
    };

    const rowEdits = this._cellEdits.get(rowId);
    const curIdx = this._undoStack.length;

    const getStepRowChanges = (e, listKey, cacheKey) => {
      const list = e[listKey];
      if (!list || list.length === 0) return null;
      if (list.length > 2048) {
        let idxMap = e[cacheKey];
        if (!idxMap) {
          idxMap = new Map();
          for (let i = 0; i < list.length; i++) {
            const ch = list[i];
            let arr = idxMap.get(ch.rowId);
            if (!arr) {
              arr = [];
              idxMap.set(ch.rowId, arr);
            }
            arr.push(ch);
          }
          Object.defineProperty(e, cacheKey, { value: idxMap, configurable: true, writable: true, enumerable: false });
        }
        return idxMap.get(rowId) || null;
      }
      let matched = null;
      for (let i = 0; i < list.length; i++) {
        if (list[i].rowId === rowId) {
          if (!matched) matched = [];
          matched.push(list[i]);
        }
      }
      return matched;
    };

    const getPrevEditForRow = (ce) => {
      const prevEdits = ce.prevEdits;
      if (!prevEdits || prevEdits.length === 0) return undefined;
      if (prevEdits.length > 64) {
        let pm = ce._prevByRowId;
        if (!pm) {
          pm = new Map();
          for (let i = 0; i < prevEdits.length; i++) {
            pm.set(prevEdits[i].rowId, prevEdits[i]);
          }
          Object.defineProperty(ce, '_prevByRowId', { value: pm, configurable: true, writable: true, enumerable: false });
        }
        return pm.get(rowId);
      }
      for (let i = 0; i < prevEdits.length; i++) {
        if (prevEdits[i].rowId === rowId) return prevEdits[i];
      }
      return undefined;
    };

    // Build full-row context values for all columns at targetHistIdx, rolling from curIdx when needed.
    const buildRowCtxAt = (targetHistIdx) => {
      const ctxMap = new Map();
      for (let i = 0; i < cols.length; i++) {
        const ec = cols[i];
        let val = '';
        if (rowEdits && rowEdits.has(ec.colId)) {
          val = String(rowEdits.get(ec.colId) ?? '');
        } else if (this._isPhysCellClearedByBitmap(rowId, ec.colId)) {
          val = '';
        } else {
          val = readPhysColAt(ec.colId, targetHistIdx);
        }
        ctxMap.set(ec.colId, val);
      }

      if (
        allSteps &&
        targetHistIdx !== undefined &&
        targetHistIdx !== curIdx
      ) {
        const stepBack = targetHistIdx < curIdx;
        if (stepBack) {
          for (let s = curIdx - 1; s >= targetHistIdx; s--) {
            this._forEachHistorySubStep(allSteps[s], true, (e) => {
              if (!e) return;
              if (e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
                for (let j = 0; j < e.colEntries.length; j++) {
                  const ce = e.colEntries[j];
                  const pe = getPrevEditForRow(ce);
                  if (pe) {
                    ctxMap.set(ce.colId, String(pe.prevVal ?? ''));
                  } else if (isBitSet(ce.deltaBits, rowId)) {
                    ctxMap.set(ce.colId, readPhysColAt(ce.colId, targetHistIdx));
                  }
                }
                return;
              }
              if (e.type === 'concatColumns' && e.newColDef && Array.isArray(e.newColEdits)) {
                for (let j = 0; j < e.newColEdits.length; j++) {
                  if (e.newColEdits[j].rowId === rowId) {
                    ctxMap.set(e.newColDef.id, '');
                    break;
                  }
                }
              } else if ((e.type === 'copyColumns' || e.type === 'splitColumn' || e.type === 'caseTransformCols') && Array.isArray(e.newEdits)) {
                for (let j = 0; j < e.newEdits.length; j++) {
                  if (e.newEdits[j].rowId === rowId) {
                    ctxMap.set(e.newEdits[j].colId, readPhysColAt(e.newEdits[j].colId, targetHistIdx));
                  }
                }
              }
              if (Array.isArray(e.formulaRewrites) && e.formulaRewrites.length > 0) {
                for (let i = e.formulaRewrites.length - 1; i >= 0; i--) {
                  const fr = e.formulaRewrites[i];
                  if (fr.rowId === rowId) {
                    ctxMap.set(fr.colId, String(fr.prevVal ?? ''));
                  }
                }
              }
              const matched = e.type === 'cells'
                ? getStepRowChanges(e, 'changes', '_byRowId')
                : (e.type === 'splitColumn' && Array.isArray(e.srcChanges))
                  ? getStepRowChanges(e, 'srcChanges', '_srcByRowId')
                  : e.type === 'pasteBlock'
                    ? this._getPasteBlockChangesForRow(e, rowId)
                    : e.type === 'deleteRows'
                      ? (Array.isArray(e.tailCellDeltas) && e.tailCellDeltas.length > 0
                          ? getStepRowChanges(e, 'tailCellDeltas', '_tailDeltaByRowId')
                          : getStepRowChanges(e, 'tailCleared', '_tailByRowId'))
                      : null;
              if (!matched) return;
              for (let i = matched.length - 1; i >= 0; i--) {
                const ch = matched[i];
                if (ch.hadPrev) {
                  ctxMap.set(ch.colId, String(ch.prev ?? ''));
                } else if (ch.prevClearedByBitmap || this._isCellClearedByBitmapAtHistoryIndex(rowId, ch.colId, s, allSteps)) {
                  ctxMap.set(ch.colId, '');
                } else {
                  ctxMap.set(ch.colId, readPhysColAt(ch.colId, targetHistIdx));
                }
              }
            });
          }
        } else {
          for (let s = curIdx; s < targetHistIdx; s++) {
            this._forEachHistorySubStep(allSteps[s], false, (e) => {
              if (!e) return;
              if (e.type === 'clearColBitmap' && Array.isArray(e.colEntries)) {
                for (let j = 0; j < e.colEntries.length; j++) {
                  const ce = e.colEntries[j];
                  if (getPrevEditForRow(ce) || isBitSet(ce.deltaBits, rowId)) {
                    ctxMap.set(ce.colId, '');
                  }
                }
                return;
              }
              if (e.type === 'concatColumns' && e.newColDef && Array.isArray(e.newColEdits)) {
                for (let j = 0; j < e.newColEdits.length; j++) {
                  if (e.newColEdits[j].rowId === rowId) {
                    ctxMap.set(e.newColDef.id, String(e.newColEdits[j].val ?? ''));
                    break;
                  }
                }
              } else if ((e.type === 'copyColumns' || e.type === 'splitColumn' || e.type === 'caseTransformCols') && Array.isArray(e.newEdits)) {
                for (let j = 0; j < e.newEdits.length; j++) {
                  if (e.newEdits[j].rowId === rowId) {
                    ctxMap.set(e.newEdits[j].colId, String(e.newEdits[j].val ?? ''));
                  }
                }
              }
              const matched = e.type === 'cells'
                ? getStepRowChanges(e, 'changes', '_byRowId')
                : (e.type === 'splitColumn' && Array.isArray(e.srcChanges))
                  ? getStepRowChanges(e, 'srcChanges', '_srcByRowId')
                  : e.type === 'pasteBlock'
                    ? this._getPasteBlockChangesForRow(e, rowId)
                    : e.type === 'deleteRows'
                      ? (Array.isArray(e.tailCellDeltas) && e.tailCellDeltas.length > 0
                          ? getStepRowChanges(e, 'tailCellDeltas', '_tailDeltaByRowId')
                          : getStepRowChanges(e, 'tailCleared', '_tailByRowId'))
                      : null;
              if (matched) {
                for (let i = 0; i < matched.length; i++) {
                  const ch = matched[i];
                  ctxMap.set(ch.colId, String(ch.next ?? ''));
                }
              }
              if (Array.isArray(e.formulaRewrites) && e.formulaRewrites.length > 0) {
                for (let i = 0; i < e.formulaRewrites.length; i++) {
                  const fr = e.formulaRewrites[i];
                  if (fr.rowId === rowId) {
                    ctxMap.set(fr.colId, String(fr.nextVal ?? ''));
                  }
                }
              }
            });
          }
        }
      }
      return ctxMap;
    };

    const cells = new Array(cols.length);
    const fields = new Array(cols.length);
    let changedCount = 0;
    let effectiveChangedCount = 0;
    let firstChangedCol = -1;
    let firstAnyChangedCol = -1;
    const leftHistIdx = compareStartIdx !== undefined ? compareStartIdx : compareEndIdx;
    const rightHistIdx = compareEndIdx;
    const rightCtxMap = buildRowCtxAt(rightHistIdx);
    const leftCtxMap = leftHistIdx === rightHistIdx ? rightCtxMap : buildRowCtxAt(leftHistIdx);

    for (let i = 0; i < cols.length; i++) {
      const ec = cols[i];
      const existsLeft = !leftColIdSet || leftColIdSet.has(ec.colId);
      const existsRight = !rightColIdSet || rightColIdSet.has(ec.colId);
      const leftCtxVal = existsLeft ? (leftCtxMap.get(ec.colId) ?? '') : '';
      const rightCtxVal = existsRight ? (rightCtxMap.get(ec.colId) ?? '') : '';
      const chRec = changedColsMap ? changedColsMap.get(ec.colId) : undefined;
      const baseValLeft = existsLeft ? readPhysColAt(ec.colId, leftHistIdx) : '';
      const baseValRight = existsRight ? readPhysColAt(ec.colId, rightHistIdx) : '';

      let leftVal = '';
      let rightVal = '';
      let isChanged = false;

      if (kind === 'deleteRow') {
        leftVal = !existsLeft
          ? ''
          : (chRec
              ? (chRec.left === BACKING_VALUE_REF ? baseValLeft : String(chRec.left ?? ''))
              : leftCtxVal);
        rightVal = '';
        isChanged = leftVal !== '' || (existsLeft && Boolean(chRec));
      } else if (kind === 'insertRow') {
        leftVal = '';
        rightVal = !existsRight
          ? ''
          : (chRec
              ? (chRec.right === BACKING_VALUE_REF ? baseValRight : String(chRec.right ?? ''))
              : rightCtxVal);
        isChanged = rightVal !== '' || (existsRight && Boolean(chRec));
      } else if (chRec) {
        leftVal = !existsLeft ? '' : (chRec.left === BACKING_VALUE_REF ? baseValLeft : String(chRec.left ?? ''));
        rightVal = !existsRight ? '' : (chRec.right === BACKING_VALUE_REF ? baseValRight : String(chRec.right ?? ''));
        isChanged = leftVal !== rightVal;
      } else {
        leftVal = leftCtxVal;
        rightVal = rightCtxVal;
        isChanged = leftVal !== rightVal;
      }

      if (isChanged) {
        changedCount++;
        if (firstAnyChangedCol === -1) firstAnyChangedCol = i;
        if ((existsLeft && existsRight) || chRec !== undefined) {
          effectiveChangedCount++;
          if (firstChangedCol === -1) firstChangedCol = i;
        }
      }
      cells[i] = { left: leftVal, right: rightVal, changed: isChanged };
      fields[i] = {
        colIdx: ec.colIdx,
        colLetter: ec.colLetter,
        colName: ec.colName || `Col ${ec.colLetter}`,
        left: leftVal,
        right: rightVal,
        changed: isChanged,
      };
    }

    if (firstChangedCol === -1 && firstAnyChangedCol >= 0) {
      firstChangedCol = firstAnyChangedCol;
    }

    if ((kind === 'insertRow' || kind === 'deleteRow') && changedCount === 0 && cells.length > 0) {
      changedCount = 1;
      firstChangedCol = 0;
    }

    const isNoOpEntry = Boolean(kind === 'entry' && (changedCount === 0 || (leftColIdSet && rightColIdSet && effectiveChangedCount === 0)));

    return {
      pending: false,
      rowId,
      cells,
      fields,
      changedCount,
      survivingChangedCount: effectiveChangedCount,
      isNoOpEntry,
      firstChangedCol: firstChangedCol >= 0 ? firstChangedCol : 0,
      hiddenContextCount: 0,
    };
  }

  _resolveDiffRow(item, colMap, colsSnapshot, allSteps = null, compareEndIdx = undefined, entryCols = null, tempPages = null, compareStartIdx = undefined, leftColIdSet = null, rightColIdSet = null) {
    if (!item) return null;
    if (item.asEntry === true) {
      const entryCompareIdx = (item.kind === 'deleteRow' || item.kind === 'insertRow') && item.baselineHistIdx !== undefined
        ? item.baselineHistIdx
        : compareEndIdx;
      const entryCompareStartIdx = (item.kind === 'deleteRow' || item.kind === 'insertRow')
        ? entryCompareIdx
        : (compareStartIdx !== undefined ? compareStartIdx : entryCompareIdx);
      const entryColsSnap = (item.kind === 'deleteRow' || item.kind === 'insertRow') && item.previewCols
        ? item.previewCols
        : colsSnapshot;
      const res = this._resolveEntryDiffFields(
        item.rowId,
        item.changedCols || null,
        item.kind,
        entryCols,
        entryColsSnap,
        allSteps,
        entryCompareIdx,
        tempPages,
        entryCompareStartIdx,
        leftColIdSet,
        rightColIdSet
      );
      return {
        target: `Row ${(item.viewRow ?? 0) + 1}`,
        rowNumber: (item.viewRow ?? 0) + 1,
        colName: '',
        kind: item.kind,
        asEntry: true,
        noOp: Boolean(!res.pending && (res.isNoOpEntry || (item.kind === 'entry' && res.changedCount === 0))),
        cells: res.cells,
        fields: res.fields,
        changedCount: res.changedCount,
        firstChangedCol: res.firstChangedCol,
        hiddenContextCount: 0,
        left: '',
        right: '',
        viewRow: item.viewRow ?? 0,
        col: res.firstChangedCol ?? 0,
        needsBacking: Boolean(res.pending),
        backingRowId: res.pending ? item.rowId : -1,
        backingSide: null,
        backingColDef: null,
        backingChangedCols: item.changedCols || null,
        backingCompareEndIdx: entryCompareIdx,
        backingCompareStartIdx: entryCompareStartIdx,
        backingAllSteps: res.pending ? allSteps : null,
        backingColsSnapshot: res.pending ? entryColsSnap : null,
        backingEntryCols: res.pending ? entryCols : null,
        backingLeftColIdSet: res.pending ? leftColIdSet : null,
        backingRightColIdSet: res.pending ? rightColIdSet : null,
      };
    }
    if (item.kind === 'cell') {
      const colDef = colMap.get(item.colId) || null;
      const resolveSide = (val, histIdx) => {
        if (val === BACKING_VALUE_REF) {
          return this._peekBackingCellValue(item.rowId, colDef, tempPages, histIdx, allSteps);
        }
        return { pending: false, value: String(val ?? '') };
      };
      const leftRes = resolveSide(item.left, item.leftHistIdx);
      const rightRes = resolveSide(item.right, item.rightHistIdx);
      const needsBacking = Boolean(leftRes.pending || rightRes.pending);
      return {
        target: `${colIdxToLetters(item.col ?? 0)}${(item.viewRow ?? 0) + 1}`,
        colName: colDef?.name || '',
        kind: 'cell',
        noOp: Boolean(!needsBacking && leftRes.value === rightRes.value),
        left: leftRes.value,
        right: rightRes.value,
        viewRow: item.viewRow ?? 0,
        col: item.col ?? 0,
        needsBacking,
        backingRowId: needsBacking ? (leftRes.pending ? leftRes.rowId : rightRes.rowId) : -1,
        backingSide: leftRes.pending ? 'left' : (rightRes.pending ? 'right' : null),
        backingColDef: colDef,
        backingHistIdx: leftRes.pending ? item.leftHistIdx : (rightRes.pending ? item.rightHistIdx : undefined),
        backingAllSteps: needsBacking ? allSteps : null,
      };
    }
    if (item.kind === 'insertRow') {
      const previewHistIdx = item.baselineHistIdx !== undefined ? item.baselineHistIdx : compareEndIdx;
      const rowPreviewCols = item.previewCols || colsSnapshot;
      const prev = this._peekDeletedRowPreview(item.rowId, rowPreviewCols, tempPages, previewHistIdx, allSteps);
      return {
        target: `Row ${(item.viewRow ?? 0) + 1}`,
        colName: '',
        kind: 'insertRow',
        left: '',
        right: prev.value,
        viewRow: item.viewRow ?? 0,
        col: 0,
        needsBacking: Boolean(prev.pending),
        backingRowId: prev.pending ? prev.rowId : -1,
        backingSide: prev.pending ? 'right' : null,
        backingColDef: null,
        backingHistIdx: prev.pending ? previewHistIdx : undefined,
        backingAllSteps: prev.pending ? allSteps : null,
        backingColsSnapshot: prev.pending ? rowPreviewCols : null,
      };
    }
    if (item.kind === 'deleteRow') {
      const previewHistIdx = item.baselineHistIdx !== undefined ? item.baselineHistIdx : compareEndIdx;
      const rowPreviewCols = item.previewCols || colsSnapshot;
      const prev = this._peekDeletedRowPreview(item.rowId, rowPreviewCols, tempPages, previewHistIdx, allSteps);
      return {
        target: `Row ${(item.viewRow ?? 0) + 1}`,
        colName: '',
        kind: 'deleteRow',
        left: prev.value,
        right: '',
        viewRow: item.viewRow ?? 0,
        col: 0,
        needsBacking: Boolean(prev.pending),
        backingRowId: prev.pending ? prev.rowId : -1,
        backingSide: prev.pending ? 'left' : null,
        backingColDef: null,
        backingHistIdx: prev.pending ? previewHistIdx : undefined,
        backingAllSteps: prev.pending ? allSteps : null,
        backingColsSnapshot: prev.pending ? rowPreviewCols : null,
      };
    }
    return {
      target: item.target,
      colName: item.colName || '',
      kind: item.kind,
      left: item.left,
      right: item.right,
      viewRow: item.viewRow ?? -1,
      col: item.col ?? 0,
      needsBacking: false,
      backingRowId: -1,
      backingSide: null,
      backingColDef: null,
    };
  }

  _matchDiffRowQuery(row, queryLower) {
    if (!queryLower) return true;
    if (row.asEntry && row.fields && row.fields.length > 0) {
      if (row.target.toLowerCase().includes(queryLower)) return true;
      for (let i = 0; i < row.fields.length; i++) {
        const f = row.fields[i];
        const fl = f.left === LOADING_SENTINEL ? '' : f.left;
        const fr = f.right === LOADING_SENTINEL ? '' : f.right;
        if (
          (f.colName && f.colName.toLowerCase().includes(queryLower)) ||
          (f.colLetter && f.colLetter.toLowerCase().includes(queryLower)) ||
          (fl && fl.toLowerCase().includes(queryLower)) ||
          (fr && fr.toLowerCase().includes(queryLower))
        ) {
          return true;
        }
      }
      return false;
    }
    const rl = row.left === LOADING_SENTINEL ? '' : (row.left || '');
    const rr = row.right === LOADING_SENTINEL ? '' : (row.right || '');
    return `${row.target} ${row.colName || ''} ${rl} ${rr}`
      .toLowerCase()
      .includes(queryLower);
  }

  clearDiffSessionCache() {
    this._diffSessionCache.clear();
  }

  createHistoryDiffSession(fromIndex, toIndex, granularity = 'cell') {
    const gran = granularity === 'entry' ? 'entry' : 'cell';
    const all = [...this._undoStack, ...this._redoStack.slice().reverse()];
    const from = Math.max(0, Math.min(all.length, fromIndex | 0));
    const to = Math.max(0, Math.min(all.length, toIndex | 0));
    const cacheKey = `${this._historyVersion}:${from}:${to}:${gran}`;

    const cached = this._diffSessionCache.get(cacheKey);
    if (cached) {
      // Promote to MRU
      this._diffSessionCache.delete(cacheKey);
      this._diffSessionCache.set(cacheKey, cached);
      return cached;
    }

    const store = this;
    const putCache = (session) => {
      this._diffSessionCache.set(cacheKey, session);
      while (this._diffSessionCache.size > MAX_DIFF_SESSION_CACHE) {
        const oldestKey = this._diffSessionCache.keys().next().value;
        this._diffSessionCache.delete(oldestKey);
      }
      return session;
    };

    const curHistIdx = this._undoStack.length;
    const getColsStateAtHistoryIndex = (targetIdx) => {
      const cols = store._columns.map((c) => ({ ...c }));
      let baseColCount = store._baseColCount;
      if (targetIdx < curHistIdx) {
        for (let s = curHistIdx - 1; s >= targetIdx; s--) {
          store._forEachHistorySubStep(all[s], true, (e) => {
            if (!e) return;
            if (e.type === 'insertColumn') {
              let idx = Math.max(0, Math.min(cols.length - 1, e.atCol | 0));
              if (cols.length > 0 && cols[idx]?.id !== e.colDef?.id && e.colDef?.id !== undefined) {
                idx = cols.findIndex((c) => c.id === e.colDef.id);
              }
              if (idx >= 0 && idx < cols.length) cols.splice(idx, 1);
              if (e.poppedTrailingCol && cols.length < MAX_GRID_COLS) {
                cols.push({ ...e.poppedTrailingCol });
              }
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount - e.baseColDelta);
            } else if (e.type === 'deleteColumn') {
              const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
              if (e.colDef) cols.splice(idx, 0, { ...e.colDef });
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount - e.baseColDelta);
            } else if (e.type === 'deleteColumns') {
              if (Array.isArray(e.fallbackCols) && e.fallbackCols.length > 0) {
                const fbSet = new Set(e.fallbackCols.map((fb) => fb.id));
                for (let k = cols.length - 1; k >= 0; k--) {
                  if (fbSet.has(cols[k].id)) cols.splice(k, 1);
                }
              }
              const items = e.items || [];
              const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
              cols.splice(idx, 0, ...items.map((it) => (it.colDef ? { ...it.colDef } : it.colDef)).filter(Boolean));
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount - e.baseColDelta);
            } else if (e.type === 'renameColumn') {
              const hit = cols.find((c) => c.id === e.colId);
              if (hit) {
                hit.name = e.prevName ?? '';
                if (e.prevTrailing !== undefined) hit.isTrailing = e.prevTrailing;
              }
            } else if (e.type === 'moveColumns') {
              const cnt = e.count || 1;
              const moved = cols.splice(e.toCol, cnt);
              cols.splice(Math.max(0, Math.min(cols.length, e.fromCol | 0)), 0, ...moved);
              if (Array.isArray(e.prevTrailingEntries)) {
                const tMap = new Map(e.prevTrailingEntries);
                for (let k = 0; k < cols.length; k++) {
                  if (cols[k] && tMap.has(cols[k].id)) cols[k].isTrailing = tMap.get(cols[k].id);
                }
              }
              if (e.prevBaseColCount !== undefined) baseColCount = e.prevBaseColCount;
            } else if (e.type === 'copyColumns') {
              const oldItems = e.oldItems || [];
              const baseAt = e.atCol | 0;
              for (let k = 0; k < oldItems.length; k++) {
                const idx = baseAt + k;
                if (idx >= 0 && idx < cols.length && oldItems[k]?.colDef) {
                  cols[idx] = { ...oldItems[k].colDef };
                }
              }
              if (e.prevBaseColCount !== undefined) baseColCount = e.prevBaseColCount;
            } else if (e.type === 'concatColumns') {
              if (e.mode === 'insert') {
                let idx = Math.max(0, Math.min(cols.length - 1, e.atCol | 0));
                if (cols.length > 0 && e.newColDef && cols[idx]?.id !== e.newColDef.id) {
                  idx = cols.findIndex((c) => c.id === e.newColDef.id);
                }
                if (idx >= 0 && idx < cols.length) cols.splice(idx, 1);
                if (e.poppedTrailingCol && cols.length < MAX_GRID_COLS) {
                  cols.push({ ...e.poppedTrailingCol });
                }
              } else {
                let idx = Math.max(0, Math.min(cols.length - 1, e.atCol | 0));
                if (cols.length > 0 && e.newColDef && cols[idx]?.id !== e.newColDef.id) {
                  const found = cols.findIndex((c) => c.id === e.newColDef.id);
                  if (found >= 0) idx = found;
                }
                const restored = (e.items || []).map((it) => (it?.colDef ? { ...it.colDef } : null)).filter(Boolean);
                if (idx >= 0 && idx < cols.length) {
                  cols.splice(idx, 1, ...restored);
                } else {
                  cols.splice(Math.max(0, Math.min(cols.length, e.atCol | 0)), 0, ...restored);
                }
              }
              if (e.prevBaseColCount !== undefined) baseColCount = e.prevBaseColCount;
            } else if (e.type === 'splitColumn') {
              const cnt = e.count || (e.newColDefs?.length || 0);
              const firstId = e.newColDefs?.[0]?.id;
              let idx = Math.max(0, Math.min(cols.length - 1, e.atCol | 0));
              if (cols.length > 0 && firstId !== undefined && cols[idx]?.id !== firstId) {
                const found = cols.findIndex((c) => c.id === firstId);
                if (found >= 0) idx = found;
              }
              if (e.mode === 'insert') {
                if (idx >= 0 && idx < cols.length && cnt > 0) cols.splice(idx, cnt);
              } else {
                const restored = e.oldItem?.colDef ? [{ ...e.oldItem.colDef }] : [];
                if (idx >= 0 && idx < cols.length) {
                  cols.splice(idx, cnt, ...restored);
                } else {
                  cols.splice(Math.max(0, Math.min(cols.length, e.atCol | 0)), 0, ...restored);
                }
              }
              if (Array.isArray(e.poppedTrailingCols)) {
                for (let k = 0; k < e.poppedTrailingCols.length && cols.length < MAX_GRID_COLS; k++) {
                  cols.push({ ...e.poppedTrailingCols[k] });
                }
              }
              if (e.prevBaseColCount !== undefined) baseColCount = e.prevBaseColCount;
            } else if (e.type === 'caseTransformCols') {
              const oldItems = e.oldItems || [];
              for (let k = 0; k < oldItems.length; k++) {
                const oi = oldItems[k];
                const idx = oi?.colIdx ?? -1;
                if (idx >= 0 && idx < cols.length && oi?.colDef) {
                  cols[idx] = { ...oi.colDef };
                }
              }
              if (e.prevBaseColCount !== undefined) baseColCount = e.prevBaseColCount;
            }
          });
        }
      } else if (targetIdx > curHistIdx) {
        for (let s = curHistIdx; s < targetIdx; s++) {
          store._forEachHistorySubStep(all[s], false, (e) => {
            if (!e) return;
            if (e.type === 'insertColumn') {
              if (e.poppedTrailingCol && cols.length >= MAX_GRID_COLS) cols.pop();
              const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
              if (e.colDef) cols.splice(idx, 0, { ...e.colDef });
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount + e.baseColDelta);
            } else if (e.type === 'deleteColumn') {
              if (e.atCol >= 0 && e.atCol < cols.length) cols.splice(e.atCol, 1);
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount + e.baseColDelta);
            } else if (e.type === 'deleteColumns') {
              const items = e.items || [];
              if (e.atCol >= 0 && e.atCol < cols.length && items.length > 0) {
                cols.splice(e.atCol, items.length);
              }
              if (Array.isArray(e.fallbackCols) && e.fallbackCols.length > 0) {
                cols.push(...e.fallbackCols.map((fb) => ({ ...fb })));
              }
              if (e.baseColDelta) baseColCount = Math.max(0, baseColCount + e.baseColDelta);
            } else if (e.type === 'renameColumn') {
              const hit = cols.find((c) => c.id === e.colId);
              if (hit) {
                hit.name = e.nextName ?? '';
                if (hit.name !== '') hit.isTrailing = false;
              }
            } else if (e.type === 'moveColumns') {
              const cnt = e.count || 1;
              const moved = cols.splice(e.fromCol, cnt);
              cols.splice(Math.max(0, Math.min(cols.length, e.toCol | 0)), 0, ...moved);
              if (Array.isArray(e.nextTrailingEntries)) {
                const tMap = new Map(e.nextTrailingEntries);
                for (let k = 0; k < cols.length; k++) {
                  if (cols[k] && tMap.has(cols[k].id)) cols[k].isTrailing = tMap.get(cols[k].id);
                }
              }
              if (e.nextBaseColCount !== undefined) baseColCount = e.nextBaseColCount;
            } else if (e.type === 'copyColumns') {
              const newItems = e.newItems || [];
              const baseAt = e.atCol | 0;
              for (let k = 0; k < newItems.length; k++) {
                const idx = baseAt + k;
                if (idx >= 0 && idx < cols.length && newItems[k]?.colDef) {
                  cols[idx] = { ...newItems[k].colDef };
                }
              }
              if (e.nextBaseColCount !== undefined) baseColCount = e.nextBaseColCount;
            } else if (e.type === 'concatColumns') {
              if (e.mode === 'insert') {
                if (e.poppedTrailingCol && cols.length >= MAX_GRID_COLS) cols.pop();
                const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
                if (e.newColDef) cols.splice(idx, 0, { ...e.newColDef });
              } else {
                const cnt = (e.items || []).length;
                const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
                if (e.newColDef) cols.splice(idx, cnt, { ...e.newColDef });
              }
              if (e.nextBaseColCount !== undefined) baseColCount = e.nextBaseColCount;
            } else if (e.type === 'splitColumn') {
              const newDefs = (e.newColDefs || []).map((cd) => ({ ...cd }));
              if (Array.isArray(e.poppedTrailingCols) && e.poppedTrailingCols.length > 0) {
                for (let k = 0; k < e.poppedTrailingCols.length; k++) {
                  if (cols.length > 0) cols.pop();
                }
              }
              const idx = Math.max(0, Math.min(cols.length, e.atCol | 0));
              if (e.mode === 'insert') {
                cols.splice(idx, 0, ...newDefs);
              } else {
                cols.splice(idx, 1, ...newDefs);
              }
              if (e.nextBaseColCount !== undefined) baseColCount = e.nextBaseColCount;
            } else if (e.type === 'caseTransformCols') {
              const newItems = e.newItems || [];
              for (let k = 0; k < newItems.length; k++) {
                const ni = newItems[k];
                const idx = ni?.colIdx ?? -1;
                if (idx >= 0 && idx < cols.length && ni?.colDef) {
                  cols[idx] = { ...ni.colDef };
                }
              }
              if (e.nextBaseColCount !== undefined) baseColCount = e.nextBaseColCount;
            }
          });
        }
      }
      return { cols, baseColCount };
    };

    const laterColsState = getColsStateAtHistoryIndex(Math.max(from, to));
    const earlierColsState = getColsStateAtHistoryIndex(Math.min(from, to));
    const colsSnapshot = laterColsState.cols;
    const laterColIds = colsSnapshot.map((c) => c.id);
    const earlierColIds = earlierColsState.cols.map((c) => c.id);
    const fromColIdSet = new Set(from <= to ? earlierColIds : laterColIds);
    const toColIdSet = new Set(from <= to ? laterColIds : earlierColIds);

    const rawMap = this._buildColLookupMap();
    const colMap = new Map();
    for (const [k, v] of rawMap.entries()) colMap.set(k, { ...v });
    for (const c of earlierColsState.cols) colMap.set(c.id, { ...c });
    for (const c of colsSnapshot) colMap.set(c.id, { ...c });
    let searchTempPages = null;

    // Empty diff
    if (from === to) {
      const emptyEntryCols = gran === 'entry'
        ? this._buildEntryDiffColumns(colsSnapshot, colMap, null, -1, laterColsState.baseColCount)
        : [];
      return putCache({
        fromIndex: from,
        toIndex: to,
        granularity: gran,
        ready: true,
        progress: 1,
        totalChanges: 0,
        getEntryColumns() { return emptyEntryCols; },
        advance() { return { done: true, progress: 1, totalChanges: 0 }; },
        getSlice() { return []; },
        getByIndices() { return []; },
        filterChunk(_q, cursor) {
          if (cursor && !cursor.matches) cursor.matches = [];
          return { done: true, scanned: 0, total: 0 };
        },
        async prepareForSearch() {},
      });
    }

    const resolveInitialValueAtStep = (rowId, colId, histIdx) => {
      if (store._isCellClearedByBitmapAtHistoryIndex(rowId, colId, histIdx, all)) {
        return '';
      }
      const cd = colMap.get(colId);
      if (
        !cd ||
        (cd.origCol < 0 && !cd.concatSpec) ||
        isInsertedRowId(rowId) ||
        isVirtualTailRowId(rowId) ||
        (!store._isIndexing && rowId >= store._totalPhysicalRows)
      ) {
        return '';
      }
      const cachedRow = store._peekPhysicalRowCached(rowId, searchTempPages);
      if (cachedRow !== null) {
        return store._evalPhysicalColValue(cd, rowId, cachedRow, histIdx, all);
      }
      return BACKING_VALUE_REF;
    };

    const hydrateSearchPages = async (totalLen, getRowIdAt, maxHydrateItems = 100_000) => {
      if (!(totalLen > 0) || totalLen > maxHydrateItems || !store._source || store._indexedPageCount <= 0) {
        return;
      }
      const pageSize = store._pageSize;
      const maxPages = store._indexedPageCount;
      const missingPages = new Set();
      for (let i = 0; i < totalLen; i++) {
        const rid = getRowIdAt(i);
        if (rid < 0 || isInsertedRowId(rid) || isVirtualTailRowId(rid)) continue;
        if (store._peekPhysicalRowCached(rid, searchTempPages) === null) {
          const p = Math.floor(rid / pageSize);
          if (p >= 0 && p < maxPages) missingPages.add(p);
        }
      }
      if (missingPages.size > 0) {
        const loaded = await store._loadTempPagesMap(missingPages, false);
        if (loaded && loaded.size > 0) {
          if (!searchTempPages) searchTempPages = new Map();
          for (const [p, rows] of loaded.entries()) {
            searchTempPages.set(p, rows);
          }
        }
      }
    };

    const resolveDiffCol = (colId, fallback = 0) => {
      let c = laterColIds.indexOf(colId);
      if (c < 0) c = earlierColIds.indexOf(colId);
      return c >= 0 ? c : fallback;
    };

    const getViewStateAtHistoryIndex = (targetIdx) => {
      const physTotal = store.getTotalPhysicalRows();

      let vm = null;
      let tailBase = 0;

      const materializeVm = () => {
        if (vm === null) {
          vm = new Array(physTotal);
          for (let r = 0; r < physTotal; r++) vm[r] = r;
        }
      };

      const promoteTailUpTo = (nextTailBase) => {
        if (typeof nextTailBase === 'number' && nextTailBase > tailBase) {
          materializeVm();
          for (let off = tailBase; off < nextTailBase; off++) {
            vm.push((VIRTUAL_TAIL_ROW_BASE + off) >>> 0);
          }
          tailBase = nextTailBase;
        }
      };

      const applyForwardStep = (e) => {
        if (!e) return;
        if (e.type === 'insertRow') {
          materializeVm();
          if (typeof e.promotedTailBase === 'number' && e.promotedTailBase > tailBase) {
            promoteTailUpTo(e.promotedTailBase);
          }
          let insAt = e.canonicalTop ? 0 : -1;
          if (insAt < 0 && e.anchorRowId !== null && e.anchorRowId !== undefined) {
            if (isVirtualTailRowId(e.anchorRowId) && virtualTailOffset(e.anchorRowId) >= tailBase) {
              promoteTailUpTo(virtualTailOffset(e.anchorRowId) + 1);
            }
            insAt = vm.indexOf(e.anchorRowId);
          }
          if (insAt < 0) {
            if (typeof e.unfilteredInsAt === 'number' && e.unfilteredInsAt >= 0) {
              insAt = Math.min(vm.length, e.unfilteredInsAt);
            } else if (e.anchorRowId === null) {
              insAt = vm.length;
            } else {
              insAt = Math.max(0, Math.min(vm.length, e.atViewRow ?? vm.length));
            }
          }
          vm.splice(insAt, 0, e.rowId);
        } else if (e.type === 'deleteRows') {
          if (typeof e.promotedTailBase === 'number' && e.promotedTailBase > tailBase) {
            promoteTailUpTo(e.promotedTailBase);
          }
          if (Array.isArray(e.entries) && e.entries.length > 0) {
            const baseDelIds = [];
            for (let i = 0; i < e.entries.length; i++) {
              const be = e.entries[i];
              if (!be.isTail || (vm !== null && virtualTailOffset(be.rowId) < tailBase)) {
                baseDelIds.push(be.rowId);
              }
            }
            if (baseDelIds.length > 0) {
              materializeVm();
              const delSet = new Set(baseDelIds);
              vm = vm.filter((id) => !delSet.has(id));
            }
          }
        } else if (e.type === 'moveRows' && !e.sortedOnly) {
          materializeVm();
          if (typeof e.promotedTailBase === 'number' && e.promotedTailBase > tailBase) {
            promoteTailUpTo(e.promotedTailBase);
          }
          const cnt = Math.max(1, e.count | 0);
          if (vm.length >= cnt) {
            const src = Math.max(0, Math.min(vm.length - cnt, e.fromRow | 0));
            const dst = Math.max(0, Math.min(vm.length - cnt, e.toRow | 0));
            if (src !== dst) {
              const moved = vm.splice(src, cnt);
              vm.splice(dst, 0, ...moved);
            }
          }
        }
      };

      const applyBackwardStep = (e) => {
        if (!e) return;
        if (e.type === 'insertRow') {
          if (e.prevViewMapWasNull) {
            vm = null;
            tailBase = e.prevTailOffsetBase ?? 0;
          } else if (vm !== null) {
            const pos = vm.indexOf(e.rowId);
            if (pos >= 0) vm.splice(pos, 1);
            if (typeof e.prevTailOffsetBase === 'number' && e.prevTailOffsetBase < tailBase) {
              const prevTB = e.prevTailOffsetBase;
              vm = vm.filter((id) => !isVirtualTailRowId(id) || virtualTailOffset(id) < prevTB);
              tailBase = prevTB;
            }
          }
        } else if (e.type === 'deleteRows') {
          if (Array.isArray(e.entries) && e.entries.length > 0) {
            const baseEntries = [];
            for (let i = 0; i < e.entries.length; i++) {
              const be = e.entries[i];
              if (!be.isTail || (vm !== null && virtualTailOffset(be.rowId) < tailBase)) {
                baseEntries.push(be);
              }
            }
            if (baseEntries.length > 0) {
              materializeVm();
              const getCanonIdx = (be) => (
                be.unsortedIdx >= 0
                  ? be.unsortedIdx
                  : (be.unfilteredIdx >= 0 ? be.unfilteredIdx : (be.viewRow ?? 0))
              );
              const sorted = baseEntries.slice().sort((a, b) => getCanonIdx(a) - getCanonIdx(b));
              for (let i = 0; i < sorted.length; i++) {
                const be = sorted[i];
                vm.splice(Math.max(0, Math.min(vm.length, getCanonIdx(be))), 0, be.rowId);
              }
            }
          }
        } else if (e.type === 'moveRows' && !e.sortedOnly) {
          if (e.prevViewMapWasNull) {
            vm = null;
            tailBase = e.prevTailOffsetBase ?? 0;
          } else if (vm !== null) {
            const cnt = Math.max(1, e.count | 0);
            if (vm.length >= cnt) {
              const curPos = Math.max(0, Math.min(vm.length - cnt, e.toRow | 0));
              const prevPos = Math.max(0, Math.min(vm.length - cnt, e.fromRow | 0));
              if (curPos !== prevPos) {
                const moved = vm.splice(curPos, cnt);
                vm.splice(prevPos, 0, ...moved);
              }
            }
            if (typeof e.prevTailOffsetBase === 'number' && e.prevTailOffsetBase < tailBase) {
              const prevTB = e.prevTailOffsetBase;
              vm = vm.filter((id) => !isVirtualTailRowId(id) || virtualTailOffset(id) < prevTB);
              tailBase = prevTB;
            }
          }
        }
      };

      if ((store._evictedUndoCount || 0) === 0) {
        let hasRowStruct = false;
        for (let s = 0; s < targetIdx && !hasRowStruct; s++) {
          store._forEachHistorySubStep(all[s], false, (e) => {
            if (e && (e.type === 'insertRow' || e.type === 'deleteRows' || (e.type === 'moveRows' && !e.sortedOnly))) {
              hasRowStruct = true;
            }
          });
        }
        if (!hasRowStruct) {
          return { viewMap: null, indexMap: null, baseCount: physTotal, tailBase: 0 };
        }
        for (let s = 0; s < targetIdx; s++) {
          store._forEachHistorySubStep(all[s], false, applyForwardStep);
        }
      } else {
        if (store._sortSpecs.length > 0) {
          const baseVm = store._rebuildUnsortedViewMap(store._unsortedViewMap, store._unsortedTailOffsetBase);
          vm = baseVm ? Array.from(baseVm) : null;
          tailBase = store._unsortedTailOffsetBase;
        } else if (store._isFilterActive()) {
          vm = store._unfilteredViewMap ? Array.from(store._unfilteredViewMap) : null;
          tailBase = store._tailOffsetBase;
        } else {
          vm = store._viewMap ? Array.from(store._viewMap) : null;
          tailBase = store._tailOffsetBase;
        }

        if (targetIdx < curHistIdx) {
          for (let s = curHistIdx - 1; s >= targetIdx; s--) {
            store._forEachHistorySubStep(all[s], true, applyBackwardStep);
          }
        } else if (targetIdx > curHistIdx) {
          for (let s = curHistIdx; s < targetIdx; s++) {
            store._forEachHistorySubStep(all[s], false, applyForwardStep);
          }
        }
      }

      const indexMap = vm !== null ? new Map(vm.map((id, idx) => [id, idx])) : null;
      const baseCount = vm !== null ? vm.length : physTotal;
      return { viewMap: vm, indexMap, baseCount, tailBase };
    };

    const refViewState = getViewStateAtHistoryIndex(Math.max(from, to));

    const resolveViewRowForRowId = (rowId) => {
      if (refViewState.indexMap !== null) {
        const hit = refViewState.indexMap.get(rowId);
        if (hit !== undefined) return hit;
      }
      if (isVirtualTailRowId(rowId)) {
        return Math.max(0, refViewState.baseCount + (virtualTailOffset(rowId) - refViewState.tailBase));
      }
      if (refViewState.viewMap === null) {
        return !isInsertedRowId(rowId) ? rowId : 0;
      }
      return isInsertedRowId(rowId) ? 0 : rowId;
    };

    const resolveRefViewRow = (rowId, fallbackViewRow = 0) => {
      if (refViewState.indexMap !== null && !isVirtualTailRowId(rowId) && !refViewState.indexMap.has(rowId)) {
        return fallbackViewRow ?? 0;
      }
      return resolveViewRowForRowId(rowId);
    };

    // Mode A: Direct O(1) single-step slicing (cells or clearColBitmap)
    if (Math.abs(to - from) === 1) {
      const stepIdx = to > from ? from : to;
      const reverse = to < from;
      const entry = all[stepIdx];

      let hasDuplicateCellKeys = false;
      if (gran === 'cell' && entry && entry.type === 'cells' && entry.changes && entry.changes.length > 1) {
        const seenKeys = new Set();
        for (let i = 0; i < entry.changes.length; i++) {
          const ch = entry.changes[i];
          const k = `${ch.rowId}:${ch.colId}`;
          if (seenKeys.has(k)) {
            hasDuplicateCellKeys = true;
            break;
          }
          seenKeys.add(k);
        }
      }

      if (gran === 'cell' && entry && entry.type === 'cells' && !hasDuplicateCellKeys) {
        const changes = entry.changes || [];
        const makeItemAt = (idx) => {
          const ch = changes[idx];
          const beforeVal = ch.hadPrev
            ? String(ch.prev ?? '')
            : (ch.prevClearedByBitmap ? '' : resolveInitialValueAtStep(ch.rowId, ch.colId, stepIdx));
          const afterVal = String(ch.next ?? '');
          const resolvedCol = resolveDiffCol(ch.colId, ch.col ?? 0);
          return {
            kind: 'cell',
            rowId: ch.rowId,
            colId: ch.colId,
            viewRow: resolveRefViewRow(ch.rowId, ch.viewRow ?? 0),
            col: resolvedCol,
            left: reverse ? afterVal : beforeVal,
            right: reverse ? beforeVal : afterVal,
            leftHistIdx: reverse ? to : stepIdx,
            rightHistIdx: reverse ? stepIdx : to,
          };
        };

        return putCache({
          fromIndex: from,
          toIndex: to,
          granularity: gran,
          ready: true,
          progress: 1,
          totalChanges: changes.length,
          getEntryColumns() { return []; },
          advance() {
            return { done: true, progress: 1, totalChanges: changes.length };
          },
          getSlice(offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(changes.length, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makeItemAt(i), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          getByIndices(indices, offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(indices.length, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makeItemAt(indices[i]), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          filterChunk(queryLower, cursor, budgetMs = 6, maxOps = 4000) {
            if (!cursor.matches) cursor.matches = [];
            let pos = cursor.pos | 0;
            const total = changes.length;
            const t0 = nowMs();
            let ops = 0;
            while (pos < total && ops < maxOps) {
              const row = store._resolveDiffRow(makeItemAt(pos), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
              if (
                row &&
                !row.noOp &&
                !(row.kind === 'cell' && !row.needsBacking && row.left === row.right) &&
                !(row.asEntry && row.kind === 'entry' && !row.needsBacking && row.changedCount === 0) &&
                store._matchDiffRowQuery(row, queryLower)
              ) {
                cursor.matches.push(pos);
              }
              pos++;
              ops++;
              if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
            }
            cursor.pos = pos;
            return { done: pos >= total, scanned: pos, total };
          },
          async prepareForSearch(maxHydrateItems = 100_000) {
            await hydrateSearchPages(changes.length, (i) => changes[i].rowId, maxHydrateItems);
          },
        });
      }

      if (gran === 'cell' && entry && entry.type === 'pasteBlock') {
        const slots = entry.appliedSlots || [];
        const pCols = entry.colCount || 1;
        const makePasteItemAt = (idx) => {
          const slot = slots[idx];
          const rOff = (slot / pCols) | 0;
          const cOff = slot - rOff * pCols;
          const rowId = entry.rowIds[rOff];
          const colId = entry.colIds[cOff];
          const prevRec = entry.prevBySlot ? entry.prevBySlot.get(slot) : undefined;
          const beforeVal = prevRec && prevRec.hadPrev
            ? String(prevRec.prev ?? '')
            : (prevRec && prevRec.prevClearedByBitmap ? '' : resolveInitialValueAtStep(rowId, colId, stepIdx));
          const afterVal = String(entry.nextValues[idx] ?? '');
          const fallbackCol = entry.colIndices ? entry.colIndices[cOff] : ((entry.startCol || 0) + cOff);
          return {
            kind: 'cell',
            rowId,
            colId,
            viewRow: resolveRefViewRow(rowId, (entry.startViewRow || 0) + rOff),
            col: resolveDiffCol(colId, fallbackCol),
            left: reverse ? afterVal : beforeVal,
            right: reverse ? beforeVal : afterVal,
            leftHistIdx: reverse ? to : stepIdx,
            rightHistIdx: reverse ? stepIdx : to,
          };
        };

        return putCache({
          fromIndex: from,
          toIndex: to,
          granularity: gran,
          ready: true,
          progress: 1,
          totalChanges: slots.length,
          getEntryColumns() { return []; },
          advance() {
            return { done: true, progress: 1, totalChanges: slots.length };
          },
          getSlice(offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(slots.length, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makePasteItemAt(i), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          getByIndices(indices, offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(indices.length, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makePasteItemAt(indices[i]), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          filterChunk(queryLower, cursor, budgetMs = 6, maxOps = 4000) {
            if (!cursor.matches) cursor.matches = [];
            let pos = cursor.pos | 0;
            const total = slots.length;
            const t0 = nowMs();
            let ops = 0;
            while (pos < total && ops < maxOps) {
              const row = store._resolveDiffRow(makePasteItemAt(pos), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
              if (
                row &&
                !row.noOp &&
                !(row.kind === 'cell' && !row.needsBacking && row.left === row.right) &&
                !(row.asEntry && row.kind === 'entry' && !row.needsBacking && row.changedCount === 0) &&
                store._matchDiffRowQuery(row, queryLower)
              ) {
                cursor.matches.push(pos);
              }
              pos++;
              ops++;
              if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
            }
            cursor.pos = pos;
            return { done: pos >= total, scanned: pos, total };
          },
          async prepareForSearch(maxHydrateItems = 100_000) {
            await hydrateSearchPages(slots.length, (i) => entry.rowIds[(slots[i] / pCols) | 0], maxHydrateItems);
          },
        });
      }

      // Mode A fast path for single-step clearColBitmap (O(1) RAM for both 'cell' and 'entry', forward & reverse)
      if (entry && entry.type === 'clearColBitmap') {
        const colEntries = entry.colEntries || [];
        const resolveColIdx = (ce) => resolveDiffCol(ce.colId, ce.col ?? 0);

        if (gran === 'cell') {
          const segments = [];
          let totalSegCount = 0;
          for (let i = 0; i < colEntries.length; i++) {
            const ce = colEntries[i];
            const prevEdits = ce.prevEdits || [];
            const prevMap = new Map();
            const extraInsertedEdits = [];
            const bits = ce.deltaBits || null;
            for (let j = 0; j < prevEdits.length; j++) {
              const p = prevEdits[j];
              prevMap.set(p.rowId, p);
              if (isInsertedRowId(p.rowId) || !isBitSet(bits, p.rowId)) {
                extraInsertedEdits.push(p);
              }
            }
            const { prefix, totalSet } = bits ? buildBitmapPopIndex(bits) : { prefix: null, totalSet: 0 };
            const count = extraInsertedEdits.length + totalSet;
            if (count === 0) continue;
            segments.push({
              colId: ce.colId,
              resolvedCol: resolveColIdx(ce),
              prevMap,
              extraInsertedEdits,
              bits,
              prefix,
              totalSet,
              count,
              startOffset: totalSegCount,
            });
            totalSegCount += count;
          }

          const locateSegAndRowId = (globalIdx) => {
            let seg = null;
            for (let i = 0; i < segments.length; i++) {
              const s = segments[i];
              if (globalIdx >= s.startOffset && globalIdx < s.startOffset + s.count) {
                seg = s;
                break;
              }
            }
            if (!seg) return null;
            const local = globalIdx - seg.startOffset;
            const rowId = local < seg.extraInsertedEdits.length
              ? seg.extraInsertedEdits[local].rowId
              : selectKthSetBit(seg.bits, seg.prefix, local - seg.extraInsertedEdits.length);
            return { seg, rowId };
          };

          const makeItemAt = (globalIdx) => {
            const loc = locateSegAndRowId(globalIdx);
            if (!loc) return null;
            const { seg, rowId } = loc;
            const prevRec = seg.prevMap.get(rowId);
            const beforeVal = prevRec
              ? String(prevRec.prevVal ?? '')
              : resolveInitialValueAtStep(rowId, seg.colId, stepIdx);
            const afterVal = '';
            const viewRow = resolveRefViewRow(rowId, prevRec?.viewRow);
            return {
              kind: 'cell',
              rowId,
              colId: seg.colId,
              viewRow,
              col: seg.resolvedCol,
              left: reverse ? afterVal : beforeVal,
              right: reverse ? beforeVal : afterVal,
              leftHistIdx: reverse ? to : stepIdx,
              rightHistIdx: reverse ? stepIdx : to,
            };
          };

          return putCache({
            fromIndex: from,
            toIndex: to,
            granularity: gran,
            ready: true,
            progress: 1,
            totalChanges: totalSegCount,
            getEntryColumns() { return []; },
            advance() {
              return { done: true, progress: 1, totalChanges: totalSegCount };
            },
            getSlice(offset, limit) {
              const start = Math.max(0, offset | 0);
              const end = Math.min(totalSegCount, start + Math.max(0, limit | 0));
              const out = new Array(Math.max(0, end - start));
              for (let i = start; i < end; i++) {
                out[i - start] = store._resolveDiffRow(makeItemAt(i), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
              }
              return out;
            },
            getByIndices(indices, offset, limit) {
              const start = Math.max(0, offset | 0);
              const end = Math.min(indices.length, start + Math.max(0, limit | 0));
              const out = new Array(Math.max(0, end - start));
              for (let i = start; i < end; i++) {
                out[i - start] = store._resolveDiffRow(makeItemAt(indices[i]), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
              }
              return out;
            },
            filterChunk(queryLower, cursor, budgetMs = 6, maxOps = 4000) {
              if (!cursor.matches) cursor.matches = [];
              let pos = cursor.pos | 0;
              const total = totalSegCount;
              const t0 = nowMs();
              let ops = 0;
              while (pos < total && ops < maxOps) {
                const row = store._resolveDiffRow(makeItemAt(pos), colMap, colsSnapshot, all, to, null, searchTempPages, from, fromColIdSet, toColIdSet);
                if (
                  row &&
                  !row.noOp &&
                  !(row.kind === 'cell' && !row.needsBacking && row.left === row.right) &&
                  !(row.asEntry && row.kind === 'entry' && !row.needsBacking && row.changedCount === 0) &&
                  store._matchDiffRowQuery(row, queryLower)
                ) {
                  cursor.matches.push(pos);
                }
                pos++;
                ops++;
                if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
              }
              cursor.pos = pos;
              return { done: pos >= total, scanned: pos, total };
            },
            async prepareForSearch(maxHydrateItems = 100_000) {
              await hydrateSearchPages(totalSegCount, (i) => {
                const loc = locateSegAndRowId(i);
                return loc ? loc.rowId : -1;
              }, maxHydrateItems);
            },
          });
        }

        // gran === 'entry' single-step clearColBitmap
        let maxBitLen = 0;
        for (let i = 0; i < colEntries.length; i++) {
          const b = colEntries[i].deltaBits;
          if (b && b.length > maxBitLen) maxBitLen = b.length;
        }
        const unionBits = maxBitLen > 0 ? new Uint8Array(maxBitLen) : null;
        const colMetas = [];
        const extraColIds = new Map();
        let maxChangedColIdx = -1;
        for (let i = 0; i < colEntries.length; i++) {
          const ce = colEntries[i];
          const resolvedCol = resolveColIdx(ce);
          if (resolvedCol > maxChangedColIdx) maxChangedColIdx = resolvedCol;
          extraColIds.set(ce.colId, resolvedCol);
          const prevEdits = ce.prevEdits || [];
          const prevMap = new Map();
          for (let j = 0; j < prevEdits.length; j++) {
            prevMap.set(prevEdits[j].rowId, prevEdits[j]);
          }
          const bits = ce.deltaBits || null;
          if (bits && unionBits) {
            for (let b = 0; b < bits.length; b++) {
              unionBits[b] |= bits[b];
            }
          }
          colMetas.push({ colId: ce.colId, resolvedCol, bits, prevMap });
        }
        const extraInsertedRowIds = [];
        const extraRowSeen = new Set();
        const extraViewRowMap = new Map();
        for (let i = 0; i < colEntries.length; i++) {
          const prevEdits = colEntries[i].prevEdits || [];
          for (let j = 0; j < prevEdits.length; j++) {
            const p = prevEdits[j];
            if (p.viewRow !== undefined && !extraViewRowMap.has(p.rowId)) {
              extraViewRowMap.set(p.rowId, p.viewRow);
            }
            if ((isInsertedRowId(p.rowId) || !isBitSet(unionBits, p.rowId)) && !extraRowSeen.has(p.rowId)) {
              extraRowSeen.add(p.rowId);
              extraInsertedRowIds.push(p.rowId);
            }
          }
        }
        const { prefix: unionPrefix, totalSet: unionTotal } = unionBits
          ? buildBitmapPopIndex(unionBits)
          : { prefix: null, totalSet: 0 };
        const totalEntryCount = extraInsertedRowIds.length + unionTotal;
        const entryColsModeA = store._buildEntryDiffColumns(colsSnapshot, colMap, extraColIds, maxChangedColIdx, laterColsState.baseColCount);

        const getEntryRowIdAt = (idx) => (
          idx < extraInsertedRowIds.length
            ? extraInsertedRowIds[idx]
            : selectKthSetBit(unionBits, unionPrefix, idx - extraInsertedRowIds.length)
        );

        const makeEntryItemAt = (idx) => {
          const rowId = getEntryRowIdAt(idx);
          if (rowId < 0) return null;
          const changedCols = new Map();
          for (let i = 0; i < colMetas.length; i++) {
            const cm = colMetas[i];
            const prevRec = cm.prevMap.get(rowId);
            const hitBit = isBitSet(cm.bits, rowId);
            if (!prevRec && !hitBit) continue;
            const beforeVal = prevRec
              ? String(prevRec.prevVal ?? '')
              : resolveInitialValueAtStep(rowId, cm.colId, stepIdx);
            const afterVal = '';
            changedCols.set(cm.colId, {
              col: cm.resolvedCol,
              left: reverse ? afterVal : beforeVal,
              right: reverse ? beforeVal : afterVal,
            });
          }
          const viewRow = resolveRefViewRow(rowId, extraViewRowMap.get(rowId));
          return {
            asEntry: true,
            kind: 'entry',
            rowId,
            viewRow,
            changedCols,
          };
        };

        return putCache({
          fromIndex: from,
          toIndex: to,
          granularity: gran,
          ready: true,
          progress: 1,
          totalChanges: totalEntryCount,
          getEntryColumns() { return entryColsModeA; },
          advance() {
            return { done: true, progress: 1, totalChanges: totalEntryCount };
          },
          getSlice(offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(totalEntryCount, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makeEntryItemAt(i), colMap, colsSnapshot, all, to, entryColsModeA, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          getByIndices(indices, offset, limit) {
            const start = Math.max(0, offset | 0);
            const end = Math.min(indices.length, start + Math.max(0, limit | 0));
            const out = new Array(Math.max(0, end - start));
            for (let i = start; i < end; i++) {
              out[i - start] = store._resolveDiffRow(makeEntryItemAt(indices[i]), colMap, colsSnapshot, all, to, entryColsModeA, searchTempPages, from, fromColIdSet, toColIdSet);
            }
            return out;
          },
          filterChunk(queryLower, cursor, budgetMs = 6, maxOps = 4000) {
            if (!cursor.matches) cursor.matches = [];
            let pos = cursor.pos | 0;
            const total = totalEntryCount;
            const t0 = nowMs();
            let ops = 0;
            while (pos < total && ops < maxOps) {
              const row = store._resolveDiffRow(makeEntryItemAt(pos), colMap, colsSnapshot, all, to, entryColsModeA, searchTempPages, from, fromColIdSet, toColIdSet);
              if (
                row &&
                !row.noOp &&
                !(row.kind === 'cell' && !row.needsBacking && row.left === row.right) &&
                !(row.asEntry && row.kind === 'entry' && !row.needsBacking && row.changedCount === 0) &&
                store._matchDiffRowQuery(row, queryLower)
              ) {
                cursor.matches.push(pos);
              }
              pos++;
              ops++;
              if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
            }
            cursor.pos = pos;
            return { done: pos >= total, scanned: pos, total };
          },
          async prepareForSearch(maxHydrateItems = 100_000) {
            await hydrateSearchPages(totalEntryCount, getEntryRowIdAt, maxHydrateItems);
          },
        });
      }
    }

    // Mode B: Time-sliced incremental multi-step (or structural) folding
    const reverse = to < from;
    const stepIndices = [];
    if (!reverse) {
      for (let s = from; s < to; s++) stepIndices.push(s);
    } else {
      for (let s = from - 1; s >= to; s--) stepIndices.push(s);
    }

    let totalOps = 0;
    for (let k = 0; k < stepIndices.length; k++) {
      const e = all[stepIndices[k]];
      if (!e) continue;
      if (e.type === 'cells') totalOps += (e.changes ? e.changes.length : 0);
      else if (e.type === 'pasteBlock') totalOps += (e.appliedSlots ? e.appliedSlots.length : 0);
      else if (e.type === 'clearColBitmap') {
        let prevCount = 0;
        const ces = e.colEntries || [];
        for (let j = 0; j < ces.length; j++) prevCount += (ces[j].prevEdits ? ces[j].prevEdits.length : 0);
        totalOps += Math.max(1, prevCount + ces.length);
      } else if (e.type === 'deleteRows') {
        const tLen = (e.tailCellDeltas && e.tailCellDeltas.length > 0)
          ? e.tailCellDeltas.length
          : (e.tailCleared ? e.tailCleared.length : 0);
        totalOps += tLen + (e.entries ? e.entries.length : 0);
      } else {
        totalOps += 1;
      }
    }

    const cellChanges = new Map();
    const explicitRowsByCol = new Map();
    const netBitmapOps = new Map(); // colId -> { bits: Uint8Array, col: number }
    const renameChanges = new Map();
    const rowOps = new Map();
    const colOps = new Map();
    const movedColIds = new Set();
    const movedRowIds = new Set();
    const canceledRowIds = new Set();
    const canceledColIds = new Set();

    let stepCursor = 0;
    let subPhase = 0; // for deleteRows: 0 = reverse formulaRewrites, 1 = tailCleared/tailCellDeltas, 2 = entries + forward formulaRewrites
    let itemCursor = 0;
    let doneOps = 0;
    let foldedItems = null;
    let virtualCount = 0;
    let virtualCellSegments = null;
    let virtualEntryUnionBits = null;
    let virtualEntryUnionPrefix = null;
    let virtualEntryColList = null;
    let entryCols = gran === 'entry'
      ? store._buildEntryDiffColumns(colsSnapshot, colMap, null, -1, laterColsState.baseColCount)
      : [];

    const addExplicitRow = (colId, rowId) => {
      let s = explicitRowsByCol.get(colId);
      if (!s) {
        s = new Set();
        explicitRowsByCol.set(colId, s);
      }
      s.add(rowId);
    };

    const clearBit = (bits, rowId) => {
      if (!bits || rowId < 0 || isInsertedRowId(rowId)) return false;
      const byteIdx = rowId >>> 3;
      if (byteIdx >= bits.length) return false;
      const mask = 1 << (rowId & 7);
      if ((bits[byteIdx] & mask) !== 0) {
        bits[byteIdx] &= ~mask;
        return true;
      }
      return false;
    };

    const recordCellChange = (ch, stepIdx) => {
      const key = `${ch.rowId}:${ch.colId}`;
      const existing = cellChanges.get(key);
      const baselineIdx = reverse ? to : from;
      const beforeVal = ch.hadPrev
        ? String(ch.prev ?? '')
        : (ch.prevClearedByBitmap ? '' : resolveInitialValueAtStep(ch.rowId, ch.colId, !existing ? baselineIdx : stepIdx));
      const afterVal = String(ch.next ?? '');
      const stepLeft = reverse ? afterVal : beforeVal;
      const stepRight = reverse ? beforeVal : afterVal;

      const bmRec = netBitmapOps.get(ch.colId);
      if (bmRec && clearBit(bmRec.bits, ch.rowId)) {
        // This cell was previously touched by a bitmap clear/restore in this diff range; fold into explicit cellChanges.
        const firstLeft = reverse ? '' : resolveInitialValueAtStep(ch.rowId, ch.colId, from);
        cellChanges.set(key, {
          rowId: ch.rowId,
          colId: ch.colId,
          firstLeft,
          lastRight: stepRight,
          leftHistIdx: from,
          rightHistIdx: to,
          viewRow: ch.viewRow ?? resolveViewRowForRowId(ch.rowId),
          col: ch.col ?? bmRec.col ?? 0,
        });
        addExplicitRow(ch.colId, ch.rowId);
        return;
      }

      if (!existing) {
        cellChanges.set(key, {
          rowId: ch.rowId,
          colId: ch.colId,
          firstLeft: stepLeft,
          lastRight: stepRight,
          leftHistIdx: from,
          rightHistIdx: to,
          viewRow: ch.viewRow ?? resolveViewRowForRowId(ch.rowId),
          col: ch.col ?? 0,
        });
        addExplicitRow(ch.colId, ch.rowId);
      } else {
        existing.lastRight = stepRight;
        existing.rightHistIdx = to;
        if (!reverse && ch.viewRow !== undefined) existing.viewRow = ch.viewRow;
        if (!reverse && ch.col !== undefined) existing.col = ch.col;
      }
    };

    const recordRowOp = (rowId, op, viewRow) => {
      const existing = rowOps.get(rowId);
      if (!existing) {
        rowOps.set(rowId, { rowId, op, viewRow });
        canceledRowIds.delete(rowId);
      } else if (existing.op !== op) {
        rowOps.delete(rowId);
        canceledRowIds.add(rowId);
      } else {
        existing.viewRow = viewRow;
      }
    };

    const recordColOp = (colId, op, atCol, colName) => {
      const existing = colOps.get(colId);
      if (!existing) {
        colOps.set(colId, { op, atCol, colName });
        canceledColIds.delete(colId);
      } else if (existing.op !== op) {
        colOps.delete(colId);
        canceledColIds.add(colId);
      } else {
        existing.atCol = atCol;
        if (colName) existing.colName = colName;
      }
    };

    const sortedRowMoveItems = [];

    const getRowLivenessAtHistoryIndex = (targetIdx) => {
      const lo = Math.min(curHistIdx, targetIdx);
      const hi = Math.max(curHistIdx, targetIdx);
      let hasRowStruct = false;
      for (let s = lo; s < hi && !hasRowStruct; s++) {
        store._forEachHistorySubStep(all[s], false, (e) => {
          if (e && (e.type === 'insertRow' || e.type === 'deleteRows')) {
            hasRowStruct = true;
          }
        });
      }
      if (!hasRowStruct) {
        return { deletedPhys: store._deletedPhysicalRows, liveInserted: store._insertedRows };
      }
      const deletedPhys = new Set(store._deletedPhysicalRows);
      const liveInserted = new Set(store._insertedRows);
      if (targetIdx < curHistIdx) {
        for (let s = curHistIdx - 1; s >= targetIdx; s--) {
          store._forEachHistorySubStep(all[s], true, (e) => {
            if (!e) return;
            if (e.type === 'insertRow') {
              liveInserted.delete(e.rowId);
            } else if (e.type === 'deleteRows' && Array.isArray(e.entries)) {
              for (let i = 0; i < e.entries.length; i++) {
                const be = e.entries[i];
                if (be.isTail) continue;
                if (be.isInserted) liveInserted.add(be.rowId);
                else deletedPhys.delete(be.rowId);
              }
            }
          });
        }
      } else {
        for (let s = curHistIdx; s < targetIdx; s++) {
          store._forEachHistorySubStep(all[s], false, (e) => {
            if (!e) return;
            if (e.type === 'insertRow') {
              liveInserted.add(e.rowId);
            } else if (e.type === 'deleteRows' && Array.isArray(e.entries)) {
              for (let i = 0; i < e.entries.length; i++) {
                const be = e.entries[i];
                if (be.isTail) continue;
                if (be.isInserted) liveInserted.delete(be.rowId);
                else deletedPhys.add(be.rowId);
              }
            }
          });
        }
      }
      return { deletedPhys, liveInserted };
    };

    const finalizeFolded = () => {
      const endpointColIdSet = new Set([...earlierColIds, ...laterColIds]);
      const destColIdSet = reverse ? new Set(earlierColIds) : new Set(laterColIds);
      const fromLiveness = getRowLivenessAtHistoryIndex(from);
      const toLiveness = getRowLivenessAtHistoryIndex(to);
      const isRowLiveAtLiveness = (rid, lv) => {
        if (isVirtualTailRowId(rid)) return true;
        if (isInsertedRowId(rid)) return lv.liveInserted.has(rid);
        return !lv.deletedPhys.has(rid);
      };
      const isRowLiveAtEitherEndpoint = (rid) =>
        isRowLiveAtLiveness(rid, fromLiveness) || isRowLiveAtLiveness(rid, toLiveness);
      const items = [];
      const fromColsSnapshot = reverse ? laterColsState.cols : earlierColsState.cols;
      const toColsSnapshot = reverse ? earlierColsState.cols : laterColsState.cols;
      for (const [colId, rec] of colOps.entries()) {
        const endpointSnap = rec.op === 'insert' ? toColsSnapshot : fromColsSnapshot;
        const snapCol = endpointSnap.find((c) => c.id === colId);
        const effName = snapCol ? (snapCol.name || '') : (rec.colName || '');
        const resolvedCol = resolveDiffCol(colId, rec.atCol);
        const colLetter = colIdxToLetters(resolvedCol);
        const label = effName ? `Col ${colLetter} (${effName})` : `Col ${colLetter}`;
        items.push({
          target: label,
          colName: effName,
          kind: rec.op === 'insert' ? 'insertColumn' : 'deleteColumn',
          left: rec.op === 'insert' ? '' : `Column "${effName || colLetter}"`,
          right: rec.op === 'insert' ? `Column "${effName || colLetter}"` : '',
          viewRow: -1,
          col: resolvedCol,
        });
      }
      if (movedColIds.size > 0) {
        const survivingToSet = new Set(toColsSnapshot.map((c) => c.id));
        const fromSurvOrder = fromColsSnapshot.filter((c) => survivingToSet.has(c.id)).map((c) => c.id);
        const fromSurvSet = new Set(fromSurvOrder);
        const toSurvOrder = toColsSnapshot.filter((c) => fromSurvSet.has(c.id)).map((c) => c.id);
        let orderPermuted = fromSurvOrder.length === toSurvOrder.length;
        if (orderPermuted) {
          orderPermuted = false;
          for (let k = 0; k < fromSurvOrder.length; k++) {
            if (fromSurvOrder[k] !== toSurvOrder[k]) {
              orderPermuted = true;
              break;
            }
          }
        }
        if (orderPermuted) {
          for (const colId of movedColIds) {
            if (colOps.has(colId) || canceledColIds.has(colId)) continue;
            const fromIdx = fromColsSnapshot.findIndex((c) => c.id === colId);
            const toIdx = toColsSnapshot.findIndex((c) => c.id === colId);
            if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) continue;
            const snapCol = toColsSnapshot[toIdx];
            const effName = snapCol?.name || '';
            const toLetter = colIdxToLetters(toIdx);
            const fromLetter = colIdxToLetters(fromIdx);
            const label = effName ? `Col ${toLetter} (${effName})` : `Col ${toLetter}`;
            items.push({
              target: label,
              colName: effName,
              kind: 'moveColumn',
              left: `Col ${fromLetter}`,
              right: `Col ${toLetter}`,
              viewRow: -1,
              col: toIdx,
            });
          }
        }
      }
      if (movedRowIds.size > 0) {
        const fromView = getViewStateAtHistoryIndex(from);
        const toView = getViewStateAtHistoryIndex(to);
        const lookupRowIdx = (vs, rid) => {
          if (vs.indexMap !== null) {
            const hit = vs.indexMap.get(rid);
            return hit !== undefined ? hit : -1;
          }
          if (isVirtualTailRowId(rid)) {
            const off = virtualTailOffset(rid);
            return off >= vs.tailBase ? vs.baseCount + (off - vs.tailBase) : -1;
          }
          if (!isInsertedRowId(rid)) {
            return rid >= 0 && rid < vs.baseCount ? rid : -1;
          }
          return -1;
        };
        const hasOtherRowStruct = rowOps.size > 0 || canceledRowIds.size > 0;
        let fromSurvRank = null;
        let toSurvRank = null;
        if (hasOtherRowStruct) {
          const isBothLive = (rid) => isRowLiveAtLiveness(rid, fromLiveness) && isRowLiveAtLiveness(rid, toLiveness);
          fromSurvRank = new Map();
          toSurvRank = new Map();
          let rF = 0;
          const fLen = fromView.baseCount;
          for (let i = 0; i < fLen; i++) {
            const rid = fromView.viewMap !== null ? fromView.viewMap[i] : i;
            if (isBothLive(rid)) {
              if (movedRowIds.has(rid)) fromSurvRank.set(rid, rF);
              rF++;
            }
          }
          let rT = 0;
          const tLen = toView.baseCount;
          for (let i = 0; i < tLen; i++) {
            const rid = toView.viewMap !== null ? toView.viewMap[i] : i;
            if (isBothLive(rid)) {
              if (movedRowIds.has(rid)) toSurvRank.set(rid, rT);
              rT++;
            }
          }
        }
        const activeMoves = [];
        for (const rid of movedRowIds) {
          if (rowOps.has(rid) || canceledRowIds.has(rid)) continue;
          if (!isRowLiveAtLiveness(rid, fromLiveness) || !isRowLiveAtLiveness(rid, toLiveness)) continue;
          const fromIdx = lookupRowIdx(fromView, rid);
          const toIdx = lookupRowIdx(toView, rid);
          if (fromIdx < 0 || toIdx < 0) continue;
          if (hasOtherRowStruct) {
            const fRank = fromSurvRank.get(rid);
            const tRank = toSurvRank.get(rid);
            if (fRank === undefined || tRank === undefined || fRank === tRank) continue;
          } else if (fromIdx === toIdx) {
            continue;
          }
          activeMoves.push({ rid, fromIdx, toIdx });
        }
        activeMoves.sort((a, b) => a.toIdx - b.toIdx);
        if (activeMoves.length <= 16) {
          for (let m = 0; m < activeMoves.length; m++) {
            const mv = activeMoves[m];
            items.push({
              target: `Row ${mv.toIdx + 1}`,
              colName: '',
              kind: 'moveRow',
              left: `Row ${mv.fromIdx + 1}`,
              right: `Row ${mv.toIdx + 1}`,
              viewRow: mv.toIdx,
              col: 0,
            });
          }
        } else {
          let runStart = 0;
          while (runStart < activeMoves.length) {
            let runEnd = runStart;
            while (
              runEnd + 1 < activeMoves.length &&
              activeMoves[runEnd + 1].toIdx === activeMoves[runEnd].toIdx + 1 &&
              activeMoves[runEnd + 1].fromIdx === activeMoves[runEnd].fromIdx + 1
            ) {
              runEnd++;
            }
            const first = activeMoves[runStart];
            const last = activeMoves[runEnd];
            if (runStart === runEnd) {
              items.push({
                target: `Row ${first.toIdx + 1}`,
                colName: '',
                kind: 'moveRow',
                left: `Row ${first.fromIdx + 1}`,
                right: `Row ${first.toIdx + 1}`,
                viewRow: first.toIdx,
                col: 0,
              });
            } else {
              items.push({
                target: `Rows ${first.toIdx + 1}–${last.toIdx + 1}`,
                colName: '',
                kind: 'moveRow',
                left: `Rows ${first.fromIdx + 1}–${last.fromIdx + 1}`,
                right: `Rows ${first.toIdx + 1}–${last.toIdx + 1}`,
                viewRow: first.toIdx,
                col: 0,
              });
            }
            runStart = runEnd + 1;
          }
        }
      }
      if (sortedRowMoveItems.length > 0) {
        for (let i = 0; i < sortedRowMoveItems.length; i++) {
          const sm = sortedRowMoveItems[i];
          if (sm.rowId >= 0 && (rowOps.has(sm.rowId) || canceledRowIds.has(sm.rowId))) continue;
          items.push({
            target: sm.target,
            colName: '',
            kind: 'moveRow',
            left: sm.left,
            right: sm.right,
            viewRow: sm.viewRow,
            col: 0,
          });
        }
      }
      for (const rec of renameChanges.values()) {
        if (canceledColIds.has(rec.colId) || colOps.has(rec.colId) || !endpointColIdSet.has(rec.colId)) continue;
        if (rec.firstLeft === rec.lastRight) continue;
        let colIdx = resolveDiffCol(rec.colId, -1);
        if (colIdx < 0) colIdx = colsSnapshot.findIndex((c) => c.id === rec.colId);
        const target = colIdx >= 0 ? `Header ${colIdxToLetters(colIdx)}` : 'Header';
        items.push({
          target,
          colName: rec.lastRight,
          kind: 'renameColumn',
          left: rec.firstLeft,
          right: rec.lastRight,
          viewRow: -1,
          col: colIdx >= 0 ? colIdx : 0,
        });
      }
      for (const rec of rowOps.values()) {
        const isInsert = rec.op === 'insert';
        items.push({
          kind: isInsert ? 'insertRow' : 'deleteRow',
          rowId: rec.rowId,
          viewRow: resolveRefViewRow(rec.rowId, rec.viewRow),
          asEntry: gran === 'entry',
          changedCols: null,
          baselineHistIdx: isInsert ? to : from,
          previewCols: isInsert ? toColsSnapshot : fromColsSnapshot,
        });
      }

      // Prune netBitmapOps for canceled/structural columns and deleted/canceled rows
      for (const cid of canceledColIds) netBitmapOps.delete(cid);
      for (const cid of colOps.keys()) netBitmapOps.delete(cid);
      for (const cid of netBitmapOps.keys()) {
        if (!endpointColIdSet.has(cid)) netBitmapOps.delete(cid);
      }
      for (const [colId, bmRec] of netBitmapOps.entries()) {
        for (const rid of canceledRowIds) clearBit(bmRec.bits, rid);
        for (const rid of rowOps.keys()) clearBit(bmRec.bits, rid);
        bmRec.resolvedCol = resolveDiffCol(colId, bmRec.col ?? 0);
      }

      const isDeletedColOp = (cid) => {
        const opRec = colOps.get(cid);
        if (!opRec) return false;
        return !destColIdSet.has(cid) && opRec.op === 'delete';
      };

      if (gran === 'entry') {
        const entryGroups = new Map();
        const rowOpById = new Map();
        const extraColIds = new Map();
        let earlierMaxNamedIdx = -1;
        for (let i = 0; i < earlierColsState.cols.length; i++) {
          if (earlierColsState.cols[i].name && String(earlierColsState.cols[i].name).trim() !== '') {
            earlierMaxNamedIdx = i;
          }
        }
        const minBlankColsEarlier = store._isBlankSheet ? Math.min(earlierColsState.cols.length, 8) : 1;
        const earlierUsedCount = Math.min(
          earlierColsState.cols.length,
          Math.max(minBlankColsEarlier, earlierColsState.baseColCount, earlierMaxNamedIdx + 1)
        );
        for (let c = 0; c < earlierUsedCount; c++) {
          const ec = earlierColsState.cols[c];
          if (!laterColIds.includes(ec.id)) {
            extraColIds.set(ec.id, c);
          }
        }
        let maxChangedColIdx = -1;
        for (let i = 0; i < items.length; i++) {
          if (items[i].asEntry) rowOpById.set(items[i].rowId, items[i]);
        }
        for (const rec of cellChanges.values()) {
          if (canceledColIds.has(rec.colId) || canceledRowIds.has(rec.rowId) || isDeletedColOp(rec.colId)) continue;
          if (!endpointColIdSet.has(rec.colId) || !isRowLiveAtEitherEndpoint(rec.rowId)) continue;
          if (rec.firstLeft === rec.lastRight) continue;
          const resolvedCol = resolveDiffCol(rec.colId, rec.col ?? 0);
          if (resolvedCol > maxChangedColIdx) maxChangedColIdx = resolvedCol;
          extraColIds.set(rec.colId, resolvedCol);
          const existingRowOp = rowOpById.get(rec.rowId);
          if (existingRowOp) {
            if (!existingRowOp.changedCols) existingRowOp.changedCols = new Map();
            existingRowOp.changedCols.set(rec.colId, {
              col: resolvedCol,
              left: rec.firstLeft,
              right: rec.lastRight,
            });
            continue;
          }
          let group = entryGroups.get(rec.rowId);
          if (!group) {
            group = {
              kind: 'entry',
              asEntry: true,
              rowId: rec.rowId,
              viewRow: resolveRefViewRow(rec.rowId, rec.viewRow),
              changedCols: new Map(),
            };
            entryGroups.set(rec.rowId, group);
          }
          group.changedCols.set(rec.colId, {
            col: resolvedCol,
            left: rec.firstLeft,
            right: rec.lastRight,
          });
        }

        // Fold any bitmap-cleared columns that overlap with explicit entryGroups rows into those rows
        if (netBitmapOps.size > 0) {
          for (const [colId, bmRec] of netBitmapOps.entries()) {
            if (bmRec.resolvedCol > maxChangedColIdx) maxChangedColIdx = bmRec.resolvedCol;
            extraColIds.set(colId, bmRec.resolvedCol);
            for (const [rid, group] of entryGroups.entries()) {
              if (clearBit(bmRec.bits, rid)) {
                const initVal = resolveInitialValueAtStep(rid, colId, reverse ? to : from);
                group.changedCols.set(colId, {
                  col: bmRec.resolvedCol,
                  left: reverse ? '' : initVal,
                  right: reverse ? initVal : '',
                });
              }
            }
          }
          let maxBitLen = 0;
          const colList = [];
          for (const [colId, bmRec] of netBitmapOps.entries()) {
            if (bmRec.bits && bmRec.bits.length > maxBitLen) maxBitLen = bmRec.bits.length;
            colList.push({ colId, resolvedCol: bmRec.resolvedCol, bits: bmRec.bits });
          }
          if (maxBitLen > 0) {
            const uBits = new Uint8Array(maxBitLen);
            for (let i = 0; i < colList.length; i++) {
              const b = colList[i].bits;
              for (let j = 0; j < b.length; j++) uBits[j] |= b[j];
            }
            const { prefix, totalSet } = buildBitmapPopIndex(uBits);
            if (totalSet > 0) {
              virtualEntryUnionBits = uBits;
              virtualEntryUnionPrefix = prefix;
              virtualEntryColList = colList;
              virtualCount = totalSet;
            }
          }
        }

        const orderedGroups = Array.from(entryGroups.values()).sort((a, b) => ((a.viewRow ?? 0) - (b.viewRow ?? 0)) || (a.rowId - b.rowId));
        for (let i = 0; i < orderedGroups.length; i++) {
          items.push(orderedGroups[i]);
        }
        entryCols = store._buildEntryDiffColumns(colsSnapshot, colMap, extraColIds, maxChangedColIdx, laterColsState.baseColCount);
      } else {
        for (const rec of cellChanges.values()) {
          if (canceledColIds.has(rec.colId) || canceledRowIds.has(rec.rowId) || isDeletedColOp(rec.colId) || rowOps.has(rec.rowId)) continue;
          if (!endpointColIdSet.has(rec.colId) || !isRowLiveAtEitherEndpoint(rec.rowId)) continue;
          if (rec.firstLeft === rec.lastRight) continue;
          const resolvedCol = resolveDiffCol(rec.colId, rec.col ?? 0);
          items.push({
            kind: 'cell',
            rowId: rec.rowId,
            colId: rec.colId,
            viewRow: resolveRefViewRow(rec.rowId, rec.viewRow),
            col: resolvedCol,
            left: rec.firstLeft,
            right: rec.lastRight,
            leftHistIdx: rec.leftHistIdx,
            rightHistIdx: rec.rightHistIdx,
          });
        }

        if (netBitmapOps.size > 0) {
          const segs = [];
          let vTotal = 0;
          for (const [colId, bmRec] of netBitmapOps.entries()) {
            const { prefix, totalSet } = buildBitmapPopIndex(bmRec.bits);
            if (totalSet === 0) continue;
            segs.push({
              colId,
              resolvedCol: bmRec.resolvedCol,
              bits: bmRec.bits,
              prefix,
              count: totalSet,
              startOffset: vTotal,
            });
            vTotal += totalSet;
          }
          if (vTotal > 0) {
            virtualCellSegments = segs;
            virtualCount = vTotal;
          }
        }
      }

      cellChanges.clear();
      explicitRowsByCol.clear();
      netBitmapOps.clear();
      renameChanges.clear();
      rowOps.clear();
      colOps.clear();
      movedColIds.clear();
      sortedRowMoveItems.length = 0;
      canceledRowIds.clear();
      canceledColIds.clear();
      foldedItems = items;
    };

    const getVirtualRowIdAt = (vIdx) => {
      if (gran === 'entry') {
        return selectKthSetBit(virtualEntryUnionBits, virtualEntryUnionPrefix, vIdx);
      }
      if (!virtualCellSegments) return -1;
      for (let i = 0; i < virtualCellSegments.length; i++) {
        const s = virtualCellSegments[i];
        if (vIdx >= s.startOffset && vIdx < s.startOffset + s.count) {
          return selectKthSetBit(s.bits, s.prefix, vIdx - s.startOffset);
        }
      }
      return -1;
    };

    const makeVirtualItemAt = (vIdx) => {
      if (gran === 'entry') {
        const rowId = selectKthSetBit(virtualEntryUnionBits, virtualEntryUnionPrefix, vIdx);
        if (rowId < 0) return null;
        const changedCols = new Map();
        for (let i = 0; i < virtualEntryColList.length; i++) {
          const cm = virtualEntryColList[i];
          if (!isBitSet(cm.bits, rowId)) continue;
          const initVal = resolveInitialValueAtStep(rowId, cm.colId, reverse ? to : from);
          changedCols.set(cm.colId, {
            col: cm.resolvedCol,
            left: reverse ? '' : initVal,
            right: reverse ? initVal : '',
          });
        }
        return {
          asEntry: true,
          kind: 'entry',
          rowId,
          viewRow: resolveViewRowForRowId(rowId),
          changedCols,
        };
      }
      let seg = null;
      for (let i = 0; i < virtualCellSegments.length; i++) {
        const s = virtualCellSegments[i];
        if (vIdx >= s.startOffset && vIdx < s.startOffset + s.count) {
          seg = s;
          break;
        }
      }
      if (!seg) return null;
      const rowId = selectKthSetBit(seg.bits, seg.prefix, vIdx - seg.startOffset);
      if (rowId < 0) return null;
      const initVal = resolveInitialValueAtStep(rowId, seg.colId, reverse ? to : from);
      return {
        kind: 'cell',
        rowId,
        colId: seg.colId,
        viewRow: resolveViewRowForRowId(rowId),
        col: seg.resolvedCol,
        left: reverse ? '' : initVal,
        right: reverse ? initVal : '',
        leftHistIdx: from,
        rightHistIdx: to,
      };
    };

    const getItemAt = (globalIdx) => {
      if (!foldedItems) return null;
      if (globalIdx < foldedItems.length) return foldedItems[globalIdx];
      const vIdx = globalIdx - foldedItems.length;
      if (vIdx >= 0 && vIdx < virtualCount) return makeVirtualItemAt(vIdx);
      return null;
    };

    const session = {
      fromIndex: from,
      toIndex: to,
      granularity: gran,
      ready: false,
      progress: 0,
      totalChanges: 0,
      unhydratedSearchSkipped: false,
      getEntryColumns() {
        return entryCols;
      },
      advance(budgetMs = 6, maxOps = 4000) {
        if (session.ready) {
          return { done: true, progress: 1, totalChanges: session.totalChanges };
        }
        const t0 = nowMs();
        let ops = 0;

        while (stepCursor < stepIndices.length && ops < maxOps) {
          const curStepIdx = stepIndices[stepCursor];
          const entry = all[curStepIdx];
          if (!entry) {
            stepCursor++;
            subPhase = 0;
            itemCursor = 0;
            continue;
          }

          if (entry.type === 'cells') {
            const list = entry.changes || [];
            while (itemCursor < list.length && ops < maxOps) {
              const listIdx = reverse ? (list.length - 1 - itemCursor) : itemCursor;
              itemCursor++;
              recordCellChange(list[listIdx], curStepIdx);
              ops++;
              doneOps++;
              if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
            }
            if (itemCursor >= list.length) {
              stepCursor++;
              subPhase = 0;
              itemCursor = 0;
            } else if (nowMs() - t0 >= budgetMs) {
              break;
            }
          } else if (entry.type === 'pasteBlock') {
            const slots = entry.appliedSlots || [];
            const pCols = entry.colCount || 1;
            while (itemCursor < slots.length && ops < maxOps) {
              const idx = reverse ? (slots.length - 1 - itemCursor) : itemCursor;
              itemCursor++;
              const slot = slots[idx];
              const rOff = (slot / pCols) | 0;
              const cOff = slot - rOff * pCols;
              const prevRec = entry.prevBySlot ? entry.prevBySlot.get(slot) : undefined;
              recordCellChange(
                {
                  rowId: entry.rowIds[rOff],
                  colId: entry.colIds[cOff],
                  prev: prevRec && prevRec.hadPrev ? prevRec.prev : undefined,
                  next: entry.nextValues[idx],
                  hadPrev: Boolean(prevRec && prevRec.hadPrev),
                  prevClearedByBitmap: Boolean(prevRec && prevRec.prevClearedByBitmap),
                  viewRow: (entry.startViewRow || 0) + rOff,
                  col: entry.colIndices ? entry.colIndices[cOff] : ((entry.startCol || 0) + cOff),
                },
                curStepIdx
              );
              ops++;
              doneOps++;
              if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
            }
            if (itemCursor >= slots.length) {
              stepCursor++;
              subPhase = 0;
              itemCursor = 0;
            } else if (nowMs() - t0 >= budgetMs) {
              break;
            }
          } else if (entry.type === 'clearColBitmap') {
            const colEntries = entry.colEntries || [];
            for (let cIdx = 0; cIdx < colEntries.length; cIdx++) {
              const ce = colEntries[cIdx];
              const prevEdits = ce.prevEdits || [];
              const prevEditRowIds = prevEdits.length > 0 ? new Set() : null;
              for (let j = 0; j < prevEdits.length; j++) {
                const pe = prevEdits[reverse ? (prevEdits.length - 1 - j) : j];
                prevEditRowIds.add(pe.rowId);
                recordCellChange({
                  rowId: pe.rowId,
                  colId: ce.colId,
                  prev: pe.prevVal,
                  next: '',
                  hadPrev: true,
                  viewRow: pe.viewRow ?? pe.rowId,
                  col: ce.col ?? 0,
                }, curStepIdx);
                ops++;
                doneOps++;
              }
              const bits = ce.deltaBits;
              if (bits && bits.length > 0) {
                const expSet = explicitRowsByCol.get(ce.colId);
                if (expSet && expSet.size > 0) {
                  for (const rid of expSet) {
                    if (prevEditRowIds && prevEditRowIds.has(rid)) continue;
                    if (isBitSet(bits, rid)) {
                      const existing = cellChanges.get(`${rid}:${ce.colId}`);
                      if (existing) {
                        existing.lastRight = reverse
                          ? resolveInitialValueAtStep(rid, ce.colId, curStepIdx)
                          : '';
                        existing.rightHistIdx = reverse ? curStepIdx : to;
                      }
                    }
                  }
                }
                let bmRec = netBitmapOps.get(ce.colId);
                if (!bmRec) {
                  const copy = new Uint8Array(bits.length);
                  copy.set(bits);
                  bmRec = { bits: copy, col: ce.col ?? 0 };
                  netBitmapOps.set(ce.colId, bmRec);
                } else {
                  if (bmRec.bits.length < bits.length) {
                    const grown = new Uint8Array(bits.length);
                    grown.set(bmRec.bits);
                    bmRec.bits = grown;
                  }
                  const dst = bmRec.bits;
                  for (let b = 0; b < bits.length; b++) {
                    dst[b] |= bits[b];
                  }
                }
                if (expSet && expSet.size > 0) {
                  for (const rid of expSet) {
                    clearBit(bmRec.bits, rid);
                  }
                }
              }
              ops++;
              doneOps++;
            }
            stepCursor++;
            subPhase = 0;
            itemCursor = 0;
          } else if (entry.type === 'deleteRows') {
            if (subPhase === 0) {
              if (reverse && Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
                for (let j = entry.formulaRewrites.length - 1; j >= 0; j--) {
                  const fr = entry.formulaRewrites[j];
                  recordCellChange({
                    rowId: fr.rowId,
                    colId: fr.colId,
                    prev: fr.prevVal,
                    next: fr.nextVal,
                    hadPrev: true,
                    viewRow: resolveViewRowForRowId(fr.rowId),
                    col: resolveDiffCol(fr.colId, 0),
                  }, curStepIdx);
                }
              }
              subPhase = 1;
              itemCursor = 0;
            }
            if (subPhase === 1) {
              const tailList = (entry.tailCellDeltas && entry.tailCellDeltas.length > 0)
                ? entry.tailCellDeltas
                : (entry.tailCleared || []);
              while (itemCursor < tailList.length && ops < maxOps) {
                const tcIdx = reverse ? (tailList.length - 1 - itemCursor) : itemCursor;
                itemCursor++;
                const tc = tailList[tcIdx];
                recordCellChange({
                  ...tc,
                  viewRow: resolveViewRowForRowId(tc.rowId),
                }, curStepIdx);
                ops++;
                doneOps++;
                if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
              }
              if (itemCursor >= tailList.length) {
                subPhase = 2;
                itemCursor = 0;
              } else if (nowMs() - t0 >= budgetMs) {
                break;
              }
            }
            if (subPhase === 2) {
              const baseList = entry.entries || [];
              while (itemCursor < baseList.length && ops < maxOps) {
                const be = baseList[itemCursor++];
                const canonicalBeRow = be.unsortedIdx >= 0 ? be.unsortedIdx : (be.unfilteredIdx >= 0 ? be.unfilteredIdx : (be.viewRow ?? 0));
                recordRowOp(be.rowId, reverse ? 'insert' : 'delete', canonicalBeRow);
                ops++;
                doneOps++;
                if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
              }
              if (itemCursor >= baseList.length) {
                if (!reverse && Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
                  for (let j = 0; j < entry.formulaRewrites.length; j++) {
                    const fr = entry.formulaRewrites[j];
                    recordCellChange({
                      rowId: fr.rowId,
                      colId: fr.colId,
                      prev: fr.prevVal,
                      next: fr.nextVal,
                      hadPrev: true,
                      viewRow: resolveViewRowForRowId(fr.rowId),
                      col: resolveDiffCol(fr.colId, 0),
                    }, curStepIdx);
                  }
                }
                stepCursor++;
                subPhase = 0;
                itemCursor = 0;
              } else if (nowMs() - t0 >= budgetMs) {
                break;
              }
            }
          } else {
            switch (entry.type) {
              case 'insertRow': {
                const canonicalInsRow = (typeof entry.unfilteredInsAt === 'number' && entry.unfilteredInsAt >= 0) ? entry.unfilteredInsAt : (entry.atViewRow ?? 0);
                recordRowOp(entry.rowId, reverse ? 'delete' : 'insert', canonicalInsRow);
                break;
              }
              case 'insertColumn': {
                const colId = entry.colDef?.id ?? `col:${entry.atCol}`;
                recordColOp(colId, reverse ? 'delete' : 'insert', entry.atCol ?? 0, entry.colDef?.name || '');
                break;
              }
              case 'deleteColumn': {
                const colId = entry.colDef?.id ?? `col:${entry.atCol}`;
                recordColOp(colId, reverse ? 'insert' : 'delete', entry.atCol ?? 0, entry.colDef?.name || '');
                break;
              }
              case 'deleteColumns': {
                const items = entry.items || [];
                const baseAt = entry.atCol ?? 0;
                for (let j = 0; j < items.length; j++) {
                  const cd = items[j]?.colDef;
                  const colId = cd?.id ?? `col:${baseAt + j}`;
                  recordColOp(colId, reverse ? 'insert' : 'delete', baseAt + j, cd?.name || '');
                }
                break;
              }
              case 'renameColumn': {
                const stepLeft = reverse ? (entry.nextName ?? '') : (entry.prevName ?? '');
                const stepRight = reverse ? (entry.prevName ?? '') : (entry.nextName ?? '');
                const existing = renameChanges.get(entry.colId);
                if (!existing) {
                  renameChanges.set(entry.colId, { firstLeft: stepLeft, lastRight: stepRight, colId: entry.colId });
                } else {
                  existing.lastRight = stepRight;
                }
                break;
              }
              case 'moveColumns': {
                const ids = entry.movedColIds || [];
                for (let j = 0; j < ids.length; j++) {
                  movedColIds.add(ids[j]);
                }
                break;
              }
              case 'moveRows': {
                if (!entry.sortedOnly && entry.movedRowIds) {
                  const ids = entry.movedRowIds;
                  for (let j = 0; j < ids.length; j++) {
                    movedRowIds.add(ids[j]);
                  }
                } else if (entry.sortedOnly) {
                  const cnt = Math.max(1, entry.count | 0);
                  const srcStart = (reverse ? entry.toRow : entry.fromRow) | 0;
                  const dstStart = (reverse ? entry.fromRow : entry.toRow) | 0;
                  if (srcStart !== dstStart) {
                    if (cnt === 1) {
                      const rid = entry.movedRowIds && entry.movedRowIds.length > 0 ? entry.movedRowIds[0] : -1;
                      sortedRowMoveItems.push({
                        rowId: rid,
                        target: `Row ${dstStart + 1}`,
                        left: `Row ${srcStart + 1}`,
                        right: `Row ${dstStart + 1}`,
                        viewRow: dstStart,
                      });
                    } else {
                      sortedRowMoveItems.push({
                        rowId: -1,
                        target: `Rows ${dstStart + 1}–${dstStart + cnt}`,
                        left: `Rows ${srcStart + 1}–${srcStart + cnt}`,
                        right: `Rows ${dstStart + 1}–${dstStart + cnt}`,
                        viewRow: dstStart,
                      });
                    }
                  }
                }
                break;
              }
              case 'copyColumns': {
                const oldItems = entry.oldItems || [];
                const newItems = entry.newItems || [];
                const baseAt = entry.atCol ?? 0;
                for (let j = 0; j < oldItems.length; j++) {
                  const ocd = oldItems[j]?.colDef;
                  if (ocd && (!ocd.isTrailing || ocd.name || ocd.origCol >= 0 || ocd.concatSpec)) {
                    recordColOp(ocd.id, reverse ? 'insert' : 'delete', baseAt + j, ocd.name || '');
                  }
                }
                for (let j = 0; j < newItems.length; j++) {
                  const ncd = newItems[j]?.colDef;
                  if (ncd) {
                    recordColOp(ncd.id, reverse ? 'delete' : 'insert', baseAt + j, ncd.name || '');
                  }
                }
                break;
              }
              case 'concatColumns': {
                if (entry.mode === 'replace') {
                  const items = entry.items || [];
                  const baseAt = entry.atCol ?? 0;
                  for (let j = 0; j < items.length; j++) {
                    const cd = items[j]?.colDef;
                    if (cd) {
                      recordColOp(cd.id, reverse ? 'insert' : 'delete', baseAt + j, cd.name || '');
                    }
                  }
                }
                if (entry.newColDef) {
                  recordColOp(entry.newColDef.id, reverse ? 'delete' : 'insert', entry.atCol ?? 0, entry.newColDef.name || '');
                  if (entry.scopedRange && Array.isArray(entry.newColEdits)) {
                    const colId = entry.newColDef.id;
                    const resolvedAt = entry.atCol ?? 0;
                    for (let j = 0; j < entry.newColEdits.length; j++) {
                      const ne = entry.newColEdits[reverse ? (entry.newColEdits.length - 1 - j) : j];
                      recordCellChange({
                        rowId: ne.rowId,
                        colId,
                        prev: '',
                        next: ne.val,
                        hadPrev: true,
                        viewRow: resolveViewRowForRowId(ne.rowId),
                        col: resolvedAt,
                      }, curStepIdx);
                    }
                  }
                }
                break;
              }
              case 'splitColumn': {
                const baseAt = entry.atCol ?? 0;
                if (entry.mode === 'replace' && entry.oldItem?.colDef) {
                  const ocd = entry.oldItem.colDef;
                  recordColOp(ocd.id, reverse ? 'insert' : 'delete', baseAt, ocd.name || '');
                }
                const newDefs = entry.newColDefs || [];
                const colOffsetById = new Map();
                for (let j = 0; j < newDefs.length; j++) {
                  const ncd = newDefs[j];
                  if (ncd) {
                    colOffsetById.set(ncd.id, baseAt + j);
                    recordColOp(ncd.id, reverse ? 'delete' : 'insert', baseAt + j, ncd.name || '');
                  }
                }
                if (entry.scopedRange && Array.isArray(entry.newEdits)) {
                  for (let j = 0; j < entry.newEdits.length; j++) {
                    const ne = entry.newEdits[reverse ? (entry.newEdits.length - 1 - j) : j];
                    recordCellChange({
                      rowId: ne.rowId,
                      colId: ne.colId,
                      prev: '',
                      next: ne.val,
                      hadPrev: true,
                      viewRow: resolveViewRowForRowId(ne.rowId),
                      col: colOffsetById.get(ne.colId) ?? baseAt,
                    }, curStepIdx);
                  }
                }
                break;
              }
              case 'caseTransformCols': {
                const oldItems = entry.oldItems || [];
                const newItems = entry.newItems || [];
                for (let j = 0; j < oldItems.length; j++) {
                  const ocd = oldItems[j]?.colDef;
                  if (ocd) {
                    recordColOp(ocd.id, reverse ? 'insert' : 'delete', oldItems[j].colIdx ?? 0, ocd.name || '');
                  }
                }
                for (let j = 0; j < newItems.length; j++) {
                  const ncd = newItems[j]?.colDef;
                  if (ncd) {
                    recordColOp(ncd.id, reverse ? 'delete' : 'insert', newItems[j].colIdx ?? 0, ncd.name || '');
                  }
                }
                break;
              }
              case 'compound':
              case 'headerRowMode': {
                const renames = entry.colRenames || [];
                for (let j = 0; j < renames.length; j++) {
                  const r = renames[j];
                  const stepLeft = reverse ? (r.nextName ?? '') : (r.prevName ?? '');
                  const stepRight = reverse ? (r.prevName ?? '') : (r.nextName ?? '');
                  const existing = renameChanges.get(r.colId);
                  if (!existing) {
                    renameChanges.set(r.colId, { firstLeft: stepLeft, lastRight: stepRight, colId: r.colId });
                  } else {
                    existing.lastRight = stepRight;
                  }
                }
                const subs = entry.subEntries || [];
                for (let si = 0; si < subs.length; si++) {
                  const se = subs[reverse ? (subs.length - 1 - si) : si];
                  if (!se) continue;
                  if (se.type === 'insertRow') {
                    const canonicalInsRow = (typeof se.unfilteredInsAt === 'number' && se.unfilteredInsAt >= 0) ? se.unfilteredInsAt : (se.atViewRow ?? 0);
                    recordRowOp(se.rowId, reverse ? 'delete' : 'insert', canonicalInsRow);
                  } else if (se.type === 'insertColumn') {
                    const colId = se.colDef?.id ?? `col:${se.atCol}`;
                    recordColOp(colId, reverse ? 'delete' : 'insert', se.atCol ?? 0, se.colDef?.name || '');
                  } else if (se.type === 'cells') {
                    const chList = se.changes || [];
                    for (let ci = 0; ci < chList.length; ci++) {
                      const ch = chList[reverse ? (chList.length - 1 - ci) : ci];
                      recordCellChange(ch, curStepIdx);
                    }
                  } else if (se.type === 'pasteBlock') {
                    const slots = se.appliedSlots || [];
                    const pCols = se.colCount || 1;
                    for (let pi = 0; pi < slots.length; pi++) {
                      const idx = reverse ? (slots.length - 1 - pi) : pi;
                      const slot = slots[idx];
                      const rOff = (slot / pCols) | 0;
                      const cOff = slot - rOff * pCols;
                      const prevRec = se.prevBySlot ? se.prevBySlot.get(slot) : undefined;
                      recordCellChange({
                        rowId: se.rowIds[rOff],
                        colId: se.colIds[cOff],
                        prev: prevRec && prevRec.hadPrev ? prevRec.prev : undefined,
                        next: se.nextValues[idx],
                        hadPrev: Boolean(prevRec && prevRec.hadPrev),
                        prevClearedByBitmap: Boolean(prevRec && prevRec.prevClearedByBitmap),
                        viewRow: (se.startViewRow || 0) + rOff,
                        col: se.colIndices ? se.colIndices[cOff] : ((se.startCol || 0) + cOff),
                      }, curStepIdx);
                    }
                  } else if (se.type === 'deleteRows') {
                    const tList = (se.tailCellDeltas && se.tailCellDeltas.length > 0) ? se.tailCellDeltas : (se.tailCleared || []);
                    for (let ti = 0; ti < tList.length; ti++) {
                      const tc = tList[reverse ? (tList.length - 1 - ti) : ti];
                      recordCellChange(tc, curStepIdx);
                    }
                    const bList = se.entries || [];
                    for (let bi = 0; bi < bList.length; bi++) {
                      const be = bList[bi];
                      const canonicalBeRow = be.unsortedIdx >= 0 ? be.unsortedIdx : (be.unfilteredIdx >= 0 ? be.unfilteredIdx : (be.viewRow ?? 0));
                      recordRowOp(be.rowId, reverse ? 'insert' : 'delete', canonicalBeRow);
                    }
                  }
                  if (Array.isArray(se.formulaRewrites) && se.formulaRewrites.length > 0) {
                    for (let fi = 0; fi < se.formulaRewrites.length; fi++) {
                      const fr = se.formulaRewrites[reverse ? (se.formulaRewrites.length - 1 - fi) : fi];
                      recordCellChange({
                        rowId: fr.rowId,
                        colId: fr.colId,
                        prev: fr.prevVal,
                        next: fr.nextVal,
                        hadPrev: true,
                        viewRow: resolveViewRowForRowId(fr.rowId),
                        col: resolveDiffCol(fr.colId, 0),
                      }, curStepIdx);
                    }
                  }
                }
                break;
              }
            }
            if (Array.isArray(entry.srcChanges) && entry.srcChanges.length > 0) {
              for (let j = 0; j < entry.srcChanges.length; j++) {
                const sc = entry.srcChanges[reverse ? (entry.srcChanges.length - 1 - j) : j];
                recordCellChange({
                  ...sc,
                  viewRow: resolveViewRowForRowId(sc.rowId),
                  col: resolveDiffCol(sc.colId, sc.col ?? 0),
                }, curStepIdx);
              }
            }
            if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
              for (let j = 0; j < entry.formulaRewrites.length; j++) {
                const fr = entry.formulaRewrites[reverse ? (entry.formulaRewrites.length - 1 - j) : j];
                recordCellChange({
                  rowId: fr.rowId,
                  colId: fr.colId,
                  prev: fr.prevVal,
                  next: fr.nextVal,
                  hadPrev: true,
                  viewRow: resolveViewRowForRowId(fr.rowId),
                  col: resolveDiffCol(fr.colId, 0),
                }, curStepIdx);
              }
            }
            ops++;
            doneOps++;
            stepCursor++;
            subPhase = 0;
            itemCursor = 0;
          }

          if (nowMs() - t0 >= budgetMs) break;
        }

        if (stepCursor >= stepIndices.length) {
          finalizeFolded();
          session.ready = true;
          session.progress = 1;
          session.totalChanges = foldedItems.length + virtualCount;
        } else {
          session.progress = totalOps > 0 ? Math.min(0.99, doneOps / totalOps) : 0;
        }

        return {
          done: session.ready,
          progress: session.progress,
          totalChanges: session.totalChanges,
        };
      },
      getSlice(offset, limit) {
        if (!foldedItems) return [];
        const totalLen = foldedItems.length + virtualCount;
        const start = Math.max(0, offset | 0);
        const end = Math.min(totalLen, start + Math.max(0, limit | 0));
        const out = new Array(Math.max(0, end - start));
        for (let i = start; i < end; i++) {
          out[i - start] = store._resolveDiffRow(getItemAt(i), colMap, colsSnapshot, all, to, entryCols, searchTempPages, from, fromColIdSet, toColIdSet);
        }
        return out;
      },
      getByIndices(indices, offset, limit) {
        if (!foldedItems) return [];
        const start = Math.max(0, offset | 0);
        const end = Math.min(indices.length, start + Math.max(0, limit | 0));
        const out = new Array(Math.max(0, end - start));
        for (let i = start; i < end; i++) {
          out[i - start] = store._resolveDiffRow(getItemAt(indices[i]), colMap, colsSnapshot, all, to, entryCols, searchTempPages, from, fromColIdSet, toColIdSet);
        }
        return out;
      },
      filterChunk(queryLower, cursor, budgetMs = 6, maxOps = 4000) {
        if (!cursor.matches) cursor.matches = [];
        if (!foldedItems) return { done: false, scanned: 0, total: 0 };
        let pos = cursor.pos | 0;
        const total = foldedItems.length + virtualCount;
        const t0 = nowMs();
        let ops = 0;
        while (pos < total && ops < maxOps) {
          const row = store._resolveDiffRow(getItemAt(pos), colMap, colsSnapshot, all, to, entryCols, searchTempPages, from, fromColIdSet, toColIdSet);
          if (
            row &&
            !row.noOp &&
            !(row.kind === 'cell' && !row.needsBacking && row.left === row.right) &&
            !(row.asEntry && row.kind === 'entry' && !row.needsBacking && row.changedCount === 0) &&
            store._matchDiffRowQuery(row, queryLower)
          ) {
            cursor.matches.push(pos);
          }
          pos++;
          ops++;
          if ((ops & 255) === 0 && nowMs() - t0 >= budgetMs) break;
        }
        cursor.pos = pos;
        return { done: pos >= total, scanned: pos, total };
      },
      async prepareForSearch(maxHydrateItems = 100_000) {
        while (!session.ready) {
          session.advance(Infinity, Number.MAX_SAFE_INTEGER);
        }
        const totalLen = foldedItems ? foldedItems.length + virtualCount : 0;
        session.unhydratedSearchSkipped = Boolean(totalLen > maxHydrateItems);
        await hydrateSearchPages(totalLen, (i) => {
          if (i < foldedItems.length) {
            const it = foldedItems[i];
            return it && it.rowId !== undefined ? it.rowId : -1;
          }
          return getVirtualRowIdAt(i - foldedItems.length);
        }, maxHydrateItems);
      },
    };

    return putCache(session);
  }

  async ensureHistoryDiffRowsLoaded(rows) {
    if (!rows || rows.length === 0) return [];
    const pending = rows.filter((r) => r && r.needsBacking && r.backingRowId >= 0);
    if (pending.length === 0) return [];

    await this._indexingPromise;

    const missingPages = new Set();
    for (let i = 0; i < pending.length; i++) {
      const rid = pending[i].backingRowId;
      if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._parsedRowLRU.has(rid)) {
        const p = Math.floor(rid / this._pageSize);
        if (!this._pageCache.has(p) && !this._inFlightPages.has(p) && p >= 0 && p < this._indexedPageCount) {
          missingPages.add(p);
        }
      }
    }

    if (missingPages.size > 0) {
      for (const p of missingPages) this._pendingPrefetchPages.add(p);
      await this._flushPrefetch();
    }

    const inFlightPromises = new Set();
    for (let i = 0; i < pending.length; i++) {
      const rid = pending[i].backingRowId;
      if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._parsedRowLRU.has(rid)) {
        const p = Math.floor(rid / this._pageSize);
        const prom = this._inFlightPagePromises.get(p);
        if (prom) inFlightPromises.add(prom);
      }
    }
    if (inFlightPromises.size > 0) {
      await Promise.all(inFlightPromises);
    }

    let hydrateTempPages = null;
    if (this._source && this._indexedPageCount > 0) {
      const stillMissingPages = new Set();
      for (let i = 0; i < pending.length; i++) {
        const rid = pending[i].backingRowId;
        if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._parsedRowLRU.has(rid)) {
          const p = Math.floor(rid / this._pageSize);
          if (!this._pageCache.has(p) && p >= 0 && p < this._indexedPageCount) {
            stillMissingPages.add(p);
          }
        }
      }
      if (stillMissingPages.size > 0) {
        hydrateTempPages = await this._loadTempPagesMap(stillMissingPages, false);
      }
    }

    const updated = [];
    for (let i = 0; i < pending.length; i++) {
      const row = pending[i];
      if (!row.needsBacking) continue;
      if (row.asEntry === true) {
        const colsSnap = row.backingColsSnapshot || this._columns;
        const res = this._resolveEntryDiffFields(
          row.backingRowId,
          row.backingChangedCols || null,
          row.kind,
          row.backingEntryCols || null,
          colsSnap,
          row.backingAllSteps || null,
          row.backingCompareEndIdx,
          hydrateTempPages,
          row.backingCompareStartIdx,
          row.backingLeftColIdSet || null,
          row.backingRightColIdSet || null
        );
        row.cells = res.cells;
        row.fields = res.fields;
        row.changedCount = res.changedCount;
        row.firstChangedCol = res.firstChangedCol;
        row.hiddenContextCount = 0;
        row.needsBacking = Boolean(res.pending);
        if (!row.needsBacking) {
          row.backingAllSteps = null;
          row.backingColsSnapshot = null;
          row.backingEntryCols = null;
          row.backingCompareStartIdx = undefined;
          row.backingLeftColIdSet = null;
          row.backingRightColIdSet = null;
          if (row.kind === 'entry' && (res.isNoOpEntry || row.changedCount === 0)) {
            row.noOp = true;
          }
        }
        updated.push(row);
      } else if (row.kind === 'deleteRow' || row.kind === 'insertRow') {
        const prev = this._peekDeletedRowPreview(
          row.backingRowId,
          row.backingColsSnapshot || this._columns,
          hydrateTempPages,
          row.backingHistIdx,
          row.backingAllSteps || null
        );
        if (row.kind === 'insertRow' || row.backingSide === 'right') row.right = prev.value;
        else row.left = prev.value;
        row.needsBacking = Boolean(prev.pending);
        if (!row.needsBacking) {
          row.backingAllSteps = null;
          row.backingColsSnapshot = null;
        }
        updated.push(row);
      } else {
        const res = this._peekBackingCellValue(row.backingRowId, row.backingColDef, hydrateTempPages, row.backingHistIdx, row.backingAllSteps || null);
        if (row.backingSide === 'left') row.left = res.value;
        else if (row.backingSide === 'right') row.right = res.value;
        row.needsBacking = Boolean(res.pending);
        if (!row.needsBacking) {
          row.backingAllSteps = null;
        }
        if (row.kind === 'cell' && !row.needsBacking && row.left === row.right) {
          row.noOp = true;
        }
        updated.push(row);
      }
    }
    return updated;
  }

  computeHistoryDiff(fromIndex, toIndex, maxRows = 300) {
    const session = this.createHistoryDiffSession(fromIndex, toIndex);
    while (!session.ready) {
      session.advance(Infinity, Number.MAX_SAFE_INTEGER);
    }
    const cap = Math.max(1, maxRows | 0);
    return {
      fromIndex: session.fromIndex,
      toIndex: session.toIndex,
      totalChanges: session.totalChanges,
      truncated: session.totalChanges > cap,
      rows: session.getSlice(0, cap),
    };
  }

  jumpToHistoryIndex(targetIndex) {
    const maxIdx = this._undoStack.length + this._redoStack.length;
    const target = Math.max(0, Math.min(maxIdx, targetIndex | 0));
    let steps = 0;
    while (this._undoStack.length > target) {
      if (!this.undo({ deferReconcile: true })) break;
      steps++;
    }
    while (this._undoStack.length < target) {
      if (!this.redo({ deferReconcile: true })) break;
      steps++;
    }
    if (this._pendingDeferredReconcile) {
      this._pendingDeferredReconcile = false;
      this._reconcileViewAfterRemovedFilter();
    }
    return steps;
  }

  _syncStoredColDefFromLive(storedDef, liveDef) {
    if (!storedDef || !liveDef || storedDef.id !== liveDef.id) return;
    storedDef.type = liveDef.type;
    storedDef.autoType = liveDef.autoType;
    storedDef.typeManual = liveDef.typeManual;
    storedDef.isBinaryBool = liveDef.isBinaryBool;
    storedDef.autoBinaryBool = liveDef.autoBinaryBool;
    storedDef.numberFormat = liveDef.numberFormat;
    storedDef.decimalPlaces = liveDef.decimalPlaces;
    storedDef.viz = liveDef.viz;
    storedDef._savedViz = liveDef._savedViz;
  }

  _collectRemovedSortsForCol(col) {
    const out = [];
    for (let i = 0; i < this._sortSpecs.length; i++) {
      const s = this._sortSpecs[i];
      if (s && s.col === col) {
        out.push({ index: i, dir: s.dir, mode: s.mode || 'default' });
      }
    }
    return out;
  }

  _collectItemRemovedSorts(item, targetCol, outList) {
    if (!item) return;
    if (Array.isArray(item.removedSorts) && item.removedSorts.length > 0) {
      for (let i = 0; i < item.removedSorts.length; i++) {
        const rs = item.removedSorts[i];
        outList.push({ col: targetCol, index: rs.index | 0, dir: rs.dir, mode: rs.mode || 'default' });
      }
    } else if (item.removedSort) {
      outList.push({ col: targetCol, index: item.removedSort.index | 0, dir: item.removedSort.dir, mode: item.removedSort.mode || 'default' });
    }
  }

  _restoreRemovedSortsIntoState(restoredSorts) {
    if (!Array.isArray(restoredSorts) || restoredSorts.length === 0) return false;
    const normMode = (m) => (m === 'length' ? 'length' : 'default');
    restoredSorts.sort((a, b) => a.index - b.index);
    let added = false;
    for (let i = 0; i < restoredSorts.length; i++) {
      const rs = restoredSorts[i];
      const idx = Math.max(0, Math.min(this._sortSpecs.length, rs.index));
      const nm = normMode(rs.mode);
      if (!this._sortSpecs.some((s) => s.col === rs.col && normMode(s.mode) === nm)) {
        this._sortSpecs.splice(idx, 0, nm === 'length' ? { col: rs.col, dir: rs.dir, mode: 'length' } : { col: rs.col, dir: rs.dir });
        added = true;
      }
    }
    return added;
  }

  _revertAutoPromotedCols(autoPromotedCols) {
    if (!Array.isArray(autoPromotedCols) || autoPromotedCols.length === 0) return;
    let changed = false;
    for (let i = 0; i < autoPromotedCols.length; i++) {
      const ap = autoPromotedCols[i];
      const cd = this._columns.find((c) => c && c.id === ap.colId);
      if (cd && !cd.typeManual) {
        cd.type = ap.prevType;
        cd.autoType = ap.prevAutoType;
        cd.isBinaryBool = Boolean(ap.prevBinary);
        cd.autoBinaryBool = Boolean(ap.prevAutoBinary);
        changed = true;
      }
    }
    if (changed) this._columnsVersion++;
  }

  _reapplyAutoPromotedCols(autoPromotedCols) {
    if (!Array.isArray(autoPromotedCols) || autoPromotedCols.length === 0) return;
    let changed = false;
    for (let i = 0; i < autoPromotedCols.length; i++) {
      const ap = autoPromotedCols[i];
      const cd = this._columns.find((c) => c && c.id === ap.colId);
      if (cd && !cd.typeManual) {
        cd.type = 'number';
        cd.autoType = 'number';
        cd.isBinaryBool = false;
        cd.autoBinaryBool = false;
        changed = true;
      }
    }
    if (changed) this._columnsVersion++;
  }

  undo(opts = {}) {
    const deferReconcile = Boolean(opts && opts.deferReconcile);
    const entry = this._undoStack.pop();
    if (!entry) return false;

    switch (entry.type) {
      case 'cells':
        for (let i = entry.changes.length - 1; i >= 0; i--) {
          const ch = entry.changes[i];
          this._applyCellChange(ch.rowId, ch.colId, ch.prev, ch.hadPrev);
        }
        if (Array.isArray(entry.autoPromotedCols)) {
          this._revertAutoPromotedCols(entry.autoPromotedCols);
        }
        break;
      case 'pasteBlock': {
        const { colCount, rowIds, colIds, appliedSlots, prevBySlot } = entry;
        for (let i = appliedSlots.length - 1; i >= 0; i--) {
          const slot = appliedSlots[i];
          const rOff = (slot / colCount) | 0;
          const cOff = slot - rOff * colCount;
          const prevRec = prevBySlot ? prevBySlot.get(slot) : undefined;
          if (prevRec && prevRec.hadPrev) {
            this._applyCellChange(rowIds[rOff], colIds[cOff], prevRec.prev, true);
          } else {
            this._applyCellChange(rowIds[rOff], colIds[cOff], undefined, false);
          }
        }
        if (Array.isArray(entry.autoPromotedCols)) {
          this._revertAutoPromotedCols(entry.autoPromotedCols);
        }
        break;
      }
      case 'clearColBitmap': {
        const colEntries = entry.colEntries || [];
        for (let i = 0; i < colEntries.length; i++) {
          const ce = colEntries[i];
          if (ce.deltaBits && ce.deltaBits.length > 0) {
            const bm = this._clearedColBitmaps.get(ce.colId);
            if (bm) {
              const len = Math.min(bm.length, ce.deltaBits.length);
              for (let b = 0; b < len; b++) {
                bm[b] &= ~ce.deltaBits[b];
              }
            }
          }
          if (ce.prevEdits && ce.prevEdits.length > 0) {
            for (let j = ce.prevEdits.length - 1; j >= 0; j--) {
              const pe = ce.prevEdits[j];
              this._applyCellChange(pe.rowId, ce.colId, pe.prevVal, true);
            }
          }
        }
        this._cellEditsVersion++;
        break;
      }
      case 'insertRow': {
        this._materializeViewMapIfNeeded();
        const idx = this._viewMap.indexOf(entry.rowId);
        if (idx !== -1) {
          const next = new Uint32Array(this._viewMap.length - 1);
          next.set(this._viewMap.subarray(0, idx), 0);
          next.set(this._viewMap.subarray(idx + 1), idx);
          this._viewMap = next;
        }
        this._insertedRows.delete(entry.rowId);
        const mPos = this._insertedMatchingIds.indexOf(entry.rowId);
        if (mPos !== -1) this._insertedMatchingIds.splice(mPos, 1);
        if (this._unfilteredViewMap !== null) {
          const uIdx = this._unfilteredViewMap.indexOf(entry.rowId);
          if (uIdx !== -1) {
            const nextUnf = new Uint32Array(this._unfilteredViewMap.length - 1);
            nextUnf.set(this._unfilteredViewMap.subarray(0, uIdx), 0);
            nextUnf.set(this._unfilteredViewMap.subarray(uIdx + 1), uIdx);
            this._unfilteredViewMap = nextUnf;
          }
        }
        if (this._unsortedViewMap !== null) {
          const sIdx = this._unsortedViewMap.indexOf(entry.rowId);
          if (sIdx !== -1) {
            const nextUns = new Uint32Array(this._unsortedViewMap.length - 1);
            nextUns.set(this._unsortedViewMap.subarray(0, sIdx), 0);
            nextUns.set(this._unsortedViewMap.subarray(sIdx + 1), sIdx);
            this._unsortedViewMap = nextUns;
          }
        }
        if (typeof entry.prevUnsortedTailOffsetBase === 'number' && this._unsortedTailOffsetBase > entry.prevUnsortedTailOffsetBase) {
          if (this._unsortedViewMap !== null) {
            this._unsortedViewMap = this._unsortedViewMap.filter(
              (id) => !(isVirtualTailRowId(id) && virtualTailOffset(id) >= entry.prevUnsortedTailOffsetBase)
            );
          }
          this._unsortedTailOffsetBase = entry.prevUnsortedTailOffsetBase;
        }
        if (
          entry.prevUnsortedWasNull &&
          this._sortSpecs.length > 0 &&
          this._insertedRows.size === 0 &&
          this._deletedPhysicalRows.size === 0 &&
          this._unsortedTailOffsetBase === 0
        ) {
          this._unsortedViewMap = null;
        }
        if (entry.physFormulaOp) {
          const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
          if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        if (typeof entry.prevTailOffsetBase === 'number' && this._tailOffsetBase > entry.prevTailOffsetBase) {
          this._viewMap = this._viewMap.filter(
            (rid) => !(isVirtualTailRowId(rid) && virtualTailOffset(rid) >= entry.prevTailOffsetBase)
          );
          if (this._unfilteredViewMap !== null) {
            this._unfilteredViewMap = this._unfilteredViewMap.filter(
              (rid) => !(isVirtualTailRowId(rid) && virtualTailOffset(rid) >= entry.prevTailOffsetBase)
            );
          }
          this._tailOffsetBase = entry.prevTailOffsetBase;
        }
        if (
          entry.prevUnfilteredWasNull &&
          this._isFilterActive() &&
          this._insertedRows.size === 0 &&
          this._deletedPhysicalRows.size === 0 &&
          this._tailOffsetBase === 0
        ) {
          this._unfilteredViewMap = null;
        }
        if (
          entry.prevViewMapWasNull &&
          !this._isFilterActive() &&
          this._sortSpecs.length === 0 &&
          this._insertedRows.size === 0 &&
          this._deletedPhysicalRows.size === 0
        ) {
          this._viewMap = null;
          this._filteredRowIds = null;
          if (typeof entry.prevTailOffsetBase === 'number') {
            this._tailOffsetBase = entry.prevTailOffsetBase;
          }
        } else {
          this._maybeReleaseIdentityViewMap();
        }
        this._colMutationEpoch++;
        break;
      }
      case 'deleteRows': {
        if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
          const opIds = new Set(entry.physFormulaOps.map((op) => op.id));
          for (let i = this._physFormulaColOps.length - 1; i >= 0; i--) {
            if (opIds.has(this._physFormulaColOps[i].id)) {
              this._physFormulaColOps.splice(i, 1);
            }
          }
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        if (entry.tailShift && entry.tailShift.count > 0) {
          const { startOff, count } = entry.tailShift;
          const toUnshift = [];
          for (const [rid, rowEdits] of this._cellEdits.entries()) {
            if (!isVirtualTailRowId(rid)) continue;
            const off = virtualTailOffset(rid);
            if (off >= startOff) {
              toUnshift.push({ off, rid, rowEdits });
            }
          }
          if (toUnshift.length > 0) {
            toUnshift.sort((a, b) => b.off - a.off);
            for (let i = 0; i < toUnshift.length; i++) {
              const item = toUnshift[i];
              this._cellEdits.delete(item.rid);
              const newRid = (VIRTUAL_TAIL_ROW_BASE + (item.off + count)) >>> 0;
              this._cellEdits.set(newRid, item.rowEdits);
            }
            this._cellEditsVersion++;
          }
        }
        if (entry.tailCleared && entry.tailCleared.length > 0) {
          for (let i = entry.tailCleared.length - 1; i >= 0; i--) {
            const ch = entry.tailCleared[i];
            this._applyCellChange(ch.rowId, ch.colId, ch.prev, ch.hadPrev);
          }
        }
        const entries = entry.entries || [];
        if (entries.length > 0) {
          this._materializeViewMapIfNeeded();
          const next = new Uint32Array(this._viewMap.length + entries.length);
          let src = 0;
          let dst = 0;
          let physChanged = false;
          for (let i = 0; i < entries.length; i++) {
            const targetIdx = entries[i].viewRow;
            while (dst < targetIdx && src < this._viewMap.length) {
              next[dst++] = this._viewMap[src++];
            }
            const rid = entries[i].rowId;
            next[dst++] = rid;
            if (entries[i].isTail) {
              this._deletedTailRows.delete(rid);
              if ((this._filterMap.size > 0 || this._globalQuery) && !this._tailMatchingIds.includes(rid)) {
                this._tailMatchingIds.push(rid);
              }
            } else if (entries[i].isInserted) {
              this._insertedRows.add(rid);
              if ((this._filterMap.size > 0 || this._globalQuery) && !this._insertedMatchingIds.includes(rid)) {
                this._insertedMatchingIds.push(rid);
              }
            } else {
              this._deletedPhysicalRows.delete(rid);
              physChanged = true;
            }
          }
          if (physChanged) this._cellEditsVersion++;
          while (src < this._viewMap.length) {
            next[dst++] = this._viewMap[src++];
          }
          this._viewMap = next;
          if (this._filteredRowIds !== null) {
            const presentFiltered = new Set(this._filteredRowIds);
            const toAdd = [];
            for (let i = 0; i < entries.length; i++) {
              const e = entries[i];
              if (!e.isInserted && !e.isTail && !presentFiltered.has(e.rowId)) {
                toAdd.push(e.rowId);
              }
            }
            if (toAdd.length > 0) {
              toAdd.sort((a, b) => a - b);
              const oldArr = this._filteredRowIds;
              const merged = new Uint32Array(oldArr.length + toAdd.length);
              let a = 0;
              let b = 0;
              let mDst = 0;
              while (a < oldArr.length && b < toAdd.length) {
                merged[mDst++] = oldArr[a] <= toAdd[b] ? oldArr[a++] : toAdd[b++];
              }
              while (a < oldArr.length) merged[mDst++] = oldArr[a++];
              while (b < toAdd.length) merged[mDst++] = toAdd[b++];
              this._filteredRowIds = merged;
            }
          }
          if (this._unfilteredViewMap !== null) {
            const presentInUnfiltered = new Set(this._unfilteredViewMap);
            const toRestore = entries
              .filter((e) => e.unfilteredIdx >= 0 && !presentInUnfiltered.has(e.rowId))
              .sort((a, b) => a.unfilteredIdx - b.unfilteredIdx);
            if (toRestore.length > 0) {
              const nextUnf = new Uint32Array(this._unfilteredViewMap.length + toRestore.length);
              let uSrc = 0;
              let uDst = 0;
              for (let i = 0; i < toRestore.length; i++) {
                const targetIdx = toRestore[i].unfilteredIdx;
                while (uDst < targetIdx && uSrc < this._unfilteredViewMap.length) {
                  nextUnf[uDst++] = this._unfilteredViewMap[uSrc++];
                }
                nextUnf[uDst++] = toRestore[i].rowId;
              }
              while (uSrc < this._unfilteredViewMap.length) {
                nextUnf[uDst++] = this._unfilteredViewMap[uSrc++];
              }
              this._unfilteredViewMap = nextUnf;
            }
          }
          if (this._unsortedViewMap !== null) {
            const presentInUnsorted = new Set(this._unsortedViewMap);
            const indexedToRestore = entries
              .filter((e) => (e.unsortedIdx ?? -1) >= 0 && !presentInUnsorted.has(e.rowId))
              .sort((a, b) => a.unsortedIdx - b.unsortedIdx);
            const fallbackToAppend = entries.filter(
              (e) => !((e.unsortedIdx ?? -1) >= 0) && !presentInUnsorted.has(e.rowId)
            );
            if (indexedToRestore.length > 0 || fallbackToAppend.length > 0) {
              const nextUns = new Uint32Array(
                this._unsortedViewMap.length + indexedToRestore.length + fallbackToAppend.length
              );
              let sSrc = 0;
              let sDst = 0;
              for (let i = 0; i < indexedToRestore.length; i++) {
                const targetIdx = indexedToRestore[i].unsortedIdx;
                while (sDst < targetIdx && sSrc < this._unsortedViewMap.length) {
                  nextUns[sDst++] = this._unsortedViewMap[sSrc++];
                }
                nextUns[sDst++] = indexedToRestore[i].rowId;
              }
              while (sSrc < this._unsortedViewMap.length) {
                nextUns[sDst++] = this._unsortedViewMap[sSrc++];
              }
              for (let i = 0; i < fallbackToAppend.length; i++) {
                nextUns[sDst++] = fallbackToAppend[i].rowId;
              }
              this._unsortedViewMap = nextUns;
            }
          }
          this._maybeReleaseIdentityViewMap();
        }
        this._colMutationEpoch++;
        break;
      }
      case 'insertColumn':
        if (entry.colDef && entry.atCol >= 0 && entry.atCol < this._columns.length) {
          this._syncStoredColDefFromLive(entry.colDef, this._columns[entry.atCol]);
        }
        this._columns.splice(entry.atCol, 1);
        if (entry.poppedTrailingCol && this._columns.length < MAX_GRID_COLS) {
          this._columns.push({ ...entry.poppedTrailingCol });
        }
        if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount - entry.baseColDelta);
        this._shiftColIndicesInState(entry.atCol, -1);
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (entry.physFormulaOp) {
          const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
          if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        if (Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else void this.applyFilters();
        }
        break;
      case 'deleteColumn': {
        this._columns.splice(entry.atCol, 0, entry.colDef ? { ...entry.colDef, concatSpec: entry.colDef.concatSpec ? cloneConcatSpec(entry.colDef.concatSpec) : undefined } : entry.colDef);
        if (entry.colDef && entry.colDef.origCol >= 0 && entry.addedDeletedOrigCol !== false) {
          this._deletedOrigCols.delete(entry.colDef.origCol);
        }
        if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount - entry.baseColDelta);
        this._shiftColIndicesInState(entry.atCol, +1);
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (entry.physFormulaOp) {
          const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
          if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        const restoredSingleColSorts = [];
        this._collectItemRemovedSorts(entry, entry.atCol, restoredSingleColSorts);
        const hadRestoredSort = this._restoreRemovedSortsIntoState(restoredSingleColSorts);
        if (entry.removedFilter !== null && entry.removedFilter !== undefined) {
          this._filterMap.set(entry.atCol, entry.removedFilter);
        }
        if (entry.removedFilter !== null && entry.removedFilter !== undefined || Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else void this.applyFilters();
        } else if (hadRestoredSort) {
          if (deferReconcile) {
            this._pendingDeferredReconcile = true;
          } else {
            void this._executeSort().then((applied) => {
              if (applied !== false) {
                this._viewVersion++;
                this._onInvalidate();
              }
            });
          }
        }
        break;
      }
      case 'deleteColumns': {
        if (Array.isArray(entry.fallbackCols) && entry.fallbackCols.length > 0) {
          const fbIds = new Set(entry.fallbackCols.map((fb) => fb.id));
          for (let i = this._columns.length - 1; i >= 0; i--) {
            if (fbIds.has(this._columns[i].id)) this._columns.splice(i, 1);
          }
        }
        const items = entry.items || [];
        const count = items.length;
        if (count > 0) {
          const insertAt = Math.max(0, Math.min(this._columns.length, entry.atCol | 0));
          this._columns.splice(
            insertAt,
            0,
            ...items.map((it) => (it.colDef ? { ...it.colDef, concatSpec: it.colDef.concatSpec ? cloneConcatSpec(it.colDef.concatSpec) : undefined } : it.colDef))
          );
          for (let i = 0; i < count; i++) {
            const cd = items[i]?.colDef;
            if (cd && cd.origCol >= 0 && items[i].addedDeletedOrigCol !== false) {
              this._deletedOrigCols.delete(cd.origCol);
            }
          }
          if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount - entry.baseColDelta);
          this._shiftColIndicesInState(insertAt, +count);
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
            if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
            }
          }

          const restoredSorts = [];
          let hadFilter = false;
          for (let i = 0; i < count; i++) {
            const it = items[i];
            this._collectItemRemovedSorts(it, insertAt + i, restoredSorts);
            if (it.removedFilter !== null && it.removedFilter !== undefined) {
              this._filterMap.set(insertAt + i, it.removedFilter);
              hadFilter = true;
            }
          }
          const hadRestoredSorts = this._restoreRemovedSortsIntoState(restoredSorts);
          if (hadFilter || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else void this.applyFilters();
          } else if (hadRestoredSorts) {
            if (deferReconcile) {
              this._pendingDeferredReconcile = true;
            } else {
              void this._executeSort().then((applied) => {
                if (applied !== false) {
                  this._viewVersion++;
                  this._onInvalidate();
                }
              });
            }
          }
        }
        break;
      }
      case 'renameColumn': {
        const colDef = this._columns.find((c) => c.id === entry.colId);
        if (colDef) {
          colDef.name = entry.prevName;
          if (entry.prevTrailing !== undefined) colDef.isTrailing = entry.prevTrailing;
        }
        this._hasHeader = this.hasHeader();
        this._columnsVersion++;
        break;
      }
      case 'compound':
      case 'headerRowMode': {
        if (Array.isArray(entry.colRenames)) {
          for (let i = 0; i < entry.colRenames.length; i++) {
            const r = entry.colRenames[i];
            const cd = this._columns.find((c) => c.id === r.colId);
            if (cd) {
              cd.name = r.prevName;
              if (r.prevTrailing !== undefined) cd.isTrailing = r.prevTrailing;
            }
          }
        }
        if (Array.isArray(entry.colAutoTypes)) {
          for (let i = 0; i < entry.colAutoTypes.length; i++) {
            const t = entry.colAutoTypes[i];
            const cd = this._columns.find((c) => c.id === t.colId);
            if (cd && !cd.typeManual) {
              cd.type = t.prevType;
              cd.autoType = t.prevAutoType;
              cd.isBinaryBool = t.prevBinary;
              cd.autoBinaryBool = t.prevBinary;
            }
          }
        }
        if (Array.isArray(entry.subEntries)) {
          for (let i = entry.subEntries.length - 1; i >= 0; i--) {
            this._undoStack.push(entry.subEntries[i]);
            if (this.undo({ deferReconcile: true })) {
              this._redoStack.pop();
            }
          }
          if (!deferReconcile && this._pendingDeferredReconcile) {
            this._pendingDeferredReconcile = false;
            this._reconcileViewAfterRemovedFilter();
          }
        }
        if (entry.type === 'headerRowMode') {
          this._hasHeader = Boolean(entry.prevHasHeader);
        }
        this._columnsVersion++;
        break;
      }
      case 'moveColumns': {
        const { fromCol, count, toCol } = entry;
        const moved = this._columns.splice(toCol, count);
        this._columns.splice(fromCol, 0, ...moved);
        if (Array.isArray(entry.prevTrailingEntries)) {
          const tMap = new Map(entry.prevTrailingEntries);
          for (let i = 0; i < this._columns.length; i++) {
            const cd = this._columns[i];
            if (cd && tMap.has(cd.id)) cd.isTrailing = tMap.get(cd.id);
          }
        }
        if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
        const unmapCol = (c) => {
          if (c >= toCol && c < toCol + count) return fromCol + (c - toCol);
          if (toCol < fromCol) return c >= toCol + count && c < fromCol + count ? c - count : c;
          return c >= fromCol && c < toCol ? c + count : c;
        };
        if (this._sortSpecs.length > 0) {
          this._sortSpecs = this._sortSpecs.map((s) => ({ ...s, col: unmapCol(s.col) }));
        }
        if (this._filterMap.size > 0) {
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            nextFilters.set(unmapCol(c), spec);
          }
          this._filterMap = nextFilters;
        }
        if (entry.physFormulaOp) {
          const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
          if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        this._colMutationEpoch++;
        this._columnsVersion++;
        break;
      }
      case 'moveRows': {
        const { fromRow, count, toRow, sortedOnly } = entry;
        if (sortedOnly) {
          if (this._sortSpecs.length > 0 && !this._isFilterActive() && this._viewMap !== null) {
            if (this._unsortedViewMap === this._viewMap) this._viewMap = this._viewMap.slice();
            if (toRow + count <= this._viewMap.length && fromRow + count <= this._viewMap.length) {
              this._rotateUint32Block(this._viewMap, toRow, count, fromRow);
            }
            if (typeof entry.prevTailOffsetBase === 'number' && this._tailOffsetBase > entry.prevTailOffsetBase) {
              this._viewMap = this._viewMap.filter(
                (rid) => !(isVirtualTailRowId(rid) && virtualTailOffset(rid) >= entry.prevTailOffsetBase)
              );
              this._tailOffsetBase = entry.prevTailOffsetBase;
            }
          }
        } else if (this._sortSpecs.length > 0) {
          if (this._unsortedViewMap === null) {
            this._unsortedViewMap = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase) || new Uint32Array(0);
          } else {
            this._unsortedViewMap = this._unsortedViewMap.slice();
          }
          if (toRow + count <= this._unsortedViewMap.length && fromRow + count <= this._unsortedViewMap.length) {
            this._rotateUint32Block(this._unsortedViewMap, toRow, count, fromRow);
          }
        } else if (this._isFilterActive()) {
          if (this._unfilteredViewMap === null) {
            const unfList = [];
            for (let r = 0; r < this._totalPhysicalRows; r++) {
              if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
            }
            for (let off = 0; off < this._tailOffsetBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid)) unfList.push(rid);
            }
            this._unfilteredViewMap = Uint32Array.from(unfList);
          } else {
            this._unfilteredViewMap = this._unfilteredViewMap.slice();
          }
          if (toRow + count <= this._unfilteredViewMap.length && fromRow + count <= this._unfilteredViewMap.length) {
            this._rotateUint32Block(this._unfilteredViewMap, toRow, count, fromRow);
          }
          if (typeof entry.prevTailOffsetBase === 'number' && this._tailOffsetBase > entry.prevTailOffsetBase) {
            this._unfilteredViewMap = this._unfilteredViewMap.filter(
              (rid) => !(isVirtualTailRowId(rid) && virtualTailOffset(rid) >= entry.prevTailOffsetBase)
            );
            this._tailOffsetBase = entry.prevTailOffsetBase;
          }
          this._viewMap = this._buildFilteredViewMapPreservingOrder(
            this._filteredRowIds || new Uint32Array(0),
            this._insertedMatchingIds,
            this._tailMatchingIds
          );
        } else {
          this._materializeViewMapIfNeeded();
          if (toRow + count <= this._viewMap.length && fromRow + count <= this._viewMap.length) {
            this._rotateUint32Block(this._viewMap, toRow, count, fromRow);
          }
          if (typeof entry.prevTailOffsetBase === 'number' && this._tailOffsetBase > entry.prevTailOffsetBase) {
            this._viewMap = this._viewMap.filter(
              (rid) => !(isVirtualTailRowId(rid) && virtualTailOffset(rid) >= entry.prevTailOffsetBase)
            );
            this._tailOffsetBase = entry.prevTailOffsetBase;
          }
          this._maybeReleaseIdentityViewMap();
        }
        if (entry.physFormulaOp) {
          const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
          if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
          }
        }
        this._colMutationEpoch++;
        break;
      }
      case 'copyColumns': {
        if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
          const opIds = new Set(entry.physFormulaOps.map((op) => op.id));
          for (let i = this._physFormulaColOps.length - 1; i >= 0; i--) {
            if (opIds.has(this._physFormulaColOps[i].id)) {
              this._physFormulaColOps.splice(i, 1);
            }
          }
        }
        if (Array.isArray(entry.newEdits)) {
          for (let i = entry.newEdits.length - 1; i >= 0; i--) {
            const ne = entry.newEdits[i];
            this._applyCellChange(ne.rowId, ne.colId, '', false);
          }
        }
        const baseAt = entry.atCol | 0;
        const newItems = entry.newItems || [];
        for (let i = 0; i < newItems.length; i++) {
          if (newItems[i]?.colDef) {
            if (baseAt + i >= 0 && baseAt + i < this._columns.length) {
              this._syncStoredColDefFromLive(newItems[i].colDef, this._columns[baseAt + i]);
            }
            this._clearedColBitmaps.delete(newItems[i].colDef.id);
          }
        }
        const oldItems = entry.oldItems || [];
        const restoredSorts = [];
        let hadFilter = false;
        let droppedPostSortOrFilter = false;
        for (let k = 0; k < oldItems.length; k++) {
          const at = baseAt + k;
          const oldIt = oldItems[k];
          if (this._filterMap.has(at)) {
            this._filterMap.delete(at);
            droppedPostSortOrFilter = true;
          }
          for (let si = this._sortSpecs.length - 1; si >= 0; si--) {
            if (this._sortSpecs[si].col === at) {
              this._sortSpecs.splice(si, 1);
              droppedPostSortOrFilter = true;
            }
          }
          if (at >= 0 && at < this._columns.length && oldIt?.colDef) {
            this._columns[at] = {
              ...oldIt.colDef,
              concatSpec: oldIt.colDef.concatSpec ? cloneConcatSpec(oldIt.colDef.concatSpec) : undefined,
            };
          }
          if (oldIt?.addedDeletedOrigCol && oldIt.colDef?.origCol >= 0) {
            this._deletedOrigCols.delete(oldIt.colDef.origCol);
          }
          this._collectItemRemovedSorts(oldIt, at, restoredSorts);
          if (oldIt?.removedFilter !== null && oldIt?.removedFilter !== undefined) {
            this._filterMap.set(at, oldIt.removedFilter);
            hadFilter = true;
          }
        }
        const hadRestoredCopySorts = this._restoreRemovedSortsIntoState(restoredSorts);
        if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (hadFilter || droppedPostSortOrFilter || Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else this._reconcileViewAfterRemovedFilter();
        } else if (hadRestoredCopySorts) {
          if (deferReconcile) {
            this._pendingDeferredReconcile = true;
          } else {
            void this._executeSort().then((applied) => {
              if (applied !== false) {
                this._viewVersion++;
                this._onInvalidate();
              }
            });
          }
        }
        break;
      }
      case 'concatColumns': {
        if (entry.newColDef) {
          const liveIdx = entry.mode === 'insert' ? (entry.atCol | 0) : ((entry.atCol ?? entry.c1) | 0);
          if (liveIdx >= 0 && liveIdx < this._columns.length) {
            this._syncStoredColDefFromLive(entry.newColDef, this._columns[liveIdx]);
          }
        }
        if (entry.newColDef && Array.isArray(entry.newColEdits)) {
          for (let i = entry.newColEdits.length - 1; i >= 0; i--) {
            this._applyCellChange(entry.newColEdits[i].rowId, entry.newColDef.id, '', false);
          }
          this._clearedColBitmaps.delete(entry.newColDef.id);
        }
        if (entry.mode === 'insert') {
          this._columns.splice(entry.atCol, 1);
          if (entry.poppedTrailingCol && this._columns.length < MAX_GRID_COLS) {
            this._columns.push({ ...entry.poppedTrailingCol });
          }
          if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
          this._shiftColIndicesInState(entry.atCol, -1);
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
            if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
            }
          }
          if (Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else void this.applyFilters();
          }
        } else {
          const items = entry.items || [];
          const count = items.length;
          const atCol = entry.atCol | 0;
          this._columns.splice(
            atCol,
            1,
            ...items.map((it) => (it.colDef ? { ...it.colDef, concatSpec: it.colDef.concatSpec ? cloneConcatSpec(it.colDef.concatSpec) : undefined } : it.colDef))
          );
          for (let i = 0; i < count; i++) {
            const cd = items[i]?.colDef;
            if (cd && cd.origCol >= 0 && items[i].addedDeletedOrigCol !== false) {
              this._deletedOrigCols.delete(cd.origCol);
            }
          }
          if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
          const netShift = Math.max(0, count - 1);
          const nextSort = [];
          let droppedConcatSortOrFilter = false;
          for (const s of this._sortSpecs) {
            if (s.col === atCol) {
              droppedConcatSortOrFilter = true;
              continue;
            }
            nextSort.push({ ...s, col: s.col > atCol ? s.col + netShift : s.col });
          }
          this._sortSpecs = nextSort;
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            if (c === atCol) {
              droppedConcatSortOrFilter = true;
              continue;
            }
            nextFilters.set(c > atCol ? c + netShift : c, spec);
          }
          this._filterMap = nextFilters;

          if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
            const opIds = new Set(entry.physFormulaOps.map((op) => op.id));
            for (let i = this._physFormulaColOps.length - 1; i >= 0; i--) {
              if (opIds.has(this._physFormulaColOps[i].id)) {
                this._physFormulaColOps.splice(i, 1);
              }
            }
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
            }
          }

          const restoredSorts = [];
          let hadFilter = false;
          for (let i = 0; i < count; i++) {
            const it = items[i];
            this._collectItemRemovedSorts(it, atCol + i, restoredSorts);
            if (it.removedFilter !== null && it.removedFilter !== undefined) {
              this._filterMap.set(atCol + i, it.removedFilter);
              hadFilter = true;
            }
          }
          this._restoreRemovedSortsIntoState(restoredSorts);
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (hadFilter || droppedConcatSortOrFilter || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else this._reconcileViewAfterRemovedFilter();
          } else if (restoredSorts.length > 0) {
            if (deferReconcile) {
              this._pendingDeferredReconcile = true;
            } else {
              void this._executeSort().then((applied) => {
                if (applied !== false) {
                  this._viewVersion++;
                  this._onInvalidate();
                }
              });
            }
          }
        }
        break;
      }
      case 'splitColumn': {
        if (Array.isArray(entry.newEdits)) {
          for (let i = entry.newEdits.length - 1; i >= 0; i--) {
            const ne = entry.newEdits[i];
            this._applyCellChange(ne.rowId, ne.colId, '', false);
          }
        }
        if (Array.isArray(entry.srcChanges)) {
          for (let i = entry.srcChanges.length - 1; i >= 0; i--) {
            const sc = entry.srcChanges[i];
            this._applyCellChange(sc.rowId, sc.colId, sc.prev, sc.hadPrev);
          }
        }
        const newDefs = entry.newColDefs || [];
        const cnt = entry.count || newDefs.length || 0;
        const atCol = entry.atCol | 0;
        for (let i = 0; i < newDefs.length; i++) {
          if (newDefs[i]) {
            if (atCol + i >= 0 && atCol + i < this._columns.length) {
              this._syncStoredColDefFromLive(newDefs[i], this._columns[atCol + i]);
            }
            this._clearedColBitmaps.delete(newDefs[i].id);
          }
        }
        if (entry.mode === 'insert') {
          if (cnt > 0) {
            this._columns.splice(atCol, cnt);
            if (Array.isArray(entry.poppedTrailingCols)) {
              for (let i = 0; i < entry.poppedTrailingCols.length && this._columns.length < MAX_GRID_COLS; i++) {
                this._columns.push({ ...entry.poppedTrailingCols[i] });
              }
            }
            if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
            this._shiftColIndicesInState(atCol, -cnt);
          }
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
            if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
            }
          }
          if (Boolean(this._globalQuery) || (Array.isArray(entry.srcChanges) && this._filterMap.has(entry.srcCol))) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else void this.applyFilters();
          }
        } else {
          const oldIt = entry.oldItem;
          const restoredDef = oldIt?.colDef
            ? { ...oldIt.colDef, concatSpec: oldIt.colDef.concatSpec ? cloneConcatSpec(oldIt.colDef.concatSpec) : undefined }
            : null;
          if (restoredDef) {
            this._columns.splice(atCol, cnt, restoredDef);
          }
          if (Array.isArray(entry.poppedTrailingCols)) {
            for (let i = 0; i < entry.poppedTrailingCols.length && this._columns.length < MAX_GRID_COLS; i++) {
              this._columns.push({ ...entry.poppedTrailingCols[i] });
            }
          }
          if (restoredDef && restoredDef.origCol >= 0 && oldIt.addedDeletedOrigCol !== false) {
            this._deletedOrigCols.delete(restoredDef.origCol);
          }
          if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
          const netShift = Math.max(0, cnt - 1);
          let droppedSplitSortOrFilter = false;
          const nextSort = [];
          for (const s of this._sortSpecs) {
            if (s.col >= atCol && s.col < atCol + cnt) {
              droppedSplitSortOrFilter = true;
              continue;
            }
            nextSort.push({ ...s, col: s.col >= atCol + cnt ? s.col - netShift : s.col });
          }
          this._sortSpecs = nextSort;
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            if (c >= atCol && c < atCol + cnt) {
              droppedSplitSortOrFilter = true;
              continue;
            }
            nextFilters.set(c >= atCol + cnt ? c - netShift : c, spec);
          }
          this._filterMap = nextFilters;

          if (entry.physFormulaOp) {
            const opIdx = this._physFormulaColOps.lastIndexOf(entry.physFormulaOp);
            if (opIdx !== -1) this._physFormulaColOps.splice(opIdx, 1);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = entry.formulaRewrites.length - 1; i >= 0; i--) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.prevVal, true);
            }
          }

          let hadFilter = false;
          const restoredSorts = [];
          this._collectItemRemovedSorts(oldIt, atCol, restoredSorts);
          const hadSort = this._restoreRemovedSortsIntoState(restoredSorts);
          if (oldIt?.removedFilter !== null && oldIt?.removedFilter !== undefined) {
            this._filterMap.set(atCol, oldIt.removedFilter);
            hadFilter = true;
          }

          this._colMutationEpoch++;
          this._columnsVersion++;
          if (hadFilter || droppedSplitSortOrFilter || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else this._reconcileViewAfterRemovedFilter();
          } else if (hadSort) {
            if (deferReconcile) {
              this._pendingDeferredReconcile = true;
            } else {
              void this._executeSort().then((applied) => {
                if (applied !== false) {
                  this._viewVersion++;
                  this._onInvalidate();
                }
              });
            }
          }
        }
        break;
      }
      case 'caseTransformCols': {
        if (Array.isArray(entry.newEdits)) {
          for (let i = entry.newEdits.length - 1; i >= 0; i--) {
            const ne = entry.newEdits[i];
            this._applyCellChange(ne.rowId, ne.colId, '', false);
          }
        }
        const newItems = entry.newItems || [];
        for (let i = 0; i < newItems.length; i++) {
          const ni = newItems[i];
          if (ni?.colDef) {
            if (ni.colIdx >= 0 && ni.colIdx < this._columns.length) {
              this._syncStoredColDefFromLive(ni.colDef, this._columns[ni.colIdx]);
            }
            this._clearedColBitmaps.delete(ni.colDef.id);
          }
        }
        const oldItems = entry.oldItems || [];
        let touchedFilter = Boolean(this._globalQuery);
        let touchedSort = false;
        for (let k = 0; k < oldItems.length; k++) {
          const oi = oldItems[k];
          const at = oi?.colIdx ?? -1;
          if (at >= 0 && at < this._columns.length && oi?.colDef) {
            this._columns[at] = {
              ...oi.colDef,
              concatSpec: oi.colDef.concatSpec ? cloneConcatSpec(oi.colDef.concatSpec) : undefined,
            };
          }
          if (oi?.addedDeletedOrigCol && oi.colDef?.origCol >= 0) {
            this._deletedOrigCols.delete(oi.colDef.origCol);
          }
          if (this._filterMap.has(at)) touchedFilter = true;
          if (this._sortSpecs.some((s) => s.col === at)) touchedSort = true;
        }
        if (entry.prevBaseColCount !== undefined) this._baseColCount = entry.prevBaseColCount;
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (touchedFilter) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else void this.applyFilters();
        } else if (touchedSort) {
          if (deferReconcile) {
            this._pendingDeferredReconcile = true;
          } else {
            void this._executeSort().then((applied) => {
              if (applied !== false) {
                this._viewVersion++;
                this._onInvalidate();
              }
            });
          }
        }
        break;
      }
    }

    if (entry.prevRev !== undefined) this._currentRev = entry.prevRev;
    this._redoStack.push(entry);
    this._historyVersion++;
    this._viewVersion++;
    this._diffSessionCache.clear();
    this._onInvalidate();
    return true;
  }

  redo(opts = {}) {
    const deferReconcile = Boolean(opts && opts.deferReconcile);
    const entry = this._redoStack.pop();
    if (!entry) return false;

    switch (entry.type) {
      case 'cells':
        if (Array.isArray(entry.autoPromotedCols)) {
          this._reapplyAutoPromotedCols(entry.autoPromotedCols);
        }
        for (let i = 0; i < entry.changes.length; i++) {
          const ch = entry.changes[i];
          this._applyCellChange(ch.rowId, ch.colId, ch.next, true);
        }
        break;
      case 'pasteBlock': {
        if (Array.isArray(entry.autoPromotedCols)) {
          this._reapplyAutoPromotedCols(entry.autoPromotedCols);
        }
        const { colCount, rowIds, colIds, appliedSlots, nextValues } = entry;
        for (let i = 0; i < appliedSlots.length; i++) {
          const slot = appliedSlots[i];
          const rOff = (slot / colCount) | 0;
          const cOff = slot - rOff * colCount;
          this._applyCellChange(rowIds[rOff], colIds[cOff], nextValues[i], true);
        }
        break;
      }
      case 'clearColBitmap': {
        const colEntries = entry.colEntries || [];
        for (let i = 0; i < colEntries.length; i++) {
          const ce = colEntries[i];
          if (ce.prevEdits && ce.prevEdits.length > 0) {
            for (let j = 0; j < ce.prevEdits.length; j++) {
              const pe = ce.prevEdits[j];
              this._applyCellChange(pe.rowId, ce.colId, '', false);
            }
          }
          if (ce.deltaBits && ce.deltaBits.length > 0) {
            let bm = this._clearedColBitmaps.get(ce.colId);
            if (!bm || bm.length < ce.deltaBits.length) {
              const nextBm = new Uint8Array(ce.deltaBits.length);
              if (bm) nextBm.set(bm);
              bm = nextBm;
              this._clearedColBitmaps.set(ce.colId, bm);
            }
            for (let b = 0; b < ce.deltaBits.length; b++) {
              bm[b] |= ce.deltaBits[b];
            }
          }
        }
        this._cellEditsVersion++;
        break;
      }
      case 'insertRow': {
        this._materializeViewMapIfNeeded();
        if (!this._isFilterActive() && typeof entry.promotedTailBase === 'number' && this._tailOffsetBase < entry.promotedTailBase) {
          const extraCount = entry.promotedTailBase - this._tailOffsetBase;
          const prevLen = this._viewMap.length;
          const grown = new Uint32Array(prevLen + extraCount);
          grown.set(this._viewMap, 0);
          for (let off = 0; off < extraCount; off++) {
            grown[prevLen + off] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + off) >>> 0;
          }
          this._viewMap = grown;
          this._tailOffsetBase = entry.promotedTailBase;
        }
        const idx = Math.max(0, Math.min(this._viewMap.length, entry.atViewRow));
        const next = new Uint32Array(this._viewMap.length + 1);
        next.set(this._viewMap.subarray(0, idx), 0);
        next[idx] = entry.rowId;
        next.set(this._viewMap.subarray(idx), idx + 1);
        this._viewMap = next;
        this._insertedRows.add(entry.rowId);
        if (this._filterMap.size > 0 || this._globalQuery) {
          if (!this._insertedMatchingIds.includes(entry.rowId)) {
            this._insertedMatchingIds.push(entry.rowId);
          }
          if (this._unfilteredViewMap === null) {
            const unfList = [];
            for (let r = 0; r < this._totalPhysicalRows; r++) {
              if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
            }
            for (let off = 0; off < this._tailOffsetBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid)) unfList.push(rid);
            }
            this._unfilteredViewMap = Uint32Array.from(unfList);
          }
          if (typeof entry.promotedTailBase === 'number' && this._unfilteredViewMap !== null) {
            const present = new Set(this._unfilteredViewMap);
            const toAppend = [];
            for (let off = 0; off < entry.promotedTailBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid) && !present.has(rid)) {
                toAppend.push(rid);
              }
            }
            if (toAppend.length > 0) {
              const grownUnf = new Uint32Array(this._unfilteredViewMap.length + toAppend.length);
              grownUnf.set(this._unfilteredViewMap, 0);
              for (let i = 0; i < toAppend.length; i++) {
                grownUnf[this._unfilteredViewMap.length + i] = toAppend[i];
              }
              this._unfilteredViewMap = grownUnf;
            }
            this._tailOffsetBase = Math.max(this._tailOffsetBase, entry.promotedTailBase);
          }
          if (this._unfilteredViewMap !== null && !this._unfilteredViewMap.includes(entry.rowId)) {
            const anchorPos = entry.anchorRowId != null ? this._unfilteredViewMap.indexOf(entry.anchorRowId) : -1;
            const insAt = entry.canonicalTop
              ? 0
              : (anchorPos >= 0
                  ? anchorPos
                  : (entry.unfilteredInsAt >= 0 ? Math.min(entry.unfilteredInsAt, this._unfilteredViewMap.length) : this._unfilteredViewMap.length));
            const nextUnf = new Uint32Array(this._unfilteredViewMap.length + 1);
            nextUnf.set(this._unfilteredViewMap.subarray(0, insAt), 0);
            nextUnf[insAt] = entry.rowId;
            nextUnf.set(this._unfilteredViewMap.subarray(insAt), insAt + 1);
            this._unfilteredViewMap = nextUnf;
          }
        }
        if (this._sortSpecs.length > 0 && this._unsortedViewMap === null) {
          const rebuilt = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase) || new Uint32Array(0);
          this._unsortedViewMap = rebuilt.filter((id) => id !== entry.rowId);
        }
        if (this._unsortedViewMap !== null) {
          if (typeof entry.promotedUnsortedTailBase === 'number' && this._unsortedTailOffsetBase < entry.promotedUnsortedTailBase) {
            const present = new Set(this._unsortedViewMap);
            const toAppend = [];
            for (let off = this._unsortedTailOffsetBase; off < entry.promotedUnsortedTailBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid) && !present.has(rid)) {
                toAppend.push(rid);
              }
            }
            if (toAppend.length > 0) {
              const grownUns = new Uint32Array(this._unsortedViewMap.length + toAppend.length);
              grownUns.set(this._unsortedViewMap, 0);
              for (let i = 0; i < toAppend.length; i++) {
                grownUns[this._unsortedViewMap.length + i] = toAppend[i];
              }
              this._unsortedViewMap = grownUns;
            }
            this._unsortedTailOffsetBase = entry.promotedUnsortedTailBase;
          }
          if (!this._unsortedViewMap.includes(entry.rowId)) {
            const anchorPos = entry.anchorRowId != null ? this._unsortedViewMap.indexOf(entry.anchorRowId) : -1;
            const insAt = entry.canonicalTop ? 0 : (anchorPos >= 0 ? anchorPos : this._unsortedViewMap.length);
            const nextUns = new Uint32Array(this._unsortedViewMap.length + 1);
            nextUns.set(this._unsortedViewMap.subarray(0, insAt), 0);
            nextUns[insAt] = entry.rowId;
            nextUns.set(this._unsortedViewMap.subarray(insAt), insAt + 1);
            this._unsortedViewMap = nextUns;
          }
        }
        if (entry.physFormulaOp) {
          this._physFormulaColOps.push(entry.physFormulaOp);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        this._colMutationEpoch++;
        break;
      }
      case 'deleteRows': {
        if (entry.tailCleared && entry.tailCleared.length > 0) {
          for (let i = 0; i < entry.tailCleared.length; i++) {
            const ch = entry.tailCleared[i];
            this._applyCellChange(ch.rowId, ch.colId, '', false);
          }
        }
        if (entry.tailShift && entry.tailShift.count > 0) {
          const { startOff, count } = entry.tailShift;
          const threshold = startOff + count;
          const toShift = [];
          for (const [rid, rowEdits] of this._cellEdits.entries()) {
            if (!isVirtualTailRowId(rid)) continue;
            const off = virtualTailOffset(rid);
            if (off >= threshold) {
              toShift.push({ off, rid, rowEdits });
            }
          }
          if (toShift.length > 0) {
            toShift.sort((a, b) => a.off - b.off);
            for (let i = 0; i < toShift.length; i++) {
              const item = toShift[i];
              this._cellEdits.delete(item.rid);
              const newRid = (VIRTUAL_TAIL_ROW_BASE + (item.off - count)) >>> 0;
              this._cellEdits.set(newRid, item.rowEdits);
            }
            this._cellEditsVersion++;
          }
        }
        const entries = entry.entries || [];
        if (typeof entry.promotedTailBase === 'number' && this._tailOffsetBase < entry.promotedTailBase) {
          const promoteEnd = entry.promotedTailBase;
          if (this._unfilteredViewMap !== null) {
            const existing = new Set(this._unfilteredViewMap);
            const toAppend = [];
            for (let off = this._tailOffsetBase; off < promoteEnd; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid) && !existing.has(rid)) toAppend.push(rid);
            }
            if (toAppend.length > 0) {
              const prevLen = this._unfilteredViewMap.length;
              const grown = new Uint32Array(prevLen + toAppend.length);
              grown.set(this._unfilteredViewMap, 0);
              for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
              this._unfilteredViewMap = grown;
            }
          }
          if (this._unsortedViewMap !== null && this._unsortedTailOffsetBase < promoteEnd) {
            const existing = new Set(this._unsortedViewMap);
            const toAppend = [];
            for (let off = this._unsortedTailOffsetBase; off < promoteEnd; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid) && !existing.has(rid)) toAppend.push(rid);
            }
            if (toAppend.length > 0) {
              const prevLen = this._unsortedViewMap.length;
              const grown = new Uint32Array(prevLen + toAppend.length);
              grown.set(this._unsortedViewMap, 0);
              for (let k = 0; k < toAppend.length; k++) grown[prevLen + k] = toAppend[k];
              this._unsortedViewMap = grown;
            }
            this._unsortedTailOffsetBase = promoteEnd;
          }
          this._tailOffsetBase = promoteEnd;
        }
        if (entries.length > 0) {
          this._materializeViewMapIfNeeded();
          const toRemove = new Set(entries.map((e) => e.rowId));
          let physChanged = false;
          for (const e of entries) {
            if (e.isTail) {
              this._deletedTailRows.add(e.rowId);
              const tPos = this._tailMatchingIds.indexOf(e.rowId);
              if (tPos !== -1) this._tailMatchingIds.splice(tPos, 1);
            } else if (e.isInserted) {
              this._insertedRows.delete(e.rowId);
              const pos = this._insertedMatchingIds.indexOf(e.rowId);
              if (pos !== -1) this._insertedMatchingIds.splice(pos, 1);
            } else {
              this._deletedPhysicalRows.add(e.rowId);
              physChanged = true;
            }
          }
          if (physChanged) this._cellEditsVersion++;
          const next = new Uint32Array(Math.max(0, this._viewMap.length - toRemove.size));
          let dst = 0;
          for (let i = 0; i < this._viewMap.length; i++) {
            if (!toRemove.has(this._viewMap[i])) next[dst++] = this._viewMap[i];
          }
          this._viewMap = dst === next.length ? next : next.slice(0, dst);
          if (this._filteredRowIds !== null && toRemove.size > 0) {
            this._filteredRowIds = this._filteredRowIds.filter((id) => !toRemove.has(id));
          }
          if (this._unfilteredViewMap !== null && toRemove.size > 0) {
            this._unfilteredViewMap = this._unfilteredViewMap.filter((id) => !toRemove.has(id));
          }
          if (this._unsortedViewMap !== null && toRemove.size > 0) {
            this._unsortedViewMap = this._unsortedViewMap.filter((id) => !toRemove.has(id));
          }
        }
        if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
          for (let i = 0; i < entry.physFormulaOps.length; i++) {
            this._physFormulaColOps.push(entry.physFormulaOps[i]);
          }
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        this._colMutationEpoch++;
        break;
      }
      case 'insertColumn':
        if (entry.poppedTrailingCol && this._columns.length >= MAX_GRID_COLS) {
          this._columns.pop();
        }
        this._columns.splice(entry.atCol, 0, entry.colDef ? { ...entry.colDef } : entry.colDef);
        if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount + entry.baseColDelta);
        this._shiftColIndicesInState(entry.atCol, +1);
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (entry.physFormulaOp) {
          this._physFormulaColOps.push(entry.physFormulaOp);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        if (Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else void this.applyFilters();
        }
        break;
      case 'deleteColumn':
        this._columns.splice(entry.atCol, 1);
        if (entry.colDef && entry.colDef.origCol >= 0 && entry.addedDeletedOrigCol !== false && !this._columns.some((c) => c && c.origCol === entry.colDef.origCol)) {
          this._deletedOrigCols.add(entry.colDef.origCol);
        }
        if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount + entry.baseColDelta);
        this._shiftColIndicesInState(entry.atCol, -1);
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (entry.physFormulaOp) {
          this._physFormulaColOps.push(entry.physFormulaOp);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        if (entry.removedFilter != null || entry.removedSort || (entry.removedSorts && entry.removedSorts.length > 0) || Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else this._reconcileViewAfterRemovedFilter();
        }
        break;
      case 'deleteColumns': {
        const items = entry.items || [];
        const count = items.length;
        if (count > 0) {
          this._columns.splice(entry.atCol, count);
          for (let i = 0; i < count; i++) {
            const cd = items[i]?.colDef;
            if (cd && cd.origCol >= 0 && items[i].addedDeletedOrigCol !== false && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
              this._deletedOrigCols.add(cd.origCol);
            }
          }
          if (entry.baseColDelta) this._baseColCount = Math.max(0, this._baseColCount + entry.baseColDelta);
          this._shiftColIndicesOnRangeDelete(entry.atCol, count);
          if (Array.isArray(entry.fallbackCols) && entry.fallbackCols.length > 0) {
            this._columns.push(...entry.fallbackCols.map((fb) => (fb ? { ...fb } : fb)));
          }
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            this._physFormulaColOps.push(entry.physFormulaOp);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = 0; i < entry.formulaRewrites.length; i++) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
            }
          }
          if (items.some((it) => it.removedFilter != null || it.removedSort || (it.removedSorts && it.removedSorts.length > 0)) || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else this._reconcileViewAfterRemovedFilter();
          }
        }
        break;
      }
      case 'renameColumn': {
        const colDef = this._columns.find((c) => c.id === entry.colId);
        if (colDef) {
          colDef.name = entry.nextName;
          if (entry.nextName !== '') colDef.isTrailing = false;
        }
        this._hasHeader = this.hasHeader();
        this._columnsVersion++;
        break;
      }
      case 'compound':
      case 'headerRowMode': {
        if (Array.isArray(entry.subEntries)) {
          for (let i = 0; i < entry.subEntries.length; i++) {
            this._redoStack.push(entry.subEntries[i]);
            if (this.redo({ deferReconcile: true })) {
              this._undoStack.pop();
            }
          }
          if (!deferReconcile && this._pendingDeferredReconcile) {
            this._pendingDeferredReconcile = false;
            this._reconcileViewAfterRemovedFilter();
          }
        }
        if (Array.isArray(entry.colRenames)) {
          for (let i = 0; i < entry.colRenames.length; i++) {
            const r = entry.colRenames[i];
            const cd = this._columns.find((c) => c.id === r.colId);
            if (cd) {
              cd.name = r.nextName;
              if (r.nextName !== '') cd.isTrailing = false;
            }
          }
        }
        if (Array.isArray(entry.colAutoTypes)) {
          for (let i = 0; i < entry.colAutoTypes.length; i++) {
            const t = entry.colAutoTypes[i];
            const cd = this._columns.find((c) => c.id === t.colId);
            if (cd && !cd.typeManual) {
              cd.type = t.nextType;
              cd.autoType = t.nextAutoType;
              cd.isBinaryBool = t.nextBinary;
              cd.autoBinaryBool = t.nextBinary;
            }
          }
        }
        if (entry.type === 'headerRowMode') {
          this._hasHeader = Boolean(entry.nextHasHeader);
        }
        this._columnsVersion++;
        break;
      }
      case 'moveColumns': {
        const { fromCol, count, toCol } = entry;
        const srcEnd = fromCol + count - 1;
        const moved = this._columns.splice(fromCol, count);
        this._columns.splice(toCol, 0, ...moved);
        if (Array.isArray(entry.nextTrailingEntries)) {
          const tMap = new Map(entry.nextTrailingEntries);
          for (let i = 0; i < this._columns.length; i++) {
            const cd = this._columns[i];
            if (cd && tMap.has(cd.id)) cd.isTrailing = tMap.get(cd.id);
          }
        }
        if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
        const mapCol = (c) => {
          if (c >= fromCol && c <= srcEnd) return toCol + (c - fromCol);
          if (toCol < fromCol) return c >= toCol && c < fromCol ? c + count : c;
          return c > srcEnd && c <= toCol + count - 1 ? c - count : c;
        };
        if (this._sortSpecs.length > 0) {
          this._sortSpecs = this._sortSpecs.map((s) => ({ ...s, col: mapCol(s.col) }));
        }
        if (this._filterMap.size > 0) {
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            nextFilters.set(mapCol(c), spec);
          }
          this._filterMap = nextFilters;
        }
        if (entry.physFormulaOp) {
          this._physFormulaColOps.push(entry.physFormulaOp);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        this._colMutationEpoch++;
        this._columnsVersion++;
        break;
      }
      case 'moveRows': {
        const { fromRow, count, toRow, sortedOnly } = entry;
        if (sortedOnly) {
          if (this._sortSpecs.length > 0 && !this._isFilterActive() && this._viewMap !== null) {
            if (this._unsortedViewMap === this._viewMap) this._viewMap = this._viewMap.slice();
            if (typeof entry.promotedTailBase === 'number' && this._tailOffsetBase < entry.promotedTailBase) {
              const extraCount = entry.promotedTailBase - this._tailOffsetBase;
              const prevLen = this._viewMap.length;
              const grown = new Uint32Array(prevLen + extraCount);
              grown.set(this._viewMap, 0);
              for (let off = 0; off < extraCount; off++) {
                grown[prevLen + off] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + off) >>> 0;
              }
              this._viewMap = grown;
              this._tailOffsetBase = entry.promotedTailBase;
            }
            if (fromRow + count <= this._viewMap.length && toRow + count <= this._viewMap.length) {
              this._rotateUint32Block(this._viewMap, fromRow, count, toRow);
            }
          }
        } else if (this._sortSpecs.length > 0) {
          if (this._unsortedViewMap === null) {
            this._unsortedViewMap = this._rebuildUnsortedViewMap(null, this._unsortedTailOffsetBase) || new Uint32Array(0);
          } else {
            this._unsortedViewMap = this._unsortedViewMap.slice();
          }
          if (fromRow + count <= this._unsortedViewMap.length && toRow + count <= this._unsortedViewMap.length) {
            this._rotateUint32Block(this._unsortedViewMap, fromRow, count, toRow);
          }
        } else if (this._isFilterActive()) {
          if (this._unfilteredViewMap === null) {
            const unfList = [];
            for (let r = 0; r < this._totalPhysicalRows; r++) {
              if (!this._deletedPhysicalRows.has(r)) unfList.push(r);
            }
            for (let off = 0; off < this._tailOffsetBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid)) unfList.push(rid);
            }
            this._unfilteredViewMap = Uint32Array.from(unfList);
          } else {
            this._unfilteredViewMap = this._unfilteredViewMap.slice();
          }
          if (typeof entry.promotedTailBase === 'number' && this._tailOffsetBase < entry.promotedTailBase) {
            const present = new Set(this._unfilteredViewMap);
            const toAppend = [];
            for (let off = this._tailOffsetBase; off < entry.promotedTailBase; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedTailRows.has(rid) && !present.has(rid)) toAppend.push(rid);
            }
            if (toAppend.length > 0) {
              const grownUnf = new Uint32Array(this._unfilteredViewMap.length + toAppend.length);
              grownUnf.set(this._unfilteredViewMap, 0);
              for (let i = 0; i < toAppend.length; i++) grownUnf[this._unfilteredViewMap.length + i] = toAppend[i];
              this._unfilteredViewMap = grownUnf;
            }
            this._tailOffsetBase = entry.promotedTailBase;
          }
          if (fromRow + count <= this._unfilteredViewMap.length && toRow + count <= this._unfilteredViewMap.length) {
            this._rotateUint32Block(this._unfilteredViewMap, fromRow, count, toRow);
          }
          this._viewMap = this._buildFilteredViewMapPreservingOrder(
            this._filteredRowIds || new Uint32Array(0),
            this._insertedMatchingIds,
            this._tailMatchingIds
          );
        } else {
          this._materializeViewMapIfNeeded();
          if (typeof entry.promotedTailBase === 'number' && this._tailOffsetBase < entry.promotedTailBase) {
            const extraCount = entry.promotedTailBase - this._tailOffsetBase;
            const prevLen = this._viewMap.length;
            const grown = new Uint32Array(prevLen + extraCount);
            grown.set(this._viewMap, 0);
            for (let off = 0; off < extraCount; off++) {
              grown[prevLen + off] = (VIRTUAL_TAIL_ROW_BASE + this._tailOffsetBase + off) >>> 0;
            }
            this._viewMap = grown;
            this._tailOffsetBase = entry.promotedTailBase;
          }
          if (fromRow + count <= this._viewMap.length && toRow + count <= this._viewMap.length) {
            this._rotateUint32Block(this._viewMap, fromRow, count, toRow);
          }
          this._maybeReleaseIdentityViewMap();
        }
        if (entry.physFormulaOp) {
          this._physFormulaColOps.push(entry.physFormulaOp);
        }
        if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
          for (let i = 0; i < entry.formulaRewrites.length; i++) {
            const fr = entry.formulaRewrites[i];
            this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
          }
        }
        this._colMutationEpoch++;
        break;
      }
      case 'copyColumns': {
        if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
          for (let i = 0; i < entry.physFormulaOps.length; i++) {
            this._physFormulaColOps.push(entry.physFormulaOps[i]);
          }
        }
        const baseAt = entry.atCol | 0;
        const count = entry.count | 0;
        this.ensureCapacity(0, baseAt + count + 4);
        const oldItems = entry.oldItems || [];
        const newItems = entry.newItems || [];
        let hadFilterOrSort = false;
        for (let k = 0; k < newItems.length; k++) {
          const at = baseAt + k;
          if (this._filterMap.has(at)) {
            this._filterMap.delete(at);
            hadFilterOrSort = true;
          }
          for (let si = this._sortSpecs.length - 1; si >= 0; si--) {
            if (this._sortSpecs[si].col === at) {
              this._sortSpecs.splice(si, 1);
              hadFilterOrSort = true;
            }
          }
          const ni = newItems[k];
          if (ni?.colDef) {
            this._columns[at] = {
              ...ni.colDef,
              concatSpec: ni.colDef.concatSpec ? cloneConcatSpec(ni.colDef.concatSpec) : undefined,
            };
            if (ni.colDef.origCol >= 0) {
              this._deletedOrigCols.delete(ni.colDef.origCol);
            }
            if (ni.clearedBitmap) {
              this._clearedColBitmaps.set(ni.colDef.id, new Uint8Array(ni.clearedBitmap));
            }
          }
        }
        for (let k = 0; k < oldItems.length; k++) {
          const oldIt = oldItems[k];
          if (oldIt?.addedDeletedOrigCol && oldIt.colDef?.origCol >= 0 && !this._columns.some((c) => c && c.origCol === oldIt.colDef.origCol)) {
            this._deletedOrigCols.add(oldIt.colDef.origCol);
          }
        }
        if (Array.isArray(entry.newEdits)) {
          for (let i = 0; i < entry.newEdits.length; i++) {
            const ne = entry.newEdits[i];
            this._applyCellChange(ne.rowId, ne.colId, ne.val, true);
          }
        }
        if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (hadFilterOrSort || Boolean(this._globalQuery)) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else this._reconcileViewAfterRemovedFilter();
        }
        break;
      }
      case 'concatColumns': {
        const clonedNewDef = entry.newColDef
          ? {
              ...entry.newColDef,
              concatSpec: entry.newColDef.concatSpec ? cloneConcatSpec(entry.newColDef.concatSpec) : null,
            }
          : null;
        if (entry.mode === 'insert') {
          if (entry.poppedTrailingCol && this._columns.length >= MAX_GRID_COLS) {
            this._columns.pop();
          }
          if (clonedNewDef) {
            this._columns.splice(entry.atCol, 0, clonedNewDef);
          }
          if (clonedNewDef && Array.isArray(entry.newColEdits)) {
            for (let i = 0; i < entry.newColEdits.length; i++) {
              this._applyCellChange(entry.newColEdits[i].rowId, clonedNewDef.id, entry.newColEdits[i].val, true);
            }
          }
          if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
          this._shiftColIndicesInState(entry.atCol, +1);
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            this._physFormulaColOps.push(entry.physFormulaOp);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = 0; i < entry.formulaRewrites.length; i++) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
            }
          }
          if (Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else void this.applyFilters();
          }
        } else {
          const items = entry.items || [];
          const count = items.length;
          const colLow = entry.c1 | 0;
          const colHigh = entry.c2 | 0;
          if (clonedNewDef) {
            this._columns.splice(colLow, count, clonedNewDef);
          }
          if (clonedNewDef && Array.isArray(entry.newColEdits)) {
            for (let i = 0; i < entry.newColEdits.length; i++) {
              this._applyCellChange(entry.newColEdits[i].rowId, clonedNewDef.id, entry.newColEdits[i].val, true);
            }
          }
          for (let i = 0; i < count; i++) {
            const cd = items[i]?.colDef;
            if (cd && cd.origCol >= 0 && items[i].addedDeletedOrigCol !== false && !this._columns.some((c) => c && c.origCol === cd.origCol)) {
              this._deletedOrigCols.add(cd.origCol);
            }
          }
          if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
          const netShift = Math.max(0, count - 1);
          let hadRemovedFilterOrSort = false;
          const nextSort = [];
          for (const s of this._sortSpecs) {
            if (s.col >= colLow && s.col <= colHigh) {
              hadRemovedFilterOrSort = true;
              continue;
            }
            nextSort.push({ ...s, col: s.col > colHigh ? s.col - netShift : s.col });
          }
          this._sortSpecs = nextSort;
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            if (c >= colLow && c <= colHigh) {
              hadRemovedFilterOrSort = true;
              continue;
            }
            nextFilters.set(c > colHigh ? c - netShift : c, spec);
          }
          this._filterMap = nextFilters;

          if (Array.isArray(entry.physFormulaOps) && entry.physFormulaOps.length > 0) {
            for (let i = 0; i < entry.physFormulaOps.length; i++) {
              this._physFormulaColOps.push(entry.physFormulaOps[i]);
            }
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = 0; i < entry.formulaRewrites.length; i++) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
            }
          }
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (hadRemovedFilterOrSort || items.some((it) => it.removedFilter != null || it.removedSort || (it.removedSorts && it.removedSorts.length > 0)) || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else this._reconcileViewAfterRemovedFilter();
          }
        }
        break;
      }
      case 'splitColumn': {
        const clonedDefs = (entry.newColDefs || []).map((cd) => ({
          ...cd,
          concatSpec: cd.concatSpec ? cloneConcatSpec(cd.concatSpec) : null,
        }));
        const cnt = entry.count || clonedDefs.length || 0;
        const atCol = entry.atCol | 0;
        if (Array.isArray(entry.poppedTrailingCols) && entry.poppedTrailingCols.length > 0) {
          for (let i = 0; i < entry.poppedTrailingCols.length; i++) {
            if (this._columns.length > 0) this._columns.pop();
          }
        }
        if (entry.mode === 'insert') {
          if (cnt > 0) {
            this._columns.splice(atCol, 0, ...clonedDefs);
          }
          if (Array.isArray(entry.newEdits)) {
            for (let i = 0; i < entry.newEdits.length; i++) {
              const ne = entry.newEdits[i];
              this._applyCellChange(ne.rowId, ne.colId, ne.val, true);
            }
          }
          if (Array.isArray(entry.srcChanges)) {
            for (let i = 0; i < entry.srcChanges.length; i++) {
              const sc = entry.srcChanges[i];
              this._applyCellChange(sc.rowId, sc.colId, sc.next, true);
            }
          }
          if (cnt > 0) {
            if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
            this._shiftColIndicesInState(atCol, +cnt);
          }
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (entry.physFormulaOp) {
            this._physFormulaColOps.push(entry.physFormulaOp);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = 0; i < entry.formulaRewrites.length; i++) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
            }
          }
          if (Boolean(this._globalQuery) || (Array.isArray(entry.srcChanges) && this._filterMap.has(entry.srcCol))) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else void this.applyFilters();
          }
        } else {
          const oldIt = entry.oldItem;
          this._columns.splice(atCol, 1, ...clonedDefs);
          if (Array.isArray(entry.newEdits)) {
            for (let i = 0; i < entry.newEdits.length; i++) {
              const ne = entry.newEdits[i];
              this._applyCellChange(ne.rowId, ne.colId, ne.val, true);
            }
          }
          const ocd = oldIt?.colDef;
          if (ocd && ocd.origCol >= 0 && oldIt.addedDeletedOrigCol !== false && !this._columns.some((c) => c && c.origCol === ocd.origCol)) {
            this._deletedOrigCols.add(ocd.origCol);
          }
          if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
          const netShift = Math.max(0, cnt - 1);
          let hadRemovedFilterOrSort = false;
          const nextSort = [];
          for (const s of this._sortSpecs) {
            if (s.col === atCol) {
              hadRemovedFilterOrSort = true;
              continue;
            }
            nextSort.push({ ...s, col: s.col > atCol ? s.col + netShift : s.col });
          }
          this._sortSpecs = nextSort;
          const nextFilters = new Map();
          for (const [c, spec] of this._filterMap.entries()) {
            if (c === atCol) {
              hadRemovedFilterOrSort = true;
              continue;
            }
            nextFilters.set(c > atCol ? c + netShift : c, spec);
          }
          this._filterMap = nextFilters;

          if (entry.physFormulaOp) {
            this._physFormulaColOps.push(entry.physFormulaOp);
          }
          if (Array.isArray(entry.formulaRewrites) && entry.formulaRewrites.length > 0) {
            for (let i = 0; i < entry.formulaRewrites.length; i++) {
              const fr = entry.formulaRewrites[i];
              this._applyCellChange(fr.rowId, fr.colId, fr.nextVal, true);
            }
          }
          this._colMutationEpoch++;
          this._columnsVersion++;
          if (hadRemovedFilterOrSort || oldIt?.removedFilter != null || oldIt?.removedSort || (oldIt?.removedSorts && oldIt.removedSorts.length > 0) || Boolean(this._globalQuery)) {
            if (deferReconcile) this._pendingDeferredReconcile = true;
            else this._reconcileViewAfterRemovedFilter();
          }
        }
        break;
      }
      case 'caseTransformCols': {
        const oldItems = entry.oldItems || [];
        const newItems = entry.newItems || [];
        let touchedFilter = Boolean(this._globalQuery);
        let touchedSort = false;
        for (let k = 0; k < newItems.length; k++) {
          const ni = newItems[k];
          const at = ni?.colIdx ?? -1;
          if (at >= 0 && at < this._columns.length && ni?.colDef) {
            this._columns[at] = {
              ...ni.colDef,
              concatSpec: ni.colDef.concatSpec ? cloneConcatSpec(ni.colDef.concatSpec) : undefined,
            };
          }
          if (this._filterMap.has(at)) touchedFilter = true;
          if (this._sortSpecs.some((s) => s.col === at)) touchedSort = true;
        }
        for (let k = 0; k < oldItems.length; k++) {
          const oi = oldItems[k];
          if (oi?.addedDeletedOrigCol && oi.colDef?.origCol >= 0 && !this._columns.some((c) => c && c.origCol === oi.colDef.origCol)) {
            this._deletedOrigCols.add(oi.colDef.origCol);
          }
        }
        if (Array.isArray(entry.newEdits)) {
          for (let i = 0; i < entry.newEdits.length; i++) {
            const ne = entry.newEdits[i];
            this._applyCellChange(ne.rowId, ne.colId, ne.val, true);
          }
        }
        if (entry.nextBaseColCount !== undefined) this._baseColCount = entry.nextBaseColCount;
        this._colMutationEpoch++;
        this._columnsVersion++;
        if (touchedFilter) {
          if (deferReconcile) this._pendingDeferredReconcile = true;
          else void this.applyFilters();
        } else if (touchedSort) {
          if (deferReconcile) {
            this._pendingDeferredReconcile = true;
          } else {
            void this._executeSort().then((applied) => {
              if (applied !== false) {
                this._viewVersion++;
                this._onInvalidate();
              }
            });
          }
        }
        break;
      }
    }

    if (entry.nextRev !== undefined) this._currentRev = entry.nextRev;
    this._undoStack.push(entry);
    this._historyVersion++;
    this._viewVersion++;
    this._diffSessionCache.clear();
    this._onInvalidate();
    return true;
  }

  // ==========================================================================
  // Helpers to Snapshot Sparse Overlay for Workers
  // ==========================================================================

  _getColMapping() {
    return this._columns.map((c) => c.origCol);
  }

  async _evaluateCanonicalFormulaBatch(items, targetMap = null, tempPages = null, guardFn = null) {
    if (!items || items.length === 0) return targetMap;
    const seenKeys = new Set();
    const seenFormulas = new Set();
    const formulas = [];
    const toEval = [];
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (!entry) continue;
      const rid = entry[0];
      const lc = entry[1];
      const rawFormula = entry[2];
      if (!this.isColumnFormulaEnabled(lc)) continue;
      if (typeof rawFormula !== 'string' || rawFormula.length <= 1 || rawFormula.charCodeAt(0) !== 61 || rawFormula.slice(1).trim().length === 0) continue;
      const key = `${rid}:${lc}`;
      if ((targetMap && targetMap.has(key)) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      toEval.push([rid, lc, rawFormula, key]);
      if (!seenFormulas.has(rawFormula)) {
        seenFormulas.add(rawFormula);
        formulas.push(rawFormula);
      }
    }
    if (toEval.length === 0) return targetMap;

    const pages = tempPages || new Map();
    const ok = await this._loadFormulaDepPages(formulas, pages, 6, guardFn, true);
    if (!ok || (guardFn && !guardFn())) return null;

    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    const out = targetMap || new Map();
    for (let i = 0; i < toEval.length; i++) {
      const [rid, lc, rawFormula, key] = toEval[i];
      const uRow = this._getCanonicalRowForRowId(rid);
      const currentKey = uRow >= 0 ? `${uRow}:${lc}` : `phys:${rid}:${lc}`;
      const val = evaluateFormula(
        rawFormula,
        (rr, cc) => {
          const v = this._peekCanonicalRawCellForFormula(rr, cc, pages);
          return v === LOADING_SENTINEL ? '' : v;
        },
        { currentKey, isFormulaCol }
      );
      out.set(key, val === LOADING_SENTINEL ? '' : val);
    }
    return out;
  }

  async _preEvalEditedFormulasForCols(colSetOrNull, tempPages = null, guardFn = null) {
    if (this._cellEdits.size === 0) return null;
    const colIdToLogical = new Map();
    if (colSetOrNull === null) {
      for (let i = 0; i < this._columns.length; i++) {
        if (this._isFormulaEnabledCol(this._columns[i])) colIdToLogical.set(this._columns[i].id, i);
      }
    } else {
      for (const lc of colSetOrNull) {
        if (lc >= 0 && lc < this._columns.length && this._isFormulaEnabledCol(this._columns[lc])) {
          colIdToLogical.set(this._columns[lc].id, lc);
        }
      }
    }
    if (colIdToLogical.size === 0) return null;
    const items = [];
    for (const [rid, rowEdits] of this._cellEdits.entries()) {
      for (const [colId, rawVal] of rowEdits.entries()) {
        const lc = colIdToLogical.get(colId);
        if (lc === undefined) continue;
        if (typeof rawVal === 'string' && rawVal.length > 1 && rawVal.charCodeAt(0) === 61 && rawVal.slice(1).trim().length > 0) {
          items.push([rid, lc, rawVal]);
        }
      }
    }
    if (items.length === 0) return null;
    return this._evaluateCanonicalFormulaBatch(items, null, tempPages, guardFn);
  }

  _extractWorkerPhysFormulas(results) {
    if (!results || results.length === 0) return null;
    let out = null;
    for (let i = 0; i < results.length; i++) {
      const pf = results[i] && results[i].physFormulas;
      if (pf && pf.length > 0) {
        if (!out) out = [];
        for (let k = 0; k < pf.length; k++) out.push(pf[k]);
      }
    }
    return out;
  }

  async _scanPhysicalFormulasInCols(targetCols, formulaTempPages, isStaleFn) {
    const cols = [];
    if (Array.isArray(targetCols)) {
      for (let i = 0; i < targetCols.length; i++) {
        const c = targetCols[i] | 0;
        if (c < 0 || c >= this._columns.length) continue;
        const cd = this._columns[c];
        if (this._isFormulaEnabledCol(cd) && (cd.origCol >= 0 || Boolean(cd.concatSpec))) {
          cols.push(c);
        }
      }
    }
    if (cols.length === 0 || this._isBlankSheet || this._totalPhysicalRows <= 0) {
      return new Map();
    }

    let preEvalMap = new Map();
    const workerDesc = this._source ? this._source.toWorkerDescriptor() : null;
    const canUseWorkerPool = Boolean(workerDesc && this._pool.supported && !this._isBlankSheet && this._totalPhysicalRows > 0);
    if (canUseWorkerPool) {
      try {
        const colMapping = this._getColMapping();
        const colFormulaFlags = this._getColFormulaFlags();
        const colConcatSpecs = this._getColConcatSpecs();
        const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
        const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
        const totalTarget = this._totalPhysicalRows;
        const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(totalTarget / Math.max(1, this._pageSize * 4))));
        const jobs = [];
        for (let i = 0; i < partCount; i++) {
          const s = Math.floor((i * totalTarget) / partCount);
          const e = Math.floor(((i + 1) * totalTarget) / partCount);
          if (s >= e) continue;
          const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
          const deletedRows = [];
          if (this._deletedPhysicalRows.size > 0) {
            for (const rid of this._deletedPhysicalRows) {
              if (rid >= s && rid < e) deletedRows.push(rid);
            }
          }
          const cellOverrides = [];
          if (this._cellEdits.size > 0) {
            for (const [rid, rowEdits] of this._cellEdits.entries()) {
              if (isInsertedRowId(rid) || rid < s || rid >= e) continue;
              for (let j = 0; j < cols.length; j++) {
                const lc = cols[j];
                if (rowEdits.has(this._columns[lc].id)) {
                  cellOverrides.push([rid, lc, '']);
                }
              }
            }
          }
          const clearedColBitmaps = [];
          if (this._clearedColBitmaps.size > 0) {
            const baseByte = Math.max(0, s >>> 3);
            const rawEndByte = (e + 7) >>> 3;
            for (let j = 0; j < cols.length; j++) {
              const lc = cols[j];
              const bm = this._clearedColBitmaps.get(this._columns[lc].id);
              if (!bm || baseByte >= bm.length) continue;
              const endByte = Math.min(bm.length, rawEndByte);
              let anyNonZero = false;
              for (let b = baseByte; b < endByte; b++) {
                if (bm[b] !== 0) {
                  anyNonZero = true;
                  break;
                }
              }
              if (anyNonZero) {
                clearedColBitmaps.push({ col: lc, baseByte, bits: bm.slice(baseByte, endByte) });
              }
            }
          }
          jobs.push({
            msg: {
              type: 'scanPhysFormulas',
              source: workerDesc,
              pageOffsets,
              basePageIdx,
              pageSize: this._pageSize,
              totalPhysicalRows: this._totalPhysicalRows,
              startRow: s,
              endRow: e,
              delimByte: this._delimByte,
              colMapping,
              colFormulaFlags,
              colConcatSpecs,
              colConcatFormulaBaseOpIds,
              targetCols: cols,
              deletedRows,
              cellOverrides,
              clearedColBitmaps,
              physFormulaColOps: workerPhysFormulaColOps,
            }
          });
        }
        const results = await this._pool.runBatch(jobs);
        if (isStaleFn()) return null;
        const foundPhys = this._extractWorkerPhysFormulas(results);
        if (foundPhys && foundPhys.length > 0) {
          preEvalMap = await this._evaluateCanonicalFormulaBatch(
            foundPhys,
            preEvalMap,
            formulaTempPages,
            () => !isStaleFn()
          );
          if (!preEvalMap || isStaleFn()) return null;
        }
        return preEvalMap;
      } catch (err) {
        if (isStaleFn()) return null;
        this._pool.disable(err && err.message ? err.message : String(err));
      }
    }

    const totalPages = this._indexedPageCount;
    for (let pStart = 0; pStart < totalPages; pStart += 32) {
      const pageSet = new Set();
      for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) pageSet.add(p);
      const tMap = await this._loadTempPagesMap(pageSet, false);
      if (isStaleFn()) return null;
      const batchFormulas = [];
      for (let p = pStart; p < Math.min(totalPages, pStart + 32); p++) {
        const rows = tMap.get(p) || this._pageCache.get(p)?.rows;
        if (!rows) continue;
        const baseRid = p * this._pageSize;
        for (let r = 0; r < rows.length; r++) {
          const rid = baseRid + r;
          if (this._deletedPhysicalRows.has(rid)) continue;
          const re = this._cellEdits.get(rid);
          for (let j = 0; j < cols.length; j++) {
            const lc = cols[j];
            const cd = this._columns[lc];
            if ((re && re.has(cd.id)) || this._isPhysCellClearedByBitmap(rid, cd.id)) continue;
            const raw = this._evalPhysicalColValue(cd, rid, rows[r]);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61 && raw.slice(1).trim().length > 0) {
              const fk = `${rid}:${lc}`;
              if (!preEvalMap.has(fk)) {
                batchFormulas.push([rid, lc, raw]);
              }
            }
          }
        }
      }
      if (batchFormulas.length > 0) {
        preEvalMap = await this._evaluateCanonicalFormulaBatch(
          batchFormulas,
          preEvalMap,
          formulaTempPages,
          () => !isStaleFn()
        );
        if (!preEvalMap || isStaleFn()) return null;
      }
    }
    return preEvalMap;
  }

  _addPhysOverridesFromBatch(items, preEvalFormulas, targetByRow = null) {
    if (!items || items.length === 0 || !preEvalFormulas) return targetByRow;
    const byRow = targetByRow || new Map();
    for (let i = 0; i < items.length; i++) {
      const rid = items[i][0];
      const lc = items[i][1];
      if (isInsertedRowId(rid)) continue;
      const key = `${rid}:${lc}`;
      if (!preEvalFormulas.has(key)) continue;
      const val = preEvalFormulas.get(key);
      let arr = byRow.get(rid);
      if (!arr) {
        arr = [];
        byRow.set(rid, arr);
      }
      let replaced = false;
      for (let j = 0; j < arr.length; j++) {
        if (arr[j][0] === lc) {
          arr[j][1] = val;
          replaced = true;
          break;
        }
      }
      if (!replaced) arr.push([lc, val]);
    }
    return byRow;
  }

  _collectOverlayForRange(startPhysRow, endPhysRow, rowIdsSubset = null, preEvalFormulas = null, physOverridesByRow = null) {
    if (rowIdsSubset && rowIdsSubset.length > 0) {
      let minPhys = Infinity;
      let maxPhys = -1;
      for (let i = 0; i < rowIdsSubset.length; i++) {
        const rid = rowIdsSubset[i];
        if (isInsertedRowId(rid)) continue;
        if (rid < minPhys) minPhys = rid;
        if (rid > maxPhys) maxPhys = rid;
      }
      if (maxPhys >= minPhys) {
        startPhysRow = minPhys;
        endPhysRow = maxPhys + 1;
      } else {
        startPhysRow = 0;
        endPhysRow = 0;
      }
    }

    let subsetSet = null;
    if (rowIdsSubset && this._deletedPhysicalRows.size + this._cellEdits.size + (physOverridesByRow ? physOverridesByRow.size : 0) > 0) {
      subsetSet = new Set(rowIdsSubset);
    }

    const deletedRows = [];
    if (this._deletedPhysicalRows.size > 0) {
      for (const rid of this._deletedPhysicalRows) {
        if (subsetSet ? subsetSet.has(rid) : rid >= startPhysRow && rid < endPhysRow) {
          deletedRows.push(rid);
        }
      }
    }

    const cellOverrides = [];
    if (this._cellEdits.size > 0) {
      const colIdToLogical = new Map();
      for (let i = 0; i < this._columns.length; i++) {
        colIdToLogical.set(this._columns[i].id, i);
      }
      const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
      for (const [rid, rowEdits] of this._cellEdits.entries()) {
        if (isInsertedRowId(rid)) continue;
        if (subsetSet ? !subsetSet.has(rid) : rid < startPhysRow || rid >= endPhysRow) continue;
        for (const [colId, rawVal] of rowEdits.entries()) {
          const lc = colIdToLogical.get(colId);
          if (lc === undefined) continue;
          const curKey = this._viewMap === null ? `${rid}:${lc}` : `phys:${rid}:${lc}`;
          let eff = rawVal;
          if (this._isFormulaEnabledCol(this._columns[lc]) && typeof rawVal === 'string' && rawVal.startsWith('=')) {
            const preKey = `${rid}:${lc}`;
            if (preEvalFormulas && preEvalFormulas.has(preKey)) {
              eff = preEvalFormulas.get(preKey);
            } else {
              const useCanon = this._isFilterActive() || this._sortSpecs.length > 0;
              eff = useCanon
                ? evaluateFormula(
                  rawVal,
                  (r, c) => {
                    const v = this._peekCanonicalRawCellForFormula(r, c, null);
                    return v === LOADING_SENTINEL ? '' : v;
                  },
                  { currentKey: `${this._getCanonicalRowForRowId(rid)}:${lc}`, isFormulaCol }
                )
                : evaluateFormula(rawVal, (r, c) => this.getRawCell(r, c), { currentKey: curKey, isFormulaCol });
            }
          }
          cellOverrides.push([rid, lc, eff === LOADING_SENTINEL ? rawVal : eff]);
        }
      }
    }

    if (physOverridesByRow && physOverridesByRow.size > 0) {
      for (const [rid, entries] of physOverridesByRow.entries()) {
        if (isInsertedRowId(rid)) continue;
        if (subsetSet ? !subsetSet.has(rid) : rid < startPhysRow || rid >= endPhysRow) continue;
        const rowEdits = this._cellEdits.get(rid);
        for (let i = 0; i < entries.length; i++) {
          const lc = entries[i][0];
          const colDef = this._columns[lc];
          if (!colDef) continue;
          if (rowEdits && rowEdits.has(colDef.id)) continue;
          cellOverrides.push([rid, lc, entries[i][1]]);
        }
      }
    }

    const clearedColBitmaps = [];
    if (this._clearedColBitmaps.size > 0 && endPhysRow > startPhysRow) {
      const baseByte = Math.max(0, startPhysRow >>> 3);
      const rawEndByte = (endPhysRow + 7) >>> 3;
      for (let lc = 0; lc < this._columns.length; lc++) {
        const bm = this._clearedColBitmaps.get(this._columns[lc].id);
        if (!bm || baseByte >= bm.length) continue;
        const endByte = Math.min(bm.length, rawEndByte);
        let anyNonZero = false;
        for (let b = baseByte; b < endByte; b++) {
          if (bm[b] !== 0) {
            anyNonZero = true;
            break;
          }
        }
        if (anyNonZero) {
          clearedColBitmaps.push({ col: lc, baseByte, bits: bm.slice(baseByte, endByte) });
        }
      }
    }

    return { deletedRows, cellOverrides, clearedColBitmaps };
  }

  _getPageOffsetsSliceForRows(startPhysRow, endPhysRow) {
    if (this._pageOffsetsSab) {
      return { pageOffsets: new Float64Array(this._pageOffsetsSab), basePageIdx: 0 };
    }
    if (startPhysRow >= endPhysRow || this._pageOffsets.length === 0) {
      return { pageOffsets: new Float64Array(0), basePageIdx: 0 };
    }
    const firstPage = Math.floor(startPhysRow / this._pageSize);
    const lastPage = Math.min(this._indexedPageCount - 1, Math.floor((endPhysRow - 1) / this._pageSize));
    const slice = this._pageOffsets.slice(firstPage, lastPage + 2);
    return { pageOffsets: slice, basePageIdx: firstPage };
  }

  _getInsertedRowCellValue(rowId, logicalCol, preEvalFormulas = null) {
    const colDef = this._columns[logicalCol];
    if (!colDef) return '';
    const formulaOk = this._isFormulaEnabledCol(colDef);
    const preKey = `${rowId}:${logicalCol}`;
    if (formulaOk && preEvalFormulas && preEvalFormulas.has(preKey)) {
      return preEvalFormulas.get(preKey);
    }
    const rowEdits = this._cellEdits.get(rowId);
    const raw = rowEdits && rowEdits.has(colDef.id) ? rowEdits.get(colDef.id) : '';
    if (formulaOk && raw.startsWith('=')) {
      const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
      const useCanon = this._isFilterActive() || this._sortSpecs.length > 0;
      return useCanon
        ? evaluateFormula(
          raw,
          (r, c) => {
            const v = this._peekCanonicalRawCellForFormula(r, c, null);
            return v === LOADING_SENTINEL ? '' : v;
          },
          { currentKey: `${this._getCanonicalRowForRowId(rowId)}:${logicalCol}`, isFormulaCol }
        )
        : evaluateFormula(raw, (r, c) => this.getRawCell(r, c), { currentKey: `phys:${rowId}:${logicalCol}`, isFormulaCol });
    }
    return raw;
  }

  _matchesFiltersForInsertedRow(rowId, filterEntries, queryLower, preEvalFormulas = null) {
    for (let i = 0; i < filterEntries.length; i++) {
      const f = filterEntries[i];
      const val = this._getInsertedRowCellValue(rowId, f.col, preEvalFormulas);
      if (!matchFilterSpec(val, f, f.colType)) return false;
    }
    if (queryLower) {
      let hit = false;
      for (let c = 0; c < this._columns.length; c++) {
        if (String(this._getInsertedRowCellValue(rowId, c, preEvalFormulas)).toLowerCase().includes(queryLower)) {
          hit = true;
          break;
        }
      }
      if (!hit) return false;
    }
    return true;
  }

  // ==========================================================================
  // Multicore Late-Materialization Filter & Global Search
  // ==========================================================================

  getActiveFilters() {
    return new Map(this._filterMap);
  }

  getGlobalSearch() {
    return this._globalQuery;
  }

  async setGlobalSearch(query) {
    return this.applyFilters(undefined, query == null ? '' : String(query));
  }

  async clearAllFilters() {
    return this.applyFilters(new Map(), '');
  }

  _getEditedVirtualTailRowIds() {
    const out = [];
    for (const [rowId, rowEdits] of this._cellEdits.entries()) {
      if (!isVirtualTailRowId(rowId)) continue;
      let any = false;
      for (const [, val] of rowEdits.entries()) {
        if (val !== '' && val != null) { any = true; break; }
      }
      if (any) out.push(rowId >>> 0);
    }
    out.sort((a, b) => a - b);
    return out;
  }

  async applyFilters(filterMap, globalQuery) {
    const opSeq = ++this._filterOpSeq;
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;

    let stagedFilterMap = null;
    if (filterMap !== undefined) {
      stagedFilterMap = new Map();
      if (filterMap instanceof Map) {
        for (const [k, v] of filterMap.entries()) {
          if (v) stagedFilterMap.set(Number(k), v);
        }
      } else if (filterMap && typeof filterMap === 'object') {
        for (const k of Object.keys(filterMap)) {
          if (filterMap[k]) stagedFilterMap.set(Number(k), filterMap[k]);
        }
      }
    }
    const stagedGlobalQuery = globalQuery !== undefined ? String(globalQuery || '').trim() : undefined;

    await this._indexingPromise;
    if (opSeq !== this._filterOpSeq || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return { stale: true };
    }
    const t0 = nowMs();

    const prevHadFilter = this._filteredRowIds !== null || this._isFilterActive();
    const prevViewMap = this._viewMap;
    const prevUnfilteredBase = this._sortSpecs.length > 0
      ? (this._unsortedViewMap ? this._unsortedViewMap.slice() : null)
      : prevViewMap;
    const nextFilterMap = stagedFilterMap !== null ? stagedFilterMap : new Map(this._filterMap);
    const nextGlobalQuery = stagedGlobalQuery !== undefined ? stagedGlobalQuery : this._globalQuery;

    const totalRows = Math.max(0, this._totalPhysicalRows + this._insertedRows.size - this._deletedPhysicalRows.size);
    const hasFilter = nextFilterMap.size > 0 || nextGlobalQuery.length > 0;

    if (!hasFilter) {
      if (this._sortSpecs.length > 0) {
        const stagedInsMatch = Array.from(this._insertedRows);
        const applied = await this._executeSort(opSeq, null, {
          filterMap: nextFilterMap,
          globalQuery: nextGlobalQuery,
          filteredRowIds: null,
          insertedMatchingIds: stagedInsMatch,
          commitOnSuccess: () => {
            this._filterMap = nextFilterMap;
            this._globalQuery = nextGlobalQuery;
            this._unfilteredViewMap = null;
            this._filteredRowIds = null;
            this._insertedMatchingIds = stagedInsMatch;
            this._tailMatchingIds = [];
          },
        });
        if (applied === false || opSeq !== this._filterOpSeq || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return { stale: true };
        }
      } else {
        this._filterMap = nextFilterMap;
        this._globalQuery = nextGlobalQuery;
        const savedUnfiltered = this._unfilteredViewMap;
        this._unfilteredViewMap = null;
        this._filteredRowIds = null;
        this._insertedMatchingIds = Array.from(this._insertedRows);
        this._tailMatchingIds = [];
        if (!prevHadFilter) {
          this._viewMap = prevViewMap;
        } else if (savedUnfiltered !== null) {
          const list = [];
          const seen = new Set();
          for (let i = 0; i < savedUnfiltered.length; i++) {
            const rid = savedUnfiltered[i];
            if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
            if (isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
            list.push(rid);
            seen.add(rid);
          }
          for (const rid of this._insertedRows) {
            if (!seen.has(rid)) list.push(rid);
          }
          this._viewMap = Uint32Array.from(list);
          this._maybeReleaseIdentityViewMap();
        } else if (this._insertedRows.size > 0 || this._deletedPhysicalRows.size > 0) {
          this._tailOffsetBase = 0;
          const list = [];
          for (const rid of this._insertedRows) list.push(rid);
          for (let r = 0; r < this._totalPhysicalRows; r++) {
            if (!this._deletedPhysicalRows.has(r)) list.push(r);
          }
          this._viewMap = Uint32Array.from(list);
        } else {
          this._tailOffsetBase = 0;
          this._viewMap = null;
        }
      }
      const filterMs = nowMs() - t0;
      this._lastOpName = 'clearFilters';
      this._lastOpMs = filterMs;
      this._viewVersion++;
      this._onInvalidate();
      return { filterMs, matchedRows: this.getRowCount(), totalRows };
    }

    const shouldSaveUnfiltered = !prevHadFilter;

    // Serialize filterMap entries cleanly for structured clone
    const filterEntries = [];
    for (const [col, spec] of nextFilterMap.entries()) {
      if (col < 0 || col >= this._columns.length || !this._columns[col]) continue;
      filterEntries.push({
        col,
        colType: this._columns[col].type,
        allowedValues: spec.allowedValues != null ? Array.from(spec.allowedValues) : null,
        excludedValues: spec.excludedValues != null ? Array.from(spec.excludedValues) : null,
        includeBlanks: spec.includeBlanks,
        condition: spec.condition || null
      });
    }

    const isFilterValid = () => (
      opSeq === this._filterOpSeq &&
      startGen === this._generation &&
      startColEpoch === this._colMutationEpoch
    );
    const formulaTempPages = new Map();
    const inspectedCols = nextGlobalQuery.length > 0 ? null : new Set(filterEntries.map((f) => f.col));
    let preEvalFormulas = await this._preEvalEditedFormulasForCols(inspectedCols, formulaTempPages, isFilterValid);
    if (!isFilterValid()) {
      return { stale: true };
    }

    const workerDesc = this._source ? this._source.toWorkerDescriptor() : null;
    const colMapping = this._getColMapping();
    const colTypes = this.getColumnTypes();
    const rowCountPhys = this._totalPhysicalRows;
    let combined;

    if (this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const qLower = (nextGlobalQuery || '').toLowerCase();
      const matched = [];
      for (let off = 0; off <= maxEditedTailOffset; off++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
        if (this._deletedTailRows.has(rid)) continue;
        if (!this._matchesFiltersForInsertedRow(rid, filterEntries, qLower, preEvalFormulas)) continue;
        matched.push(rid);
      }
      combined = Uint32Array.from(matched);
    } else if (rowCountPhys === 0 || !workerDesc) {
      combined = new Uint32Array(0);
    } else if (this._pool.supported) {
      const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(rowCountPhys / this._pageSize)));
      const rowsPerPart = Math.ceil(rowCountPhys / partCount);
      const colFormulaFlags = this._getColFormulaFlags();
      const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
      const buildFilterJobs = (preMap, physByRow, allowRaw) => {
        const jobs = [];
        for (let i = 0; i < partCount; i++) {
          const s = i * rowsPerPart;
          const e = Math.min(rowCountPhys, s + rowsPerPart);
          if (s >= e) continue;
          const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
          const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
          jobs.push({
            msg: {
              type: 'scanFilter',
              source: workerDesc,
              pageOffsets,
              basePageIdx,
              pageSize: this._pageSize,
              totalPhysicalRows: rowCountPhys,
              startRow: s,
              endRow: e,
              delimByte: this._delimByte,
              colMapping,
              colTypes,
              colFormulaFlags,
              colConcatSpecs,
                    colConcatFormulaBaseOpIds,
              filters: filterEntries,
              globalQuery: nextGlobalQuery,
              deletedRows,
              cellOverrides,
              clearedColBitmaps,
              physFormulaColOps: workerPhysFormulaColOps,
              allowRawFormulas: allowRaw
            }
          });
        }
        return jobs;
      };
      try {
        let results = await this._pool.runBatch(buildFilterJobs(preEvalFormulas, null, false));
        if (!isFilterValid()) {
          return { stale: true };
        }
        const foundPhys = this._extractWorkerPhysFormulas(results);
        if (foundPhys && foundPhys.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            foundPhys,
            preEvalFormulas || new Map(),
            formulaTempPages,
            isFilterValid
          );
          if (!preEvalFormulas || !isFilterValid()) {
            return { stale: true };
          }
          const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
          results = await this._pool.runBatch(buildFilterJobs(preEvalFormulas, physOverridesByRow, true));
          if (!isFilterValid()) {
            return { stale: true };
          }
        }
        let totalMatched = 0;
        for (let i = 0; i < results.length; i++) totalMatched += results[i].rowIds.length;
        combined = new Uint32Array(totalMatched);
        let off = 0;
        for (let i = 0; i < results.length; i++) {
          combined.set(results[i].rowIds, off);
          off += results[i].rowIds.length;
        }
      } catch (err) {
        if (!isFilterValid()) {
          return { stale: true };
        }
        this._pool.disable(err && err.message ? err.message : String(err));
        combined = await this._fallbackFilterScan(filterEntries, nextGlobalQuery, opSeq, startGen, startColEpoch, preEvalFormulas, formulaTempPages);
        if (!combined || !isFilterValid()) {
          return { stale: true };
        }
      }
    } else {
      // Fallback (Node / workers disabled): time-sliced row scan
      combined = await this._fallbackFilterScan(filterEntries, nextGlobalQuery, opSeq, startGen, startColEpoch, preEvalFormulas, formulaTempPages);
      if (!combined || !isFilterValid()) {
        return { stale: true };
      }
    }

    if (!isFilterValid()) {
      return { stale: true };
    }

    // Check inserted rows & edited virtual tail rows on main thread (O(edits)).
    const queryLower = nextGlobalQuery.toLowerCase();
    const matchedInserted = [];
    for (const rid of this._insertedRows) {
      if (this._matchesFiltersForInsertedRow(rid, filterEntries, queryLower, preEvalFormulas)) {
        matchedInserted.push(rid);
      }
    }
    const matchedTail = [];
    if (!this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const upperTailOff = Math.max(this._tailOffsetBase - 1, maxEditedTailOffset);
      for (let off = 0; off <= upperTailOff; off++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (this._matchesFiltersForInsertedRow(rid, filterEntries, queryLower, preEvalFormulas)) {
          matchedTail.push(rid);
        }
      }
    }

    if (this._sortSpecs.length > 0) {
      const applied = await this._executeSort(opSeq, null, {
        filterMap: nextFilterMap,
        globalQuery: nextGlobalQuery,
        filteredRowIds: combined,
        insertedMatchingIds: matchedInserted,
        commitOnSuccess: () => {
          this._filterMap = nextFilterMap;
          this._globalQuery = nextGlobalQuery;
          if (shouldSaveUnfiltered) {
            this._unfilteredViewMap = prevUnfilteredBase;
          }
          this._filteredRowIds = combined;
          this._insertedMatchingIds = matchedInserted;
          this._tailMatchingIds = matchedTail;
        },
      });
      if (applied === false || opSeq !== this._filterOpSeq || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
        return { stale: true };
      }
    } else {
      this._filterMap = nextFilterMap;
      this._globalQuery = nextGlobalQuery;
      if (shouldSaveUnfiltered) {
        this._unfilteredViewMap = prevUnfilteredBase;
      }
      this._filteredRowIds = combined;
      this._insertedMatchingIds = matchedInserted;
      this._tailMatchingIds = matchedTail;
      if (this._unfilteredViewMap !== null || matchedInserted.length > 0 || matchedTail.length > 0) {
        this._viewMap = this._buildFilteredViewMapPreservingOrder(combined, matchedInserted, matchedTail);
      } else {
        this._viewMap = combined;
      }
    }

    const filterMs = nowMs() - t0;
    this._lastOpName = this._globalQuery && this._filterMap.size === 0 ? 'globalSearch' : 'filter';
    this._lastOpMs = filterMs;
    this._viewVersion++;
    this._onInvalidate();
    return { filterMs, matchedRows: this.getRowCount(), totalRows };
  }

  _buildFilteredViewMapPreservingOrder(physMatched, insertedMatched, tailMatched) {
    if (this._unfilteredViewMap !== null) {
      const matchedSet = new Set();
      for (let i = 0; i < physMatched.length; i++) matchedSet.add(physMatched[i]);
      for (let i = 0; i < insertedMatched.length; i++) matchedSet.add(insertedMatched[i]);
      for (let i = 0; i < tailMatched.length; i++) matchedSet.add(tailMatched[i]);

      const ordered = [];
      const uvm = this._unfilteredViewMap;
      for (let i = 0; i < uvm.length; i++) {
        const rid = uvm[i];
        if (matchedSet.delete(rid)) {
          ordered.push(rid);
        }
      }
      if (matchedSet.size > 0) {
        for (let i = 0; i < insertedMatched.length; i++) {
          if (matchedSet.delete(insertedMatched[i])) ordered.push(insertedMatched[i]);
        }
        for (let i = 0; i < physMatched.length; i++) {
          if (matchedSet.delete(physMatched[i])) ordered.push(physMatched[i]);
        }
        for (let i = 0; i < tailMatched.length; i++) {
          if (matchedSet.delete(tailMatched[i])) ordered.push(tailMatched[i]);
        }
      }
      return Uint32Array.from(ordered);
    }
    const merged = new Uint32Array(insertedMatched.length + physMatched.length + tailMatched.length);
    for (let i = 0; i < insertedMatched.length; i++) merged[i] = insertedMatched[i];
    merged.set(physMatched, insertedMatched.length);
    const tailBase = insertedMatched.length + physMatched.length;
    for (let i = 0; i < tailMatched.length; i++) merged[tailBase + i] = tailMatched[i];
    return merged;
  }

  async _fallbackFilterScan(
    filterEntries,
    globalQuery,
    opSeq = null,
    startGen = this._generation,
    startColEpoch = this._colMutationEpoch,
    preEvalFormulas = null,
    formulaTempPages = null
  ) {
    const queryLower = (globalQuery || '').toLowerCase();
    const matched = [];
    const total = this._totalPhysicalRows;
    const pinnedFilters = [];
    for (let fi = 0; fi < filterEntries.length; fi++) {
      const f = filterEntries[fi];
      const colDef = this._columns[f.col];
      if (!colDef) continue;
      pinnedFilters.push({ f, colDef, formulaOk: this._isFormulaEnabledCol(colDef) });
    }
    const pinnedCols = this._columns.slice();
    const pinnedColFormulaOk = pinnedCols.map((cd) => this._isFormulaEnabledCol(cd));
    const hasFormulaOps = this._physFormulaColOps.length > 0;
    const pages = formulaTempPages || new Map();
    const isStale = () => (
      (opSeq !== null && opSeq !== this._filterOpSeq) ||
      startGen !== this._generation ||
      startColEpoch !== this._colMutationEpoch
    );
    for (let p = 0; p < this._indexedPageCount; p++) {
      if (isStale()) return null;
      const buf = await this._source.readRange(this._pageOffsets[p], this._pageOffsets[p + 1]);
      if (isStale()) return null;
      const parsed = parseRowsInSlice(buf, this._delimByte, 0, this._pageSize, p === this._indexedPageCount - 1);
      const pageItems = [];
      for (let i = 0; i < parsed.rows.length; i++) {
        const rid = p * this._pageSize + i;
        if (rid >= total || this._deletedPhysicalRows.has(rid)) continue;
        const row = parsed.rows[i];
        const re = this._cellEdits.get(rid);
        if (queryLower) {
          for (let c = 0; c < pinnedCols.length; c++) {
            const colDef = pinnedCols[c];
            if (!colDef || !pinnedColFormulaOk[c] || (!colDef.concatSpec && (colDef.origCol < 0 || colDef.origCol >= row.length))) continue;
            if ((re && re.has(colDef.id)) || this._isPhysCellClearedByBitmap(rid, colDef.id)) continue;
            const raw = this._evalPhysicalColValue(colDef, rid, row);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
              const key = `${rid}:${c}`;
              if (!preEvalFormulas || !preEvalFormulas.has(key)) {
                pageItems.push([rid, c, raw]);
              }
            }
          }
        } else {
          for (let fi = 0; fi < pinnedFilters.length; fi++) {
            const { f, colDef, formulaOk } = pinnedFilters[fi];
            if (!colDef || !formulaOk || (!colDef.concatSpec && (colDef.origCol < 0 || colDef.origCol >= row.length))) continue;
            if ((re && re.has(colDef.id)) || this._isPhysCellClearedByBitmap(rid, colDef.id)) continue;
            const raw = this._evalPhysicalColValue(colDef, rid, row);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
              const key = `${rid}:${f.col}`;
              if (!preEvalFormulas || !preEvalFormulas.has(key)) {
                pageItems.push([rid, f.col, raw]);
              }
            }
          }
        }
      }
      if (pageItems.length > 0) {
        preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
          pageItems,
          preEvalFormulas || new Map(),
          pages,
          () => !isStale()
        );
        if (!preEvalFormulas || isStale()) return null;
      }
      for (let i = 0; i < parsed.rows.length; i++) {
        const rid = p * this._pageSize + i;
        if (rid >= total || this._deletedPhysicalRows.has(rid)) continue;
        const row = parsed.rows[i];
        const re = this._cellEdits.get(rid);
        let ok = true;
        for (let fi = 0; fi < pinnedFilters.length; fi++) {
          const { f, colDef, formulaOk } = pinnedFilters[fi];
          let v;
          if (re && re.has(colDef.id)) {
            v = re.get(colDef.id);
          } else if (this._isPhysCellClearedByBitmap(rid, colDef.id)) {
            v = '';
          } else {
            v = this._evalPhysicalColValue(colDef, rid, row);
          }
          if (formulaOk && typeof v === 'string' && v.length > 1 && v.charCodeAt(0) === 61 && preEvalFormulas && preEvalFormulas.has(`${rid}:${f.col}`)) {
            v = preEvalFormulas.get(`${rid}:${f.col}`);
          }
          if (!matchFilterSpec(v, f, f.colType)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        if (queryLower) {
          let hit = false;
          for (let c = 0; c < pinnedCols.length; c++) {
            const colDef = pinnedCols[c];
            if (!colDef) continue;
            let v;
            if (re && re.has(colDef.id)) {
              v = re.get(colDef.id);
            } else if (this._isPhysCellClearedByBitmap(rid, colDef.id)) {
              v = '';
            } else {
              v = this._evalPhysicalColValue(colDef, rid, row);
            }
            if (pinnedColFormulaOk[c] && typeof v === 'string' && v.length > 1 && v.charCodeAt(0) === 61 && preEvalFormulas && preEvalFormulas.has(`${rid}:${c}`)) {
              v = preEvalFormulas.get(`${rid}:${c}`);
            }
            if (String(v).toLowerCase().includes(queryLower)) {
              hit = true;
              break;
            }
          }
          if (!hit) continue;
        }
        matched.push(rid);
      }
      if ((p & 31) === 31) {
        await yieldFrame();
        if (isStale()) return null;
      }
    }
    if (isStale()) return null;
    return Uint32Array.from(matched);
  }

  // ==========================================================================
  // Multicore Late-Materialization Multi-Column Sort
  // ==========================================================================

  getSortSpecs() {
    return this._sortSpecs.map((s) =>
      s.mode === 'length'
        ? { col: s.col, dir: s.dir, mode: 'length' }
        : { col: s.col, dir: s.dir }
    );
  }

  _rebuildUnsortedViewMap(savedUnsorted, savedTailBase) {
    if (savedUnsorted !== null) {
      const list = [];
      const seen = new Set();
      for (let i = 0; i < savedUnsorted.length; i++) {
        const rid = savedUnsorted[i];
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
        list.push(rid);
        seen.add(rid);
      }
      for (const rid of this._insertedRows) {
        if (!seen.has(rid)) list.push(rid);
      }
      return Uint32Array.from(list);
    }
    if (this._insertedRows.size === 0 && this._deletedPhysicalRows.size === 0 && savedTailBase === 0) {
      return null;
    }
    const list = [];
    for (let r = 0; r < this._totalPhysicalRows; r++) {
      if (!this._deletedPhysicalRows.has(r)) list.push(r);
    }
    for (const rid of this._insertedRows) list.push(rid);
    return Uint32Array.from(list);
  }

  async applySort(sortSpecs) {
    const sortSeq = ++this._sortOpSeq;
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    await this._indexingPromise;
    if (sortSeq !== this._sortOpSeq || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return { stale: true };
    }
    const t0 = nowMs();

    const prevWasSorted = this._sortSpecs.length > 0;
    const nextSpecs = Array.isArray(sortSpecs)
      ? sortSpecs
          .filter((s) => s && s.col >= 0 && s.col < this._columns.length)
          .map((s) =>
            s.mode === 'length'
              ? { col: s.col, dir: s.dir === 'desc' ? 'desc' : 'asc', mode: 'length' }
              : { col: s.col, dir: s.dir === 'desc' ? 'desc' : 'asc' }
          )
      : [];

    if (nextSpecs.length === 0) {
      this._sortSpecs = [];
      if (prevWasSorted) {
        const savedUnsorted = this._unsortedViewMap;
        const savedTailBase = this._unsortedTailOffsetBase;
        this._unsortedViewMap = null;
        this._unsortedTailOffsetBase = 0;
        const restored = this._rebuildUnsortedViewMap(savedUnsorted, savedTailBase);
        this._tailOffsetBase = savedTailBase;
        if (this._filteredRowIds !== null) {
          this._unfilteredViewMap = restored;
          const physFiltered = this._deletedPhysicalRows.size > 0
            ? this._filteredRowIds.filter((rid) => !this._deletedPhysicalRows.has(rid))
            : this._filteredRowIds;
          const tailFiltered = (this._deletedPhysicalRows.size > 0 || this._deletedTailRows.size > 0)
            ? this._tailMatchingIds.filter((rid) => !this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid))
            : this._tailMatchingIds;
          if (this._unfilteredViewMap !== null || this._insertedMatchingIds.length > 0 || tailFiltered.length > 0) {
            this._viewMap = this._buildFilteredViewMapPreservingOrder(physFiltered, this._insertedMatchingIds, tailFiltered);
          } else {
            this._viewMap = physFiltered;
          }
        } else {
          this._viewMap = restored;
          this._maybeReleaseIdentityViewMap();
        }
      }
      const sortMs = nowMs() - t0;
      this._lastOpName = 'clearSort';
      this._lastOpMs = sortMs;
      this._viewVersion++;
      this._onInvalidate();
      return { sortMs, rowCount: this.getRowCount() };
    }

    const stagedUnsortedMap = !prevWasSorted
      ? ((this._isFilterActive() ? this._unfilteredViewMap : this._viewMap)?.slice() ?? null)
      : null;
    const stagedUnsortedTailBase = this._tailOffsetBase;

    const applied = await this._executeSort(null, sortSeq, {
      sortSpecs: nextSpecs,
      commitOnSuccess: () => {
        if (!prevWasSorted) {
          this._unsortedViewMap = stagedUnsortedMap;
          this._unsortedTailOffsetBase = stagedUnsortedTailBase;
        }
        this._sortSpecs = nextSpecs;
      },
    });
    if (applied === false || sortSeq !== this._sortOpSeq || startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return { stale: true };
    }
    const sortMs = nowMs() - t0;
    this._lastOpName = 'sort';
    this._lastOpMs = sortMs;
    this._viewVersion++;
    this._onInvalidate();
    return { sortMs, rowCount: this.getRowCount(), engine: this._lastSortEngine };
  }

  async _loadTempPagesMap(missingPagesSet, populateCache = true) {
    const tempPages = new Map();
    if (!missingPagesSet || missingPagesSet.size === 0 || !this._source) return tempPages;
    const sortedPages = Array.from(missingPagesSet).sort((a, b) => a - b);
    let idx = 0;
    while (idx < sortedPages.length) {
      const startPage = sortedPages[idx];
      const winStart = this._pageOffsets[startPage];
      let endIdx = idx;
      while (
        endIdx + 1 < sortedPages.length &&
        this._pageOffsets[sortedPages[endIdx + 1]] - this._pageOffsets[sortedPages[endIdx] + 1] <= COALESCE_GAP_BYTES &&
        this._pageOffsets[sortedPages[endIdx + 1] + 1] - winStart <= MAX_COALESCED_BYTES
      ) {
        endIdx++;
      }
      const winEnd = this._pageOffsets[sortedPages[endIdx] + 1];
      const buf = await this._source.readRange(winStart, winEnd);
      for (let k = idx; k <= endIdx; k++) {
        const p = sortedPages[k];
        const pStart = this._pageOffsets[p] - winStart;
        const pEnd = this._pageOffsets[p + 1] - winStart;
        const isLast = p === this._indexedPageCount - 1 && !this._isIndexing;
        const parsed = parseRowsInSlice(buf.subarray(pStart, pEnd), this._delimByte, 0, this._pageSize, isLast);
        tempPages.set(p, parsed.rows);
        if (populateCache && sortedPages.length <= this._maxCachedPages) {
          this._putPage(p, parsed.rows);
        }
      }
      idx = endIdx + 1;
    }
    return tempPages;
  }

  _getRawCellWithTempPages(viewRow, col, tempPages, allowQueue = true) {
    if (col < 0 || col >= this._columns.length) return '';
    const rowId = this._getRowIdForViewRow(viewRow);
    if (rowId === -1) return '';
    const colDef = this._columns[col];
    const formulaOk = this._isFormulaEnabledCol(colDef);
    const rowEdits = this._cellEdits.get(rowId);
    if (rowEdits && rowEdits.has(colDef.id)) {
      const rawEdit = rowEdits.get(colDef.id);
      return formulaOk ? this._toViewFormulaIfSorted(rawEdit) : rawEdit;
    }
    if (isInsertedRowId(rowId) || (colDef.origCol === -1 && !colDef.concatSpec)) {
      return '';
    }
    if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
      return '';
    }
    const cachedRow = this._peekPhysicalRowCached(rowId);
    if (cachedRow !== null) {
      const rewritten = this._evalPhysicalColValue(colDef, rowId, cachedRow);
      return formulaOk ? this._toViewFormulaIfSorted(rewritten) : rewritten;
    }
    if (tempPages) {
      const p = Math.floor(rowId / this._pageSize);
      const pRows = tempPages.get(p);
      if (pRows) {
        const localIdx = rowId - p * this._pageSize;
        const row = localIdx < pRows.length ? pRows[localIdx] : null;
        const rewritten = row ? this._evalPhysicalColValue(colDef, rowId, row) : '';
        return formulaOk ? this._toViewFormulaIfSorted(rewritten) : rewritten;
      }
    }
    if (!allowQueue) return '';
    const fallback = this.getRawCell(viewRow, col);
    return fallback === LOADING_SENTINEL || fallback == null ? '' : String(fallback);
  }

  async ensureRangeLoaded(r1, r2) {
    await this._indexingPromise;
    const totalRows = this.getRowCount();
    if (totalRows <= 0 || this._isBlankSheet || !this._source || this._indexedPageCount <= 0) return;
    const sr1 = Math.max(0, Math.min(r1 | 0, r2 | 0));
    const sr2 = Math.min(totalRows - 1, Math.max(r1 | 0, r2 | 0));
    if (sr1 > sr2) return;
    const missingPages = new Set();
    for (let vr = sr1; vr <= sr2; vr++) {
      const rid = this._getRowIdForViewRow(vr);
      if (rid >= 0 && !isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
        const p = Math.floor(rid / this._pageSize);
        if (p >= 0 && p < this._indexedPageCount) missingPages.add(p);
      }
    }
    if (missingPages.size > 0) {
      const loaded = await this._loadTempPagesMap(missingPages, true);
      if (missingPages.size > this._maxCachedPages) {
        for (let vr = sr1; vr <= sr2; vr++) {
          const rid = this._getRowIdForViewRow(vr);
          if (rid >= 0 && !isInsertedRowId(rid) && !isVirtualTailRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
            const p = Math.floor(rid / this._pageSize);
            const pRows = loaded.get(p);
            const localIdx = rid - p * this._pageSize;
            if (pRows && localIdx >= 0 && localIdx < pRows.length) {
              this._putParsedRowLRU(rid, pRows[localIdx]);
            }
          }
        }
      }
    }
  }

  async readRangeCells(r1, c1, r2, c2, { raw = false } = {}) {
    await this._indexingPromise;
    const totalRows = this.getRowCount();
    const colCount = this.getColCount();
    if (totalRows === 0 || colCount === 0) return [];
    const sr1 = Math.max(0, Math.min(r1, r2));
    const sr2 = Math.min(totalRows - 1, Math.max(r1, r2));
    const sc1 = Math.max(0, Math.min(c1, c2));
    const sc2 = Math.min(colCount - 1, Math.max(c1, c2));
    if (sr1 > sr2 || sc1 > sc2) return [];

    const missingPages = new Set();
    for (let vr = sr1; vr <= sr2; vr++) {
      const rid = this._getRowIdForViewRow(vr);
      if (rid >= 0 && !isInsertedRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
        const p = Math.floor(rid / this._pageSize);
        if (p < this._indexedPageCount) missingPages.add(p);
      }
    }
    const tempPages = await this._loadTempPagesMap(missingPages);

    const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    if (!raw) {
      const formulas = [];
      for (let vr = sr1; vr <= sr2; vr++) {
        for (let c = sc1; c <= sc2; c++) {
          if (!this.isColumnFormulaEnabled(c)) continue;
          const rawVal = useCanonicalEval
            ? this._getCanonicalRawFormulaForViewRow(vr, c, tempPages)
            : this._getRawCellWithTempPages(vr, c, tempPages, false);
          if (typeof rawVal === 'string' && rawVal.length > 1 && rawVal.charCodeAt(0) === 61) {
            formulas.push(rawVal);
          }
        }
      }
      if (formulas.length > 0) {
        await this._loadFormulaDepPages(formulas, tempPages, 6);
      }
    }

    const out = new Array(sr2 - sr1 + 1);
    for (let vr = sr1; vr <= sr2; vr++) {
      const rowVals = new Array(sc2 - sc1 + 1);
      for (let c = sc1; c <= sc2; c++) {
        const rawVal = String(this._getRawCellWithTempPages(vr, c, tempPages, false) ?? '');
        if (!raw && this.isColumnFormulaEnabled(c) && rawVal.startsWith('=')) {
          const evalFormulaStr = useCanonicalEval
            ? String(this._getCanonicalRawFormulaForViewRow(vr, c, tempPages) ?? '')
            : rawVal;
          const evalKey = useCanonicalEval ? `${this._getCanonicalRowForViewRow(vr)}:${c}` : `${vr}:${c}`;
          const ev = evaluateFormula(
            evalFormulaStr,
            (rr, cc) => useCanonicalEval
              ? this._peekCanonicalRawCellForFormula(rr, cc, tempPages)
              : this._getRawCellWithTempPages(rr, cc, tempPages, false),
            { currentKey: evalKey, isFormulaCol }
          );
          rowVals[c - sc1] = ev === LOADING_SENTINEL ? '' : String(ev ?? '');
        } else {
          rowVals[c - sc1] = rawVal;
        }
      }
      out[vr - sr1] = rowVals;
    }
    return out;
  }

  /**
   * Streams any rectangular view range `[r1..r2, c1..c2]` directly into a serialized
   * `'tsv'`, `'csv'`, or `'markdown'` string by bucketing requested view rows by physical page
   * and reading each physical page AT MOST ONCE in coalesced sequential windows.
   */
  async serializeRangeText(r1, c1, r2, c2, { format = 'tsv', maxChars = 128 * 1024 * 1024 } = {}) {
    const startGen = this._generation;
    await this._indexingPromise;
    if (startGen !== this._generation) return { abortedBySize: false, stale: true, text: '' };

    const totalRows = this.getRowCount();
    const colCount = this.getColCount();
    if (totalRows === 0 || colCount === 0) return { abortedBySize: false, text: '' };

    const sr1 = Math.max(0, Math.min(r1, r2) | 0);
    const sr2 = Math.min(totalRows - 1, Math.max(r1, r2) | 0);
    const sc1 = Math.max(0, Math.min(c1, c2) | 0);
    const sc2 = Math.min(colCount - 1, Math.max(c1, c2) | 0);
    if (sr1 > sr2 || sc1 > sc2) return { abortedBySize: false, text: '' };

    const rowSpan = sr2 - sr1 + 1;
    const colSpan = sc2 - sc1 + 1;
    const fmt = format === 'csv'
      ? 'csv'
      : (format === 'markdown' ? 'markdown' : (format === 'html' ? 'html' : 'tsv'));

    const escapeTsvCell = (val) => {
      const s = val == null ? '' : flattenCellLineBreaks(String(val));
      if (s.indexOf('\t') !== -1 || s.indexOf('"') !== -1) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const escapeMdCell = (val) => {
      const s = val == null ? '' : flattenCellLineBreaks(String(val));
      return s
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/`/g, '\\`')
        .replace(/&((?:amp;)*)lt;(br)(?=\s|\/|>|$)/gi, '&$1amp;lt;$2')
        .replace(/&((?:amp;)*)#(32|9);/g, '&$1amp;#$2;')
        .replace(/<(br)(?=\s|\/|>|$)/gi, '&lt;$1')
        .replace(/^[ \t]+|[ \t]+$/g, (m) => Array.from(m, (ch) => (ch === '\t' ? '&#9;' : '&#32;')).join(''));
    };
    const escapeHtmlCell = (val) => {
      const s = val == null ? '' : flattenCellLineBreaks(String(val));
      return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };

    const formatRowVals = (vals) => {
      if (fmt === 'csv') return serializeCsvRow(vals, ',');
      if (fmt === 'markdown') {
        const parts = new Array(colSpan);
        for (let k = 0; k < colSpan; k++) parts[k] = escapeMdCell(vals[k]);
        return `| ${parts.join(' | ')} |`;
      }
      if (fmt === 'html') {
        const parts = new Array(colSpan);
        for (let k = 0; k < colSpan; k++) parts[k] = `<td>${escapeHtmlCell(vals[k])}</td>`;
        return `  <tr>${parts.join('')}</tr>`;
      }
      if (colSpan === 1) return escapeTsvCell(vals[0]);
      const parts = new Array(colSpan);
      for (let k = 0; k < colSpan; k++) parts[k] = escapeTsvCell(vals[k]);
      return parts.join('\t');
    };

    const colDefs = new Array(colSpan);
    const colFormulaOk = new Uint8Array(colSpan);
    for (let k = 0; k < colSpan; k++) {
      const c = sc1 + k;
      colDefs[k] = this._columns[c];
      colFormulaOk[k] = this.isColumnFormulaEnabled(c) ? 1 : 0;
    }

    const outLines = new Array(rowSpan);
    const pageCount = Math.max(0, this._indexedPageCount | 0);
    const headByPage = pageCount > 0 ? new Int32Array(pageCount).fill(-1) : null;
    const nextSlot = pageCount > 0 ? new Int32Array(rowSpan).fill(-1) : null;
    const rowBuf = new Array(colSpan);
    const formulaSlots = [];
    let charCount = 0;

    // Pre-compute Markdown / HTML header overhead
    let mdPrefix = '';
    let mdUseSheetHeaders = true;
    let mdAlignLine = '';
    let htmlHeaderLine = '';
    if (fmt === 'markdown') {
      const hasHeader = this.hasHeader();
      const allHeaders = this.getHeaders() || [];
      const colTypes = this.getColumnTypes() || [];
      const sliceHeaders = Array.from({ length: colSpan }, (_, dc) => String(allHeaders[sc1 + dc] ?? '').trim());
      mdUseSheetHeaders = Boolean(hasHeader);
      const alignCells = Array.from({ length: colSpan }, (_, dc) => (colTypes[sc1 + dc] === 'number' ? '---:' : '---'));
      mdAlignLine = `| ${alignCells.join(' | ')} |`;
      if (mdUseSheetHeaders) {
        const headCells = sliceHeaders.map((h, dc) => escapeMdCell(h || colIdxToLetters(sc1 + dc)));
        mdPrefix = `| ${headCells.join(' | ')} |\n${mdAlignLine}`;
        charCount += mdPrefix.length + 1;
      } else {
        charCount += mdAlignLine.length + 1;
      }
      if (charCount > maxChars) return { abortedBySize: true, text: '' };
    } else if (fmt === 'html') {
      const hasHeader = this.hasHeader();
      const allHeaders = this.getHeaders() || [];
      const sliceHeaders = Array.from({ length: colSpan }, (_, dc) => String(allHeaders[sc1 + dc] ?? '').trim());
      const useSheetHeaders = Boolean(hasHeader);
      charCount += 16; // "<table>\n</table>"
      if (useSheetHeaders) {
        const headCells = sliceHeaders.map((h, dc) => `<th>${escapeHtmlCell(h || colIdxToLetters(sc1 + dc))}</th>`);
        htmlHeaderLine = `  <tr>${headCells.join('')}</tr>`;
        charCount += htmlHeaderLine.length + 1;
      }
      if (charCount > maxChars) return { abortedBySize: true, text: '' };
    }

    const serializeResolvedRow = (slot, rid, physRow) => {
      const re = this._cellEdits.get(rid);
      let rowHasFormula = false;
      for (let k = 0; k < colSpan; k++) {
        const cd = colDefs[k];
        let v = '';
        if (re && re.has(cd.id)) {
          v = String(re.get(cd.id) ?? '');
        } else if (!isInsertedRowId(rid) && !isVirtualTailRowId(rid)) {
          if (this._isPhysCellClearedByBitmap(rid, cd.id)) {
            v = '';
          } else if (physRow !== null) {
            v = String(this._evalPhysicalColValue(cd, rid, physRow) ?? '');
          }
        }
        rowBuf[k] = v;
        if (colFormulaOk[k] && v.length > 1 && v.charCodeAt(0) === 61) {
          rowHasFormula = true;
        }
      }
      if (rowHasFormula) {
        formulaSlots.push(slot);
        outLines[slot] = '';
        return true;
      }
      const line = formatRowVals(rowBuf);
      outLines[slot] = line;
      charCount += line.length + 1;
      return charCount <= maxChars;
    };

    // Pass 1: Emit cached/inserted/tail rows immediately; bucket uncached physical rows by page index.
    let uncachedCount = 0;
    for (let slot = 0; slot < rowSpan; slot++) {
      const vr = sr1 + slot;
      const rid = this._getRowIdForViewRow(vr);
      if (rid < 0 || isInsertedRowId(rid) || isVirtualTailRowId(rid)) {
        if (!serializeResolvedRow(slot, rid, null)) {
          return { abortedBySize: true, text: '' };
        }
        continue;
      }
      const cached = this._peekPhysicalRowCached(rid);
      if (cached !== null || !headByPage) {
        if (!serializeResolvedRow(slot, rid, cached)) {
          return { abortedBySize: true, text: '' };
        }
        continue;
      }
      const p = Math.floor(rid / this._pageSize);
      if (p >= 0 && p < pageCount) {
        nextSlot[slot] = headByPage[p];
        headByPage[p] = slot;
        uncachedCount++;
      } else if (!serializeResolvedRow(slot, rid, null)) {
        return { abortedBySize: true, text: '' };
      }
    }

    // Pass 2: Read each needed uncached physical page AT MOST ONCE in coalesced sequential 4 MB windows.
    if (uncachedCount > 0 && this._source && headByPage) {
      let p = 0;
      let bytesReadSinceYield = 0;
      while (p < pageCount) {
        while (p < pageCount && headByPage[p] === -1) p++;
        if (p >= pageCount) break;
        const winStartP = p;
        const winStartByte = this._pageOffsets[winStartP];
        let winEndP = winStartP;
        let scanP = winStartP + 1;
        while (scanP < pageCount) {
          if (headByPage[scanP] !== -1) {
            if (this._pageOffsets[scanP + 1] - winStartByte > DEFAULT_CHUNK_SIZE) break;
            winEndP = scanP;
          }
          scanP++;
        }
        const winEndByte = this._pageOffsets[winEndP + 1];
        const buf = await this._source.readRange(winStartByte, winEndByte);
        if (startGen !== this._generation) return { abortedBySize: false, stale: true, text: '' };

        for (let curP = winStartP; curP <= winEndP; curP++) {
          let slot = headByPage[curP];
          if (slot === -1) continue;
          const pStart = this._pageOffsets[curP] - winStartByte;
          const pEnd = this._pageOffsets[curP + 1] - winStartByte;
          const parsedRows = parseRowsInSlice(
            buf.subarray(pStart, pEnd),
            this._delimByte,
            0,
            this._pageSize,
            curP === pageCount - 1
          ).rows;
          const pageBaseRid = curP * this._pageSize;
          while (slot !== -1) {
            const vr = sr1 + slot;
            const rid = this._getRowIdForViewRow(vr);
            const localIdx = rid - pageBaseRid;
            const physRow = localIdx >= 0 && localIdx < parsedRows.length ? parsedRows[localIdx] : null;
            if (!serializeResolvedRow(slot, rid, physRow)) {
              return { abortedBySize: true, text: '' };
            }
            slot = nextSlot[slot];
          }
        }

        bytesReadSinceYield += winEndByte - winStartByte;
        p = winEndP + 1;
        if (p < pageCount && bytesReadSinceYield >= 16 * 1024 * 1024) {
          bytesReadSinceYield = 0;
          await yieldFrame();
          if (startGen !== this._generation) return { abortedBySize: false, stale: true, text: '' };
        }
      }
    }

    // Pass 3 (rare): Evaluate only rows that actually contained active '=' formulas.
    if (formulaSlots.length > 0) {
      for (let i = 0; i < formulaSlots.length; i++) {
        const slot = formulaSlots[i];
        const vr = sr1 + slot;
        const evalRows = await this.readRangeCells(vr, sc1, vr, sc2, { raw: false });
        if (startGen !== this._generation) return { abortedBySize: false, stale: true, text: '' };
        const line = formatRowVals(evalRows[0] || new Array(colSpan).fill(''));
        outLines[slot] = line;
        charCount += line.length + 1;
        if (charCount > maxChars) {
          return { abortedBySize: true, text: '' };
        }
      }
    }

    if (fmt === 'markdown') {
      if (mdUseSheetHeaders) {
        return { abortedBySize: false, text: rowSpan > 0 ? `${mdPrefix}\n${outLines.join('\n')}` : mdPrefix };
      }
      if (rowSpan === 1) {
        return { abortedBySize: false, text: `${outLines[0]}\n${mdAlignLine}` };
      }
      return { abortedBySize: false, text: `${outLines[0]}\n${mdAlignLine}\n${outLines.slice(1).join('\n')}` };
    }

    if (fmt === 'html') {
      const body = outLines.join('\n');
      if (htmlHeaderLine) {
        return {
          abortedBySize: false,
          text: body ? `<table>\n${htmlHeaderLine}\n${body}\n</table>` : `<table>\n${htmlHeaderLine}\n</table>`,
        };
      }
      return {
        abortedBySize: false,
        text: body ? `<table>\n${body}\n</table>` : '<table>\n</table>',
      };
    }

    return { abortedBySize: false, text: outLines.join('\n') };
  }

  _translateCanonicalFormulaForViewMove(canonicalFormula, srcVr, dstVr) {
    if (typeof canonicalFormula !== 'string' || !canonicalFormula.startsWith('=') || canonicalFormula.length <= 1 || srcVr === dstVr) {
      return canonicalFormula;
    }
    const filterActive = this._isFilterActive();
    const sortedUnfiltered = !filterActive && this._sortSpecs.length > 0 && this._viewMap !== null;
    if (!sortedUnfiltered) {
      const deltaRow = filterActive
        ? (this._getCanonicalRowForViewRow(dstVr) - this._getCanonicalRowForViewRow(srcVr))
        : (dstVr - srcVr);
      return deltaRow !== 0 ? translateFormulaReferences(canonicalFormula, deltaRow, 0) : canonicalFormula;
    }

    const mapper = this._getSortFormulaMapper();
    if (!mapper) {
      return translateFormulaReferences(canonicalFormula, dstVr - srcVr, 0);
    }
    const deltaView = (dstVr | 0) - (srcVr | 0);
    const deltaCanon = this._getCanonicalRowForViewRow(dstVr) - this._getCanonicalRowForViewRow(srcVr);

    const parseRef = (tok) => {
      const m = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]*)$/.exec(tok);
      if (!m) return null;
      const col = colLettersToIndex(m[2]);
      const row = Number(m[4]) - 1;
      if (col < 0 || col >= MAX_GRID_COLS || !Number.isSafeInteger(row) || row < 0) return null;
      return { colDollar: m[1], colAlpha: m[2].toUpperCase(), col, rowDollar: m[3], row };
    };
    const isIdStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
    const isIdPart = (ch) => isIdStart(ch) || (ch >= '0' && ch <= '9');

    const mapSingleCanonRef = (ref, tok) => {
      if (ref.rowDollar === '$') return tok;
      const sRow = mapper.uRowToSRow(ref.row);
      if (sRow >= 0) {
        const nextSRow = sRow + deltaView;
        if (nextSRow < 0) return '#REF!';
        const nextURow = mapper.sRowToURow(nextSRow);
        if (nextURow < 0) return '#REF!';
        if (nextURow === ref.row) return tok;
        return `${ref.colDollar}${ref.colAlpha}${ref.rowDollar}${nextURow + 1}`;
      }
      const nextURow = ref.row + deltaCanon;
      if (nextURow < 0) return '#REF!';
      if (nextURow === ref.row) return tok;
      return `${ref.colDollar}${ref.colAlpha}${ref.rowDollar}${nextURow + 1}`;
    };

    const mapRangeCanon = (ref1, ref2, orig, sep) => {
      const rMin = Math.min(ref1.row, ref2.row);
      const rMax = Math.max(ref1.row, ref2.row);
      const spanLen = rMax - rMin + 1;
      let viewContiguous = spanLen <= 4096;
      let sMin = Infinity;
      let sMax = -Infinity;
      if (viewContiguous) {
        for (let r = rMin; r <= rMax; r++) {
          const sr = mapper.uRowToSRow(r);
          if (!(typeof sr === 'number' && sr >= 0)) { viewContiguous = false; break; }
          if (sr < sMin) sMin = sr;
          if (sr > sMax) sMax = sr;
        }
        if (viewContiguous && (sMax - sMin + 1 !== spanLen)) viewContiguous = false;
      }
      if (viewContiguous) {
        const sr1 = (ref1.row <= ref2.row ? sMin : sMax) + (ref1.rowDollar === '$' ? 0 : deltaView);
        const sr2 = (ref1.row <= ref2.row ? sMax : sMin) + (ref2.rowDollar === '$' ? 0 : deltaView);
        if (sr1 < 0 || sr2 < 0) return '#REF!';
        const nsMin = Math.min(sr1, sr2);
        const nsMax = Math.max(sr1, sr2);
        const nSpan = nsMax - nsMin + 1;
        if (nSpan <= 4096) {
          let uMin = Infinity;
          let uMax = -Infinity;
          let canonContiguous = true;
          for (let sr = nsMin; sr <= nsMax; sr++) {
            const ur = mapper.sRowToURow(sr);
            if (!(typeof ur === 'number' && ur >= 0)) { canonContiguous = false; break; }
            if (ur < uMin) uMin = ur;
            if (ur > uMax) uMax = ur;
          }
          if (canonContiguous && (uMax - uMin + 1 === nSpan)) {
            const nu1 = sr1 <= sr2 ? uMin : uMax;
            const nu2 = sr1 <= sr2 ? uMax : uMin;
            if (nu1 === ref1.row && nu2 === ref2.row) return orig;
            return `${ref1.colDollar}${ref1.colAlpha}${ref1.rowDollar}${nu1 + 1}${sep}${ref2.colDollar}${ref2.colAlpha}${ref2.rowDollar}${nu2 + 1}`;
          }
        }
      }
      const nu1 = ref1.rowDollar === '$' ? ref1.row : ref1.row + deltaCanon;
      const nu2 = ref2.rowDollar === '$' ? ref2.row : ref2.row + deltaCanon;
      if (nu1 < 0 || nu2 < 0) return '#REF!';
      if (nu1 === ref1.row && nu2 === ref2.row) return orig;
      return `${ref1.colDollar}${ref1.colAlpha}${ref1.rowDollar}${nu1 + 1}${sep}${ref2.colDollar}${ref2.colAlpha}${ref2.rowDollar}${nu2 + 1}`;
    };

    const body = canonicalFormula.slice(1);
    const len = body.length;
    let out = '';
    let i = 0;
    let changed = false;
    while (i < len) {
      const ch = body[i];
      if (ch === '"') {
        const start = i++;
        while (i < len) {
          if (body[i] === '"') {
            i++;
            if (i < len && body[i] === '"') { i++; continue; }
            break;
          }
          i++;
        }
        out += body.slice(start, i);
        continue;
      }
      if (ch === '#') {
        const start = i++;
        while (i < len && /[A-Za-z0-9_/?!]/.test(body[i])) i++;
        out += body.slice(start, i);
        continue;
      }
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
      if (isIdStart(ch)) {
        const start = i;
        while (i < len && isIdPart(body[i])) i++;
        const tok = body.slice(start, i);
        let k = i;
        while (k < len && (body[k] === ' ' || body[k] === '\t')) k++;
        if (k < len && body[k] === '(') {
          out += tok;
          continue;
        }
        const ref1 = parseRef(tok);
        if (!ref1) {
          out += tok;
          continue;
        }
        let colonPos = i;
        while (colonPos < len && (body[colonPos] === ' ' || body[colonPos] === '\t')) colonPos++;
        if (colonPos < len && body[colonPos] === ':') {
          let afterColon = colonPos + 1;
          while (afterColon < len && (body[afterColon] === ' ' || body[afterColon] === '\t')) afterColon++;
          if (afterColon < len && isIdStart(body[afterColon])) {
            let j = afterColon;
            while (j < len && isIdPart(body[j])) j++;
            const tok2 = body.slice(afterColon, j);
            let k2 = j;
            while (k2 < len && (body[k2] === ' ' || body[k2] === '\t')) k2++;
            const ref2 = !(k2 < len && body[k2] === '(') ? parseRef(tok2) : null;
            if (ref2) {
              const sep = body.slice(i, afterColon);
              const orig = body.slice(start, j);
              i = j;
              const rep = mapRangeCanon(ref1, ref2, orig, sep || ':');
              if (rep !== orig) changed = true;
              out += rep;
              continue;
            }
          }
        }
        const rep = mapSingleCanonRef(ref1, tok);
        if (rep !== tok) changed = true;
        out += rep;
        continue;
      }
      out += ch;
      i++;
    }
    return changed ? '=' + out : canonicalFormula;
  }

  /**
   * Sort ONLY the rows/columns inside `rect` ({ r1, c1, r2, c2 }) by `sortCol`.
   * Leaves every cell outside the rectangle untouched and records one atomic undo step.
   */
  async sortRange(rect, sortCol, dir = 'asc', opts = {}) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    await this._indexingPromise;
    if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return { changedCells: 0, rowCount: 0, stale: true };
    }
    const totalRows = this.getRowCount();
    const colCount = this.getColCount();
    if (!rect || totalRows === 0 || colCount === 0) return { changedCells: 0, rowCount: 0 };

    const r1 = Math.max(0, Math.min(rect.r1, rect.r2));
    const r2 = Math.min(totalRows - 1, Math.max(rect.r1, rect.r2));
    const c1 = Math.max(0, Math.min(rect.c1, rect.c2));
    const c2 = Math.min(colCount - 1, Math.max(rect.c1, rect.c2));
    if (r1 >= r2 || c1 > c2 || c2 >= this._columns.length) return { changedCells: 0, rowCount: r2 >= r1 ? r2 - r1 + 1 : 0 };

    const keyCol = Math.max(c1, Math.min(c2, sortCol | 0));
    const keyOffset = keyCol - c1;
    const sortDir = dir === 'desc' ? 'desc' : 'asc';
    const isLengthMode = Boolean(opts && opts.mode === 'length');

    // Load all uncached physical pages in [r1..r2] into a non-evicting map so >64-page ranges never lose data.
    const missingPages = new Set();
    for (let vr = r1; vr <= r2; vr++) {
      const rid = this._getRowIdForViewRow(vr);
      if (rid >= 0 && !isInsertedRowId(rid) && this._peekPhysicalRowCached(rid) === null) {
        const p = Math.floor(rid / this._pageSize);
        if (p < this._indexedPageCount) missingPages.add(p);
      }
    }
    const tempPages = await this._loadTempPagesMap(missingPages);
    if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch || c1 > c2 || c2 >= this._columns.length) {
      return { changedCells: 0, rowCount: 0, stale: true };
    }

    const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
    const keyFormulaOk = this.isColumnFormulaEnabled(keyCol);
    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    if (keyFormulaOk) {
      const keyFormulas = [];
      for (let vr = r1; vr <= r2; vr++) {
        const rawKey = String(
          (useCanonicalEval
            ? this._getCanonicalRawFormulaForViewRow(vr, keyCol, tempPages)
            : this._getRawCellWithTempPages(vr, keyCol, tempPages)) ?? ''
        );
        if (rawKey.length > 1 && rawKey.charCodeAt(0) === 61) {
          keyFormulas.push(rawKey);
        }
      }
      if (keyFormulas.length > 0) {
        const ok = await this._loadFormulaDepPages(
          keyFormulas,
          tempPages,
          4,
          () => startColEpoch === this._colMutationEpoch && startGen === this._generation
        );
        if (!ok || startGen !== this._generation || startColEpoch !== this._colMutationEpoch || c1 > c2 || c2 >= this._columns.length) {
          return { changedCells: 0, rowCount: 0, stale: true };
        }
      }
    }

    const rowCount = r2 - r1 + 1;
    const width = c2 - c1 + 1;
    const colWillEvalFormula = new Uint8Array(width);
    for (let dc = 0; dc < width; dc++) {
      const colIdx = c1 + dc;
      colWillEvalFormula[dc] = (
        this.isColumnFormulaEnabled(colIdx) ||
        this._canAutoPromoteColToFormulaNumber(this._columns[colIdx])
      ) ? 1 : 0;
    }
    const rows = new Array(rowCount);
    const origCanonMatrix = new Array(rowCount);
    let colType = isLengthMode ? 'length' : (this._columns[keyCol]?.type || 'string');
    let allNonEmptyNumeric = !isLengthMode && colType === 'string';
    let sawNonEmpty = false;

    for (let i = 0; i < rowCount; i++) {
      const vr = r1 + i;
      const vals = new Array(width);
      for (let dc = 0; dc < width; dc++) {
        const colIdx = c1 + dc;
        vals[dc] = String(
          (useCanonicalEval && colWillEvalFormula[dc]
            ? this._getCanonicalRawFormulaForViewRow(vr, colIdx, tempPages)
            : this._getRawCellWithTempPages(vr, colIdx, tempPages)) ?? ''
        );
      }
      origCanonMatrix[i] = vals;
      let keyVal = vals[keyOffset];
      if (keyFormulaOk && keyVal.startsWith('=')) {
        const evalKey = useCanonicalEval ? `${this._getCanonicalRowForViewRow(vr)}:${keyCol}` : `${vr}:${keyCol}`;
        const ev = evaluateFormula(
          keyVal,
          (rr, cc) => useCanonicalEval
            ? this._peekCanonicalRawCellForFormula(rr, cc, tempPages)
            : this._getRawCellWithTempPages(rr, cc, tempPages),
          { currentKey: evalKey, isFormulaCol }
        );
        if (ev !== LOADING_SENTINEL) keyVal = String(ev ?? '');
      }
      if (allNonEmptyNumeric && keyVal !== '') {
        sawNonEmpty = true;
        if (Number.isNaN(parseNumericValue(keyVal))) {
          allNonEmptyNumeric = false;
        }
      }
      rows[i] = { origIdx: i, vals, sortKey: keyVal };
    }
    if (!isLengthMode && colType === 'string' && sawNonEmpty && allNonEmptyNumeric) {
      colType = 'number';
    }

    rows.sort((a, b) => {
      const cmp = compareSortValues(a.sortKey, b.sortKey, colType, sortDir);
      return cmp !== 0 ? cmp : a.origIdx - b.origIdx;
    });

    const edits = [];
    for (let i = 0; i < rowCount; i++) {
      const vr = r1 + i;
      const rowObj = rows[i];
      const srcVr = r1 + rowObj.origIdx;
      const prevRowVals = origCanonMatrix[i];
      for (let dc = 0; dc < width; dc++) {
        let nextVal = rowObj.vals[dc];
        if (colWillEvalFormula[dc] && srcVr !== vr && typeof nextVal === 'string' && nextVal.length > 1 && nextVal.charCodeAt(0) === 61) {
          nextVal = this._translateCanonicalFormulaForViewMove(nextVal, srcVr, vr);
        }
        if (nextVal !== prevRowVals[dc]) {
          edits.push({ viewRow: vr, col: c1 + dc, value: nextVal });
        }
      }
    }

    if (edits.length > 0) {
      const modeLabel = isLengthMode ? ' len(string)' : '';
      this.setCellsBatch(edits, `Sort range${modeLabel} (${sortDir === 'desc' ? 'desc' : 'asc'})`, { canonicalFormulas: true });
    }
    this._lastOpName = 'sortRange';
    return { changedCells: edits.length, rowCount, colCount: width, sortCol: keyCol, dir: sortDir, mode: isLengthMode ? 'length' : 'value' };
  }

  async _executeSort(callerFilterOpSeq = null, existingSortSeq = null, stagedState = null) {
    const sortSeq = existingSortSeq !== null ? existingSortSeq : ++this._sortOpSeq;
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    const isStale = () => (
      sortSeq !== this._sortOpSeq ||
      startGen !== this._generation ||
      startColEpoch !== this._colMutationEpoch ||
      (callerFilterOpSeq !== null && callerFilterOpSeq !== this._filterOpSeq)
    );

    const effSortSpecs = stagedState && stagedState.sortSpecs !== undefined ? stagedState.sortSpecs : this._sortSpecs;
    const effFilteredRowIds = stagedState && 'filteredRowIds' in stagedState ? stagedState.filteredRowIds : this._filteredRowIds;
    const effFilterMap = stagedState && stagedState.filterMap !== undefined ? stagedState.filterMap : this._filterMap;
    const effGlobalQuery = stagedState && 'globalQuery' in stagedState ? stagedState.globalQuery : this._globalQuery;
    const effInsertedMatchingIds = stagedState && stagedState.insertedMatchingIds !== undefined ? stagedState.insertedMatchingIds : this._insertedMatchingIds;
    const effIsFilterActive = effFilterMap.size > 0 || Boolean(effGlobalQuery);

    const specsWithType = [];
    for (let i = 0; i < effSortSpecs.length; i++) {
      const s = effSortSpecs[i];
      if (!s || s.col < 0 || s.col >= this._columns.length || !this._columns[s.col]) continue;
      specsWithType.push({
        col: s.col,
        dir: s.dir,
        colType: s.mode === 'length' ? 'length' : this._columns[s.col].type
      });
    }
    if (specsWithType.length === 0) return false;

    const formulaTempPages = new Map();
    let preEvalCols = null;
    if (!(effIsFilterActive && effGlobalQuery)) {
      preEvalCols = new Set(specsWithType.map((s) => s.col));
      if (effIsFilterActive) {
        for (const fCol of effFilterMap.keys()) preEvalCols.add(fCol);
      }
    }
    let preEvalFormulas = await this._preEvalEditedFormulasForCols(preEvalCols, formulaTempPages, () => !isStale());
    if (isStale()) return false;

    const maybePromoteFormulaSortColTypes = (foundPhys, preMap) => {
      if (!foundPhys || foundPhys.length === 0 || !preMap) return;
      const formulaCols = new Set();
      for (let i = 0; i < foundPhys.length; i++) formulaCols.add(foundPhys[i][1]);
      for (let s = 0; s < specsWithType.length; s++) {
        const sp = specsWithType[s];
        if (sp.colType !== 'string') continue;
        const colDef = this._columns[sp.col];
        if (!colDef || colDef.typeManual) continue;
        if (!formulaCols.has(sp.col)) continue;
        let nonEmpty = 0;
        let numOk = 0;
        const suffix = `:${sp.col}`;
        for (const [k, v] of preMap.entries()) {
          if (!k.endsWith(suffix)) continue;
          const str = v == null ? '' : String(v).trim();
          if (str === '') continue;
          nonEmpty++;
          if (!Number.isNaN(parseNumericValue(str))) numOk++;
        }
        if (nonEmpty > 0 && numOk / nonEmpty >= 0.85) {
          sp.colType = 'number';
          colDef.type = 'number';
          colDef.autoType = 'number';
        }
      }
    };

    const workerDesc = this._source ? this._source.toWorkerDescriptor() : null;
    const colMapping = this._getColMapping();
    const colFormulaFlags = this._getColFormulaFlags();
    const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();
    const useSubset = effFilteredRowIds !== null;
    const totalTarget = useSubset ? effFilteredRowIds.length : this._totalPhysicalRows;

    let sortedPhysical;
    let sortEngine = this._lastSortEngine;
    let maxMergedTailOffset = -1;

    const commitSortedView = (finalViewMap) => {
      if (stagedState && typeof stagedState.commitOnSuccess === 'function') {
        stagedState.commitOnSuccess();
      }
      if (!useSubset) {
        this._unfilteredViewMap = null;
      }
      if (!useSubset && maxMergedTailOffset >= 0) {
        this._tailOffsetBase = Math.max(this._tailOffsetBase, maxMergedTailOffset + 1);
      }
      this._lastSortEngine = sortEngine;
      this._viewMap = finalViewMap;
      return true;
    };

    const gpuEligible = (
      !this._isBlankSheet &&
      totalTarget >= GPU_SORT_ROW_THRESHOLD &&
      specsWithType.length === 1 &&
      (specsWithType[0].colType === 'number' || specsWithType[0].colType === 'date' || specsWithType[0].colType === 'length') &&
      Boolean(workerDesc) &&
      this._pool.supported
    );

    if (this._isBlankSheet) {
      sortEngine = 'CPU';
      const ids = [];
      if (useSubset) {
        if (Array.isArray(effInsertedMatchingIds)) {
          for (let i = 0; i < effInsertedMatchingIds.length; i++) {
            const rid = effInsertedMatchingIds[i];
            if (this._insertedRows.has(rid) && !this._deletedPhysicalRows.has(rid)) ids.push(rid);
          }
        }
        for (let i = 0; i < effFilteredRowIds.length; i++) {
          const rid = effFilteredRowIds[i];
          if (!this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid)) ids.push(rid);
        }
      } else {
        for (const rid of this._insertedRows) {
          ids.push(rid);
        }
        const { maxEditedTailOffset } = this._getTailUsedBounds();
        for (let off = 0; off <= maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedTailRows.has(rid)) ids.push(rid);
        }
        if (maxEditedTailOffset >= 0) {
          maxMergedTailOffset = maxEditedTailOffset;
        }
      }
      ids.sort((ra, rb) => {
        for (let s = 0; s < specsWithType.length; s++) {
          const sp = specsWithType[s];
          const va = this._getInsertedRowCellValue(ra, sp.col, preEvalFormulas);
          const vb = this._getInsertedRowCellValue(rb, sp.col, preEvalFormulas);
          const cmp = compareSortValues(va, vb, sp.colType, sp.dir);
          if (cmp !== 0) return cmp;
        }
        return ra - rb;
      });
      if (isStale()) return false;
      return commitSortedView(Uint32Array.from(ids));
    } else if (totalTarget === 0 || !workerDesc) {
      sortEngine = 'CPU';
      sortedPhysical = new Uint32Array(0);
    } else if (gpuEligible && (await this._gpuCompute.isAvailable())) {
      if (isStale()) return false;
      try {
        const spec0 = specsWithType[0];
        const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(totalTarget / Math.max(1, this._pageSize * 4))));
        const buildExtractJobs = (preMap, physByRow, allowRaw) => {
          const extractJobs = [];
          for (let i = 0; i < partCount; i++) {
            const s = Math.floor((i * totalTarget) / partCount);
            const e = Math.floor(((i + 1) * totalTarget) / partCount);
            if (s >= e) continue;
            if (useSubset) {
              const subset = effFilteredRowIds.slice(s, e);
              const minRow = subset[0];
              const maxRow = subset[subset.length - 1] + 1;
              const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
              const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(minRow, maxRow, subset, preMap, physByRow);
              extractJobs.push({
                msg: {
                  type: 'extractSortKeys',
                  source: workerDesc,
                  pageOffsets,
                  basePageIdx,
                  pageSize: this._pageSize,
                  totalPhysicalRows: this._totalPhysicalRows,
                  rowIdsInput: subset,
                  delimByte: this._delimByte,
                  colMapping,
                  colFormulaFlags,
                  colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                  sortSpec: { col: spec0.col, colType: spec0.colType },
                  deletedRows,
                  cellOverrides,
                  clearedColBitmaps,
                  physFormulaColOps: workerPhysFormulaColOps,
                  allowRawFormulas: allowRaw
                },
                transfer: [subset.buffer]
              });
            } else {
              const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
              const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
              extractJobs.push({
                msg: {
                  type: 'extractSortKeys',
                  source: workerDesc,
                  pageOffsets,
                  basePageIdx,
                  pageSize: this._pageSize,
                  totalPhysicalRows: this._totalPhysicalRows,
                  startRow: s,
                  endRow: e,
                  delimByte: this._delimByte,
                  colMapping,
                  colFormulaFlags,
                  colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                  sortSpec: { col: spec0.col, colType: spec0.colType },
                  deletedRows,
                  cellOverrides,
                  clearedColBitmaps,
                  physFormulaColOps: workerPhysFormulaColOps,
                  allowRawFormulas: allowRaw
                }
              });
            }
          }
          return extractJobs;
        };
        let extracted = await this._pool.runBatch(buildExtractJobs(preEvalFormulas, null, false));
        if (isStale()) return false;
        const foundPhys = this._extractWorkerPhysFormulas(extracted);
        if (foundPhys && foundPhys.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            foundPhys,
            preEvalFormulas || new Map(),
            formulaTempPages,
            () => !isStale()
          );
          if (!preEvalFormulas || isStale()) return false;
          const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
          extracted = await this._pool.runBatch(buildExtractJobs(preEvalFormulas, physOverridesByRow, true));
          if (isStale()) return false;
        }
        let totalExtracted = 0;
        let longMap = null;
        let textMap = null;
        for (let i = 0; i < extracted.length; i++) {
          totalExtracted += extracted[i].count;
          const lp = extracted[i].longNumPairs;
          if (lp && lp.length > 0) {
            if (!longMap) longMap = new Map();
            for (let k = 0; k < lp.length; k++) {
              longMap.set(lp[k][0], { raw: lp[k][1], f64: lp[k][2] });
            }
          }
          const tp = extracted[i].textPairs;
          if (tp && tp.length > 0) {
            if (!textMap) textMap = new Map();
            for (let k = 0; k < tp.length; k++) {
              textMap.set(tp[k][0], tp[k][1]);
            }
          }
        }
        const packed = new Uint32Array(totalExtracted * 4);
        let off = 0;
        for (let i = 0; i < extracted.length; i++) {
          packed.set(extracted[i].entries.subarray(0, extracted[i].count * 4), off);
          off += extracted[i].count * 4;
        }
        if (longMap && longMap.size > 0) {
          const tiedByHi = new Map();
          for (let e = 0; e < totalExtracted; e++) {
            const fl = packed[e * 4 + 3];
            if (fl !== 0) continue;
            const rId = packed[e * 4 + 2];
            const info = longMap.get(rId);
            if (info !== undefined) {
              const hi = packed[e * 4];
              let loMap = tiedByHi.get(hi);
              if (loMap === undefined) {
                loMap = new Map();
                tiedByHi.set(hi, loMap);
              }
              loMap.set(packed[e * 4 + 1], info.f64);
            }
          }
          if (tiedByHi.size > 0) {
            for (let e = 0; e < totalExtracted; e++) {
              const fl = packed[e * 4 + 3];
              if (fl !== 0) continue;
              const loMap = tiedByHi.get(packed[e * 4]);
              if (loMap === undefined) continue;
              const f64 = loMap.get(packed[e * 4 + 1]);
              if (f64 === undefined) continue;
              const rId = packed[e * 4 + 2];
              if (!longMap.has(rId)) {
                longMap.set(rId, { raw: String(f64), f64 });
              }
            }
          }
        }
        const gpuRes = await this._gpuCompute.sortKeyValuePairs(packed, totalExtracted, spec0.dir);
        if (isStale()) return false;
        if (gpuRes && gpuRes.rowIds) {
          sortedPhysical = gpuRes.rowIds;
          if (longMap && longMap.size > 1 && sortedPhysical.length > 1) {
            const mult = spec0.dir === 'desc' ? -1 : 1;
            let i = 0;
            const n = sortedPhysical.length;
            while (i < n) {
              const info0 = longMap.get(sortedPhysical[i]);
              if (!info0) {
                i++;
                continue;
              }
              let j = i + 1;
              while (j < n) {
                const infoJ = longMap.get(sortedPhysical[j]);
                if (!infoJ || infoJ.f64 !== info0.f64) break;
                j++;
              }
              if (j - i > 1) {
                const bucket = Array.from(sortedPhysical.subarray(i, j));
                bucket.sort((ra, rb) => {
                  const ia = longMap.get(ra);
                  const ib = longMap.get(rb);
                  const cmp = compareExactDecimalStrings(ia.raw, ib.raw);
                  if (!Number.isNaN(cmp) && cmp !== 0) return cmp * mult;
                  return ra - rb;
                });
                for (let k = 0; k < bucket.length; k++) sortedPhysical[i + k] = bucket[k];
              }
              i = j;
            }
          }
          if (textMap && textMap.size > 1 && sortedPhysical.length > 1) {
            const mult = spec0.dir === 'desc' ? -1 : 1;
            let i = 0;
            const n = sortedPhysical.length;
            while (i < n) {
              if (!textMap.has(sortedPhysical[i])) {
                i++;
                continue;
              }
              let j = i + 1;
              while (j < n && textMap.has(sortedPhysical[j])) {
                j++;
              }
              if (j - i > 1) {
                const bucket = Array.from(sortedPhysical.subarray(i, j));
                bucket.sort((ra, rb) => {
                  const cmp = compareNaturalCI(textMap.get(ra) || '', textMap.get(rb) || '');
                  if (cmp !== 0) return cmp * mult;
                  return ra - rb;
                });
                for (let k = 0; k < bucket.length; k++) sortedPhysical[i + k] = bucket[k];
              }
              i = j;
            }
          }
          sortEngine = 'WebGPU';
        }
      } catch {
        if (isStale()) return false;
        sortedPhysical = undefined;
      }
    }

    if (isStale()) return false;

    if (sortedPhysical === undefined && this._pool.supported) {
      sortEngine = 'CPU Workers';
      const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(totalTarget / Math.max(1, this._pageSize * 4))));
      const buildSortJobs = (preMap, physByRow, allowRaw) => {
        const jobs = [];
        for (let i = 0; i < partCount; i++) {
          const s = Math.floor((i * totalTarget) / partCount);
          const e = Math.floor(((i + 1) * totalTarget) / partCount);
          if (s >= e) continue;

          if (useSubset) {
            const subset = effFilteredRowIds.slice(s, e);
            const minRow = subset[0];
            const maxRow = subset[subset.length - 1] + 1;
            const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
            const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(minRow, maxRow, subset, preMap, physByRow);
            jobs.push({
              msg: {
                type: 'sortChunk',
                source: workerDesc,
                pageOffsets,
                basePageIdx,
                pageSize: this._pageSize,
                totalPhysicalRows: this._totalPhysicalRows,
                rowIdsInput: subset,
                delimByte: this._delimByte,
                colMapping,
                colFormulaFlags,
                colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                sortSpecs: specsWithType,
                deletedRows,
                cellOverrides,
                clearedColBitmaps,
                physFormulaColOps: workerPhysFormulaColOps,
                allowRawFormulas: allowRaw
              },
              transfer: [subset.buffer]
            });
          } else {
            const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
            const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
            jobs.push({
              msg: {
                type: 'sortChunk',
                source: workerDesc,
                pageOffsets,
                basePageIdx,
                pageSize: this._pageSize,
                totalPhysicalRows: this._totalPhysicalRows,
                startRow: s,
                endRow: e,
                delimByte: this._delimByte,
                colMapping,
                colFormulaFlags,
                colConcatSpecs,
                    colConcatFormulaBaseOpIds,
                sortSpecs: specsWithType,
                deletedRows,
                cellOverrides,
                clearedColBitmaps,
                physFormulaColOps: workerPhysFormulaColOps,
                allowRawFormulas: allowRaw
              }
            });
          }
        }
        return jobs;
      };

      try {
        let runs = await this._pool.runBatch(buildSortJobs(preEvalFormulas, null, false));
        if (isStale()) return false;
        const foundPhys = this._extractWorkerPhysFormulas(runs);
        if (foundPhys && foundPhys.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            foundPhys,
            preEvalFormulas || new Map(),
            formulaTempPages,
            () => !isStale()
          );
          if (!preEvalFormulas || isStale()) return false;
          maybePromoteFormulaSortColTypes(foundPhys, preEvalFormulas);
          const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
          runs = await this._pool.runBatch(buildSortJobs(preEvalFormulas, physOverridesByRow, true));
          if (isStale()) return false;
        }
        if (Array.isArray(runs) && runs.some((r) => r && r.sortKeyTruncated)) {
          this._emitLimitWarning(
            'sort-key-prefix',
            'Sort note: cells exceeding 16 KB were compared using their first 16 KB prefix (cell contents remain intact).',
            { level: 'info', throttleMs: 2500 }
          );
        }
        sortedPhysical = this._kWayMergeRuns(runs, specsWithType);
      } catch (err) {
        if (isStale()) return false;
        this._pool.disable(err && err.message ? err.message : String(err));
        sortEngine = 'CPU';
        sortedPhysical = await this._fallbackSort(specsWithType, useSubset ? effFilteredRowIds : null, isStale, preEvalFormulas, formulaTempPages);
        if (isStale() || !sortedPhysical) return false;
      }
    } else if (sortedPhysical === undefined) {
      sortEngine = 'CPU';
      sortedPhysical = await this._fallbackSort(specsWithType, useSubset ? effFilteredRowIds : null, isStale, preEvalFormulas, formulaTempPages);
      if (isStale() || !sortedPhysical) return false;
    }

    if (isStale()) return false;

    // Merge inserted rows and edited virtual tail rows into sorted view in true sorted order.
    const activeInserted = (effFilteredRowIds !== null ? effInsertedMatchingIds : Array.from(this._insertedRows)).slice();
    if (!this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const upperTailOff = Math.max(this._tailOffsetBase - 1, maxEditedTailOffset);
      if (upperTailOff >= 0) {
        if (effIsFilterActive) {
          const filterEntries = [];
          for (const [col, spec] of effFilterMap.entries()) {
            if (col < 0 || col >= this._columns.length) continue;
            filterEntries.push({
              col,
              colType: this._columns[col].type,
              allowedValues: spec.allowedValues != null ? Array.from(spec.allowedValues) : null,
              excludedValues: spec.excludedValues != null ? Array.from(spec.excludedValues) : null,
              includeBlanks: spec.includeBlanks,
              condition: spec.condition || null
            });
          }
          const qLower = (effGlobalQuery || '').toLowerCase();
          for (let off = 0; off <= upperTailOff; off++) {
            const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
            if (!this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid) && this._matchesFiltersForInsertedRow(rid, filterEntries, qLower, preEvalFormulas)) {
              activeInserted.push(rid);
            }
          }
        } else {
          for (let off = 0; off <= upperTailOff; off++) {
            const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
            if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
            activeInserted.push(rid);
            if (off > maxMergedTailOffset) maxMergedTailOffset = off;
          }
        }
      }
    }
    if (activeInserted.length === 0) {
      if (isStale()) return false;
      return commitSortedView(sortedPhysical);
    }

    const sortedInserted = activeInserted.sort((ra, rb) => {
      for (const spec of specsWithType) {
        const va = this._getInsertedRowCellValue(ra, spec.col, preEvalFormulas);
        const vb = this._getInsertedRowCellValue(rb, spec.col, preEvalFormulas);
        const cmp = compareSortValues(va, vb, spec.colType, spec.dir);
        if (cmp !== 0) return cmp;
      }
      return ra - rb;
    });

    if (sortedPhysical.length === 0) {
      if (isStale()) return false;
      return commitSortedView(Uint32Array.from(sortedInserted));
    }

    const mergePageCache = new Map();
    const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
    const readPhysCellForMerge = async (physRowId, logicalCol) => {
      const colDef = this._columns[logicalCol];
      if (!colDef) return '';
      const formulaOk = this._isFormulaEnabledCol(colDef);
      const preKey = `${physRowId}:${logicalCol}`;
      if (formulaOk && preEvalFormulas && preEvalFormulas.has(preKey)) {
        return preEvalFormulas.get(preKey);
      }
      const rowEdits = this._cellEdits.get(physRowId);
      if (rowEdits && rowEdits.has(colDef.id)) {
        const raw = rowEdits.get(colDef.id);
        if (!formulaOk || !raw.startsWith('=')) return raw;
        const useCanon = this._isFilterActive() || this._sortSpecs.length > 0;
        return useCanon
          ? evaluateFormula(
            raw,
            (r, c) => {
              const v = this._peekCanonicalRawCellForFormula(r, c, null);
              return v === LOADING_SENTINEL ? '' : v;
            },
            { currentKey: `${this._getCanonicalRowForRowId(physRowId)}:${logicalCol}`, isFormulaCol }
          )
          : evaluateFormula(raw, (r, c) => this.getRawCell(r, c), { currentKey: `phys:${physRowId}:${logicalCol}`, isFormulaCol });
      }
      if ((colDef.origCol < 0 && !colDef.concatSpec) || this._isPhysCellClearedByBitmap(physRowId, colDef.id)) return '';
      let row = this._peekPhysicalRowCached(physRowId);
      if (row === null) {
        if (!this._source) return '';
        const p = Math.floor(physRowId / this._pageSize);
        let pRows = mergePageCache.get(p);
        if (!pRows) {
          if (mergePageCache.size >= 128) {
            mergePageCache.delete(mergePageCache.keys().next().value);
          }
          const buf = await this._source.readRange(this._pageOffsets[p], this._pageOffsets[p + 1]);
          if (isStale()) return null;
          const isLast = p === this._indexedPageCount - 1 && !this._isIndexing;
          pRows = parseRowsInSlice(buf, this._delimByte, 0, this._pageSize, isLast).rows;
          mergePageCache.set(p, pRows);
        }
        const localIdx = physRowId - p * this._pageSize;
        row = localIdx < pRows.length ? pRows[localIdx] : null;
      }
      const rewritten = row ? this._evalPhysicalColValue(colDef, physRowId, row) : '';
      if (formulaOk && typeof rewritten === 'string' && rewritten.length > 1 && rewritten.charCodeAt(0) === 61) {
        if (!preEvalFormulas) preEvalFormulas = new Map();
        const evaluated = await this._evaluateCanonicalFormulaBatch(
          [[physRowId, logicalCol, rewritten]],
          preEvalFormulas,
          formulaTempPages,
          () => !isStale()
        );
        if (!evaluated || isStale()) return null;
        return preEvalFormulas.get(preKey);
      }
      return rewritten;
    };

    const insertPositions = new Int32Array(sortedInserted.length);
    let searchStart = 0;
    const physLen = sortedPhysical.length;
    for (let k = 0; k < sortedInserted.length; k++) {
      const insId = sortedInserted[k];
      let lo = searchStart;
      let hi = physLen;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midPhysId = sortedPhysical[mid];
        let cmp = 0;
        for (let s = 0; s < specsWithType.length; s++) {
          const spec = specsWithType[s];
          const va = this._getInsertedRowCellValue(insId, spec.col, preEvalFormulas);
          const vb = await readPhysCellForMerge(midPhysId, spec.col);
          if (isStale() || vb === null) return false;
          cmp = compareSortValues(va, vb, spec.colType, spec.dir);
          if (cmp !== 0) break;
        }
        if (cmp < 0) hi = mid;
        else lo = mid + 1;
      }
      insertPositions[k] = lo;
      searchStart = lo;
    }

    if (isStale()) return false;

    const out = new Uint32Array(physLen + sortedInserted.length);
    let physCursor = 0;
    let dst = 0;
    for (let k = 0; k < sortedInserted.length; k++) {
      const targetPhysIdx = insertPositions[k];
      if (targetPhysIdx > physCursor) {
        out.set(sortedPhysical.subarray(physCursor, targetPhysIdx), dst);
        dst += targetPhysIdx - physCursor;
        physCursor = targetPhysIdx;
      }
      out[dst++] = sortedInserted[k];
    }
    if (physCursor < physLen) {
      out.set(sortedPhysical.subarray(physCursor), dst);
    }
    return commitSortedView(out);
  }

  _kWayMergeRuns(runs, specsWithType) {
    const activeRuns = runs.filter((r) => r.rowIds.length > 0);
    if (activeRuns.length === 0) return new Uint32Array(0);
    if (activeRuns.length === 1) return activeRuns[0].rowIds;

    let totalLen = 0;
    for (let i = 0; i < activeRuns.length; i++) totalLen += activeRuns[i].rowIds.length;
    const result = new Uint32Array(totalLen);

    // Precompute sparse >15-digit and text fallback maps per run/column only when entries exist.
    for (let r = 0; r < activeRuns.length; r++) {
      const ck = activeRuns[r].colKeys;
      for (let s = 0; s < ck.length; s++) {
        if (ck[s].bigEntries && ck[s].bigEntries.length > 0 && !ck[s].bigMap) {
          ck[s].bigMap = new Map(ck[s].bigEntries);
        }
        if (ck[s].textEntries && ck[s].textEntries.length > 0 && !ck[s].textMap) {
          ck[s].textMap = new Map(ck[s].textEntries);
        }
      }
    }

    // Precompute global string dictionary ranks for columns where ALL runs used dict encoding.
    const globalDictMeta = specsWithType.map((spec, s) => {
      if (spec.colType === 'number' || spec.colType === 'date' || spec.colType === 'boolean' || spec.colType === 'length') return null;
      for (let r = 0; r < activeRuns.length; r++) {
        if (activeRuns[r].colKeys[s].kind !== 'dict') return null;
      }
      const uniqueSet = new Set();
      for (let r = 0; r < activeRuns.length; r++) {
        const ds = activeRuns[r].colKeys[s].dictStrings;
        for (let k = 0; k < ds.length; k++) uniqueSet.add(ds[k]);
      }
      const sortedVals = Array.from(uniqueSet).sort((a, b) => {
        if (a === '') return 1;
        if (b === '') return -1;
        return compareNaturalCI(a, b);
      });
      const rankMap = new Map();
      let emptyRank = 0xffffffff;
      for (let k = 0; k < sortedVals.length; k++) {
        rankMap.set(sortedVals[k], k);
        if (sortedVals[k] === '') emptyRank = k;
      }
      const runRanks = activeRuns.map((run) => {
        const ds = run.colKeys[s].dictStrings;
        const arr = new Uint32Array(ds.length);
        for (let k = 0; k < ds.length; k++) arr[k] = rankMap.get(ds[k]);
        return arr;
      });
      return { runRanks, emptyRank };
    });

    const compareHeads = (a, b) => {
      const ra = a.runIdx;
      const rb = b.runIdx;
      const ia = a.pos;
      const ib = b.pos;
      const runA = activeRuns[ra];
      const runB = activeRuns[rb];

      for (let s = 0; s < specsWithType.length; s++) {
        const spec = specsWithType[s];
        const mult = spec.dir === 'desc' ? -1 : 1;
        const ka = runA.colKeys[s];
        const kb = runB.colKeys[s];

        if (spec.colType === 'number' || spec.colType === 'date' || spec.colType === 'boolean' || spec.colType === 'length') {
          const ta = ka.tags[ia];
          const tb = kb.tags[ib];
          if (ta !== tb) return ta < tb ? -1 : 1;
          if (ta === 0) {
            const va = ka.vals[ia];
            const vb = kb.vals[ib];
            if (va !== vb) return (va < vb ? -1 : 1) * mult;
            if (spec.colType === 'boolean') {
              const sa = ka.boolStrs ? ka.boolStrs[ia] : (ka.bigMap ? ka.bigMap.get(ia) : undefined);
              const sbRaw = kb.boolStrs ? kb.boolStrs[ib] : (kb.bigMap ? kb.bigMap.get(ib) : undefined);
              const cmp = compareNaturalCI(String(sa ?? va), String(sbRaw ?? vb));
              if (cmp !== 0) return cmp * mult;
            } else if (ka.bigMap || kb.bigMap) {
              const sa = ka.bigMap ? ka.bigMap.get(ia) : undefined;
              const sbRaw = kb.bigMap ? kb.bigMap.get(ib) : undefined;
              if (sa !== undefined || sbRaw !== undefined) {
                const exactCmp = compareExactDecimalStrings(sa ?? String(va), sbRaw ?? String(vb));
                if (!Number.isNaN(exactCmp) && exactCmp !== 0) return exactCmp * mult;
              }
            }
          } else if (ta === 1) {
            const sa = ka.textMap ? (ka.textMap.get(ia) || '') : '';
            const sbStr = kb.textMap ? (kb.textMap.get(ib) || '') : '';
            const cmp = compareNaturalCI(sa, sbStr);
            if (cmp !== 0) return cmp * mult;
          }
          continue;
        }

        const gd = globalDictMeta[s];
        if (gd) {
          const rankA = gd.runRanks[ra][ka.codes[ia]];
          const rankB = gd.runRanks[rb][kb.codes[ib]];
          if (rankA === rankB) continue;
          if (rankA === gd.emptyRank) return 1;
          if (rankB === gd.emptyRank) return -1;
          return (rankA < rankB ? -1 : 1) * mult;
        }

        const sa = getSortKeyString(ka, ia);
        const sb = getSortKeyString(kb, ib);
        if (sa === sb) continue;
        if (sa === '') return 1;
        if (sb === '') return -1;
        const cmp = compareNaturalCI(sa, sb);
        if (cmp !== 0) return cmp * mult;
      }

      return runA.rowIds[ia] - runB.rowIds[ib];
    };

    const heap = new MinHeap(compareHeads);
    for (let r = 0; r < activeRuns.length; r++) {
      heap.push({ runIdx: r, pos: 0 });
    }

    let outIdx = 0;
    while (heap.size > 0) {
      const top = heap.pop();
      const run = activeRuns[top.runIdx];
      result[outIdx++] = run.rowIds[top.pos];
      top.pos++;
      if (top.pos < run.rowIds.length) {
        heap.push(top);
      }
    }

    return result;
  }

  async _fallbackSort(specsWithType, subset, isStale = null, preEvalFormulas = null, formulaTempPages = null) {
    const rowVals = [];
    const allowedSet = subset ? new Set(subset) : null;
    const pinnedSpecDefs = specsWithType.map((s) => this._columns[s.col] || null);
    const pinnedFormulaOk = pinnedSpecDefs.map((cd) => this._isFormulaEnabledCol(cd));
    const hasFormulaOps = this._physFormulaColOps.length > 0;
    const pages = formulaTempPages || new Map();
    const formulaSortCols = new Set();
    for (let p = 0; p < this._indexedPageCount; p++) {
      if (isStale && isStale()) return null;
      const cachedEntry = this._pageCache.get(p);
      let rowsForPage = (cachedEntry && Array.isArray(cachedEntry.rows))
        ? cachedEntry.rows
        : (pages.has(p) ? pages.get(p) : null);
      if (!rowsForPage) {
        const buf = await this._source.readRange(this._pageOffsets[p], this._pageOffsets[p + 1]);
        if (isStale && isStale()) return null;
        const parsed = parseRowsInSlice(buf, this._delimByte, 0, this._pageSize, p === this._indexedPageCount - 1);
        rowsForPage = parsed.rows;
      }
      const pageItems = [];
      for (let i = 0; i < rowsForPage.length; i++) {
        const rid = p * this._pageSize + i;
        if (rid >= this._totalPhysicalRows || this._deletedPhysicalRows.has(rid)) continue;
        if (allowedSet && !allowedSet.has(rid)) continue;
        const row = rowsForPage[i];
        const re = this._cellEdits.get(rid);
        for (let idx = 0; idx < specsWithType.length; idx++) {
          const colDef = pinnedSpecDefs[idx];
          if (!colDef || !pinnedFormulaOk[idx] || (!colDef.concatSpec && (colDef.origCol < 0 || colDef.origCol >= row.length))) continue;
          if ((re && re.has(colDef.id)) || this._isPhysCellClearedByBitmap(rid, colDef.id)) continue;
          const raw = this._evalPhysicalColValue(colDef, rid, row);
          if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
            const lc = specsWithType[idx].col;
            formulaSortCols.add(lc);
            const key = `${rid}:${lc}`;
            if (!preEvalFormulas || !preEvalFormulas.has(key)) {
              pageItems.push([rid, lc, raw]);
            }
          }
        }
      }
      if (pageItems.length > 0) {
        preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
          pageItems,
          preEvalFormulas || new Map(),
          pages,
          () => !(isStale && isStale())
        );
        if (!preEvalFormulas || (isStale && isStale())) return null;
      }
      for (let i = 0; i < rowsForPage.length; i++) {
        const rid = p * this._pageSize + i;
        if (rid >= this._totalPhysicalRows || this._deletedPhysicalRows.has(rid)) continue;
        if (allowedSet && !allowedSet.has(rid)) continue;
        const row = rowsForPage[i];
        const re = this._cellEdits.get(rid);
        const keys = specsWithType.map((s, idx) => {
          const colDef = pinnedSpecDefs[idx];
          if (!colDef) return '';
          let v;
          if (re && re.has(colDef.id)) {
            v = re.get(colDef.id);
          } else if (this._isPhysCellClearedByBitmap(rid, colDef.id)) {
            v = '';
          } else {
            v = this._evalPhysicalColValue(colDef, rid, row);
          }
          if (pinnedFormulaOk[idx] && typeof v === 'string' && v.length > 1 && v.charCodeAt(0) === 61 && preEvalFormulas && preEvalFormulas.has(`${rid}:${s.col}`)) {
            return preEvalFormulas.get(`${rid}:${s.col}`);
          }
          return v;
        });
        rowVals.push({ rid, keys });
      }
      if ((p & 31) === 31) {
        await yieldFrame();
        if (isStale && isStale()) return null;
      }
    }
    if (isStale && isStale()) return null;
    if (formulaSortCols.size > 0 && preEvalFormulas) {
      for (let s = 0; s < specsWithType.length; s++) {
        const sp = specsWithType[s];
        if (sp.colType !== 'string' || !formulaSortCols.has(sp.col)) continue;
        const colDef = this._columns[sp.col];
        if (!colDef || colDef.typeManual) continue;
        let nonEmpty = 0;
        let numOk = 0;
        const suffix = `:${sp.col}`;
        for (const [k, v] of preEvalFormulas.entries()) {
          if (!k.endsWith(suffix)) continue;
          const str = v == null ? '' : String(v).trim();
          if (str === '') continue;
          nonEmpty++;
          if (!Number.isNaN(parseNumericValue(str))) numOk++;
        }
        if (nonEmpty > 0 && numOk / nonEmpty >= 0.85) {
          sp.colType = 'number';
          colDef.type = 'number';
          colDef.autoType = 'number';
        }
      }
    }
    rowVals.sort((a, b) => {
      for (let s = 0; s < specsWithType.length; s++) {
        const cmp = compareSortValues(a.keys[s], b.keys[s], specsWithType[s].colType, specsWithType[s].dir);
        if (cmp !== 0) return cmp;
      }
      return a.rid - b.rid;
    });
    return Uint32Array.from(rowVals.map((x) => x.rid));
  }

  // ==========================================================================
  // Column Facets (Distinct Values + Exact Counts + Blanks)
  // ==========================================================================

  async getColumnFacets(col, opts = {}) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    const makeStaleFacets = () => ({ values: [], blanksCount: 0, totalMatched: 0, truncated: false, stale: true });
    await this._indexingPromise;
    if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return makeStaleFacets();
    }
    const t0 = nowMs();
    const { limit = 200, search = '' } = opts || {};

    if (col < 0 || col >= this._columns.length) {
      return { values: [], blanksCount: 0, totalDistinct: 0, hasMore: false, scanMs: 0 };
    }

    const targetColDef = this._columns[col];
    if (!targetColDef) {
      return { values: [], blanksCount: 0, totalDistinct: 0, hasMore: false, scanMs: 0 };
    }
    const pinnedCols = this._columns.slice();
    const pinnedColFormulaOk = pinnedCols.map((cd) => this._isFormulaEnabledCol(cd));
    const targetFormulaOk = this._isFormulaEnabledCol(targetColDef);
    const hasFormulaOps = this._physFormulaColOps.length > 0;
    const counts = new Map();
    let blanksCount = 0;
    let overflowed = false;

    const otherFilters = [];
    const otherFilterColDefs = [];
    for (const [fCol, spec] of this._filterMap.entries()) {
      if (fCol === col || fCol < 0 || fCol >= pinnedCols.length) continue;
      const fColDef = pinnedCols[fCol];
      if (!fColDef) continue;
      otherFilters.push({
        col: fCol,
        colType: fColDef.type,
        allowedValues: spec.allowedValues != null ? Array.from(spec.allowedValues) : null,
        excludedValues: spec.excludedValues != null ? Array.from(spec.excludedValues) : null,
        includeBlanks: spec.includeBlanks,
        condition: spec.condition || null
      });
      otherFilterColDefs.push(fColDef);
    }
    const globalQuery = this._globalQuery || '';
    const queryLower = globalQuery.toLowerCase();
    const hasOtherConstraints = otherFilters.length > 0 || queryLower.length > 0;
    const colMapping = hasOtherConstraints ? this._getColMapping() : null;
    const colTypes = hasOtherConstraints ? this.getColumnTypes() : null;
    const colFormulaFlags = this._getColFormulaFlags();
    const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();

    const isFacetsValid = () => startGen === this._generation && startColEpoch === this._colMutationEpoch;
    const formulaTempPages = new Map();
    const inspectedCols = queryLower.length > 0 ? null : new Set([col, ...otherFilters.map((f) => f.col)]);
    let preEvalFormulas = await this._preEvalEditedFormulasForCols(inspectedCols, formulaTempPages, isFacetsValid);
    if (!isFacetsValid()) {
      return makeStaleFacets();
    }

    const resolveFacetVal = (rid, lc, rawVal) => {
      if (pinnedColFormulaOk[lc] && typeof rawVal === 'string' && rawVal.length > 1 && rawVal.charCodeAt(0) === 61 && preEvalFormulas && preEvalFormulas.has(`${rid}:${lc}`)) {
        return preEvalFormulas.get(`${rid}:${lc}`);
      }
      return rawVal;
    };

    const rowPassesOtherConstraints = (rid, parsedRow) => {
      if (!hasOtherConstraints) return true;
      const re = this._cellEdits.get(rid);
      for (let fi = 0; fi < otherFilters.length; fi++) {
        const f = otherFilters[fi];
        const fColDef = otherFilterColDefs[fi];
        if (!fColDef) continue;
        const rawV = re && re.has(fColDef.id)
          ? re.get(fColDef.id)
          : (this._isPhysCellClearedByBitmap(rid, fColDef.id)
              ? ''
              : this._evalPhysicalColValue(fColDef, rid, parsedRow));
        const v = resolveFacetVal(rid, f.col, rawV);
        if (!matchFilterSpec(v, f, f.colType)) return false;
      }
      if (queryLower) {
        let hit = false;
        for (let c = 0; c < pinnedCols.length; c++) {
          const cDef = pinnedCols[c];
          if (!cDef) continue;
          const rawV = re && re.has(cDef.id)
            ? re.get(cDef.id)
            : (this._isPhysCellClearedByBitmap(rid, cDef.id)
                ? ''
                : this._evalPhysicalColValue(cDef, rid, parsedRow));
          const v = resolveFacetVal(rid, c, rawV);
          if (String(v).toLowerCase().includes(queryLower)) {
            hit = true;
            break;
          }
        }
        if (!hit) return false;
      }
      return true;
    };

    const runFallbackFacets = async () => {
      for (let p = 0; p < this._indexedPageCount; p++) {
        if (!isFacetsValid()) return false;
        const buf = await this._source.readRange(this._pageOffsets[p], this._pageOffsets[p + 1]);
        if (!isFacetsValid()) return false;
        const parsed = parseRowsInSlice(buf, this._delimByte, 0, this._pageSize, p === this._indexedPageCount - 1);
        const pageItems = [];
        for (let i = 0; i < parsed.rows.length; i++) {
          const rid = p * this._pageSize + i;
          if (rid >= rowCountPhys || this._deletedPhysicalRows.has(rid)) continue;
          const row = parsed.rows[i];
          const re = this._cellEdits.get(rid);
          if (queryLower) {
            for (let c = 0; c < pinnedCols.length; c++) {
              const cDef = pinnedCols[c];
              if (!cDef || !pinnedColFormulaOk[c] || (!cDef.concatSpec && (cDef.origCol < 0 || cDef.origCol >= row.length))) continue;
              if ((re && re.has(cDef.id)) || this._isPhysCellClearedByBitmap(rid, cDef.id)) continue;
              const raw = this._evalPhysicalColValue(cDef, rid, row);
              if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
                const key = `${rid}:${c}`;
                if (!preEvalFormulas || !preEvalFormulas.has(key)) {
                  pageItems.push([rid, c, raw]);
                }
              }
            }
          } else {
            if (targetFormulaOk && (targetColDef.concatSpec || (targetColDef.origCol >= 0 && targetColDef.origCol < row.length)) && !(re && re.has(targetColDef.id)) && !this._isPhysCellClearedByBitmap(rid, targetColDef.id)) {
              const raw = this._evalPhysicalColValue(targetColDef, rid, row);
              if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
                const key = `${rid}:${col}`;
                if (!preEvalFormulas || !preEvalFormulas.has(key)) {
                  pageItems.push([rid, col, raw]);
                }
              }
            }
            for (let fi = 0; fi < otherFilters.length; fi++) {
              const f = otherFilters[fi];
              const fColDef = otherFilterColDefs[fi];
              if (!fColDef || !pinnedColFormulaOk[f.col] || (!fColDef.concatSpec && (fColDef.origCol < 0 || fColDef.origCol >= row.length))) continue;
              if ((re && re.has(fColDef.id)) || this._isPhysCellClearedByBitmap(rid, fColDef.id)) continue;
              const raw = this._evalPhysicalColValue(fColDef, rid, row);
              if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
                const key = `${rid}:${f.col}`;
                if (!preEvalFormulas || !preEvalFormulas.has(key)) {
                  pageItems.push([rid, f.col, raw]);
                }
              }
            }
          }
        }
        if (pageItems.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            pageItems,
            preEvalFormulas || new Map(),
            formulaTempPages,
            isFacetsValid
          );
          if (!preEvalFormulas || !isFacetsValid()) return false;
        }
        for (let i = 0; i < parsed.rows.length; i++) {
          const rid = p * this._pageSize + i;
          if (rid >= rowCountPhys || this._deletedPhysicalRows.has(rid)) continue;
          if (!rowPassesOtherConstraints(rid, parsed.rows[i])) continue;
          const re = this._cellEdits.get(rid);
          const rawVal = re && re.has(targetColDef.id)
            ? re.get(targetColDef.id)
            : (this._isPhysCellClearedByBitmap(rid, targetColDef.id)
                ? ''
                : this._evalPhysicalColValue(targetColDef, rid, parsed.rows[i]));
          const val = resolveFacetVal(rid, col, rawVal);
          if (val === '') blanksCount++;
          else counts.set(val, (counts.get(val) || 0) + 1);
        }
        if ((p & 31) === 31) {
          await yieldFrame();
          if (!isFacetsValid()) return false;
        }
      }
      return true;
    };

    const rowCountPhys = this._totalPhysicalRows;
    if (this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      for (let off = 0; off <= maxEditedTailOffset; off++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
        if (this._deletedTailRows.has(rid)) continue;
        if (hasOtherConstraints && !this._matchesFiltersForInsertedRow(rid, otherFilters, queryLower, preEvalFormulas)) continue;
        const val = this._getInsertedRowCellValue(rid, col, preEvalFormulas);
        if (val === '') blanksCount++;
        else counts.set(val, (counts.get(val) || 0) + 1);
      }
    } else if (rowCountPhys > 0 && this._source) {
      if (this._pool.supported) {
        const workerDesc = this._source.toWorkerDescriptor();
        const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(rowCountPhys / this._pageSize)));
        const rowsPerPart = Math.ceil(rowCountPhys / partCount);
        const buildFacetJobs = (preMap, physByRow, allowRaw) => {
          const jobs = [];
          for (let i = 0; i < partCount; i++) {
            const s = i * rowsPerPart;
            const e = Math.min(rowCountPhys, s + rowsPerPart);
            if (s >= e) continue;
            const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
            const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
            const msg = {
              type: 'computeFacets',
              source: workerDesc,
              pageOffsets,
              basePageIdx,
              pageSize: this._pageSize,
              totalPhysicalRows: rowCountPhys,
              startRow: s,
              endRow: e,
              delimByte: this._delimByte,
              logicalCol: col,
              origCol: targetColDef.origCol,
              colFormulaFlags,
              colConcatSpecs,
                    colConcatFormulaBaseOpIds,
              deletedRows,
              cellOverrides,
              clearedColBitmaps,
              physFormulaColOps: workerPhysFormulaColOps,
              allowRawFormulas: allowRaw
            };
            if (hasOtherConstraints) {
              msg.colMapping = colMapping;
              msg.colTypes = colTypes;
              msg.otherFilters = otherFilters;
              msg.globalQuery = globalQuery;
            }
            jobs.push({ msg });
          }
          return jobs;
        };
        try {
          let results = await this._pool.runBatch(buildFacetJobs(preEvalFormulas, null, false));
          if (!isFacetsValid()) {
            return makeStaleFacets();
          }
          const foundPhys = this._extractWorkerPhysFormulas(results);
          if (foundPhys && foundPhys.length > 0) {
            preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
              foundPhys,
              preEvalFormulas || new Map(),
              formulaTempPages,
              isFacetsValid
            );
            if (!preEvalFormulas || !isFacetsValid()) {
              return makeStaleFacets();
            }
            const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
            results = await this._pool.runBatch(buildFacetJobs(preEvalFormulas, physOverridesByRow, true));
            if (!isFacetsValid()) {
              return makeStaleFacets();
            }
          }
          for (let i = 0; i < results.length; i++) {
            blanksCount += results[i].blanksCount;
            if (results[i].overflowed) overflowed = true;
            const entries = results[i].entries;
            for (let j = 0; j < entries.length; j++) {
              const [val, cnt] = entries[j];
              counts.set(val, (counts.get(val) || 0) + cnt);
            }
          }
        } catch (err) {
          if (!isFacetsValid()) {
            return makeStaleFacets();
          }
          this._pool.disable(err && err.message ? err.message : String(err));
          counts.clear();
          blanksCount = 0;
          overflowed = false;
          const ok = await runFallbackFacets();
          if (!ok || !isFacetsValid()) {
            return makeStaleFacets();
          }
        }
      } else {
        const ok = await runFallbackFacets();
        if (!ok || !isFacetsValid()) {
          return makeStaleFacets();
        }
      }
    }

    if (!isFacetsValid()) {
      return makeStaleFacets();
    }

    // Include inserted rows
    for (const rid of this._insertedRows) {
      if (hasOtherConstraints && !this._matchesFiltersForInsertedRow(rid, otherFilters, queryLower, preEvalFormulas)) continue;
      const val = this._getInsertedRowCellValue(rid, col, preEvalFormulas);
      if (val === '') blanksCount++;
      else counts.set(val, (counts.get(val) || 0) + 1);
    }

    // Include virtual tail rows (merged and active span up to maxEditedTailOffset) on opened CSVs
    if (!this._isBlankSheet) {
      const { maxEditedTailOffset } = this._getTailUsedBounds();
      const upperTailOff = Math.max(this._tailOffsetBase - 1, maxEditedTailOffset);
      for (let off = 0; off <= upperTailOff; off++) {
        const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (hasOtherConstraints && !this._matchesFiltersForInsertedRow(rid, otherFilters, queryLower, preEvalFormulas)) continue;
        const val = this._getInsertedRowCellValue(rid, col, preEvalFormulas);
        if (val === '') blanksCount++;
        else counts.set(val, (counts.get(val) || 0) + 1);
      }
    }

    const q = String(search || '').trim().toLowerCase();
    let list = [];
    for (const [value, count] of counts.entries()) {
      if (!q || value.toLowerCase().includes(q)) {
        list.push({ value, count });
      }
    }
    list.sort((a, b) => (b.count !== a.count ? b.count - a.count : compareNaturalCI(a.value, b.value)));

    const totalDistinct = counts.size;
    const hasMore = list.length > limit || overflowed;
    if (list.length > limit) {
      list = list.slice(0, limit);
    }

    const scanMs = nowMs() - t0;
    this._lastOpName = 'facets';
    this._lastOpMs = scanMs;
    return { values: list, blanksCount, totalDistinct, hasMore, scanMs };
  }

  // ==========================================================================
  // Full-Range Selection Statistics
  // ==========================================================================

  async computeSelectionStats(rect) {
    const startGen = this._generation;
    const startColEpoch = this._colMutationEpoch;
    const makeStaleStats = () => ({
      count: 0, nonEmptyCount: 0, numericCount: 0,
      sum: 0, avg: 0, min: null, max: null,
      minExact: null, maxExact: null, sumExact: null,
      variance: null, stdDev: null, elapsedMs: 0, stale: true
    });
    if (this._isIndexing) await this._indexingPromise;
    if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
      return makeStaleStats();
    }
    const t0 = nowMs();
    const totalRows = this.getRowCount();
    const totalCols = this.getColCount();
    if (!rect || totalRows === 0 || totalCols === 0) {
      return {
        count: 0, nonEmptyCount: 0, numericCount: 0,
        sum: 0, avg: 0, min: null, max: null,
        minExact: null, maxExact: null, sumExact: null,
        variance: null, stdDev: null, elapsedMs: 0
      };
    }

    const r1 = Math.max(0, Math.min(rect.r1, rect.r2));
    const r2 = Math.min(totalRows - 1, Math.max(rect.r1, rect.r2));
    const c1 = Math.max(0, Math.min(rect.c1, rect.c2));
    const c2 = Math.min(totalCols - 1, Math.max(rect.c1, rect.c2));
    if (r1 > r2 || c1 > c2 || c2 >= this._columns.length) {
      return {
        count: 0, nonEmptyCount: 0, numericCount: 0,
        sum: 0, avg: 0, min: null, max: null,
        minExact: null, maxExact: null, sumExact: null,
        variance: null, stdDev: null, elapsedMs: 0
      };
    }

    const selRows = r2 - r1 + 1;
    const selCols = c2 - c1 + 1;
    const selCells = selRows * selCols;

    const exactDecimalRe = /^[+-]?\d+(?:\.\d+)?$/;
    const parseExactDecimal = (raw) => {
      const s = typeof raw === 'string' ? raw.trim() : String(raw).trim();
      if (!exactDecimalRe.test(s)) return null;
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
    };
    const formatScaledBigInt = (val, scale) => {
      const neg = val < 0n;
      let digits = (neg ? -val : val).toString();
      if (scale <= 0) return (neg && digits !== '0' ? '-' : '') + digits;
      if (digits.length <= scale) {
        digits = '0'.repeat(scale - digits.length + 1) + digits;
      }
      const split = digits.length - scale;
      const intPart = digits.slice(0, split);
      let fracPart = digits.slice(split);
      let end = fracPart.length;
      while (end > 0 && fracPart.charCodeAt(end - 1) === 48) end--;
      fracPart = fracPart.slice(0, end);
      const sign = neg && (intPart !== '0' || fracPart.length > 0) ? '-' : '';
      return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
    };
    const scaledBigIntToFloat = (bigVal, scale) => {
      if (scale <= 0) return Number(bigVal);
      if (scale > 18 || bigVal < -9007199254740991n || bigVal > 9007199254740991n) {
        return Number(formatScaledBigInt(bigVal, scale));
      }
      return Number(bigVal) / (10 ** scale);
    };

    const createAcc = () => ({
      numericCount: 0,
      sum: 0,
      mean: 0,
      m2: 0,
      min: Infinity,
      max: -Infinity,
      exactValid: true,
      hasHighPrec: false,
      scale: 0,
      exactSum: 0n,
      exactMin: null,
      exactMax: null,
      exactAnchor: null,
      sMean: 0,
      sM2: 0
    });

    const pushNumeric = (acc, num, rawStr) => {
      acc.numericCount++;
      acc.sum += num;
      const delta = num - acc.mean;
      acc.mean += delta / acc.numericCount;
      acc.m2 += delta * (num - acc.mean);
      if (num < acc.min) acc.min = num;
      if (num > acc.max) acc.max = num;

      if (acc.exactValid) {
        const parsed = parseExactDecimal(rawStr);
        if (!parsed) {
          acc.exactValid = false;
        } else {
          if (parsed.highPrec) acc.hasHighPrec = true;
          let val = parsed.val;
          if (parsed.scale > acc.scale) {
            const mul = 10n ** BigInt(parsed.scale - acc.scale);
            acc.exactSum *= mul;
            if (acc.exactMin !== null) acc.exactMin *= mul;
            if (acc.exactMax !== null) acc.exactMax *= mul;
            if (acc.exactAnchor !== null) acc.exactAnchor *= mul;
            acc.scale = parsed.scale;
          } else if (parsed.scale < acc.scale) {
            val *= 10n ** BigInt(acc.scale - parsed.scale);
          }
          acc.exactSum += val;
          if (acc.exactMin === null || val < acc.exactMin) acc.exactMin = val;
          if (acc.exactMax === null || val > acc.exactMax) acc.exactMax = val;
          if (acc.exactAnchor === null) {
            acc.exactAnchor = val;
            acc.sMean = 0;
            acc.sM2 = 0;
          } else {
            const diffBig = val - acc.exactAnchor;
            const xShifted = scaledBigIntToFloat(diffBig, acc.scale);
            const sd = xShifted - acc.sMean;
            acc.sMean += sd / acc.numericCount;
            acc.sM2 += sd * (xShifted - acc.sMean);
          }
        }
      }
    };

    const mergeWorkerResult = (acc, res) => {
      acc.sum += res.sum;
      if (res.min < acc.min) acc.min = res.min;
      if (res.max > acc.max) acc.max = res.max;
      if (res.exactValid === false) acc.exactValid = false;
      if (res.numericCount > 0) {
        const n1 = acc.numericCount;
        const n2 = res.numericCount;
        const nTotal = n1 + n2;
        const resMean = typeof res.mean === 'number' ? res.mean : (res.sum / n2);
        const resM2 = typeof res.m2 === 'number' ? res.m2 : 0;
        if (n1 === 0) {
          acc.mean = resMean;
          acc.m2 = resM2;
        } else {
          const delta = resMean - acc.mean;
          acc.mean += delta * (n2 / nTotal);
          acc.m2 += resM2 + delta * delta * (n1 * n2 / nTotal);
        }
        if (acc.exactValid && res.exact) {
          let bSum = BigInt(res.exact.sum);
          let bMin = BigInt(res.exact.min);
          let bMax = BigInt(res.exact.max);
          let bAnchor = BigInt(res.exact.anchor);
          const bScale = res.exact.scale | 0;
          if (res.exact.hasHighPrec) acc.hasHighPrec = true;
          if (n1 === 0) {
            acc.scale = bScale;
            acc.exactSum = bSum;
            acc.exactMin = bMin;
            acc.exactMax = bMax;
            acc.exactAnchor = bAnchor;
            acc.sMean = res.exact.sMean;
            acc.sM2 = res.exact.sM2;
          } else {
            if (bScale > acc.scale) {
              const mul = 10n ** BigInt(bScale - acc.scale);
              acc.exactSum *= mul;
              acc.exactMin *= mul;
              acc.exactMax *= mul;
              acc.exactAnchor *= mul;
              acc.scale = bScale;
            } else if (bScale < acc.scale) {
              const mul = 10n ** BigInt(acc.scale - bScale);
              bSum *= mul;
              bMin *= mul;
              bMax *= mul;
              bAnchor *= mul;
            }
            acc.exactSum += bSum;
            if (bMin < acc.exactMin) acc.exactMin = bMin;
            if (bMax > acc.exactMax) acc.exactMax = bMax;
            const anchorDiff = scaledBigIntToFloat(bAnchor - acc.exactAnchor, acc.scale);
            const sDelta = (anchorDiff + res.exact.sMean) - acc.sMean;
            acc.sMean += sDelta * (n2 / nTotal);
            acc.sM2 += res.exact.sM2 + sDelta * sDelta * (n1 * n2 / nTotal);
          }
        } else if (!res.exact) {
          acc.exactValid = false;
        }
        acc.numericCount = nTotal;
      }
    };

    const finalizeStats = (count, nonEmptyCount, acc) => {
      const useExact = acc.exactValid && acc.hasHighPrec && acc.numericCount > 0;
      const effM2 = useExact ? acc.sM2 : acc.m2;
      const variance = acc.numericCount >= 2 ? Math.max(0, effM2 / (acc.numericCount - 1)) : null;
      const stdDev = variance !== null ? Math.sqrt(variance) : null;
      return {
        count,
        nonEmptyCount,
        numericCount: acc.numericCount,
        sum: acc.sum,
        avg: acc.numericCount > 0 ? acc.mean : 0,
        min: acc.numericCount > 0 ? acc.min : null,
        max: acc.numericCount > 0 ? acc.max : null,
        minExact: useExact ? formatScaledBigInt(acc.exactMin, acc.scale) : null,
        maxExact: useExact ? formatScaledBigInt(acc.exactMax, acc.scale) : null,
        sumExact: useExact ? formatScaledBigInt(acc.exactSum, acc.scale) : null,
        variance,
        stdDev,
        elapsedMs: nowMs() - t0
      };
    };

    // Fast O(edits) path for virtual blank sheets (instant even on Ctrl+A over 1M rows).
    if (this._isBlankSheet) {
      let nonEmptyCount = 0;
      const acc = createAcc();

      const colIdToIdx = new Map();
      for (let c = c1; c <= c2; c++) {
        colIdToIdx.set(this._columns[c].id, c);
      }

      let rowIdToView = null;
      if (this._viewMap !== null) {
        rowIdToView = new Map();
        for (let vr = r1; vr <= r2; vr++) {
          rowIdToView.set(this._viewMap[vr], vr);
        }
      }

      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        let vr;
        if (rowIdToView !== null) {
          vr = rowIdToView.get(rowId);
          if (vr === undefined) continue;
        } else {
          if (!isVirtualTailRowId(rowId)) continue;
          const off = virtualTailOffset(rowId);
          if (off < r1 || off > r2) continue;
          vr = off;
        }
        for (const [colId] of rowEdits.entries()) {
          const c = colIdToIdx.get(colId);
          if (c === undefined) continue;
          const val = this.getCell(vr, c);
          if (val !== LOADING_SENTINEL && val != null && String(val).trim() !== '') {
            nonEmptyCount++;
            const num = parseNumericValue(val);
            if (!Number.isNaN(num)) {
              pushNumeric(acc, num, val);
            }
          }
        }
      }

      return finalizeStats(selCells, nonEmptyCount, acc);
    }

    // Fast path for small selections or worker-unavailable fallback (never pollutes _pageCache or triggers _onInvalidate).
    if (selCells <= WORKER_STATS_THRESHOLD_CELLS || !this._pool.supported || !this._source) {
      let count = 0;
      let nonEmptyCount = 0;
      const acc = createAcc();
      const isStatsValid = () => (
        startGen === this._generation &&
        startColEpoch === this._colMutationEpoch &&
        c1 <= c2 &&
        c2 < this._columns.length
      );

      if (r2 >= this._indexedPageCount * this._pageSize && this._isIndexing) {
        await this._indexingPromise;
        if (!isStatsValid()) {
          return makeStaleStats();
        }
      }

      const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
      const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
      const evalAndAccumulateRow = (vr, tempPages) => {
        for (let c = c1; c <= c2; c++) {
          count++;
          const formulaOk = this.isColumnFormulaEnabled(c);
          const raw = formulaOk && useCanonicalEval
            ? this._getCanonicalRawFormulaForViewRow(vr, c, tempPages)
            : this._getRawCellWithTempPages(vr, c, tempPages, false);
          let val = raw;
          if (formulaOk && typeof raw === 'string' && raw.startsWith('=')) {
            const evalKey = useCanonicalEval ? `${this._getCanonicalRowForViewRow(vr)}:${c}` : `${vr}:${c}`;
            val = evaluateFormula(
              raw,
              (rr, cc) => useCanonicalEval
                ? this._peekCanonicalRawCellForFormula(rr, cc, tempPages)
                : this._getRawCellWithTempPages(rr, cc, tempPages, false),
              { currentKey: evalKey, isFormulaCol }
            );
          }
          if (val !== LOADING_SENTINEL && val != null && String(val).trim() !== '') {
            nonEmptyCount++;
            const num = parseNumericValue(val);
            if (!Number.isNaN(num)) {
              pushNumeric(acc, num, val);
            }
          }
        }
      };

      const preloadFormulasForRows = async (vrs, targetMap) => {
        const formulas = [];
        for (let i = 0; i < vrs.length; i++) {
          const vr = vrs[i];
          for (let c = c1; c <= c2; c++) {
            if (!this.isColumnFormulaEnabled(c)) continue;
            const raw = useCanonicalEval
              ? this._getCanonicalRawFormulaForViewRow(vr, c, targetMap)
              : this._getRawCellWithTempPages(vr, c, targetMap, false);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
              formulas.push(raw);
            }
          }
        }
        if (formulas.length === 0) return targetMap;
        const map = targetMap || new Map();
        const ok = await this._loadFormulaDepPages(formulas, map, 6, isStatsValid);
        return ok ? map : null;
      };

      const missingPages = new Set();
      const pageToViewRows = new Map();
      const readyViewRows = [];
      for (let vr = r1; vr <= r2; vr++) {
        if (vr > r1 && ((vr - r1) % 50000) === 0) {
          await new Promise((r) => setTimeout(r, 0));
          if (!isStatsValid()) {
            return makeStaleStats();
          }
        }
        const rid = this._getRowIdForViewRow(vr);
        if (rid >= 0 && !isInsertedRowId(rid) && !this._parsedRowLRU.has(rid)) {
          const p = Math.floor(rid / this._pageSize);
          if (!this._pageCache.has(p) && p < this._indexedPageCount) {
            missingPages.add(p);
            let list = pageToViewRows.get(p);
            if (!list) {
              list = [];
              pageToViewRows.set(p, list);
            }
            list.push(vr);
            continue;
          }
        }
        readyViewRows.push(vr);
      }

      if (missingPages.size <= 64) {
        let tempPages = missingPages.size > 0 ? await this._loadTempPagesMap(missingPages, false) : null;
        if (!isStatsValid()) {
          return makeStaleStats();
        }
        const formulas = [];
        for (let vr = r1; vr <= r2; vr++) {
          for (let c = c1; c <= c2; c++) {
            if (!this.isColumnFormulaEnabled(c)) continue;
            const raw = useCanonicalEval
              ? this._getCanonicalRawFormulaForViewRow(vr, c, tempPages)
              : this._getRawCellWithTempPages(vr, c, tempPages, false);
            if (typeof raw === 'string' && raw.length > 1 && raw.charCodeAt(0) === 61) {
              formulas.push(raw);
            }
          }
        }
        if (formulas.length > 0) {
          if (!tempPages) tempPages = new Map();
          const ok = await this._loadFormulaDepPages(formulas, tempPages, 6, isStatsValid);
          if (!ok || !isStatsValid()) return makeStaleStats();
        }
        for (let vr = r1; vr <= r2; vr++) {
          evalAndAccumulateRow(vr, tempPages);
        }
      } else {
        if (readyViewRows.length > 0) {
          const readyMap = await preloadFormulasForRows(readyViewRows, null);
          if (!isStatsValid()) return makeStaleStats();
          for (let i = 0; i < readyViewRows.length; i++) {
            evalAndAccumulateRow(readyViewRows[i], readyMap);
          }
        }
        const sortedMissingPages = Array.from(pageToViewRows.keys()).sort((a, b) => a - b);
        const BATCH_PAGES = 64;
        for (let bIdx = 0; bIdx < sortedMissingPages.length; bIdx += BATCH_PAGES) {
          const batchEnd = Math.min(sortedMissingPages.length, bIdx + BATCH_PAGES);
          const batchSet = new Set();
          for (let k = bIdx; k < batchEnd; k++) batchSet.add(sortedMissingPages[k]);
          const batchMap = await this._loadTempPagesMap(batchSet, false);
          if (!isStatsValid()) {
            return makeStaleStats();
          }
          const batchVrs = [];
          for (let k = bIdx; k < batchEnd; k++) {
            const vrs = pageToViewRows.get(sortedMissingPages[k]);
            if (!vrs) continue;
            for (let j = 0; j < vrs.length; j++) batchVrs.push(vrs[j]);
          }
          const evalMap = await preloadFormulasForRows(batchVrs, batchMap);
          if (!isStatsValid()) {
            return makeStaleStats();
          }
          for (let j = 0; j < batchVrs.length; j++) {
            evalAndAccumulateRow(batchVrs[j], evalMap);
          }
          if (batchEnd < sortedMissingPages.length) {
            await yieldFrame();
            if (!isStatsValid()) {
              return makeStaleStats();
            }
          }
        }
      }

      return finalizeStats(count, nonEmptyCount, acc);
    }

    // Large selection path: multicore streaming worker aggregation (physical rows only; O(edits) for virtual tail).
    await this._indexingPromise;
    if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch || c1 > c2 || c2 >= this._columns.length) {
      return makeStaleStats();
    }
    const clampedR2 = Math.min(this.getRowCount() - 1, r2);
    const baseCount = this._getBaseViewRowCount();
    const physR2 = Math.min(clampedR2, baseCount - 1);
    const workerDesc = this._source.toWorkerDescriptor();
    const colMapping = this._getColMapping();
    const colFormulaFlags = this._getColFormulaFlags();
    const colConcatSpecs = this._getColConcatSpecs();
    const colConcatFormulaBaseOpIds = this._getColConcatFormulaBaseOpIds();
    const workerPhysFormulaColOps = this._getWorkerPhysFormulaColOps();

    // Pre-evaluate edited formula cells in selected columns so worker & tail stats see accurate numeric values.
    let preEvalFormulas = null;
    if (this._cellEdits.size > 0) {
      const selColIdToLogical = new Map();
      for (let c = c1; c <= c2; c++) {
        if (this.isColumnFormulaEnabled(c)) selColIdToLogical.set(this._columns[c].id, c);
      }
      const pendingFormulas = [];
      this._syncFormulaEvalCache();
      for (const [rid, rowEdits] of this._cellEdits.entries()) {
        for (const [colId, rawVal] of rowEdits.entries()) {
          const lc = selColIdToLogical.get(colId);
          if (lc === undefined) continue;
          if (typeof rawVal === 'string' && rawVal.length > 1 && rawVal.charCodeAt(0) === 61) {
            const cacheKey = this._viewMap === null && !isInsertedRowId(rid) ? `${rid}:${lc}` : null;
            if (cacheKey && this._formulaEvalCache.has(cacheKey)) {
              if (!preEvalFormulas) preEvalFormulas = new Map();
              preEvalFormulas.set(`${rid}:${lc}`, this._formulaEvalCache.get(cacheKey));
            } else {
              pendingFormulas.push({ rid, lc, rawVal });
            }
          }
        }
      }
      if (pendingFormulas.length > 0) {
        const useCanonicalEval = this._isFilterActive() || this._sortSpecs.length > 0;
        const isFormulaCol = (cc) => this.isColumnFormulaEnabled(cc);
        const statsFormulaTempPages = new Map();
        const ok = await this._loadFormulaDepPages(
          pendingFormulas.map((pf) => (useCanonicalEval ? pf.rawVal : this._toViewFormulaIfSorted(pf.rawVal))),
          statsFormulaTempPages,
          4,
          () => startGen === this._generation && startColEpoch === this._colMutationEpoch && c1 <= c2 && c2 < this._columns.length
        );
        if (!ok || startGen !== this._generation || startColEpoch !== this._colMutationEpoch || c1 > c2 || c2 >= this._columns.length) {
          return makeStaleStats();
        }
        if (!preEvalFormulas) preEvalFormulas = new Map();
        for (let i = 0; i < pendingFormulas.length; i++) {
          const pf = pendingFormulas[i];
          const formulaForEval = useCanonicalEval ? pf.rawVal : this._toViewFormulaIfSorted(pf.rawVal);
          const evalKey = useCanonicalEval
            ? `${this._getCanonicalRowForRowId(pf.rid)}:${pf.lc}`
            : `phys:${pf.rid}:${pf.lc}`;
          const val = evaluateFormula(
            formulaForEval,
            (rr, cc) => {
              const v = useCanonicalEval
                ? this._peekCanonicalRawCellForFormula(rr, cc, statsFormulaTempPages)
                : this._peekRawCellForFormula(rr, cc, statsFormulaTempPages);
              return v === LOADING_SENTINEL ? '' : v;
            },
            { currentKey: evalKey, isFormulaCol }
          );
          preEvalFormulas.set(`${pf.rid}:${pf.lc}`, val === LOADING_SENTINEL ? '' : val);
        }
      }
    }

    let count = 0;
    let nonEmptyCount = 0;
    let acc = createAcc();

    if (!this._isFilterActive() && clampedR2 >= baseCount) {
      const tailStartOff = this._tailOffsetBase + Math.max(0, r1 - baseCount);
      const tailEndOff = this._tailOffsetBase + (clampedR2 - baseCount);
      count += (tailEndOff - tailStartOff + 1) * selCols;
      const colIdToIdx = new Map();
      for (let c = c1; c <= c2; c++) colIdToIdx.set(this._columns[c].id, c);
      for (const [rowId, rowEdits] of this._cellEdits.entries()) {
        if (!isVirtualTailRowId(rowId)) continue;
        const off = virtualTailOffset(rowId);
        if (off < tailStartOff || off > tailEndOff) continue;
        for (const [colId, rawVal] of rowEdits.entries()) {
          const lc = colIdToIdx.get(colId);
          if (lc === undefined) continue;
          const preKey = `${rowId}:${lc}`;
          const val = this.isColumnFormulaEnabled(lc) && preEvalFormulas && preEvalFormulas.has(preKey)
            ? preEvalFormulas.get(preKey)
            : rawVal;
          if (val != null && String(val).trim() !== '') {
            nonEmptyCount++;
            const num = parseNumericValue(val);
            if (!Number.isNaN(num)) {
              pushNumeric(acc, num, val);
            }
          }
        }
      }
    }

    const isStatsValid = () => (
      startGen === this._generation &&
      startColEpoch === this._colMutationEpoch &&
      c1 <= c2 &&
      c2 < this._columns.length
    );

    let sortedIds = null;
    if (physR2 >= r1 && this._viewMap !== null) {
      // Extract physical IDs in [r1..physR2], aggregate inserted/tail rows on main thread.
      const physIds = [];
      for (let vr = r1; vr <= physR2; vr++) {
        const rid = this._viewMap[vr];
        if (isInsertedRowId(rid)) {
          for (let c = c1; c <= c2; c++) {
            count++;
            const preKey = `${rid}:${c}`;
            const val = this.isColumnFormulaEnabled(c) && preEvalFormulas && preEvalFormulas.has(preKey)
              ? preEvalFormulas.get(preKey)
              : this._getInsertedRowCellValue(rid, c, preEvalFormulas);
            if (val != null && String(val).trim() !== '') {
              nonEmptyCount++;
              const num = parseNumericValue(val);
              if (!Number.isNaN(num)) {
                pushNumeric(acc, num, val);
              }
            }
          }
        } else {
          physIds.push(rid);
        }
      }
      if (physIds.length > 0) {
        sortedIds = Uint32Array.from(physIds).sort();
      }
    }

    const buildStatsJobs = (preMap, physByRow, allowRaw) => {
      const jobs = [];
      if (physR2 >= r1 && this._viewMap === null) {
        const spanRows = physR2 - r1 + 1;
        const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(spanRows / this._pageSize)));
        const perPart = Math.ceil(spanRows / partCount);
        for (let i = 0; i < partCount; i++) {
          const s = r1 + i * perPart;
          const e = Math.min(physR2 + 1, s + perPart);
          if (s >= e) continue;
          const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(s, e);
          const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(s, e, null, preMap, physByRow);
          jobs.push({
            msg: {
              type: 'computeStats',
              source: workerDesc,
              pageOffsets,
              basePageIdx,
              pageSize: this._pageSize,
              totalPhysicalRows: this._totalPhysicalRows,
              startRow: s,
              endRow: e,
              delimByte: this._delimByte,
              colMapping,
              colFormulaFlags,
              colConcatSpecs,
                    colConcatFormulaBaseOpIds,
              c1,
              c2,
              deletedRows,
              cellOverrides,
              clearedColBitmaps,
              physFormulaColOps: workerPhysFormulaColOps,
              allowRawFormulas: allowRaw
            }
          });
        }
      } else if (physR2 >= r1 && sortedIds && sortedIds.length > 0) {
        const partCount = Math.max(1, Math.min(this._workerCount, Math.ceil(sortedIds.length / (this._pageSize * 2))));
        for (let i = 0; i < partCount; i++) {
          const s = Math.floor((i * sortedIds.length) / partCount);
          const e = Math.floor(((i + 1) * sortedIds.length) / partCount);
          if (s >= e) continue;
          const subset = sortedIds.slice(s, e);
          const minRow = subset[0];
          const maxRow = subset[subset.length - 1] + 1;
          const { pageOffsets, basePageIdx } = this._getPageOffsetsSliceForRows(minRow, maxRow);
          const { deletedRows, cellOverrides, clearedColBitmaps } = this._collectOverlayForRange(minRow, maxRow, subset, preMap, physByRow);
          jobs.push({
            msg: {
              type: 'computeStats',
              source: workerDesc,
              pageOffsets,
              basePageIdx,
              pageSize: this._pageSize,
              totalPhysicalRows: this._totalPhysicalRows,
              rowIdsInput: subset,
              delimByte: this._delimByte,
              colMapping,
              colFormulaFlags,
              colConcatSpecs,
                    colConcatFormulaBaseOpIds,
              c1,
              c2,
              deletedRows,
              cellOverrides,
              clearedColBitmaps,
              physFormulaColOps: workerPhysFormulaColOps,
              allowRawFormulas: allowRaw
            },
            transfer: [subset.buffer]
          });
        }
      }
      return jobs;
    };

    const pass1Jobs = buildStatsJobs(preEvalFormulas, null, false);
    if (pass1Jobs.length > 0) {
      try {
        let results = await this._pool.runBatch(pass1Jobs);
        if (!isStatsValid()) {
          return makeStaleStats();
        }
        const foundPhys = this._extractWorkerPhysFormulas(results);
        if (foundPhys && foundPhys.length > 0) {
          preEvalFormulas = await this._evaluateCanonicalFormulaBatch(
            foundPhys,
            preEvalFormulas || new Map(),
            new Map(),
            isStatsValid
          );
          if (!preEvalFormulas || !isStatsValid()) {
            return makeStaleStats();
          }
          const physOverridesByRow = this._addPhysOverridesFromBatch(foundPhys, preEvalFormulas);
          results = await this._pool.runBatch(buildStatsJobs(preEvalFormulas, physOverridesByRow, true));
          if (!isStatsValid()) {
            return makeStaleStats();
          }
        }
        for (let i = 0; i < results.length; i++) {
          const res = results[i];
          count += res.count;
          nonEmptyCount += res.nonEmptyCount;
          mergeWorkerResult(acc, res);
        }
      } catch (err) {
        if (startGen !== this._generation || startColEpoch !== this._colMutationEpoch) {
          return makeStaleStats();
        }
        this._pool.disable(err && err.message ? err.message : String(err));
        count = 0;
        nonEmptyCount = 0;
        acc = createAcc();
        for (let vr = r1; vr <= clampedR2; vr++) {
          for (let c = c1; c <= c2; c++) {
            count++;
            const val = this.getCell(vr, c);
            if (val !== '' && val !== LOADING_SENTINEL && val != null) {
              nonEmptyCount++;
              const num = parseNumericValue(val);
              if (!Number.isNaN(num)) {
                pushNumeric(acc, num, val);
              }
            }
          }
          if ((vr & 255) === 255) await yieldFrame();
        }
      }
    }

    const out = finalizeStats(count, nonEmptyCount, acc);
    this._lastOpName = 'stats';
    this._lastOpMs = out.elapsedMs;
    return out;
  }

  // ==========================================================================
  // Runtime Stats & Streaming CSV Export
  // ==========================================================================

  getRuntimeStats() {
    let cachedRows = 0;
    for (const p of this._pageCache.values()) {
      cachedRows += p.rows.length;
    }

    // Actual JS-heap resident bytes (do NOT double-count the backing OS File/Blob!).
    let residentBytes = this._pageCacheBytes + this._parsedRowLRUExtraBytes + this._pageOffsets.byteLength;
    if (this._viewMap !== null) {
      residentBytes += this._viewMap.byteLength;
    }
    if (this._filteredRowIds !== null && this._filteredRowIds !== this._viewMap) {
      residentBytes += this._filteredRowIds.byteLength;
    }
    residentBytes += (this._cellEdits.size + this._deletedPhysicalRows.size + this._insertedRows.size) * 64;

    const totalBytes = this._totalBytes;
    const lazySavingsPct = totalBytes > 0
      ? Math.max(0, Math.min(100, (1 - residentBytes / totalBytes) * 100))
      : 0;
    const totalLookups = this._cacheHits + this._cacheMisses;
    const cacheHitRate = totalLookups > 0 ? (this._cacheHits / totalLookups) * 100 : 100;

    return {
      fileName: this._fileName,
      sourceType: this._isBlankSheet ? 'blank' : (this._source ? this._source.getSourceTypeLabel() : 'none'),
      encoding: this._encoding,
      delimiter: this._delimiter || ',',
      invalidUtf8: this._invalidUtf8Detected,
      isBlankSheet: this._isBlankSheet,
      hasUnsavedChanges: this.hasUnsavedChanges(),
      totalBytes,
      residentBytes,
      cacheBytes: this._pageCacheBytes + this._parsedRowLRUExtraBytes,
      pageCacheBytes: this._pageCacheBytes,
      rowLruExtraBytes: this._parsedRowLRUExtraBytes,
      maxCacheBytes: this._maxCacheBytes,
      cachedPages: this._pageCache.size,
      maxCachedPages: this._maxCachedPages,
      cachedRows,
      parsedRowCount: this._parsedRowLRU.size,
      lazySavingsPct,
      cacheHitRate,
      workerCount: this._workerCount,
      sharedMemoryEnabled: this._sharedMemoryEnabled,
      lastOpName: this._lastOpName,
      lastOpMs: this._lastOpMs,
      lastSortEngine: this._lastSortEngine,
      gpuSortThreshold: GPU_SORT_ROW_THRESHOLD,
      isIndexing: this._isIndexing,
      indexProgress: this._indexProgress
    };
  }

  async exportMarkdown(opts = {}) {
    return this.exportCsv({ filteredOnly: false, ...(opts || {}), format: 'markdown' });
  }

  async exportCsv(opts = {}) {
    const gen = this._generation;
    const checkGen = () => {
      if (gen !== this._generation) {
        throw new Error('Dataset changed during export');
      }
    };
    await this._indexingPromise;
    checkGen();
    const t0 = nowMs();
    const { filteredOnly = true, delimiter: requestedDelim, format: requestedFormat } = opts || {};
    const fmt = requestedFormat
      ? String(requestedFormat).toLowerCase()
      : (!requestedDelim && this._fileFormat === 'markdown' ? 'markdown' : '');
    const isMarkdown = fmt === 'markdown' || fmt === 'md';
    const delim = isMarkdown
      ? ','
      : (requestedDelim || (fmt === 'tsv' ? '\t' : (fmt === 'csv' ? ',' : (this._delimiter || ','))));
    const isTsv = !isMarkdown && delim === '\t';
    const recordEol = '\n'; // Always emit modern LF (\n) when producing files (legacy CRLF accepted on input)
    const eolLen = 1;
    const ext = isMarkdown ? '.md' : (isTsv ? '.tsv' : '.csv');
    const mime = isMarkdown
      ? 'text/markdown;charset=utf-8'
      : (isTsv ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8');
    const filterActive = this._isFilterActive();

    const escapeMdCell = (val) => {
      const s = val == null ? '' : flattenCellLineBreaks(String(val));
      return s
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/`/g, '\\`')
        .replace(/&((?:amp;)*)lt;(br)(?=\s|\/|>|$)/gi, '&$1amp;lt;$2')
        .replace(/&((?:amp;)*)#(32|9);/g, '&$1amp;#$2;')
        .replace(/<br(?=\s|\/|>|$)/gi, (m) => `&lt;${m.slice(1)}`)
        .replace(/^[ \t]+|[ \t]+$/g, (m) => Array.from(m, (ch) => (ch === '\t' ? '&#9;' : '&#32;')).join(''));
    };
    const serializeMdRow = (vals) => `| ${vals.map((v) => escapeMdCell(v)).join(' | ')} |`;
    const buildMdAlignRow = (defs) => `| ${defs.map((d) => (d && d.type === 'number' ? '---:' : '---')).join(' | ')} |`;
    const serializeRow = isMarkdown
      ? (vals) => serializeMdRow(vals)
      : (vals) => serializeCsvRow(vals, delim);

    // Virtual blank sheet export: trim to exact used bounding box and omit synthetic blank header line.
    if (this._isBlankSheet) {
      const { maxEditedTailOffset, maxUsedCol, hasNamedHeaders, hasAnyData } = this._getTailUsedBounds();
      const baseName = !this._fileName || /^untitled(?:\.(?:csv|tsv|tab|txt|md|markdown))?$/i.test(this._fileName)
        ? 'turnixveloxfield-export'
        : this._fileName
          .replace(/\.(csv|tsv|tab|txt|md|markdown)$/i, '')
          .replace(/_(?:edited|filtered)$/i, '');
      const outName = filteredOnly && filterActive
        ? `${baseName}_filtered${ext}`
        : `${baseName}${ext}`;

      if (!hasAnyData && !hasNamedHeaders) {
        const exportMs = nowMs() - t0;
        this._lastOpName = 'exportCsv';
        this._lastOpMs = exportMs;
        return {
          blob: new Blob([''], { type: mime }),
          fileName: outName,
          rowsExported: 0,
          exportMs
        };
      }

      const colCount = Math.max(0, maxUsedCol + 1);
      const colDefs = this._columns.slice(0, colCount);
      const lines = [];
      let rowsExported = 0;

      if (isMarkdown) {
        if (colCount > 0) {
          lines.push(serializeMdRow(hasNamedHeaders ? colDefs.map((c) => c.name) : new Array(colCount).fill('')));
          lines.push(buildMdAlignRow(colDefs));
        }
      } else if (hasNamedHeaders) {
        lines.push(serializeCsvRow(colDefs.map((c) => c.name), delim));
      }

      const useCanonicalUnfilteredBlank = filterActive && !filteredOnly;
      const blankSourceMap = useCanonicalUnfilteredBlank
        ? (this._sortSpecs.length > 0 ? this._unsortedViewMap : this._unfilteredViewMap)
        : this._viewMap;
      const blankExportTailBase = useCanonicalUnfilteredBlank && this._sortSpecs.length > 0
        ? this._unsortedTailOffsetBase
        : this._tailOffsetBase;
      const remapBlankSortedFormulas = this._sortSpecs.length > 0 && (!filterActive || filteredOnly) && !filterActive && this._viewMap !== null;
      const emitRowId = (rowId) => {
        const re = this._cellEdits.get(rowId);
        const vals = new Array(colCount);
        for (let c = 0; c < colCount; c++) {
          const cd = colDefs[c];
          const cid = cd.id;
          const formulaOk = this._isFormulaEnabledCol(cd);
          const v = re && re.has(cid) ? re.get(cid) : '';
          if (formulaOk && remapBlankSortedFormulas) {
            vals[c] = this._toViewFormulaIfSorted(v);
          } else {
            vals[c] = v;
          }
        }
        lines.push(serializeRow(vals));
        rowsExported++;
      };

      const hasAnyValueInRow = (rid) => {
        const re = this._cellEdits.get(rid);
        if (!re) return false;
        for (let c = 0; c < colCount; c++) {
          const v = re.get(colDefs[c].id);
          if (v !== '' && v != null) return true;
        }
        return false;
      };

      if (blankSourceMap !== null) {
        const candidateIds = [];
        const seenIds = new Set();
        for (let i = 0; i < blankSourceMap.length; i++) {
          const rid = blankSourceMap[i];
          if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
          if (isInsertedRowId(rid) && !isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
          candidateIds.push(rid);
          seenIds.add(rid);
        }
        if (!filteredOnly || !filterActive) {
          for (const rid of this._insertedRows) {
            if (!seenIds.has(rid) && !this._deletedPhysicalRows.has(rid)) {
              candidateIds.push(rid);
              seenIds.add(rid);
            }
          }
          if (maxEditedTailOffset >= blankExportTailBase) {
            for (let off = blankExportTailBase; off <= maxEditedTailOffset; off++) {
              const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
              if (!this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid) && !seenIds.has(rid)) {
                candidateIds.push(rid);
                seenIds.add(rid);
              }
            }
          }
        }
        let lastNonEmpty = -1;
        for (let i = candidateIds.length - 1; i >= 0; i--) {
          if (hasAnyValueInRow(candidateIds[i])) {
            lastNonEmpty = i;
            break;
          }
        }
        for (let i = 0; i <= lastNonEmpty; i++) {
          emitRowId(candidateIds[i]);
        }
      } else {
        for (const rid of this._insertedRows) {
          if (!this._deletedPhysicalRows.has(rid)) emitRowId(rid);
        }
        for (let off = 0; off <= maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid)) emitRowId(rid);
        }
      }

      const content = lines.length > 0 ? lines.join(recordEol) + recordEol : '';
      const exportMs = nowMs() - t0;
      this._lastOpName = 'exportCsv';
      this._lastOpMs = exportMs;
      return {
        blob: new Blob([encodeUtf8(content)], { type: mime }),
        fileName: outName,
        rowsExported,
        exportMs
      };
    }

    const tailBounds = this._getTailUsedBounds();
    const exportColCount = Math.min(this._columns.length, Math.max(this._baseColCount, tailBounds.maxUsedCol + 1));
    if (exportColCount === 0 && !tailBounds.hasAnyData && !tailBounds.hasNamedHeaders) {
      const baseName = !this._fileName || /^untitled(?:\.(?:csv|tsv|tab|txt|md|markdown))?$/i.test(this._fileName)
        ? 'turnixveloxfield-export'
        : this._fileName
          .replace(/\.(csv|tsv|tab|txt|md|markdown)$/i, '')
          .replace(/_(?:edited|filtered)$/i, '');
      const suffix = filteredOnly && filterActive ? '_filtered' : '_edited';
      const exportMs = nowMs() - t0;
      this._lastOpName = 'exportCsv';
      this._lastOpMs = exportMs;
      return {
        blob: new Blob([], { type: mime }),
        fileName: `${baseName}${suffix}${ext}`,
        rowsExported: 0,
        totalBytes: 0,
        exportMs
      };
    }
    const colDefs = this._columns.slice(0, exportColCount);
    const colCount = colDefs.length;
    const headers = colDefs.map((c) => c.name);
    const chunks = [];
    let rowsExported = 0;

    const FLUSH_THRESHOLD = 1024 * 1024; // Flush ~1 MB string chunks to Uint8Array Blob parts
    const hasAnyHeaderName = headers.some((h) => h != null && String(h) !== '');
    const includeHeaderLine = opts.includeHeader !== undefined
      ? Boolean(opts.includeHeader)
      : (this._hasHeader !== false && hasAnyHeaderName) || tailBounds.hasNamedHeaders;
    let bufferLines = [];
    if (isMarkdown && colCount > 0) {
      bufferLines = [
        serializeMdRow(includeHeaderLine ? headers : new Array(colCount).fill('')),
        buildMdAlignRow(colDefs),
      ];
    } else if (includeHeaderLine) {
      bufferLines = [serializeCsvRow(headers, delim)];
    }
    let bufferedChars = bufferLines.reduce((acc, l) => acc + l.length + eolLen, 0);

    const flush = () => {
      if (bufferLines.length === 0) return;
      chunks.push(encodeUtf8(bufferLines.join(recordEol) + recordEol));
      bufferLines = [];
      bufferedChars = 0;
    };

    const emitRowValues = (vals) => {
      const line = serializeRow(vals);
      bufferLines.push(line);
      bufferedChars += line.length + eolLen;
      rowsExported++;
      if (bufferedChars >= FLUSH_THRESHOLD) flush();
    };

    const rowValuesBuf = new Array(colCount);
    const useCanonicalUnfiltered = filterActive && !filteredOnly;
    const sourceViewMap = useCanonicalUnfiltered
      ? (this._sortSpecs.length > 0 ? this._unsortedViewMap : this._unfilteredViewMap)
      : this._viewMap;
    const exportTailBase = useCanonicalUnfiltered && this._sortSpecs.length > 0
      ? this._unsortedTailOffsetBase
      : this._tailOffsetBase;
    const remapSortedFormulas = this._sortSpecs.length > 0 && !filterActive && this._viewMap !== null;

    const buildOutputRow = (rowId, backingRow) => {
      const re = this._cellEdits.get(rowId);
      for (let c = 0; c < colCount; c++) {
        const colDef = colDefs[c];
        const formulaOk = this._isFormulaEnabledCol(colDef);
        let outVal = '';
        if (re && re.has(colDef.id)) {
          outVal = re.get(colDef.id);
        } else if (this._isPhysCellClearedByBitmap(rowId, colDef.id)) {
          outVal = '';
        } else if (backingRow && (colDef.origCol >= 0 || colDef.concatSpec)) {
          outVal = this._evalPhysicalColValue(colDef, rowId, backingRow);
        }
        if (formulaOk && remapSortedFormulas) {
          rowValuesBuf[c] = this._toViewFormulaIfSorted(outVal);
        } else {
          rowValuesBuf[c] = outVal;
        }
      }
      emitRowValues(rowValuesBuf);
    };

    if (
      filteredOnly &&
      filterActive &&
      this._viewMap !== null &&
      this._sortSpecs.length === 0 &&
      this._filteredRowIds !== null &&
      this._viewMap === this._filteredRowIds &&
      this._insertedMatchingIds.length === 0 &&
      this._tailMatchingIds.length === 0
    ) {
      // Unsorted filtered export: physical IDs are sorted ascending, so stream in 4 MB sequential windows!
      const allowed = this._filteredRowIds;
      let idx = 0;
      const len = allowed.length;
      while (idx < len && this._source) {
        const winStartPage = Math.floor(allowed[idx] / this._pageSize);
        const winStartByte = this._pageOffsets[winStartPage];
        let winEndPage = winStartPage;
        let look = idx + 1;
        while (look < len) {
          const np = Math.floor(allowed[look] / this._pageSize);
          const nextEnd = this._pageOffsets[np + 1];
          if (nextEnd - winStartByte > DEFAULT_CHUNK_SIZE) break;
          winEndPage = np;
          look++;
        }
        const winEndByte = this._pageOffsets[winEndPage + 1];
        const buf = await this._source.readRange(winStartByte, winEndByte);
        checkGen();
        let curPage = -1;
        let curRows = null;
        while (idx < look) {
          const rid = allowed[idx++];
          if (this._deletedPhysicalRows.has(rid)) continue;
          const p = Math.floor(rid / this._pageSize);
          if (p !== curPage) {
            curPage = p;
            const pStart = this._pageOffsets[p] - winStartByte;
            const pEnd = this._pageOffsets[p + 1] - winStartByte;
            curRows = parseRowsInSlice(buf.subarray(pStart, pEnd), this._delimByte, 0, this._pageSize, p === this._indexedPageCount - 1).rows;
          }
          const localIdx = rid - p * this._pageSize;
          buildOutputRow(rid, curRows && localIdx < curRows.length ? curRows[localIdx] : null);
        }
      }
    } else if (sourceViewMap !== null) {
      // Sorted (or row-spliced) export in active view order, preserving active sort & insertRow positions.
      const viewLen = sourceViewMap.length;
      const pageRowsCache = new Map();
      const loadPageForExport = async (pageIdx) => {
        const hit = this._pageCache.get(pageIdx);
        if (hit) return hit.rows;
        const expHit = pageRowsCache.get(pageIdx);
        if (expHit) return expHit;
        if (pageRowsCache.size >= 128) {
          pageRowsCache.delete(pageRowsCache.keys().next().value);
        }
        const buf = await this._source.readRange(this._pageOffsets[pageIdx], this._pageOffsets[pageIdx + 1]);
        checkGen();
        const parsed = parseRowsInSlice(buf, this._delimByte, 0, this._pageSize, pageIdx === this._indexedPageCount - 1);
        pageRowsCache.set(pageIdx, parsed.rows);
        return parsed.rows;
      };

      const emittedInserted = new Set();
      for (let vr = 0; vr < viewLen; vr++) {
        const rid = sourceViewMap[vr];
        if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
        if (isInsertedRowId(rid)) {
          if (!isVirtualTailRowId(rid) && !this._insertedRows.has(rid)) continue;
          emittedInserted.add(rid);
          buildOutputRow(rid, null);
        } else {
          const p = Math.floor(rid / this._pageSize);
          const rows = await loadPageForExport(p);
          checkGen();
          const localIdx = rid - p * this._pageSize;
          buildOutputRow(rid, localIdx < rows.length ? rows[localIdx] : null);
        }
      }

      if (!filteredOnly && filterActive) {
        for (const rid of this._insertedRows) {
          if (!emittedInserted.has(rid) && !this._deletedPhysicalRows.has(rid)) {
            buildOutputRow(rid, null);
          }
        }
      }

      if ((!filterActive || !filteredOnly) && tailBounds.maxEditedTailOffset >= exportTailBase) {
        for (let off = exportTailBase; off <= tailBounds.maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (!this._deletedPhysicalRows.has(rid) && !this._deletedTailRows.has(rid)) {
            buildOutputRow(rid, null);
          }
        }
      }
    } else {
      // Sequential streaming export across all non-deleted physical rows + inserted rows + all edited tail rows.
      for (const rid of this._insertedRows) {
        buildOutputRow(rid, null);
      }

      if (this._source && this._indexedPageCount > 0) {
        // Read in ~4 MB coalesced windows
        let p = 0;
        while (p < this._indexedPageCount) {
          const winStartPage = p;
          const winStartByte = this._pageOffsets[winStartPage];
          let winEndPage = p;
          while (
            winEndPage + 1 < this._indexedPageCount &&
            this._pageOffsets[winEndPage + 2] - winStartByte < DEFAULT_CHUNK_SIZE
          ) {
            winEndPage++;
          }
          const winEndByte = this._pageOffsets[winEndPage + 1];
          const buf = await this._source.readRange(winStartByte, winEndByte);
          checkGen();

          for (let page = winStartPage; page <= winEndPage; page++) {
            const pStart = this._pageOffsets[page] - winStartByte;
            const pEnd = this._pageOffsets[page + 1] - winStartByte;
            const parsed = parseRowsInSlice(buf.subarray(pStart, pEnd), this._delimByte, 0, this._pageSize, page === this._indexedPageCount - 1);
            for (let i = 0; i < parsed.rows.length; i++) {
              const rid = page * this._pageSize + i;
              if (rid >= this._totalPhysicalRows || this._deletedPhysicalRows.has(rid)) continue;
              buildOutputRow(rid, parsed.rows[i]);
            }
          }
          p = winEndPage + 1;
        }
      }

      if (tailBounds.maxEditedTailOffset >= 0) {
        for (let off = 0; off <= tailBounds.maxEditedTailOffset; off++) {
          const rid = (VIRTUAL_TAIL_ROW_BASE + off) >>> 0;
          if (this._deletedPhysicalRows.has(rid) || this._deletedTailRows.has(rid)) continue;
          buildOutputRow(rid, null);
        }
      }
    }

    flush();
    const blob = new Blob(chunks, { type: mime });
    const baseName = !this._fileName || /^untitled(?:\.(?:csv|tsv|tab|txt|md|markdown))?$/i.test(this._fileName)
      ? 'turnixveloxfield-export'
      : this._fileName
        .replace(/\.(csv|tsv|tab|txt|md|markdown)$/i, '')
        .replace(/_(?:edited|filtered)$/i, '');
    const suffix = filteredOnly && filterActive ? '_filtered' : '_edited';
    const exportMs = nowMs() - t0;
    this._lastOpName = 'exportCsv';
    this._lastOpMs = exportMs;

    return {
      blob,
      fileName: `${baseName}${suffix}${ext}`,
      rowsExported,
      exportMs
    };
  }
}
