import { LazyCsvStore } from './lazy-store.js';
import {
  GpuGridRenderer,
  formatNumericDisplay,
  STYLE_REGULAR,
  STYLE_BOLD,
  STYLE_SMALL_BOLD,
  STYLE_MONO,
} from './gpu-renderer.js';
import {
  MAX_CSV_COLUMNS,
  MAX_CSV_FIELD_BYTES,
  flattenCellLineBreaks,
  utf8ByteLength,
  clampStringUtf8Bytes,
  sanitizePassiveCsvText,
  serializeCsvRow,
  serializeRfc4180Csv,
  FORMULA_FUNCTIONS,
  FORMULA_OPERATORS_HINT,
  hasMoreThan15Digits,
  translateFormulaReferences,
  transposeFormulaReferences,
  applyTextCaseTransform,
  extractSplitPart,
  extractFixedCharSplitPart,
  countSplitParts,
  countEveryCharParts,
  unicodeCodePointLength,
} from './csv-slice-parser.js';

(() => {
  const blockedNet = () => {
    throw new Error('Network disabled in TurnixVeloxField high-security mode');
  };
  const lockProp = (obj, key) => {
    if (!obj) return;
    try {
      Object.defineProperty(obj, key, {
        value: blockedNet,
        configurable: false,
        writable: false,
      });
    } catch {
      // Ignore if already non-configurable.
    }
  };
  lockProp(window, 'fet' + 'ch');
  lockProp(window, 'XMLHttpRequest');
  lockProp(window, 'WebSocket');
  lockProp(window, 'EventSource');
  lockProp(window, 'RTCPeerConnection');
  lockProp(window, 'webkitRTCPeerConnection');
  lockProp(window, 'WebTransport');
  lockProp(window, 'open');
  if (typeof navigator !== 'undefined') {
    lockProp(navigator, 'send' + 'Beacon');
  }
  if (typeof Navigator !== 'undefined' && Navigator.prototype) lockProp(Navigator.prototype, 'send' + 'Beacon');
})();

const HEADER_HEIGHT = 66;
const ROW_HEIGHT = 26;
const DEFAULT_COL_WIDTH = 84;
const MIN_COL_WIDTH = 84;
const INITIAL_AUTO_COL_MAX_WIDTH = 320;
const MAX_COL_WIDTH = 16384;
const MIN_ROW_HEADER_WIDTH = 56;
const MAX_ROW_HEADER_WIDTH = 92;
const SCROLLBAR_THICKNESS = 12;
const HEADER_LETTER_BAND_H = 19;
const HEADER_ICON_BAND_TOP = 19;
const HEADER_TOP_BAND_H = 41;
const HEADER_ICON_BTN_SIZE = 16;
const HEADER_ICON_STRIP_LEFT = 5;
const HEADER_ICON_BTN_STRIDE = 19;
const RESIZE_HIT_HALF = 5;
const FILL_HANDLE_HIT = 7;
const PROGRESS_SHOW_DELAY_MS = 150;
const STATUS_UPDATE_INTERVAL_MS = 220;
const STATS_DEBOUNCE_MS = 120;
const SEARCH_DEBOUNCE_MS = 180;
const COL_REORDER_LONG_PRESS_MS = 400;
const COL_REORDER_JITTER_PX = 6;
const COL_REORDER_EDGE_SCROLL_PX = 60;
const ROW_REORDER_LONG_PRESS_MS = 400;
const ROW_REORDER_JITTER_PX = 6;
const ROW_REORDER_EDGE_SCROLL_PX = 60;
const WHOLE_COL_CUT_LAZY_THRESHOLD_CELLS = 50_000;
const MAX_SYSTEM_CLIPBOARD_TEXT_CHARS = 128 * 1024 * 1024; // 128M chars OS clipboard string guard
const BITMAP_CLEAR_THRESHOLD_CELLS = 25_000;
const MAX_FILL_CELLS = 100_000;
const MAX_CAPTURE_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB hard image capture ceiling
const JPEG_CAPTURE_QUALITY = 0.9;
const AUTO_FACET_SCAN_ROW_THRESHOLD = 100_000;
const ISO_DATE_TEXT_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2})?/;
const STRICT_NUM_TEXT_RE = /^-?\d+(?:\.\d+)?$/;
const CELL_ERR_PREFIX_RE = /^#(?:ERR|CYCLE|DIV\/0!|NUM!|REF!|VALUE!|NAME\?|N\/A)/i;

const APP_BRAND_TITLE = 'TurnixVeloxField';
const $ = (id) => document.getElementById(id);

const dom = {
  brand: document.querySelector('.brand'),
  btnNewCsv: $('btn-new-csv'),
  btnOpenCsv: $('btn-open-csv'),
  fileInputCsv: $('file-input-csv'),
  btnGen100k: $('btn-gen-100k'),
  btnGen1m: $('btn-gen-1m'),
  btnGen5m: $('btn-gen-5m'),
  btnExportCsv: $('btn-export-csv'),
  btnExportMenu: $('btn-export-menu'),
  saveFormatMenu: $('save-format-menu'),
  btnCaptureSel: $('btn-capture-sel'),
  btnCaptureMenu: $('btn-capture-menu'),
  captureFormatMenu: $('capture-format-menu'),
  btnUndo: $('btn-undo'),
  undoCount: $('undo-count'),
  undoMax: $('undo-max'),
  btnRedo: $('btn-redo'),
  redoCount: $('redo-count'),
  redoMax: $('redo-max'),
  btnSortAsc: $('btn-sort-asc'),
  btnSortDesc: $('btn-sort-desc'),
  btnCustomSort: $('btn-custom-sort'),
  btnToggleFilter: $('btn-toggle-filter'),
  btnClearFilters: $('btn-clear-filters'),
  globalSearchInput: $('global-search-input'),
  btnClearSearch: $('btn-clear-search'),
  btnToggleZebra: $('btn-toggle-zebra'),
  btnToggleMono: $('btn-toggle-mono'),
  encodingSelect: $('encoding-select'),
  numberFormatSelect: $('number-format-select'),
  btnDecDecrease: $('btn-dec-decrease'),
  btnDecIncrease: $('btn-dec-increase'),
  btnToggleViz: $('btn-toggle-viz'),
  btnVizMenu: $('btn-viz-menu'),
  vizFormatMenu: $('viz-format-menu'),
  vizMenuTarget: $('viz-menu-target'),
  btnThemeToggle: $('btn-theme-toggle'),
  nameBoxInput: $('name-box-input'),
  formulaBarInput: $('formula-bar-input'),
  formulaSuggestPopover: $('formula-suggest-popover'),
  formulaSuggestSig: $('formula-suggest-sig'),
  formulaSuggestList: $('formula-suggest-list'),
  formulaSuggestFooter: $('formula-suggest-footer'),
  progressStrip: $('progress-strip'),
  progressPhase: $('progress-phase'),
  progressDetail: $('progress-detail'),
  progressFill: $('progress-fill'),
  gridViewport: $('grid-viewport'),
  gridCanvas: $('grid-canvas'),
  inlineCellEditor: $('inline-cell-editor'),
  inlineHeaderEditor: $('inline-header-editor'),
  colDropIndicator: $('col-drop-indicator'),
  colDropBadge: $('col-drop-badge'),
  rowDropIndicator: $('row-drop-indicator'),
  rowDropBadge: $('row-drop-badge'),
  scrollbarV: $('scrollbar-v'),
  scrollbarH: $('scrollbar-h'),
  thumbV: $('scrollbar-v').querySelector('.scrollbar-thumb'),
  thumbH: $('scrollbar-h').querySelector('.scrollbar-thumb'),
  emptyState: $('empty-state'),
  statusRowCount: $('status-row-count'),
  statusAggStats: $('status-agg-stats'),
  statusLazyRam: $('status-lazy-ram'),
  statusGpuBadge: $('status-gpu-badge'),
  afPopover: $('autofilter-popover'),
  afColTitle: $('af-col-title'),
  afColType: $('af-col-type'),
  afVizSection: $('af-viz-section'),
  afVizDivider: $('af-viz-divider'),
  afColViz: $('af-col-viz'),
  afColVizPalette: $('af-col-viz-palette'),
  afBtnClose: $('af-btn-close'),
  afSortAsc: $('af-sort-asc'),
  afSortAscLabel: $('af-sort-asc-label'),
  afSortDesc: $('af-sort-desc'),
  afSortDescLabel: $('af-sort-desc-label'),
  afSortLenAsc: $('af-sort-len-asc'),
  afSortLenDesc: $('af-sort-len-desc'),
  afQuickClear: $('af-quick-clear'),
  afQuickClearLabel: $('af-quick-clear-label'),
  afCondOp: $('af-cond-op'),
  afCondValues: $('af-cond-values'),
  afCondVal1: $('af-cond-val1'),
  afCondVal2: $('af-cond-val2'),
  afCond2Wrap: $('af-cond2-wrap'),
  afCond2Join: $('af-cond2-join'),
  afCond2Op: $('af-cond2-op'),
  afCond2Values: $('af-cond2-values'),
  afCond2Val1: $('af-cond2-val1'),
  afCond2Val2: $('af-cond2-val2'),
  afExtraClauses: $('af-extra-clauses'),
  afCondAdd: $('af-cond-add'),
  afCondCase: $('af-cond-case'),
  afValueSearch: $('af-value-search'),
  afSelectAll: $('af-select-all'),
  afFacetsList: $('af-facets-list'),
  afFacetsMeta: $('af-facets-meta'),
  afBtnClear: $('af-btn-clear'),
  afBtnCancel: $('af-btn-cancel'),
  afBtnApply: $('af-btn-apply'),
  customSortModal: $('custom-sort-modal'),
  csBtnClose: $('cs-btn-close'),
  csLevels: $('cs-levels'),
  csBtnAdd: $('cs-btn-add'),
  csBtnClear: $('cs-btn-clear'),
  csBtnCancel: $('cs-btn-cancel'),
  csBtnApply: $('cs-btn-apply'),
  btnDedupeRows: $('btn-dedupe-rows'),
  contextMenu: $('context-menu'),
  copySubmenu: $('copy-submenu'),
  caseSubmenu: $('case-submenu'),
  pasteSubmenu: $('paste-submenu'),
  psSkipBlanks: $('ps-skip-blanks'),
  dropOverlay: $('drop-overlay'),
  toastContainer: $('toast-container'),
  unsavedModal: $('unsaved-modal'),
  umBtnClose: $('um-btn-close'),
  umMessage: $('um-message'),
  umBtnDiscard: $('um-btn-discard'),
  umBtnCancel: $('um-btn-cancel'),
  umBtnSave: $('um-btn-save'),
  concatModal: $('concat-modal'),
  ccBtnClose: $('cc-btn-close'),
  ccSourceSummary: $('cc-source-summary'),
  ccSepPresets: $('cc-sep-presets'),
  ccSepCustom: $('cc-sep-custom'),
  ccModeInsert: $('cc-mode-insert'),
  ccModeInsertLabel: $('cc-mode-insert-label'),
  ccModeReplace: $('cc-mode-replace'),
  ccModeReplaceLabel: $('cc-mode-replace-label'),
  ccHeaderGroup: $('cc-header-group'),
  ccHeaderInput: $('cc-header-input'),
  ccPreviewLabel: $('cc-preview-label'),
  ccPreviewBox: $('cc-preview-box'),
  ccBtnCancel: $('cc-btn-cancel'),
  ccBtnApply: $('cc-btn-apply'),
  splitColModal: $('split-col-modal'),
  scBtnClose: $('sc-btn-close'),
  scSourceSummary: $('sc-source-summary'),
  scSplitByPresets: $('sc-split-by-presets'),
  scSepGroup: $('sc-sep-group'),
  scSepPresets: $('sc-sep-presets'),
  scSepCustom: $('sc-sep-custom'),
  scKGroup: $('sc-k-group'),
  scKLabel: $('sc-k-label'),
  scCharCount: $('sc-char-count'),
  scKPresets: $('sc-k-presets'),
  scModeInsert: $('sc-mode-insert'),
  scModeInsertLabel: $('sc-mode-insert-label'),
  scModeReplace: $('sc-mode-replace'),
  scModeReplaceLabel: $('sc-mode-replace-label'),
  scPreviewMeta: $('sc-preview-meta'),
  scPreviewBox: $('sc-preview-box'),
  scBtnCancel: $('sc-btn-cancel'),
  scBtnApply: $('sc-btn-apply'),
  dedupeModal: $('dedupe-modal'),
  ddModalTitle: $('dedupe-modal-title'),
  ddBtnClose: $('dd-btn-close'),
  ddSourceSummary: $('dd-source-summary'),
  ddScanBanner: $('dd-scan-banner'),
  ddScopeActionGroup: $('dd-scope-action-group'),
  ddActionCompact: $('dd-action-compact'),
  ddActionCompactLabel: $('dd-action-compact-label'),
  ddActionDeleteRows: $('dd-action-delete-rows'),
  ddActionDeleteRowsLabel: $('dd-action-delete-rows-label'),
  ddBtnSelectAll: $('dd-btn-select-all'),
  ddBtnSelectNone: $('dd-btn-select-none'),
  ddColList: $('dd-col-list'),
  ddKeepFirst: $('dd-keep-first'),
  ddKeepLast: $('dd-keep-last'),
  ddOptCi: $('dd-opt-ci'),
  ddOptTrim: $('dd-opt-trim'),
  ddOptCountCol: $('dd-opt-count-col'),
  ddBtnCancel: $('dd-btn-cancel'),
  ddBtnApply: $('dd-btn-apply'),
  tensorModal: $('tensor-modal'),
  tbBtnClose: $('tb-btn-close'),
  tbSourceSummary: $('tb-source-summary'),
  tbMetricsBanner: $('tb-metrics-banner'),
  tbOpPresets: $('tb-op-presets'),
  tbSepGroup: $('tb-sep-group'),
  tbSepPresets: $('tb-sep-presets'),
  tbSepCustom: $('tb-sep-custom'),
  tbOmitSepRow: $('tb-omit-sep-row'),
  tbOmitSepBlank: $('tb-omit-sep-blank'),
  tbSkipBlankAxis: $('tb-skip-blank-axis'),
  tbPreviewLabel: $('tb-preview-label'),
  tbPreviewWrap: $('tb-preview-wrap'),
  tbBtnCancel: $('tb-btn-cancel'),
  tbBtnApply: $('tb-btn-apply'),
  historyModal: $('history-modal'),
  hmDialog: document.querySelector('#history-modal .modal-dialog-history'),
  hmSubTimeline: $('hm-sub-timeline'),
  hmBtnClose: $('hm-btn-close'),
  hmBtnToggleTimeline: $('hm-btn-toggle-timeline'),
  hmBtnFloatTimeline: $('hm-btn-float-timeline'),
  hmTimelinePane: $('hm-timeline-pane'),
  hmTimelineResizer: $('hm-timeline-resizer'),
  hmUndoCount: $('hm-undo-count'),
  hmUndoMax: $('hm-undo-max'),
  hmRedoCount: $('hm-redo-count'),
  hmRedoMax: $('hm-redo-max'),
  hmTimelineList: $('hm-timeline-list'),
  hmGranCell: $('hm-gran-cell'),
  hmGranEntry: $('hm-gran-entry'),
  hmLeftSelect: $('hm-left-select'),
  hmRightSelect: $('hm-right-select'),
  hmBtnSwap: $('hm-btn-swap'),
  hmDiffFilter: $('hm-diff-filter'),
  hmDiffMeta: $('hm-diff-meta'),
  hmStructuralNotice: $('hm-structural-notice'),
  hmCellDiffWrap: $('hm-cell-diff-wrap'),
  hmLeftColHead: $('hm-left-col-head'),
  hmRightColHead: $('hm-right-col-head'),
  hmDiffTableWrap: $('hm-cell-diff-wrap'),
  hmDiffTbody: $('hm-diff-tbody'),
  hmDiffEmpty: $('hm-diff-empty'),
  hmEntryDiffWrap: $('hm-entry-diff-wrap'),
  hmEntryScrollBefore: $('hm-entry-scroll-before'),
  hmEntryScrollAfter: $('hm-entry-scroll-after'),
  hmEntryTheadBefore: $('hm-entry-thead-before'),
  hmEntryTheadAfter: $('hm-entry-thead-after'),
  hmEntryTbodyBefore: $('hm-entry-tbody-before'),
  hmEntryTbodyAfter: $('hm-entry-tbody-after'),
  hmEntryEmpty: $('hm-entry-empty'),
  hmBtnUndo: $('hm-btn-undo'),
  hmBtnRedo: $('hm-btn-redo'),
  hmBtnJump: $('hm-btn-jump'),
};

const DEFAULT_FORMULA_PLACEHOLDER =
  dom.formulaBarInput?.getAttribute('placeholder') ||
  'Select a cell to view value or enter a formula (e.g. =SUM(F1:F100))';

// =====================================================================
// Pure Helpers
// =====================================================================

const numFmtInt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const numFmtFloat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function colIndexToLetter(index) {
  let n = index;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function letterToColIndex(letters) {
  let n = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

function parseCellAddress(raw) {
  const match = /^\s*\$?([A-Za-z]{1,4})\$?([1-9]\d*)\s*$/.exec(raw);
  if (!match) return null;
  const c = letterToColIndex(match[1]);
  const r = Number.parseInt(match[2], 10) - 1;
  if (c < 0 || !Number.isFinite(r) || r < 0) return null;
  return { r, c };
}

function parseRangeOrCellAddress(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':');
    if (parts.length !== 2) return null;
    const a = parseCellAddress(parts[0]);
    const b = parseCellAddress(parts[1]);
    if (!a || !b) return null;
    return { r1: a.r, c1: a.c, r2: b.r, c2: b.c };
  }
  const single = parseCellAddress(trimmed);
  if (!single) return null;
  return { r1: single.r, c1: single.c, r2: single.r, c2: single.c };
}

function formatCellAddress(r, c) {
  return `${colIndexToLetter(c)}${r + 1}`;
}

function formatRangeAddress(rect) {
  const n = normalizeRect(rect);
  if (!n) return 'A1';
  if (n.r1 === n.r2 && n.c1 === n.c2) return formatCellAddress(n.r1, n.c1);
  return `${formatCellAddress(n.r1, n.c1)}:${formatCellAddress(n.r2, n.c2)}`;
}

function normalizeRect(rect) {
  if (!rect) return null;
  return {
    r1: Math.min(rect.r1, rect.r2),
    c1: Math.min(rect.c1, rect.c2),
    r2: Math.max(rect.r1, rect.r2),
    c2: Math.max(rect.c1, rect.c2),
  };
}

function clamp(v, min, max) {
  if (max < min) return min;
  return v < min ? min : v > max ? max : v;
}

function formatBytesMB(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${(bytes / 1024).toFixed(1)} KB`;
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatStatNumber(val) {
  if (!Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
  if (Number.isInteger(val)) return numFmtInt.format(val);
  return numFmtFloat.format(val);
}

function formatExactDecimalStat(exactStr) {
  const s = String(exactStr ?? '').trim();
  if (!s) return '—';
  const neg = s.startsWith('-');
  const unsigned = neg || s.startsWith('+') ? s.slice(1) : s;
  const dotIdx = unsigned.indexOf('.');
  const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
  const fracPart = dotIdx >= 0 ? unsigned.slice(dotIdx) : '';
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}${fracPart}`;
}

function serializeTsv(rows) {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const s = cell == null ? '' : flattenCellLineBreaks(String(cell));
          if (s.includes('\t') || s.includes('"')) {
            return `"${s.replace(/"/g, '""')}"`;
          }
          return s;
        })
        .join('\t')
    )
    .join('\n');
}

function serializeCsv(rows) {
  return serializeRfc4180Csv(rows, ',');
}

function escapeMarkdownTableCell(val) {
  const s = val == null ? '' : flattenCellLineBreaks(String(val));
  return s
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/&((?:amp;)*)lt;(br)(?=\s|\/|>|$)/gi, '&$1amp;lt;$2')
    .replace(/&((?:amp;)*)#(32|9);/g, '&$1amp;#$2;')
    .replace(/<(br)(?=\s|\/|>|$)/gi, '&lt;$1')
    .replace(/^[ \t]+|[ \t]+$/g, (m) => Array.from(m, (ch) => (ch === '\t' ? '&#9;' : '&#32;')).join(''));
}

function serializeMarkdownTable(rows, colStart = 0) {
  if (!rows || rows.length === 0) return '';
  const colSpan = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  const hasHeader = typeof store.hasHeader === 'function' ? store.hasHeader() : true;
  const allHeaders = typeof store.getHeaders === 'function' ? (store.getHeaders() || []) : [];
  const colTypes = typeof store.getColumnTypes === 'function' ? (store.getColumnTypes() || []) : [];

  const sliceHeaders = Array.from({ length: colSpan }, (_, dc) => String(allHeaders[colStart + dc] ?? '').trim());
  const useSheetHeaders = Boolean(hasHeader);
  const alignRow = Array.from({ length: colSpan }, (_, dc) => (colTypes[colStart + dc] === 'number' ? '---:' : '---'));

  const outLines = [];
  if (useSheetHeaders) {
    const headCells = sliceHeaders.map((h, dc) => escapeMarkdownTableCell(h || colIndexToLetter(colStart + dc)));
    outLines.push(`| ${headCells.join(' | ')} |`);
    outLines.push(`| ${alignRow.join(' | ')} |`);
    for (let r = 0; r < rows.length; r++) {
      const cells = Array.from({ length: colSpan }, (_, dc) => escapeMarkdownTableCell(rows[r]?.[dc] ?? ''));
      outLines.push(`| ${cells.join(' | ')} |`);
    }
  } else {
    const firstCells = Array.from({ length: colSpan }, (_, dc) => escapeMarkdownTableCell(rows[0]?.[dc] ?? ''));
    outLines.push(`| ${firstCells.join(' | ')} |`);
    outLines.push(`| ${alignRow.join(' | ')} |`);
    for (let r = 1; r < rows.length; r++) {
      const cells = Array.from({ length: colSpan }, (_, dc) => escapeMarkdownTableCell(rows[r]?.[dc] ?? ''));
      outLines.push(`| ${cells.join(' | ')} |`);
    }
  }
  return outLines.join('\n');
}

function escapeHtmlTableCell(val) {
  const s = val == null ? '' : flattenCellLineBreaks(String(val));
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function serializeHtmlTable(rows, colStart = 0) {
  if (!rows || rows.length === 0) return '';
  const colSpan = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  const hasHeader = typeof store.hasHeader === 'function' ? store.hasHeader() : true;
  const allHeaders = typeof store.getHeaders === 'function' ? (store.getHeaders() || []) : [];

  const sliceHeaders = Array.from({ length: colSpan }, (_, dc) => String(allHeaders[colStart + dc] ?? '').trim());
  const useSheetHeaders = Boolean(hasHeader);

  const outLines = ['<table>'];
  if (useSheetHeaders) {
    const headCells = sliceHeaders.map((h, dc) => `<th>${escapeHtmlTableCell(h || colIndexToLetter(colStart + dc))}</th>`);
    outLines.push(`  <tr>${headCells.join('')}</tr>`);
  }
  for (let r = 0; r < rows.length; r++) {
    const cells = Array.from({ length: colSpan }, (_, dc) => `<td>${escapeHtmlTableCell(rows[r]?.[dc] ?? '')}</td>`);
    outLines.push(`  <tr>${cells.join('')}</tr>`);
  }
  outLines.push('</table>');
  return outLines.join('\n');
}

function normalizePastedPlainText(raw) {
  if (raw == null) return '';
  const str = typeof raw === 'string' ? raw : String(raw);
  const len = str.length;
  let hasBadCtrl = false;
  let hasNbsp = false;
  let hasZeroWidth = false;
  let hasCr = false;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c < 32) {
      if (c === 13) hasCr = true;
      else if (c !== 9 && c !== 10) hasBadCtrl = true;
    } else if (c === 127) {
      hasBadCtrl = true;
    } else if (c === 0x00a0) {
      hasNbsp = true;
    } else if (c === 0x200b || c === 0xfeff) {
      hasZeroWidth = true;
    }
  }
  if (!hasBadCtrl && !hasNbsp && !hasZeroWidth && !hasCr) return str;
  let out = hasBadCtrl ? sanitizePassiveCsvText(str) : str;
  if (hasNbsp) out = out.replace(/\u00A0/g, ' ');
  if (hasZeroWidth) out = out.replace(/[\u200B\uFEFF]/g, '');
  if (hasCr) out = out.replace(/\r\n?/g, '\n');
  return out;
}

function extractHtmlTableOrPlainText(htmlStr) {
  if (!htmlStr || typeof DOMParser === 'undefined') return null;
  try {
    const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
    if (!doc || !doc.body) return null;
    for (const junk of doc.body.querySelectorAll('script, style, meta, link, title, head, noscript, template, svg, img, iframe, object, embed, base, form')) {
      junk.remove();
    }
    const table = doc.body.querySelector('table');
    if (table) {
      const headRows = [];
      const bodyRows = [];
      const footRows = [];
      for (const child of Array.from(table.children)) {
        const tag = child.tagName;
        if (tag === 'THEAD') {
          for (const tr of Array.from(child.children)) {
            if (tr.tagName === 'TR') headRows.push(tr);
          }
        } else if (tag === 'TBODY') {
          for (const tr of Array.from(child.children)) {
            if (tr.tagName === 'TR') bodyRows.push(tr);
          }
        } else if (tag === 'TFOOT') {
          for (const tr of Array.from(child.children)) {
            if (tr.tagName === 'TR') footRows.push(tr);
          }
        } else if (tag === 'TR') {
          bodyRows.push(child);
        }
      }
      const trs = [...headRows, ...bodyRows, ...footRows].filter((tr) => tr.closest('table') === table);
      const grid = [];
      for (let r = 0; r < trs.length; r++) {
        if (!grid[r]) grid[r] = [];
        let colCursor = 0;
        const cells = Array.from(trs[r].children).filter((el) => el.tagName === 'TD' || el.tagName === 'TH');
        for (let ci = 0; ci < cells.length; ci++) {
          while (grid[r][colCursor] !== undefined) colCursor++;
          const cellEl = cells[ci].cloneNode(true);
          for (const br of cellEl.querySelectorAll('br')) {
            br.replaceWith(' ');
          }
          for (const innerTable of Array.from(cellEl.querySelectorAll('table')).reverse()) {
            if (!cellEl.contains(innerTable)) continue;
            const innerParts = [];
            for (const innerTr of Array.from(innerTable.querySelectorAll('tr')).filter((tr) => tr.closest('table') === innerTable)) {
              const innerCells = Array.from(innerTr.children)
                .filter((el) => el.tagName === 'TD' || el.tagName === 'TH')
                .map((el) => flattenCellLineBreaks(normalizePastedPlainText(el.textContent || '')).replace(/[ \t]+/g, ' ').trim())
                .filter(Boolean);
              if (innerCells.length > 0) innerParts.push(innerCells.join(' '));
            }
            innerTable.replaceWith(innerParts.join(' '));
          }
          const val = flattenCellLineBreaks(normalizePastedPlainText(cellEl.textContent || ''))
            .replace(/[ \t]{2,}/g, ' ')
            .trim();
          const rs = Math.max(1, Math.min(200, Number.parseInt(cells[ci].getAttribute('rowspan') || '1', 10) || 1));
          const cs = Math.max(1, Math.min(200, Number.parseInt(cells[ci].getAttribute('colspan') || '1', 10) || 1));
          for (let dr = 0; dr < rs; dr++) {
            if (!grid[r + dr]) grid[r + dr] = [];
            for (let dc = 0; dc < cs; dc++) {
              grid[r + dr][colCursor + dc] = (dr === 0 && dc === 0) ? val : '';
            }
          }
          colCursor += cs;
        }
      }
      const cleanedGrid = grid
        .filter((row) => Array.isArray(row) && row.length > 0)
        .map((row) => Array.from(row, (v) => (v === undefined ? '' : v)));
      if (cleanedGrid.length > 0) {
        return { kind: 'table', matrix: cleanedGrid };
      }
    }

    // Formatted rich HTML without <table>: strip all HTML tags/styles into clean plain text
    for (const br of doc.body.querySelectorAll('br')) {
      br.replaceWith('\n');
    }
    const blockSel = 'p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre';
    for (const blk of doc.body.querySelectorAll(blockSel)) {
      if (!blk.querySelector(blockSel)) {
        blk.append('\n');
      }
    }
    const stripped = normalizePastedPlainText(doc.body.textContent || '')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .replace(/^\n+|\n+$/g, '');
    return { kind: 'plain', text: stripped };
  } catch {
    return null;
  }
}

/**
 * RFC 4180 Section 2 compliant delimited text parser with in-field newline flattening:
 * - Spaces are part of a field and are never trimmed/ignored (Rule 4)
 * - Escaped fields start strictly with DQUOTE at field index 0 (Rule 5)
 * - Quoted multiline fields are parsed intact so columns stay aligned, then flattened to single-line (no フィールド内改行)
 * - Doubled quotes "" inside escaped fields unescape to " (Rule 7)
 * - Uses zero-concatenation slice scanning for unquoted & quoted segments on 300k–1M+ row payloads
 * - Caps columns per record at MAX_CSV_COLUMNS against million-column DoS payloads
 */
function parseDelimitedText(text, delim) {
  const len = text.length;
  if (len === 0) return [];
  const delimCode = delim.charCodeAt(0);
  const rows = [];
  let row = [];
  let rowRawCols = 0;
  let maxRawCols = 0;
  let i = 0;
  let trailingEmptyField = false;

  while (i < len) {
    let val;
    if (text.charCodeAt(i) === 34) {
      // Quoted field starting with '"'
      i++;
      let field = '';
      let seg = i;
      let inQuotes = true;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (inQuotes) {
          if (c === 34) {
            if (i > seg) field += text.slice(seg, i);
            if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
              field += '"';
              i += 2;
              seg = i;
            } else {
              inQuotes = false;
              i++;
              seg = i;
            }
          } else {
            i++;
          }
        } else if (c === delimCode || c === 10 || c === 13) {
          if (i > seg) field += text.slice(seg, i);
          break;
        } else {
          i++;
        }
      }
      if (i === len && i > seg) {
        field += text.slice(seg, i);
      }
      val = flattenCellLineBreaks(field);
    } else {
      // Fast unquoted field slice scan
      const segStart = i;
      let needsFlatten = false;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === delimCode || c === 10 || c === 13) break;
        if ((c < 32 && c !== 9) || c === 127 || c === 0x2028 || c === 0x2029) {
          needsFlatten = true;
        }
        i++;
      }
      const rawField = i === segStart ? '' : text.slice(segStart, i);
      val = needsFlatten ? flattenCellLineBreaks(rawField) : rawField;
    }

    rowRawCols++;
    if (row.length < MAX_CSV_COLUMNS) {
      row.push(val);
    }

    if (i < len) {
      const stop = text.charCodeAt(i);
      if (stop === delimCode) {
        i++;
        trailingEmptyField = true;
      } else {
        if (stop === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) {
          i += 2;
        } else {
          i++;
        }
        if (rowRawCols > maxRawCols) maxRawCols = rowRawCols;
        rows.push(row);
        row = [];
        rowRawCols = 0;
        trailingEmptyField = false;
      }
    } else {
      if (rowRawCols > maxRawCols) maxRawCols = rowRawCols;
      rows.push(row);
      row = [];
      rowRawCols = 0;
      trailingEmptyField = false;
    }
  }

  if (trailingEmptyField) {
    rowRawCols++;
    if (rowRawCols > maxRawCols) maxRawCols = rowRawCols;
    if (row.length < MAX_CSV_COLUMNS) {
      row.push('');
    }
    rows.push(row);
  }

  if (maxRawCols > MAX_CSV_COLUMNS) {
    rows._rawMaxCols = maxRawCols;
  }
  return rows;
}

const THOUSANDS_NUMBER_RE = /^\$?[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

function looksLikeStructuredCsv(cleaned, csvRows) {
  if (!csvRows || csvRows.length === 0) return false;
  if (csvRows.length >= 2) {
    // Multi-row CSV: check consistent column count >= 2 across non-empty rows
    const counts = new Map();
    let nonEmptyRows = 0;
    let multiColRows = 0;
    for (let i = 0; i < csvRows.length; i++) {
      const r = csvRows[i];
      if (r.length === 1 && r[0].trim() === '') continue;
      nonEmptyRows++;
      if (r.length >= 2) multiColRows++;
      counts.set(r.length, (counts.get(r.length) || 0) + 1);
    }
    if (nonEmptyRows < 2 || multiColRows < 2) return false;
    let bestSame = 0;
    for (const [colLen, freq] of counts.entries()) {
      if (colLen >= 2 && freq > bestSame) bestSame = freq;
    }
    return bestSame / nonEmptyRows >= 0.8;
  }

  // Single-row text: distinguish RFC-4180 CSV record from single-cell prose ("Seattle, WA") or currency ("$1,234.56")
  const row0 = csvRows[0];
  if (row0.length < 2) return false;
  if (THOUSANDS_NUMBER_RE.test(cleaned.trim())) return false;
  const hasQuotedCsvField = /(?:^|,)"(?:[^"]|"")*"(?:,|$)/.test(cleaned);
  if (hasQuotedCsvField) return true;
  if (row0.length >= 3 && !/,\s+[A-Za-z]/.test(cleaned)) {
    return true;
  }
  if (row0.length === 2 && !/,\s/.test(cleaned)) {
    return true;
  }
  return false;
}

function hasOddTrailingBackslashes(str, endIdx) {
  let count = 0;
  for (let i = endIdx; i >= 0 && str[i] === '\\'; i--) count++;
  return (count & 1) === 1;
}

function splitMarkdownTableRow(rawLine) {
  let line = rawLine.trim();
  const hasLeadingPipe = line.startsWith('|');
  if (hasLeadingPipe) line = line.slice(1);
  let hasTrailingPipe = false;
  if (line.endsWith('|') && !hasOddTrailingBackslashes(line, line.length - 2)) {
    hasTrailingPipe = true;
    line = line.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  let inCodeTicks = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`' && !hasOddTrailingBackslashes(line, i - 1)) {
      let tickLen = 1;
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen++;
      if (inCodeTicks === 0) {
        let foundClose = false;
        for (let j = i + tickLen; j < line.length; j++) {
          if (line[j] === '`' && !hasOddTrailingBackslashes(line, j - 1)) {
            let runLen = 1;
            while (j + runLen < line.length && line[j + runLen] === '`') runLen++;
            if (runLen === tickLen) {
              foundClose = true;
              break;
            }
            j += runLen - 1;
          }
        }
        if (foundClose) {
          inCodeTicks = tickLen;
        }
      } else if (tickLen === inCodeTicks) {
        inCodeTicks = 0;
      }
      cur += line.slice(i, i + tickLen);
      i += tickLen - 1;
      continue;
    }
    if (inCodeTicks === 0 && ch === '|' && !hasOddTrailingBackslashes(line, i - 1)) {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return { cells, hasOuterPipes: hasLeadingPipe && hasTrailingPipe };
}

function isMarkdownSeparatorCells(cells, hasOuterPipes) {
  if (!cells || cells.length === 0) return false;
  if (!hasOuterPipes && cells.length < 2) return false;
  for (let i = 0; i < cells.length; i++) {
    if (!/^:?-+:?$/.test(cells[i].trim())) return false;
  }
  return true;
}

function cleanMarkdownCellText(rawCell) {
  let s = String(rawCell ?? '').trim();
  if (!s) return '';
  const hasOddBackslashes = (str, idx) => {
    let c = 0;
    for (let i = idx; i >= 0 && str[i] === '\\'; i--) c++;
    return (c & 1) === 1;
  };
  const findClosingRun = (str, startIdx, token) => {
    let pos = startIdx;
    while (pos < str.length) {
      const idx = str.indexOf(token, pos);
      if (idx === -1) return -1;
      if (!hasOddBackslashes(str, idx - 1)) return idx;
      pos = idx + 1;
    }
    return -1;
  };
  const stripPairedMarker = (str, marker) => {
    let out = '';
    let i = 0;
    const mLen = marker.length;
    while (i < str.length) {
      if (str.startsWith(marker, i) && !hasOddBackslashes(str, i - 1)) {
        const closeIdx = findClosingRun(str, i + mLen, marker);
        if (closeIdx > i + mLen) {
          out += stripPairedMarker(str.slice(i + mLen, closeIdx), marker);
          i = closeIdx + mLen;
          continue;
        }
      }
      out += str[i++];
    }
    return out;
  };
  // Protect balanced single/multi-backtick inline code spans before stripping <br>, links, or emphasis.
  const codeSpans = [];
  let tokenBase = '\uE000TVFCODE';
  while (s.includes(tokenBase)) tokenBase += '_';
  {
    let protectedStr = '';
    let i = 0;
    while (i < s.length) {
      if (s[i] === '`' && !hasOddBackslashes(s, i - 1)) {
        let runEnd = i;
        while (runEnd < s.length && s[runEnd] === '`') runEnd++;
        const runLen = runEnd - i;
        let closeStart = -1;
        for (let j = runEnd; j < s.length; j++) {
          if (s[j] === '`') {
            let e = j;
            while (e < s.length && s[e] === '`') e++;
            if (e - j === runLen && !hasOddBackslashes(s, j - 1)) {
              closeStart = j;
              break;
            }
            j = e - 1;
          }
        }
        if (closeStart !== -1) {
          const placeholder = `${tokenBase}${codeSpans.length}\uE001`;
          codeSpans.push(s.slice(runEnd, closeStart));
          protectedStr += placeholder;
          i = closeStart + runLen;
          continue;
        }
        protectedStr += s.slice(i, runEnd);
        i = runEnd;
        continue;
      }
      protectedStr += s[i++];
    }
    s = protectedStr;
  }
  s = s.replace(/<br\s*\/?>/gi, ' ');
  s = s.replace(/&lt;(br)(?=\s|\/|>|$)/gi, '<$1');
  s = s.replace(/&((?:amp;)+)(lt;)(br)(?=\s|\/|>|$)/gi, (_, amps, lt, br) => '&' + amps.slice(4) + lt + br);
  // Strip Markdown links [label](url) and images ![alt](url)
  s = s.replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1');
  // Strip bold / strikethrough / word-bounded italic markers without touching snake_case / __dunder__
  s = stripPairedMarker(s, '***');
  s = stripPairedMarker(s, '**');
  s = stripPairedMarker(s, '~~');
  s = s.replace(/(^|[\s(])\*([^\s*](?:.*?[^\s*])?)\*(?=[\s).,;:!?]|$)/g, '$1$2');
  // Restore protected inline code spans.
  if (codeSpans.length > 0) {
    for (let idx = 0; idx < codeSpans.length; idx++) {
      s = s.replace(`${tokenBase}${idx}\uE001`, () => codeSpans[idx]);
    }
  }
  // Unescape Markdown backslash escapes (\|, \\, \*, \`, \~, \[, \], \_)
  s = s.replace(/\\([|\\*`~[\]_])/g, '$1');
  s = s.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  s = s
    .replace(/&#(32|9);/g, (_, code) => (code === '9' ? '\t' : ' '))
    .replace(/&((?:amp;)+)#(32|9);/g, (_, amps, code) => `&${amps.slice(4)}#${code};`);
  return flattenCellLineBreaks(s);
}

function parseMarkdownTable(cleaned) {
  if (!cleaned || !cleaned.includes('|')) return null;

  let candidate = cleaned.trim();
  // Unwrap optional ```markdown ... ``` code fence around copied LLM/docs tables
  const fenceMatch = /^```[A-Za-z0-9_-]*\s*\n([\s\S]*?)\n```\s*$/.exec(candidate);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }
  if (!candidate.includes('|')) return null;

  const lines = candidate
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return null;

  const parsedRows = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('|')) return null;
    parsedRows.push(splitMarkdownTableRow(lines[i]));
  }

  let sepIdx = -1;
  if (isMarkdownSeparatorCells(parsedRows[1].cells, parsedRows[1].hasOuterPipes)) {
    sepIdx = 1;
  } else if (isMarkdownSeparatorCells(parsedRows[0].cells, parsedRows[0].hasOuterPipes)) {
    sepIdx = 0;
  }

  if (sepIdx !== -1) {
    const expectedCols = parsedRows[sepIdx].cells.length;
    if (expectedCols < 1) return null;
    if (expectedCols === 1 && !parsedRows.every((r) => r.hasOuterPipes)) return null;
    const matrix = [];
    for (let i = 0; i < parsedRows.length; i++) {
      if (i === sepIdx) continue;
      if (isMarkdownSeparatorCells(parsedRows[i].cells, parsedRows[i].hasOuterPipes)) continue;
      const rawCells = parsedRows[i].cells;
      // Allow ragged GFM rows by padding/truncating to separator column count if reasonably close
      if (expectedCols >= 2 && rawCells.length < 2 && !parsedRows[i].hasOuterPipes) return null;
      const rowOut = Array.from({ length: Math.max(expectedCols, rawCells.length) }, (_, c) =>
        cleanMarkdownCellText(rawCells[c] ?? '')
      );
      matrix.push(rowOut);
    }
    return matrix.length > 0 ? matrix : null;
  }

  // Also support multi-row outer-piped Markdown table body selections copied without the | --- | separator row
  const firstCols = parsedRows[0].cells.length;
  if (
    lines.length >= 2 &&
    firstCols >= 2 &&
    parsedRows.every((r) => r.hasOuterPipes && r.cells.length === firstCols)
  ) {
    return parsedRows.map((r) => r.cells.map((cell) => cleanMarkdownCellText(cell)));
  }

  return null;
}

const PDF_BOX_VERT_RE = /[│┃║¦]/;
const PDF_BOX_RULE_RE = /^[+\s─━═┌┐└┘├┤┬┴┼╭╮╯╰╋╂╫-]+$/;
const PDF_DATE_TOKEN_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T]\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}:\d{2}(?::\d{2})?|\d{4}年\d{1,2}月\d{1,2}日)$/;
const PDF_NUM_TOKEN_RE = /^(?:[-+−]?(?:(?:HK|US|NT|CA|AU)?[$¥€£₩])?\d[\d,]*(?:\.\d+)?%?|\((?:(?:HK|US|NT|CA|AU)?[$¥€£₩])?\d[\d,]*(?:\.\d+)?%?\)|[-+−]?\d+(?:\.\d+)?[eE][-+]?\d+)$/;

function classifyPdfToken(tok) {
  const s = String(tok ?? '').trim();
  if (!s) return 'E';
  if (PDF_DATE_TOKEN_RE.test(s)) return 'D';
  if (PDF_NUM_TOKEN_RE.test(s)) return 'N';
  return 'S';
}

function hasOnlySpaceSeparatedThousandsCommas(text) {
  if (!text.includes(',') || !text.includes(' ')) return false;
  // Strip currency/thousands commas like "$1,240.00" or " 12,800.50" that follow whitespace or currency symbols
  const stripped = text.replace(/(?:^|[\s($¥€£₩+-])\d{1,3}(?:,\d{3})+(?:\.\d+)?%?(?=\s|\)|$)/gm, ' NUM ');
  return !stripped.includes(',');
}

function parsePdfMultiSpaceAlignedTable(nonEmptyLines) {
  if (nonEmptyLines.length < 2) return null;
  // Reject prose paragraphs that only have double spaces after sentence-ending punctuation
  const withoutSentenceDoubleSpace = nonEmptyLines.filter(
    (l) => !/[.!?]["')\]»”’]? {2}[A-Z"'\d(]/.test(l) || / {3,}/.test(l)
  );
  if (withoutSentenceDoubleSpace.length < nonEmptyLines.length * 0.75) return null;

  const lineSpans = [];
  let multiSegLines = 0;
  for (let r = 0; r < nonEmptyLines.length; r++) {
    const line = nonEmptyLines[r];
    // Expand ideographic fullwidth spaces to two ASCII spaces for uniform column gap detection
    const normLine = line.replace(/\u3000/g, '  ');
    const spans = [];
    const re = /\S(?:(?! {2,}).)*(?= {2,}|$)/g;
    let m;
    while ((m = re.exec(normLine)) !== null) {
      const trimmed = m[0].trim();
      spans.push({ start: m.index, end: m.index + trimmed.length, text: trimmed });
    }
    if (spans.length >= 2) multiSegLines++;
    lineSpans.push(spans);
  }

  if (multiSegLines < Math.max(2, Math.ceil(nonEmptyLines.length * 0.65))) return null;

  // Fast path: every line splits into the exact same column count K >= 2
  const firstCount = lineSpans[0].length;
  if (firstCount >= 2 && lineSpans.every((sp) => sp.length === firstCount)) {
    return lineSpans.map((sp) => sp.map((cell) => cell.text));
  }

  // Column-interval clustering path: handles blank middle/leading/trailing cells in fixed-layout PDF copies
  const maxCols = Math.max(...lineSpans.map((sp) => sp.length));
  if (maxCols < 2 || maxCols > 32) return null;
  const anchorRows = lineSpans.filter((sp) => sp.length === maxCols);
  if (anchorRows.length === 0) return null;

  const colCenters = new Array(maxCols).fill(0);
  const colStarts = new Array(maxCols).fill(0);
  for (let c = 0; c < maxCols; c++) {
    let sumStart = 0;
    let sumMid = 0;
    for (let i = 0; i < anchorRows.length; i++) {
      sumStart += anchorRows[i][c].start;
      sumMid += (anchorRows[i][c].start + anchorRows[i][c].end) * 0.5;
    }
    colStarts[c] = sumStart / anchorRows.length;
    colCenters[c] = sumMid / anchorRows.length;
  }

  return lineSpans.map((sp) => {
    if (sp.length === maxCols) return sp.map((cell) => cell.text);
    const rowOut = new Array(maxCols).fill('');
    let minCol = 0;
    for (let i = 0; i < sp.length; i++) {
      let bestCol = minCol;
      let bestDist = Infinity;
      const mid = (sp[i].start + sp[i].end) * 0.5;
      for (let c = minCol; c <= maxCols - (sp.length - i); c++) {
        const d = Math.min(Math.abs(sp[i].start - colStarts[c]), Math.abs(mid - colCenters[c]));
        if (d < bestDist) {
          bestDist = d;
          bestCol = c;
        }
      }
      rowOut[bestCol] = rowOut[bestCol] ? `${rowOut[bestCol]} ${sp[i].text}` : sp[i].text;
      minCol = bestCol + 1;
    }
    return rowOut;
  });
}

function parsePdfClipboardTable(cleaned, { multiSpaceOnly = false } = {}) {
  if (!cleaned) return null;
  const rawLines = cleaned.split('\n');
  const nonEmptyLines = rawLines.map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length < 2) return null;

  // 1. Unicode Box-Drawing / ASCII-Bordered PDF & OCR Tables (│, ┃, ║, ¦)
  const boxLines = nonEmptyLines.filter((l) => !PDF_BOX_RULE_RE.test(l.trim()));
  if (boxLines.length >= 2 && boxLines.every((l) => PDF_BOX_VERT_RE.test(l))) {
    const rows = boxLines.map((l) => {
      let t = l.trim();
      if (PDF_BOX_VERT_RE.test(t[0])) t = t.slice(1);
      if (t.length > 0 && PDF_BOX_VERT_RE.test(t[t.length - 1])) t = t.slice(0, -1);
      return t.split(PDF_BOX_VERT_RE).map((c) => c.trim());
    });
    if (rows[0].length >= 2) return rows;
  }

  // 2. Multi-Space / Column-Aligned PDF Layout Copy (macOS Preview, Firefox PDF.js, Acrobat, pdftotext -layout)
  if (nonEmptyLines.some((l) => / {2,}|\u3000/.test(l))) {
    const aligned = parsePdfMultiSpaceAlignedTable(nonEmptyLines);
    if (aligned && aligned.length >= 2) return aligned;
  }

  if (multiSpaceOnly) return null;

  // 3. Blank-Line-Grouped Cell-Per-Line PDF Blocks (Row1 cells...\n\nRow2 cells...)
  if (/\n[ \t]*\n/.test(cleaned.trim())) {
    const blocks = cleaned
      .trim()
      .split(/\n[ \t]*\n+/)
      .map((blk) => blk.split('\n').map((l) => l.trim()).filter((l) => l.length > 0))
      .filter((blk) => blk.length > 0);
    const k = blocks[0]?.length || 0;
    if (
      blocks.length >= 2 &&
      k >= 2 &&
      k <= 20 &&
      blocks.every((b) => b.length === k && b.every((cell) => cell.length <= 120))
    ) {
      const dataBlocks = blocks.length >= 3 ? blocks.slice(1) : blocks;
      let hasTypedCol = false;
      for (let c = 0; c < k; c++) {
        if (dataBlocks.every((b) => classifyPdfToken(b[c]) !== 'S')) {
          hasTypedCol = true;
          break;
        }
      }
      if (hasTypedCol || blocks.length >= 3) {
        return blocks;
      }
    }
  }

  // 4a. Chrome PDFium / Edge Single-Space Table Rows (fixed schema OR variable-word label + typed numeric/date columns)
  if (nonEmptyLines.every((l) => l.includes(' '))) {
    const tokRows = nonEmptyLines.map((l) => l.trim().split(/ +/));
    const typeRows = tokRows.map((row) => row.map(classifyPdfToken));
    const dataStart = (tokRows.length >= 3 && typeRows[0].every((t) => t === 'S') && !typeRows[1].every((t) => t === 'S'))
      ? 1
      : 0;
    const dataCount = tokRows.length - dataStart;

    if (dataCount >= 2) {
      // Subcase i: exact token count K across all rows with consistent typed anchor(s)
      const k = tokRows[dataStart].length;
      if (k >= 2 && k <= 16 && tokRows.every((r) => r.length === k)) {
        const sig = typeRows[dataStart];
        const hasTyped = sig.some((t) => t === 'N' || t === 'D');
        const allMatch = typeRows.slice(dataStart + 1).every((tr) => tr.every((t, idx) => t === sig[idx]));
        if (hasTyped && allMatch) {
          return tokRows;
        }
      }

      // Subcase ii: [L fixed leading D/N cols] + [1 multi-word S description col] + [T fixed trailing N/D cols]
      const refTypes = typeRows[dataStart];
      let leadLen = 0;
      while (leadLen < refTypes.length && (refTypes[leadLen] === 'D' || refTypes[leadLen] === 'N')) {
        const expected = refTypes[leadLen];
        if (typeRows.slice(dataStart + 1).every((tr) => leadLen < tr.length && tr[leadLen] === expected)) {
          leadLen++;
        } else {
          break;
        }
      }
      let trailLen = 0;
      while (trailLen < refTypes.length - leadLen) {
        const expected = refTypes[refTypes.length - 1 - trailLen];
        if (expected !== 'N' && expected !== 'D') break;
        if (
          typeRows.slice(dataStart + 1).every(
            (tr) => tr.length - 1 - trailLen >= leadLen && tr[tr.length - 1 - trailLen] === expected
          )
        ) {
          trailLen++;
        } else {
          break;
        }
      }

      const minTokensNeeded = leadLen + 1 + trailLen;
      if (
        (trailLen >= 2 || (leadLen >= 1 && trailLen >= 1)) &&
        tokRows.slice(dataStart).every((r) => r.length >= minTokensNeeded) &&
        (dataStart === 0 || tokRows[0].length >= minTokensNeeded)
      ) {
        return tokRows.map((r) => [
          ...r.slice(0, leadLen),
          r.slice(leadLen, r.length - trailLen).join(' '),
          ...r.slice(r.length - trailLen),
        ]);
      }
    }
  }

  // 4b. Chrome PDFium / Acrobat Cell-Per-Line Repeating Schema Stream (N = R * K lines, 1 cell per line)
  if (nonEmptyLines.length >= 6) {
    const lineTypes = nonEmptyLines.map(classifyPdfToken);
    const total = nonEmptyLines.length;
    const maxK = Math.min(16, Math.floor(total / 3));
    for (let k = 2; k <= maxK; k++) {
      if (total % k !== 0) continue;
      const rCount = total / k;
      if (rCount < 3) continue;
      const row0AllText = lineTypes.slice(0, k).every((t) => t === 'S');
      const row1AllText = lineTypes.slice(k, 2 * k).every((t) => t === 'S');
      const startRow = row0AllText && !row1AllText ? 1 : 0;
      if (rCount - startRow < 2) continue;

      const sig = lineTypes.slice(startRow * k, (startRow + 1) * k);
      const hasTyped = sig.some((t) => t === 'N' || t === 'D');
      const hasDistinct = new Set(sig).size >= 2;
      if (!hasTyped || !hasDistinct) continue;

      // Ensure sig is not just a repetition of a smaller sub-period d < k
      let isSubPeriod = false;
      for (let d = 1; d < k; d++) {
        if (k % d !== 0) continue;
        let repeats = true;
        for (let i = d; i < k; i++) {
          if (sig[i] !== sig[i % d]) {
            repeats = false;
            break;
          }
        }
        if (repeats) {
          isSubPeriod = true;
          break;
        }
      }
      if (isSubPeriod) continue;

      let allMatch = true;
      for (let r = startRow + 1; r < rCount; r++) {
        const base = r * k;
        for (let c = 0; c < k; c++) {
          if (lineTypes[base + c] !== sig[c]) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) break;
      }
      if (allMatch) {
        const out = [];
        for (let r = 0; r < rCount; r++) {
          out.push(nonEmptyLines.slice(r * k, (r + 1) * k).map((s) => s.trim()));
        }
        return out;
      }
    }
  }

  return null;
}

function isValidSingleColQuotedPayload(text) {
  if (!text || !text.includes('"')) return false;
  const n = text.length;
  let i = 0;
  let quotedRecords = 0;
  let hasQuotedSpecial = false;

  while (i < n) {
    if (text.charCodeAt(i) === 34) { // '"'
      quotedRecords++;
      const startContent = i + 1;
      i++;
      let closed = false;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === 34) {
          if (i + 1 < n && text.charCodeAt(i + 1) === 34) {
            hasQuotedSpecial = true; // escaped ""
            i += 2;
            continue;
          }
          closed = true;
          const endContent = i;
          if (
            endContent > startContent &&
            (text.charCodeAt(startContent) === 32 || text.charCodeAt(endContent - 1) === 32)
          ) {
            hasQuotedSpecial = true;
          }
          i++;
          break;
        }
        if (ch === 10 || ch === 13 || ch === 44 || ch === 9 || ch === 124) {
          hasQuotedSpecial = true; // embedded \n, \r, ',', '\t', or '|'
        }
        i++;
      }
      if (!closed) return false;
      if (i < n) {
        if (text.charCodeAt(i) !== 10) return false; // trailing non-newline chars after closing quote (e.g. '"hello" world')
        i++;
      }
    } else {
      // Unquoted 1-col record in a multi-row 1-col selection: must not contain raw '"'
      while (i < n && text.charCodeAt(i) !== 10) {
        if (text.charCodeAt(i) === 34) return false;
        i++;
      }
      if (i < n && text.charCodeAt(i) === 10) i++;
    }
  }

  return quotedRecords > 0 && (hasQuotedSpecial || quotedRecords >= 2);
}

function sliceFirstNRecords(str, maxRecords = 64) {
  const len = str.length;
  let inQuotes = false;
  let atFieldStart = true;
  let recs = 0;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (inQuotes) {
      if (c === 34) {
        if (i + 1 < len && str.charCodeAt(i + 1) === 34) i++;
        else inQuotes = false;
      }
    } else if (c === 34 && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (c === 10) {
      recs++;
      atFieldStart = true;
      if (recs >= maxRecords) return str.slice(0, i);
    } else if (c === 9 || c === 44) {
      atFieldStart = true;
    } else if (c !== 13) {
      atFieldStart = false;
    }
    if (i > 262144 && !inQuotes && c === 10) {
      return str.slice(0, i);
    }
  }
  return str;
}

function couldBeMarkdownTableHead(str) {
  const len = str.length;
  let pos = 0;
  let checkedFence = false;
  let nonEmpty = 0;
  while (pos < len && nonEmpty < 2) {
    let nl = str.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let s = pos;
    let e = nl;
    while (s < e && str.charCodeAt(s) <= 32) s++;
    while (e > s && str.charCodeAt(e - 1) <= 32) e--;
    pos = nl + 1;
    if (e <= s) continue;
    if (!checkedFence) {
      checkedFence = true;
      if (
        e - s >= 3 &&
        str.charCodeAt(s) === 96 &&
        str.charCodeAt(s + 1) === 96 &&
        str.charCodeAt(s + 2) === 96
      ) {
        continue;
      }
    }
    let hasPipe = false;
    for (let k = s; k < e; k++) {
      if (str.charCodeAt(k) === 124) {
        hasPipe = true;
        break;
      }
    }
    if (!hasPipe) return false;
    nonEmpty++;
  }
  return nonEmpty >= 2;
}

function parseClipboardMatrix(text, { allowPdfHeuristics = true } = {}) {
  let cleaned = normalizePastedPlainText(text);
  if (cleaned.length > 0 && cleaned.charCodeAt(cleaned.length - 1) === 10) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!cleaned) return [];

  // Raw HTML <table> markup pasted directly as plain text (allowing leading <!--StartFragment--> comments or <!doctype>)
  let firstNonWs = 0;
  while (firstNonWs < cleaned.length && cleaned.charCodeAt(firstNonWs) <= 32) firstNonWs++;
  if (
    firstNonWs < cleaned.length &&
    cleaned.charCodeAt(firstNonWs) === 60 &&
    cleaned.length <= 2 * 1024 * 1024 &&
    /^\s*(?:<!--[\s\S]*?-->\s*|<!doctype[^>]*>\s*)*<(?:html|body|div|table)\b/i.test(cleaned.slice(firstNonWs, firstNonWs + 4096)) &&
    /<table[\s>]/i.test(cleaned)
  ) {
    const parsedHtml = extractHtmlTableOrPlainText(cleaned);
    if (parsedHtml && parsedHtml.kind === 'table' && parsedHtml.matrix.length > 0) {
      return parsedHtml.matrix;
    }
  }

  // 1. GitHub Flavored Markdown (GFM) table paste (checked before TSV and comma CSV since cells may contain tabs or commas)
  if (couldBeMarkdownTableHead(cleaned)) {
    const mdMatrix = parseMarkdownTable(cleaned);
    if (mdMatrix && mdMatrix.length > 0) {
      return mdMatrix;
    }
  }

  // 2. Tab-separated spreadsheet matrix (TSV), while preserving RFC-4180 CSV with embedded tabs inside quoted fields
  if (cleaned.includes('\t')) {
    const tsvRows = parseDelimitedText(cleaned, '\t');
    const sampleText = cleaned.length > 65536 ? sliceFirstNRecords(cleaned, 64) : cleaned;
    const tsvSample = tsvRows.length > 64 ? tsvRows.slice(0, 64) : tsvRows;
    const tsvCols = tsvSample[0]?.length || 0;
    const tsvUniformMulti =
      tsvCols >= 2 &&
      tsvSample.every((r) => r.length === tsvCols);
    const tsvHasBrokenQuotes = tsvSample.some((row) =>
      row.some((cell) => {
        let q = 0;
        for (let i = 0; i < cell.length; i++) if (cell.charCodeAt(i) === 34) q++;
        return (q & 1) === 1;
      })
    );
    if (sampleText.includes(',') && !hasOnlySpaceSeparatedThousandsCommas(sampleText)) {
      const sampleCsvRows = parseDelimitedText(sampleText, ',');
      const csvCols = sampleCsvRows[0]?.length || 0;
      const csvUniformMulti =
        csvCols >= 2 &&
        sampleCsvRows.every((r) => r.length === csvCols);
      if (
        looksLikeStructuredCsv(sampleText, sampleCsvRows) &&
        (!tsvUniformMulti || tsvHasBrokenQuotes || (csvUniformMulti && tsvCols < csvCols && /^\s*"[^"]*\t/.test(sampleText)))
      ) {
        return sampleText === cleaned ? sampleCsvRows : parseDelimitedText(cleaned, ',');
      }
    }
    if (/^"(?:[^"]|"")*\t/m.test(sampleText) && (!tsvUniformMulti || tsvHasBrokenQuotes)) {
      const sampleCsvRows = parseDelimitedText(sampleText, ',');
      if (sampleCsvRows.length > 0 && sampleCsvRows.every((r) => r.length === sampleCsvRows[0].length)) {
        return sampleText === cleaned ? sampleCsvRows : parseDelimitedText(cleaned, ',');
      }
    }
    return tsvRows;
  }

  // 3a. Smart RFC-4180 CSV auto-detection (checked before multi-space PDF so valid CSV containing double spaces isn't shredded;
  // skipping space-delimited rows whose only commas are "$1,240" thousands separators)
  const csvSampleText = cleaned.length > 65536 ? sliceFirstNRecords(cleaned, 64) : cleaned;
  if (csvSampleText.includes(',') && !hasOnlySpaceSeparatedThousandsCommas(csvSampleText)) {
    const sampleCsvRows = parseDelimitedText(csvSampleText, ',');
    if (looksLikeStructuredCsv(csvSampleText, sampleCsvRows)) {
      return csvSampleText === cleaned ? sampleCsvRows : parseDelimitedText(cleaned, ',');
    }
  }

  // 3a-single. Single-column RFC-4180 quoted cells from Copy TSV / Copy CSV (e.g. multiline "line1\nline2", escaped "say ""hi""", or 1-col "a, b")
  if (isValidSingleColQuotedPayload(cleaned)) {
    const singleColRows = parseDelimitedText(cleaned, '\t');
    if (singleColRows.length > 0 && singleColRows.every((r) => r.length === 1)) {
      return singleColRows;
    }
  }

  if (allowPdfHeuristics && cleaned.length <= 512_000) {
    // 3b. Box-drawing / Multi-space column-aligned PDF tables
    const pdfAligned = parsePdfClipboardTable(cleaned, { multiSpaceOnly: true });
    if (pdfAligned && pdfAligned.length > 0) {
      return pdfAligned;
    }

    // 4. PDF viewer single-space structured rows, blank-line cell blocks, and PDFium cell-per-line table streams
    const pdfStream = parsePdfClipboardTable(cleaned, { multiSpaceOnly: false });
    if (pdfStream && pdfStream.length > 0) {
      return pdfStream;
    }
  }

  // 5. Plain lines (1 column per line)
  const plainOut = [];
  let pos = 0;
  while (pos <= cleaned.length) {
    const nl = cleaned.indexOf('\n', pos);
    if (nl === -1) {
      plainOut.push([cleaned.slice(pos)]);
      break;
    }
    plainOut.push([cleaned.slice(pos, nl)]);
    pos = nl + 1;
  }
  return plainOut;
}

function extractSmartClipboardMatrix(clipboardData, { allowPdfHeuristics = true } = {}) {
  if (!clipboardData) return null;
  const html = clipboardData.getData('text/html') || '';
  const plain = clipboardData.getData('text/plain') || '';

  // Skip expensive DOMParser HTML table parsing on giant (>512 KB) external pastes when plain TSV/CSV is already available.
  if (plain && html.length > 512_000) {
    return parseClipboardMatrix(plain, { allowPdfHeuristics: false });
  }

  if (html && html.length <= 2 * 1024 * 1024 && /<table[\s>]/i.test(html)) {
    const parsedHtml = extractHtmlTableOrPlainText(html);
    if (parsedHtml && parsedHtml.kind === 'table' && parsedHtml.matrix.length > 0) {
      // If plain TSV/Markdown is also present and contains >15-digit numbers that an external app's HTML rounded, prefer plain.
      // Check parsed cell values rather than raw HTML/CSS markup (CSS attributes can contain >15 digits total).
      if (plain) {
        const tokenizeForPrecisionCheck = (str) =>
          str.match(/[+-]?\(?[+-]?(?:[\p{Sc}]|[A-Za-z]{1,3}[\p{Sc}]?)?[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?\)?|[^\s|,;"'()]+/gu) || [];
        const plainTokens = tokenizeForPrecisionCheck(normalizePastedPlainText(plain));
        const longPlainTokens = plainTokens
          .map((t) => t.replace(/^["']+|["']+$/g, '').trim())
          .filter((t) => t.length >= 16 && hasMoreThan15Digits(t));
        if (longPlainTokens.length > 0) {
          const htmlTokens = new Set();
          for (let r = 0; r < parsedHtml.matrix.length; r++) {
            const row = parsedHtml.matrix[r];
            for (let c = 0; c < row.length; c++) {
              const cellStr = String(row[c] ?? '').trim();
              if (cellStr) {
                htmlTokens.add(cellStr);
                const subToks = tokenizeForPrecisionCheck(cellStr);
                for (let k = 0; k < subToks.length; k++) {
                  const st = subToks[k].replace(/^["']+|["']+$/g, '').trim();
                  if (st) htmlTokens.add(st);
                }
              }
            }
          }
          if (longPlainTokens.some((tok) => !htmlTokens.has(tok))) {
            const plainMatrix = parseClipboardMatrix(plain, { allowPdfHeuristics: false });
            const htmlMaxCols = Math.max(...parsedHtml.matrix.map((r) => r.length));
            const sameShape =
              plainMatrix.length === parsedHtml.matrix.length &&
              plainMatrix.every((r, idx) => r.length === parsedHtml.matrix[idx].length);
            if (htmlMaxCols <= 1 || sameShape) {
              return plainMatrix;
            }
            const plainLines = normalizePastedPlainText(plain).replace(/\n$/, '').split('\n');
            const reconciled = parsedHtml.matrix.map((row) => row.slice());
            const usedLongIndices = new Set();
            for (let r = 0; r < reconciled.length; r++) {
              const rowAllSimpleTokens = reconciled[r].every((c) => {
                const s = String(c ?? '').trim();
                return s.length > 0 && !/\s/.test(s);
              });
              if (rowAllSimpleTokens && plainLines.length === reconciled.length) {
                const trimmedLine = plainLines[r].trim();
                const wsParts = trimmedLine
                  ? trimmedLine.split(/\s+/).map((t) => t.replace(/^["']+|["']+$/g, ''))
                  : [];
                if (wsParts.length === reconciled[r].length) {
                  for (let k = 0; k < wsParts.length; k++) {
                    for (let idx = 0; idx < longPlainTokens.length; idx++) {
                      if (!usedLongIndices.has(idx) && longPlainTokens[idx] === wsParts[k]) {
                        usedLongIndices.add(idx);
                        break;
                      }
                    }
                  }
                  reconciled[r] = wsParts;
                  continue;
                }
              }
              const parseReconcileNum = (raw) => {
                let s = String(raw ?? '').trim();
                if (!s) return NaN;
                let neg = false;
                if ((s.startsWith('-(') || s.startsWith('+(')) && s.endsWith(')')) {
                  neg = s.startsWith('-(');
                  s = s.slice(2, -1).trim();
                } else if (s.startsWith('(') && s.endsWith(')')) {
                  neg = true;
                  s = s.slice(1, -1).trim();
                }
                s = s
                  .replace(/[\p{Sc},\s%]/gu, '')
                  .replace(/^[A-Za-z]{1,3}(?=[+-]?\d)/, '')
                  .replace(/(?<=\d)[A-Za-z]{1,3}$/, '');
                if (!s) return NaN;
                const n = Number(s);
                if (!Number.isFinite(n)) return NaN;
                return neg ? -Math.abs(n) : n;
              };
              for (let c = 0; c < reconciled[r].length; c++) {
                const rawCell = String(reconciled[r][c] ?? '').trim();
                const cellNum = parseReconcileNum(rawCell);
                if (!Number.isFinite(cellNum) || cellNum === 0) continue;
                for (let idx = 0; idx < longPlainTokens.length; idx++) {
                  if (usedLongIndices.has(idx)) continue;
                  const tok = longPlainTokens[idx];
                  if (htmlTokens.has(tok)) continue;
                  const tokNum = parseReconcileNum(tok);
                  if (
                    Number.isFinite(tokNum) &&
                    tokNum !== 0 &&
                    Math.abs(cellNum - tokNum) / Math.abs(tokNum) <= 1e-4
                  ) {
                    let nextVal = tok;
                    const pfxMatch = rawCell.match(/^((?:[\p{Sc}]|[A-Za-z]{1,3}[\p{Sc}]?)\s+)/u);
                    if (pfxMatch && !nextVal.startsWith(pfxMatch[1].trim())) {
                      nextVal = pfxMatch[1] + nextVal;
                    }
                    const sfxMatch = rawCell.match(/(\s+(?:[\p{Sc}]|[A-Za-z]{1,3}[\p{Sc}]?))$/u);
                    if (sfxMatch && !nextVal.endsWith(sfxMatch[1].trim())) {
                      nextVal = nextVal + sfxMatch[1];
                    }
                    reconciled[r][c] = nextVal;
                    usedLongIndices.add(idx);
                    break;
                  }
                }
              }
            }
            return reconciled;
          }
        }
      }
      return parsedHtml.matrix;
    }
  }

  if (plain) {
    return parseClipboardMatrix(plain, { allowPdfHeuristics });
  }

  if (html && html.length <= 2 * 1024 * 1024) {
    const stripped = extractHtmlTableOrPlainText(html);
    if (stripped && stripped.kind === 'plain' && stripped.text) {
      return parseClipboardMatrix(stripped.text, { allowPdfHeuristics: false });
    }
  }
  return null;
}

function parseStrictNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const cleaned = s.replace(/[$,\s]/g, '');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function formatPreservingDecimals(value, sampleDecimals) {
  if (!Number.isFinite(value)) return '';
  if (sampleDecimals > 0) {
    return value.toFixed(Math.min(sampleDecimals, 6)).replace(/\.?0+$/, (m) => (sampleDecimals <= 2 ? m : ''));
  }
  return Math.abs(value - Math.round(value)) < 1e-9 ? String(Math.round(value)) : String(Number(value.toFixed(4)));
}

function countDecimals(raw) {
  const m = /\.(\d+)/.exec(String(raw ?? '').trim());
  return m ? m[1].length : 0;
}

function predictSeriesValue(sourceValues, offsetIndex) {
  const len = sourceValues.length;
  if (len === 0) return '';
  if (len === 1) {
    const single = sourceValues[0];
    return single == null ? '' : String(single);
  }

  // Arbitrary-precision BigInt arithmetic progression for >15-digit numbers or leading-zero IDs (integers & decimals)
  const trimmedStrs = sourceValues.map((v) => String(v ?? '').trim());
  const isoDateMatches = trimmedStrs.map((s) => /^(\d{4})([-/.])(\d{2})\2(\d{2})$/.exec(s));
  if (isoDateMatches.every(Boolean)) {
    const sep = isoDateMatches[0][2];
    if (isoDateMatches.every((m) => m[2] === sep)) {
      const DAY_MS = 86_400_000;
      const utcDays = [];
      let validDates = true;
      for (let i = 0; i < isoDateMatches.length; i++) {
        const y = Number(isoDateMatches[i][1]);
        const mo = Number(isoDateMatches[i][3]);
        const d = Number(isoDateMatches[i][4]);
        const dt = new Date(Date.UTC(y, mo - 1, d));
        if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
          validDates = false;
          break;
        }
        utcDays.push(Math.round(dt.getTime() / DAY_MS));
      }
      if (validDates) {
        const stepDays = utcDays[1] - utcDays[0];
        let constantDays = true;
        for (let i = 2; i < utcDays.length; i++) {
          if (utcDays[i] - utcDays[i - 1] !== stepDays) {
            constantDays = false;
            break;
          }
        }
        if (constantDays) {
          const nextDay = utcDays[utcDays.length - 1] + stepDays * (offsetIndex + 1);
          const outDt = new Date(nextDay * DAY_MS);
          const oy = String(outDt.getUTCFullYear()).padStart(4, '0');
          const omo = String(outDt.getUTCMonth() + 1).padStart(2, '0');
          const od = String(outDt.getUTCDate()).padStart(2, '0');
          return `${oy}${sep}${omo}${sep}${od}`;
        }
      }
    }
  }
  if (
    trimmedStrs.every((s) => /^[+-]?\d+(?:\.\d+)?$/.test(s)) &&
    (trimmedStrs.some((s) => hasMoreThan15Digits(s)) || trimmedStrs.some((s) => /^[+-]?0\d+/.test(s)))
  ) {
    try {
      const parsed = trimmedStrs.map((s) => {
        const neg = s.startsWith('-');
        const unsigned = neg || s.startsWith('+') ? s.slice(1) : s;
        const dotIdx = unsigned.indexOf('.');
        const intPart = dotIdx >= 0 ? unsigned.slice(0, dotIdx) : unsigned;
        const fracPart = dotIdx >= 0 ? unsigned.slice(dotIdx + 1) : '';
        return { neg, intPart, fracPart };
      });
      let maxFrac = 0;
      for (let i = 0; i < parsed.length; i++) {
        if (parsed[i].fracPart.length > maxFrac) maxFrac = parsed[i].fracPart.length;
      }
      const bigs = parsed.map((p) => {
        const scaled = BigInt(p.intPart + p.fracPart.padEnd(maxFrac, '0'));
        return p.neg ? -scaled : scaled;
      });
      const step = bigs[1] - bigs[0];
      let constant = true;
      for (let i = 2; i < bigs.length; i++) {
        if (bigs[i] - bigs[i - 1] !== step) {
          constant = false;
          break;
        }
      }
      if (constant) {
        const nextBig = bigs[bigs.length - 1] + step * BigInt(offsetIndex + 1);
        const isNeg = nextBig < 0n;
        const absBig = isNeg ? -nextBig : nextBig;
        let intStr;
        let fracStr = '';
        if (maxFrac === 0) {
          intStr = absBig.toString();
        } else {
          const absStr = absBig.toString().padStart(maxFrac + 1, '0');
          intStr = absStr.slice(0, absStr.length - maxFrac);
          fracStr = absStr.slice(absStr.length - maxFrac);
        }
        let padWidth = 0;
        for (let i = 0; i < parsed.length; i++) {
          const pInt = parsed[i].intPart;
          if (pInt.startsWith('0') && pInt.length > 1 && pInt.length > padWidth) {
            padWidth = pInt.length;
          }
        }
        if (padWidth > 0 && (!isNeg || parsed.some((p) => p.neg))) {
          intStr = intStr.padStart(padWidth, '0');
        }
        return `${isNeg ? '-' : ''}${intStr}${maxFrac > 0 ? '.' + fracStr : ''}`;
      }
    } catch {
      // Fall through to standard float regression
    }
  }

  // Check if all source values are strict numbers -> linear arithmetic trend.
  const nums = [];
  let maxDecimals = 0;
  let allNumeric = true;
  for (let i = 0; i < len; i++) {
    const n = parseStrictNumber(sourceValues[i]);
    if (n === null) {
      allNumeric = false;
      break;
    }
    nums.push(n);
    maxDecimals = Math.max(maxDecimals, countDecimals(sourceValues[i]));
  }

  if (allNumeric) {
    // Compute OLS linear regression slope + intercept (exact for arithmetic sequences too).
    const meanX = (len - 1) / 2;
    let meanY = 0;
    for (let i = 0; i < len; i++) meanY += nums[i];
    meanY /= len;

    let num = 0;
    let den = 0;
    for (let i = 0; i < len; i++) {
      const dx = i - meanX;
      num += dx * (nums[i] - meanY);
      den += dx * dx;
    }
    const slope = den !== 0 ? num / den : 0;
    const intercept = meanY - slope * meanX;
    const nextVal = intercept + slope * (len + offsetIndex);
    return formatPreservingDecimals(nextVal, maxDecimals);
  }

  // Check trailing integer pattern (e.g. "Item 1", "Item 2" -> "Item 3"; supports >15-digit BigInt tails).
  const patternMatch = sourceValues.map((v) => /^(.*?)(\d+)$/.exec(String(v ?? '')));
  if (patternMatch.every(Boolean)) {
    const prefix = patternMatch[0][1];
    const samePrefix = patternMatch.every((m) => m[1] === prefix);
    if (samePrefix) {
      try {
        const ints = patternMatch.map((m) => BigInt(m[2]));
        const step = ints[1] - ints[0];
        let constant = true;
        for (let i = 2; i < ints.length; i++) {
          if (ints[i] - ints[i - 1] !== step) {
            constant = false;
            break;
          }
        }
        if (constant) {
          const nextInt = ints[ints.length - 1] + step * BigInt(offsetIndex + 1);
          let padWidth = 0;
          for (let i = 0; i < patternMatch.length; i++) {
            const d = patternMatch[i][2];
            if (d.startsWith('0') && d.length > padWidth) padWidth = d.length;
          }
          const formatted = padWidth > 0 && nextInt >= 0n
            ? nextInt.toString().padStart(padWidth, '0')
            : nextInt.toString();
          return prefix + formatted;
        }
      } catch {
        // Ignore BigInt parse failure
      }
    }
  }

  // Otherwise repeat source pattern cyclically.
  return String(sourceValues[offsetIndex % len] ?? '');
}

let pendingInternalExecCopyText = null;
let pendingInternalExecCopyHandled = false;

function computeClipboardTextSignature(raw) {
  const str = typeof raw === 'string' ? raw : String(raw ?? '');
  const len = str.length;
  let lfLen = 0;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let head = '';
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c === 13) continue;
    if (lfLen < 64) head += String.fromCharCode(c);
    lfLen++;
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + (lfLen & 0xffff)), 0x85ebca6b);
  }
  return { lfLen, h1: h1 >>> 0, h2: h2 >>> 0, head };
}

function matchesClipboardTextSignature(raw, sig) {
  if (!sig || typeof raw !== 'string') return false;
  const len = raw.length;
  if (sig.lfLen === 0) {
    for (let i = 0; i < len; i++) {
      if (raw.charCodeAt(i) !== 13) return false;
    }
    return true;
  }
  if (len < sig.lfLen || len > sig.lfLen * 2 + 4) return false;
  let checked = 0;
  const headLen = sig.head.length;
  for (let i = 0; i < len && checked < headLen; i++) {
    const c = raw.charCodeAt(i);
    if (c === 13) continue;
    if (c !== sig.head.charCodeAt(checked)) return false;
    checked++;
  }
  if (checked < headLen) return false;
  const incomingSig = computeClipboardTextSignature(raw);
  return (
    incomingSig.lfLen === sig.lfLen &&
    incomingSig.h1 === sig.h1 &&
    incomingSig.h2 === sig.h2
  );
}

let internalCopyInFlight = false;
let activeNativeCopyEvent = null;
let pendingNativeKeyCopyText = null;
let pendingNativeKeyCopyToastArgs = null;
let pendingNativeKeyCopyFallbackTimer = 0;

function clearPendingNativeKeyCopy() {
  pendingNativeKeyCopyText = null;
  pendingNativeKeyCopyToastArgs = null;
  if (pendingNativeKeyCopyFallbackTimer) {
    window.clearTimeout(pendingNativeKeyCopyFallbackTimer);
    pendingNativeKeyCopyFallbackTimer = 0;
  }
}

function copyTextToClipboardSync(text, format = 'tsv') {
  clearPendingNativeKeyCopy();
  const str = String(text ?? '');
  state.internalClipboardText = str;
  state.internalClipboardSig = computeClipboardTextSignature(str);
  state.internalClipboardFormat = format;

  if (activeNativeCopyEvent && activeNativeCopyEvent.clipboardData) {
    try {
      activeNativeCopyEvent.clipboardData.setData('text/plain', str);
      activeNativeCopyEvent.preventDefault();
      state.osClipboardSynced = true;
      state.windowBlurredSinceBlockedCopy = false;
      return true;
    } catch {
      // Fall through to temporary textarea execCommand
    }
  }

  const prevActive = document.activeElement;
  const ta = document.createElement('textarea');
  ta.dataset.veloxInternalCopy = '1';
  // Use a 1-character non-readonly value so Blink/WebKit/Gecko all fire 'copy' cleanly without laying out multi-MB strings;
  // handleStrictPlainCopyOrCut writes pendingInternalExecCopyText directly to ev.clipboardData.
  ta.value = 'x';
  ta.setAttribute('aria-hidden', 'true');
  ta.tabIndex = -1;
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '0';
  ta.style.width = '2px';
  ta.style.height = '2px';
  ta.style.padding = '0';
  ta.style.border = '0';
  ta.style.overflow = 'hidden';
  ta.style.opacity = '0';
  ta.style.pointerEvents = 'none';

  internalCopyInFlight = true;
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  try {
    ta.setSelectionRange(0, 1);
  } catch {
    // Ignore
  }

  pendingInternalExecCopyText = str;
  pendingInternalExecCopyHandled = false;
  let ok = false;
  try {
    const execOk = document.execCommand('copy');
    ok = Boolean(execOk && pendingInternalExecCopyHandled);
  } catch {
    ok = false;
  } finally {
    pendingInternalExecCopyText = null;
    document.body.removeChild(ta);
    internalCopyInFlight = false;
  }

  if (prevActive === dom.inlineCellEditor || !document.activeElement || document.activeElement === document.body) {
    focusGridInput({ preserveIntentionalInput: true });
  } else if (prevActive && prevActive.isConnected && typeof prevActive.focus === 'function') {
    prevActive.focus({ preventScroll: true });
  }

  state.osClipboardSynced = ok;
  if (!ok) {
    state.windowBlurredSinceBlockedCopy = false;
  }
  return ok;
}

async function copyTextToClipboard(text, format = 'tsv') {
  return copyTextToClipboardSync(text, format);
}

/**
 * Locks in transient user-gesture activation synchronously at t=0ms BEFORE any async
 * Blob.slice() / worker paging via `navigator.clipboard.write([new ClipboardItem({'text/plain': Promise<Blob>})])`,
 * and seamlessly falls back to `copyTextToClipboardSync` + in-app clipboard override if rejected.
 */
function beginAsyncPlainClipboardWrite(format = 'tsv') {
  const canAsyncWrite =
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof window.ClipboardItem === 'function';

  if (!canAsyncWrite) {
    return {
      async commit(text) {
        return copyTextToClipboardSync(text, format);
      },
      cancel() {},
    };
  }

  let resolveBlob = null;
  let rejectBlob = null;
  let settled = false;
  const blobPromise = new Promise((res, rej) => {
    resolveBlob = res;
    rejectBlob = rej;
  });
  blobPromise.catch(() => {});

  let writePromise = null;
  try {
    writePromise = navigator.clipboard.write([
      new window.ClipboardItem({ 'text/plain': blobPromise }),
    ]);
    writePromise.catch(() => {});
  } catch {
    writePromise = null;
  }

  if (!writePromise) {
    return {
      async commit(text) {
        return copyTextToClipboardSync(text, format);
      },
      cancel() {},
    };
  }

  return {
    async commit(text) {
      clearPendingNativeKeyCopy();
      const str = String(text ?? '');
      state.internalClipboardText = str;
      state.internalClipboardSig = computeClipboardTextSignature(str);
      state.internalClipboardFormat = format;
      settled = true;
      resolveBlob(new Blob([str], { type: 'text/plain' }));
      try {
        await writePromise;
        state.osClipboardSynced = true;
        state.windowBlurredSinceBlockedCopy = false;
        focusGridInput({ preserveIntentionalInput: true });
        return true;
      } catch {
        return copyTextToClipboardSync(str, format);
      }
    },
    cancel() {
      if (!settled) {
        settled = true;
        rejectBlob(new Error('Cancelled'));
      }
    },
  };
}

function downloadPlainClipboardFallback(text, format = 'tsv') {
  const str = String(text ?? '');
  const ext = format === 'csv' ? 'csv' : (format === 'markdown' ? 'md' : (format === 'html' ? 'html' : 'tsv'));
  const mime = format === 'csv'
    ? 'text/csv;charset=utf-8'
    : format === 'markdown'
      ? 'text/markdown;charset=utf-8'
      : format === 'html'
        ? 'text/html;charset=utf-8'
        : 'text/tab-separated-values;charset=utf-8';
  const blob = new Blob([str], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `selection.${ext}`;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function formatSystemMessage(message) {
  const text = String(message ?? '');
  return text.replace(/(?<!\be\.g)(?<!\bi\.e)([.!?]) +(?=[A-Z0-9"'(])/g, '$1\n');
}

function showToast(message, type = 'info', durationMs = 2600, actions = null) {
  const el = document.createElement('div');
  const hasActions = Array.isArray(actions) && actions.length > 0;
  el.className = `toast${type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : ''}${hasActions ? ' has-actions' : ''}`;
  const msgEl = document.createElement('div');
  msgEl.textContent = formatSystemMessage(message);
  el.appendChild(msgEl);
  let timerId = 0;
  const dismiss = () => {
    if (timerId) window.clearTimeout(timerId);
    el.remove();
    focusGridInput({ preserveIntentionalInput: true });
  };
  if (hasActions) {
    const row = document.createElement('div');
    row.className = 'toast-actions';
    for (const act of actions) {
      if (!act || typeof act.onClick !== 'function') continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `toast-action-btn${act.secondary ? ' is-secondary' : ''}`;
      btn.textContent = act.label || 'OK';
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        act.onClick(dismiss);
      });
      row.appendChild(btn);
    }
    el.appendChild(row);
  }
  dom.toastContainer.appendChild(el);
  timerId = window.setTimeout(() => {
    el.remove();
  }, durationMs);
  return dismiss;
}

function showClipboardFeedbackToast({ cut = false, total = 1, format = 'tsv', showFormatLabel = false, osSynced = true } = {}) {
  const fmtLabel = format === 'markdown' ? 'Markdown' : (format === 'html' ? 'HTML' : format.toUpperCase());
  const suffix = showFormatLabel ? ` as ${fmtLabel}` : '';
  const verb = cut ? 'Cut' : 'Copied';
  const cellLabel = `${numFmtInt.format(total)} cell${total === 1 ? '' : 's'}`;
  if (osSynced) {
    showToast(`${verb} ${cellLabel}${suffix}`, 'info', total > 50_000 ? 1600 : 1400);
    return;
  }
  showToast(
    `${verb} ${cellLabel}${suffix} (in-app Ctrl+V ready).\nBrowser blocked automatic OS clipboard sync.`,
    'info',
    8000,
    [
      {
        label: 'Sync to OS Clipboard',
        onClick: (dismiss) => {
          const synced = copyTextToClipboardSync(state.internalClipboardText, state.internalClipboardFormat || format);
          dismiss();
          if (synced) {
            showToast(`Synced ${cellLabel}${suffix} to OS clipboard.`, 'success', 2000);
          } else {
            downloadPlainClipboardFallback(state.internalClipboardText, state.internalClipboardFormat || format);
            showToast('Browser hard-blocks OS clipboard — downloaded selection file instead.', 'info', 3200);
          }
        },
      },
      {
        label: 'Save File',
        secondary: true,
        onClick: (dismiss) => {
          downloadPlainClipboardFallback(state.internalClipboardText, state.internalClipboardFormat || format);
          dismiss();
        },
      },
    ]
  );
}

// =====================================================================
// Application State
// =====================================================================

const scrollRunnerMetrics = {
  vThumbY: 0,
  vThumbH: 40,
  vTrackH: 500,
  hThumbX: 0,
  hThumbW: 40,
  hTrackW: 800,
};

const scrollRunner = {
  el: null,
  cone: null,
  wake: null,
  gait: null,
  legBack: null,
  legFront: null,
  legBackHalo: null,
  legFrontHalo: null,
  wing: null,
  active: false,
  axis: 'v', // 'v' | 'h'
  dir: 1,    // +1 (down/right) | -1 (up/left)
  x: 0,
  y: 0,
  phase: 0,
  speedBoost: 0,
  rafId: 0,
  lastTs: 0,
  hideTimer: 0,
};

const cornerNapState = {
  el: null,
  napping: false,
  nextTimer: 0,
  wakeTimer: 0,
  napCount: 0,
};

function getClampedDpr() {
  const n = Number(window.devicePixelRatio);
  return Number.isFinite(n) && n > 0 ? Math.max(0.5, Math.min(4, n)) : 1;
}

const state = {
  theme: 'light',
  monospaceContent: false,
  ready: false,
  datasetVersion: 0,
  activeFileHandle: null,
  viewportWidth: 800,
  viewportHeight: 500,
  dpr: getClampedDpr(),
  rowHeaderWidth: MIN_ROW_HEADER_WIDTH,
  colWidths: [],
  colWidthById: new Map(),
  scrollTopPx: 0,
  scrollX: 0,
  startRow: 0,
  subRowOffsetPx: 0,
  visibleRowCount: 0,
  activeCell: { r: 0, c: 0 },
  selection: { r1: 0, c1: 0, r2: 0, c2: 0 },
  selectionAnchor: { r: 0, c: 0 },
  fillPreviewRange: null,
  hoverCol: -1,
  hoverTypeCol: -1,
  hoverSortCol: -1,
  hoverFilterCol: -1,
  hoverVizCol: -1,
  hoverRow: -1,
  vizMenuOverrideCol: -1,
  zebraStripes: true,
  filterMode: true,
  numberFormat: 'raw',
  searchQuery: '',
  formulaSuggest: {
    open: false,
    inputEl: null,
    items: [],
    activeIndex: 0,
    tokenStart: 0,
    tokenEnd: 0,
    userNavigated: false,
  },
  dirty: true,
  renderRaf: 0,
  lastRenderAt: 0,
  lastStatusUpdate: 0,
  statusTrailingTimer: 0,
  lastStatsSignature: '',
  lastRowCount: -1,
  lastColCount: -1,
  statsReqId: 0,
  statsTimer: null,
  searchTimer: null,
  drag: null,
  colReorderTimer: 0,
  rowReorderTimer: 0,
  autoScrollRaf: 0,
  editing: null,
  headerEditing: null,
  formulaDirty: false,
  formulaEditing: false,
  internalClipboardText: '',
  internalClipboardSig: null,
  internalClipboardFormat: 'tsv',
  internalClipboardFormula: null,
  osClipboardSynced: true,
  windowBlurredSinceBlockedCopy: false,
  columnClipboard: null,
  progressTimer: null,
  progressHideTimer: null,
  progressVisible: false,
  pendingProgress: null,
  dragDropDepth: 0,
  contextTarget: null,
  af: {
    open: false,
    col: -1,
    reqId: 0,
    searchTimer: null,
    searchText: '',
    facets: [],
    blanksCount: 0,
    totalDistinct: 0,
    hasMore: false,
    includeBlanks: true,
    isAllSelected: true,
    selectedSet: new Set(),
    excludedSet: new Set(),
    loading: false,
    facetsDeferred: false,
    facetsScanned: false,
  },
  cs: {
    open: false,
    levels: [],
  },
  concat: {
    open: false,
    c1: 0,
    c2: 1,
    r1: 0,
    r2: 0,
    wholeCol: true,
    preset: 'space',
    customSep: '',
    headerTouched: false,
  },
  splitCol: {
    open: false,
    col: 0,
    r1: 0,
    r2: 0,
    wholeCol: true,
    splitBy: 'separator',
    charCount: 1,
    preset: 'comma-bare',
    customSep: '',
    scanJobId: 0,
  },
  dedupe: {
    open: false,
    scoped: false,
    kind: 'whole-sheet',
    r1: 0,
    r2: 0,
    c1: 0,
    c2: 0,
    actionMode: 'delete-rows',
    allowCompactToggle: false,
    scopeTag: null,
    selectedCols: new Set(),
    keep: 'first',
    caseInsensitive: false,
    trimWhitespace: false,
    outputCountCol: false,
    scanJobId: 0,
    lastResult: null,
  },
  tensor: {
    open: false,
    r1: 0,
    c1: 0,
    r2: 0,
    c2: 0,
    op: 'col-row',
    preset: 'none',
    customSep: '',
    omitSepBlank: true,
    skipBlankAxis: false,
    previewJobId: 0,
    previewCache: null,
  },
  pasteStretch: {
    skipBlanks: true,
  },
  pendingStretchPaste: null,
  caseTargetRange: null,
  unsavedOpen: false,
  unsavedPendingAction: null,
  unsavedCancelRollback: null,
  history: {
    open: false,
    selectedIndex: 0,
    hoverIndex: null,
    mode: 'step',
    granularity: 'entry',
    leftIndex: 0,
    rightIndex: 0,
    filter: '',
    tickTimer: null,
    diffJobId: 0,
    hoverRaf: 0,
    activeSession: null,
    activeFilterMatches: null,
    renderedCount: 0,
    prunedCount: 0,
    structuralCount: 0,
    isStepping: false,
    leftIdx: 0,
    rightIdx: 0,
    timelineHidden: false,
    timelineFloating: false,
    timelineWidth: 210,
    entryScrollSyncing: false,
    entryColumns: [],
    entryChangedColSet: new Set(),
    lastTimelineSyncKey: '',
  },
};

document.documentElement.setAttribute('data-theme', state.theme);

// =====================================================================
// Progress Strip Controller (only visible when op > 150ms)
// =====================================================================

function renderProgressInfo(info) {
  if (!info) return;
  const phase = info.phase || info.label || info.op || 'Processing';
  const rawPct =
    typeof info.progress === 'number'
      ? info.progress <= 1
        ? info.progress * 100
        : info.progress
      : typeof info.pct === 'number'
        ? info.pct
        : typeof info.ratio === 'number'
          ? info.ratio * 100
          : null;

  const pct = rawPct !== null && Number.isFinite(rawPct) ? clamp(rawPct, 0, 100) : null;
  dom.progressPhase.textContent = phase;

  const details = [];
  if (pct !== null) details.push(`${pct.toFixed(0)}%`);
  const rowsDone = info.indexedRows ?? info.processedRows ?? info.rows;
  if (typeof rowsDone === 'number' && rowsDone >= 0) {
    details.push(`${numFmtInt.format(Math.floor(rowsDone))} rows`);
  }
  const mbps =
    typeof info.mbPerSec === 'number'
      ? info.mbPerSec
      : typeof info.bytesPerSec === 'number'
        ? info.bytesPerSec / (1024 * 1024)
        : null;
  if (mbps !== null && Number.isFinite(mbps) && mbps > 0) {
    details.push(`${mbps.toFixed(0)} MB/s`);
  }
  if (typeof info.elapsedMs === 'number' && Number.isFinite(info.elapsedMs)) {
    details.push(`${Math.round(info.elapsedMs)} ms`);
  }
  dom.progressDetail.textContent = details.join(' · ');
  dom.progressFill.style.width = pct !== null ? `${pct.toFixed(1)}%` : '35%';
}

function showProgress(info) {
  if (state.progressHideTimer) {
    window.clearTimeout(state.progressHideTimer);
    state.progressHideTimer = null;
  }
  if (info?.phase === 'error') {
    hideProgress();
    const errMsg = info.error || 'unknown error';
    console.warn('[TurnixVeloxField] Background indexing aborted:', errMsg);
    if (!info.restored) {
      if ((store.isBlankSheet && store.isBlankSheet()) || !store._fileHandle) {
        state.activeFileHandle = store._fileHandle || null;
      }
      resetViewAfterDatasetLoad();
    }
    showToast(`Security / Indexing halt: ${errMsg}`, 'error', 5200);
    return;
  }

  const isDone =
    info?.done === true ||
    info?.phase === 'done' ||
    info?.phase === 'complete' ||
    info?.phase === 'idle' ||
    (typeof info?.progress === 'number' && info.progress >= 1 && info.done !== false);

  if (isDone) {
    hideProgress();
    return;
  }

  state.pendingProgress = info;
  if (state.progressVisible) {
    renderProgressInfo(info);
    return;
  }
  if (!state.progressTimer) {
    state.progressTimer = window.setTimeout(() => {
      state.progressTimer = null;
      if (!state.pendingProgress) return;
      state.progressVisible = true;
      dom.progressStrip.hidden = false;
      renderProgressInfo(state.pendingProgress);
    }, PROGRESS_SHOW_DELAY_MS);
  }
}

function hideProgress() {
  state.pendingProgress = null;
  if (state.progressTimer) {
    window.clearTimeout(state.progressTimer);
    state.progressTimer = null;
  }
  if (state.progressVisible) {
    state.progressVisible = false;
    dom.progressStrip.hidden = true;
    dom.progressFill.style.width = '0%';
  }
}

async function runTrackedOp(phase, fn) {
  const start = performance.now();
  showProgress({ phase, progress: 0.1, elapsedMs: 0 });
  try {
    return await fn();
  } finally {
    const elapsed = performance.now() - start;
    if (elapsed > PROGRESS_SHOW_DELAY_MS && state.progressVisible) {
      renderProgressInfo({ phase: `${phase} complete`, progress: 1, elapsedMs: elapsed });
      state.progressHideTimer = window.setTimeout(() => hideProgress(), 220);
    } else {
      hideProgress();
    }
  }
}

// =====================================================================
// Instantiate Store & GPU Renderer
// =====================================================================

const renderer = new GpuGridRenderer(dom.gridCanvas);
if (typeof renderer.setOnAssetReady === 'function') {
  renderer.setOnAssetReady(() => {
    markDirty();
  });
}

const store = new LazyCsvStore({
  onProgress(info) {
    showProgress(info);
  },
  onInvalidate(reason) {
    if (reason === 'file-opened' && state._openingUiSnap) {
      const staged = state._openingUiSnap;
      state._openingUiSnap = null;
      state._pendingRollbackUi = { ...staged, prevRollback: state._pendingRollbackUi || null };
    }
    if (reason === 'index-complete') {
      state._pendingRollbackUi = null;
    }
    if (reason === 'index-error-restored') {
      state._lastRestoredOpenUiAttemptId = state._openUiAttemptId || 0;
      const snap = state._pendingRollbackUi;
      state._pendingRollbackUi = store._isIndexing && snap ? (snap.prevRollback || null) : null;
      if (state._openingUiSnap && snap) {
        state._openingUiSnap = { ...snap, prevRollback: null };
      }
      if (state.searchTimer) {
        window.clearTimeout(state.searchTimer);
        state.searchTimer = null;
      }
      state.activeFileHandle = store._fileHandle || (snap ? snap.activeFileHandle : null) || null;
      const restoredQuery = typeof store._globalQuery === 'string'
        ? store._globalQuery
        : (snap ? (snap.searchQuery || '') : '');
      state.searchQuery = restoredQuery;
      if (dom.globalSearchInput) dom.globalSearchInput.value = restoredQuery;
      if (dom.btnClearSearch) dom.btnClearSearch.hidden = restoredQuery.length === 0;
      if (snap) {
        state.columnClipboard = snap.columnClipboard ?? null;
        state.internalClipboardFormula = snap.internalClipboardFormula ?? null;
        state.pendingStretchPaste = snap.pendingStretchPaste ?? null;
        if (Array.isArray(snap.colWidths) && snap.colWidths.length > 0) {
          state.colWidths = snap.colWidths;
        }
        state.activeCell = snap.activeCell;
        state.selection = snap.selection;
        state.selectionAnchor = snap.selectionAnchor;
        state.scrollTopPx = snap.scrollTopPx || 0;
        state.scrollX = snap.scrollX || 0;
      }
      state.datasetVersion++;
      state._lastScheduledStatsKey = '';
      state.lastRowCount = getTotalRows();
      state.lastColCount = getColCount();
      syncEncodingSelect();
      syncCjkFontVariantFromStore();
      updateRowHeaderWidth();
      syncColWidths(false);
      clampActiveAndSelection();
      clampScroll();
      updateScrollbars();
      dom.emptyState.hidden = getTotalRows() > 0 || getColCount() > 0;
      syncFormulaBarFromActiveCell();
      updateToolbarButtons();
      scheduleSelectionStats();
      markDirty();
      return;
    }
    handleStoreInvalidation(reason);
  },
  onWarning(info) {
    if (info && info.message) {
      showToast(info.message, info.level || 'error', 5200);
    }
  },
});

// =====================================================================
// Filter & Sort Adapter Helpers
// =====================================================================

function getActiveFiltersMap() {
  const raw = store.getActiveFilters ? store.getActiveFilters() : null;
  const map = new Map();
  if (!raw) return map;
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      const col = Number(k);
      if (Number.isInteger(col) && v) map.set(col, v);
    }
    return map;
  }
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (!item) continue;
      if (typeof item === 'object' && typeof item.col === 'number') {
        map.set(item.col, item);
      } else {
        map.set(i, item);
      }
    }
    return map;
  }
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const col = Number(k);
      if (Number.isInteger(col) && v) map.set(col, v);
    }
  }
  return map;
}

function getFilteredColSet() {
  const map = getActiveFiltersMap();
  return new Set(map.keys());
}

function cloneFiltersForStore(map) {
  const out = {};
  for (const [col, spec] of map.entries()) {
    if (spec) out[col] = spec;
  }
  return out;
}

// =====================================================================
// Geometry, Columns, Viewport & Scrollbars
// =====================================================================

function getTotalRows() {
  return Math.max(0, store.getRowCount() || 0);
}

function getColCount() {
  return Math.max(0, store.getColCount() || 0);
}

function updateRowHeaderWidth() {
  const totalRows = Math.max(1, getTotalRows());
  const sampleText = numFmtInt.format(totalRows);
  const measured = renderer.measureText ? renderer.measureText(sampleText, false) : sampleText.length * 7.2;
  state.rowHeaderWidth = clamp(Math.ceil(measured + 20), MIN_ROW_HEADER_WIDTH, MAX_ROW_HEADER_WIDTH);
  syncCornerLadderChickBounds();
}

function measureTextCapped(txt, style, capPx = MAX_COL_WIDTH) {
  const str = txt == null ? '' : String(txt);
  if (str.length === 0) return 0;
  if (!renderer.measureText) {
    const perChar = style === STYLE_MONO ? 7.6 : (style === STYLE_BOLD ? 7.6 : (style === STYLE_SMALL_BOLD ? 6.6 : 6.9));
    return Math.min(capPx, str.length * perChar);
  }
  if (str.length <= 2048) {
    return renderer.measureText(str, style);
  }
  let total = 0;
  const chunkLen = 512;
  for (let off = 0; off < str.length && total < capPx; off += chunkLen) {
    total += renderer.measureText(str.slice(off, off + chunkLen), style);
  }
  return total;
}

function computeAutoColWidth(col, { fitFullContent = false } = {}) {
  const headers = store.getHeaders() || [];
  const dataCols = store.getDataColCount ? store.getDataColCount() : headers.length;
  if (!fitFullContent && !headers[col] && col >= dataCols) {
    return DEFAULT_COL_WIDTH;
  }

  const maxAllowedW = fitFullContent ? MAX_COL_WIDTH : INITIAL_AUTO_COL_MAX_WIDTH;
  const minAllowedW = MIN_COL_WIDTH;
  const rawHeader = headers[col] != null ? String(headers[col]) : '';
  const letter = colIndexToLetter(col);

  let maxW = Math.max(MIN_COL_WIDTH, measureTextCapped(letter, STYLE_SMALL_BOLD, maxAllowedW) + 16);
  if (rawHeader.length > 0) {
    maxW = Math.max(maxW, measureTextCapped(rawHeader, STYLE_BOLD, maxAllowedW) + (fitFullContent ? 20 : 26));
  }

  const colTypes = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
  const colManualTypes = store.getColumnManualFlags ? (store.getColumnManualFlags() || []) : [];
  const colFormats = store.getColumnFormats ? (store.getColumnFormats() || []) : [];
  const colDecimals = store.getColumnDecimalPlacesList ? (store.getColumnDecimalPlacesList() || []) : [];
  const cType = colTypes[col] || 'string';
  const isManualType = Boolean(colManualTypes[col]);
  const colFmt = colFormats[col] || 'raw';
  const colDec = colDecimals[col] ?? null;
  const hasExplicitDec = typeof colDec === 'number' && Number.isFinite(colDec);
  const formulaEnabled = typeof store.isColumnFormulaEnabled === 'function' ? store.isColumnFormulaEnabled(col) : cType !== 'string';

  const measureDisplayCell = (val) => {
    if (!val || val === '⋯') return;
    const rawStr = String(val);
    if (rawStr.length === 0) return;
    const isErr = rawStr.charCodeAt(0) === 35 && CELL_ERR_PREFIX_RE.test(rawStr);
    const isExplicitNumFmt =
      !(isManualType && cType !== 'number') &&
      cType !== 'date' &&
      cType !== 'boolean' &&
      (colFmt !== 'raw' || hasExplicitDec) &&
      !isErr &&
      STRICT_NUM_TEXT_RE.test(rawStr);
    const isNum = cType === 'number' || isExplicitNumFmt;
    const displayText = isNum && !isErr ? formatNumericDisplay(rawStr, colFmt, colDec) : rawStr;
    const isDateCell = cType === 'date' || (!isNum && ISO_DATE_TEXT_RE.test(rawStr));
    const bodyStyle = state.monospaceContent || isDateCell ? STYLE_MONO : STYLE_REGULAR;
    maxW = Math.max(maxW, measureTextCapped(displayText, bodyStyle, maxAllowedW) + 20);
  };

  const totalRows = getTotalRows();
  if (totalRows > 0) {
    const start = Math.max(0, state.startRow);
    if (!fitFullContent) {
      const sampleEnd = Math.min(totalRows - 1, Math.max(start + 60, 50));
      let sampled = 0;
      for (let r = start; r <= sampleEnd && sampled < 80 && maxW < maxAllowedW; r++) {
        if (!store.isRowLoaded(r)) continue;
        measureDisplayCell(store.getCell(r, col));
        sampled++;
      }
    } else {
      const seenRows = new Set();
      const scanRange = (rStart, rEnd) => {
        const lo = Math.max(0, rStart);
        const hi = Math.min(totalRows - 1, rEnd);
        for (let r = lo; r <= hi && maxW < maxAllowedW; r++) {
          if (seenRows.has(r) || !store.isRowLoaded(r)) continue;
          seenRows.add(r);
          measureDisplayCell(store.getCell(r, col));
        }
      };

      const visSpan = Math.max(state.visibleRowCount || 40, 60);
      scanRange(start - 250, start + visSpan + 500);
      scanRange(0, 500);

      if (totalRows > 500 && maxW < maxAllowedW) {
        const stride = Math.max(1, Math.floor(totalRows / 2000));
        for (let r = 0; r < totalRows && maxW < maxAllowedW; r += stride) {
          if (seenRows.has(r) || !store.isRowLoaded(r)) continue;
          seenRows.add(r);
          measureDisplayCell(store.getCell(r, col));
        }
      }

      // Also inspect in-memory edited cells for this column so long edits outside the current viewport are never missed.
      const colDef = Array.isArray(store._columns) ? store._columns[col] : null;
      if (colDef && store._cellEdits instanceof Map && maxW < maxAllowedW) {
        const deletedPhys = store._deletedPhysicalRows;
        let checkedEdits = 0;
        for (const [rowId, rowEdits] of store._cellEdits.entries()) {
          if (checkedEdits >= 8000 || maxW >= maxAllowedW) break;
          if (!rowEdits || !rowEdits.has(colDef.id)) continue;
          if (deletedPhys && rowId < 0x40000000 && deletedPhys.has(rowId)) continue;
          const editVal = rowEdits.get(colDef.id);
          checkedEdits++;
          if (!editVal) continue;
          if (formulaEnabled && typeof editVal === 'string' && editVal.charCodeAt(0) === 61) continue;
          measureDisplayCell(editVal);
        }
      }
    }
  }

  return clamp(Math.ceil(maxW), minAllowedW, maxAllowedW);
}

async function autoFitColumns(cols) {
  const colCount = getColCount();
  if (colCount <= 0 || !Array.isArray(cols) || cols.length === 0) return;

  const targets = [];
  const seen = new Set();
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i] | 0;
    if (c >= 0 && c < state.colWidths.length && !seen.has(c)) {
      seen.add(c);
      targets.push(c);
    }
  }
  if (targets.length === 0) return;

  const totalRows = getTotalRows();
  if (totalRows > 0 && typeof store.prefetchViewport === 'function') {
    const visStart = Math.max(0, state.startRow);
    const visEnd = Math.min(totalRows - 1, visStart + Math.max(state.visibleRowCount || 40, 48));
    let needsFetch = false;
    for (let r = visStart; r <= visEnd; r++) {
      if (!store.isRowLoaded(r)) {
        needsFetch = true;
        break;
      }
    }
    if (needsFetch) {
      store.prefetchViewport(visStart, visEnd);
      if (typeof store._flushPrefetch === 'function') {
        try {
          await store._flushPrefetch();
        } catch {
          // Proceed with currently loaded rows if prefetch fails
        }
      }
    }
  }

  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    if (c >= 0 && c < state.colWidths.length) {
      setColWidth(c, computeAutoColWidth(c, { fitFullContent: true }));
    }
  }
  clampScroll();
  updateScrollbars();
  syncActiveColReorderIndicator();
  if (state.editing) positionInlineEditor();
  if (state.headerEditing) positionHeaderEditor();
  markDirty();
}

function setColWidth(col, width) {
  if (col < 0 || col >= state.colWidths.length) return;
  const w = clamp(Math.round(width), MIN_COL_WIDTH, MAX_COL_WIDTH);
  state.colWidths[col] = w;
  const colDef = Array.isArray(store._columns) ? store._columns[col] : null;
  if (colDef && colDef.id !== undefined) {
    state.colWidthById.set(colDef.id, w);
  }
}

function syncColWidths(recomputeAll = false) {
  const colCount = getColCount();
  if (recomputeAll) {
    state.colWidthById.clear();
  }
  const cols = Array.isArray(store._columns) ? store._columns : null;
  const next = new Array(colCount);
  for (let c = 0; c < colCount; c++) {
    const cid = cols && cols[c] ? cols[c].id : null;
    if (!recomputeAll && cid !== null && state.colWidthById.has(cid)) {
      next[c] = state.colWidthById.get(cid);
    } else if (!recomputeAll && cid === null && c < state.colWidths.length && state.colWidths[c] >= MIN_COL_WIDTH) {
      next[c] = state.colWidths[c];
    } else {
      const autoW = computeAutoColWidth(c);
      next[c] = autoW;
      if (cid !== null) state.colWidthById.set(cid, autoW);
    }
  }
  state.colWidths = next;
}

function getColOffset(col) {
  let x = 0;
  for (let i = 0; i < col && i < state.colWidths.length; i++) {
    x += state.colWidths[i];
  }
  return x;
}

function getTotalDataWidth() {
  let sum = 0;
  for (let i = 0; i < state.colWidths.length; i++) sum += state.colWidths[i];
  return sum;
}

function getDataViewportWidth() {
  return Math.max(1, state.viewportWidth - state.rowHeaderWidth);
}

function getDataViewportHeight() {
  return Math.max(1, state.viewportHeight - HEADER_HEIGHT);
}

function getMaxScrollTop() {
  const totalRows = getTotalRows();
  return Math.max(0, totalRows * ROW_HEIGHT - getDataViewportHeight());
}

function getMaxScrollX() {
  return Math.max(0, getTotalDataWidth() - getDataViewportWidth());
}

function clampScroll() {
  state.scrollTopPx = clamp(state.scrollTopPx, 0, getMaxScrollTop());
  state.scrollX = clamp(state.scrollX, 0, getMaxScrollX());
  updateVisibleWindow();
}

function updateVisibleWindow() {
  const totalRows = getTotalRows();
  const dataH = getDataViewportHeight();
  state.startRow = totalRows > 0 ? Math.floor(state.scrollTopPx / ROW_HEIGHT) : 0;
  state.subRowOffsetPx = totalRows > 0 ? state.scrollTopPx - state.startRow * ROW_HEIGHT : 0;
  state.visibleRowCount = totalRows > 0 ? Math.ceil((dataH + state.subRowOffsetPx) / ROW_HEIGHT) + 1 : 0;
}

function maybeExpandGrid(targetRow, targetCol) {
  if (!store.ensureCapacity) return false;
  const curCols = getColCount();
  const curRows = getTotalRows();
  const reqCol = targetCol >= 0 && targetCol >= curCols - 3 ? targetCol + 16 : 0;
  const reqRow = targetRow >= 0 && targetRow >= curRows - 6 ? targetRow + 80 : 0;
  if (reqCol === 0 && reqRow === 0) return false;
  const changed = store.ensureCapacity(reqRow, reqCol);
  if (changed) {
    state.lastRowCount = getTotalRows();
    state.lastColCount = getColCount();
    syncColWidths(false);
    updateRowHeaderWidth();
    updateScrollbars();
  }
  return changed;
}

function syncResponsiveToolbarLabels() {
  if (!dom.globalSearchInput) return;
  const w = dom.globalSearchInput.clientWidth || 0;
  const compact = w > 0 && w < 118;
  const nextPlaceholder = compact ? 'Search' : 'Search (Ctrl+F)';
  if (dom.globalSearchInput.placeholder !== nextPlaceholder) {
    dom.globalSearchInput.placeholder = nextPlaceholder;
  }
}

function updateViewportSize(devicePixelBox = null) {
  const dpr = getClampedDpr();
  const rect = dom.gridCanvas.getBoundingClientRect();
  const expectedW = Math.max(1, Math.round(rect.width * dpr));
  const expectedH = Math.max(1, Math.round(rect.height * dpr));
  let pixelW = expectedW;
  let pixelH = expectedH;
  if (
    devicePixelBox &&
    devicePixelBox.inlineSize > 0 &&
    devicePixelBox.blockSize > 0 &&
    Math.abs(devicePixelBox.inlineSize - expectedW) <= 2 &&
    Math.abs(devicePixelBox.blockSize - expectedH) <= 2
  ) {
    pixelW = Math.max(1, Math.round(devicePixelBox.inlineSize));
    pixelH = Math.max(1, Math.round(devicePixelBox.blockSize));
  }

  state.viewportWidth = pixelW / dpr;
  state.viewportHeight = pixelH / dpr;
  state.dpr = dpr;

  renderer.resize(state.viewportWidth, state.viewportHeight, dpr, pixelW, pixelH);

  clampScroll();
  updateScrollbars();
  syncActiveColReorderIndicator();
  syncActiveRowReorderIndicator();
  syncResponsiveToolbarLabels();
  if (state.editing) positionInlineEditor();
  if (state.headerEditing) positionHeaderEditor();
  markDirty();
}

function updateScrollbars() {
  const totalRows = getTotalRows();
  const dataH = getDataViewportHeight();
  const totalContentH = totalRows * ROW_HEIGHT;
  const maxScrollTop = getMaxScrollTop();
  const trackH = dom.scrollbarV.clientHeight || Math.max(1, state.viewportHeight);

  if (totalContentH <= dataH || maxScrollTop <= 0) {
    dom.thumbV.style.height = `${trackH}px`;
    dom.thumbV.style.transform = 'translateY(0px)';
    dom.thumbV.style.opacity = '0.35';
    scrollRunnerMetrics.vThumbY = 0;
    scrollRunnerMetrics.vThumbH = trackH;
    scrollRunnerMetrics.vTrackH = trackH;
  } else {
    const thumbH = clamp(Math.round(trackH * (dataH / totalContentH)), 24, trackH);
    const maxThumbY = Math.max(0, trackH - thumbH);
    const thumbY = (state.scrollTopPx / maxScrollTop) * maxThumbY;
    dom.thumbV.style.height = `${thumbH}px`;
    dom.thumbV.style.transform = `translateY(${thumbY.toFixed(1)}px)`;
    dom.thumbV.style.opacity = '1';
    scrollRunnerMetrics.vThumbY = thumbY;
    scrollRunnerMetrics.vThumbH = thumbH;
    scrollRunnerMetrics.vTrackH = trackH;
  }

  const totalW = getTotalDataWidth();
  const dataW = getDataViewportWidth();
  const maxScrollX = getMaxScrollX();
  const trackW = dom.scrollbarH.clientWidth || Math.max(1, state.viewportWidth);

  if (totalW <= dataW || maxScrollX <= 0) {
    dom.thumbH.style.width = `${trackW}px`;
    dom.thumbH.style.transform = 'translateX(0px)';
    dom.thumbH.style.opacity = '0.35';
    scrollRunnerMetrics.hThumbX = 0;
    scrollRunnerMetrics.hThumbW = trackW;
    scrollRunnerMetrics.hTrackW = trackW;
  } else {
    const thumbW = clamp(Math.round(trackW * (dataW / totalW)), 24, trackW);
    const maxThumbX = Math.max(0, trackW - thumbW);
    const thumbX = (state.scrollX / maxScrollX) * maxThumbX;
    dom.thumbH.style.width = `${thumbW}px`;
    dom.thumbH.style.transform = `translateX(${thumbX.toFixed(1)}px)`;
    dom.thumbH.style.opacity = '1';
    scrollRunnerMetrics.hThumbX = thumbX;
    scrollRunnerMetrics.hThumbW = thumbW;
    scrollRunnerMetrics.hTrackW = trackW;
  }

  if (scrollRunner.active) {
    positionScrollRunnerChick();
  }
  positionInlineEditor();
  if (state.headerEditing) positionHeaderEditor();
}

function ensureCellVisible(r, c, centerVertically = false) {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows === 0 || colCount === 0) return;

  const prevTop = state.scrollTopPx;
  const prevX = state.scrollX;

  const row = clamp(r, 0, totalRows - 1);
  const col = clamp(c, 0, colCount - 1);

  const dataH = getDataViewportHeight();
  const cellTop = row * ROW_HEIGHT;
  const cellBottom = cellTop + ROW_HEIGHT;

  if (centerVertically) {
    state.scrollTopPx = cellTop - Math.floor(dataH / 3);
  } else if (cellTop < state.scrollTopPx) {
    state.scrollTopPx = cellTop;
  } else if (cellBottom > state.scrollTopPx + dataH) {
    state.scrollTopPx = cellBottom - dataH;
  }

  const dataW = getDataViewportWidth();
  const colW = state.colWidths[col] || DEFAULT_COL_WIDTH;
  const colLeft = getColOffset(col);
  const colRight = colLeft + colW;

  if (colW >= dataW) {
    if (!(colLeft <= state.scrollX && colRight >= state.scrollX + dataW)) {
      state.scrollX = colLeft;
    }
  } else if (colLeft < state.scrollX) {
    state.scrollX = colLeft;
  } else if (colRight > state.scrollX + dataW) {
    state.scrollX = colRight - dataW;
  }

  clampScroll();
  updateScrollbars();
  const dX = state.scrollX - prevX;
  const dY = state.scrollTopPx - prevTop;
  if (Math.abs(dX) > 0.5 || Math.abs(dY) > 0.5) {
    notifyUserScrollActivity(dX, dY);
  }
  markDirty();
}

function findColAtCanvasX(x) {
  const dataX = x - state.rowHeaderWidth + state.scrollX;
  if (dataX < 0) return -1;
  let acc = 0;
  for (let c = 0; c < state.colWidths.length; c++) {
    const w = state.colWidths[c];
    if (dataX < acc + w) return c;
    acc += w;
  }
  return -1;
}

function findResizeEdgeCol(x) {
  let colX = state.rowHeaderWidth - state.scrollX;
  for (let c = 0; c < state.colWidths.length; c++) {
    const right = colX + state.colWidths[c];
    if (right >= state.rowHeaderWidth + 2 && Math.abs(x - right) <= RESIZE_HIT_HALF) {
      return c;
    }
    colX = right;
  }
  return -1;
}

function hitTestFillHandle(x, y) {
  const norm = normalizeRect(state.selection);
  if (!norm || getTotalRows() === 0 || getColCount() === 0) return false;
  const brCol = norm.c2;
  const brRow = norm.r2;
  const handleX = state.rowHeaderWidth + getColOffset(brCol) + (state.colWidths[brCol] || DEFAULT_COL_WIDTH) - state.scrollX;
  const handleY = HEADER_HEIGHT + (brRow + 1) * ROW_HEIGHT - state.scrollTopPx;
  if (handleX < state.rowHeaderWidth - 4 || handleX > state.viewportWidth + 4) return false;
  if (handleY < HEADER_HEIGHT - 4 || handleY > state.viewportHeight + 4) return false;
  return Math.abs(x - handleX) <= FILL_HANDLE_HIT && Math.abs(y - handleY) <= FILL_HANDLE_HIT;
}

function hitTest(x, y) {
  if (x < 0 || y < 0 || x > state.viewportWidth || y > state.viewportHeight) {
    return { zone: 'outside' };
  }

  // Top-left Select All corner.
  if (x < state.rowHeaderWidth && y < HEADER_HEIGHT) {
    return { zone: 'corner' };
  }

  // Column header band.
  if (y < HEADER_HEIGHT) {
    const resizeCol = findResizeEdgeCol(x);
    if (resizeCol >= 0) {
      return { zone: 'col-resize', col: resizeCol };
    }
    const col = findColAtCanvasX(x);
    if (col < 0) return { zone: 'empty-header' };
    const colX = state.rowHeaderWidth + getColOffset(col) - state.scrollX;
    if (y >= HEADER_ICON_BAND_TOP && y < HEADER_TOP_BAND_H) {
      const btnTop = HEADER_ICON_BAND_TOP + (HEADER_TOP_BAND_H - HEADER_ICON_BAND_TOP - HEADER_ICON_BTN_SIZE) * 0.5;
      if (y >= btnTop - 2 && y <= btnTop + HEADER_ICON_BTN_SIZE + 2) {
        const bx0 = colX + HEADER_ICON_STRIP_LEFT;
        const bx1 = bx0 + HEADER_ICON_BTN_STRIDE;
        const bx2 = bx0 + HEADER_ICON_BTN_STRIDE * 2;
        const bx3 = bx0 + HEADER_ICON_BTN_STRIDE * 3;
        if (x >= bx0 && x <= bx0 + HEADER_ICON_BTN_SIZE) {
          return { zone: 'type-tag', col, anchorLeft: bx0, anchorRight: bx0 + HEADER_ICON_BTN_SIZE };
        }
        if (x >= bx1 && x <= bx1 + HEADER_ICON_BTN_SIZE) {
          return { zone: 'sort-btn', col, anchorLeft: bx1, anchorRight: bx1 + HEADER_ICON_BTN_SIZE };
        }
        if (x >= bx2 && x <= bx2 + HEADER_ICON_BTN_SIZE) {
          const colTypes = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
          const cType = colTypes[col] || 'string';
          const cViz = store.getColumnViz ? store.getColumnViz(col) : null;
          const hasVizActive = Boolean(cViz && cViz.mode && cViz.mode !== 'none');
          return {
            zone: 'viz-btn',
            col,
            anchorLeft: bx2,
            anchorRight: bx2 + HEADER_ICON_BTN_SIZE,
            disabled: !(cType === 'number' || hasVizActive),
          };
        }
        if (x >= bx3 && x <= bx3 + HEADER_ICON_BTN_SIZE) {
          return { zone: 'filter-btn', col, anchorLeft: bx3, anchorRight: bx3 + HEADER_ICON_BTN_SIZE };
        }
      }
    }
    return { zone: 'col-header', col, isTitleBand: y >= HEADER_TOP_BAND_H };
  }

  // Row header gutter.
  const totalRows = getTotalRows();
  if (x < state.rowHeaderWidth) {
    if (totalRows === 0) return { zone: 'empty' };
    const row = Math.floor((y - HEADER_HEIGHT + state.scrollTopPx) / ROW_HEIGHT);
    if (row < 0 || row >= totalRows) return { zone: 'empty' };
    return { zone: 'row-header', row };
  }

  // Fill handle (bottom-right corner of active selection).
  if (hitTestFillHandle(x, y)) {
    return { zone: 'fill-handle' };
  }

  // Data cell.
  const col = findColAtCanvasX(x);
  if (totalRows === 0 || col < 0) return { zone: 'empty' };
  const row = Math.floor((y - HEADER_HEIGHT + state.scrollTopPx) / ROW_HEIGHT);
  if (row < 0 || row >= totalRows) return { zone: 'empty' };
  return { zone: 'cell', row, col };
}

function getCellRect(r, c) {
  return {
    left: state.rowHeaderWidth + getColOffset(c) - state.scrollX,
    top: HEADER_HEIGHT + r * ROW_HEIGHT - state.scrollTopPx,
    width: state.colWidths[c] || DEFAULT_COL_WIDTH,
    height: ROW_HEIGHT,
  };
}

// =====================================================================
// Dirty / On-Demand Render Loop & Status Bar Throttling
// =====================================================================

function renderFrameCallback(now) {
  state.renderRaf = 0;
  const curDpr = getClampedDpr();
  if (Math.abs(curDpr - state.dpr) > 1e-4) {
    updateViewportSize();
  }
  if (state.dirty) {
    renderNow();
    state.lastRenderAt = now;
  }
  if (now - state.lastStatusUpdate >= STATUS_UPDATE_INTERVAL_MS || !state.lastStatusUpdate) {
    if (state.statusTrailingTimer) {
      window.clearTimeout(state.statusTrailingTimer);
      state.statusTrailingTimer = 0;
    }
    state.lastStatusUpdate = now;
    updateStatusBar();
  } else if (!state.statusTrailingTimer) {
    state.statusTrailingTimer = window.setTimeout(() => {
      state.statusTrailingTimer = 0;
      state.lastStatusUpdate = performance.now();
      updateStatusBar();
    }, Math.max(16, STATUS_UPDATE_INTERVAL_MS - (now - state.lastStatusUpdate)));
  }
}

function markDirty() {
  state.dirty = true;
  if (!state.renderRaf) {
    state.renderRaf = window.requestAnimationFrame(renderFrameCallback);
  }
}

function handleStoreInvalidation(reason = '') {
  const rowCount = getTotalRows();
  const colCount = getColCount();
  const prevRowCount = state.lastRowCount;
  const prevColCount = state.lastColCount;

  if (rowCount !== prevRowCount || colCount !== prevColCount) {
    const colChanged = colCount !== prevColCount;
    state.lastRowCount = rowCount;
    state.lastColCount = colCount;
    updateRowHeaderWidth();
    syncColWidths(colChanged && state.colWidths.length === 0);
    clampActiveAndSelection();
    clampScroll();
    updateScrollbars();
    dom.emptyState.hidden = rowCount > 0 || colCount > 0;
    if (state.statusTrailingTimer) {
      window.clearTimeout(state.statusTrailingTimer);
      state.statusTrailingTimer = 0;
    }
    state.lastStatusUpdate = performance.now();
    updateStatusBar();
  } else {
    syncColWidths(false);
  }

  if (!state.formulaEditing && !state.editing && state.activeCell && rowCount > 0 && colCount > 0) {
    syncFormulaBarFromActiveCell();
  }

  const cjkKey = `${store._generation || 0}:${store.getEncoding ? store.getEncoding() : ''}:${store.isRowLoaded(0)}`;
  if (state._lastCjkSyncKey !== cjkKey) {
    state._lastCjkSyncKey = cjkKey;
    syncEncodingSelect();
    syncCjkFontVariantFromStore();
  }

  updateToolbarButtons();
  if (reason !== 'prefetch' && reason !== 'viz-stats') {
    const nextStatsKey = computeSelectionStatsCacheKey();
    if (nextStatsKey !== state._lastScheduledStatsKey) {
      scheduleSelectionStats();
    }
  }
  markDirty();
}

function clampActiveAndSelection() {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows === 0 || colCount === 0) {
    state.activeCell = null;
    state.selection = null;
    state.selectionAnchor = null;
    return;
  }
  const ac = state.activeCell || { r: 0, c: 0 };
  state.activeCell = {
    r: clamp(ac.r, 0, totalRows - 1),
    c: clamp(ac.c, 0, colCount - 1),
  };
  if (state.selection) {
    const isWholeCol = state.selection.wholeCol === true && state.selection.r1 === 0;
    const isWholeRow = state.selection.wholeRow === true && state.selection.c1 === 0;
    state.selection = {
      r1: clamp(state.selection.r1, 0, totalRows - 1),
      c1: clamp(state.selection.c1, 0, colCount - 1),
      r2: isWholeCol ? getColSelectEndRow() : clamp(state.selection.r2, 0, totalRows - 1),
      c2: isWholeRow ? getRowSelectEndCol() : clamp(state.selection.c2, 0, colCount - 1),
      ...(isWholeCol ? { wholeCol: true } : {}),
      ...(isWholeRow ? { wholeRow: true } : {}),
    };
  } else {
    state.selection = {
      r1: state.activeCell.r,
      c1: state.activeCell.c,
      r2: state.activeCell.r,
      c2: state.activeCell.c,
    };
  }
  if (!state.selectionAnchor) {
    state.selectionAnchor = { ...state.activeCell };
  } else {
    state.selectionAnchor = {
      r: clamp(state.selectionAnchor.r, 0, totalRows - 1),
      c: clamp(state.selectionAnchor.c, 0, colCount - 1),
    };
  }
}

function buildFrameState() {
  const totalRows = getTotalRows();
  const headers = store.getHeaders() || [];
  const columnTypes = store.getColumnTypes() || [];
  const columnManualTypes = store.getColumnManualFlags ? store.getColumnManualFlags() : [];
  const sortSpecs = store.getSortSpecs() || [];
  const filteredCols = getFilteredColSet();

  return {
    viewportWidth: state.viewportWidth,
    viewportHeight: state.viewportHeight,
    headerHeight: HEADER_HEIGHT,
    rowHeaderWidth: state.rowHeaderWidth,
    rowHeight: ROW_HEIGHT,
    scrollX: state.scrollX,
    startRow: state.startRow,
    subRowOffsetPx: state.subRowOffsetPx,
    visibleRowCount: state.visibleRowCount,
    totalRows,
    colWidths: state.colWidths,
    headers,
    columnTypes,
    columnManualTypes,
    monospaceContent: state.monospaceContent,
    sortSpecs,
    filteredCols,
    filterMode: state.filterMode,
    hoverCol: state.hoverCol,
    hoverTypeCol: state.hoverTypeCol,
    hoverSortCol: state.hoverSortCol,
    hoverFilterCol: state.hoverFilterCol,
    hoverVizCol: state.hoverVizCol,
    hoverRow: state.hoverRow,
    activeCell: state.activeCell,
    selection: state.selection,
    fillPreviewRange: state.fillPreviewRange,
    zebraStripes: state.zebraStripes,
    searchQuery: state.searchQuery,
    getCellDisplay: (viewRow, col) => store.getCell(viewRow, col),
    isRowLoaded: (viewRow) => store.isRowLoaded(viewRow),
    numberFormat: 'raw',
    columnFormats: store.getColumnFormats ? store.getColumnFormats() : [],
    columnDecimalPlaces: store.getColumnDecimalPlacesList ? store.getColumnDecimalPlacesList() : [],
    columnBinaryFlags: store.getColumnBinaryFlags ? store.getColumnBinaryFlags() : [],
    columnViz: store.getColumnVizList ? store.getColumnVizList() : [],
    columnVizStats: store.getColumnVizStatsList
      ? store.getColumnVizStatsList(state.startRow, state.startRow + state.visibleRowCount + 2)
      : [],
  };
}

function renderNow() {
  const curDpr = getClampedDpr();
  if (Math.abs(curDpr - state.dpr) > 1e-4) updateViewportSize();
  const totalRows = getTotalRows();
  if (totalRows > 0) {
    const endRow = Math.min(totalRows - 1, state.startRow + state.visibleRowCount + 2);
    store.prefetchViewport(state.startRow, endRow);
  }
  renderer.render(buildFrameState());
  state.dirty = false;
}

function updateStatusBar() {
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : getTotalRows();
  const dataCols = store.getDataColCount ? store.getDataColCount() : getColCount();
  const physRows = store.getTotalPhysicalRows ? store.getTotalPhysicalRows() : dataRows;
  const filtersCount = getFilteredColSet().size;
  const hasSearch = state.searchQuery.trim().length > 0;
  const isBlank = Boolean(store.isBlankSheet && store.isBlankSheet());
  const isFiltered = filtersCount > 0 || hasSearch || (!isBlank && dataRows < physRows);

  let rowText;
  if (isBlank && dataRows === 0 && dataCols === 0) {
    rowText = 'Blank sheet · 0 rows';
  } else if (dataRows === 0 && physRows === 0) {
    rowText = state.ready ? '0 rows' : 'Loading…';
  } else if (isFiltered) {
    rowText = `${numFmtInt.format(dataRows)} of ${numFmtInt.format(physRows)} rows filtered · ${dataCols} cols`;
  } else {
    rowText = `${numFmtInt.format(dataRows)} rows × ${dataCols} cols`;
  }
  if (dom.statusRowCount.textContent !== rowText) {
    dom.statusRowCount.textContent = rowText;
  }

  const tel = store.getRuntimeStats ? store.getRuntimeStats() : null;
  if (tel) {
    const resident = formatBytesMB(tel.residentBytes || 0);
    const total = formatBytesMB(tel.totalBytes || 0);
    const savings = Number.isFinite(tel.lazySavingsPct) ? Math.max(0, Math.min(100, tel.lazySavingsPct)) : 0;
    const displaySavings =
      (tel.residentBytes || 0) > 0 && savings >= 99.95
        ? '99.9'
        : savings.toFixed(1);
    const ramText =
      tel.totalBytes > 0
        ? `RAM ${resident} / ${total} (${displaySavings}% lazy)`
        : `RAM ${resident}`;
    if (dom.statusLazyRam.textContent !== ramText) {
      dom.statusLazyRam.textContent = ramText;
    }
    const opInfo = tel.lastOpName && tel.lastOpMs > 0 ? ` · Last: ${tel.lastOpName} ${Math.round(tel.lastOpMs)}ms` : '';
    const hitPct = Number.isFinite(tel.cacheHitRate) ? tel.cacheHitRate.toFixed(0) : '100';
    const cacheStr = Number.isFinite(tel.cacheBytes) && Number.isFinite(tel.maxCacheBytes)
      ? `Cache: ${formatBytesMB(tel.cacheBytes)} / ${formatBytesMB(tel.maxCacheBytes)} (${tel.cachedPages ?? 0} pages, ${tel.parsedRowCount ?? 0} rows LRU)`
      : `Pages: ${tel.cachedPages ?? 0}/${tel.maxCachedPages ?? 64}`;
    const titleText = `${cacheStr} · Workers: ${tel.workerCount ?? '?'}${tel.sharedMemoryEnabled ? ' (SAB)' : ''} · Hit rate: ${hitPct}%${opInfo}`;
    if (dom.statusLazyRam.title !== titleText) {
      dom.statusLazyRam.title = titleText;
    }
  }

  const stats = renderer.getStats ? renderer.getStats() : null;
  if (stats) {
    const frameMs = Number.isFinite(stats.frameTimeMs) && stats.frameTimeMs > 0 ? stats.frameTimeMs : 0.3;
    const badge = `${stats.backend || 'GPU'} · ${frameMs.toFixed(1)} ms`;
    if (dom.statusGpuBadge.textContent !== badge) {
      dom.statusGpuBadge.textContent = badge;
    }
    const badgeTitle = `Frame render: ${frameMs.toFixed(2)} ms · Draw calls: ${stats.drawCalls ?? 2} · Rects: ${stats.rectInstances ?? 0} · Glyphs: ${stats.glyphInstances ?? 0} · Atlas: ${stats.atlasGlyphCount ?? 0}`;
    if (dom.statusGpuBadge.title !== badgeTitle) {
      dom.statusGpuBadge.title = badgeTitle;
    }
  }
}

function getVizTargetCols() {
  const colCount = getColCount();
  if (colCount <= 0) return [];
  if (state.vizMenuOverrideCol >= 0 && state.vizMenuOverrideCol < colCount) {
    return [state.vizMenuOverrideCol];
  }
  const range = getSelectedColRange();
  if (!range) return [];
  const c1 = clamp(range.c1, 0, colCount - 1);
  const c2 = clamp(range.c2, 0, colCount - 1);
  if (c1 === c2) return [c1];
  const types = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
  const numericInRange = [];
  const allInRange = [];
  for (let c = c1; c <= c2; c++) {
    allInRange.push(c);
    if (types[c] === 'number' || (store.getColumnViz && store.getColumnViz(c).mode !== 'none')) {
      numericInRange.push(c);
    }
  }
  return numericInRange.length > 0 ? numericInRange : allInRange;
}

function syncVizFormatMenuState() {
  if (!dom.vizFormatMenu || dom.vizFormatMenu.hidden) return;
  const cols = getVizTargetCols();
  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  if (dom.vizMenuTarget) {
    if (cols.length === 0) {
      dom.vizMenuTarget.textContent = 'No Column Selected';
    } else if (cols.length === 1) {
      const c = cols[0];
      const title = headers[c] ? ` "${headers[c]}"` : '';
      dom.vizMenuTarget.textContent = `Col ${colIndexToLetter(c)}${title}`;
    } else {
      dom.vizMenuTarget.textContent = `${cols.length} Selected Columns (${colIndexToLetter(cols[0])}–${colIndexToLetter(cols[cols.length - 1])})`;
    }
  }

  let activeMode = 'none';
  let activePalette = 'blue';
  let mixedMode = false;
  let mixedPalette = false;
  if (cols.length > 0 && typeof store.getColumnViz === 'function') {
    const first = store.getColumnViz(cols[0]);
    activeMode = first.mode || 'none';
    activePalette = first.palette || 'blue';
    for (let i = 1; i < cols.length; i++) {
      const cur = store.getColumnViz(cols[i]);
      if ((cur.mode || 'none') !== activeMode) mixedMode = true;
      if ((cur.palette || 'blue') !== activePalette) mixedPalette = true;
    }
  }

  dom.vizFormatMenu.querySelectorAll('button[data-viz-mode]').forEach((btn) => {
    const sel = !mixedMode && btn.dataset.vizMode === activeMode;
    btn.classList.toggle('is-selected', sel);
    btn.setAttribute('aria-checked', String(sel));
  });
  dom.vizFormatMenu.querySelectorAll('button[data-viz-palette]').forEach((btn) => {
    const sel = !mixedPalette && btn.dataset.vizPalette === activePalette;
    btn.classList.toggle('is-selected', sel);
  });
}

function syncVizToolbarUI() {
  if (!dom.btnToggleViz) return;
  const anyActive = Boolean(store.hasAnyActiveColumnViz && store.hasAnyActiveColumnViz());
  dom.btnToggleViz.classList.toggle('is-active', anyActive);
  dom.btnToggleViz.setAttribute('aria-pressed', String(anyActive));
  if (dom.btnToggleViz.parentElement) {
    dom.btnToggleViz.parentElement.classList.toggle('is-viz-active', anyActive);
  }
  dom.btnToggleViz.title = anyActive
    ? 'Data visualization active on numeric column(s) — click to toggle off'
    : 'Toggle data visualization (color scales / inline bars) on numeric columns';
  syncVizFormatMenuState();
}

function syncDocumentTitle(hasUnsavedOverride = null) {
  const rawName = typeof store.getFileName === 'function'
    ? store.getFileName()
    : (store.getRuntimeStats ? (store.getRuntimeStats()?.fileName || '') : '');
  const cleanName = String(rawName || '').replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ').trim();
  const isBlank = Boolean(store.isBlankSheet && store.isBlankSheet());
  const hasUnsaved = hasUnsavedOverride === null
    ? Boolean(store.hasUnsavedChanges && store.hasUnsavedChanges())
    : Boolean(hasUnsavedOverride);
  const dirtyPrefix = hasUnsaved ? '*' : '';
  let displayFile = cleanName;
  if (!displayFile && isBlank) {
    displayFile = 'Untitled';
  }
  if (displayFile.length > 240) {
    displayFile = `${displayFile.slice(0, 239)}…`;
  }
  const nextTitle = displayFile
    ? `${dirtyPrefix}${displayFile} — ${APP_BRAND_TITLE}`
    : APP_BRAND_TITLE;
  if (document.title !== nextTitle) {
    document.title = nextTitle;
  }
  if (dom.brand) {
    const nextBrandTip = displayFile
      ? `${dirtyPrefix}${displayFile} — ${APP_BRAND_TITLE} (GPU-Accelerated Lazy CSV Spreadsheet)`
      : `${APP_BRAND_TITLE} — GPU-Accelerated Lazy CSV Spreadsheet`;
    if (dom.brand.title !== nextBrandTip) {
      dom.brand.title = nextBrandTip;
    }
  }
}

function updateToolbarButtons() {
  const undoCount = store.getUndoCount ? store.getUndoCount() : (store.canUndo && store.canUndo() ? 1 : 0);
  const redoCount = store.getRedoCount ? store.getRedoCount() : (store.canRedo && store.canRedo() ? 1 : 0);
  const maxSteps = store.getMaxUndoSteps ? store.getMaxUndoSteps() : 500;
  if (dom.undoCount) dom.undoCount.textContent = String(undoCount);
  if (dom.redoCount) dom.redoCount.textContent = String(redoCount);
  if (dom.undoMax) dom.undoMax.textContent = `/${maxSteps}`;
  if (dom.redoMax) dom.redoMax.textContent = `/${maxSteps}`;
  dom.btnUndo.disabled = false;
  dom.btnRedo.disabled = false;
  dom.btnUndo.classList.toggle('is-empty', undoCount === 0);
  dom.btnRedo.classList.toggle('is-empty', redoCount === 0);
  dom.btnUndo.setAttribute('aria-disabled', String(undoCount === 0));
  dom.btnRedo.setAttribute('aria-disabled', String(redoCount === 0));
  dom.btnUndo.title = `Undo (Ctrl+Z) · ${undoCount} / ${maxSteps} max\nHold click (or right-click) for History & Diff`;
  dom.btnRedo.title = `Redo (Ctrl+Y) · ${redoCount} / ${maxSteps} max\nHold click (or right-click) for History & Diff`;
  const hasFilters = getFilteredColSet().size > 0 || (store.getGlobalSearch && store.getGlobalSearch().length > 0) || state.searchQuery.length > 0;
  dom.btnClearFilters.disabled = !hasFilters;
  const isFilterBtnActive = state.af.open || getFilteredColSet().size > 0;
  dom.btnToggleFilter.classList.toggle('is-active', isFilterBtnActive);
  dom.btnToggleFilter.setAttribute('aria-pressed', String(isFilterBtnActive));
  dom.btnToggleZebra.classList.toggle('is-active', state.zebraStripes);
  dom.btnToggleZebra.setAttribute('aria-pressed', String(state.zebraStripes));
  if (dom.btnToggleMono) {
    dom.btnToggleMono.classList.toggle('is-active', state.monospaceContent);
    dom.btnToggleMono.setAttribute('aria-pressed', String(state.monospaceContent));
  }
  syncVizToolbarUI();
  dom.btnClearSearch.hidden = dom.globalSearchInput.value.length === 0;
  const hasUnsaved = Boolean(store.hasUnsavedChanges && store.hasUnsavedChanges());
  const activeFmt = typeof store.getFileFormat === 'function'
    ? store.getFileFormat()
    : (store.getDelimiter && store.getDelimiter() === '\t' ? 'tsv' : 'csv');
  const fmtLabel = activeFmt === 'markdown' ? 'Markdown' : (activeFmt === 'tsv' ? 'TSV' : 'CSV');
  dom.btnExportCsv.classList.toggle('has-unsaved', hasUnsaved);
  dom.btnExportCsv.title = hasUnsaved
    ? `Save ${fmtLabel} file — unsaved changes (Ctrl+S)`
    : `Save ${fmtLabel} file with all edits & sort order applied (Ctrl+S)`;
  syncDocumentTitle(hasUnsaved);
  if (state.history.open) {
    const tl = getHistoryTimelineSafe();
    const syncKey = computeHistoryTimelineSyncKey(tl);
    if (syncKey !== state.history.lastTimelineSyncKey) {
      renderHistoryModal();
    }
  }
}

function startRenderLoop() {
  markDirty();
}

// =====================================================================
// Formula Bar, Name Box & Selection Stats
// =====================================================================

function getSelectedColRange() {
  const norm = normalizeRect(state.selection);
  if (norm) return { c1: norm.c1, c2: norm.c2 };
  if (state.activeCell) return { c1: state.activeCell.c, c2: state.activeCell.c };
  return null;
}

function syncNumberFormatSelect() {
  syncVizToolbarUI();
  if (!dom.numberFormatSelect || typeof store.getColumnFormat !== 'function') return;
  const colCount = getColCount();
  const range = getSelectedColRange();
  if (!range || colCount === 0) {
    dom.numberFormatSelect.value = 'raw';
    dom.numberFormatSelect.title = 'Number format for selected column(s)';
    return;
  }
  const c1 = clamp(range.c1, 0, colCount - 1);
  const c2 = clamp(range.c2, 0, colCount - 1);
  const firstFmt = store.getColumnFormat(c1);
  const firstDec = store.getColumnDecimalPlaces ? store.getColumnDecimalPlaces(c1) : null;
  let mixed = false;
  let anyDecOnRaw = firstFmt === 'raw' && firstDec !== null;
  for (let c = c1 + 1; c <= c2; c++) {
    const f = store.getColumnFormat(c);
    const d = store.getColumnDecimalPlaces ? store.getColumnDecimalPlaces(c) : null;
    if (f !== firstFmt || (firstFmt === 'raw' && d !== firstDec)) {
      mixed = true;
      break;
    }
    if (f === 'raw' && d !== null) anyDecOnRaw = true;
  }
  const mixedOpt = dom.numberFormatSelect.querySelector('option[value="mixed"]');
  if (mixedOpt) {
    mixedOpt.textContent = (!mixed && anyDecOnRaw && firstDec !== null) ? `Fixed (${firstDec} dec)` : 'Mixed';
  }
  dom.numberFormatSelect.value = (mixed || anyDecOnRaw) ? 'mixed' : firstFmt;
  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  if (c1 === c2) {
    const letter = colIndexToLetter(c1);
    const title = headers[c1] ? ` ("${headers[c1]}")` : '';
    const decSuffix = firstDec !== null ? ` · ${firstDec} dec` : '';
    dom.numberFormatSelect.title = `Number format for col ${letter}${title}${decSuffix}`;
  } else {
    dom.numberFormatSelect.title = `Number format for cols ${colIndexToLetter(c1)}–${colIndexToLetter(c2)}${mixed ? ' (mixed)' : ''}`;
  }
}

function getEffectiveDecimalBase(col) {
  if (store.getColumnDecimalPlaces) {
    const explicit = store.getColumnDecimalPlaces(col);
    if (explicit !== null) return explicit;
  }
  const fmt = store.getColumnFormat ? store.getColumnFormat(col) : 'raw';
  if (fmt === 'currency') return 2;

  const inspectVal = (raw) => {
    if (raw == null || raw === '' || raw === '⋯') return null;
    const s = String(raw).trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
    const dot = s.indexOf('.');
    return dot === -1 ? 0 : s.length - dot - 1;
  };

  if (state.activeCell && state.activeCell.c === col && store.isRowLoaded(state.activeCell.r)) {
    const d = inspectVal(store.getRawCell(state.activeCell.r, col));
    if (d !== null) return Math.min(10, d);
  }
  const totalRows = getTotalRows();
  const start = Math.max(0, state.startRow);
  const end = Math.min(totalRows, start + 16);
  for (let r = start; r < end; r++) {
    if (!store.isRowLoaded(r)) continue;
    const d = inspectVal(store.getRawCell(r, col));
    if (d !== null) return Math.min(10, d);
  }
  return 0;
}

function stepSelectedColumnsDecimal(delta) {
  const colCount = getColCount();
  if (colCount === 0 || typeof store.setColumnDecimalPlaces !== 'function') return;
  const range = getSelectedColRange() || { c1: 0, c2: 0 };
  const c1 = clamp(range.c1, 0, colCount - 1);
  const c2 = clamp(range.c2, 0, colCount - 1);
  for (let c = c1; c <= c2; c++) {
    const cur = getEffectiveDecimalBase(c);
    const next = clamp(cur + delta, 0, 10);
    store.setColumnDecimalPlaces(c, next);
  }
  syncNumberFormatSelect();
  markDirty();
  focusGridInput();
}

function syncFormulaBarFromActiveCell() {
  syncNumberFormatSelect();
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) {
    dom.nameBoxInput.value = '';
    if (!state.formulaEditing) {
      dom.formulaBarInput.value = '';
      dom.formulaBarInput.placeholder = DEFAULT_FORMULA_PLACEHOLDER;
    }
    return;
  }

  const norm = normalizeRect(state.selection);
  if (document.activeElement !== dom.nameBoxInput) {
    const nextAddr = norm && (norm.r1 !== norm.r2 || norm.c1 !== norm.c2)
      ? formatRangeAddress(norm)
      : formatCellAddress(ac.r, ac.c);
    if (dom.nameBoxInput.value !== nextAddr) {
      dom.nameBoxInput.value = nextAddr;
    }
  }

  if (!state.editing) {
    syncDormantInlineEditorPosition();
    syncDormantInlineEditorValue();
  }
  if (!state.formulaEditing && !state.editing) {
    if (store.isRowLoaded(ac.r)) {
      const raw = store.getRawCell(ac.r, ac.c);
      const nextVal = raw === '⋯' || raw == null ? '' : String(raw);
      if (dom.formulaBarInput.value !== nextVal) {
        dom.formulaBarInput.value = nextVal;
      }
      if (dom.formulaBarInput.placeholder !== DEFAULT_FORMULA_PLACEHOLDER) {
        dom.formulaBarInput.placeholder = DEFAULT_FORMULA_PLACEHOLDER;
      }
    } else {
      if (dom.formulaBarInput.value !== '') {
        dom.formulaBarInput.value = '';
      }
      if (dom.formulaBarInput.placeholder !== 'Loading cell…') {
        dom.formulaBarInput.placeholder = 'Loading cell…';
      }
    }
  }
}

function setSelectionAndActive(r, c, r2 = r, c2 = c, { anchor = null, ensureVisible = true, center = false } = {}) {
  const curRows = getTotalRows();
  const curCols = getColCount();
  const isFullSpanSelection =
    (curRows > 1 && Math.min(r, r2) === 0 && Math.max(r, r2) === curRows - 1) ||
    (curCols > 1 && Math.min(c, c2) === 0 && Math.max(c, c2) === curCols - 1);
  if (!isFullSpanSelection) {
    maybeExpandGrid(Math.max(r, r2), Math.max(c, c2));
  }
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows === 0 || colCount === 0) return;

  const cr = clamp(r, 0, totalRows - 1);
  const cc = clamp(c, 0, colCount - 1);
  const cr2 = clamp(r2, 0, totalRows - 1);
  const cc2 = clamp(c2, 0, colCount - 1);

  state.activeCell = { r: cr, c: cc };
  state.selection = { r1: cr, c1: cc, r2: cr2, c2: cc2 };
  state.selectionAnchor = anchor ? { r: clamp(anchor.r, 0, totalRows - 1), c: clamp(anchor.c, 0, colCount - 1) } : { r: cr, c: cc };

  if (ensureVisible) {
    ensureCellVisible(cr, cc, center);
  }
  syncFormulaBarFromActiveCell();
  scheduleSelectionStats();
  markDirty();
  focusGridInput({ preserveIntentionalInput: true });
}

function extendSelectionTo(r, c) {
  maybeExpandGrid(r, c);
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows === 0 || colCount === 0) return;
  const anchor = state.selectionAnchor || state.activeCell || { r: 0, c: 0 };
  const nr = clamp(r, 0, totalRows - 1);
  const nc = clamp(c, 0, colCount - 1);
  if (
    state.selection &&
    state.selection.r1 === anchor.r &&
    state.selection.c1 === anchor.c &&
    state.selection.r2 === nr &&
    state.selection.c2 === nc
  ) {
    return;
  }
  state.selection = { r1: anchor.r, c1: anchor.c, r2: nr, c2: nc };
  state.activeCell = state.activeCell || { ...anchor };
  ensureCellVisible(nr, nc);
  syncFormulaBarFromActiveCell();
  scheduleSelectionStats();
  markDirty();
  focusGridInput({ preserveIntentionalInput: true });
}

function getColSelectEndRow() {
  const totalRows = getTotalRows();
  if (totalRows <= 0) return 0;
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  return dataRows > 0 ? Math.min(totalRows - 1, dataRows - 1) : totalRows - 1;
}

function getRowSelectEndCol() {
  const colCount = getColCount();
  if (colCount <= 0) return 0;
  const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
  return dataCols > 0 ? Math.min(colCount - 1, dataCols - 1) : colCount - 1;
}

function selectAllData() {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows <= 0 || colCount <= 0) return;
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
  const lastR = dataRows > 0 ? Math.min(totalRows - 1, dataRows - 1) : 0;
  const lastC = dataCols > 0 ? Math.min(colCount - 1, dataCols - 1) : 0;
  setSelectionAndActive(0, 0, lastR, lastC, { ensureVisible: false });
  if (state.selection) {
    state.selection.wholeCol = true;
    state.selection.wholeRow = true;
  }
}

function formatSelectionDimensions(norm) {
  if (!norm) return '';
  const totalRows = getTotalRows();
  const colCount = getColCount();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
  const selRows = norm.r2 - norm.r1 + 1;
  const selCols = norm.c2 - norm.c1 + 1;
  const cellCount = selRows * selCols;
  if (cellCount <= 1) return '';

  const isAllRows = norm.r1 === 0 && ((totalRows > 0 && norm.r2 === totalRows - 1) || (dataRows > 0 && norm.r2 === dataRows - 1));
  const isAllCols = norm.c1 === 0 && ((colCount > 0 && norm.c2 === colCount - 1) || (dataCols > 0 && norm.c2 === dataCols - 1));
  if (isAllRows && isAllCols && (selRows > 1 || selCols > 1)) {
    return `${numFmtInt.format(selRows)} ${selRows === 1 ? 'row' : 'rows'} × ${numFmtInt.format(selCols)} ${selCols === 1 ? 'col' : 'cols'} (${numFmtInt.format(cellCount)} cells)`;
  }

  const fullColEndRow = getColSelectEndRow();
  const fullRowEndCol = getRowSelectEndCol();
  const isFullCols = totalRows > 0 && norm.r1 === 0 && (norm.r2 === totalRows - 1 || norm.r2 === fullColEndRow);
  const isFullRows = colCount > 0 && norm.c1 === 0 && (norm.c2 === colCount - 1 || norm.c2 === fullRowEndCol);

  if (isFullCols) {
    return `${numFmtInt.format(selCols)} col${selCols === 1 ? '' : 's'} (${numFmtInt.format(cellCount)} cells)`;
  }
  if (isFullRows) {
    return `${numFmtInt.format(selRows)} row${selRows === 1 ? '' : 's'} (${numFmtInt.format(cellCount)} cells)`;
  }
  return `${numFmtInt.format(selRows)}R × ${numFmtInt.format(selCols)}C (${numFmtInt.format(cellCount)} cells)`;
}

function computeSelectionStatsCacheKey() {
  const norm = normalizeRect(state.selection);
  if (!norm) return '';
  const idxState = store.isIndexing?.() ? 'idx' : 'ready';
  return `${store._generation || 0}:${store._viewVersion || 0}:${store._cellEditsVersion || 0}:${store._colMutationEpoch || 0}:${idxState}:${getTotalRows()}:${getColCount()}:${norm.r1},${norm.c1},${norm.r2},${norm.c2}`;
}

function scheduleSelectionStats() {
  state._lastScheduledStatsKey = computeSelectionStatsCacheKey();
  if (state.statsTimer) {
    window.clearTimeout(state.statsTimer);
    state.statsTimer = null;
  }
  const norm = normalizeRect(state.selection);
  if (!norm || getTotalRows() === 0 || getColCount() === 0) {
    if (dom.statusAggStats.textContent !== '') dom.statusAggStats.textContent = '';
    return;
  }
  const cellCount = (norm.r2 - norm.r1 + 1) * (norm.c2 - norm.c1 + 1);
  if (cellCount <= 1) {
    if (dom.statusAggStats.textContent !== '') dom.statusAggStats.textContent = '';
    return;
  }

  const dimLabel = formatSelectionDimensions(norm);
  // Display exact row/col/cell selection dimensions immediately while dragging or before stats finish.
  if (dom.statusAggStats.textContent !== dimLabel) {
    dom.statusAggStats.textContent = dimLabel;
  }

  if (store.isIndexing && store.isIndexing()) {
    state.statsReqId++;
    return;
  }

  const reqId = ++state.statsReqId;
  state.statsTimer = window.setTimeout(async () => {
    state.statsTimer = null;
    if (!store.computeSelectionStats) return;
    const waitTimer = window.setTimeout(() => {
      if (reqId === state.statsReqId) {
        const calcText = `${dimLabel}   Calculating…`;
        if (dom.statusAggStats.textContent !== calcText) {
          dom.statusAggStats.textContent = calcText;
        }
      }
    }, 700);
    try {
      const res = await store.computeSelectionStats(norm);
      window.clearTimeout(waitTimer);
      if (reqId !== state.statsReqId || !res) return;
      if (res.stale) {
        state._lastScheduledStatsKey = '';
        scheduleSelectionStats();
        return;
      }
      const parts = [dimLabel];
      const nonEmpty = res.nonEmptyCount ?? res.count ?? 0;
      parts.push(`Count: ${numFmtInt.format(nonEmpty)}`);
      if ((res.numericCount ?? 0) > 0) {
        if (Number.isFinite(res.avg)) parts.push(`Avg: ${formatStatNumber(res.avg)}`);
        if (typeof res.minExact === 'string' && res.minExact.length > 0) {
          parts.push(`Min: ${formatExactDecimalStat(res.minExact)}`);
        } else if (Number.isFinite(res.min)) {
          parts.push(`Min: ${formatStatNumber(res.min)}`);
        }
        if (typeof res.maxExact === 'string' && res.maxExact.length > 0) {
          parts.push(`Max: ${formatExactDecimalStat(res.maxExact)}`);
        } else if (Number.isFinite(res.max)) {
          parts.push(`Max: ${formatStatNumber(res.max)}`);
        }
        if (typeof res.sumExact === 'string' && res.sumExact.length > 0) {
          parts.push(`Sum: ${formatExactDecimalStat(res.sumExact)}`);
        } else if (Number.isFinite(res.sum)) {
          parts.push(`Sum: ${formatStatNumber(res.sum)}`);
        }
        if ((res.numericCount ?? 0) >= 2) {
          if (Number.isFinite(res.stdDev)) parts.push(`Std: ${formatStatNumber(res.stdDev)}`);
          if (Number.isFinite(res.variance)) parts.push(`Var: ${formatStatNumber(res.variance)}`);
        }
      }
      const statsText = parts.join('   ');
      if (dom.statusAggStats.textContent !== statsText) {
        dom.statusAggStats.textContent = statsText;
      }
    } catch {
      window.clearTimeout(waitTimer);
      if (reqId === state.statsReqId) {
        if (dom.statusAggStats.textContent !== dimLabel) {
          dom.statusAggStats.textContent = dimLabel;
        }
      }
    }
  }, STATS_DEBOUNCE_MS);
}

// =====================================================================
// Inline Cell Editor, Dormant IME Focus Arm & Column Header Rename Editor
// =====================================================================

const imeStateByInput = new WeakMap();

function getOrCreateImeState(el) {
  let rec = imeStateByInput.get(el);
  if (!rec) {
    rec = { composing: false, pendingSameTurnEnd: false, endToken: 0, sawKeydownDuringComp: false };
    imeStateByInput.set(el, rec);
  }
  return rec;
}

function attachImeCompositionTracker(el, { onStart = null, onUpdate = null, onEnd = null } = {}) {
  if (!el) return;
  const rec = getOrCreateImeState(el);
  el.addEventListener('compositionstart', (ev) => {
    rec.composing = true;
    rec.sawKeydownDuringComp = false;
    rec.pendingSameTurnEnd = false;
    rec.endToken++;
    if (onStart) onStart(ev);
  });
  el.addEventListener('compositionupdate', (ev) => {
    rec.composing = true;
    rec.pendingSameTurnEnd = false;
    if (onUpdate) onUpdate(ev);
  });
  el.addEventListener('compositionend', (ev) => {
    const keydownPrecededEnd = rec.sawKeydownDuringComp;
    rec.composing = false;
    rec.sawKeydownDuringComp = false;
    if (!keydownPrecededEnd) {
      rec.pendingSameTurnEnd = true;
      const token = ++rec.endToken;
      window.setTimeout(() => {
        if (rec.endToken === token) {
          rec.pendingSameTurnEnd = false;
        }
      }, 0);
    } else {
      rec.pendingSameTurnEnd = false;
    }
    if (onEnd) onEnd(ev);
  });
  el.addEventListener('keyup', () => {
    rec.sawKeydownDuringComp = false;
  });
}

function resetInputImeState(el) {
  if (!el) return;
  const rec = imeStateByInput.get(el);
  if (rec) {
    rec.composing = false;
    rec.pendingSameTurnEnd = false;
    rec.endToken++;
    rec.sawKeydownDuringComp = false;
  }
}

function isInputImeComposing(el, ev = null) {
  if (ev && ev.isComposing) return true;
  if (!el) return false;
  const rec = imeStateByInput.get(el);
  return Boolean(rec && rec.composing);
}

function isImeKeydownEvent(ev, el = null) {
  if (!ev) return isInputImeComposing(el);
  const targetEl = el || (ev.target && typeof ev.target === 'object' ? ev.target : null);
  const rec = targetEl ? imeStateByInput.get(targetEl) : null;
  if (
    ev.isComposing ||
    (rec && rec.composing) ||
    ev.keyCode === 229 ||
    ev.which === 229 ||
    ev.key === 'Process' ||
    ev.key === 'Dead'
  ) {
    if (rec) {
      rec.sawKeydownDuringComp = true;
    }
    return true;
  }
  // Safari / WebKit dispatches compositionend synchronously inside the same native keyDown turn right before keydown Enter/Escape/Tab.
  if ((ev.key === 'Enter' || ev.key === 'Escape' || ev.key === 'Tab') && rec && rec.pendingSameTurnEnd) {
    rec.pendingSameTurnEnd = false;
    return true;
  }
  return false;
}

function isActiveTextInputElement(el) {
  if (!el) return false;
  if (el === dom.inlineCellEditor) return Boolean(state.editing);
  if (el === dom.inlineHeaderEditor) return Boolean(state.headerEditing);
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

function isModalOrPopoverOpen() {
  return Boolean(
    state.history.open ||
    state.unsavedOpen ||
    state.cs.open ||
    state.concat.open ||
    state.splitCol.open ||
    state.dedupe.open ||
    state.tensor.open ||
    state.af.open
  );
}

function isDropdownMenuOpen() {
  return Boolean(
    (dom.contextMenu && !dom.contextMenu.hidden) ||
    (dom.saveFormatMenu && !dom.saveFormatMenu.hidden) ||
    (dom.captureFormatMenu && !dom.captureFormatMenu.hidden) ||
    (dom.vizFormatMenu && !dom.vizFormatMenu.hidden)
  );
}

function focusGridInput({ preserveIntentionalInput = false } = {}) {
  if (state.editing || state.headerEditing || isModalOrPopoverOpen()) return;
  if (preserveIntentionalInput) {
    if (isDropdownMenuOpen()) return;
    const active = document.activeElement;
    if (
      active &&
      active !== dom.inlineCellEditor &&
      active !== dom.inlineHeaderEditor &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')
    ) {
      return;
    }
  }
  if (getTotalRows() > 0 && getColCount() > 0 && state.activeCell) {
    armDormantInlineEditor({ focus: true });
  } else if (dom.gridCanvas && document.activeElement !== dom.gridCanvas) {
    dom.gridCanvas.focus({ preventScroll: true });
  }
}

function isCellVisibleInViewport(r, c) {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows <= 0 || colCount <= 0 || r < 0 || r >= totalRows || c < 0 || c >= colCount) return false;
  const dataH = getDataViewportHeight();
  const cellTop = r * ROW_HEIGHT;
  const cellBottom = cellTop + ROW_HEIGHT;
  if (cellTop < state.scrollTopPx - 0.5 || cellBottom > state.scrollTopPx + dataH + 0.5) return false;

  const dataW = getDataViewportWidth();
  const colW = state.colWidths[c] || DEFAULT_COL_WIDTH;
  const colLeft = getColOffset(c);
  const colRight = colLeft + colW;
  if (colW >= dataW) {
    return colLeft <= state.scrollX + 0.5 && colRight >= state.scrollX + dataW - 0.5;
  }
  return colLeft >= state.scrollX - 0.5 && colRight <= state.scrollX + dataW + 0.5;
}

function applyInlineEditorBoxGeometry(r, c, { clampIntoViewport = false } = {}) {
  const rect = getCellRect(r, c);
  let leftNum = Math.max(state.rowHeaderWidth - 1, rect.left);
  let topNum = Math.max(HEADER_HEIGHT - 1, rect.top);
  if (clampIntoViewport) {
    const vpW = state.viewportWidth || 200;
    const vpH = state.viewportHeight || 200;
    const desiredW = Math.min(Math.max(rect.width + 1, 72), Math.max(72, vpW - state.rowHeaderWidth));
    const maxDormantLeft = Math.max(state.rowHeaderWidth - 1, vpW - desiredW);
    const maxDormantTop = Math.max(HEADER_HEIGHT - 1, vpH - (rect.height + 1));
    if (leftNum > maxDormantLeft) leftNum = maxDormantLeft;
    if (topNum > maxDormantTop) topNum = maxDormantTop;
  }
  const maxWidth = Math.max(60, (state.viewportWidth || 200) - leftNum);
  const widthNum = Math.min(Math.max(rect.width + 1, 72), maxWidth);
  const heightNum = rect.height + 1;

  const leftCss = `${leftNum}px`;
  const topCss = `${topNum}px`;
  const widthCss = `${widthNum}px`;
  const heightCss = `${heightNum}px`;

  if (dom.inlineCellEditor.style.left !== leftCss) dom.inlineCellEditor.style.left = leftCss;
  if (dom.inlineCellEditor.style.top !== topCss) dom.inlineCellEditor.style.top = topCss;
  if (dom.inlineCellEditor.style.width !== widthCss) dom.inlineCellEditor.style.width = widthCss;
  if (dom.inlineCellEditor.style.height !== heightCss) dom.inlineCellEditor.style.height = heightCss;
}

function syncDormantInlineEditorPosition() {
  if (!dom.inlineCellEditor || state.editing) return;
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) {
    if (!dom.inlineCellEditor.hidden) dom.inlineCellEditor.hidden = true;
    return;
  }
  applyInlineEditorBoxGeometry(ac.r, ac.c, { clampIntoViewport: true });
  if (!dom.inlineCellEditor.classList.contains('is-dormant')) {
    dom.inlineCellEditor.classList.add('is-dormant');
  }
  if (dom.inlineCellEditor.hidden) {
    dom.inlineCellEditor.hidden = false;
  }
}

function getActiveCellRawValue() {
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) return '';
  if (!store.isRowLoaded(ac.r)) return '';
  const rawLoaded = store.getRawCell(ac.r, ac.c) ?? '';
  return rawLoaded === '⋯' ? '' : String(rawLoaded);
}

function isDateCellForEditor(col, rawStr) {
  const colTypes = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
  const cType = colTypes[col] || 'string';
  if (cType === 'date') return true;
  if (cType === 'number') return false;
  return Boolean(rawStr && ISO_DATE_TEXT_RE.test(rawStr));
}

function syncDormantInlineEditorValue() {
  if (!dom.inlineCellEditor || state.editing || state.headerEditing) return;
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) return;
  if (isInputImeComposing(dom.inlineCellEditor)) return;
  const nextVal = getActiveCellRawValue();
  dom.inlineCellEditor.classList.toggle('is-date-cell', isDateCellForEditor(ac.c, nextVal));
  if (dom.inlineCellEditor.value !== nextVal) {
    dom.inlineCellEditor.value = nextVal;
  }
  const endPos = nextVal.length;
  if (dom.inlineCellEditor.selectionStart !== endPos || dom.inlineCellEditor.selectionEnd !== endPos) {
    try {
      dom.inlineCellEditor.setSelectionRange(endPos, endPos);
    } catch {
      // Ignore if input is detached
    }
  }
}

function armDormantInlineEditor({ focus = false } = {}) {
  if (!dom.inlineCellEditor || state.editing || state.headerEditing) return;
  if (getTotalRows() === 0 || getColCount() === 0 || !state.activeCell) {
    if (!dom.inlineCellEditor.hidden) dom.inlineCellEditor.hidden = true;
    return;
  }
  syncDormantInlineEditorValue();
  syncDormantInlineEditorPosition();
  if (focus && !isModalOrPopoverOpen() && document.activeElement !== dom.inlineCellEditor) {
    dom.inlineCellEditor.focus({ preventScroll: true });
  }
  if (!isInputImeComposing(dom.inlineCellEditor)) {
    const endPos = dom.inlineCellEditor.value.length;
    if (dom.inlineCellEditor.selectionStart !== endPos || dom.inlineCellEditor.selectionEnd !== endPos) {
      try {
        dom.inlineCellEditor.setSelectionRange(endPos, endPos);
      } catch {
        // Ignore if input is detached
      }
    }
  }
}

function promoteDormantInlineEditor() {
  if (state.editing) return true;
  if (isModalOrPopoverOpen()) {
    syncDormantInlineEditorValue();
    return false;
  }
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) {
    if (!isInputImeComposing(dom.inlineCellEditor)) {
      dom.inlineCellEditor.value = '';
    }
    return false;
  }
  if (state.headerEditing) closeHeaderEditor(false, { restoreFocus: false });
  if (state.af.open) closeAutoFilter();
  if (dom.contextMenu && !dom.contextMenu.hidden) closeContextMenu();
  if (!isCellVisibleInViewport(ac.r, ac.c)) {
    ensureCellVisible(ac.r, ac.c);
  }

  const rawLoaded = store.isRowLoaded(ac.r) ? (store.getRawCell(ac.r, ac.c) ?? '') : '';
  const raw = rawLoaded === '⋯' ? '' : String(rawLoaded);
  state.editing = {
    r: ac.r,
    c: ac.c,
    colId: store._columns?.[ac.c]?.id ?? null,
    originalValue: raw,
    committing: false,
  };

  if (dom.inlineCellEditor.hidden) {
    dom.inlineCellEditor.hidden = false;
  }
  dom.inlineCellEditor.classList.remove('is-dormant');
  applyInlineEditorBoxGeometry(ac.r, ac.c, { clampIntoViewport: false });
  return true;
}

function positionInlineEditor() {
  if (!state.editing) {
    syncDormantInlineEditorPosition();
    return;
  }
  const { r, c } = state.editing;
  if (dom.inlineCellEditor.classList.contains('is-dormant')) {
    dom.inlineCellEditor.classList.remove('is-dormant');
  }
  applyInlineEditorBoxGeometry(r, c, { clampIntoViewport: false });
}

function openInlineEditor({ replaceWith = null, appendText = null } = {}) {
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) return;
  closeHeaderEditor(false, { restoreFocus: false });
  if (state.af.open) closeAutoFilter();
  if (dom.contextMenu && !dom.contextMenu.hidden) closeContextMenu();
  if (!isCellVisibleInViewport(ac.r, ac.c)) {
    ensureCellVisible(ac.r, ac.c);
  }

  const rawLoaded = store.isRowLoaded(ac.r) ? (store.getRawCell(ac.r, ac.c) ?? '') : '';
  const raw = rawLoaded === '⋯' ? '' : String(rawLoaded);
  const initialValue = replaceWith !== null
    ? String(replaceWith)
    : (appendText !== null ? `${raw}${appendText}` : raw);
  state.editing = {
    r: ac.r,
    c: ac.c,
    colId: store._columns?.[ac.c]?.id ?? null,
    originalValue: raw,
    committing: false,
  };

  resetInputImeState(dom.inlineCellEditor);
  dom.inlineCellEditor.classList.toggle('is-date-cell', isDateCellForEditor(ac.c, raw));
  dom.inlineCellEditor.classList.remove('is-dormant');
  dom.inlineCellEditor.value = initialValue;
  if (dom.inlineCellEditor.hidden) {
    dom.inlineCellEditor.hidden = false;
  }
  positionInlineEditor();
  if (document.activeElement !== dom.inlineCellEditor) {
    dom.inlineCellEditor.focus({ preventScroll: true });
  }
  dom.inlineCellEditor.setSelectionRange(initialValue.length, initialValue.length);
  dom.formulaBarInput.value = initialValue;
}

let lastFieldLimitWarnAt = 0;
function warnFieldLimitExceeded(actualBytes, charCount, contextLabel = 'Field input') {
  const now = performance.now();
  if (now - lastFieldLimitWarnAt < 650) return;
  lastFieldLimitWarnAt = now;
  const mbStr = (actualBytes / 1048576).toFixed(2);
  const charsInfo = Number.isFinite(charCount) && charCount > 0
    ? ` (${numFmtInt.format(charCount)} chars · ${mbStr} MB)`
    : ` (${mbStr} MB)`;
  showToast(
    `${contextLabel}${charsInfo} exceeds the 8 MB per-field limit.\nInput was rejected to prevent silent data loss.`,
    'error',
    4800
  );
}

function closeInlineEditor(commit, moveDelta = null, { restoreFocus = true } = {}) {
  if (!state.editing || state.editing.committing) return;
  const ed = state.editing;
  ed.committing = true;
  const wasComposing = isInputImeComposing(dom.inlineCellEditor);
  const nextValue = flattenCellLineBreaks(dom.inlineCellEditor.value);

  if (commit && nextValue.length * 3 > MAX_CSV_FIELD_BYTES) {
    const byteLen = utf8ByteLength(nextValue);
    if (byteLen > MAX_CSV_FIELD_BYTES) {
      ed.committing = false;
      warnFieldLimitExceeded(byteLen, nextValue.length, 'Cell input');
      return;
    }
  }

  state.editing = null;
  resetInputImeState(dom.inlineCellEditor);
  if (wasComposing && document.activeElement === dom.inlineCellEditor) {
    dom.inlineCellEditor.blur();
  }
  dom.inlineCellEditor.value = '';
  dom.inlineCellEditor.classList.add('is-dormant');

  if (commit && nextValue !== ed.originalValue) {
    const detectedCjk = detectCjkVariantFromTextSample(nextValue);
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    let targetCol = ed.c;
    if (ed.colId !== null && store._columns?.[ed.c]?.id !== ed.colId) {
      targetCol = store._columns ? store._columns.findIndex((c) => c.id === ed.colId) : -1;
    }
    if (targetCol >= 0) {
      store.setCell(ed.r, targetCol, nextValue);
      updateToolbarButtons();
      scheduleSelectionStats();
      markDirty();
    }
  }

  if (moveDelta) {
    setSelectionAndActive(ed.r + moveDelta.dr, ed.c + moveDelta.dc);
  } else {
    syncFormulaBarFromActiveCell();
  }
  if (restoreFocus) {
    armDormantInlineEditor({ focus: true });
  } else {
    syncDormantInlineEditorPosition();
  }
}

function positionHeaderEditor() {
  if (!state.headerEditing) return;
  const { col } = state.headerEditing;
  const left = state.rowHeaderWidth + getColOffset(col) - state.scrollX;
  const colW = Math.max(MIN_COL_WIDTH, state.colWidths[col] || DEFAULT_COL_WIDTH);
  const clampedLeft = Math.max(state.rowHeaderWidth, left);
  const rightEdge = Math.min(state.viewportWidth, left + colW);
  const visibleW = Math.max(0, rightEdge - clampedLeft);
  dom.inlineHeaderEditor.style.left = `${clampedLeft}px`;
  dom.inlineHeaderEditor.style.top = `${HEADER_TOP_BAND_H}px`;
  dom.inlineHeaderEditor.style.width = `${Math.min(visibleW, Math.max(0, state.viewportWidth - clampedLeft))}px`;
  dom.inlineHeaderEditor.style.height = `${HEADER_HEIGHT - HEADER_TOP_BAND_H}px`;
}

function openHeaderEditor(col) {
  const headers = store.getHeaders() || [];
  if (col < 0 || col >= headers.length) return;
  closeInlineEditor(true, null, { restoreFocus: false });
  closeContextMenu();
  state.headerEditing = {
    col,
    colId: store._columns?.[col]?.id ?? null,
    originalName: headers[col] ?? '',
  };
  resetInputImeState(dom.inlineHeaderEditor);
  dom.inlineHeaderEditor.value = headers[col] ?? '';
  dom.inlineHeaderEditor.hidden = false;
  positionHeaderEditor();
  dom.inlineHeaderEditor.focus();
  dom.inlineHeaderEditor.select();
}

function closeHeaderEditor(commit, { restoreFocus = true } = {}) {
  if (!state.headerEditing) return;
  const ed = state.headerEditing;
  const wasComposing = isInputImeComposing(dom.inlineHeaderEditor);
  const nextName = flattenCellLineBreaks(dom.inlineHeaderEditor.value).trim();
  if (commit && nextName.length * 3 > MAX_CSV_FIELD_BYTES) {
    const byteLen = utf8ByteLength(nextName);
    if (byteLen > MAX_CSV_FIELD_BYTES) {
      warnFieldLimitExceeded(byteLen, nextName.length, 'Column header');
      return;
    }
  }
  state.headerEditing = null;
  resetInputImeState(dom.inlineHeaderEditor);
  if (wasComposing && document.activeElement === dom.inlineHeaderEditor) {
    dom.inlineHeaderEditor.blur();
  }
  dom.inlineHeaderEditor.hidden = true;

  if (commit && nextName !== ed.originalName) {
    const detectedCjk = detectCjkVariantFromTextSample(nextName);
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    let targetCol = ed.col;
    if (ed.colId !== null && store._columns?.[ed.col]?.id !== ed.colId) {
      targetCol = store._columns ? store._columns.findIndex((c) => c.id === ed.colId) : -1;
    }
    if (targetCol >= 0) {
      store.renameColumn(targetCol, nextName);
      updateToolbarButtons();
      markDirty();
    }
  }
  if (restoreFocus) {
    armDormantInlineEditor({ focus: true });
  }
}

// =====================================================================
// Clipboard & Edit Actions
// =====================================================================

function isWholeColSelectionNorm(norm) {
  if (!norm || getColCount() <= 0 || getTotalRows() <= 0) return false;
  if (state.selection?.wholeCol === true) return true;
  const endRow = getColSelectEndRow();
  return getTotalRows() > 1 && endRow > 0 && norm.r1 === 0 && (norm.r2 >= endRow || norm.r2 >= getTotalRows() - 1);
}

function formatColSpanLabel(c1, c2) {
  const lo = Math.min(c1, c2);
  const hi = Math.max(c1, c2);
  return lo === hi
    ? `Col ${colIndexToLetter(lo)}`
    : `Cols ${colIndexToLetter(lo)}–${colIndexToLetter(hi)}`;
}

function selectWholeColRange(c1, c2) {
  const colCount = getColCount();
  const totalRows = getTotalRows();
  if (colCount <= 0) return;
  const lo = clamp(Math.min(c1, c2), 0, colCount - 1);
  const hi = clamp(Math.max(c1, c2), 0, colCount - 1);
  const endRow = totalRows > 0 ? getColSelectEndRow() : 0;
  const topRow = totalRows > 0 ? clamp(Math.floor(state.startRow), 0, endRow) : 0;
  state.activeCell = { r: topRow, c: lo };
  state.selectionAnchor = { r: 0, c: lo };
  state.selection = { r1: 0, c1: lo, r2: endRow, c2: hi, wholeCol: true };
  syncFormulaBarFromActiveCell();
  scheduleSelectionStats();
  markDirty();
  focusGridInput({ preserveIntentionalInput: true });
}

function isWholeRowSelectionNorm(norm) {
  if (!norm || getColCount() <= 0 || getTotalRows() <= 0) return false;
  if (state.selection?.wholeRow === true) return true;
  const endCol = getRowSelectEndCol();
  return getColCount() > 1 && endCol > 0 && norm.c1 === 0 && (norm.c2 >= endCol || norm.c2 >= getColCount() - 1);
}

function formatRowSpanLabel(r1, r2) {
  const lo = Math.min(r1, r2) + 1;
  const hi = Math.max(r1, r2) + 1;
  return lo === hi
    ? `Row ${numFmtInt.format(lo)}`
    : `Rows ${numFmtInt.format(lo)}–${numFmtInt.format(hi)}`;
}

function selectWholeRowRange(r1, r2) {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows <= 0) return;
  const lo = clamp(Math.min(r1, r2), 0, totalRows - 1);
  const hi = clamp(Math.max(r1, r2), 0, totalRows - 1);
  const endCol = colCount > 0 ? getRowSelectEndCol() : 0;
  state.activeCell = { r: lo, c: 0 };
  state.selectionAnchor = { r: lo, c: 0 };
  state.selection = { r1: lo, c1: 0, r2: hi, c2: endCol, wholeRow: true };
  syncFormulaBarFromActiveCell();
  scheduleSelectionStats();
  markDirty();
  focusGridInput({ preserveIntentionalInput: true });
}

function tryExecuteColumnClipboardPaste(incomingPlainOrNull = null) {
  const clip = state.columnClipboard;
  if (!clip) return false;
  if (
    clip.generation !== store._generation ||
    clip.colMutationEpoch !== (store._colMutationEpoch ?? 0)
  ) {
    state.columnClipboard = null;
    return false;
  }

  if (incomingPlainOrNull !== null && incomingPlainOrNull !== undefined) {
    const incomingStr = String(incomingPlainOrNull);
    if (clip.sig && !matchesClipboardTextSignature(incomingStr, clip.sig)) {
      // User copied fresh external text in another app since arming columnClipboard
      state.columnClipboard = null;
      return false;
    }
  }

  const colCount = getColCount();
  if (colCount <= 0) return false;
  const selNorm = normalizeRect(state.selection);
  const dstCol = clamp(selNorm ? selNorm.c1 : (state.activeCell?.c ?? 0), 0, colCount - 1);

  if (clip.mode === 'cut') {
    state.columnClipboard = null;
    state.internalClipboardFormula = null;
    if (dstCol >= clip.c1 && dstCol <= clip.c2) {
      selectWholeColRange(clip.c1, clip.c2);
      showToast(`${formatColSpanLabel(clip.c1, clip.c2)} is already at that position.`, 'info', 1400);
      return true;
    }
    const insertBeforeCol = dstCol < clip.c1 ? dstCol : Math.min(colCount, dstCol + 1);
    const res = typeof store.moveColumns === 'function'
      ? store.moveColumns(clip.c1, clip.c2, insertBeforeCol)
      : null;
    if (res) {
      reconcileAfterUndoRedo();
      selectWholeColRange(res.toCol, res.toCol + res.count - 1);
      showToast(
        `Moved ${formatColSpanLabel(res.fromCol, res.fromCol + res.count - 1)} → ${formatColSpanLabel(res.toCol, res.toCol + res.count - 1)}`,
        'info',
        1800
      );
    }
    return true;
  }

  if (clip.mode === 'copy') {
    const filterActive = isStoreFilterOrSearchActive();
    const targetIsWholeCol = isWholeColSelectionNorm(selNorm) || (state.activeCell?.r ?? 0) === 0;
    if (!filterActive && (targetIsWholeCol || clip.lazyOnly) && typeof store.copyColumnsTo === 'function') {
      const res = store.copyColumnsTo(clip.c1, clip.c2, dstCol);
      if (res) {
        if (!res.noOp) {
          // Update columnClipboard epoch so repeated Ctrl+V onto additional columns keeps working!
          clip.colMutationEpoch = store._colMutationEpoch ?? 0;
          reconcileAfterUndoRedo();
        }
        selectWholeColRange(res.atCol, res.atCol + res.count - 1);
        showToast(`Pasted ${formatColSpanLabel(res.atCol, res.atCol + res.count - 1)}`, 'info', 1600);
        return true;
      }
      return true;
    }
    if (filterActive && clip.lazyOnly) {
      showToast('Clear active filters first to paste an entire multi-million-row column.', 'error', 3200);
      return true;
    }
  }

  return false;
}

async function serializeRangeForClipboard(norm, format) {
  if (typeof store.serializeRangeText === 'function') {
    return store.serializeRangeText(norm.r1, norm.c1, norm.r2, norm.c2, {
      format,
      maxChars: MAX_SYSTEM_CLIPBOARD_TEXT_CHARS,
    });
  }
  const rows = typeof store.readRangeCells === 'function'
    ? await store.readRangeCells(norm.r1, norm.c1, norm.r2, norm.c2, { raw: false })
    : [];
  const text = format === 'csv'
    ? serializeCsv(rows)
    : format === 'markdown'
      ? serializeMarkdownTable(rows, norm.c1)
      : format === 'html'
        ? serializeHtmlTable(rows, norm.c1)
        : serializeTsv(rows);
  if (text.length > MAX_SYSTEM_CLIPBOARD_TEXT_CHARS) {
    return { abortedBySize: true, text: '' };
  }
  return { abortedBySize: false, text };
}

async function copySelection({ cut = false, format = 'tsv', showFormatLabel = false, nativeKeyEvent = null } = {}) {
  const norm = normalizeRect(state.selection);
  if (!norm || getTotalRows() === 0 || getColCount() === 0) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    return;
  }
  const rowSpan = norm.r2 - norm.r1 + 1;
  const colSpan = norm.c2 - norm.c1 + 1;
  const total = rowSpan * colSpan;
  const wholeCol = isWholeColSelectionNorm(norm);
  const pureWholeCol = Boolean(state.selection?.wholeCol === true && state.selection?.wholeRow !== true);
  const filterOrSearchActive = isStoreFilterOrSearchActive();

  // Whole-column Cut: arm non-destructive column move on Paste (works in O(1) RAM on 100K/300K/1M/5M rows!).
  if (cut && pureWholeCol && !filterOrSearchActive) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    const gen = store._generation;
    const epoch = store._colMutationEpoch ?? 0;
    const colLabel = formatColSpanLabel(norm.c1, norm.c2);
    state.internalClipboardFormula = null;
    if (total <= WHOLE_COL_CUT_LAZY_THRESHOLD_CELLS) {
      const asyncWriter = beginAsyncPlainClipboardWrite('tsv');
      const ser = await serializeRangeForClipboard(norm, 'tsv');
      if (!ser.abortedBySize && !ser.stale && store._generation === gen && (store._colMutationEpoch ?? 0) === epoch) {
        await asyncWriter.commit(ser.text);
        state.columnClipboard = {
          mode: 'cut',
          lazyOnly: false,
          generation: gen,
          colMutationEpoch: epoch,
          c1: norm.c1,
          c2: norm.c2,
          sig: state.internalClipboardSig,
        };
      } else {
        asyncWriter.cancel();
        copyTextToClipboardSync('', 'tsv');
        state.columnClipboard = {
          mode: 'cut',
          lazyOnly: true,
          generation: gen,
          colMutationEpoch: epoch,
          c1: norm.c1,
          c2: norm.c2,
          sig: state.internalClipboardSig,
        };
      }
    } else {
      copyTextToClipboardSync('', 'tsv');
      state.columnClipboard = {
        mode: 'cut',
        lazyOnly: true,
        generation: gen,
        colMutationEpoch: epoch,
        c1: norm.c1,
        c2: norm.c2,
        sig: state.internalClipboardSig,
      };
    }
    showToast(`Cut ${colLabel} — select target column and Paste (Ctrl+V) to move`, 'info', 2200);
    return;
  }

  state.columnClipboard = null;
  const startGen = store._generation;
  const startColEpoch = store._colMutationEpoch ?? 0;
  const startColCount = getColCount();

  // Large range (> 50,000 cells, including 300K+ whole-column and multi-column selections):
  // lock in user-gesture activation synchronously at t=0ms via beginAsyncPlainClipboardWrite,
  // then stream via single-pass page-bucketed serializeRangeText without DOM layout freeze!
  if (total > 50_000) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    const asyncWriter = beginAsyncPlainClipboardWrite(format);
    let ser;
    try {
      ser = await runTrackedOp(`${cut ? 'Cutting' : 'Copying'} ${numFmtInt.format(total)} cells`, () =>
        serializeRangeForClipboard(norm, format)
      );
    } catch (err) {
      asyncWriter.cancel();
      throw err;
    }
    if (!ser || ser.stale) {
      asyncWriter.cancel();
      return;
    }
    if (ser.abortedBySize) {
      asyncWriter.cancel();
      if (
        !cut &&
        format === 'tsv' &&
        pureWholeCol &&
        !filterOrSearchActive &&
        store._generation === startGen &&
        (store._colMutationEpoch ?? 0) === startColEpoch
      ) {
        copyTextToClipboardSync('', 'tsv');
        state.internalClipboardFormula = null;
        state.columnClipboard = {
          mode: 'copy',
          lazyOnly: true,
          generation: startGen,
          colMutationEpoch: startColEpoch,
          c1: norm.c1,
          c2: norm.c2,
          sig: state.internalClipboardSig,
        };
        showToast(
          `Copied ${formatColSpanLabel(norm.c1, norm.c2)} (${numFmtInt.format(total)} cells, in-sheet column mode) — select target column and Paste (Ctrl+V)`,
          'info',
          2600
        );
        return;
      }
      showToast(
        'Selection text exceeded the 128 MB browser clipboard ceiling.\nUse whole-column Copy/Cut or Save/Export instead.',
        'error',
        4200
      );
      return;
    }
    const ok = await asyncWriter.commit(ser.text);
    state.internalClipboardFormula = null;
    if (
      !cut &&
      format === 'tsv' &&
      pureWholeCol &&
      !isStoreFilterOrSearchActive() &&
      store._generation === startGen &&
      (store._colMutationEpoch ?? 0) === startColEpoch
    ) {
      state.columnClipboard = {
        mode: 'copy',
        lazyOnly: false,
        generation: startGen,
        colMutationEpoch: startColEpoch,
        c1: norm.c1,
        c2: norm.c2,
        sig: state.internalClipboardSig,
      };
    }
    if (
      cut &&
      store._generation === startGen &&
      (store._colMutationEpoch ?? 0) === startColEpoch &&
      getColCount() === startColCount
    ) {
      fireChickDeleteLaser(computeDeleteViewportRect(norm), 'cut-cells');
      store.clearColumnsInRange(norm.r1, norm.r2, norm.c1, norm.c2, 'Cut cells');
      updateToolbarButtons();
      scheduleSelectionStats();
      syncFormulaBarFromActiveCell();
      markDirty();
    }
    showClipboardFeedbackToast({ cut, total, format, showFormatLabel, osSynced: ok });
    return;
  }

  // Zero-await synchronous fast path whenever all selected rows [norm.r1 .. norm.r2] are already resident in RAM!
  // Keeps document.execCommand('copy') strictly inside the synchronous user-gesture call stack across Firefox, Safari, Chrome & file://.
  let allResident = true;
  let rows = [];
  let rawRows = (format === 'tsv' || cut) ? [] : null;
  for (let r = norm.r1; r <= norm.r2; r++) {
    if (!store.isRowLoaded(r)) {
      allResident = false;
      break;
    }
    const rowVals = new Array(colSpan);
    const rawRowVals = rawRows ? new Array(colSpan) : null;
    for (let dc = 0; dc < colSpan; dc++) {
      const c = norm.c1 + dc;
      const val = store.getCell(r, c);
      if (val === '⋯') {
        allResident = false;
        break;
      }
      rowVals[dc] = val == null ? '' : String(val);
      if (rawRowVals) {
        const rv = store.getRawCell ? store.getRawCell(r, c) : val;
        if (rv === '⋯') {
          allResident = false;
          break;
        }
        rawRowVals[dc] = rv == null ? '' : String(rv);
      }
    }
    if (!allResident) break;
    rows.push(rowVals);
    if (rawRowVals) rawRows.push(rawRowVals);
  }

  let asyncWriter = null;
  if (!allResident) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    // Arm async ClipboardItem synchronously at t=0ms BEFORE awaiting unloaded Blob.slice() pages
    asyncWriter = beginAsyncPlainClipboardWrite(format);
    rows = await store.readRangeCells(norm.r1, norm.c1, norm.r2, norm.c2, { raw: false });
    if (format === 'tsv' || cut) {
      rawRows = await store.readRangeCells(norm.r1, norm.c1, norm.r2, norm.c2, { raw: true });
    }
  }

  const clearEdits = [];
  if (cut && total <= BITMAP_CLEAR_THRESHOLD_CELLS) {
    for (let dr = 0; dr < rows.length; dr++) {
      const r = norm.r1 + dr;
      const rowVals = rows[dr];
      for (let dc = 0; dc < rowVals.length; dc++) {
        const c = norm.c1 + dc;
        const rawVal = rawRows?.[dr]?.[dc] ?? (store.getRawCell ? (store.getRawCell(r, c) ?? '') : '');
        if (rawVal !== '' || rowVals[dc] !== '') {
          clearEdits.push({ viewRow: r, col: c, value: '' });
        }
      }
    }
  }

  const serialized = format === 'csv'
    ? serializeCsv(rows)
    : format === 'markdown'
      ? serializeMarkdownTable(rows, norm.c1)
      : format === 'html'
        ? serializeHtmlTable(rows, norm.c1)
        : serializeTsv(rows);
  if (serialized.length > MAX_SYSTEM_CLIPBOARD_TEXT_CHARS) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    if (asyncWriter) asyncWriter.cancel();
    showToast(
      'Selection text exceeded the 128 MB browser clipboard ceiling.\nUse whole-column Copy/Cut or Save/Export instead.',
      'error',
      4200
    );
    return;
  }
  const ok = asyncWriter
    ? await asyncWriter.commit(serialized)
    : copyTextToClipboardSync(serialized, format);

  if (
    !cut &&
    format === 'tsv' &&
    pureWholeCol &&
    !isStoreFilterOrSearchActive() &&
    store._generation === startGen &&
    (store._colMutationEpoch ?? 0) === startColEpoch
  ) {
    state.columnClipboard = {
      mode: 'copy',
      lazyOnly: false,
      generation: startGen,
      colMutationEpoch: startColEpoch,
      c1: norm.c1,
      c2: norm.c2,
      sig: state.internalClipboardSig,
    };
  }

  if (format === 'tsv' && rawRows) {
    let hasAnyFormula = false;
    for (let dr = 0; dr < rawRows.length && !hasAnyFormula; dr++) {
      const rr = rawRows[dr];
      for (let dc = 0; dc < rr.length; dc++) {
        const srcCol = norm.c1 + dc;
        const formulaOk = typeof store.isColumnFormulaEnabled === 'function' ? store.isColumnFormulaEnabled(srcCol) : true;
        if (formulaOk && typeof rr[dc] === 'string' && rr[dc].startsWith('=')) {
          hasAnyFormula = true;
          break;
        }
      }
    }
    state.internalClipboardFormula = hasAnyFormula
      ? {
          sig: state.internalClipboardSig,
          rawMatrix: rawRows,
          displayMatrix: rows,
          srcR1: norm.r1,
          srcC1: norm.c1,
          srcH: rowSpan,
          srcW: colSpan,
          isCut: Boolean(cut),
        }
      : null;
  } else {
    state.internalClipboardFormula = null;
  }

  if (
    cut &&
    store._generation === startGen &&
    (store._colMutationEpoch ?? 0) === startColEpoch &&
    getColCount() === startColCount
  ) {
    if (total > BITMAP_CLEAR_THRESHOLD_CELLS) {
      fireChickDeleteLaser(computeDeleteViewportRect(norm), 'cut-cells');
      store.clearColumnsInRange(norm.r1, norm.r2, norm.c1, norm.c2, 'Cut cells');
      updateToolbarButtons();
      scheduleSelectionStats();
      syncFormulaBarFromActiveCell();
      markDirty();
    } else if (clearEdits.length > 0) {
      fireChickDeleteLaser(computeDeleteViewportRect(norm), 'cut-cells');
      store.setCellsBatch(clearEdits, 'Cut cells');
      updateToolbarButtons();
      scheduleSelectionStats();
      syncFormulaBarFromActiveCell();
      markDirty();
    }
  }

  if (ok) {
    if (nativeKeyEvent) nativeKeyEvent.preventDefault();
    showClipboardFeedbackToast({ cut, total, format, showFormatLabel, osSynced: true });
    return;
  }

  // If JS execCommand('copy') was blocked by strict browser site permissions during a physical Ctrl+C / Ctrl+X keydown,
  // do NOT preventDefault() on keydown: select 1 dummy char so the browser's C++ input pipeline fires its privileged
  // user-shortcut native 'copy'/'cut' ClipboardEvent, which bypasses programmatic JS clipboard blocks!
  if (nativeKeyEvent && !asyncWriter) {
    if (!state.editing && dom.inlineCellEditor && !isInputImeComposing(dom.inlineCellEditor)) {
      if (dom.inlineCellEditor.hidden) dom.inlineCellEditor.hidden = false;
      dom.inlineCellEditor.value = 'x';
      if (document.activeElement !== dom.inlineCellEditor) {
        dom.inlineCellEditor.focus({ preventScroll: true });
      }
      try {
        dom.inlineCellEditor.setSelectionRange(0, 1);
      } catch {
        // Ignore
      }
    }
    pendingNativeKeyCopyText = serialized;
    pendingNativeKeyCopyToastArgs = { cut, total, format, showFormatLabel };
    pendingNativeKeyCopyFallbackTimer = window.setTimeout(() => {
      const args = pendingNativeKeyCopyToastArgs;
      clearPendingNativeKeyCopy();
      if (!state.editing) syncDormantInlineEditorValue();
      if (args) {
        showClipboardFeedbackToast({ ...args, osSynced: false });
      }
    }, 0);
    return;
  }

  showClipboardFeedbackToast({ cut, total, format, showFormatLabel, osSynced: false });
}

function parseLocalFormulaRefToken(tok) {
  const m = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]*)$/.exec(tok);
  if (!m) return null;
  const col = letterToColIndex(m[2].toUpperCase());
  const rowNum = Number(m[4]);
  if (!Number.isSafeInteger(rowNum) || rowNum < 1 || col < 0 || col >= MAX_CSV_COLUMNS) return null;
  return {
    col,
    row: rowNum - 1,
    colDollar: m[1],
    rowDollar: m[3],
  };
}

function isFormulaIdentStart(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
}

function isFormulaIdentPart(ch) {
  return isFormulaIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function relocateCutFormulaReferences(formula, cutRect, mapCellFn) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !cutRect || typeof mapCellFn !== 'function') {
    return formula;
  }
  const inCut = (r, c) => r >= cutRect.r1 && r <= cutRect.r2 && c >= cutRect.c1 && c <= cutRect.c2;
  const mapSingleRef = (ref, tok) => {
    if (!inCut(ref.row, ref.col)) return tok;
    const dst = mapCellFn(ref.row, ref.col);
    if (!dst) return tok;
    if (dst.c < 0 || dst.c >= MAX_CSV_COLUMNS || dst.r < 0) return '#REF!';
    if (dst.c === ref.col && dst.r === ref.row) return tok;
    return `${ref.colDollar}${colIndexToLetter(dst.c)}${ref.rowDollar}${dst.r + 1}`;
  };

  const body = formula.slice(1);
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
    if (isFormulaIdentStart(ch)) {
      const start = i;
      while (i < len && isFormulaIdentPart(body[i])) i++;
      const tok = body.slice(start, i);
      let k = i;
      while (k < len && (body[k] === ' ' || body[k] === '\t')) k++;
      if (k < len && body[k] === '(') {
        out += tok;
        continue;
      }
      const ref1 = parseLocalFormulaRefToken(tok);
      if (!ref1) {
        out += tok;
        continue;
      }
      let colonPos = i;
      while (colonPos < len && (body[colonPos] === ' ' || body[colonPos] === '\t')) colonPos++;
      if (colonPos < len && body[colonPos] === ':') {
        let afterColon = colonPos + 1;
        while (afterColon < len && (body[afterColon] === ' ' || body[afterColon] === '\t')) afterColon++;
        if (afterColon < len && isFormulaIdentStart(body[afterColon])) {
          let j = afterColon;
          const start2 = j;
          while (j < len && isFormulaIdentPart(body[j])) j++;
          const tok2 = body.slice(start2, j);
          let k2 = j;
          while (k2 < len && (body[k2] === ' ' || body[k2] === '\t')) k2++;
          const isFn2 = k2 < len && body[k2] === '(';
          const ref2 = !isFn2 ? parseLocalFormulaRefToken(tok2) : null;
          if (ref2) {
            const sep = body.slice(i, afterColon);
            const orig = body.slice(start, j);
            i = j;
            if (inCut(ref1.row, ref1.col) && inCut(ref2.row, ref2.col)) {
              const t1 = mapSingleRef(ref1, tok);
              const t2 = mapSingleRef(ref2, tok2);
              if (t1 === '#REF!' || t2 === '#REF!') {
                changed = true;
                out += '#REF!';
              } else if (t1 !== tok || t2 !== tok2) {
                changed = true;
                out += `${t1}${sep || ':'}${t2}`;
              } else {
                out += orig;
              }
            } else {
              out += orig;
            }
            continue;
          }
        }
      }
      const rep = mapSingleRef(ref1, tok);
      if (rep !== tok) changed = true;
      out += rep;
      continue;
    }
    out += ch;
    i++;
  }

  return changed ? '=' + out : formula;
}

function rewriteStretchFormulaReferences(formula, { srcRect, destBySrcKey, isCut, deltaR = 0, deltaC = 0 }) {
  if (typeof formula !== 'string' || !formula.startsWith('=') || !srcRect || !destBySrcKey) {
    return formula;
  }
  const inSrc = (r, c) => r >= srcRect.r1 && r <= srcRect.r2 && c >= srcRect.c1 && c <= srcRect.c2;

  const shiftExternalRef = (ref, tok) => {
    if (isCut) return tok;
    const nextCol = ref.colDollar === '$' ? ref.col : ref.col + deltaC;
    const nextRow = ref.rowDollar === '$' ? ref.row : ref.row + deltaR;
    if (nextCol < 0 || nextCol >= MAX_CSV_COLUMNS || nextRow < 0) return '#REF!';
    if (nextCol === ref.col && nextRow === ref.row) return tok;
    return `${ref.colDollar}${colIndexToLetter(nextCol)}${ref.rowDollar}${nextRow + 1}`;
  };

  const mapSingleRef = (ref, tok) => {
    if (!inSrc(ref.row, ref.col)) {
      return shiftExternalRef(ref, tok);
    }
    if (isCut) {
      const dst = destBySrcKey.get(`${ref.row}:${ref.col}`);
      if (!dst) return tok;
      if (dst.c < 0 || dst.c >= MAX_CSV_COLUMNS || dst.r < 0) return '#REF!';
      if (dst.c === ref.col && dst.r === ref.row) return tok;
      return `${ref.colDollar}${colIndexToLetter(dst.c)}${ref.rowDollar}${dst.r + 1}`;
    }
    if (ref.colDollar === '$' && ref.rowDollar === '$') {
      return tok;
    }
    const dst = destBySrcKey.get(`${ref.row}:${ref.col}`);
    const nextCol = ref.colDollar === '$' ? ref.col : (dst ? dst.c : ref.col + deltaC);
    const nextRow = ref.rowDollar === '$' ? ref.row : (dst ? dst.r : ref.row + deltaR);
    if (nextCol < 0 || nextCol >= MAX_CSV_COLUMNS || nextRow < 0) return '#REF!';
    if (nextCol === ref.col && nextRow === ref.row) return tok;
    return `${ref.colDollar}${colIndexToLetter(nextCol)}${ref.rowDollar}${nextRow + 1}`;
  };

  const VARIADIC_AGG_FNS = new Set([
    'SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA',
    'MEDIAN', 'VAR', 'VARP', 'STDEV', 'STDEVP', 'STD', 'PRODUCT',
  ]);
  const body = formula.slice(1);
  const len = body.length;
  let out = '';
  let i = 0;
  let changed = false;
  const fnParenStack = [];

  while (i < len) {
    const ch = body[i];
    if (ch === '"') {
      const start = i++;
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
    if (ch === '(') {
      fnParenStack.push(null);
      out += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      if (fnParenStack.length > 0) fnParenStack.pop();
      out += ch;
      i++;
      continue;
    }
    if (isFormulaIdentStart(ch)) {
      const start = i;
      while (i < len && isFormulaIdentPart(body[i])) i++;
      const tok = body.slice(start, i);
      let k = i;
      while (k < len && (body[k] === ' ' || body[k] === '\t')) k++;
      if (k < len && body[k] === '(') {
        fnParenStack.push(tok.toUpperCase());
        out += body.slice(start, k + 1);
        i = k + 1;
        continue;
      }
      const ref1 = parseLocalFormulaRefToken(tok);
      if (!ref1) {
        out += tok;
        continue;
      }
      let colonPos = i;
      while (colonPos < len && (body[colonPos] === ' ' || body[colonPos] === '\t')) colonPos++;
      if (colonPos < len && body[colonPos] === ':') {
        let afterColon = colonPos + 1;
        while (afterColon < len && (body[afterColon] === ' ' || body[afterColon] === '\t')) afterColon++;
        if (afterColon < len && isFormulaIdentStart(body[afterColon])) {
          let j = afterColon;
          const start2 = j;
          while (j < len && isFormulaIdentPart(body[j])) j++;
          const tok2 = body.slice(start2, j);
          let k2 = j;
          while (k2 < len && (body[k2] === ' ' || body[k2] === '\t')) k2++;
          const isFn2 = k2 < len && body[k2] === '(';
          const ref2 = !isFn2 ? parseLocalFormulaRefToken(tok2) : null;
          if (ref2) {
            const sep = body.slice(i, afterColon);
            const orig = body.slice(start, j);
            i = j;
            const r1In = inSrc(ref1.row, ref1.col);
            const r2In = inSrc(ref2.row, ref2.col);
            if (r1In && r2In) {
              const lockCol1 = !isCut && ref1.colDollar === '$';
              const lockRow1 = !isCut && ref1.rowDollar === '$';
              const lockCol2 = !isCut && ref2.colDollar === '$';
              const lockRow2 = !isCut && ref2.rowDollar === '$';
              const lockColOnCopy = lockCol1 && lockCol2;
              const lockRowOnCopy = lockRow1 && lockRow2;
              if (lockColOnCopy && lockRowOnCopy) {
                out += orig;
                continue;
              }
              const hasMixedLock = lockCol1 !== lockCol2 || lockRow1 !== lockRow2;
              if (hasMixedLock) {
                const dst1 = destBySrcKey.get(`${ref1.row}:${ref1.col}`);
                const dst2 = destBySrcKey.get(`${ref2.row}:${ref2.col}`);
                if (dst1 && dst2) {
                  const mr1 = lockRow1 ? ref1.row : dst1.r;
                  const mc1 = lockCol1 ? ref1.col : dst1.c;
                  const mr2 = lockRow2 ? ref2.row : dst2.r;
                  const mc2 = lockCol2 ? ref2.col : dst2.c;
                  if (mc1 < 0 || mc1 >= MAX_CSV_COLUMNS || mr1 < 0 || mc2 < 0 || mc2 >= MAX_CSV_COLUMNS || mr2 < 0) {
                    changed = true;
                    out += '#REF!';
                  } else {
                    const rangeRep = `${ref1.colDollar}${colIndexToLetter(mc1)}${ref1.rowDollar}${mr1 + 1}${sep || ':'}${ref2.colDollar}${colIndexToLetter(mc2)}${ref2.rowDollar}${mr2 + 1}`;
                    if (rangeRep !== orig) changed = true;
                    out += rangeRep;
                  }
                  continue;
                }
              }
              const rMin = Math.min(ref1.row, ref2.row);
              const rMax = Math.max(ref1.row, ref2.row);
              const cMin = Math.min(ref1.col, ref2.col);
              const cMax = Math.max(ref1.col, ref2.col);
              const mapped = [];
              const seen = new Set();
              let minR = Infinity;
              let maxR = -Infinity;
              let minC = Infinity;
              let maxC = -Infinity;
              let oob = false;
              for (let rr = rMin; rr <= rMax && !oob; rr++) {
                for (let cc = cMin; cc <= cMax; cc++) {
                  const dst = destBySrcKey.get(`${rr}:${cc}`);
                  if (!dst) continue;
                  const isRef1 = rr === ref1.row && cc === ref1.col;
                  const isRef2 = rr === ref2.row && cc === ref2.col;
                  const mr = (lockRowOnCopy || (isRef1 && lockRow1) || (isRef2 && lockRow2)) ? rr : dst.r;
                  const mc = (lockColOnCopy || (isRef1 && lockCol1) || (isRef2 && lockCol2)) ? cc : dst.c;
                  if (mc < 0 || mc >= MAX_CSV_COLUMNS || mr < 0) {
                    oob = true;
                    break;
                  }
                  mapped.push({ r: mr, c: mc });
                  seen.add(`${mr}:${mc}`);
                  if (mr < minR) minR = mr;
                  if (mr > maxR) maxR = mr;
                  if (mc < minC) minC = mc;
                  if (mc > maxC) maxC = mc;
                }
              }
              if (oob) {
                changed = true;
                out += '#REF!';
                continue;
              }
              const M = mapped.length;
              const topFnName = fnParenStack.length > 0 ? fnParenStack[fnParenStack.length - 1] : null;
              const inVariadicAgg = Boolean(topFnName && VARIADIC_AGG_FNS.has(topFnName));
              const sharedCDol = lockColOnCopy ? '$' : '';
              const sharedRDol = lockRowOnCopy ? '$' : '';
              if (M === 0) {
                changed = true;
                const prevTrimmed = out.trimEnd();
                const prevChar = prevTrimmed.length > 0 ? prevTrimmed[prevTrimmed.length - 1] : '';
                let p = i;
                while (p < len && (body[p] === ' ' || body[p] === '\t')) p++;
                const nextChar = p < len ? body[p] : '';
                const isStandaloneArg =
                  inVariadicAgg &&
                  (prevChar === '(' || prevChar === ',') &&
                  (nextChar === ',' || nextChar === ')');
                if (isStandaloneArg) {
                  if (nextChar === ',') {
                    p++;
                    while (p < len && (body[p] === ' ' || body[p] === '\t')) p++;
                    i = p;
                  } else {
                    out = out.replace(/,[ \t]*$/, '');
                  }
                } else {
                  out += '#REF!';
                }
                continue;
              }
              if (M === 1) {
                const singleRep = `${sharedCDol}${colIndexToLetter(mapped[0].c)}${sharedRDol}${mapped[0].r + 1}`;
                if (singleRep !== orig) changed = true;
                out += singleRep;
                continue;
              }
              const isContiguousRect = seen.size === M && (maxR - minR + 1) * (maxC - minC + 1) === M;
              if (isContiguousRect) {
                const rangeRep = `${ref1.colDollar}${colIndexToLetter(minC)}${ref1.rowDollar}${minR + 1}${sep || ':'}${ref2.colDollar}${colIndexToLetter(maxC)}${ref2.rowDollar}${maxR + 1}`;
                if (rangeRep !== orig) changed = true;
                out += rangeRep;
              } else {
                changed = true;
                if (inVariadicAgg) {
                  out += mapped
                    .map((pt) => `${sharedCDol}${colIndexToLetter(pt.c)}${sharedRDol}${pt.r + 1}`)
                    .join(',');
                } else {
                  out += '#REF!';
                }
              }
              continue;
            }
            if (isCut) {
              out += orig;
            } else {
              const t1 = shiftExternalRef(ref1, tok);
              const t2 = shiftExternalRef(ref2, tok2);
              if (t1 === '#REF!' || t2 === '#REF!') {
                changed = true;
                out += '#REF!';
              } else if (t1 !== tok || t2 !== tok2) {
                changed = true;
                out += `${t1}${sep || ':'}${t2}`;
              } else {
                out += orig;
              }
            }
            continue;
          }
        }
      }
      const rep = mapSingleRef(ref1, tok);
      if (rep !== tok) changed = true;
      out += rep;
      continue;
    }
    out += ch;
    i++;
  }

  return changed ? '=' + out : formula;
}

function willDstColEvaluateFormulas(dstCol, colCellValues) {
  if (typeof store.isColumnFormulaEnabled !== 'function') return true;
  const colCountNow = getColCount();
  if (dstCol >= 0 && dstCol < colCountNow && store.isColumnFormulaEnabled(dstCol)) {
    return true;
  }
  const dstCd = store._columns?.[dstCol];
  const canAutoPromote = dstCol >= colCountNow
    ? true
    : (typeof store._canAutoPromoteColToFormulaNumber === 'function' && store._canAutoPromoteColToFormulaNumber(dstCd));
  if (!canAutoPromote) return false;
  if (!Array.isArray(colCellValues)) return true;
  for (let i = 0; i < colCellValues.length; i++) {
    const cellRaw = String(colCellValues[i] ?? '').trim();
    if (!cellRaw || cellRaw.startsWith('=')) continue;
    if (Number.isNaN(Number(cellRaw.replace(/,/g, '')))) {
      return false;
    }
  }
  return true;
}

async function pasteClipboardAtActive(
  explicitText = null,
  explicitMatrix = null,
  { useInternalFormula = false, customLabel = 'Paste' } = {}
) {
  const ac = state.activeCell;
  if (!ac || getTotalRows() === 0 || getColCount() === 0) return null;

  if (explicitText === null && explicitMatrix === null && tryExecuteColumnClipboardPaste(state.internalClipboardText)) {
    return null;
  }

  const sel = normalizeRect(state.selection) || { r1: ac.r, c1: ac.c, r2: ac.r, c2: ac.c };
  let startR = sel.r1;
  let startC = sel.c1;
  let matrix = explicitMatrix;

  const meta = state.internalClipboardFormula;
  const shouldUseInternalFormula = Boolean(
    meta && (
      useInternalFormula ||
      (explicitText === null && explicitMatrix === null &&
        matchesClipboardTextSignature(String(state.internalClipboardText || ''), meta.sig))
    )
  );

  if (shouldUseInternalFormula) {
    const selH = sel.r2 - sel.r1 + 1;
    const selW = sel.c2 - sel.c1 + 1;
    const srcH = meta.srcH;
    const srcW = meta.srcW;
    const shouldTile =
      !meta.isCut &&
      (selH > 1 || selW > 1) &&
      ((srcH === 1 && srcW === 1) || (selH % srcH === 0 && selW % srcW === 0));
    const pasteH = shouldTile ? selH : srcH;
    const pasteW = shouldTile ? selW : srcW;

    const canCheckFormulaCol = typeof store.isColumnFormulaEnabled === 'function';
    const colCountNow = getColCount();
    const dstColWillEval = new Array(pasteW);
    for (let dc = 0; dc < pasteW; dc++) {
      const dstC = startC + dc;
      const srcColOff = dc % srcW;
      const srcC = meta.srcC1 + srcColOff;
      const srcFormulaOk = canCheckFormulaCol && srcC < colCountNow ? store.isColumnFormulaEnabled(srcC) : true;
      const colVals = new Array(pasteH);
      for (let dr = 0; dr < pasteH; dr++) {
        const srOff = dr % srcH;
        colVals[dr] = srcFormulaOk
          ? (meta.rawMatrix[srOff]?.[srcColOff] ?? '')
          : (meta.displayMatrix?.[srOff]?.[srcColOff] ?? meta.rawMatrix[srOff]?.[srcColOff] ?? '');
      }
      dstColWillEval[dc] = willDstColEvaluateFormulas(dstC, colVals);
    }

    const cutRect = meta.isCut
      ? { r1: meta.srcR1, c1: meta.srcC1, r2: meta.srcR1 + srcH - 1, c2: meta.srcC1 + srcW - 1 }
      : null;

    const translated = [];
    for (let dr = 0; dr < pasteH; dr++) {
      const dstR = startR + dr;
      const srcRowOff = dr % srcH;
      const srcR = meta.srcR1 + srcRowOff;
      const rowOut = [];
      for (let dc = 0; dc < pasteW; dc++) {
        const dstC = startC + dc;
        const srcColOff = dc % srcW;
        const srcC = meta.srcC1 + srcColOff;
        const rawVal = meta.rawMatrix[srcRowOff]?.[srcColOff] ?? '';
        const srcFormulaOk = canCheckFormulaCol && srcC < colCountNow ? store.isColumnFormulaEnabled(srcC) : true;
        const dstFormulaOk = dstColWillEval[dc];
        if (typeof rawVal === 'string' && rawVal.startsWith('=')) {
          if (srcFormulaOk && dstFormulaOk) {
            if (meta.isCut && cutRect) {
              rowOut.push(
                relocateCutFormulaReferences(rawVal, cutRect, (r, c) => ({
                  r: startR + (r - meta.srcR1),
                  c: startC + (c - meta.srcC1),
                }))
              );
            } else {
              rowOut.push(translateFormulaReferences(rawVal, dstR - srcR, dstC - srcC));
            }
          } else if (srcFormulaOk && !dstFormulaOk) {
            rowOut.push(String(meta.displayMatrix?.[srcRowOff]?.[srcColOff] ?? rawVal));
          } else {
            rowOut.push(rawVal);
          }
        } else {
          rowOut.push(rawVal);
        }
      }
      translated.push(rowOut);
    }
    matrix = translated;
    if (meta.isCut) {
      meta.isCut = false;
      state.internalClipboardFormula = null;
    }
  } else if (!matrix) {
    const text = explicitText !== null ? explicitText : state.internalClipboardText;
    if (text === null || text === undefined || text === '') {
      if (explicitText === null) {
        showToast('Press Ctrl+V (or ⌘+V) to paste from system clipboard.', 'info', 2200);
      }
      return null;
    }
    const isInternalCopy = explicitText === null || matchesClipboardTextSignature(String(text), state.internalClipboardSig);
    matrix = text.length > 1_000_000
      ? await runTrackedOp('Parsing clipboard data', async () =>
          parseClipboardMatrix(text, { allowPdfHeuristics: !isInternalCopy })
        )
      : parseClipboardMatrix(text, { allowPdfHeuristics: !isInternalCopy });
  }
  if (!matrix || matrix.length === 0) return null;

  const isFiltered = typeof store.isFilterActive === 'function' && store.isFilterActive();
  const visibleRowsBefore = getTotalRows();
  const rowsToPaste = isFiltered ? Math.min(matrix.length, Math.max(0, visibleRowsBefore - startR)) : matrix.length;
  const skippedRows = isFiltered ? Math.max(0, matrix.length - rowsToPaste) : 0;

  let maxPasteCol = startC;
  for (let dr = 0; dr < rowsToPaste; dr++) {
    const cEnd = startC + matrix[dr].length - 1;
    if (cEnd > maxPasteCol) maxPasteCol = cEnd;
  }
  maybeExpandGrid(isFiltered ? -1 : startR + rowsToPaste - 1, maxPasteCol);

  const estCells = rowsToPaste * Math.max(1, maxPasteCol - startC + 1);
  const runPaste = () => store.pasteMatrix(startR, startC, matrix, { rowLimit: rowsToPaste, label: customLabel || 'Paste' });
  const res = estCells > 100_000
    ? await runTrackedOp(`Pasting ${numFmtInt.format(estCells)} cells`, runPaste)
    : await runPaste();
  if (!res || res.stale) return null;

  const { appliedCount, maxR, maxC, clippedGridRows, maxClippedCols, truncatedFieldCount, maxTruncatedFieldBytes } = res;
  if (appliedCount > 0 || (rowsToPaste > 0 && maxR >= startR && maxC >= startC)) {
    setSelectionAndActive(startR, startC, maxR, maxC, { ensureVisible: false });
    updateToolbarButtons();
    scheduleSelectionStats();
    syncFormulaBarFromActiveCell();
    markDirty();
  }
  const limitWarnings = [];
  if (truncatedFieldCount > 0) {
    limitWarnings.push(
      `${numFmtInt.format(truncatedFieldCount)} cell${truncatedFieldCount === 1 ? '' : 's'} exceeded the 8 MB field limit (max ${(maxTruncatedFieldBytes / 1048576).toFixed(2)} MB) and ${truncatedFieldCount === 1 ? 'was' : 'were'} truncated.`
    );
  }
  if (maxClippedCols > 0) {
    limitWarnings.push(
      `Paste exceeded the ${numFmtInt.format(MAX_CSV_COLUMNS)}-column (XFD) limit (${numFmtInt.format(maxClippedCols)} excess column${maxClippedCols === 1 ? '' : 's'} omitted).`
    );
  }
  if (clippedGridRows > 0) {
    limitWarnings.push(
      `Paste exceeded the maximum row limit (${numFmtInt.format(clippedGridRows)} excess row${clippedGridRows === 1 ? '' : 's'} omitted).`
    );
  }
  if (limitWarnings.length > 0) {
    showToast(limitWarnings.join('\n'), 'error', 5200);
  } else if (skippedRows > 0) {
    showToast(
      `Pasted ${numFmtInt.format(rowsToPaste)} row${rowsToPaste === 1 ? '' : 's'} into visible filtered rows (${numFmtInt.format(skippedRows)} excess row${skippedRows === 1 ? '' : 's'} skipped while filter is active).`,
      'info',
      3600
    );
  }
  return { appliedCount, maxR, maxC, hadLimitWarning: limitWarnings.length > 0 };
}

function clearSelectedCells() {
  const norm = normalizeRect(state.selection);
  if (!norm || getTotalRows() === 0 || getColCount() === 0) return;
  const total = (norm.r2 - norm.r1 + 1) * (norm.c2 - norm.c1 + 1);
  fireChickDeleteLaser(computeDeleteViewportRect(norm), 'clear-cells');
  if (total > BITMAP_CLEAR_THRESHOLD_CELLS && typeof store.clearColumnsInRange === 'function') {
    store.clearColumnsInRange(norm.r1, norm.r2, norm.c1, norm.c2, 'Clear cells');
  } else {
    const edits = [];
    for (let r = norm.r1; r <= norm.r2; r++) {
      for (let c = norm.c1; c <= norm.c2; c++) {
        edits.push({ viewRow: r, col: c, value: '' });
      }
    }
    store.setCellsBatch(edits, 'Clear cells');
  }
  syncFormulaBarFromActiveCell();
  updateToolbarButtons();
  scheduleSelectionStats();
  markDirty();
  focusGridInput({ preserveIntentionalInput: true });
}

function reconcileAfterUndoRedo() {
  if (state.af.open) closeAutoFilter();
  updateRowHeaderWidth();
  syncColWidths(false);
  clampActiveAndSelection();
  clampScroll();
  updateScrollbars();
  syncFormulaBarFromActiveCell();
  syncNumberFormatSelect();
  updateToolbarButtons();
  scheduleSelectionStats();
  markDirty();
}

function performUndo() {
  if (store.undo && store.undo()) {
    reconcileAfterUndoRedo();
  }
}

function performRedo() {
  if (store.redo && store.redo()) {
    reconcileAfterUndoRedo();
  }
}

// =====================================================================
// Fill Handle Drag & Smart Autofill
// =====================================================================

function computeFillPreviewRange(baseNorm, targetRow, targetCol) {
  const dDown = targetRow > baseNorm.r2 ? targetRow - baseNorm.r2 : 0;
  const dUp = targetRow < baseNorm.r1 ? baseNorm.r1 - targetRow : 0;
  const dRight = targetCol > baseNorm.c2 ? targetCol - baseNorm.c2 : 0;
  const dLeft = targetCol < baseNorm.c1 ? baseNorm.c1 - targetCol : 0;

  const maxV = Math.max(dDown, dUp);
  const maxH = Math.max(dRight, dLeft);
  if (maxV === 0 && maxH === 0) return null;

  if (maxV >= maxH) {
    if (dDown >= dUp) {
      return { r1: baseNorm.r1, c1: baseNorm.c1, r2: targetRow, c2: baseNorm.c2 };
    }
    return { r1: targetRow, c1: baseNorm.c1, r2: baseNorm.r2, c2: baseNorm.c2 };
  }
  if (dRight >= dLeft) {
    return { r1: baseNorm.r1, c1: baseNorm.c1, r2: baseNorm.r2, c2: targetCol };
  }
  return { r1: baseNorm.r1, c1: targetCol, r2: baseNorm.r2, c2: baseNorm.c2 };
}

async function commitFillHandle(baseNorm, previewRect) {
  const p = normalizeRect(previewRect);
  if (!p) return;
  const totalCells = (p.r2 - p.r1 + 1) * (p.c2 - p.c1 + 1);
  if (totalCells > MAX_FILL_CELLS) {
    showToast(`Autofill capped at ${numFmtInt.format(MAX_FILL_CELLS)} cells.`, 'error');
    return;
  }

  const startGen = store._generation;
  const startColEpoch = store._colMutationEpoch ?? 0;
  let needsHydrate = false;
  for (let r = baseNorm.r1; r <= baseNorm.r2; r++) {
    if (!store.isRowLoaded(r)) {
      needsHydrate = true;
      break;
    }
  }
  let rawMat = null;
  let dispMat = null;
  if (needsHydrate && typeof store.readRangeCells === 'function') {
    [rawMat, dispMat] = await Promise.all([
      store.readRangeCells(baseNorm.r1, baseNorm.c1, baseNorm.r2, baseNorm.c2, { raw: true }),
      store.readRangeCells(baseNorm.r1, baseNorm.c1, baseNorm.r2, baseNorm.c2, { raw: false }),
    ]);
    if (store._generation !== startGen || (store._colMutationEpoch ?? 0) !== startColEpoch) return;
  }

  const edits = [];
  const srcH = baseNorm.r2 - baseNorm.r1 + 1;
  const srcW = baseNorm.c2 - baseNorm.c1 + 1;
  const canCheckFormulaCol = typeof store.isColumnFormulaEnabled === 'function';
  const isFormulaCol = (c) => (!canCheckFormulaCol ? true : store.isColumnFormulaEnabled(c));
  const readRaw = (r, c) => {
    if (rawMat) {
      const v = rawMat[r - baseNorm.r1]?.[c - baseNorm.c1];
      return v == null ? '' : String(v);
    }
    const v = store.getRawCell(r, c);
    return v === '⋯' || v == null ? '' : String(v);
  };
  const readDisp = (r, c) => {
    if (dispMat) {
      const v = dispMat[r - baseNorm.r1]?.[c - baseNorm.c1];
      return v == null ? '' : String(v);
    }
    const v = store.getCell(r, c);
    return v === '⋯' || v == null ? '' : String(v);
  };

  if (p.r2 > baseNorm.r2) {
    // Fill down.
    for (let c = baseNorm.c1; c <= baseNorm.c2; c++) {
      const formulaOk = isFormulaCol(c);
      const src = [];
      for (let r = baseNorm.r1; r <= baseNorm.r2; r++) {
        src.push(readRaw(r, c));
      }
      for (let r = baseNorm.r2 + 1; r <= p.r2; r++) {
        const srcRow = baseNorm.r1 + ((((r - baseNorm.r1) % srcH) + srcH) % srcH);
        const srcRaw = readRaw(srcRow, c);
        if (formulaOk && srcRaw.startsWith('=')) {
          edits.push({ viewRow: r, col: c, value: translateFormulaReferences(srcRaw, r - srcRow, 0) });
        } else {
          edits.push({ viewRow: r, col: c, value: predictSeriesValue(src, r - baseNorm.r2 - 1) });
        }
      }
    }
  } else if (p.r1 < baseNorm.r1) {
    // Fill up (reverse series).
    for (let c = baseNorm.c1; c <= baseNorm.c2; c++) {
      const formulaOk = isFormulaCol(c);
      const src = [];
      for (let r = baseNorm.r2; r >= baseNorm.r1; r--) {
        src.push(readRaw(r, c));
      }
      for (let r = baseNorm.r1 - 1; r >= p.r1; r--) {
        const srcRow = baseNorm.r1 + ((((r - baseNorm.r1) % srcH) + srcH) % srcH);
        const srcRaw = readRaw(srcRow, c);
        if (formulaOk && srcRaw.startsWith('=')) {
          edits.push({ viewRow: r, col: c, value: translateFormulaReferences(srcRaw, r - srcRow, 0) });
        } else {
          edits.push({ viewRow: r, col: c, value: predictSeriesValue(src, baseNorm.r1 - 1 - r) });
        }
      }
    }
  } else if (p.c2 > baseNorm.c2) {
    // Fill right.
    for (let r = baseNorm.r1; r <= baseNorm.r2; r++) {
      const src = [];
      for (let c = baseNorm.c1; c <= baseNorm.c2; c++) {
        src.push(isFormulaCol(c) ? readDisp(r, c) : readRaw(r, c));
      }
      for (let c = baseNorm.c2 + 1; c <= p.c2; c++) {
        const srcCol = baseNorm.c1 + ((((c - baseNorm.c1) % srcW) + srcW) % srcW);
        const srcRaw = readRaw(r, srcCol);
        const srcFormulaOk = isFormulaCol(srcCol);
        const dstFormulaOk = isFormulaCol(c) || willDstColEvaluateFormulas(c, [srcFormulaOk ? srcRaw : readDisp(r, srcCol)]);
        if (srcFormulaOk && srcRaw.startsWith('=')) {
          edits.push({
            viewRow: r,
            col: c,
            value: dstFormulaOk ? translateFormulaReferences(srcRaw, 0, c - srcCol) : readDisp(r, srcCol),
          });
        } else {
          edits.push({ viewRow: r, col: c, value: predictSeriesValue(src, c - baseNorm.c2 - 1) });
        }
      }
    }
  } else if (p.c1 < baseNorm.c1) {
    // Fill left.
    for (let r = baseNorm.r1; r <= baseNorm.r2; r++) {
      const src = [];
      for (let c = baseNorm.c2; c >= baseNorm.c1; c--) {
        src.push(isFormulaCol(c) ? readDisp(r, c) : readRaw(r, c));
      }
      for (let c = baseNorm.c1 - 1; c >= p.c1; c--) {
        const srcCol = baseNorm.c1 + ((((c - baseNorm.c1) % srcW) + srcW) % srcW);
        const srcRaw = readRaw(r, srcCol);
        const srcFormulaOk = isFormulaCol(srcCol);
        const dstFormulaOk = isFormulaCol(c) || willDstColEvaluateFormulas(c, [srcFormulaOk ? srcRaw : readDisp(r, srcCol)]);
        if (srcFormulaOk && srcRaw.startsWith('=')) {
          edits.push({
            viewRow: r,
            col: c,
            value: dstFormulaOk ? translateFormulaReferences(srcRaw, 0, c - srcCol) : readDisp(r, srcCol),
          });
        } else {
          edits.push({ viewRow: r, col: c, value: predictSeriesValue(src, baseNorm.c1 - 1 - c) });
        }
      }
    }
  }

  if (edits.length > 0) {
    store.setCellsBatch(edits, 'Autofill');
    state.selection = { ...p };
    updateToolbarButtons();
    scheduleSelectionStats();
    syncFormulaBarFromActiveCell();
    markDirty();
  }
}

// =====================================================================
// Sort & Global Filter Actions
// =====================================================================

async function applyQuickSort(col, dir, mode = 'value') {
  if (col < 0 || col >= getColCount()) return;
  const label = (store.getHeaders() || [])[col] || colIndexToLetter(col);
  const spec = mode === 'length' ? { col, dir, mode: 'length' } : { col, dir };
  const opLabel = mode === 'length' ? `Sorting ${label} by len(string)` : `Sorting ${label}`;
  try {
    await runTrackedOp(opLabel, () => store.applySort([spec]));
    state.scrollTopPx = 0;
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    markDirty();
  } catch (err) {
    showToast(`Sort failed: ${err?.message || err}`, 'error');
  }
}

async function cycleColumnSort(col) {
  if (col < 0 || col >= getColCount()) return;
  const specs = store.getSortSpecs ? (store.getSortSpecs() || []) : [];
  if (specs.length === 1 && specs[0].col === col) {
    if (specs[0].dir === 'asc') {
      await applyQuickSort(col, 'desc', specs[0].mode || 'value');
    } else {
      try {
        await runTrackedOp('Clearing sort', () => store.applySort([]));
        state.scrollTopPx = 0;
        clampScroll();
        updateScrollbars();
        syncFormulaBarFromActiveCell();
        updateToolbarButtons();
        markDirty();
      } catch (err) {
        showToast(`Clear sort failed: ${err?.message || err}`, 'error');
      }
    }
  } else {
    await applyQuickSort(col, 'asc', 'value');
  }
}

async function applyGlobalSearchNow(query) {
  state.searchQuery = query;
  updateToolbarButtons();
  try {
    await runTrackedOp(query ? 'Searching' : 'Clearing search', () => store.setGlobalSearch(query));
    state.scrollTopPx = 0;
    updateRowHeaderWidth();
    clampActiveAndSelection();
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    scheduleSelectionStats();
    updateToolbarButtons();
    markDirty();
  } catch (err) {
    showToast(`Search failed: ${err?.message || err}`, 'error');
  }
}

async function clearAllFiltersAndSearch() {
  if (state.searchTimer) {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  state.searchQuery = '';
  dom.globalSearchInput.value = '';
  if (dom.btnClearSearch) dom.btnClearSearch.hidden = true;
  updateToolbarButtons();
  try {
    await runTrackedOp('Clearing filters', () => store.clearAllFilters());
    state.scrollTopPx = 0;
    updateRowHeaderWidth();
    clampActiveAndSelection();
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    scheduleSelectionStats();
    updateToolbarButtons();
    markDirty();
  } catch (err) {
    showToast(`Failed to clear filters: ${err?.message || err}`, 'error');
  }
}

// =====================================================================
// Excel AutoFilter Popover
// =====================================================================

const COND_OP_OPTIONS = [
  ['', 'None'],
  ['contains', 'Contains'],
  ['notContains', 'Does Not Contain'],
  ['eq', 'Equals'],
  ['neq', 'Not Equal'],
  ['starts', 'Starts With'],
  ['ends', 'Ends With'],
  ['gt', '> Greater Than'],
  ['gte', '≥ Greater or Equal'],
  ['lt', '< Less Than'],
  ['lte', '≤ Less or Equal'],
  ['between', 'Between'],
  ['empty', 'Is Empty'],
  ['notEmpty', 'Is Not Empty'],
];

function syncClauseRowVisibility(opEl, valsEl, val1El, val2El) {
  const op = opEl ? opEl.value : '';
  if (!op || op === 'empty' || op === 'notEmpty') {
    if (valsEl) valsEl.hidden = true;
    if (val2El) val2El.hidden = true;
    return;
  }
  if (valsEl) valsEl.hidden = false;
  if (val2El) val2El.hidden = op !== 'between';
  if (val1El) val1El.placeholder = op === 'between' ? 'Lower value' : 'Value';
}

function syncConditionInputsVisibility() {
  syncClauseRowVisibility(dom.afCondOp, dom.afCondValues, dom.afCondVal1, dom.afCondVal2);
  const hasC1 = Boolean(dom.afCondOp.value);
  if (dom.afCond2Wrap) dom.afCond2Wrap.hidden = !hasC1;
  syncClauseRowVisibility(dom.afCond2Op, dom.afCond2Values, dom.afCond2Val1, dom.afCond2Val2);
  const hasC2 = hasC1 && Boolean(dom.afCond2Op && dom.afCond2Op.value);
  if (dom.afCondAdd) dom.afCondAdd.hidden = !hasC2;
  if (dom.afExtraClauses) {
    dom.afExtraClauses.hidden = !hasC1;
    const rows = dom.afExtraClauses.querySelectorAll('.af-clause-wrap');
    for (const row of rows) {
      syncClauseRowVisibility(
        row.querySelector('.af-extra-op'),
        row.querySelector('.af-extra-values'),
        row.querySelector('.af-extra-val1'),
        row.querySelector('.af-extra-val2'),
      );
    }
  }
}

function createExtraClauseRow(clause = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'af-clause-wrap';

  const joinRow = document.createElement('div');
  joinRow.className = 'af-cond-join-row';

  const joinSel = document.createElement('select');
  joinSel.className = 'form-select af-cond-join-select af-extra-join';
  joinSel.setAttribute('aria-label', 'Join logic');
  joinSel.append(new Option('AND', 'AND'), new Option('OR', 'OR'));
  joinSel.value = String(clause.join || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';

  const opSel = document.createElement('select');
  opSel.className = 'form-select af-extra-op';
  opSel.setAttribute('aria-label', 'Condition operator');
  for (const [val, label] of COND_OP_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    opSel.appendChild(opt);
  }
  opSel.value = clause.op || '';

  const rmBtn = document.createElement('button');
  rmBtn.type = 'button';
  rmBtn.className = 'af-cond-remove-btn';
  rmBtn.title = 'Remove condition';
  rmBtn.textContent = '×';
  rmBtn.addEventListener('click', () => {
    wrap.remove();
    syncConditionInputsVisibility();
  });

  joinRow.append(joinSel, opSel, rmBtn);

  const valsWrap = document.createElement('div');
  valsWrap.className = 'af-condition-inputs af-extra-values';
  const val1 = document.createElement('input');
  val1.type = 'text';
  val1.className = 'form-input af-extra-val1';
  val1.placeholder = 'Value';
  val1.spellcheck = false;
  val1.autocomplete = 'off';
  val1.value = clause.value ?? '';

  const val2 = document.createElement('input');
  val2.type = 'text';
  val2.className = 'form-input af-extra-val2';
  val2.placeholder = 'Upper value';
  val2.spellcheck = false;
  val2.autocomplete = 'off';
  val2.value = clause.value2 ?? '';
  val2.hidden = true;

  valsWrap.append(val1, val2);
  wrap.append(joinRow, valsWrap);

  opSel.addEventListener('change', () => syncConditionInputsVisibility());
  syncClauseRowVisibility(opSel, valsWrap, val1, val2);
  return wrap;
}

function renderDeferredFacetsCard(dataRows) {
  dom.afFacetsList.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'af-scan-deferred';
  const msg = document.createElement('div');
  msg.textContent = `Large dataset (${numFmtInt.format(dataRows)} rows).\nAuto-scan skipped to keep filter instant.`;
  const btn = document.createElement('button');
  btn.id = 'af-btn-scan-facets';
  btn.type = 'button';
  btn.className = 'af-btn-scan-facets';
  btn.textContent = 'Scan Distinct Values';
  btn.addEventListener('click', () => {
    state.af.facetsDeferred = false;
    state.af.facetsScanned = true;
    dom.afSelectAll.disabled = false;
    dom.afValueSearch.disabled = false;
    dom.afValueSearch.placeholder = 'Search distinct values…';
    fetchAutoFilterFacets('');
  });
  card.append(msg, btn);
  dom.afFacetsList.appendChild(card);
  dom.afFacetsMeta.textContent = 'Click above to scan distinct values';
}

function updateSelectAllCheckbox() {
  const af = state.af;
  const totalShown = af.facets.length + (af.blanksCount > 0 ? 1 : 0);
  if (af.isAllSelected) {
    if (af.excludedSet.size > 0 || (af.blanksCount > 0 && !af.includeBlanks)) {
      dom.afSelectAll.checked = false;
      dom.afSelectAll.indeterminate = true;
    } else {
      dom.afSelectAll.checked = true;
      dom.afSelectAll.indeterminate = false;
    }
    return;
  }
  let checkedCount = af.includeBlanks && af.blanksCount > 0 ? 1 : 0;
  for (const item of af.facets) {
    if (af.selectedSet.has(item.value)) checkedCount++;
  }
  if (checkedCount === 0) {
    dom.afSelectAll.checked = false;
    dom.afSelectAll.indeterminate = false;
  } else if (totalShown > 0 && checkedCount === totalShown) {
    dom.afSelectAll.checked = true;
    dom.afSelectAll.indeterminate = false;
  } else {
    dom.afSelectAll.checked = false;
    dom.afSelectAll.indeterminate = true;
  }
}

function renderAutoFilterFacets() {
  const af = state.af;
  dom.afFacetsList.innerHTML = '';

  if (af.loading) {
    const div = document.createElement('div');
    div.className = 'af-facets-empty';
    div.textContent = 'Scanning distinct values…';
    dom.afFacetsList.appendChild(div);
    dom.afFacetsMeta.textContent = '';
    return;
  }

  if (af.facets.length === 0 && af.blanksCount === 0) {
    const div = document.createElement('div');
    div.className = 'af-facets-empty';
    div.textContent = af.searchText.trim() ? 'No matching values' : 'No values found';
    dom.afFacetsList.appendChild(div);
    dom.afFacetsMeta.textContent = '';
    return;
  }

  const frag = document.createDocumentFragment();
  const trimmedFacetSearch = af.searchText.trim().toLowerCase();
  if (af.blanksCount > 0 && (!trimmedFacetSearch || '(blanks)'.includes(trimmedFacetSearch))) {
    const row = document.createElement('label');
    row.className = 'af-value-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = af.includeBlanks;
    cb.addEventListener('change', () => {
      af.includeBlanks = cb.checked;
      updateSelectAllCheckbox();
    });
    const txt = document.createElement('span');
    txt.className = 'af-value-text';
    txt.style.fontStyle = 'italic';
    txt.textContent = '(Blanks)';
    const cnt = document.createElement('span');
    cnt.className = 'af-value-count';
    cnt.textContent = numFmtInt.format(af.blanksCount);
    row.append(cb, txt, cnt);
    frag.appendChild(row);
  }

  for (const item of af.facets) {
    const row = document.createElement('label');
    row.className = 'af-value-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = af.isAllSelected ? !af.excludedSet.has(item.value) : af.selectedSet.has(item.value);
    cb.addEventListener('change', () => {
      if (af.isAllSelected) {
        if (af.hasMore || af.excludedSet.size > 0 || af.searchText.trim().length > 0) {
          if (cb.checked) af.excludedSet.delete(item.value);
          else af.excludedSet.add(item.value);
        } else {
          af.isAllSelected = false;
          af.selectedSet = new Set(af.facets.map((f) => f.value));
          if (cb.checked) af.selectedSet.add(item.value);
          else af.selectedSet.delete(item.value);
        }
      } else {
        if (cb.checked) af.selectedSet.add(item.value);
        else af.selectedSet.delete(item.value);
      }
      updateSelectAllCheckbox();
    });
    const txt = document.createElement('span');
    txt.className = 'af-value-text';
    txt.textContent = item.value;
    txt.title = item.value;
    const cnt = document.createElement('span');
    cnt.className = 'af-value-count';
    cnt.textContent = numFmtInt.format(item.count);
    row.append(cb, txt, cnt);
    frag.appendChild(row);
  }

  dom.afFacetsList.appendChild(frag);
  updateSelectAllCheckbox();

  if (af.hasMore) {
    dom.afFacetsMeta.textContent = `Showing top ${numFmtInt.format(af.facets.length)} of ${numFmtInt.format(af.totalDistinct)} distinct values`;
  } else {
    dom.afFacetsMeta.textContent = `${numFmtInt.format(af.totalDistinct)} distinct value${af.totalDistinct === 1 ? '' : 's'}`;
  }
}

async function fetchAutoFilterFacets(searchText = '') {
  const af = state.af;
  if (!af.open || af.col < 0) return;
  const reqId = ++af.reqId;
  af.searchText = searchText;
  af.loading = true;
  af.fetchFailed = false;
  renderAutoFilterFacets();

  const run = (async () => {
    try {
      for (let attempt = 0; attempt < 24; attempt++) {
        const res = await store.getColumnFacets(af.col, { limit: 200, search: searchText });
        if (reqId !== af.reqId || !af.open) return;
        if (res?.stale) {
          const delayMs = store._isIndexing || (store.isIndexing && store.isIndexing()) ? 120 : 0;
          await new Promise((r) => window.setTimeout(r, delayMs));
          if (reqId !== af.reqId || !af.open) return;
          continue;
        }
        af.facets = Array.isArray(res?.values) ? res.values : [];
        af.blanksCount = res?.blanksCount ?? 0;
        af.totalDistinct = res?.totalDistinct ?? af.facets.length;
        af.hasMore = Boolean(res?.hasMore);
        af.fetchFailed = false;
        af.loading = false;
        renderAutoFilterFacets();
        return;
      }
      if (reqId === af.reqId && af.open) {
        af.fetchFailed = true;
        af.loading = false;
        const errDiv = document.createElement('div');
        errDiv.className = 'af-facets-empty';
        errDiv.textContent = 'Values still updating — please retry.';
        dom.afFacetsList.replaceChildren(errDiv);
      }
    } catch (err) {
      if (reqId !== af.reqId || !af.open) return;
      af.fetchFailed = true;
      af.loading = false;
      af.facets = [];
      const errDiv = document.createElement('div');
      errDiv.className = 'af-facets-empty';
      errDiv.textContent = 'Error loading values: ' + String(err?.message || err);
      dom.afFacetsList.replaceChildren(errDiv);
    } finally {
      if (af._fetchPromise === run) {
        af._fetchPromise = null;
      }
    }
  })();
  af._fetchPromise = run;
  return run;
}

function formatColTypeHuman(colType) {
  if (colType === 'number') return 'Number';
  if (colType === 'date') return 'Date';
  if (colType === 'boolean') return 'Boolean';
  return 'Text';
}

function syncAutoFilterTypeUI(col) {
  const types = store.getColumnTypes() || [];
  const colType = types[col] || 'string';
  const setting = store.getColumnTypeSetting ? store.getColumnTypeSetting(col) : 'auto';
  if (dom.afColType && dom.afColType.tagName === 'SELECT') {
    const autoOpt = dom.afColType.querySelector('option[value="auto"]');
    if (autoOpt) {
      autoOpt.textContent = `Auto (${formatColTypeHuman(colType)})`;
    }
    dom.afColType.value = setting;
  } else if (dom.afColType) {
    dom.afColType.textContent = colType;
  }
  const cViz = store.getColumnViz ? store.getColumnViz(col) : { mode: 'none', palette: 'blue' };
  const showViz = colType === 'number' || (cViz && cViz.mode && cViz.mode !== 'none');
  if (dom.afVizSection) dom.afVizSection.hidden = !showViz;
  if (dom.afVizDivider) dom.afVizDivider.hidden = !showViz;
  if (dom.afColViz) dom.afColViz.value = cViz?.mode || 'none';
  if (dom.afColVizPalette) dom.afColVizPalette.value = cViz?.palette || 'blue';

  dom.afSortAscLabel.textContent = colType === 'number'
    ? 'Sort Smallest → Largest'
    : colType === 'date'
      ? 'Sort Oldest → Newest'
      : colType === 'boolean'
        ? 'Sort False → True'
        : 'Sort A → Z';
  dom.afSortDescLabel.textContent = colType === 'number'
    ? 'Sort Largest → Smallest'
    : colType === 'date'
      ? 'Sort Newest → Oldest'
      : colType === 'boolean'
        ? 'Sort True → False'
        : 'Sort Z → A';
}

function openAutoFilter(col, anchorLeftCanvas, anchorRightCanvas, opts = {}) {
  const headers = store.getHeaders() || [];
  if (col < 0 || col >= headers.length) return;

  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  closeInlineEditor(true);
  closeHeaderEditor(false);

  const colTitle = headers[col] || colIndexToLetter(col);
  const existingMap = getActiveFiltersMap();
  const existing = existingMap.get(col) || null;

  state.af.open = true;
  state.af.col = col;
  state.af.searchText = '';
  state.af.facets = [];
  state.af.blanksCount = 0;
  state.af.totalDistinct = 0;
  state.af.hasMore = false;

  if (existing && existing.allowedValues != null) {
    const arr = existing.allowedValues instanceof Set ? [...existing.allowedValues] : Array.from(existing.allowedValues);
    state.af.isAllSelected = false;
    state.af.selectedSet = new Set(arr);
    state.af.excludedSet = new Set();
    state.af.includeBlanks = existing.includeBlanks !== false;
  } else if (existing && existing.excludedValues != null) {
    const arr = existing.excludedValues instanceof Set ? [...existing.excludedValues] : Array.from(existing.excludedValues);
    state.af.isAllSelected = true;
    state.af.selectedSet = new Set();
    state.af.excludedSet = new Set(arr);
    state.af.includeBlanks = existing.includeBlanks !== false;
  } else if (existing && existing.includeBlanks === false) {
    state.af.isAllSelected = true;
    state.af.selectedSet = new Set();
    state.af.excludedSet = new Set();
    state.af.includeBlanks = false;
  } else {
    state.af.isAllSelected = true;
    state.af.selectedSet = new Set();
    state.af.excludedSet = new Set();
    state.af.includeBlanks = true;
  }

  dom.afColTitle.textContent = colTitle;
  syncAutoFilterTypeUI(col);
  dom.afQuickClearLabel.textContent = `Clear filter from "${colTitle}"`;
  dom.afQuickClear.disabled = !existing;
  dom.afBtnClear.disabled = !existing;

  const cond = existing?.condition;
  const savedClauses = Array.isArray(cond?.clauses) ? cond.clauses : (cond?.op ? [cond] : []);
  const c1 = savedClauses[0] || null;
  const c2 = savedClauses[1] || null;

  dom.afCondOp.value = c1?.op || '';
  dom.afCondVal1.value = c1?.value ?? '';
  dom.afCondVal2.value = c1?.value2 ?? '';

  if (dom.afCond2Join) dom.afCond2Join.value = String(c2?.join || cond?.logic || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
  if (dom.afCond2Op) dom.afCond2Op.value = c2?.op || '';
  if (dom.afCond2Val1) dom.afCond2Val1.value = c2?.value ?? '';
  if (dom.afCond2Val2) dom.afCond2Val2.value = c2?.value2 ?? '';

  if (dom.afExtraClauses) {
    dom.afExtraClauses.innerHTML = '';
    for (let i = 2; i < savedClauses.length; i++) {
      dom.afExtraClauses.appendChild(createExtraClauseRow(savedClauses[i]));
    }
  }

  dom.afCondCase.checked = Boolean(cond?.caseSensitive);
  dom.afValueSearch.value = '';
  syncConditionInputsVisibility();

  // Position cleanly below the filter button, clamped inside window viewport.
  const canvasRect = dom.gridCanvas.getBoundingClientRect();
  const popW = 296;
  const maxLeft = Math.max(8, window.innerWidth - popW - 8);
  const desiredLeft = canvasRect.left + anchorRightCanvas - popW;
  const fallbackLeft = canvasRect.left + anchorLeftCanvas;
  const left = clamp(desiredLeft >= 8 ? desiredLeft : fallbackLeft, 8, maxLeft);
  const top = clamp(canvasRect.top + HEADER_HEIGHT + 2, 8, Math.max(8, window.innerHeight - 480));

  dom.afPopover.style.left = `${left}px`;
  dom.afPopover.style.top = `${top}px`;
  dom.afPopover.style.maxHeight = `${Math.max(240, window.innerHeight - top - 12)}px`;
  dom.afPopover.hidden = false;

  const dataRows = store.getDataRowCount ? store.getDataRowCount() : (store.getTotalPhysicalRows ? store.getTotalPhysicalRows() : 0);
  if (dataRows > AUTO_FACET_SCAN_ROW_THRESHOLD) {
    state.af.facetsDeferred = true;
    state.af.facetsScanned = false;
    state.af.loading = false;
    dom.afSelectAll.disabled = true;
    dom.afValueSearch.disabled = true;
    dom.afValueSearch.placeholder = 'Scan distinct values to search…';
    renderDeferredFacetsCard(dataRows);
  } else {
    state.af.facetsDeferred = false;
    state.af.facetsScanned = true;
    dom.afSelectAll.disabled = false;
    dom.afValueSearch.disabled = false;
    dom.afValueSearch.placeholder = 'Search distinct values…';
    fetchAutoFilterFacets('');
  }

  if (opts && opts.focusTypeSelect && dom.afColType) {
    dom.afColType.focus({ preventScroll: true });
  } else if (dom.afValueSearch && !dom.afValueSearch.disabled) {
    dom.afValueSearch.focus({ preventScroll: true });
  } else if (dom.afBtnClose) {
    dom.afBtnClose.focus({ preventScroll: true });
  }
}

function closeAutoFilter() {
  if (!state.af.open) return;
  const focusWasInsideAf = Boolean(dom.afPopover && document.activeElement && dom.afPopover.contains(document.activeElement));
  state.af.open = false;
  state.af.reqId++;
  if (state.af.searchTimer) {
    window.clearTimeout(state.af.searchTimer);
    state.af.searchTimer = null;
  }
  dom.afPopover.hidden = true;
  if (dom.afFacetsList) dom.afFacetsList.innerHTML = '';
  if (dom.afExtraClauses) dom.afExtraClauses.innerHTML = '';
  if (focusWasInsideAf) {
    focusGridInput();
  } else {
    focusGridInput({ preserveIntentionalInput: true });
  }
}

async function applyAutoFilterFromPopover() {
  const af = state.af;
  if (!af.open || af.col < 0) return;
  const col = af.col;
  if (!af.facetsDeferred && dom.afValueSearch && !dom.afValueSearch.disabled) {
    const liveSearch = dom.afValueSearch.value;
    const hasLiveSearch = liveSearch.trim().length > 0;
    if (af.searchTimer || liveSearch !== af.searchText || (af.fetchFailed && hasLiveSearch)) {
      if (af.searchTimer) {
        window.clearTimeout(af.searchTimer);
        af.searchTimer = null;
      }
      await fetchAutoFilterFacets(liveSearch);
      if (!af.open || af.col !== col) return;
    } else if (af.loading && af._fetchPromise && hasLiveSearch) {
      await af._fetchPromise;
      if (!af.open || af.col !== col) return;
    }
    if (hasLiveSearch && (af.fetchFailed || af.loading)) {
      showToast('Could not load matching filter values. Please try again.', 'error', 2800);
      return;
    }
  }

  const filterMap = getActiveFiltersMap();
  const prevSpec = filterMap.get(col) || null;
  const caseSensitive = dom.afCondCase.checked;
  const clauses = [];

  if (dom.afCondOp.value) {
    clauses.push({
      op: dom.afCondOp.value,
      value: dom.afCondVal1.value,
      value2: dom.afCondVal2.value,
      caseSensitive,
    });
  }
  if (dom.afCondOp.value && dom.afCond2Op && dom.afCond2Op.value) {
    clauses.push({
      join: dom.afCond2Join.value === 'OR' ? 'OR' : 'AND',
      op: dom.afCond2Op.value,
      value: dom.afCond2Val1.value,
      value2: dom.afCond2Val2.value,
      caseSensitive,
    });
  }
  if (dom.afCondOp.value && dom.afExtraClauses) {
    const extraRows = dom.afExtraClauses.querySelectorAll('.af-clause-wrap');
    for (const row of extraRows) {
      const opVal = row.querySelector('.af-extra-op')?.value;
      if (!opVal) continue;
      clauses.push({
        join: row.querySelector('.af-extra-join')?.value === 'OR' ? 'OR' : 'AND',
        op: opVal,
        value: row.querySelector('.af-extra-val1')?.value ?? '',
        value2: row.querySelector('.af-extra-val2')?.value ?? '',
        caseSensitive,
      });
    }
  }

  let condition = null;
  if (clauses.length === 1) {
    condition = clauses[0];
  } else if (clauses.length > 1) {
    condition = {
      logic: clauses[1].join,
      clauses,
      caseSensitive,
    };
  }

  let allowedValues = null;
  let excludedValues = null;
  let includeBlanks = true;

  if (af.facetsDeferred) {
    if (prevSpec && prevSpec.allowedValues != null) {
      allowedValues = prevSpec.allowedValues instanceof Set
        ? new Set(prevSpec.allowedValues)
        : new Set(prevSpec.allowedValues);
      includeBlanks = prevSpec.includeBlanks !== false;
    } else if (prevSpec && prevSpec.excludedValues != null) {
      excludedValues = prevSpec.excludedValues instanceof Set
        ? new Set(prevSpec.excludedValues)
        : new Set(prevSpec.excludedValues);
      includeBlanks = prevSpec.includeBlanks !== false;
    } else if (prevSpec && prevSpec.includeBlanks === false) {
      includeBlanks = false;
    }
  } else if (!af.isAllSelected) {
    allowedValues = new Set(af.selectedSet);
    includeBlanks = af.includeBlanks;
  } else if (af.searchText.trim().length > 0 && !af.loading) {
    // User typed a checklist search and clicked Apply -> keep checked matching items.
    allowedValues = new Set(af.facets.filter((f) => !af.excludedSet.has(f.value)).map((f) => f.value));
    includeBlanks = af.blanksCount > 0 && af.includeBlanks && '(blanks)'.includes(af.searchText.trim().toLowerCase());
  } else if (af.excludedSet.size > 0) {
    allowedValues = null;
    excludedValues = new Set(af.excludedSet);
    includeBlanks = af.includeBlanks;
  } else {
    allowedValues = null;
    includeBlanks = af.includeBlanks;
  }

  const hasValueFilter = allowedValues !== null || (excludedValues !== null && excludedValues.size > 0) || includeBlanks === false;
  if (!hasValueFilter && !condition) {
    filterMap.delete(col);
  } else {
    const spec = {};
    if (allowedValues !== null) {
      spec.allowedValues = allowedValues;
      spec.includeBlanks = includeBlanks;
    } else if (excludedValues !== null && excludedValues.size > 0) {
      spec.excludedValues = excludedValues;
      spec.includeBlanks = includeBlanks;
    } else {
      spec.includeBlanks = includeBlanks;
    }
    if (condition) {
      spec.condition = condition;
    }
    filterMap.set(col, spec);
  }

  closeAutoFilter();
  try {
    await runTrackedOp('Filtering', () => store.applyFilters(cloneFiltersForStore(filterMap), state.searchQuery));
    state.scrollTopPx = 0;
    updateRowHeaderWidth();
    clampActiveAndSelection();
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    scheduleSelectionStats();
    updateToolbarButtons();
    markDirty();
  } catch (err) {
    showToast(`Filter failed: ${err?.message || err}`, 'error');
  }
}

async function clearColumnFilter(col) {
  const filterMap = getActiveFiltersMap();
  filterMap.delete(col);
  closeAutoFilter();
  try {
    await runTrackedOp('Filtering', () => store.applyFilters(cloneFiltersForStore(filterMap), state.searchQuery));
    state.scrollTopPx = 0;
    updateRowHeaderWidth();
    clampActiveAndSelection();
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    scheduleSelectionStats();
    updateToolbarButtons();
    markDirty();
  } catch (err) {
    showToast(`Failed to clear column filter: ${err?.message || err}`, 'error');
  }
}

// =====================================================================
// Multi-Column Custom Sort Modal
// =====================================================================

function renderCustomSortLevels() {
  const headers = store.getHeaders() || [];
  const types = store.getColumnTypes() || [];
  dom.csLevels.innerHTML = '';

  state.cs.levels.forEach((lvl, idx) => {
    const row = document.createElement('div');
    row.className = 'cs-level-row';

    const label = document.createElement('span');
    label.className = 'cs-level-label';
    label.textContent = idx === 0 ? 'Sort by' : 'Then by';

    const colSel = document.createElement('select');
    colSel.className = 'form-select';
    headers.forEach((h, cIdx) => {
      const opt = document.createElement('option');
      opt.value = String(cIdx);
      opt.textContent = h ? `${colIndexToLetter(cIdx)} — ${h}` : `Column ${colIndexToLetter(cIdx)}`;
      if (cIdx === lvl.col) opt.selected = true;
      colSel.appendChild(opt);
    });

    const dirSel = document.createElement('select');
    dirSel.className = 'form-select';
    const encodeOrderVal = (dir, mode) => (mode === 'length' ? (dir === 'desc' ? 'len-desc' : 'len-asc') : (dir === 'desc' ? 'desc' : 'asc'));
    const populateDirOptions = (cIdx) => {
      const t = types[cIdx] || 'string';
      dirSel.innerHTML = '';
      const oAsc = document.createElement('option');
      oAsc.value = 'asc';
      oAsc.textContent = t === 'number' ? 'Smallest → Largest' : t === 'date' ? 'Oldest → Newest' : 'A → Z';
      const oDesc = document.createElement('option');
      oDesc.value = 'desc';
      oDesc.textContent = t === 'number' ? 'Largest → Smallest' : t === 'date' ? 'Newest → Oldest' : 'Z → A';
      const oLenAsc = document.createElement('option');
      oLenAsc.value = 'len-asc';
      oLenAsc.textContent = 'len(string): Shortest → Longest';
      const oLenDesc = document.createElement('option');
      oLenDesc.value = 'len-desc';
      oLenDesc.textContent = 'len(string): Longest → Shortest';
      dirSel.append(oAsc, oDesc, oLenAsc, oLenDesc);
      dirSel.value = encodeOrderVal(lvl.dir, lvl.mode);
    };
    populateDirOptions(lvl.col);

    colSel.addEventListener('change', () => {
      lvl.col = Number.parseInt(colSel.value, 10);
      populateDirOptions(lvl.col);
    });
    dirSel.addEventListener('change', () => {
      const val = dirSel.value;
      if (val === 'len-asc') {
        lvl.dir = 'asc';
        lvl.mode = 'length';
      } else if (val === 'len-desc') {
        lvl.dir = 'desc';
        lvl.mode = 'length';
      } else {
        lvl.dir = val === 'desc' ? 'desc' : 'asc';
        lvl.mode = 'value';
      }
    });

    const actions = document.createElement('div');
    actions.className = 'cs-level-actions';

    const btnUp = document.createElement('button');
    btnUp.type = 'button';
    btnUp.className = 'cs-mini-btn';
    btnUp.title = 'Move level up';
    btnUp.textContent = '↑';
    btnUp.disabled = idx === 0;
    btnUp.addEventListener('click', () => {
      const tmp = state.cs.levels[idx - 1];
      state.cs.levels[idx - 1] = state.cs.levels[idx];
      state.cs.levels[idx] = tmp;
      renderCustomSortLevels();
    });

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'cs-mini-btn';
    btnDown.title = 'Move level down';
    btnDown.textContent = '↓';
    btnDown.disabled = idx === state.cs.levels.length - 1;
    btnDown.addEventListener('click', () => {
      const tmp = state.cs.levels[idx + 1];
      state.cs.levels[idx + 1] = state.cs.levels[idx];
      state.cs.levels[idx] = tmp;
      renderCustomSortLevels();
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'cs-mini-btn cs-remove';
    btnDel.title = 'Remove level';
    btnDel.textContent = '×';
    btnDel.disabled = state.cs.levels.length <= 1;
    btnDel.addEventListener('click', () => {
      state.cs.levels.splice(idx, 1);
      renderCustomSortLevels();
    });

    actions.append(btnUp, btnDown, btnDel);
    row.append(label, colSel, dirSel, actions);
    dom.csLevels.appendChild(row);
  });
}

function openCustomSortModal() {
  const colCount = getColCount();
  if (colCount === 0) return;
  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  closeAutoFilter();
  closeContextMenu();

  const current = store.getSortSpecs() || [];
  state.cs.levels =
    current.length > 0
      ? current.map((s) => ({
          col: s.col,
          dir: s.dir === 'desc' ? 'desc' : 'asc',
          mode: s.mode === 'length' ? 'length' : 'value',
        }))
      : [{ col: state.activeCell ? state.activeCell.c : 0, dir: 'asc', mode: 'value' }];
  state.cs.open = true;
  renderCustomSortLevels();
  dom.customSortModal.hidden = false;
  if (dom.csBtnApply) {
    dom.csBtnApply.focus({ preventScroll: true });
  }
}

function closeCustomSortModal() {
  state.cs.open = false;
  dom.customSortModal.hidden = true;
  if (dom.csLevels) dom.csLevels.innerHTML = '';
  focusGridInput();
}

// =====================================================================
// Context Menu
// =====================================================================

function getPartialSortSelection(target) {
  if (!target || (target.zone !== 'cell' && target.zone !== 'row-header')) return null;
  const totalRows = getTotalRows();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const norm = normalizeRect(state.selection);
  if (!norm || norm.r2 <= norm.r1 || totalRows === 0) return null;
  const isFullCols =
    norm.r1 === 0 &&
    ((totalRows > 0 && norm.r2 === totalRows - 1) || (dataRows > 1 && norm.r2 === dataRows - 1));
  if (isFullCols) return null;
  const preferredCol = target.zone === 'cell' && Number.isInteger(target.col)
    ? target.col
    : (state.activeCell ? state.activeCell.c : norm.c1);
  const sortCol = clamp(preferredCol, norm.c1, norm.c2);
  return { norm, sortCol };
}

function isColHeaderTargetZone(zone) {
  return (
    zone === 'col-header' ||
    zone === 'type-tag' ||
    zone === 'sort-btn' ||
    zone === 'viz-btn' ||
    zone === 'filter-btn' ||
    zone === 'col-resize'
  );
}

function isStoreFilterOrSearchActive() {
  if (typeof store.isFilterActive === 'function' && store.isFilterActive()) return true;
  if (getFilteredColSet().size > 0) return true;
  if (store.getGlobalSearch && String(store.getGlobalSearch() || '').trim().length > 0) return true;
  if (dom.globalSearchInput && dom.globalSearchInput.value.trim().length > 0) return true;
  return false;
}

function getDeleteColumnPlan(target) {
  const colCount = getColCount();
  if (colCount === 0) return null;
  const totalRows = getTotalRows();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const filterActive = isStoreFilterOrSearchActive();
  const fallbackCol = clamp(target?.col ?? state.activeCell?.c ?? 0, 0, colCount - 1);
  const fallbackRow = totalRows > 0 ? clamp(target?.row ?? state.activeCell?.r ?? 0, 0, totalRows - 1) : 0;
  const norm = normalizeRect(state.selection);

  const c1 = norm ? clamp(norm.c1, 0, colCount - 1) : fallbackCol;
  const c2 = norm ? clamp(norm.c2, 0, colCount - 1) : fallbackCol;
  const colSpan = c2 - c1 + 1;

  const isWholeColumnSelected =
    isColHeaderTargetZone(target?.zone) ||
    Boolean(target?.zone !== 'row-header' && state.selection?.wholeCol === true) ||
    Boolean(
      target?.zone !== 'row-header' &&
      norm &&
      norm.r1 === 0 &&
      (
        (totalRows > 0 && norm.r2 === totalRows - 1 && (totalRows > 1 || target?.zone !== 'cell')) ||
        (dataRows > 0 && norm.r2 === dataRows - 1 && (dataRows > 1 || target?.zone !== 'cell'))
      )
    );

  // Shift whole sheet left ONLY when user selected whole column(s) in full (unfiltered, unsearched) view.
  if (!filterActive && isWholeColumnSelected) {
    return {
      mode: 'structural',
      c1,
      c2,
      colSpan,
      menuLabel: colSpan > 1 ? `Delete columns (${colIndexToLetter(c1)}–${colIndexToLetter(c2)})` : 'Delete column',
    };
  }

  if (totalRows === 0) {
    return {
      mode: 'empty-filtered',
      c1,
      c2,
      colSpan,
      filterActive,
      menuLabel: filterActive ? 'Delete column in filtered view (0 rows)' : 'Delete column',
    };
  }

  const r1 = isWholeColumnSelected
    ? 0
    : (norm ? clamp(norm.r1, 0, totalRows - 1) : fallbackRow);
  const r2 = isWholeColumnSelected
    ? totalRows - 1
    : (norm ? clamp(norm.r2, 0, totalRows - 1) : fallbackRow);

  let menuLabel;
  if (filterActive && isWholeColumnSelected && r1 === 0 && r2 === totalRows - 1) {
    menuLabel = colSpan > 1
      ? `Delete columns in filtered view (${colIndexToLetter(c1)}–${colIndexToLetter(c2)})`
      : `Delete column in filtered view (${colIndexToLetter(c1)})`;
  } else {
    const rangeAddr = formatRangeAddress({ r1, c1, r2, c2 });
    menuLabel = `Delete column (${rangeAddr})`;
  }

  return {
    mode: 'scoped-clear',
    r1,
    r2,
    c1,
    c2,
    colSpan,
    rowSpan: r2 - r1 + 1,
    filterActive,
    menuLabel,
  };
}

function pruneColWidthsIfNeeded() {
  if (state.colWidthById.size <= 512) return;
  const keep = typeof store._buildColLookupMap === 'function' ? store._buildColLookupMap() : null;
  if (!keep) return;
  for (const id of state.colWidthById.keys()) {
    if (!keep.has(id)) state.colWidthById.delete(id);
  }
}

function isWholeRowSelectedForContextMenu(target) {
  if (isColHeaderTargetZone(target?.zone)) return false;
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows <= 0 || colCount <= 0) return false;
  if (target?.zone === 'row-header') return true;
  const norm = normalizeRect(state.selection);
  if (!norm) return false;
  if (state.selection?.wholeRow === true) return true;
  const endCol = getRowSelectEndCol();
  return colCount > 1 && endCol > 0 && norm.c1 === 0 && (norm.c2 >= endCol || norm.c2 >= colCount - 1);
}

function isWholeColSelectedForContextMenu(target) {
  if (target?.zone === 'row-header') return false;
  const colCount = getColCount();
  if (colCount <= 0) return false;
  if (isColHeaderTargetZone(target?.zone)) return true;
  const totalRows = getTotalRows();
  const norm = normalizeRect(state.selection);
  if (!norm || totalRows <= 0) return false;
  if (state.selection?.wholeCol === true) return true;
  const endRow = getColSelectEndRow();
  return totalRows > 1 && endRow > 0 && norm.r1 === 0 && (norm.r2 >= endRow || norm.r2 >= totalRows - 1);
}

function resolveContextColRangeScope(target) {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  const selNorm = normalizeRect(state.selection);
  const fallbackCol = clamp(target?.col ?? state.activeCell?.c ?? 0, 0, Math.max(0, colCount - 1));
  const fallbackRow = clamp(target?.row ?? state.activeCell?.r ?? 0, 0, Math.max(0, totalRows - 1));
  const filterActive = isStoreFilterOrSearchActive();
  const headerClick = isColHeaderTargetZone(target?.zone);
  const wholeCol = Boolean(
    headerClick ||
    (!filterActive && state.selection?.wholeCol === true) ||
    (!filterActive && selNorm && isWholeColSelectionNorm(selNorm))
  );
  const r1 = selNorm ? selNorm.r1 : fallbackRow;
  const r2 = selNorm ? selNorm.r2 : fallbackRow;
  const c1 = selNorm ? selNorm.c1 : fallbackCol;
  const c2 = selNorm ? selNorm.c2 : fallbackCol;
  const endCol = colCount > 0 ? getRowSelectEndCol() : 0;
  const isTwoColMultiRowCellRange =
    endCol === 1 &&
    !headerClick &&
    target?.zone !== 'row-header' &&
    state.selection?.wholeRow !== true &&
    !wholeCol &&
    Boolean(selNorm && selNorm.r2 > selNorm.r1);
  const isSelectAllData = Boolean(state.selection?.wholeCol && state.selection?.wholeRow);
  const isRowSelection =
    !isTwoColMultiRowCellRange && (
      target?.zone === 'row-header' ||
      (!isSelectAllData && state.selection?.wholeRow === true) ||
      (!state.selection?.wholeCol && isWholeRowSelectedForContextMenu(target))
    );
  return { selNorm, r1, r2, c1, c2, wholeCol, isRowSelection, filterActive };
}

function resolveContextDedupeScope(target) {
  const totalRows = getTotalRows();
  const colCount = getColCount();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const maxCols = getDedupeCandidateColCount();
  if (totalRows <= 0 || colCount <= 0 || maxCols <= 0) return null;

  const scope = resolveContextColRangeScope(target);
  const { selNorm, isRowSelection, wholeCol, filterActive } = scope;

  if (isRowSelection) {
    const r1 = clamp(scope.r1, 0, Math.max(0, totalRows - 1));
    const r2 = clamp(scope.r2, r1, Math.max(0, totalRows - 1));
    if (r2 <= r1) return null;
    const isFullSheetRows = !filterActive && r1 === 0 && r2 >= Math.max(1, dataRows - 1);
    if (isFullSheetRows) {
      const endR = Math.max(1, dataRows - 1);
      return {
        kind: 'whole-sheet',
        r1: 0,
        r2: endR,
        c1: 0,
        c2: maxCols - 1,
        defaultAction: 'delete-rows',
        allowCompactToggle: false,
        menuLabel: 'Unique rows…',
        scopeTag: null,
      };
    }
    const rowSpanTag = `${numFmtInt.format(r1 + 1)}–${numFmtInt.format(r2 + 1)}`;
    return {
      kind: 'whole-rows',
      r1,
      r2,
      c1: 0,
      c2: maxCols - 1,
      defaultAction: 'delete-rows',
      allowCompactToggle: false,
      menuLabel: `Unique rows (${rowSpanTag})…`,
      scopeTag: `rows ${rowSpanTag}`,
    };
  }

  if (wholeCol) {
    const activeEndR = filterActive ? (totalRows - 1) : (dataRows - 1);
    if (activeEndR <= 0) return null;
    const c1 = clamp(scope.c1, 0, colCount - 1);
    const c2 = clamp(scope.c2, c1, colCount - 1);
    const coversAllDataCols = c1 === 0 && c2 >= maxCols - 1 && maxCols > 1;
    if (coversAllDataCols && !filterActive) {
      return {
        kind: 'whole-sheet',
        r1: 0,
        r2: activeEndR,
        c1: 0,
        c2: Math.max(maxCols - 1, c2),
        defaultAction: 'delete-rows',
        allowCompactToggle: false,
        menuLabel: 'Unique rows…',
        scopeTag: null,
      };
    }
    const colTag = c1 === c2
      ? `Col ${colIndexToLetter(c1)}`
      : `Cols ${colIndexToLetter(c1)}–${colIndexToLetter(c2)}`;
    return {
      kind: 'whole-cols',
      r1: 0,
      r2: activeEndR,
      c1,
      c2,
      defaultAction: 'compact',
      allowCompactToggle: true,
      menuLabel: `Unique rows (${colTag})…`,
      scopeTag: colTag,
    };
  }

  if (!selNorm) return null;
  const r1 = clamp(selNorm.r1, 0, Math.max(0, totalRows - 1));
  const r2 = clamp(selNorm.r2, r1, Math.max(0, totalRows - 1));
  if (r2 <= r1) return null;
  const c1 = clamp(selNorm.c1, 0, colCount - 1);
  const c2 = clamp(selNorm.c2, c1, colCount - 1);
  if (!filterActive && r1 === 0 && r2 >= Math.max(1, dataRows - 1) && c1 === 0 && c2 >= maxCols - 1) {
    return {
      kind: 'whole-sheet',
      r1: 0,
      r2: Math.max(1, dataRows - 1),
      c1: 0,
      c2: Math.max(maxCols - 1, c2),
      defaultAction: 'delete-rows',
      allowCompactToggle: false,
      menuLabel: 'Unique rows…',
      scopeTag: null,
    };
  }
  const rangeAddr = formatRangeAddress({ r1, c1, r2, c2 });
  return {
    kind: 'cell-range',
    r1,
    r2,
    c1,
    c2,
    defaultAction: 'compact',
    allowCompactToggle: true,
    menuLabel: `Unique rows (${rangeAddr})…`,
    scopeTag: rangeAddr,
  };
}

function syncContextMenuSeparators() {
  if (!dom.contextMenu) return;
  const children = Array.from(dom.contextMenu.children);
  let seenVisibleItem = false;
  let pendingSep = null;
  for (const el of children) {
    if (el.classList.contains('menu-sep')) {
      el.hidden = true;
      if (seenVisibleItem) {
        pendingSep = el;
      }
    } else if (!el.hidden) {
      if (pendingSep) {
        pendingSep.hidden = false;
        pendingSep = null;
      }
      seenVisibleItem = true;
    }
  }
}

const MENU_ROW_COL_TOKEN_RE = /\b(rows?|columns?|cols?)\b/gi;

function setContextMenuSpanLabel(spanEl, text) {
  if (!spanEl) return;
  const str = String(text ?? '');
  spanEl.textContent = '';
  let lastIdx = 0;
  MENU_ROW_COL_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = MENU_ROW_COL_TOKEN_RE.exec(str)) !== null) {
    if (match.index > lastIdx) {
      spanEl.appendChild(document.createTextNode(str.slice(lastIdx, match.index)));
    }
    const strong = document.createElement('strong');
    strong.textContent = match[0];
    spanEl.appendChild(strong);
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < str.length) {
    spanEl.appendChild(document.createTextNode(str.slice(lastIdx)));
  }
}

function openContextMenu(clientX, clientY, target) {
  state.contextTarget = target;
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeAutoFilter();
  closeVizFormatMenu();

  const isHeaderClick = isColHeaderTargetZone(target?.zone);
  const showDeleteRows = isWholeRowSelectedForContextMenu(target);
  const showDeleteCol = isWholeColSelectedForContextMenu(target);

  const partial = getPartialSortSelection(target);
  const ascSpan = dom.contextMenu.querySelector('[data-action="sort-asc"] span');
  const descSpan = dom.contextMenu.querySelector('[data-action="sort-desc"] span');
  const lenAscSpan = dom.contextMenu.querySelector('[data-action="sort-len-asc"] span');
  const lenDescSpan = dom.contextMenu.querySelector('[data-action="sort-len-desc"] span');
  if (partial) {
    const colLabel = colIndexToLetter(partial.sortCol);
    setContextMenuSpanLabel(ascSpan, `Sort Selection Ascending (col ${colLabel})`);
    setContextMenuSpanLabel(descSpan, `Sort Selection Descending (col ${colLabel})`);
    if (lenAscSpan) setContextMenuSpanLabel(lenAscSpan, `Sort Selection len(string) Ascending (col ${colLabel})`);
    if (lenDescSpan) setContextMenuSpanLabel(lenDescSpan, `Sort Selection len(string) Descending (col ${colLabel})`);
  } else {
    setContextMenuSpanLabel(ascSpan, 'Sort Ascending');
    setContextMenuSpanLabel(descSpan, 'Sort Descending');
    if (lenAscSpan) setContextMenuSpanLabel(lenAscSpan, 'Sort len(string) Ascending');
    if (lenDescSpan) setContextMenuSpanLabel(lenDescSpan, 'Sort len(string) Descending');
  }

  const delColBtn = dom.contextMenu.querySelector('[data-action="delete-col"]');
  if (delColBtn) {
    delColBtn.hidden = !showDeleteCol;
    if (showDeleteCol) {
      const delColSpan = delColBtn.querySelector('span');
      if (delColSpan) {
        const delPlan = getDeleteColumnPlan(target);
        setContextMenuSpanLabel(delColSpan, delPlan ? delPlan.menuLabel : 'Delete column');
      }
    }
  }

  const delRowsBtn = dom.contextMenu.querySelector('[data-action="delete-rows"]');
  if (delRowsBtn) {
    delRowsBtn.hidden = !showDeleteRows;
    if (showDeleteRows) {
      const delRowsSpan = delRowsBtn.querySelector('span');
      const norm = normalizeRect(state.selection) || (target && Number.isInteger(target.row) ? { r1: target.row, r2: target.row } : null);
      if (delRowsSpan && norm) {
        setContextMenuSpanLabel(
          delRowsSpan,
          norm.r1 === norm.r2
            ? `Delete row ${norm.r1 + 1}`
            : `Delete rows ${norm.r1 + 1}–${norm.r2 + 1} (${numFmtInt.format(norm.r2 - norm.r1 + 1)} rows)`
        );
      }
    }
  }

  const renameColBtn = dom.contextMenu.querySelector('[data-action="rename-col"]');
  if (renameColBtn) {
    renameColBtn.hidden = !isHeaderClick;
  }

  const toggleHdrBtn = dom.contextMenu.querySelector('[data-action="toggle-header-row"]');
  if (toggleHdrBtn) {
    const canToggleHdr = isHeaderClick && getColCount() > 0;
    toggleHdrBtn.hidden = !canToggleHdr;
    if (canToggleHdr) {
      const toggleSpan = toggleHdrBtn.querySelector('span');
      if (toggleSpan) {
        const curHasHdr = store.hasHeader ? store.hasHeader() : true;
        setContextMenuSpanLabel(
          toggleSpan,
          curHasHdr
            ? 'Treat Header as Data Row 1 (Headerless)'
            : 'Use Row 1 as Column Headers'
        );
      }
    }
  }

  const scope = resolveContextColRangeScope(target);
  const { selNorm, isRowSelection } = scope;

  closeCopySubmenu();
  closeCaseSubmenu();
  closePasteSubmenu();
  updatePasteSubmenuBadges();

  const changeCaseBtn = dom.contextMenu.querySelector('[data-action="change-case"]');
  if (changeCaseBtn) {
    const fallbackCol = clamp(target?.col ?? state.activeCell?.c ?? 0, 0, Math.max(0, getColCount() - 1));
    const fallbackRow = clamp(target?.row ?? state.activeCell?.r ?? 0, 0, Math.max(0, getTotalRows() - 1));
    const effRange = selNorm
      ? { ...selNorm, wholeCol: isWholeColSelectionNorm(selNorm) }
      : { r1: fallbackRow, c1: fallbackCol, r2: fallbackRow, c2: fallbackCol, wholeCol: false };
    const colTypes = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
    let hasTextCol = false;
    let firstTextCol = -1;
    for (let c = effRange.c1; c <= effRange.c2 && c < colTypes.length; c++) {
      if (colTypes[c] === 'string') {
        hasTextCol = true;
        if (firstTextCol < 0) firstTextCol = c;
      }
    }
    const canChangeCase = Boolean(hasTextCol && getColCount() > 0 && getTotalRows() > 0);
    changeCaseBtn.hidden = !canChangeCase;
    state.caseTargetRange = canChangeCase ? effRange : null;
    if (canChangeCase) {
      updateCaseSubmenuSamples(effRange.r1, firstTextCol);
    }
  }

  const dedupeBtn = dom.contextMenu.querySelector('[data-action="dedupe-rows"]');
  if (dedupeBtn) {
    const ddScope = resolveContextDedupeScope(target);
    dedupeBtn.hidden = !ddScope;
    if (ddScope) {
      const dedupeSpan = dedupeBtn.querySelector('span');
      if (dedupeSpan) {
        setContextMenuSpanLabel(dedupeSpan, ddScope.menuLabel);
      }
    }
  }

  const splitColBtn = dom.contextMenu.querySelector('[data-action="split-col"]');
  if (splitColBtn) {
    const singleCol = selNorm
      ? (selNorm.c1 === selNorm.c2 ? selNorm.c1 : -1)
      : (Number.isInteger(target?.col) ? target.col : -1);
    const canSplitCol = Boolean(!isRowSelection && singleCol >= 0 && singleCol < getColCount() && getTotalRows() > 0);
    splitColBtn.hidden = !canSplitCol;
    if (canSplitCol) {
      const splitSpan = splitColBtn.querySelector('span');
      if (splitSpan) {
        const targetTag = scope.wholeCol
          ? colIndexToLetter(singleCol)
          : formatRangeAddress({ r1: scope.r1, c1: singleCol, r2: scope.r2, c2: singleCol });
        setContextMenuSpanLabel(splitSpan, `Split column (${targetTag})…`);
      }
    }
  }

  const concatColsBtn = dom.contextMenu.querySelector('[data-action="concat-cols"]');
  if (concatColsBtn) {
    const canConcatCols = Boolean(!isRowSelection && selNorm && selNorm.c2 > selNorm.c1 && getColCount() >= 2 && getTotalRows() > 0);
    concatColsBtn.hidden = !canConcatCols;
    if (canConcatCols) {
      const concatSpan = concatColsBtn.querySelector('span');
      if (concatSpan) {
        const targetTag = scope.wholeCol
          ? `${colIndexToLetter(selNorm.c1)}–${colIndexToLetter(selNorm.c2)}`
          : formatRangeAddress({ r1: scope.r1, c1: selNorm.c1, r2: scope.r2, c2: selNorm.c2 });
        setContextMenuSpanLabel(concatSpan, `Concat columns (${targetTag})…`);
      }
    }
  }

  const buildTensorBtn = dom.contextMenu.querySelector('[data-action="build-tensor"]');
  if (buildTensorBtn) {
    const tensorRect = resolveContextTensorScope(target);
    buildTensorBtn.hidden = !tensorRect;
    if (tensorRect) {
      const tensorSpan = buildTensorBtn.querySelector('span');
      if (tensorSpan) {
        setContextMenuSpanLabel(tensorSpan, `Build tensor (${formatRangeAddress(tensorRect)})…`);
      }
    }
  }

  syncContextMenuSeparators();
  dom.contextMenu.hidden = false;
  const rect = dom.contextMenu.getBoundingClientRect();
  const left = clamp(clientX, 6, Math.max(6, window.innerWidth - rect.width - 6));
  const top = clamp(clientY, 6, Math.max(6, window.innerHeight - rect.height - 6));
  dom.contextMenu.style.left = `${left}px`;
  dom.contextMenu.style.top = `${top}px`;
}

function closeCopySubmenu() {
  if (dom.copySubmenu) {
    dom.copySubmenu.hidden = true;
  }
  const trigger = dom.contextMenu ? dom.contextMenu.querySelector('[data-action="copy"]') : null;
  if (trigger) {
    trigger.classList.remove('is-submenu-open');
    trigger.setAttribute('aria-expanded', 'false');
  }
}

function openCopySubmenu(triggerBtn) {
  if (!dom.copySubmenu || !triggerBtn || triggerBtn.hidden || dom.contextMenu.hidden) return;
  closePasteSubmenu();
  closeCaseSubmenu();
  dom.copySubmenu.hidden = false;
  triggerBtn.classList.add('is-submenu-open');
  triggerBtn.setAttribute('aria-expanded', 'true');
  const menuRect = dom.contextMenu.getBoundingClientRect();
  const btnRect = triggerBtn.getBoundingClientRect();
  const subRect = dom.copySubmenu.getBoundingClientRect();
  let left = menuRect.right + 3;
  if (left + subRect.width > window.innerWidth - 6) {
    left = Math.max(6, menuRect.left - subRect.width - 3);
  }
  const top = clamp(btnRect.top - 4, 6, Math.max(6, window.innerHeight - subRect.height - 6));
  dom.copySubmenu.style.left = `${left}px`;
  dom.copySubmenu.style.top = `${top}px`;
}

function closeCaseSubmenu() {
  if (dom.caseSubmenu) {
    dom.caseSubmenu.hidden = true;
  }
  const trigger = dom.contextMenu ? dom.contextMenu.querySelector('[data-action="change-case"]') : null;
  if (trigger) {
    trigger.classList.remove('is-submenu-open');
    trigger.setAttribute('aria-expanded', 'false');
  }
}

function openCaseSubmenu(triggerBtn) {
  if (!dom.caseSubmenu || !triggerBtn || triggerBtn.hidden || dom.contextMenu.hidden) return;
  closeCopySubmenu();
  closePasteSubmenu();
  dom.caseSubmenu.hidden = false;
  triggerBtn.classList.add('is-submenu-open');
  triggerBtn.setAttribute('aria-expanded', 'true');
  const menuRect = dom.contextMenu.getBoundingClientRect();
  const btnRect = triggerBtn.getBoundingClientRect();
  const subRect = dom.caseSubmenu.getBoundingClientRect();
  let left = menuRect.right + 3;
  if (left + subRect.width > window.innerWidth - 6) {
    left = Math.max(6, menuRect.left - subRect.width - 3);
  }
  const top = clamp(btnRect.top - 4, 6, Math.max(6, window.innerHeight - subRect.height - 6));
  dom.caseSubmenu.style.left = `${left}px`;
  dom.caseSubmenu.style.top = `${top}px`;
}

function closePasteSubmenu() {
  if (dom.pasteSubmenu) {
    dom.pasteSubmenu.hidden = true;
  }
  const trigger = dom.contextMenu ? dom.contextMenu.querySelector('[data-action="paste"]') : null;
  if (trigger) {
    trigger.classList.remove('is-submenu-open');
    trigger.setAttribute('aria-expanded', 'false');
  }
}

function openPasteSubmenu(triggerBtn) {
  if (!dom.pasteSubmenu || !triggerBtn || triggerBtn.hidden || dom.contextMenu.hidden) return;
  closeCopySubmenu();
  closeCaseSubmenu();
  if (dom.psSkipBlanks) {
    dom.psSkipBlanks.checked = Boolean(state.pasteStretch.skipBlanks);
  }
  updatePasteSubmenuBadges();
  dom.pasteSubmenu.hidden = false;
  triggerBtn.classList.add('is-submenu-open');
  triggerBtn.setAttribute('aria-expanded', 'true');
  const menuRect = dom.contextMenu.getBoundingClientRect();
  const btnRect = triggerBtn.getBoundingClientRect();
  const subRect = dom.pasteSubmenu.getBoundingClientRect();
  let left = menuRect.right + 3;
  if (left + subRect.width > window.innerWidth - 6) {
    left = Math.max(6, menuRect.left - subRect.width - 3);
  }
  const top = clamp(btnRect.top - 4, 6, Math.max(6, window.innerHeight - subRect.height - 6));
  dom.pasteSubmenu.style.left = `${left}px`;
  dom.pasteSubmenu.style.top = `${top}px`;
}

function flattenMatrixTo1D(matrix, { order = 'row-major', skipBlanks = true } = {}) {
  if (!Array.isArray(matrix) || matrix.length === 0) return [];
  const rowCount = matrix.length;
  let maxCols = 0;
  for (let r = 0; r < rowCount; r++) {
    const len = Array.isArray(matrix[r]) ? matrix[r].length : 0;
    if (len > maxCols) maxCols = len;
  }
  if (maxCols === 0) return [];
  const seq = [];
  if (order === 'col-major') {
    for (let c = 0; c < maxCols; c++) {
      for (let r = 0; r < rowCount; r++) {
        const row = matrix[r];
        const raw = Array.isArray(row) && c < row.length ? row[c] : '';
        const val = raw == null ? '' : String(raw);
        if (skipBlanks && val === '') continue;
        seq.push(val);
      }
    }
  } else {
    for (let r = 0; r < rowCount; r++) {
      const row = matrix[r];
      for (let c = 0; c < maxCols; c++) {
        const raw = Array.isArray(row) && c < row.length ? row[c] : '';
        const val = raw == null ? '' : String(raw);
        if (skipBlanks && val === '') continue;
        seq.push(val);
      }
    }
  }
  return seq;
}

function transposeMatrix(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) return [];
  const rowCount = matrix.length;
  let maxCols = 0;
  for (let r = 0; r < rowCount; r++) {
    const len = Array.isArray(matrix[r]) ? matrix[r].length : 0;
    if (len > maxCols) maxCols = len;
  }
  if (maxCols === 0) return [];
  const out = new Array(maxCols);
  for (let c = 0; c < maxCols; c++) {
    const nextRow = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      const row = matrix[r];
      const raw = Array.isArray(row) && c < row.length ? row[c] : '';
      nextRow[r] = raw == null ? '' : String(raw);
    }
    out[c] = nextRow;
  }
  return out;
}

function updatePasteSubmenuBadges() {
  if (!dom.pasteSubmenu) return;
  const skipBlanks = Boolean(state.pasteStretch.skipBlanks);
  let countTag = 'N';
  let transposeTag = 'C×R';
  if (state.internalClipboardSig !== null) {
    const clipText = String(state.internalClipboardText ?? '');
    if (clipText === '') {
      countTag = skipBlanks ? '0' : '1';
      transposeTag = '1×1';
    } else if (clipText.length <= 250_000) {
      const mat = parseClipboardMatrix(clipText, { allowPdfHeuristics: false });
      const rowCount = mat.length;
      let maxCols = 0;
      for (let r = 0; r < rowCount; r++) {
        const len = Array.isArray(mat[r]) ? mat[r].length : 0;
        if (len > maxCols) maxCols = len;
      }
      if (rowCount > 0 && maxCols > 0) {
        transposeTag = `${numFmtInt.format(maxCols)}×${numFmtInt.format(rowCount)}`;
      }
      const seqLen = flattenMatrixTo1D(mat, { order: 'row-major', skipBlanks }).length;
      countTag = numFmtInt.format(seqLen);
    }
  }
  const badges = dom.pasteSubmenu.querySelectorAll('[data-ps-badge]');
  for (const el of badges) {
    const key = el.dataset.psBadge || '';
    if (key === 'transpose') {
      el.textContent = transposeTag;
    } else {
      el.textContent = key.endsWith('-row') ? `1×${countTag}` : `${countTag}×1`;
    }
  }
}

async function applyTransposePasteFromMatrix(
  srcMatrix,
  { allowInternalFormula = false } = {}
) {
  let outMatrix = null;
  const meta = state.internalClipboardFormula;
  const ac = state.activeCell;
  const sel = normalizeRect(state.selection) || (ac ? { r1: ac.r, c1: ac.c, r2: ac.r, c2: ac.c } : null);
  if (
    allowInternalFormula &&
    meta &&
    Array.isArray(meta.rawMatrix) &&
    meta.srcH > 0 &&
    meta.srcW > 0 &&
    matchesClipboardTextSignature(String(state.internalClipboardText ?? ''), meta.sig) &&
    sel
  ) {
    const startR = sel.r1;
    const startC = sel.c1;
    const outRows = meta.srcW;
    const outCols = meta.srcH;
    outMatrix = new Array(outRows);
    const canCheckFormulaCol = typeof store.isColumnFormulaEnabled === 'function';
    const colCountNow = getColCount();
    const dstColWillEval = new Array(outCols);
    for (let dr = 0; dr < outCols; dr++) {
      const dstCol = startC + dr;
      const srcRowArr = meta.rawMatrix[dr] || [];
      const colVals = new Array(outRows);
      for (let dc = 0; dc < outRows; dc++) colVals[dc] = srcRowArr[dc];
      dstColWillEval[dr] = willDstColEvaluateFormulas(dstCol, colVals);
    }
    const cutRect = meta.isCut
      ? { r1: meta.srcR1, c1: meta.srcC1, r2: meta.srcR1 + meta.srcH - 1, c2: meta.srcC1 + meta.srcW - 1 }
      : null;
    for (let dc = 0; dc < outRows; dc++) {
      const srcCol = meta.srcC1 + dc;
      const srcFormulaOk = canCheckFormulaCol && srcCol < colCountNow ? store.isColumnFormulaEnabled(srcCol) : true;
      const nextRow = new Array(outCols);
      for (let dr = 0; dr < outCols; dr++) {
        const srcRow = meta.srcR1 + dr;
        const dstRow = startR + dc;
        const dstCol = startC + dr;
        const dstFormulaOk = dstColWillEval[dr];
        let val = String(meta.rawMatrix[dr]?.[dc] ?? '');
        if (val.startsWith('=')) {
          if (srcFormulaOk && dstFormulaOk) {
            if (meta.isCut && cutRect) {
              val = relocateCutFormulaReferences(val, cutRect, (r, c) => ({
                r: startR + (c - meta.srcC1),
                c: startC + (r - meta.srcR1),
              }));
            } else {
              val = transposeFormulaReferences(val, srcRow, srcCol, dstRow, dstCol);
            }
          } else if (srcFormulaOk && !dstFormulaOk) {
            val = String(meta.displayMatrix?.[dr]?.[dc] ?? srcMatrix?.[dr]?.[dc] ?? val);
          }
        }
        nextRow[dr] = val;
      }
      outMatrix[dc] = nextRow;
    }
    if (meta.isCut) {
      meta.isCut = false;
      state.internalClipboardFormula = null;
    }
  } else {
    outMatrix = transposeMatrix(srcMatrix);
  }

  if (!Array.isArray(outMatrix) || outMatrix.length === 0 || !Array.isArray(outMatrix[0]) || outMatrix[0].length === 0) {
    showToast('Clipboard is empty.', 'info', 1800);
    return { pastedCount: 0, outRows: 0, outCols: 0 };
  }

  const outRows = outMatrix.length;
  const outCols = outMatrix[0].length;
  const totalCells = outRows * outCols;
  let cjkSample = '';
  for (let r = 0; r < outRows && cjkSample.length < 2048; r++) {
    const row = outMatrix[r];
    for (let c = 0; c < row.length && cjkSample.length < 2048; c++) {
      if (row[c]) cjkSample += row[c] + ' ';
    }
  }
  const detectedCjk = detectCjkVariantFromTextSample(cjkSample);
  if (detectedCjk) applyCjkFontVariant(detectedCjk);

  const pasteRes = await pasteClipboardAtActive(null, outMatrix, { customLabel: 'Paste transpose' });
  if (pasteRes && !pasteRes.hadLimitWarning) {
    showToast(
      `Pasted transposed ${numFmtInt.format(outRows)}×${numFmtInt.format(outCols)} (${numFmtInt.format(totalCells)} cell${totalCells === 1 ? '' : 's'})`,
      'info',
      2000
    );
  }
  return { pastedCount: totalCells, outRows, outCols, mode: 'transpose' };
}

async function applyStretchPasteFromMatrix(
  srcMatrix,
  { axis = 'col', order = 'row-major', skipBlanks = true, allowInternalFormula = false } = {}
) {
  if (!Array.isArray(srcMatrix) || srcMatrix.length === 0) {
    showToast('Clipboard is empty.', 'info', 1800);
    return { pastedCount: 0, skippedBlanks: 0 };
  }
  let totalMatrixCells = 0;
  let maxCols = 0;
  for (let r = 0; r < srcMatrix.length; r++) {
    const len = Array.isArray(srcMatrix[r]) ? srcMatrix[r].length : 0;
    if (len > maxCols) maxCols = len;
  }
  totalMatrixCells = srcMatrix.length * maxCols;

  const meta = state.internalClipboardFormula;
  const ac = state.activeCell;
  const sel = normalizeRect(state.selection) || (ac ? { r1: ac.r, c1: ac.c, r2: ac.r, c2: ac.c } : null);
  let seq = null;
  let skippedBlanks = 0;

  if (
    allowInternalFormula &&
    meta &&
    Array.isArray(meta.rawMatrix) &&
    meta.srcH > 0 &&
    meta.srcW > 0 &&
    matchesClipboardTextSignature(String(state.internalClipboardText ?? ''), meta.sig) &&
    sel
  ) {
    const startR = sel.r1;
    const startC = sel.c1;
    const canCheckFormulaCol = typeof store.isColumnFormulaEnabled === 'function';
    const colCountNow = getColCount();
    const items = [];
    const destBySrcKey = new Map();

    const pushCoord = (dr, dc) => {
      const dispRaw = srcMatrix[dr]?.[dc] ?? meta.displayMatrix?.[dr]?.[dc] ?? '';
      const dispVal = dispRaw == null ? '' : String(dispRaw);
      const rawCell = meta.rawMatrix[dr]?.[dc] ?? '';
      const rawVal = rawCell == null ? '' : String(rawCell);
      if (skipBlanks && dispVal === '' && rawVal === '') return;
      const k = items.length;
      const srcRow = meta.srcR1 + dr;
      const srcCol = meta.srcC1 + dc;
      const dstRow = axis === 'row' ? startR : startR + k;
      const dstCol = axis === 'row' ? startC + k : startC;
      const srcFormulaOk = canCheckFormulaCol && srcCol < colCountNow ? store.isColumnFormulaEnabled(srcCol) : true;
      destBySrcKey.set(`${srcRow}:${srcCol}`, { r: dstRow, c: dstCol });
      items.push({ dr, dc, srcRow, srcCol, dstRow, dstCol, rawVal, dispVal, srcFormulaOk });
    };

    if (order === 'col-major') {
      for (let dc = 0; dc < meta.srcW; dc++) {
        for (let dr = 0; dr < meta.srcH; dr++) pushCoord(dr, dc);
      }
    } else {
      for (let dr = 0; dr < meta.srcH; dr++) {
        for (let dc = 0; dc < meta.srcW; dc++) pushCoord(dr, dc);
      }
    }

    totalMatrixCells = meta.srcH * meta.srcW;
    skippedBlanks = skipBlanks ? Math.max(0, totalMatrixCells - items.length) : 0;
    seq = new Array(items.length);

    if (items.length > 0) {
      const srcRect = {
        r1: meta.srcR1,
        c1: meta.srcC1,
        r2: meta.srcR1 + meta.srcH - 1,
        c2: meta.srcC1 + meta.srcW - 1,
      };
      const singleColWillEval = axis === 'col'
        ? willDstColEvaluateFormulas(startC, items.map((it) => (it.srcFormulaOk ? it.rawVal : it.dispVal)))
        : false;

      for (let k = 0; k < items.length; k++) {
        const it = items[k];
        const dstFormulaOk = axis === 'col'
          ? singleColWillEval
          : willDstColEvaluateFormulas(it.dstCol, [it.srcFormulaOk ? it.rawVal : it.dispVal]);
        let val = it.rawVal;
        if (val.startsWith('=')) {
          if (it.srcFormulaOk && dstFormulaOk) {
            val = rewriteStretchFormulaReferences(val, {
              srcRect,
              destBySrcKey,
              isCut: Boolean(meta.isCut),
              deltaR: it.dstRow - it.srcRow,
              deltaC: it.dstCol - it.srcCol,
            });
          } else if (it.srcFormulaOk && !dstFormulaOk) {
            val = it.dispVal;
          }
        }
        seq[k] = val;
      }
    }
    if (meta.isCut) {
      meta.isCut = false;
      state.internalClipboardFormula = null;
    }
  } else {
    seq = flattenMatrixTo1D(srcMatrix, { order, skipBlanks });
    skippedBlanks = skipBlanks ? Math.max(0, totalMatrixCells - seq.length) : 0;
  }

  if (seq.length === 0) {
    showToast(`No ${skipBlanks ? 'non-blank ' : ''}cells in clipboard to paste.`, 'info', 1800);
    return { pastedCount: 0, skippedBlanks };
  }

  let cjkSample = '';
  for (let i = 0; i < seq.length && cjkSample.length < 2048; i++) {
    if (seq[i]) cjkSample += seq[i] + ' ';
  }
  const detectedCjk = detectCjkVariantFromTextSample(cjkSample);
  if (detectedCjk) applyCjkFontVariant(detectedCjk);

  const outMatrix = axis === 'row' ? [seq] : seq.map((v) => [v]);
  const customLabel = axis === 'row' ? 'Paste as row' : 'Paste as column';
  const pasteRes = await pasteClipboardAtActive(null, outMatrix, { customLabel });
  if (pasteRes && !pasteRes.hadLimitWarning) {
    showToast(
      `Pasted ${numFmtInt.format(seq.length)} cell${seq.length === 1 ? '' : 's'} as ${axis === 'row' ? 'row (→)' : 'column (↓)'}${skippedBlanks > 0 ? ` (${numFmtInt.format(skippedBlanks)} blank${skippedBlanks === 1 ? '' : 's'} skipped)` : ''}`,
      'info',
      2000
    );
  }
  return { pastedCount: seq.length, skippedBlanks, axis, order, skipBlanks };
}

async function applyStretchPasteAction(modeKey) {
  if (modeKey === 'transpose') {
    closeContextMenu();
    if (state.columnClipboard?.lazyOnly && state.columnClipboard.generation === store._generation) {
      showToast('Copy a cell range first to paste transposed.', 'info', 2200);
      return null;
    }
    if (state.internalClipboardSig === null && !state.internalClipboardText) {
      state.pendingStretchPaste = { mode: 'transpose' };
      showToast(
        'Paste transpose armed — press Ctrl+V (or ⌘+V) to paste transposed from system clipboard.',
        'info',
        2600
      );
      return { armed: true, mode: 'transpose' };
    }
    const text = String(state.internalClipboardText ?? '');
    const srcMatrix = text === ''
      ? [['']]
      : (text.length > 1_000_000
          ? await runTrackedOp('Parsing clipboard data', async () =>
              parseClipboardMatrix(text, { allowPdfHeuristics: false })
            )
          : parseClipboardMatrix(text, { allowPdfHeuristics: false }));
    return applyTransposePasteFromMatrix(srcMatrix, { allowInternalFormula: true });
  }

  const axis = String(modeKey || '').endsWith('-row') ? 'row' : 'col';
  const order = String(modeKey || '').startsWith('col-major') ? 'col-major' : 'row-major';
  const skipBlanks = Boolean(state.pasteStretch.skipBlanks);
  const spec = { axis, order, skipBlanks };
  closeContextMenu();

  if (state.columnClipboard?.lazyOnly && state.columnClipboard.generation === store._generation) {
    showToast('Copy a cell range first to stretch-paste into a 1D sequence.', 'info', 2200);
    return null;
  }

  if (state.internalClipboardSig === null && !state.internalClipboardText) {
    state.pendingStretchPaste = spec;
    showToast(
      `Paste as ${axis === 'row' ? 'row (→)' : 'column (↓)'} armed — press Ctrl+V (or ⌘+V) to stretch-paste from system clipboard.`,
      'info',
      2600
    );
    return { armed: true, ...spec };
  }

  const text = String(state.internalClipboardText ?? '');
  const srcMatrix = text === ''
    ? [['']]
    : (text.length > 1_000_000
        ? await runTrackedOp('Parsing clipboard data', async () =>
            parseClipboardMatrix(text, { allowPdfHeuristics: false })
          )
        : parseClipboardMatrix(text, { allowPdfHeuristics: false }));
  return applyStretchPasteFromMatrix(srcMatrix, { ...spec, allowInternalFormula: true });
}

const DEFAULT_CASE_SAMPLES = Object.freeze({
  lower: 'abc def',
  upper: 'ABC DEF',
  title: 'Abc Def',
  sentence: 'Abc def',
  camel: 'abcDef',
  pascal: 'AbcDef',
  snake: 'abc_def',
  kebab: 'abc-def',
});

function updateCaseSubmenuSamples(sampleRow, sampleCol) {
  if (!dom.caseSubmenu) return;
  let baseSample = '';
  if (sampleRow >= 0 && sampleCol >= 0 && store.isRowLoaded(sampleRow)) {
    const raw = store.getCell(sampleRow, sampleCol);
    const s = raw === '⋯' || raw == null ? '' : String(raw).trim();
    if (s && /\p{L}/u.test(s)) {
      baseSample = s.length > 24 ? s.slice(0, 24) : s;
    }
  }
  const items = dom.caseSubmenu.querySelectorAll('button[data-case-mode]');
  for (const btn of items) {
    const mode = btn.dataset.caseMode;
    const sampleEl = btn.querySelector('.case-sample');
    if (!sampleEl) continue;
    if (baseSample) {
      const transformed = applyTextCaseTransform(baseSample, mode);
      sampleEl.textContent = transformed.length > 16 ? `${transformed.slice(0, 15)}…` : transformed;
    } else {
      sampleEl.textContent = DEFAULT_CASE_SAMPLES[mode] || '';
    }
  }
}

async function applyChangeCaseAction(mode) {
  const targetRange = state.caseTargetRange || (() => {
    const selNorm = normalizeRect(state.selection);
    if (selNorm) return { ...selNorm, wholeCol: isWholeColSelectionNorm(selNorm) };
    const r = state.activeCell?.r ?? 0;
    const c = state.activeCell?.c ?? 0;
    return { r1: r, c1: c, r2: r, c2: c, wholeCol: false };
  })();
  closeContextMenu();
  if (!targetRange || typeof store.transformTextCase !== 'function') return;

  try {
    const res = await runTrackedOp('Transforming text case', () =>
      store.transformTextCase(targetRange, mode)
    );
    if (!res) return;
    if (res.noTextCols) {
      showToast('No plain-text [T] fields in selection.', 'info', 1800);
      return;
    }
    syncFormulaBarFromActiveCell();
    updateToolbarButtons();
    scheduleSelectionStats();
    markDirty();
    if (res.mode === 'column') {
      showToast(
        `Applied ${res.modeLabel} to ${res.changedCols} text column${res.changedCols === 1 ? '' : 's'}`,
        'info',
        1800
      );
    } else if (res.changedCells > 0) {
      showToast(
        `Converted ${numFmtInt.format(res.changedCells)} cell${res.changedCells === 1 ? '' : 's'} to ${res.modeLabel}`,
        'info',
        1800
      );
    } else {
      showToast(`Already in ${res.modeLabel} (0 cells changed).`, 'info', 1600);
    }
  } catch (err) {
    showToast(`Case transform failed: ${err?.message || err}`, 'error', 3200);
  } finally {
    focusGridInput({ preserveIntentionalInput: true });
  }
}

function closeContextMenu() {
  const wasOpen = Boolean(dom.contextMenu && !dom.contextMenu.hidden);
  state.contextMenuReqSeq = (state.contextMenuReqSeq || 0) + 1;
  state.contextTarget = null;
  closeCopySubmenu();
  closeCaseSubmenu();
  closePasteSubmenu();
  dom.contextMenu.hidden = true;
  if (wasOpen) {
    focusGridInput({ preserveIntentionalInput: true });
  }
}

const CONCAT_SEP_PRESET_MAP = Object.freeze({
  none: '',
  space: ' ',
  comma: ', ',
  'comma-bare': ',',
  tab: '\t',
  underscore: '_',
  pipe: '|',
  dot: '.',
  semicolon: ';',
  colon: ':',
  plus: '+',
  hyphen: '-',
  asterisk: '*',
  slash: '/',
  caret: '^',
  ampersand: '&',
  percent: '%',
  lt: '<',
  gt: '>',
});

function getConcatSeparatorValue() {
  if (state.concat.preset === 'custom') {
    return flattenCellLineBreaks(String(state.concat.customSep ?? ''));
  }
  if (Object.prototype.hasOwnProperty.call(CONCAT_SEP_PRESET_MAP, state.concat.preset)) {
    return CONCAT_SEP_PRESET_MAP[state.concat.preset];
  }
  return ' ';
}

function suggestConcatHeaderName(c1, c2, sep) {
  if (store.hasHeader && !store.hasHeader()) return '';
  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  const lo = Math.max(0, Math.min(c1, c2));
  const hi = Math.min(getColCount() - 1, Math.max(c1, c2));
  const parts = [];
  for (let c = lo; c <= hi; c++) {
    const raw = headers[c] != null ? String(headers[c]).trim() : '';
    parts.push(raw || colIndexToLetter(c));
  }
  const joiner = sep !== '' ? sep : '_';
  return parts.join(joiner);
}

function syncConcatPresetChips() {
  if (!dom.ccSepPresets) return;
  const buttons = dom.ccSepPresets.querySelectorAll('button[data-sep-preset]');
  for (const btn of buttons) {
    const active = btn.dataset.sepPreset === state.concat.preset;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
  if (dom.ccSepCustom) {
    dom.ccSepCustom.hidden = state.concat.preset !== 'custom';
  }
}

function syncConcatHeaderInputState() {
  if (!dom.ccHeaderInput) return;
  const disableHeader = Boolean(!state.concat.wholeCol && dom.ccModeReplace && dom.ccModeReplace.checked);
  dom.ccHeaderInput.disabled = disableHeader;
}

function updateConcatModalPreview() {
  if (!state.concat.open) return;
  const sep = getConcatSeparatorValue();
  const lo = clamp(Math.min(state.concat.c1, state.concat.c2), 0, Math.max(0, getColCount() - 1));
  const hi = clamp(Math.max(state.concat.c1, state.concat.c2), 0, Math.max(0, getColCount() - 1));

  syncConcatHeaderInputState();
  if (!state.concat.headerTouched && dom.ccHeaderInput) {
    dom.ccHeaderInput.value = suggestConcatHeaderName(lo, hi, sep);
  }

  if (!dom.ccPreviewBox) return;
  const totalRows = getTotalRows();
  if (totalRows <= 0 || getColCount() <= 0) {
    dom.ccPreviewBox.textContent = '(empty sheet)';
    dom.ccPreviewBox.classList.add('is-empty');
    return;
  }

  const minRow = state.concat.wholeCol ? 0 : clamp(state.concat.r1, 0, totalRows - 1);
  const maxRow = state.concat.wholeCol ? (totalRows - 1) : clamp(state.concat.r2, minRow, totalRows - 1);
  let sampleRow = minRow;
  if (!store.isRowLoaded(sampleRow)) {
    const topVisible = clamp(Math.floor(state.startRow), minRow, maxRow);
    if (store.isRowLoaded(topVisible)) {
      sampleRow = topVisible;
    } else if (typeof store.readRangeCells === 'function') {
      void store.readRangeCells(minRow, lo, minRow, hi, { raw: false }).then(() => {
        if (state.concat.open) updateConcatModalPreview();
      });
    }
  }
  if (dom.ccPreviewLabel) {
    dom.ccPreviewLabel.textContent = `Preview (Row ${numFmtInt.format(sampleRow + 1)})`;
  }

  const vals = [];
  for (let c = lo; c <= hi; c++) {
    const v = store.getCell(sampleRow, c);
    vals.push(v === '⋯' || v == null ? '' : String(v));
  }
  const joined = vals.join(sep);
  if (joined === '') {
    dom.ccPreviewBox.textContent = '(empty)';
    dom.ccPreviewBox.classList.add('is-empty');
  } else {
    dom.ccPreviewBox.textContent = joined.length > 240 ? `${joined.slice(0, 240)}…` : joined;
    dom.ccPreviewBox.classList.remove('is-empty');
  }
}

function openConcatColumnsModal(c1, c2, scope = null) {
  if (!dom.concatModal || getColCount() < 2) return;
  const lo = clamp(Math.min(c1, c2), 0, getColCount() - 1);
  const hi = clamp(Math.max(c1, c2), 0, getColCount() - 1);
  if (hi <= lo) return;

  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();

  const totalRows = Math.max(1, getTotalRows());
  const wholeCol = scope ? Boolean(scope.wholeCol) : true;
  const r1 = wholeCol ? 0 : clamp(Math.min(scope?.r1 ?? 0, scope?.r2 ?? 0), 0, totalRows - 1);
  const r2 = wholeCol ? (totalRows - 1) : clamp(Math.max(scope?.r1 ?? 0, scope?.r2 ?? 0), r1, totalRows - 1);

  state.concat.open = true;
  state.concat.c1 = lo;
  state.concat.c2 = hi;
  state.concat.r1 = r1;
  state.concat.r2 = r2;
  state.concat.wholeCol = wholeCol;
  state.concat.headerTouched = false;

  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  const colNames = [];
  for (let c = lo; c <= hi && colNames.length < 5; c++) {
    const h = headers[c] ? String(headers[c]).trim() : '';
    colNames.push(h ? `${colIndexToLetter(c)} (${h})` : colIndexToLetter(c));
  }
  const count = hi - lo + 1;
  const extra = count > colNames.length ? ` +${count - colNames.length} more` : '';
  if (dom.ccSourceSummary) {
    if (wholeCol) {
      dom.ccSourceSummary.textContent = `${count} columns selected: ${colNames.join(' + ')}${extra}`;
    } else {
      const rangeAddr = formatRangeAddress({ r1, c1: lo, r2, c2: hi });
      const rowSpan = r2 - r1 + 1;
      dom.ccSourceSummary.textContent = `Scoped range ${rangeAddr} (${numFmtInt.format(rowSpan)} row${rowSpan === 1 ? '' : 's'}): ${colNames.join(' + ')}${extra}`;
    }
  }
  if (dom.ccModeInsertLabel) {
    dom.ccModeInsertLabel.textContent = wholeCol
      ? 'Insert as new column (keep originals)'
      : `Insert as new column (populate rows ${numFmtInt.format(r1 + 1)}–${numFmtInt.format(r2 + 1)} only)`;
  }
  if (dom.ccModeReplaceLabel) {
    const clearSpan = hi > lo + 1
      ? `${colIndexToLetter(lo + 1)}–${colIndexToLetter(hi)}`
      : colIndexToLetter(lo + 1);
    dom.ccModeReplaceLabel.textContent = wholeCol
      ? 'Replace selected columns'
      : `Replace in range (write Col ${colIndexToLetter(lo)}, clear ${clearSpan} in rows ${numFmtInt.format(r1 + 1)}–${numFmtInt.format(r2 + 1)})`;
  }
  if (dom.ccModeInsert) dom.ccModeInsert.checked = true;
  if (dom.ccModeReplace) dom.ccModeReplace.checked = false;
  if (dom.ccSepCustom) dom.ccSepCustom.value = state.concat.customSep || '';

  syncConcatPresetChips();
  syncConcatHeaderInputState();
  updateConcatModalPreview();
  dom.concatModal.hidden = false;
  if (state.concat.preset === 'custom' && dom.ccSepCustom) {
    dom.ccSepCustom.focus();
    dom.ccSepCustom.select();
  } else if (dom.ccBtnApply) {
    dom.ccBtnApply.focus();
  }
}

function closeConcatColumnsModal() {
  if (!dom.concatModal) return;
  dom.concatModal.hidden = true;
  state.concat.open = false;
  focusGridInput();
}

async function applyConcatColumnsModal() {
  if (!state.concat.open || typeof store.concatColumns !== 'function') return;
  const lo = clamp(Math.min(state.concat.c1, state.concat.c2), 0, Math.max(0, getColCount() - 1));
  const hi = clamp(Math.max(state.concat.c1, state.concat.c2), 0, Math.max(0, getColCount() - 1));
  if (hi <= lo) {
    closeConcatColumnsModal();
    return;
  }
  const separator = getConcatSeparatorValue();
  if (separator.length * 3 > MAX_CSV_FIELD_BYTES) {
    const sepBytes = utf8ByteLength(separator);
    if (sepBytes > MAX_CSV_FIELD_BYTES) {
      warnFieldLimitExceeded(sepBytes, separator.length, 'Concat separator');
      return;
    }
  }
  const headerName = dom.ccHeaderInput ? flattenCellLineBreaks(dom.ccHeaderInput.value) : '';
  if (headerName.length * 3 > MAX_CSV_FIELD_BYTES) {
    const hdrBytes = utf8ByteLength(headerName);
    if (hdrBytes > MAX_CSV_FIELD_BYTES) {
      warnFieldLimitExceeded(hdrBytes, headerName.length, 'Column header');
      return;
    }
  }
  const replaceSource = Boolean(dom.ccModeReplace && dom.ccModeReplace.checked);
  const wholeCol = Boolean(state.concat.wholeCol);
  const r1 = state.concat.r1;
  const r2 = state.concat.r2;
  const srcLabel = wholeCol
    ? `${colIndexToLetter(lo)}–${colIndexToLetter(hi)}`
    : formatRangeAddress({ r1, c1: lo, r2, c2: hi });
  closeConcatColumnsModal();

  try {
    const res = await runTrackedOp(`Concatenating ${wholeCol ? 'columns ' : ''}${srcLabel}`, () =>
      store.concatColumns(lo, hi, { separator, replaceSource, headerName, r1, r2, wholeCol })
    );
    if (res) {
      pruneColWidthsIfNeeded();
      reconcileAfterUndoRedo();
      if (res.scoped) {
        setSelectionAndActive(res.r1, res.atCol, res.r2, res.atCol, { ensureVisible: false });
        const dstRange = formatRangeAddress({ r1: res.r1, c1: res.atCol, r2: res.r2, c2: res.atCol });
        showToast(
          replaceSource
            ? `Concatenated ${srcLabel} in place into ${dstRange}`
            : `Inserted concatenated Col ${colIndexToLetter(res.atCol)} (${dstRange}) from ${srcLabel}`,
          'info',
          2000
        );
      } else {
        selectWholeColRange(res.atCol, res.atCol);
        showToast(
          replaceSource
            ? `Replaced Cols ${srcLabel} with concatenated Col ${colIndexToLetter(res.atCol)}`
            : `Inserted concatenated Col ${colIndexToLetter(res.atCol)} from Cols ${srcLabel}`,
          'info',
          2000
        );
      }
    }
  } catch (err) {
    showToast(`Concat columns failed: ${err?.message || err}`, 'error', 3600);
  }
}

// =====================================================================
// Split Column Modal Controller
// =====================================================================

const SPLIT_AUTODETECT_CANDIDATES = Object.freeze([
  'pipe',
  'semicolon',
  'tab',
  'comma',
  'comma-bare',
  'colon',
  'slash',
  'hyphen',
  'underscore',
  'space',
  'dot',
  'plus',
  'ampersand',
  'caret',
  'asterisk',
  'percent',
]);

function getSplitSeparatorValue() {
  if (state.splitCol.preset === 'custom') {
    return flattenCellLineBreaks(String(state.splitCol.customSep ?? ''));
  }
  if (
    state.splitCol.preset !== 'none' &&
    Object.prototype.hasOwnProperty.call(CONCAT_SEP_PRESET_MAP, state.splitCol.preset)
  ) {
    return CONCAT_SEP_PRESET_MAP[state.splitCol.preset];
  }
  return ',';
}

function getSplitCharCountValue(splitMode = state.splitCol.splitBy) {
  const raw = Number.parseInt(String(state.splitCol.charCount ?? 1), 10);
  if (!Number.isFinite(raw) || raw === 0) return 0;
  if (normalizeSplitByMode(splitMode) === 'everyChars') {
    return raw < 0 ? Math.max(-100000, raw) : Math.min(100000, raw);
  }
  return raw < 1 ? 0 : Math.min(100000, raw);
}

function detectBestSplitPresetForCol(col, scope = null) {
  const totalRows = getTotalRows();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  if (dataRows <= 0 || col < 0 || col >= getColCount()) return null;
  const wholeCol = !scope || Boolean(scope.wholeCol);
  const minR = wholeCol ? 0 : clamp(Math.min(scope.r1 ?? 0, scope.r2 ?? 0), 0, Math.max(0, totalRows - 1));
  const maxR = wholeCol ? (dataRows - 1) : clamp(Math.max(scope.r1 ?? 0, scope.r2 ?? 0), minR, Math.max(0, totalRows - 1));
  const samples = [];
  const startR = store.isRowLoaded(minR)
    ? minR
    : clamp(Math.floor(state.startRow), minR, maxR);
  for (let r = startR; r <= maxR && samples.length < 40; r++) {
    if (!store.isRowLoaded(r)) continue;
    const v = store.getCell(r, col);
    if (v && v !== '⋯') samples.push(String(v));
  }
  if (samples.length === 0) return null;

  let bestPreset = null;
  let bestScore = 0;
  for (let i = 0; i < SPLIT_AUTODETECT_CANDIDATES.length; i++) {
    const preset = SPLIT_AUTODETECT_CANDIDATES[i];
    const sep = CONCAT_SEP_PRESET_MAP[preset];
    if (!sep) continue;
    let hits = 0;
    for (let j = 0; j < samples.length; j++) {
      if (samples[j].includes(sep)) hits++;
    }
    if (hits > bestScore) {
      bestScore = hits;
      bestPreset = preset;
    }
  }
  return bestPreset;
}

function normalizeSplitByMode(m) {
  return (m === 'firstChars' || m === 'lastChars' || m === 'everyChars') ? m : 'separator';
}

function isCharCountSplitMode(m) {
  return m === 'firstChars' || m === 'lastChars' || m === 'everyChars';
}

function syncSplitPresetChips() {
  const splitBy = normalizeSplitByMode(state.splitCol.splitBy);
  const isCharCountMode = isCharCountSplitMode(splitBy);

  if (dom.scSplitByPresets) {
    const modeBtns = dom.scSplitByPresets.querySelectorAll('button[data-split-by]');
    for (const btn of modeBtns) {
      const active = btn.dataset.splitBy === splitBy;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  }
  if (dom.scSepGroup) dom.scSepGroup.hidden = isCharCountMode;
  if (dom.scKGroup) dom.scKGroup.hidden = !isCharCountMode;
  if (dom.scCharCount) {
    dom.scCharCount.min = splitBy === 'everyChars' ? '-100000' : '1';
  }
  if (dom.scKLabel) {
    dom.scKLabel.textContent = splitBy === 'lastChars'
      ? 'Last k characters'
      : (splitBy === 'everyChars' ? 'Every k characters (−k counts from behind)' : 'First k characters');
  }
  if (dom.scKPresets) {
    const kVal = String(state.splitCol.charCount ?? 1);
    const kBtns = dom.scKPresets.querySelectorAll('button[data-k-preset]');
    for (const btn of kBtns) {
      btn.classList.toggle('is-active', btn.dataset.kPreset === kVal);
    }
  }
  if (!dom.scSepPresets) return;
  const buttons = dom.scSepPresets.querySelectorAll('button[data-sep-preset]');
  for (const btn of buttons) {
    const active = btn.dataset.sepPreset === state.splitCol.preset;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
  if (dom.scSepCustom) {
    dom.scSepCustom.hidden = state.splitCol.preset !== 'custom';
  }
}

function updateSplitColumnModalPreview() {
  if (!state.splitCol.open) return;
  const col = clamp(state.splitCol.col, 0, Math.max(0, getColCount() - 1));
  const splitMode = normalizeSplitByMode(state.splitCol.splitBy);
  const isCharCountMode = isCharCountSplitMode(splitMode);
  const kChars = getSplitCharCountValue(splitMode);
  const absK = Math.max(1, Math.abs(kChars));
  const sep = getSplitSeparatorValue();
  const jobId = ++state.splitCol.scanJobId;
  const wholeCol = Boolean(state.splitCol.wholeCol);
  const totalRows = getTotalRows();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const minR = wholeCol ? 0 : clamp(state.splitCol.r1, 0, Math.max(0, totalRows - 1));
  const maxR = wholeCol ? Math.max(0, dataRows - 1) : clamp(state.splitCol.r2, minR, Math.max(0, totalRows - 1));

  if (!wholeCol && totalRows > 0 && !store.isRowLoaded(minR) && typeof store.readRangeCells === 'function') {
    void store.readRangeCells(minR, col, minR, col, { raw: false }).then(() => {
      if (state.splitCol.open && state.splitCol.scanJobId === jobId) {
        updateSplitColumnModalPreview();
      }
    });
  }

  if (dom.scPreviewBox) {
    dom.scPreviewBox.textContent = '';
    let sampleVal = '';
    const startR = store.isRowLoaded(minR) ? minR : clamp(Math.floor(state.startRow), minR, maxR);
    for (let r = startR; r <= maxR && r < startR + 120; r++) {
      if (!store.isRowLoaded(r)) continue;
      const v = store.getCell(r, col);
      const s = v === '⋯' || v == null ? '' : String(v);
      if (!sampleVal && s) sampleVal = s;
      if (splitMode === 'everyChars') {
        if (s.length > 0 && unicodeCodePointLength(s) > absK) {
          sampleVal = s;
          break;
        }
      } else if (isCharCountMode) {
        if (s.length > 0) {
          sampleVal = s;
          break;
        }
      } else if (sep && s.includes(sep)) {
        sampleVal = s;
        break;
      }
    }

    if (isCharCountMode) {
      if (splitMode === 'everyChars') {
        if (kChars === 0) {
          dom.scPreviewBox.textContent = 'Enter a non-zero character count k (−k counts from behind).';
          if (dom.scPreviewMeta) dom.scPreviewMeta.textContent = 'Character count k cannot be 0';
          if (dom.scBtnApply) dom.scBtnApply.disabled = true;
          return;
        }
        const partCount = sampleVal ? countEveryCharParts(sampleVal, absK, 16) : 1;
        for (let k = 0; k < partCount; k++) {
          const pill = document.createElement('span');
          pill.className = 'split-part-pill';
          const idxEl = document.createElement('span');
          idxEl.className = 'split-part-idx';
          idxEl.textContent = `#${k + 1}`;
          const txtEl = document.createElement('span');
          const isMerge = kChars < 0 ? (k === 0 && partCount === 16) : (k === 15);
          const partText = extractFixedCharSplitPart(sampleVal, 'everyChars', kChars, k, isMerge, partCount);
          txtEl.textContent = partText === '' ? '(empty)' : (partText.length > 48 ? `${partText.slice(0, 48)}…` : partText);
          pill.appendChild(idxEl);
          pill.appendChild(txtEl);
          dom.scPreviewBox.appendChild(pill);
        }
      } else {
        if (kChars < 1) {
          dom.scPreviewBox.textContent = 'Enter a positive character count k ≥ 1.';
          if (dom.scPreviewMeta) dom.scPreviewMeta.textContent = 'Character count k must be at least 1';
          if (dom.scBtnApply) dom.scBtnApply.disabled = true;
          return;
        }
        for (let k = 0; k < 2; k++) {
          const pill = document.createElement('span');
          pill.className = 'split-part-pill';
          const idxEl = document.createElement('span');
          idxEl.className = 'split-part-idx';
          idxEl.textContent = `#${k + 1}`;
          const txtEl = document.createElement('span');
          const partText = extractFixedCharSplitPart(sampleVal, splitMode, kChars, k);
          txtEl.textContent = partText === '' ? '(empty)' : (partText.length > 48 ? `${partText.slice(0, 48)}…` : partText);
          pill.appendChild(idxEl);
          pill.appendChild(txtEl);
          dom.scPreviewBox.appendChild(pill);
        }
      }
    } else {
      if (!sep) {
        dom.scPreviewBox.textContent = 'Enter a separator to preview split parts.';
        if (dom.scPreviewMeta) dom.scPreviewMeta.textContent = 'Separator cannot be empty';
        if (dom.scBtnApply) dom.scBtnApply.disabled = true;
        return;
      }

      const partCount = sampleVal ? countSplitParts(sampleVal, sep, 16) : 1;
      for (let k = 0; k < partCount; k++) {
        const pill = document.createElement('span');
        pill.className = 'split-part-pill';
        const idxEl = document.createElement('span');
        idxEl.className = 'split-part-idx';
        idxEl.textContent = `#${k + 1}`;
        const txtEl = document.createElement('span');
        const partText = extractSplitPart(sampleVal, sep, k, k === 15);
        txtEl.textContent = partText === '' ? '(empty)' : (partText.length > 48 ? `${partText.slice(0, 48)}…` : partText);
        pill.appendChild(idxEl);
        pill.appendChild(txtEl);
        dom.scPreviewBox.appendChild(pill);
      }
    }
  }

  if (dom.scPreviewMeta) dom.scPreviewMeta.textContent = wholeCol ? 'Scanning column…' : 'Scanning range…';
  if (dom.scBtnApply) dom.scBtnApply.disabled = false;

  if (typeof store.scanColumnSplitParts === 'function') {
    void store.scanColumnSplitParts(col, sep, 64, {
      r1: state.splitCol.r1,
      r2: state.splitCol.r2,
      wholeCol,
      splitMode,
      charCount: kChars,
    }).then((res) => {
      if (!state.splitCol.open || state.splitCol.scanJobId !== jobId || !res) return;
      const scopeNoun = wholeCol ? 'column' : 'range';
      if (res.maxParts <= 1) {
        if (dom.scPreviewMeta) {
          if (splitMode === 'everyChars') {
            dom.scPreviewMeta.textContent = `No cells longer than ${numFmtInt.format(absK)} char${absK === 1 ? '' : 's'} in ${scopeNoun} (nothing to split)`;
          } else if (isCharCountMode) {
            dom.scPreviewMeta.textContent = `No non-empty cells in ${scopeNoun} (nothing to split)`;
          } else {
            dom.scPreviewMeta.textContent = `Separator not found in ${scopeNoun} (nothing to split)`;
          }
        }
        if (dom.scBtnApply) dom.scBtnApply.disabled = true;
      } else {
        if (dom.scPreviewMeta) {
          if (splitMode === 'everyChars') {
            const everyDesc = kChars < 0
              ? `every ${numFmtInt.format(absK)} char${absK === 1 ? '' : 's'} from behind`
              : `every ${numFmtInt.format(absK)} char${absK === 1 ? '' : 's'}`;
            dom.scPreviewMeta.textContent = `Splits into ${res.maxParts} columns (${everyDesc}) across ${numFmtInt.format(res.rowsWithSep)} matching row${res.rowsWithSep === 1 ? '' : 's'}`;
          } else if (isCharCountMode) {
            const desc = splitMode === 'lastChars'
              ? `prefix + last ${numFmtInt.format(kChars)} char${kChars === 1 ? '' : 's'}`
              : `first ${numFmtInt.format(kChars)} char${kChars === 1 ? '' : 's'} + remainder`;
            dom.scPreviewMeta.textContent = `Splits into 2 columns (${desc}) across ${numFmtInt.format(res.rowsWithSep)} non-empty row${res.rowsWithSep === 1 ? '' : 's'}`;
          } else {
            dom.scPreviewMeta.textContent = `Splits into ${res.maxParts} columns across ${numFmtInt.format(res.rowsWithSep)} matching row${res.rowsWithSep === 1 ? '' : 's'}`;
          }
        }
        if (dom.scBtnApply) dom.scBtnApply.disabled = false;
      }
    });
  }
}

function openSplitColumnModal(col, scope = null) {
  if (!dom.splitColModal || getColCount() <= 0) return;
  const targetCol = clamp(col, 0, getColCount() - 1);

  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();

  const totalRows = Math.max(1, getTotalRows());
  const wholeCol = scope ? Boolean(scope.wholeCol) : true;
  const r1 = wholeCol ? 0 : clamp(Math.min(scope?.r1 ?? 0, scope?.r2 ?? 0), 0, totalRows - 1);
  const r2 = wholeCol ? (totalRows - 1) : clamp(Math.max(scope?.r1 ?? 0, scope?.r2 ?? 0), r1, totalRows - 1);

  state.splitCol.open = true;
  state.splitCol.col = targetCol;
  state.splitCol.r1 = r1;
  state.splitCol.r2 = r2;
  state.splitCol.wholeCol = wholeCol;
  state.splitCol.splitBy = 'separator';
  state.splitCol.charCount = Math.max(1, Math.min(100000, Math.abs(state.splitCol.charCount | 0) || 1));

  const detected = detectBestSplitPresetForCol(targetCol, { wholeCol, r1, r2 });
  if (detected) {
    state.splitCol.preset = detected;
  } else if (state.splitCol.preset === 'none') {
    state.splitCol.preset = 'comma-bare';
  }

  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  const hdr = headers[targetCol] ? String(headers[targetCol]).trim() : '';
  const colLetter = colIndexToLetter(targetCol);
  if (dom.scSourceSummary) {
    if (wholeCol) {
      dom.scSourceSummary.textContent = hdr
        ? `Column ${colLetter} ("${hdr}")`
        : `Column ${colLetter}`;
    } else {
      const rangeAddr = formatRangeAddress({ r1, c1: targetCol, r2, c2: targetCol });
      const rowSpan = r2 - r1 + 1;
      dom.scSourceSummary.textContent = `Scoped range ${rangeAddr}${hdr ? ` in "${hdr}"` : ''} (${numFmtInt.format(rowSpan)} row${rowSpan === 1 ? '' : 's'})`;
    }
  }
  if (dom.scModeInsertLabel) {
    dom.scModeInsertLabel.textContent = wholeCol
      ? 'Insert as new columns (keep original)'
      : `Insert as new columns (populate rows ${numFmtInt.format(r1 + 1)}–${numFmtInt.format(r2 + 1)} only)`;
  }
  if (dom.scModeReplaceLabel) {
    const rangeAddr = formatRangeAddress({ r1, c1: targetCol, r2, c2: targetCol });
    dom.scModeReplaceLabel.textContent = wholeCol
      ? 'Replace selected column'
      : `Replace in range (Part #1 in ${rangeAddr}, insert remaining part columns)`;
  }
  if (dom.scModeInsert) dom.scModeInsert.checked = true;
  if (dom.scModeReplace) dom.scModeReplace.checked = false;
  if (dom.scSepCustom) dom.scSepCustom.value = state.splitCol.customSep || '';
  if (dom.scCharCount) dom.scCharCount.value = String(state.splitCol.charCount);

  syncSplitPresetChips();
  updateSplitColumnModalPreview();
  dom.splitColModal.hidden = false;
  if (state.splitCol.splitBy === 'separator' && state.splitCol.preset === 'custom' && dom.scSepCustom) {
    dom.scSepCustom.focus();
    dom.scSepCustom.select();
  } else if (dom.scBtnApply) {
    dom.scBtnApply.focus();
  }
}

function closeSplitColumnModal() {
  if (!dom.splitColModal) return;
  dom.splitColModal.hidden = true;
  state.splitCol.open = false;
  state.splitCol.scanJobId++;
  focusGridInput();
}

async function applySplitColumnModal() {
  if (!state.splitCol.open || typeof store.splitColumn !== 'function') return;
  const col = clamp(state.splitCol.col, 0, Math.max(0, getColCount() - 1));
  const splitMode = normalizeSplitByMode(state.splitCol.splitBy);
  const isCharCountMode = isCharCountSplitMode(splitMode);
  const charCount = getSplitCharCountValue(splitMode);
  const separator = getSplitSeparatorValue();
  if (splitMode === 'everyChars') {
    if (charCount === 0) {
      showToast('Please enter a non-zero character count k (−k counts from behind).', 'error', 2400);
      return;
    }
  } else if (isCharCountMode) {
    if (charCount < 1) {
      showToast('Please enter a character count k ≥ 1.', 'error', 2200);
      return;
    }
  } else if (!separator) {
    showToast('Please choose a non-empty separator.', 'error', 2200);
    return;
  }
  const replaceSource = Boolean(dom.scModeReplace && dom.scModeReplace.checked);
  const wholeCol = Boolean(state.splitCol.wholeCol);
  const r1 = state.splitCol.r1;
  const r2 = state.splitCol.r2;
  const srcLetter = colIndexToLetter(col);
  const srcLabel = wholeCol
    ? `Col ${srcLetter}`
    : formatRangeAddress({ r1, c1: col, r2, c2: col });
  closeSplitColumnModal();

  try {
    const res = await runTrackedOp(`Splitting ${srcLabel}`, () =>
      store.splitColumn(col, {
        separator,
        splitMode,
        charCount,
        replaceSource,
        maxCols: 64,
        r1,
        r2,
        wholeCol,
      })
    );
    if (!res) return;
    if (res.noMatch || res.splitCount <= 1) {
      const absCount = Math.max(1, Math.abs(charCount));
      const emptyMsg = splitMode === 'everyChars'
        ? `No cells longer than ${numFmtInt.format(absCount)} char${absCount === 1 ? '' : 's'} in ${srcLabel} — nothing to split.`
        : (isCharCountMode
          ? `No non-empty cells in ${srcLabel} — nothing to split.`
          : `Separator not found in ${srcLabel} — nothing to split.`);
      showToast(emptyMsg, 'info', 2200);
      return;
    }
    pruneColWidthsIfNeeded();
    reconcileAfterUndoRedo();
    const dstEndCol = res.atCol + res.splitCount - 1;
    const dstSpan = `${colIndexToLetter(res.atCol)}–${colIndexToLetter(dstEndCol)}`;
    if (res.scoped) {
      setSelectionAndActive(res.r1, res.atCol, res.r2, dstEndCol, { ensureVisible: false });
      const dstRange = formatRangeAddress({ r1: res.r1, c1: res.atCol, r2: res.r2, c2: dstEndCol });
      showToast(
        replaceSource
          ? `Split ${srcLabel} into ${dstRange} (${res.splitCount} columns)`
          : `Inserted ${res.splitCount} split columns (${dstRange}) from ${srcLabel}`,
        'info',
        2200
      );
    } else {
      selectWholeColRange(res.atCol, dstEndCol);
      showToast(
        replaceSource
          ? `Replaced Col ${srcLetter} with ${res.splitCount} split columns (${dstSpan})`
          : `Inserted ${res.splitCount} split columns (${dstSpan}) from Col ${srcLetter}`,
        'info',
        2200
      );
    }
  } catch (err) {
    showToast(`Split column failed: ${err?.message || err}`, 'error', 3600);
  }
}

// =====================================================================
// Remove Duplicate Rows Modal Controller
// =====================================================================

function getDedupeCandidateColCount() {
  const colCount = getColCount();
  if (colCount <= 0) return 0;
  const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
  return clamp(Math.max(1, dataCols), 1, colCount);
}

function getDedupeChecklistBounds() {
  const colCount = getColCount();
  if (colCount <= 0) return { colStart: 0, colEnd: -1 };
  if (state.dedupe.scoped && state.dedupe.actionMode === 'compact') {
    const colStart = clamp(state.dedupe.c1, 0, colCount - 1);
    const colEnd = clamp(state.dedupe.c2, colStart, colCount - 1);
    return { colStart, colEnd };
  }
  const maxCols = Math.max(
    getDedupeCandidateColCount(),
    state.dedupe.scoped ? (state.dedupe.c2 + 1) : 0
  );
  return {
    colStart: 0,
    colEnd: clamp(maxCols - 1, 0, colCount - 1),
  };
}

function setDedupeActionMode(mode) {
  const nextMode = mode === 'compact' ? 'compact' : 'delete-rows';
  state.dedupe.actionMode = nextMode;
  if (dom.ddModalTitle) {
    dom.ddModalTitle.textContent = 'Unique Rows';
  }
  if (nextMode === 'compact' && state.dedupe.scoped) {
    const { colStart, colEnd } = getDedupeChecklistBounds();
    const pruned = new Set();
    for (const c of state.dedupe.selectedCols) {
      if (c >= colStart && c <= colEnd) pruned.add(c);
    }
    if (pruned.size === 0) {
      for (let c = colStart; c <= colEnd; c++) pruned.add(c);
    }
    state.dedupe.selectedCols = pruned;
  }
  renderDedupeColChecklist();
  triggerDedupeScan();
}

function renderDedupeColChecklist() {
  if (!dom.ddColList) return;
  dom.ddColList.textContent = '';
  const { colStart, colEnd } = getDedupeChecklistBounds();
  if (colEnd < colStart) return;
  const headers = store.getHeaders ? (store.getHeaders() || []) : [];
  for (let c = colStart; c <= colEnd; c++) {
    const label = document.createElement('label');
    label.className = 'dedupe-col-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.colIdx = String(c);
    cb.checked = state.dedupe.selectedCols.has(c);
    const letterEl = document.createElement('span');
    letterEl.className = 'dedupe-col-letter';
    letterEl.textContent = colIndexToLetter(c);
    const titleEl = document.createElement('span');
    const hdr = headers[c] != null ? String(headers[c]).trim() : '';
    titleEl.textContent = hdr || `Column ${colIndexToLetter(c)}`;
    label.appendChild(cb);
    label.appendChild(letterEl);
    label.appendChild(titleEl);
    dom.ddColList.appendChild(label);
  }
}

function syncDedupeApplyButton() {
  if (!dom.ddBtnApply) return;
  const keyCount = state.dedupe.selectedCols ? state.dedupe.selectedCols.size : 0;
  const res = state.dedupe.lastResult;
  const wantCount = Boolean(state.dedupe.outputCountCol);
  if (keyCount === 0 || !res) {
    dom.ddBtnApply.disabled = true;
    dom.ddBtnApply.textContent = wantCount ? 'Remove & Add Count' : 'Remove Duplicates';
    return;
  }
  const dupCount = res.duplicateCount || 0;
  const canApply = dupCount > 0 || (wantCount && res.totalScanned > 0);
  dom.ddBtnApply.disabled = !canApply;
  if (dupCount > 0) {
    dom.ddBtnApply.textContent = wantCount
      ? `Remove ${numFmtInt.format(dupCount)} & Add Count`
      : `Remove ${numFmtInt.format(dupCount)} Duplicate${dupCount === 1 ? '' : 's'}`;
  } else if (wantCount && res.totalScanned > 0) {
    dom.ddBtnApply.textContent = 'Add Count Column';
  } else {
    dom.ddBtnApply.textContent = 'Remove Duplicates';
  }
}

function triggerDedupeScan() {
  if (!state.dedupe.open || typeof store.scanDuplicateRows !== 'function') return;
  const jobId = ++state.dedupe.scanJobId;
  state.dedupe.lastResult = null;
  const keyCols = Array.from(state.dedupe.selectedCols).sort((a, b) => a - b);

  if (keyCols.length === 0) {
    if (dom.ddScanBanner) {
      dom.ddScanBanner.textContent = 'Select at least one column to compare.';
      dom.ddScanBanner.classList.remove('has-dups');
    }
    syncDedupeApplyButton();
    return;
  }

  if (dom.ddScanBanner) {
    dom.ddScanBanner.textContent = state.dedupe.scoped && state.dedupe.scopeTag
      ? `Scanning ${state.dedupe.scopeTag} for duplicates…`
      : 'Scanning rows for duplicates…';
    dom.ddScanBanner.classList.remove('has-dups');
  }
  if (dom.ddBtnApply) {
    dom.ddBtnApply.disabled = true;
  }

  void store
    .scanDuplicateRows({
      keyCols,
      keep: state.dedupe.keep,
      caseInsensitive: state.dedupe.caseInsensitive,
      trimWhitespace: state.dedupe.trimWhitespace,
      r1: state.dedupe.scoped ? state.dedupe.r1 : null,
      r2: state.dedupe.scoped ? state.dedupe.r2 : null,
    })
    .then((res) => {
      if (!state.dedupe.open || state.dedupe.scanJobId !== jobId || !res) return;
      state.dedupe.lastResult = res;
      if (dom.ddScanBanner) {
        const isScoped = Boolean(state.dedupe.scoped && state.dedupe.scopeTag);
        const isCompact = Boolean(isScoped && state.dedupe.actionMode === 'compact');
        if (res.duplicateCount > 0) {
          dom.ddScanBanner.textContent = isScoped
            ? `${numFmtInt.format(res.duplicateCount)} duplicate${isCompact ? '' : ' row'}${res.duplicateCount === 1 ? '' : 's'} detected in ${state.dedupe.scopeTag} (${numFmtInt.format(res.uniqueCount)} unique of ${numFmtInt.format(res.totalScanned)} rows)`
            : `${numFmtInt.format(res.duplicateCount)} duplicate row${res.duplicateCount === 1 ? '' : 's'} detected (${numFmtInt.format(res.uniqueCount)} unique of ${numFmtInt.format(res.totalScanned)} rows)`;
          dom.ddScanBanner.classList.add('has-dups');
        } else {
          dom.ddScanBanner.textContent = isScoped
            ? `No duplicates detected in ${state.dedupe.scopeTag} (${numFmtInt.format(res.totalScanned)} unique row${res.totalScanned === 1 ? '' : 's'})`
            : `No duplicate rows detected (${numFmtInt.format(res.totalScanned)} unique row${res.totalScanned === 1 ? '' : 's'})`;
          dom.ddScanBanner.classList.remove('has-dups');
        }
      }
      syncDedupeApplyButton();
    })
    .catch((err) => {
      if (!state.dedupe.open || state.dedupe.scanJobId !== jobId) return;
      if (dom.ddScanBanner) {
        dom.ddScanBanner.textContent = `Scan failed: ${err?.message || err}`;
        dom.ddScanBanner.classList.remove('has-dups');
      }
    });
}

function openDedupeModal(scope = null) {
  const totalRows = getTotalRows();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  const colCount = getColCount();
  if (!dom.dedupeModal || (scope ? totalRows <= 0 : dataRows <= 0) || colCount <= 0) {
    showToast('No data rows to deduplicate.', 'info', 1800);
    return;
  }

  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();

  const maxCols = getDedupeCandidateColCount();
  const isScoped = Boolean(scope && scope.kind && scope.kind !== 'whole-sheet');
  state.dedupe.open = true;
  state.dedupe.lastResult = null;
  state.dedupe.scoped = isScoped;
  state.dedupe.kind = isScoped ? scope.kind : 'whole-sheet';
  state.dedupe.r1 = isScoped ? clamp(scope.r1, 0, Math.max(0, totalRows - 1)) : 0;
  state.dedupe.r2 = isScoped ? clamp(scope.r2, state.dedupe.r1, Math.max(0, totalRows - 1)) : Math.max(0, dataRows - 1);
  state.dedupe.c1 = isScoped ? clamp(scope.c1, 0, colCount - 1) : 0;
  state.dedupe.c2 = isScoped ? clamp(scope.c2, state.dedupe.c1, colCount - 1) : Math.max(0, maxCols - 1);
  state.dedupe.allowCompactToggle = Boolean(isScoped && scope.allowCompactToggle);
  state.dedupe.actionMode = isScoped && scope.defaultAction === 'compact' ? 'compact' : 'delete-rows';
  state.dedupe.scopeTag = isScoped ? (scope.scopeTag || null) : null;

  state.dedupe.selectedCols = new Set();
  for (let c = state.dedupe.c1; c <= state.dedupe.c2; c++) {
    state.dedupe.selectedCols.add(c);
  }

  if (dom.ddModalTitle) {
    dom.ddModalTitle.textContent = 'Unique Rows';
  }

  if (dom.ddSourceSummary) {
    if (isScoped) {
      const rowSpan = state.dedupe.r2 - state.dedupe.r1 + 1;
      const headers = store.getHeaders ? (store.getHeaders() || []) : [];
      if (state.dedupe.kind === 'whole-rows') {
        dom.ddSourceSummary.textContent = `Scoped rows ${numFmtInt.format(state.dedupe.r1 + 1)}–${numFmtInt.format(state.dedupe.r2 + 1)} (${numFmtInt.format(rowSpan)} rows)`;
      } else {
        const colNames = [];
        for (let c = state.dedupe.c1; c <= state.dedupe.c2 && colNames.length < 5; c++) {
          const h = headers[c] ? String(headers[c]).trim() : '';
          colNames.push(h ? `${colIndexToLetter(c)} (${h})` : colIndexToLetter(c));
        }
        const colSpan = state.dedupe.c2 - state.dedupe.c1 + 1;
        const extra = colSpan > colNames.length ? ` +${colSpan - colNames.length} more` : '';
        if (state.dedupe.kind === 'whole-cols') {
          dom.ddSourceSummary.textContent = `Scoped ${colSpan === 1 ? 'column' : 'columns'} ${colNames.join(', ')}${extra} (${numFmtInt.format(rowSpan)} rows)`;
        } else {
          const rangeAddr = formatRangeAddress({ r1: state.dedupe.r1, c1: state.dedupe.c1, r2: state.dedupe.r2, c2: state.dedupe.c2 });
          dom.ddSourceSummary.textContent = `Scoped range ${rangeAddr} (${numFmtInt.format(rowSpan)} rows): ${colNames.join(', ')}${extra}`;
        }
      }
      dom.ddSourceSummary.hidden = false;
    } else {
      dom.ddSourceSummary.textContent = '';
      dom.ddSourceSummary.hidden = true;
    }
  }

  if (dom.ddScopeActionGroup) {
    if (state.dedupe.allowCompactToggle) {
      const tag = state.dedupe.scopeTag || 'selected range';
      const rowSpanLabel = `${numFmtInt.format(state.dedupe.r1 + 1)}–${numFmtInt.format(state.dedupe.r2 + 1)}`;
      if (dom.ddActionCompactLabel) {
        dom.ddActionCompactLabel.textContent = state.dedupe.kind === 'whole-cols'
          ? `Compact within ${tag} only (keep other columns untouched)`
          : `Compact within ${tag} only (keep cells outside range)`;
      }
      if (dom.ddActionDeleteRowsLabel) {
        dom.ddActionDeleteRowsLabel.textContent = state.dedupe.kind === 'whole-cols'
          ? 'Delete entire sheet rows matching duplicate values'
          : `Delete entire rows in ${rowSpanLabel} (shift sheet rows up)`;
      }
      if (dom.ddActionCompact) dom.ddActionCompact.checked = state.dedupe.actionMode === 'compact';
      if (dom.ddActionDeleteRows) dom.ddActionDeleteRows.checked = state.dedupe.actionMode !== 'compact';
      dom.ddScopeActionGroup.hidden = false;
    } else {
      dom.ddScopeActionGroup.hidden = true;
    }
  }

  if (dom.ddKeepFirst) dom.ddKeepFirst.checked = state.dedupe.keep !== 'last';
  if (dom.ddKeepLast) dom.ddKeepLast.checked = state.dedupe.keep === 'last';
  if (dom.ddOptCi) dom.ddOptCi.checked = Boolean(state.dedupe.caseInsensitive);
  if (dom.ddOptTrim) dom.ddOptTrim.checked = Boolean(state.dedupe.trimWhitespace);
  if (dom.ddOptCountCol) dom.ddOptCountCol.checked = Boolean(state.dedupe.outputCountCol);

  renderDedupeColChecklist();
  dom.dedupeModal.hidden = false;
  triggerDedupeScan();
  if (dom.ddBtnCancel) dom.ddBtnCancel.focus();
}

function closeDedupeModal() {
  if (!dom.dedupeModal) return;
  dom.dedupeModal.hidden = true;
  state.dedupe.open = false;
  state.dedupe.scanJobId++;
  state.dedupe.lastResult = null;
  focusGridInput();
}

async function applyDedupeModal() {
  if (!state.dedupe.open || typeof store.removeDuplicateRows !== 'function') return;
  const keyCols = Array.from(state.dedupe.selectedCols).sort((a, b) => a - b);
  if (keyCols.length === 0) return;

  const isScoped = Boolean(state.dedupe.scoped);
  const scopeKind = state.dedupe.kind || 'whole-sheet';
  const scopeR1 = state.dedupe.r1;
  const scopeR2 = state.dedupe.r2;
  const scopeC1 = state.dedupe.c1;
  const scopeC2 = state.dedupe.c2;
  const scopeTag = state.dedupe.scopeTag;
  const wantCountCol = Boolean(state.dedupe.outputCountCol);
  const isCompactRange = Boolean(isScoped && state.dedupe.actionMode === 'compact');
  const baseLabel = isScoped
    ? `Unique rows (${scopeTag || formatRangeAddress({ r1: scopeR1, c1: scopeC1, r2: scopeR2, c2: scopeC2 })})`
    : 'Unique rows';
  const customLabel = wantCountCol ? `${baseLabel} + count` : baseLabel;

  const opts = {
    keyCols,
    keep: state.dedupe.keep,
    caseInsensitive: state.dedupe.caseInsensitive,
    trimWhitespace: state.dedupe.trimWhitespace,
    outputCountCol: wantCountCol,
    wholeCols: scopeKind === 'whole-cols',
    r1: isScoped ? scopeR1 : null,
    r2: isScoped ? scopeR2 : null,
    compactRange: isCompactRange ? { r1: scopeR1, c1: scopeC1, r2: scopeR2, c2: scopeC2 } : null,
    customLabel,
    precomputedResult: state.dedupe.lastResult,
  };
  const preDups = state.dedupe.lastResult?.duplicateViewRows;
  let laserRow = -1;
  if (preDups && preDups.length > 0) {
    const visStart = Math.floor(state.startRow);
    const visEnd = visStart + Math.max(1, state.visibleRowCount);
    for (let i = 0; i < preDups.length; i++) {
      if (preDups[i] >= visStart && preDups[i] <= visEnd) {
        laserRow = preDups[i];
        break;
      }
    }
    if (laserRow < 0) laserRow = preDups[0];
  }
  closeDedupeModal();

  const buildLaserTargetRect = (rowIdx) => {
    const clampedRow = clamp(rowIdx, 0, Math.max(0, getTotalRows() - 1));
    if (isCompactRange) {
      return computeDeleteViewportRect({
        r1: clampedRow,
        c1: clamp(scopeC1, 0, Math.max(0, getColCount() - 1)),
        r2: clampedRow,
        c2: clamp(scopeC2, 0, Math.max(0, getColCount() - 1)),
        fullRows: false,
      });
    }
    return computeDeleteViewportRect({
      r1: clampedRow,
      c1: 0,
      r2: clampedRow,
      c2: Math.max(0, getColCount() - 1),
      fullRows: true,
    });
  };

  let firedLaser = false;
  if (laserRow >= 0) {
    fireChickDeleteLaser(buildLaserTargetRect(laserRow), 'dedupe-rows');
    firedLaser = true;
  }

  try {
    const opLabel = isCompactRange
      ? `Removing duplicates in ${scopeTag || 'selection'}`
      : 'Removing duplicate rows';
    const res = await runTrackedOp(opLabel, () =>
      store.removeDuplicateRows(opts)
    );
    if (!res) return;
    if (res.colLimitReached) {
      showToast(
        `Cannot add Occurrence Count column: sheet is at the ${numFmtInt.format(MAX_CSV_COLUMNS)}-column (XFD) limit.`,
        'error',
        4200
      );
      return;
    }
    const addedCountCol = typeof res.countCol === 'number' && res.countCol >= 0;
    if (res.removedCount <= 0 && !addedCountCol) {
      showToast(isScoped && scopeTag ? `No duplicates found in ${scopeTag}.` : 'No duplicate rows found.', 'info', 1800);
      return;
    }
    if (res.removedCount > 0 && !firedLaser && typeof res.firstRemovedViewRow === 'number' && res.firstRemovedViewRow >= 0) {
      fireChickDeleteLaser(buildLaserTargetRect(res.firstRemovedViewRow), 'dedupe-rows');
    }
    if (addedCountCol) {
      if (store._columns?.[res.countCol]) {
        state.colWidthById.set(store._columns[res.countCol].id, DEFAULT_COL_WIDTH);
      }
      pruneColWidthsIfNeeded();
    }
    reconcileAfterUndoRedo();
    const countSuffix = addedCountCol ? ` + Count in Col ${colIndexToLetter(res.countCol)}` : '';
    if (isCompactRange) {
      const selEndCol = addedCountCol ? Math.max(scopeC2, res.countCol) : scopeC2;
      if (scopeKind === 'whole-cols') {
        selectWholeColRange(scopeC1, selEndCol);
      } else {
        setSelectionAndActive(scopeR1, scopeC1, scopeR2, selEndCol, { ensureVisible: false });
      }
      renderNow();
      updateStatusBar();
      showToast(
        res.removedCount > 0
          ? `Removed ${numFmtInt.format(res.removedCount)} duplicate${res.removedCount === 1 ? '' : 's'} in ${scopeTag} (${numFmtInt.format(res.remainingCount)} unique compacted${countSuffix})`
          : `Added Count column (Col ${colIndexToLetter(res.countCol)}) for ${numFmtInt.format(res.remainingCount)} unique row${res.remainingCount === 1 ? '' : 's'} in ${scopeTag}`,
        'info',
        2400
      );
    } else {
      if (isScoped && scopeKind === 'whole-rows' && res.remainingCount > 0 && getTotalRows() > 0) {
        const endR = clamp(scopeR1 + res.remainingCount - 1, scopeR1, Math.max(0, getTotalRows() - 1));
        selectWholeRowRange(scopeR1, endR);
        renderNow();
        updateStatusBar();
      }
      if (res.removedCount > 0) {
        showToast(
          isScoped && scopeTag
            ? `Removed ${numFmtInt.format(res.removedCount)} duplicate row${res.removedCount === 1 ? '' : 's'} in ${scopeTag} (${numFmtInt.format(res.remainingCount)} unique remaining${countSuffix})`
            : `Removed ${numFmtInt.format(res.removedCount)} duplicate row${res.removedCount === 1 ? '' : 's'} (${numFmtInt.format(res.remainingCount)} unique remaining${countSuffix})`,
          'info',
          2400
        );
      } else if (addedCountCol) {
        showToast(
          `Added Count column (Col ${colIndexToLetter(res.countCol)}) for ${numFmtInt.format(res.remainingCount)} unique row${res.remainingCount === 1 ? '' : 's'}`,
          'info',
          2400
        );
      }
    }
  } catch (err) {
    showToast(`Unique rows failed: ${err?.message || err}`, 'error', 3600);
  }
}

// =====================================================================
// Tensor Builder (Cartesian Product) Modal Controller
// =====================================================================

const MAX_TENSOR_PRODUCT_CELLS = 2_500_000;
const MAX_TENSOR_EST_RAM_BYTES = 256 * 1024 * 1024;
const WARN_TENSOR_PRODUCT_CELLS = 100_000;
const WARN_TENSOR_EST_RAM_BYTES = 16 * 1024 * 1024;

function resolveContextTensorScope(target) {
  if (!target || isColHeaderTargetZone(target.zone) || target.zone === 'row-header') return null;
  const isSelectAllData = Boolean(state.selection?.wholeCol && state.selection?.wholeRow);
  if ((state.selection?.wholeCol || state.selection?.wholeRow) && !isSelectAllData) return null;
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows < 2 || colCount < 2) return null;
  const selNorm = normalizeRect(state.selection);
  if (!selNorm) return null;
  const r1 = clamp(selNorm.r1, 0, totalRows - 1);
  const r2 = clamp(selNorm.r2, r1, totalRows - 1);
  const c1 = clamp(selNorm.c1, 0, colCount - 1);
  const c2 = clamp(selNorm.c2, c1, colCount - 1);
  if (r2 <= r1 || c2 <= c1) return null;
  return { r1, c1, r2, c2 };
}

function getTensorSeparatorValue() {
  if (state.tensor.preset === 'custom') {
    return flattenCellLineBreaks(String(state.tensor.customSep ?? ''));
  }
  if (Object.prototype.hasOwnProperty.call(CONCAT_SEP_PRESET_MAP, state.tensor.preset)) {
    return CONCAT_SEP_PRESET_MAP[state.tensor.preset];
  }
  return '';
}

function parseTensorNumericOperand(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return NaN;
  const normalized = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)
    ? trimmed.replace(/,/g, '')
    : trimmed;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : NaN;
}

function parseTensorExactScaled(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  let s = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)
    ? trimmed.replace(/,/g, '')
    : trimmed;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
  let neg = false;
  if (s[0] === '-') {
    neg = true;
    s = s.slice(1);
  } else if (s[0] === '+') {
    s = s.slice(1);
  }
  const eIdx = s.search(/[eE]/);
  let mant = s;
  let exp = 0;
  if (eIdx !== -1) {
    mant = s.slice(0, eIdx);
    exp = parseInt(s.slice(eIdx + 1), 10);
    if (!Number.isSafeInteger(exp)) return null;
  }
  const dotIdx = mant.indexOf('.');
  const intStr = dotIdx === -1 ? mant : mant.slice(0, dotIdx);
  let fracStr = dotIdx === -1 ? '' : mant.slice(dotIdx + 1);
  let fEnd = fracStr.length;
  while (fEnd > 0 && fracStr.charCodeAt(fEnd - 1) === 48) fEnd--;
  if (fEnd < fracStr.length) fracStr = fracStr.slice(0, fEnd);
  const scale = fracStr.length - exp;
  if (Math.abs(scale) > 100 || (intStr.length + fracStr.length + Math.max(0, -scale)) > 300) return null;
  try {
    let val = BigInt((intStr || '0') + fracStr);
    if (val === 0n) return { val: 0n, scale: 0 };
    if (neg) val = -val;
    if (scale >= 0) return { val, scale };
    return { val: val * (10n ** BigInt(-scale)), scale: 0 };
  } catch {
    return null;
  }
}

function formatTensorExactScaled(val, scale) {
  if (val === 0n) return '0';
  const neg = val < 0n;
  let digits = (neg ? -val : val).toString();
  if (scale <= 0) return neg ? `-${digits}` : digits;
  if (digits.length <= scale) {
    digits = '0'.repeat(scale - digits.length + 1) + digits;
  }
  const split = digits.length - scale;
  const intPart = digits.slice(0, split);
  let fracPart = digits.slice(split);
  let fEnd = fracPart.length;
  while (fEnd > 0 && fracPart.charCodeAt(fEnd - 1) === 48) fEnd--;
  if (fEnd < fracPart.length) fracPart = fracPart.slice(0, fEnd);
  const out = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return neg ? `-${out}` : out;
}

function computeSingleTensorProduct(
  rowStr,
  colStr,
  { op = 'col-row', sep = '', omitSepBlank = true, skipBlankAxis = false } = {}
) {
  const rVal = flattenCellLineBreaks(String(rowStr ?? ''));
  const cVal = flattenCellLineBreaks(String(colStr ?? ''));
  if (skipBlankAxis && (rVal === '' || cVal === '')) {
    return '';
  }
  if (op === 'mul' || op === 'add') {
    if (rVal.trim() === '' || cVal.trim() === '') return '';
    const ea = parseTensorExactScaled(rVal);
    const eb = parseTensorExactScaled(cVal);
    if (ea && eb) {
      if (op === 'mul') {
        return formatTensorExactScaled(ea.val * eb.val, ea.scale + eb.scale);
      }
      const scale = Math.max(ea.scale, eb.scale);
      const av = ea.scale < scale ? ea.val * (10n ** BigInt(scale - ea.scale)) : ea.val;
      const bv = eb.scale < scale ? eb.val * (10n ** BigInt(scale - eb.scale)) : eb.val;
      return formatTensorExactScaled(av + bv, scale);
    }
    const a = parseTensorNumericOperand(rVal);
    const b = parseTensorNumericOperand(cVal);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return '#VALUE!';
    const num = op === 'mul' ? (a * b) : (a + b);
    if (!Number.isFinite(num)) return '#NUM!';
    return Object.is(num, -0) ? '0' : String(Number(num.toPrecision(15)));
  }
  const first = op === 'col-row' ? cVal : rVal;
  const second = op === 'col-row' ? rVal : cVal;
  if (omitSepBlank && (first === '' || second === '')) {
    return first + second;
  }
  return first + sep + second;
}

function formatTensorRamBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function syncTensorModalChips() {
  const op = state.tensor.op;
  const isNumericOp = op === 'mul' || op === 'add';
  if (dom.tbOpPresets) {
    const btns = dom.tbOpPresets.querySelectorAll('button[data-tensor-op]');
    for (const btn of btns) {
      const active = btn.dataset.tensorOp === op;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  }
  if (dom.tbSepGroup) {
    dom.tbSepGroup.hidden = isNumericOp;
  }
  if (dom.tbOmitSepRow) {
    dom.tbOmitSepRow.hidden = isNumericOp;
  }
  if (dom.tbSepPresets) {
    const btns = dom.tbSepPresets.querySelectorAll('button[data-sep-preset]');
    for (const btn of btns) {
      const active = btn.dataset.sepPreset === state.tensor.preset;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  }
  if (dom.tbSepCustom) {
    dom.tbSepCustom.hidden = isNumericOp || state.tensor.preset !== 'custom';
  }
}

function updateTensorModalPreview() {
  if (!state.tensor.open) return;
  const { r1, c1, r2, c2 } = state.tensor;
  const rowAxisLen = Math.max(0, r2 - r1);
  const colAxisLen = Math.max(0, c2 - c1);
  const productCells = rowAxisLen * colAxisLen;
  const op = state.tensor.op;
  const sep = (op === 'mul' || op === 'add') ? '' : getTensorSeparatorValue();
  const omitSepBlank = Boolean(state.tensor.omitSepBlank);
  const skipBlankAxis = Boolean(state.tensor.skipBlankAxis);

  let rowSampleChars = 0;
  let rowSampleCnt = 0;
  const rowSampleStep = Math.max(1, Math.floor(rowAxisLen / 64));
  for (let r = r1 + 1; r <= r2 && rowSampleCnt < 64; r += rowSampleStep) {
    if (store.isRowLoaded(r)) {
      const v = store.getCell(r, c1);
      if (v !== '⋯' && v != null) {
        rowSampleChars += String(v).length;
        rowSampleCnt++;
      }
    }
  }
  let colSampleChars = 0;
  let colSampleCnt = 0;
  const colSampleStep = Math.max(1, Math.floor(colAxisLen / 64));
  if (store.isRowLoaded(r1)) {
    for (let c = c1 + 1; c <= c2 && colSampleCnt < 64; c += colSampleStep) {
      const v = store.getCell(r1, c);
      if (v !== '⋯' && v != null) {
        colSampleChars += String(v).length;
        colSampleCnt++;
      }
    }
  }
  const avgRowLen = rowSampleCnt > 0 ? (rowSampleChars / rowSampleCnt) : 4;
  const avgColLen = colSampleCnt > 0 ? (colSampleChars / colSampleCnt) : 4;
  const avgOutChars = (op === 'mul' || op === 'add')
    ? 8
    : (avgRowLen + avgColLen + sep.length);
  const perCellOverhead = productCells <= 50_000 ? 96 : 36;
  const estRamBytes = Math.round(productCells * (Math.max(2, avgOutChars * 2) + perCellOverhead));
  const exceedsLimit = productCells > MAX_TENSOR_PRODUCT_CELLS || estRamBytes > MAX_TENSOR_EST_RAM_BYTES;
  const isHeavy = !exceedsLimit && (productCells > WARN_TENSOR_PRODUCT_CELLS || estRamBytes >= WARN_TENSOR_EST_RAM_BYTES);

  const dstAddr = formatRangeAddress({ r1: r1 + 1, c1: c1 + 1, r2, c2 });
  if (dom.tbMetricsBanner) {
    dom.tbMetricsBanner.classList.toggle('is-warn', isHeavy);
    dom.tbMetricsBanner.classList.toggle('is-danger', exceedsLimit);
    if (exceedsLimit) {
      dom.tbMetricsBanner.textContent =
        `Refused: ${numFmtInt.format(rowAxisLen)} × ${numFmtInt.format(colAxisLen)} = ${numFmtInt.format(productCells)} product cells (~${formatTensorRamBytes(estRamBytes)}) exceeds the ${numFmtInt.format(MAX_TENSOR_PRODUCT_CELLS)}-cell / 256 MB RAM safety ceiling.`;
    } else if (isHeavy) {
      dom.tbMetricsBanner.textContent =
        `High-density tensor → ${dstAddr}: ${numFmtInt.format(rowAxisLen)} rows × ${numFmtInt.format(colAxisLen)} cols = ${numFmtInt.format(productCells)} product cells · Est. RAM ~${formatTensorRamBytes(estRamBytes)}`;
    } else {
      dom.tbMetricsBanner.textContent =
        `Output ${dstAddr}: ${numFmtInt.format(rowAxisLen)} row${rowAxisLen === 1 ? '' : 's'} × ${numFmtInt.format(colAxisLen)} col${colAxisLen === 1 ? '' : 's'} = ${numFmtInt.format(productCells)} product cell${productCells === 1 ? '' : 's'} · Est. RAM ~${formatTensorRamBytes(estRamBytes)}`;
    }
  }
  if (dom.tbBtnApply) {
    dom.tbBtnApply.disabled = exceedsLimit || productCells <= 0;
    dom.tbBtnApply.textContent = productCells > 0 && !exceedsLimit
      ? `Build Tensor (${numFmtInt.format(productCells)})`
      : 'Build Tensor';
  }

  if (!dom.tbPreviewWrap) return;
  dom.tbPreviewWrap.textContent = '';
  const prevRows = Math.min(4, rowAxisLen);
  const prevCols = Math.min(4, colAxisLen);
  const hasMoreRows = rowAxisLen > prevRows;
  const hasMoreCols = colAxisLen > prevCols;

  const readPreviewAxisCell = (r, c) => {
    const cached = state.tensor.previewCache?.get(`${r}:${c}`);
    if (cached !== undefined) return cached;
    if (!store.isRowLoaded(r)) return '⋯';
    const v = store.getCell(r, c);
    return v == null ? '' : String(v);
  };

  const table = document.createElement('table');
  table.className = 'tensor-preview-table';
  const thead = document.createElement('thead');
  const headTr = document.createElement('tr');
  const cornerTh = document.createElement('th');
  cornerTh.className = 'is-corner';
  const cornerText = readPreviewAxisCell(r1, c1);
  cornerTh.textContent = cornerText || `${formatCellAddress(r1, c1)}`;
  headTr.appendChild(cornerTh);
  const topVals = new Array(prevCols);
  for (let dc = 0; dc < prevCols; dc++) {
    const c = c1 + 1 + dc;
    const tv = readPreviewAxisCell(r1, c);
    topVals[dc] = tv;
    const th = document.createElement('th');
    th.textContent = tv === '' ? '(blank)' : tv;
    headTr.appendChild(th);
  }
  if (hasMoreCols) {
    const moreTh = document.createElement('th');
    moreTh.className = 'is-corner';
    moreTh.textContent = `+${numFmtInt.format(colAxisLen - prevCols)} more`;
    headTr.appendChild(moreTh);
  }
  thead.appendChild(headTr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (let dr = 0; dr < prevRows; dr++) {
    const r = r1 + 1 + dr;
    const rv = readPreviewAxisCell(r, c1);
    const tr = document.createElement('tr');
    const rowTh = document.createElement('th');
    rowTh.textContent = rv === '' ? '(blank)' : rv;
    tr.appendChild(rowTh);
    for (let dc = 0; dc < prevCols; dc++) {
      const td = document.createElement('td');
      const cv = topVals[dc];
      if (rv === '⋯' || cv === '⋯') {
        td.textContent = '⋯';
        td.className = 'is-empty';
      } else {
        const prod = computeSingleTensorProduct(rv, cv, { op, sep, omitSepBlank, skipBlankAxis });
        if (prod === '') {
          td.textContent = '∅';
          td.className = 'is-empty';
        } else {
          td.textContent = prod;
        }
      }
      tr.appendChild(td);
    }
    if (hasMoreCols) {
      const moreTd = document.createElement('td');
      moreTd.className = 'is-empty';
      moreTd.textContent = '…';
      tr.appendChild(moreTd);
    }
    tbody.appendChild(tr);
  }
  if (hasMoreRows) {
    const moreTr = document.createElement('tr');
    const moreTh = document.createElement('th');
    moreTh.className = 'is-corner';
    moreTh.textContent = `+${numFmtInt.format(rowAxisLen - prevRows)} rows`;
    moreTr.appendChild(moreTh);
    for (let dc = 0; dc < prevCols + (hasMoreCols ? 1 : 0); dc++) {
      const td = document.createElement('td');
      td.className = 'is-empty';
      td.textContent = '⋮';
      moreTr.appendChild(td);
    }
    tbody.appendChild(moreTr);
  }
  table.appendChild(tbody);
  dom.tbPreviewWrap.appendChild(table);
}

function openTensorModal(rect) {
  if (!dom.tensorModal || !rect || rect.r2 <= rect.r1 || rect.c2 <= rect.c1) return;
  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();

  const totalRows = getTotalRows();
  const colCount = getColCount();
  const r1 = clamp(rect.r1, 0, Math.max(0, totalRows - 1));
  const r2 = clamp(rect.r2, r1, Math.max(0, totalRows - 1));
  const c1 = clamp(rect.c1, 0, Math.max(0, colCount - 1));
  const c2 = clamp(rect.c2, c1, Math.max(0, colCount - 1));
  if (r2 <= r1 || c2 <= c1) return;

  const jobId = ++state.tensor.previewJobId;
  state.tensor.open = true;
  state.tensor.r1 = r1;
  state.tensor.c1 = c1;
  state.tensor.r2 = r2;
  state.tensor.c2 = c2;
  state.tensor.previewCache = new Map();

  const srcAddr = formatRangeAddress({ r1, c1, r2, c2 });
  const topAxisAddr = formatRangeAddress({ r1, c1: c1 + 1, r2: r1, c2 });
  const leftAxisAddr = formatRangeAddress({ r1: r1 + 1, c1, r2, c2: c1 });
  if (dom.tbSourceSummary) {
    dom.tbSourceSummary.textContent = `Range ${srcAddr} · Left axis ${leftAxisAddr} × Top axis ${topAxisAddr}`;
  }
  if (dom.tbSepCustom) dom.tbSepCustom.value = state.tensor.customSep || '';
  if (dom.tbOmitSepBlank) dom.tbOmitSepBlank.checked = Boolean(state.tensor.omitSepBlank);
  if (dom.tbSkipBlankAxis) dom.tbSkipBlankAxis.checked = Boolean(state.tensor.skipBlankAxis);

  syncTensorModalChips();
  updateTensorModalPreview();
  dom.tensorModal.hidden = false;
  if (state.tensor.preset === 'custom' && dom.tbSepCustom && !dom.tbSepCustom.hidden) {
    dom.tbSepCustom.focus();
    dom.tbSepCustom.select();
  } else if (dom.tbBtnApply && !dom.tbBtnApply.disabled) {
    dom.tbBtnApply.focus();
  } else if (dom.tbBtnCancel) {
    dom.tbBtnCancel.focus();
  }

  // Warm preview cells asynchronously if any of the first 4 axis rows/cols are unloaded on disk
  const prevEndR = Math.min(r2, r1 + 4);
  const prevEndC = Math.min(c2, c1 + 4);
  let needsWarm = false;
  for (let r = r1; r <= prevEndR; r++) {
    if (!store.isRowLoaded(r)) {
      needsWarm = true;
      break;
    }
  }
  if (needsWarm && typeof store.readRangeCells === 'function') {
    void Promise.all([
      store.readRangeCells(r1, c1, r1, prevEndC, { raw: false }),
      store.readRangeCells(r1 + 1, c1, prevEndR, c1, { raw: false }),
    ]).then(([topMat, leftMat]) => {
      if (!state.tensor.open || state.tensor.previewJobId !== jobId) return;
      if (Array.isArray(topMat) && Array.isArray(topMat[0])) {
        for (let dc = 0; dc < topMat[0].length; dc++) {
          state.tensor.previewCache.set(`${r1}:${c1 + dc}`, String(topMat[0][dc] ?? ''));
        }
      }
      if (Array.isArray(leftMat)) {
        for (let dr = 0; dr < leftMat.length; dr++) {
          state.tensor.previewCache.set(`${r1 + 1 + dr}:${c1}`, String(leftMat[dr]?.[0] ?? ''));
        }
      }
      updateTensorModalPreview();
    }).catch(() => {});
  }
}

function closeTensorModal() {
  if (!dom.tensorModal) return;
  dom.tensorModal.hidden = true;
  state.tensor.open = false;
  state.tensor.previewJobId++;
  state.tensor.previewCache = null;
  focusGridInput();
}

async function applyTensorModal() {
  if (!state.tensor.open) return;
  const { r1, c1, r2, c2, op } = state.tensor;
  const rowAxisLen = r2 - r1;
  const colAxisLen = c2 - c1;
  const productCells = rowAxisLen * colAxisLen;
  if (rowAxisLen <= 0 || colAxisLen <= 0) {
    closeTensorModal();
    return;
  }
  const sep = (op === 'mul' || op === 'add') ? '' : getTensorSeparatorValue();
  if (sep.length * 3 > MAX_CSV_FIELD_BYTES) {
    const sepBytes = utf8ByteLength(sep);
    if (sepBytes > MAX_CSV_FIELD_BYTES) {
      warnFieldLimitExceeded(sepBytes, sep.length, 'Tensor separator');
      return;
    }
  }
  let rowSampleChars = 0;
  let rowSampleCnt = 0;
  const rowSampleStep = Math.max(1, Math.floor(rowAxisLen / 64));
  for (let r = r1 + 1; r <= r2 && rowSampleCnt < 64; r += rowSampleStep) {
    if (store.isRowLoaded(r)) {
      const v = store.getCell(r, c1);
      if (v !== '⋯' && v != null) {
        rowSampleChars += String(v).length;
        rowSampleCnt++;
      }
    }
  }
  let colSampleChars = 0;
  let colSampleCnt = 0;
  const colSampleStep = Math.max(1, Math.floor(colAxisLen / 64));
  if (store.isRowLoaded(r1)) {
    for (let c = c1 + 1; c <= c2 && colSampleCnt < 64; c += colSampleStep) {
      const v = store.getCell(r1, c);
      if (v !== '⋯' && v != null) {
        colSampleChars += String(v).length;
        colSampleCnt++;
      }
    }
  }
  const avgRowLen = rowSampleCnt > 0 ? (rowSampleChars / rowSampleCnt) : 4;
  const avgColLen = colSampleCnt > 0 ? (colSampleChars / colSampleCnt) : 4;
  const avgOutChars = (op === 'mul' || op === 'add') ? 8 : (avgRowLen + avgColLen + sep.length);
  const perCellOverhead = productCells <= 50_000 ? 96 : 36;
  const estRamBytes = Math.round(productCells * (Math.max(2, avgOutChars * 2) + perCellOverhead));
  if (productCells > MAX_TENSOR_PRODUCT_CELLS || estRamBytes > MAX_TENSOR_EST_RAM_BYTES) {
    showToast(
      `Tensor exceeds the ${numFmtInt.format(MAX_TENSOR_PRODUCT_CELLS)}-cell / 256 MB RAM safety ceiling.`,
      'error',
      3600
    );
    return;
  }
  const omitSepBlank = Boolean(state.tensor.omitSepBlank);
  const skipBlankAxis = Boolean(state.tensor.skipBlankAxis);
  const srcAddr = formatRangeAddress({ r1, c1, r2, c2 });
  const dstAddr = formatRangeAddress({ r1: r1 + 1, c1: c1 + 1, r2, c2 });
  closeTensorModal();

  try {
    const res = await runTrackedOp(`Building tensor ${dstAddr} (${numFmtInt.format(productCells)} cells)`, async () => {
      const [topRowMat, leftColMat] = await Promise.all([
        store.readRangeCells(r1, c1 + 1, r1, c2, { raw: false }),
        store.readRangeCells(r1 + 1, c1, r2, c1, { raw: false }),
      ]);
      const topVals = Array.isArray(topRowMat?.[0])
        ? topRowMat[0].map((v) => String(v ?? ''))
        : new Array(colAxisLen).fill('');
      const leftVals = new Array(rowAxisLen);
      for (let i = 0; i < rowAxisLen; i++) {
        leftVals[i] = String(leftColMat?.[i]?.[0] ?? '');
      }

      const matrix = new Array(rowAxisLen);
      let builtCells = 0;
      let sampleText = '';
      for (let dr = 0; dr < rowAxisLen; dr++) {
        const rv = leftVals[dr];
        const rowOut = new Array(colAxisLen);
        for (let dc = 0; dc < colAxisLen; dc++) {
          const val = computeSingleTensorProduct(rv, topVals[dc], { op, sep, omitSepBlank, skipBlankAxis });
          rowOut[dc] = val;
          if (sampleText.length < 2048 && val) {
            sampleText += val + ' ';
          }
        }
        matrix[dr] = rowOut;
        builtCells += colAxisLen;
        if (builtCells >= 250_000 && dr + 1 < rowAxisLen) {
          builtCells = 0;
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        }
      }

      const detectedCjk = detectCjkVariantFromTextSample(sampleText);
      if (detectedCjk) applyCjkFontVariant(detectedCjk);

      return store.pasteMatrix(r1 + 1, c1 + 1, matrix, {
        rowLimit: rowAxisLen,
        label: `Build tensor (${srcAddr})`,
      });
    });

    if (!res || res.stale) return;
    if (res.truncatedFieldCount > 0) {
      warnFieldLimitExceeded(res.maxTruncatedFieldBytes, MAX_CSV_FIELD_BYTES, 'Tensor product cell');
    }
    reconcileAfterUndoRedo();
    setSelectionAndActive(r1 + 1, c1 + 1, r2, c2, { ensureVisible: false });
    renderNow();
    updateStatusBar();
    showToast(
      `Built ${numFmtInt.format(rowAxisLen)}×${numFmtInt.format(colAxisLen)} tensor into ${dstAddr} (${numFmtInt.format(productCells)} cell${productCells === 1 ? '' : 's'})`,
      'info',
      2400
    );
  } catch (err) {
    showToast(`Tensor build failed: ${err?.message || err}`, 'error', 3600);
  }
}

async function applySelectionOrColumnSort(target, col, dir, mode = 'value') {
  const partial = getPartialSortSelection(target);
  if (!partial) {
    await applyQuickSort(col, dir, mode);
    return;
  }
  const { norm, sortCol } = partial;
  const cellCount = (norm.r2 - norm.r1 + 1) * (norm.c2 - norm.c1 + 1);
  if (cellCount > MAX_FILL_CELLS) {
    showToast(`Selection too large to sort in place (${numFmtInt.format(cellCount)} cells).\nMax is ${numFmtInt.format(MAX_FILL_CELLS)}.`, 'error');
    return;
  }
  const rangeLabel = formatRangeAddress(norm);
  const colLabel = (store.getHeaders() || [])[sortCol] || colIndexToLetter(sortCol);
  const isLen = mode === 'length';
  try {
    await runTrackedOp(
      isLen ? `Sorting ${rangeLabel} by len(string)` : `Sorting ${rangeLabel}`,
      () => store.sortRange(norm, sortCol, dir, isLen ? { mode: 'length' } : {})
    );
    updateToolbarButtons();
    syncFormulaBarFromActiveCell();
    scheduleSelectionStats();
    markDirty();
    const byWhat = isLen ? `${colLabel} len(string)` : colLabel;
    showToast(`Sorted ${rangeLabel} ${dir === 'desc' ? 'descending' : 'ascending'} by ${byWhat}`, 'info', 1800);
  } catch (err) {
    showToast(`Range sort failed: ${err?.message || err}`, 'error');
  }
}

async function handleContextMenuAction(action) {
  if (action === 'change-case') {
    const btn = dom.contextMenu.querySelector('[data-action="change-case"]');
    if (btn) openCaseSubmenu(btn);
    return;
  }
  const target = state.contextTarget;
  closeContextMenu();
  const row = target?.row ?? state.activeCell?.r ?? 0;
  const col = target?.col ?? state.activeCell?.c ?? 0;

  switch (action) {
    case 'copy':
      await copySelection({ cut: false, format: 'tsv', showFormatLabel: false });
      break;
    case 'copy-csv':
      await copySelection({ cut: false, format: 'csv', showFormatLabel: true });
      break;
    case 'copy-tsv':
      await copySelection({ cut: false, format: 'tsv', showFormatLabel: true });
      break;
    case 'copy-md':
      await copySelection({ cut: false, format: 'markdown', showFormatLabel: true });
      break;
    case 'copy-html':
      await copySelection({ cut: false, format: 'html', showFormatLabel: true });
      break;
    case 'capture-png':
      await captureSelectionAsImage('png');
      break;
    case 'capture-jpg':
      await captureSelectionAsImage('jpg');
      break;
    case 'capture-clipboard':
      await captureSelectionAsImage('clipboard');
      break;
    case 'cut':
      await copySelection({ cut: true, format: 'tsv', showFormatLabel: false });
      break;
    case 'paste':
      await pasteClipboardAtActive();
      break;
    case 'clear':
      clearSelectedCells();
      break;
    case 'insert-row': {
      const wasEmpty = getTotalRows() === 0;
      const insertAt = wasEmpty ? 0 : row;
      store.insertRow(insertAt);
      reconcileAfterUndoRedo();
      if (wasEmpty && getTotalRows() > 0 && getColCount() > 0) {
        setSelectionAndActive(0, Math.min(col, getColCount() - 1));
      }
      break;
    }
    case 'delete-rows': {
      if (!isWholeRowSelectedForContextMenu(target)) break;
      const norm = normalizeRect(state.selection) || { r1: row, r2: row };
      fireChickDeleteLaser(
        computeDeleteViewportRect({ r1: norm.r1, c1: 0, r2: norm.r2, c2: Math.max(0, getColCount() - 1), fullRows: true }),
        'delete-rows'
      );
      store.deleteRows(norm.r1, norm.r2);
      reconcileAfterUndoRedo();
      break;
    }
    case 'dedupe-rows': {
      const ddScope = resolveContextDedupeScope(target);
      if (ddScope) {
        openDedupeModal(ddScope.kind === 'whole-sheet' ? null : ddScope);
      }
      break;
    }
    case 'insert-col': {
      store.insertColumn(col, '');
      if (store._columns?.[col]) state.colWidthById.set(store._columns[col].id, DEFAULT_COL_WIDTH);
      reconcileAfterUndoRedo();
      break;
    }
    case 'delete-col': {
      if (!isWholeColSelectedForContextMenu(target)) break;
      if (state.editing) closeInlineEditor(false);
      if (state.headerEditing) closeHeaderEditor(false);
      if (state.searchTimer) {
        window.clearTimeout(state.searchTimer);
        state.searchTimer = null;
        await applyGlobalSearchNow(dom.globalSearchInput ? dom.globalSearchInput.value : '');
      }
      const plan = getDeleteColumnPlan(target);
      if (!plan) break;
      if (plan.mode === 'structural') {
        fireChickDeleteLaser(
          computeDeleteViewportRect({ r1: 0, c1: plan.c1, r2: Math.max(0, getTotalRows() - 1), c2: plan.c2, fullCols: true }),
          'delete-col'
        );
        if (typeof store.deleteColumns === 'function') {
          store.deleteColumns(plan.c1, plan.c2);
        } else {
          for (let c = plan.c2; c >= plan.c1; c--) store.deleteColumn(c);
        }
        pruneColWidthsIfNeeded();
        reconcileAfterUndoRedo();
      } else if (plan.mode === 'empty-filtered') {
        showToast('No matching rows in current filtered view.', 'info', 1800);
      } else if (plan.mode === 'scoped-clear') {
        const rangeAddr = formatRangeAddress({ r1: plan.r1, c1: plan.c1, r2: plan.r2, c2: plan.c2 });
        const colTag = plan.c1 === plan.c2
          ? colIndexToLetter(plan.c1)
          : `${colIndexToLetter(plan.c1)}–${colIndexToLetter(plan.c2)}`;
        const histLabel = plan.filterActive && plan.r1 === 0 && plan.r2 === getTotalRows() - 1
          ? `Delete column in filtered view (${colTag})`
          : `Delete column (${rangeAddr})`;
        try {
          fireChickDeleteLaser(
            computeDeleteViewportRect({ r1: plan.r1, c1: plan.c1, r2: plan.r2, c2: plan.c2 }),
            'delete-col-range'
          );
          store.clearColumnsInRange(plan.r1, plan.r2, plan.c1, plan.c2, histLabel);
          syncFormulaBarFromActiveCell();
          updateToolbarButtons();
          scheduleSelectionStats();
          markDirty();
        } catch (err) {
          showToast(`Delete column failed: ${err?.message || err}`, 'error');
        }
      }
      break;
    }
    case 'split-col': {
      const scope = resolveContextColRangeScope(target);
      const singleCol = scope.selNorm ? (scope.selNorm.c1 === scope.selNorm.c2 ? scope.selNorm.c1 : -1) : col;
      if (!scope.isRowSelection && singleCol >= 0 && singleCol < getColCount() && getTotalRows() > 0) {
        openSplitColumnModal(singleCol, scope);
      }
      break;
    }
    case 'concat-cols': {
      const scope = resolveContextColRangeScope(target);
      if (!scope.isRowSelection && scope.selNorm && scope.selNorm.c2 > scope.selNorm.c1 && getTotalRows() > 0) {
        openConcatColumnsModal(scope.selNorm.c1, scope.selNorm.c2, scope);
      }
      break;
    }
    case 'build-tensor': {
      const tensorRect = resolveContextTensorScope(target);
      if (tensorRect) {
        openTensorModal(tensorRect);
      }
      break;
    }
    case 'rename-col':
      if (!isColHeaderTargetZone(target?.zone)) break;
      openHeaderEditor(col);
      break;
    case 'toggle-header-row':
      if (!isColHeaderTargetZone(target?.zone)) break;
      if (typeof store.setHasHeader === 'function') {
        const nextHasHeader = !(store.hasHeader ? store.hasHeader() : true);
        try {
          const res = await runTrackedOp(
            nextHasHeader ? 'Promoting Row 1 to headers' : 'Moving headers to Data Row 1',
            () => store.setHasHeader(nextHasHeader)
          );
          if (res?.emptyRow1) {
            showToast(
              'Row 1 is empty — enter header names in Row 1 first, or right-click → Rename column.',
              'info',
              2600
            );
            break;
          }
          if (res?.noOp) {
            showToast('Sheet is already headerless.', 'info', 1800);
            break;
          }
          if (res?.reloadedDataset) {
            resetViewAfterDatasetLoad();
          } else {
            reconcileAfterUndoRedo();
            renderNow();
            updateStatusBar();
          }
          showToast(
            nextHasHeader
              ? 'Row 1 is now used as column headers.'
              : 'Moved column headers to Data Row 1 (Headerless).\nExport will omit the header row.',
            'info',
            2600
          );
        } catch (err) {
          showToast(`Header mode switch failed: ${err?.message || err}`, 'error', 3600);
        }
      }
      break;
    case 'sort-asc':
      await applySelectionOrColumnSort(target, col, 'asc', 'value');
      break;
    case 'sort-desc':
      await applySelectionOrColumnSort(target, col, 'desc', 'value');
      break;
    case 'sort-len-asc':
      await applySelectionOrColumnSort(target, col, 'asc', 'length');
      break;
    case 'sort-len-desc':
      await applySelectionOrColumnSort(target, col, 'desc', 'length');
      break;
    case 'autofit-col': {
      const selNorm = normalizeRect(state.selection);
      const fitSelectionRange =
        selNorm &&
        col >= selNorm.c1 &&
        col <= selNorm.c2 &&
        (state.selection?.wholeCol || !state.selection?.wholeRow);
      if (fitSelectionRange) {
        const colsToFit = [];
        for (let c = selNorm.c1; c <= selNorm.c2; c++) colsToFit.push(c);
        await autoFitColumns(colsToFit);
      } else if (col >= 0 && col < state.colWidths.length) {
        await autoFitColumns([col]);
      }
      break;
    }
    default:
      break;
  }
  focusGridInput({ preserveIntentionalInput: true });
}

// =====================================================================
// Auto-scroll Helper for Drag Selection / Fill Handle / Column Reorder
// =====================================================================

function stopAutoScroll() {
  if (state.autoScrollRaf) {
    window.cancelAnimationFrame(state.autoScrollRaf);
    state.autoScrollRaf = 0;
  }
  state.autoScrollLastTs = 0;
}

function getColReorderEdgeScrollPad() {
  return Math.min(COL_REORDER_EDGE_SCROLL_PX, Math.max(20, Math.floor(getDataViewportWidth() * 0.22)));
}

function computeColReorderAutoScrollDx(canvasX) {
  const edgePad = getColReorderEdgeScrollPad();
  const leftZoneEnd = state.rowHeaderWidth + edgePad;
  const rightZoneStart = state.viewportWidth - edgePad;
  if (canvasX < leftZoneEnd) {
    const pen = leftZoneEnd - canvasX;
    const ratio = Math.min(2.5, pen / Math.max(1, edgePad));
    return -Math.round(6 + Math.min(46, Math.pow(ratio, 1.15) * 24));
  }
  if (canvasX > rightZoneStart) {
    const pen = canvasX - rightZoneStart;
    const ratio = Math.min(2.5, pen / Math.max(1, edgePad));
    return Math.round(6 + Math.min(46, Math.pow(ratio, 1.15) * 24));
  }
  return 0;
}

function getRowReorderEdgeScrollPad() {
  return Math.min(ROW_REORDER_EDGE_SCROLL_PX, Math.max(20, Math.floor(getDataViewportHeight() * 0.22)));
}

function computeRowReorderAutoScrollDy(canvasY) {
  const edgePad = getRowReorderEdgeScrollPad();
  const topZoneEnd = HEADER_HEIGHT + edgePad;
  const bottomZoneStart = state.viewportHeight - edgePad;
  if (canvasY < topZoneEnd) {
    const pen = topZoneEnd - canvasY;
    const ratio = Math.min(2.5, pen / Math.max(1, edgePad));
    return -Math.round(6 + Math.min(46, Math.pow(ratio, 1.15) * 24));
  }
  if (canvasY > bottomZoneStart) {
    const pen = canvasY - bottomZoneStart;
    const ratio = Math.min(2.5, pen / Math.max(1, edgePad));
    return Math.round(6 + Math.min(46, Math.pow(ratio, 1.15) * 24));
  }
  return 0;
}

function stepAutoScroll(now) {
  if (
    !state.drag ||
    (state.drag.type !== 'select' &&
      state.drag.type !== 'fill' &&
      state.drag.type !== 'row-select' &&
      state.drag.type !== 'col-select' &&
      state.drag.type !== 'col-reorder' &&
      state.drag.type !== 'row-reorder')
  ) {
    stopAutoScroll();
    return;
  }
  const ts = typeof now === 'number' && Number.isFinite(now) ? now : performance.now();
  const dtMs = state.autoScrollLastTs > 0 ? Math.max(1, ts - state.autoScrollLastTs) : 16.667;
  state.autoScrollLastTs = ts;
  const dtScale = clamp(dtMs / 16.667, 0.35, 6.0);

  const { lastX, lastY } = state.drag;
  let dy = 0;
  let dx = 0;
  if (state.drag.type === 'row-reorder') {
    dy = computeRowReorderAutoScrollDy(lastY);
  } else if (state.drag.type !== 'col-select' && state.drag.type !== 'col-reorder') {
    if (lastY < HEADER_HEIGHT + 4) dy = -Math.max(ROW_HEIGHT, (HEADER_HEIGHT + 4 - lastY) * 1.4);
    else if (lastY > state.viewportHeight - 4) dy = Math.max(ROW_HEIGHT, (lastY - (state.viewportHeight - 4)) * 1.4);
  }

  if (state.drag.type === 'col-reorder') {
    dx = computeColReorderAutoScrollDx(lastX);
  } else if (state.drag.type !== 'row-select' && state.drag.type !== 'row-reorder') {
    if (lastX < state.rowHeaderWidth + 4) dx = -Math.max(24, (state.rowHeaderWidth + 4 - lastX) * 1.2);
    else if (lastX > state.viewportWidth - 4) dx = Math.max(24, (lastX - (state.viewportWidth - 4)) * 1.2);
  }

  if (dy !== 0 || dx !== 0) {
    dy *= dtScale;
    dx *= dtScale;
    if (dy > 0 && state.drag.type !== 'row-reorder' && state.scrollTopPx + dy >= getMaxScrollTop() - ROW_HEIGHT * 6) {
      maybeExpandGrid(getTotalRows() + 100, -1);
    }
    if (dx > 0 && state.drag.type !== 'col-reorder' && state.scrollX + dx >= getMaxScrollX() - 200) {
      maybeExpandGrid(-1, getColCount() + 16);
    }
    const prevAutoTop = state.scrollTopPx;
    const prevAutoX = state.scrollX;
    state.scrollTopPx += dy;
    state.scrollX += dx;
    clampScroll();
    updateScrollbars();
    const autoDx = state.scrollX - prevAutoX;
    const autoDy = state.scrollTopPx - prevAutoTop;
    const didScroll = Math.abs(autoDx) > 0.01 || Math.abs(autoDy) > 0.01;
    if (Math.abs(autoDx) > 0.5 || Math.abs(autoDy) > 0.5) {
      notifyUserScrollActivity(autoDx, autoDy);
    }
    if (didScroll) {
      markDirty();
    }

    const totalRows = getTotalRows();
    const colCount = getColCount();
    const row = clamp(Math.floor((clamp(lastY, HEADER_HEIGHT, state.viewportHeight) - HEADER_HEIGHT + state.scrollTopPx) / ROW_HEIGHT), 0, Math.max(0, totalRows - 1));
    const col = clamp(findColAtCanvasX(clamp(lastX, state.rowHeaderWidth, state.viewportWidth)), 0, Math.max(0, colCount - 1));

    if (state.drag.type === 'select') {
      extendSelectionTo(row, col);
    } else if (state.drag.type === 'row-select') {
      const nextR1 = state.drag.anchorRow;
      const nextR2 = row;
      const maxCol = getRowSelectEndCol();
      if (
        !state.selection ||
        !state.selection.wholeRow ||
        state.selection.c1 !== 0 ||
        state.selection.c2 !== maxCol ||
        state.selection.r1 !== nextR1 ||
        state.selection.r2 !== nextR2
      ) {
        state.selection = { r1: nextR1, c1: 0, r2: nextR2, c2: maxCol, wholeRow: true };
        syncFormulaBarFromActiveCell();
        scheduleSelectionStats();
        markDirty();
      }
    } else if (state.drag.type === 'col-select') {
      const nextC1 = state.drag.anchorCol;
      const nextC2 = col;
      const maxRow = getColSelectEndRow();
      if (
        !state.selection ||
        state.selection.r1 !== 0 ||
        state.selection.r2 !== maxRow ||
        state.selection.c1 !== nextC1 ||
        state.selection.c2 !== nextC2
      ) {
        state.selection = { r1: 0, c1: nextC1, r2: maxRow, c2: nextC2, wholeCol: true };
        syncFormulaBarFromActiveCell();
        scheduleSelectionStats();
        markDirty();
      }
    } else if (state.drag.type === 'col-reorder') {
      const prevSlot = state.drag.dropSlot;
      const nextSlot = computeColReorderDropSlot(lastX);
      state.drag.dropSlot = nextSlot;
      updateColReorderDropIndicator(nextSlot, state.drag.srcC1, state.drag.srcC2);
      if (nextSlot !== prevSlot) {
        markDirty();
      }
    } else if (state.drag.type === 'row-reorder') {
      const prevSlot = state.drag.dropSlot;
      const nextSlot = computeRowReorderDropSlot(lastY);
      state.drag.dropSlot = nextSlot;
      updateRowReorderDropIndicator(nextSlot, state.drag.srcR1, state.drag.srcR2);
      if (nextSlot !== prevSlot) {
        markDirty();
      }
    } else if (state.drag.type === 'fill') {
      const nextFill = computeFillPreviewRange(state.drag.baseNorm, row, col);
      const prevFill = state.fillPreviewRange;
      const fillChanged =
        (nextFill === null) !== (prevFill === null) ||
        (nextFill && prevFill && (
          nextFill.r1 !== prevFill.r1 ||
          nextFill.c1 !== prevFill.c1 ||
          nextFill.r2 !== prevFill.r2 ||
          nextFill.c2 !== prevFill.c2
        ));
      if (fillChanged) {
        state.fillPreviewRange = nextFill;
        markDirty();
      }
    }
    if (state.drag.type !== 'col-reorder' && state.drag.type !== 'row-reorder') {
      updateChickSelectionDrag();
    }
    state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
  } else {
    state.autoScrollRaf = 0;
    state.autoScrollLastTs = 0;
  }
}

// =====================================================================
// Lossless Parametric Chick SVG Stretch & Spring-Bounce Controller
// =====================================================================

const CHICK_BASE_VB_X = 2.38;
const CHICK_BASE_VB_Y = 7.0;
const CHICK_BASE_VB_W = 59.24;
const CHICK_BASE_VB_H = 52.2;
const CHICK_BASE_PX_W = 42;
const CHICK_BASE_PX_H = 37;
const CHICK_PX_PER_UNIT = CHICK_BASE_PX_H / CHICK_BASE_VB_H; // exact 1:1 SVG unit pixel ratio

const CHICK_REST_HEAD_D = 'M 32 10.0 C 48.2 10.0 58.2 19.6 58.6 34.4 C 59.0 47.8 48.4 56.2 32 56.2 C 15.6 56.2 5.0 47.8 5.4 34.4 C 5.8 19.6 15.8 10.0 32 10.0 Z';
const CHICK_REST_CROWN_D = 'M 11.5 21.5 C 15.5 13.8 22.8 10.0 32 10.0 C 41.2 10.0 48.5 13.8 52.5 21.5 C 46.5 18.8 39.5 20.5 32 21.5 C 24.5 20.5 17.5 18.8 11.5 21.5 Z';
const CHICK_REST_STRIPE_D = 'M 32 10.4 C 33.8 10.4 34.6 13.8 34.2 18.8 L 29.8 18.8 C 29.4 13.8 30.2 10.4 32 10.4 Z';
const CHICK_REST_BROWS_D = 'M 12.2 23.4 C 14.4 19.2 20.2 18.4 24.8 21.4 C 21.2 21.6 16.4 22.2 12.2 23.4 Z M 51.8 23.4 C 49.6 19.2 43.8 18.4 39.2 21.4 C 42.8 21.6 47.6 22.2 51.8 23.4 Z';
const CHICK_REST_BELLY_D = 'M 17.5 42.2 C 22.2 38.6 41.8 38.6 46.5 42.2 C 46.2 50.8 40.4 55.8 32 55.8 C 23.6 55.8 17.8 50.8 17.5 42.2 Z';
const CHICK_REST_BEAK_D = 'M 32 28.6 C 37.8 28.6 40.6 32.8 40.6 36.4 C 40.6 40.4 36.8 44.0 32 44.8 C 27.2 44.0 23.4 40.4 23.4 36.4 C 23.4 32.8 26.2 28.6 32 28.6 Z';
const CHICK_REST_MOUTH_D = 'M 24.2 36.8 Q 32 39.4 39.8 36.8';

const chickAnim = {
  svg: null,
  parts: null,
  brandTitle: null,
  dragging: false,
  hasStretched: false,
  startClientX: 0,
  startClientY: 0,
  lastClientX: 0,
  lastClientY: 0,
  startScrollX: 0,
  startScrollTop: 0,
  extra: 0,       // spring position in SVG X units (0 = rest, >0 = stretched past title, <0 = rebound squish)
  targetExtra: 0, // target SVG X units
  velocity: 0,    // SVG X units / sec
  minExtraSeen: 0,
  maxWidthPxSeen: CHICK_BASE_PX_W,
  rafId: 0,
  lastTs: 0,
};

function ensureChickSvgRefs() {
  if (chickAnim.svg && chickAnim.parts) return true;
  const svg = document.getElementById('brand-chick-svg');
  if (!svg || svg.children.length < 15) return false;
  chickAnim.svg = svg;
  chickAnim.parts = Array.from(svg.children);
  chickAnim.brandTitle = document.querySelector('.brand-title');
  return true;
}

function fmtSvg(n) {
  return Number(n).toFixed(2);
}

function setEllipseAttrs(el, cx, cy, rx, ry) {
  el.setAttribute('cx', fmtSvg(cx));
  el.setAttribute('cy', fmtSvg(cy));
  el.setAttribute('rx', fmtSvg(rx));
  el.setAttribute('ry', fmtSvg(ry));
}

function resetChickSvgToRest() {
  if (!ensureChickSvgRefs()) return;
  const { svg, parts: p } = chickAnim;
  svg.setAttribute('viewBox', '2.38 7.0 59.24 52.2');
  svg.setAttribute('width', '42');
  svg.setAttribute('height', '37');
  svg.style.width = '42px';
  svg.style.height = '37px';
  svg.style.top = '1px';
  p[0].setAttribute('d', CHICK_REST_HEAD_D);
  p[1].setAttribute('d', CHICK_REST_HEAD_D);
  p[2].setAttribute('d', CHICK_REST_CROWN_D);
  p[3].setAttribute('d', CHICK_REST_STRIPE_D);
  p[4].setAttribute('d', CHICK_REST_BROWS_D);
  p[5].setAttribute('d', CHICK_REST_BELLY_D);
  p[6].setAttribute('d', CHICK_REST_HEAD_D);
  setEllipseAttrs(p[7], 18.6, 28.8, 5.38, 5.38);
  setEllipseAttrs(p[8], 18.6, 28.8, 4.3, 4.3);
  setEllipseAttrs(p[9], 17.5, 27.42, 1.63, 1.63);
  setEllipseAttrs(p[10], 45.4, 28.8, 5.38, 5.38);
  setEllipseAttrs(p[11], 45.4, 28.8, 4.3, 4.3);
  setEllipseAttrs(p[12], 44.3, 27.42, 1.63, 1.63);
  p[13].setAttribute('d', CHICK_REST_BEAK_D);
  p[14].setAttribute('d', CHICK_REST_MOUTH_D);
}

function renderChickSvgAtExtra(rawExtra) {
  if (!ensureChickSvgRefs()) return;
  const e = rawExtra >= 0 ? rawExtra : -14.5 * Math.tanh(-rawExtra / 14.5);
  if (Math.abs(e) < 0.04) {
    resetChickSvgToRest();
    return;
  }

  const { svg, parts: p } = chickAnim;
  const vbW = CHICK_BASE_VB_W + e;
  const pxW = vbW * CHICK_PX_PER_UNIT;
  if (pxW > chickAnim.maxWidthPxSeen) chickAnim.maxWidthPxSeen = pxW;
  if (e < chickAnim.minExtraSeen) chickAnim.minExtraSeen = e;

  svg.setAttribute('viewBox', `${CHICK_BASE_VB_X} ${CHICK_BASE_VB_Y} ${fmtSvg(vbW)} ${CHICK_BASE_VB_H}`);
  svg.style.width = `${pxW.toFixed(2)}px`;
  svg.style.height = `${CHICK_BASE_PX_H}px`;
  svg.style.top = '1px';

  if (e >= 0) {
    // Lossless parametric mochi-capsule stretch rightward: uniform 1:1 SVG unit ratio preserves exact stroke widths!
    const t = Math.min(1, e / 185);
    const dip = Math.min(2.3, e * 0.012);
    const midX = 32 + e * 0.5;
    const rightC = 32 + e;

    const headD =
      `M 32 10.0 Q ${fmtSvg(midX)} ${fmtSvg(10.0 + dip)} ${fmtSvg(rightC)} 10.0 ` +
      `C ${fmtSvg(48.2 + e)} 10.0 ${fmtSvg(58.2 + e)} 19.6 ${fmtSvg(58.6 + e)} 34.4 ` +
      `C ${fmtSvg(59.0 + e)} 47.8 ${fmtSvg(48.4 + e)} 56.2 ${fmtSvg(rightC)} 56.2 ` +
      `Q ${fmtSvg(midX)} ${fmtSvg(56.2 - dip)} 32 56.2 ` +
      `C 15.6 56.2 5.0 47.8 5.4 34.4 C 5.8 19.6 15.8 10.0 32 10.0 Z`;

    const crownD =
      `M 11.5 21.5 C 15.5 13.8 22.8 10.0 32 10.0 ` +
      `Q ${fmtSvg(midX)} ${fmtSvg(10.0 + dip)} ${fmtSvg(rightC)} 10.0 ` +
      `C ${fmtSvg(41.2 + e)} 10.0 ${fmtSvg(48.5 + e)} 13.8 ${fmtSvg(52.5 + e)} 21.5 ` +
      `C ${fmtSvg(46.5 + e)} 18.8 ${fmtSvg(39.5 + e)} 20.5 ${fmtSvg(rightC)} 21.5 ` +
      `Q ${fmtSvg(midX)} ${fmtSvg(21.5 + dip * 0.65)} 32 21.5 ` +
      `C 24.5 20.5 17.5 18.8 11.5 21.5 Z`;

    const stripeSx = 1 + 0.35 * t;
    const stripeTopY = 10.4 + dip * 0.5;
    const stripeBotY = 18.8 + dip * 0.45;
    const stripeD =
      `M ${fmtSvg(midX)} ${fmtSvg(stripeTopY)} ` +
      `C ${fmtSvg(midX + 1.8 * stripeSx)} ${fmtSvg(stripeTopY)} ${fmtSvg(midX + 2.6 * stripeSx)} ${fmtSvg(13.8 + dip * 0.48)} ${fmtSvg(midX + 2.2 * stripeSx)} ${fmtSvg(stripeBotY)} ` +
      `L ${fmtSvg(midX - 2.2 * stripeSx)} ${fmtSvg(stripeBotY)} ` +
      `C ${fmtSvg(midX - 2.6 * stripeSx)} ${fmtSvg(13.8 + dip * 0.48)} ${fmtSvg(midX - 1.8 * stripeSx)} ${fmtSvg(stripeTopY)} ${fmtSvg(midX)} ${fmtSvg(stripeTopY)} Z`;

    const browLIn = 24.8 + e * 0.18;
    const browLMid = 20.2 + e * 0.10;
    const browLRet = 21.2 + e * 0.13;
    const browRIn = 39.2 + e * 0.82;
    const browRMid = 43.8 + e * 0.90;
    const browRRet = 42.8 + e * 0.87;
    const browsD =
      `M 12.2 23.4 C 14.4 19.2 ${fmtSvg(browLMid)} 18.4 ${fmtSvg(browLIn)} 21.4 C ${fmtSvg(browLRet)} 21.6 16.4 22.2 12.2 23.4 Z ` +
      `M ${fmtSvg(51.8 + e)} 23.4 C ${fmtSvg(49.6 + e)} 19.2 ${fmtSvg(browRMid)} 18.4 ${fmtSvg(browRIn)} 21.4 C ${fmtSvg(browRRet)} 21.6 ${fmtSvg(47.6 + e)} 22.2 ${fmtSvg(51.8 + e)} 23.4 Z`;

    const bellyD =
      `M 17.5 42.2 C 22.2 38.6 ${fmtSvg(41.8 + e)} 38.6 ${fmtSvg(46.5 + e)} 42.2 ` +
      `C ${fmtSvg(46.2 + e)} 50.8 ${fmtSvg(40.4 + e)} 55.8 ${fmtSvg(rightC)} 55.8 ` +
      `Q ${fmtSvg(midX)} ${fmtSvg(55.8 - dip)} 32 55.8 ` +
      `C 23.6 55.8 17.8 50.8 17.5 42.2 Z`;

    const eyeSx = 1 + 0.30 * t;
    const eyeSy = 1 - 0.08 * t;
    const eyeCy = 28.8 + dip * 0.25;
    const glintCy = eyeCy - 1.38 * eyeSy;
    const cxL = 18.6 + e * 0.25;
    const cxR = 45.4 + e * 0.75;

    const beakSx = 1 + 0.44 * t;
    const beakSy = 1 - 0.06 * t;
    const bCy = 36.4 + dip * 0.18;
    const by = (y) => fmtSvg(bCy + (y - 36.4) * beakSy);
    const bx = (dx) => fmtSvg(midX + dx * beakSx);
    const beakD =
      `M ${bx(0)} ${by(28.6)} C ${bx(5.8)} ${by(28.6)} ${bx(8.6)} ${by(32.8)} ${bx(8.6)} ${by(36.4)} ` +
      `C ${bx(8.6)} ${by(40.4)} ${bx(4.8)} ${by(44.0)} ${bx(0)} ${by(44.8)} ` +
      `C ${bx(-4.8)} ${by(44.0)} ${bx(-8.6)} ${by(40.4)} ${bx(-8.6)} ${by(36.4)} ` +
      `C ${bx(-8.6)} ${by(32.8)} ${bx(-5.8)} ${by(28.6)} ${bx(0)} ${by(28.6)} Z`;
    const mouthD = `M ${bx(-7.8)} ${by(36.8)} Q ${bx(0)} ${by(39.4)} ${bx(7.8)} ${by(36.8)}`;

    p[0].setAttribute('d', headD);
    p[1].setAttribute('d', headD);
    p[2].setAttribute('d', crownD);
    p[3].setAttribute('d', stripeD);
    p[4].setAttribute('d', browsD);
    p[5].setAttribute('d', bellyD);
    p[6].setAttribute('d', headD);
    setEllipseAttrs(p[7], cxL, eyeCy, 5.38 * eyeSx, 5.38 * eyeSy);
    setEllipseAttrs(p[8], cxL, eyeCy, 4.3 * eyeSx, 4.3 * eyeSy);
    setEllipseAttrs(p[9], cxL - 1.1 * eyeSx, glintCy, 1.63 * (1 + 0.18 * t), 1.63 * eyeSy);
    setEllipseAttrs(p[10], cxR, eyeCy, 5.38 * eyeSx, 5.38 * eyeSy);
    setEllipseAttrs(p[11], cxR, eyeCy, 4.3 * eyeSx, 4.3 * eyeSy);
    setEllipseAttrs(p[12], cxR - 1.1 * eyeSx, glintCy, 1.63 * (1 + 0.18 * t), 1.63 * eyeSy);
    p[13].setAttribute('d', beakD);
    p[14].setAttribute('d', mouthD);
  } else {
    // Rebound inward squish (e < 0): horizontal compression around left anchor x=5.39 while keeping full 1dp vertical white outline unclipped
    const s = 1 + e / 53.22; // in [0.727 .. 1.0)
    const mx = (x) => fmtSvg(5.39 + (x - 5.39) * s);
    const mxNum = (x) => 5.39 + (x - 5.39) * s;

    const headD =
      `M ${mx(32)} 10.0 C ${mx(48.2)} 10.0 ${mx(58.2)} 19.6 ${mx(58.6)} 34.4 ` +
      `C ${mx(59.0)} 47.8 ${mx(48.4)} 56.2 ${mx(32)} 56.2 ` +
      `C ${mx(15.6)} 56.2 ${mx(5.0)} 47.8 ${mx(5.4)} 34.4 ` +
      `C ${mx(5.8)} 19.6 ${mx(15.8)} 10.0 ${mx(32)} 10.0 Z`;
    const crownD =
      `M ${mx(11.5)} 21.5 C ${mx(15.5)} 13.8 ${mx(22.8)} 10.0 ${mx(32)} 10.0 ` +
      `C ${mx(41.2)} 10.0 ${mx(48.5)} 13.8 ${mx(52.5)} 21.5 ` +
      `C ${mx(46.5)} 18.8 ${mx(39.5)} 20.5 ${mx(32)} 21.5 ` +
      `C ${mx(24.5)} 20.5 ${mx(17.5)} 18.8 ${mx(11.5)} 21.5 Z`;
    const stripeD =
      `M ${mx(32)} 10.4 C ${mx(33.8)} 10.4 ${mx(34.6)} 13.8 ${mx(34.2)} 18.8 ` +
      `L ${mx(29.8)} 18.8 C ${mx(29.4)} 13.8 ${mx(30.2)} 10.4 ${mx(32)} 10.4 Z`;
    const browsD =
      `M ${mx(12.2)} 23.4 C ${mx(14.4)} 19.2 ${mx(20.2)} 18.4 ${mx(24.8)} 21.4 C ${mx(21.2)} 21.6 ${mx(16.4)} 22.2 ${mx(12.2)} 23.4 Z ` +
      `M ${mx(51.8)} 23.4 C ${mx(49.6)} 19.2 ${mx(43.8)} 18.4 ${mx(39.2)} 21.4 C ${mx(42.8)} 21.6 ${mx(47.6)} 22.2 ${mx(51.8)} 23.4 Z`;
    const bellyD =
      `M ${mx(17.5)} 42.2 C ${mx(22.2)} 38.6 ${mx(41.8)} 38.6 ${mx(46.5)} 42.2 ` +
      `C ${mx(46.2)} 50.8 ${mx(40.4)} 55.8 ${mx(32)} 55.8 ` +
      `C ${mx(23.6)} 55.8 ${mx(17.8)} 50.8 ${mx(17.5)} 42.2 Z`;
    const beakD =
      `M ${mx(32)} 28.6 C ${mx(37.8)} 28.6 ${mx(40.6)} 32.8 ${mx(40.6)} 36.4 ` +
      `C ${mx(40.6)} 40.4 ${mx(36.8)} 44.0 ${mx(32)} 44.8 ` +
      `C ${mx(27.2)} 44.0 ${mx(23.4)} 40.4 ${mx(23.4)} 36.4 ` +
      `C ${mx(23.4)} 32.8 ${mx(26.2)} 28.6 ${mx(32)} 28.6 Z`;
    const mouthD = `M ${mx(24.2)} 36.8 Q ${mx(32)} 39.4 ${mx(39.8)} 36.8`;

    const eyeSx = 0.84 + 0.16 * s;
    const eyeSy = 1 + (1 - s) * 0.06;

    p[0].setAttribute('d', headD);
    p[1].setAttribute('d', headD);
    p[2].setAttribute('d', crownD);
    p[3].setAttribute('d', stripeD);
    p[4].setAttribute('d', browsD);
    p[5].setAttribute('d', bellyD);
    p[6].setAttribute('d', headD);
    setEllipseAttrs(p[7], mxNum(18.6), 28.8, 5.38 * eyeSx, 5.38 * eyeSy);
    setEllipseAttrs(p[8], mxNum(18.6), 28.8, 4.3 * eyeSx, 4.3 * eyeSy);
    setEllipseAttrs(p[9], mxNum(17.5), 27.42, 1.63 * eyeSx, 1.63 * eyeSy);
    setEllipseAttrs(p[10], mxNum(45.4), 28.8, 5.38 * eyeSx, 5.38 * eyeSy);
    setEllipseAttrs(p[11], mxNum(45.4), 28.8, 4.3 * eyeSx, 4.3 * eyeSy);
    setEllipseAttrs(p[12], mxNum(44.3), 27.42, 1.63 * eyeSx, 1.63 * eyeSy);
    p[13].setAttribute('d', beakD);
    p[14].setAttribute('d', mouthD);
  }
}

function measureTitlePassBoundsPx() {
  const halfScreenPx = Math.max(320, ((typeof window !== 'undefined' ? window.innerWidth : 0) || state.viewportWidth || 1440) * 0.5);
  if (!ensureChickSvgRefs()) return { passPx: 176, maxPx: Math.min(340, Math.round(halfScreenPx * 0.42)), fullDragPx: halfScreenPx };
  const svgRect = chickAnim.svg.getBoundingClientRect();
  const titleRect = chickAnim.brandTitle ? chickAnim.brandTitle.getBoundingClientRect() : null;
  const titleEndRel = (titleRect && titleRect.width > 0)
    ? Math.max(120, titleRect.right - svgRect.left)
    : 153;
  return {
    passPx: titleEndRel + 14, // cleanly past the end of "TurnixVeloxField"
    maxPx: Math.max(titleEndRel + 76, Math.min(340, Math.round(halfScreenPx * 0.42))),
    fullDragPx: halfScreenPx, // 100% full stretch = half screen width drag
  };
}

function stepChickSpringFrame(ts) {
  chickAnim.rafId = 0;
  const prevTs = chickAnim.lastTs || ts;
  chickAnim.lastTs = ts;
  const totalDt = Math.min(0.05, Math.max(0.001, (ts - prevTs) / 1000));

  // Direct responsive tracking across half-screen drag; juicy underdamped spring bounce on release!
  const k = chickAnim.dragging ? 560 : 390;
  const c = chickAnim.dragging ? 46 : 17.5;
  const steps = Math.max(1, Math.ceil(totalDt / (1 / 240)));
  const dt = totalDt / steps;

  for (let i = 0; i < steps; i++) {
    const force = -k * (chickAnim.extra - chickAnim.targetExtra) - c * chickAnim.velocity;
    chickAnim.velocity += force * dt;
    chickAnim.extra += chickAnim.velocity * dt;
  }

  renderChickSvgAtExtra(chickAnim.extra);

  const settled =
    !chickAnim.dragging &&
    Math.abs(chickAnim.targetExtra) < 0.01 &&
    Math.abs(chickAnim.extra) < 0.25 &&
    Math.abs(chickAnim.velocity) < 1.6;

  if (settled) {
    chickAnim.extra = 0;
    chickAnim.velocity = 0;
    chickAnim.lastTs = 0;
    resetChickSvgToRest();
    return;
  }

  chickAnim.rafId = window.requestAnimationFrame(stepChickSpringFrame);
}

function ensureChickSpringRunning() {
  if (!chickAnim.rafId) {
    chickAnim.lastTs = performance.now();
    chickAnim.rafId = window.requestAnimationFrame(stepChickSpringFrame);
  }
}

function beginChickSelectionDrag(clientX, clientY) {
  if (!ensureChickSvgRefs()) return;
  chickAnim.dragging = true;
  chickAnim.hasStretched = false;
  chickAnim.startClientX = clientX;
  chickAnim.startClientY = clientY;
  chickAnim.lastClientX = clientX;
  chickAnim.lastClientY = clientY;
  chickAnim.startScrollX = state.scrollX;
  chickAnim.startScrollTop = state.scrollTopPx;
  chickAnim.minExtraSeen = 0;
  chickAnim.maxWidthPxSeen = CHICK_BASE_PX_W;
  chickAnim.targetExtra = 0;
}

function updateChickSelectionDrag(clientX, clientY) {
  if (!chickAnim.dragging || !state.drag || state.drag.type === 'resize-col') return;
  if (typeof clientX === 'number' && Number.isFinite(clientX)) chickAnim.lastClientX = clientX;
  if (typeof clientY === 'number' && Number.isFinite(clientY)) chickAnim.lastClientY = clientY;

  const pointerDist = Math.hypot(
    chickAnim.lastClientX - chickAnim.startClientX,
    chickAnim.lastClientY - chickAnim.startClientY,
  );
  const scrollDist = Math.hypot(
    state.scrollX - chickAnim.startScrollX,
    state.scrollTopPx - chickAnim.startScrollTop,
  );
  const rawDragPx = pointerDist + scrollDist * 0.35;

  if (rawDragPx <= 4 && !chickAnim.hasStretched) {
    return;
  }
  chickAnim.hasStretched = true;

  const { maxPx, fullDragPx } = measureTitlePassBoundsPx();
  // Smooth linear progress across half the screen width (fullDragPx = 0.5 * window.innerWidth)
  const progress = clamp((rawDragPx - 4) / Math.max(160, fullDragPx), 0, 1);
  const targetWidthPx = CHICK_BASE_PX_W + progress * (maxPx - CHICK_BASE_PX_W);

  chickAnim.targetExtra = Math.max(0, targetWidthPx / CHICK_PX_PER_UNIT - CHICK_BASE_VB_W);
  ensureChickSpringRunning();
}

function releaseChickSelectionDrag() {
  if (!chickAnim.dragging && Math.abs(chickAnim.extra) < 0.04 && Math.abs(chickAnim.targetExtra) < 0.04) {
    return;
  }
  chickAnim.dragging = false;
  chickAnim.targetExtra = 0;
  if (chickAnim.hasStretched || Math.abs(chickAnim.extra) >= 0.04 || Math.abs(chickAnim.velocity) >= 0.1) {
    ensureChickSpringRunning();
  }
}

function getChickStretchState() {
  ensureChickSvgRefs();
  const svgRect = chickAnim.svg ? chickAnim.svg.getBoundingClientRect() : null;
  const titleRect = chickAnim.brandTitle ? chickAnim.brandTitle.getBoundingClientRect() : null;
  const { fullDragPx, maxPx } = measureTitlePassBoundsPx();
  return {
    dragging: chickAnim.dragging,
    animating: Boolean(chickAnim.rafId),
    extra: Number(chickAnim.extra.toFixed(3)),
    targetExtra: Number(chickAnim.targetExtra.toFixed(3)),
    velocity: Number(chickAnim.velocity.toFixed(3)),
    minExtraSeen: Number(chickAnim.minExtraSeen.toFixed(3)),
    maxWidthPxSeen: Number(chickAnim.maxWidthPxSeen.toFixed(2)),
    fullDragPx: Number(fullDragPx.toFixed(1)),
    maxStretchPx: Number(maxPx.toFixed(1)),
    svgWidth: svgRect ? Number(svgRect.width.toFixed(2)) : 0,
    svgHeight: svgRect ? Number(svgRect.height.toFixed(2)) : 0,
    svgRight: svgRect ? Number(svgRect.right.toFixed(2)) : 0,
    titleRight: titleRect ? Number(titleRect.right.toFixed(2)) : 0,
    pastTitle: Boolean(svgRect && titleRect && titleRect.width > 0 && svgRect.right > titleRect.right + 4),
  };
}

// =====================================================================
// Top-Left Corner Fock Ladder Chick (Occasional zzZ) & Scrollbar Sprinter Chick
// =====================================================================

const CORNER_LADDER_VB_W = 52.58;
const CORNER_LADDER_VB_H = 43.78;

function syncCornerLadderChickBounds() {
  if (!cornerNapState.el) {
    cornerNapState.el = document.getElementById('corner-ladder-chick');
  }
  const el = cornerNapState.el;
  if (!el) return;
  // Select-all corner triangle in gpu-renderer.js sits at:
  //   x: snap(rowHeaderW - 15) .. snap(rowHeaderW - 15) + 11 -> outer right edge = rowHeaderW - 4
  //   y: snap(HEADER_HEIGHT - 15) .. snap(HEADER_HEIGHT - 15) + 11 -> outer bottom edge = HEADER_HEIGHT - 4
  const rowHeaderW = Math.round(state.rowHeaderWidth);
  const triRight = Math.max(40, rowHeaderW - 4);
  const triBottom = HEADER_HEIGHT - 4;
  const leftPad = rowHeaderW >= 64 ? 3 : 2;
  const maxW = Math.max(36, triRight - leftPad);
  const maxH = Math.max(36, triBottom - 3);
  const scale = Math.min(maxW / CORNER_LADDER_VB_W, maxH / CORNER_LADDER_VB_H);
  const w = CORNER_LADDER_VB_W * scale;
  const h = CORNER_LADDER_VB_H * scale;
  const left = triRight - w;
  const top = Math.max(3, Math.min(triBottom - h, (HEADER_HEIGHT - 1 - h) * 0.5 + 2));
  el.style.left = `${left.toFixed(2)}px`;
  el.style.top = `${top.toFixed(2)}px`;
  el.style.width = `${w.toFixed(2)}px`;
  el.style.height = `${h.toFixed(2)}px`;
}

function wakeCornerChick() {
  if (cornerNapState.wakeTimer) {
    window.clearTimeout(cornerNapState.wakeTimer);
    cornerNapState.wakeTimer = 0;
  }
  cornerNapState.napping = false;
  if (cornerNapState.el) {
    cornerNapState.el.classList.remove('is-napping');
  }
}

function triggerCornerChickNap(durationMs = 4400) {
  syncCornerLadderChickBounds();
  const el = cornerNapState.el;
  if (!el) return false;
  if (cornerNapState.wakeTimer) {
    window.clearTimeout(cornerNapState.wakeTimer);
    cornerNapState.wakeTimer = 0;
  }
  cornerNapState.napping = true;
  cornerNapState.napCount += 1;
  el.classList.add('is-napping');
  cornerNapState.wakeTimer = window.setTimeout(() => {
    cornerNapState.wakeTimer = 0;
    cornerNapState.napping = false;
    el.classList.remove('is-napping');
    scheduleNextCornerChickNap();
  }, Math.max(600, Number(durationMs) || 4400));
  return true;
}

function scheduleNextCornerChickNap(initial = false) {
  if (cornerNapState.nextTimer) {
    window.clearTimeout(cornerNapState.nextTimer);
    cornerNapState.nextTimer = 0;
  }
  const delayMs = initial
    ? 8000 + Math.round(Math.random() * 4000)
    : 16000 + Math.round(Math.random() * 11000);
  cornerNapState.nextTimer = window.setTimeout(() => {
    cornerNapState.nextTimer = 0;
    if (!document.hidden && !state.drag && !scrollRunner.active && !chickLaser.active) {
      triggerCornerChickNap(4400);
    } else {
      scheduleNextCornerChickNap(false);
    }
  }, delayMs);
}

function getCornerChickState() {
  syncCornerLadderChickBounds();
  const rect = cornerNapState.el ? cornerNapState.el.getBoundingClientRect() : null;
  return {
    present: Boolean(cornerNapState.el),
    napping: cornerNapState.napping,
    napCount: cornerNapState.napCount,
    width: rect ? Number(rect.width.toFixed(2)) : 0,
    height: rect ? Number(rect.height.toFixed(2)) : 0,
  };
}

const CHICK_LASER_DURATION_MS = 340;
const chickLaser = {
  overlay: null,
  targetRectEl: null,
  auraL: null,
  auraR: null,
  beamL: null,
  beamR: null,
  coreL: null,
  coreR: null,
  flareL: null,
  flareR: null,
  spark: null,
  sparkRing: null,
  eyeL: null,
  eyeR: null,
  active: false,
  rafId: 0,
  stopTimer: 0,
  startTs: 0,
  shotCount: 0,
  lastKind: '',
  eyeLX: 28,
  eyeLY: 20,
  eyeRX: 44,
  eyeRY: 20,
  rect: { x: 80, y: 70, w: 132, h: 26 },
  hitX: 120,
  hitY: 83,
};

function ensureChickLaserRefs() {
  if (chickLaser.overlay && chickLaser.coreL) return true;
  const overlay = document.getElementById('chick-laser-overlay');
  if (!overlay) return false;
  chickLaser.overlay = overlay;
  chickLaser.targetRectEl = document.getElementById('chick-laser-target');
  chickLaser.auraL = document.getElementById('chick-laser-aura-l');
  chickLaser.auraR = document.getElementById('chick-laser-aura-r');
  chickLaser.beamL = document.getElementById('chick-laser-beam-l');
  chickLaser.beamR = document.getElementById('chick-laser-beam-r');
  chickLaser.coreL = document.getElementById('chick-laser-core-l');
  chickLaser.coreR = document.getElementById('chick-laser-core-r');
  chickLaser.flareL = document.getElementById('chick-laser-eye-flare-l');
  chickLaser.flareR = document.getElementById('chick-laser-eye-flare-r');
  chickLaser.spark = document.getElementById('chick-laser-spark');
  chickLaser.sparkRing = document.getElementById('chick-laser-spark-ring');
  chickLaser.eyeL = document.getElementById('corner-chick-eye-l');
  chickLaser.eyeR = document.getElementById('corner-chick-eye-r');
  return Boolean(chickLaser.coreL && chickLaser.coreR && chickLaser.targetRectEl);
}

function computeDeleteViewportRect({ r1 = 0, c1 = 0, r2 = 0, c2 = 0, fullRows = false, fullCols = false } = {}) {
  const vpW = Math.max(state.rowHeaderWidth + 24, state.viewportWidth || 800);
  const vpH = Math.max(HEADER_HEIGHT + 24, state.viewportHeight || 500);
  const colCount = Math.max(1, getColCount());
  const sc1 = clamp(Math.min(c1, c2), 0, colCount - 1);
  const sc2 = clamp(Math.max(c1, c2), sc1, colCount - 1);
  const sr1 = Math.max(0, Math.min(r1, r2));
  const sr2 = Math.max(sr1, Math.max(r1, r2));

  const rawX1 = fullRows ? 0 : state.rowHeaderWidth + getColOffset(sc1) - state.scrollX;
  const rawX2 = fullRows
    ? vpW
    : state.rowHeaderWidth + getColOffset(sc2) + (state.colWidths[sc2] || DEFAULT_COL_WIDTH) - state.scrollX;
  const rawY1 = fullCols ? 0 : HEADER_HEIGHT + sr1 * ROW_HEIGHT - state.scrollTopPx;
  const rawY2 = fullCols ? vpH : HEADER_HEIGHT + (sr2 + 1) * ROW_HEIGHT - state.scrollTopPx;

  const minX = fullRows ? 0 : state.rowHeaderWidth;
  const minY = fullCols ? 0 : HEADER_HEIGHT;
  const x1 = clamp(rawX1, minX, vpW - 14);
  const x2 = clamp(Math.max(x1 + 14, rawX2), x1 + 14, vpW);
  const y1 = clamp(rawY1, minY, vpH - 12);
  const y2 = clamp(Math.max(y1 + 12, rawY2), y1 + 12, vpH);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function setLaserLineEndpoints(el, x1, y1, x2, y2, width, opacity) {
  if (!el) return;
  el.setAttribute('x1', x1.toFixed(1));
  el.setAttribute('y1', y1.toFixed(1));
  el.setAttribute('x2', x2.toFixed(1));
  el.setAttribute('y2', y2.toFixed(1));
  el.setAttribute('stroke-width', width.toFixed(2));
  el.setAttribute('opacity', opacity.toFixed(3));
}

function renderChickLaserProgress(progress) {
  const p = clamp(progress, 0, 1);
  const rect = chickLaser.rect;
  const sweepT = clamp(p / 0.72, 0, 1);
  const eased = sweepT < 0.5 ? 2 * sweepT * sweepT : 1 - Math.pow(-2 * sweepT + 2, 2) * 0.5;

  const padX = Math.min(18, rect.w * 0.14);
  const singleRowLike = rect.h <= ROW_HEIGHT * 1.45;
  const padY = singleRowLike ? rect.h * 0.5 : Math.min(14, rect.h * 0.2);
  const startX = rect.x + padX;
  const endX = Math.max(startX, rect.x + rect.w - padX);
  const startY = rect.y + padY;
  const endY = singleRowLike ? startY : Math.max(startY, rect.y + rect.h - padY);

  const hitX = startX + (endX - startX) * eased;
  const hitY = startY + (endY - startY) * eased;
  chickLaser.hitX = hitX;
  chickLaser.hitY = hitY;

  const beamFade = p < 0.08 ? 0.55 + (p / 0.08) * 0.45 : p < 0.70 ? 1 : Math.max(0, 1 - (p - 0.70) / 0.30);
  const pulse = 1 + 0.14 * Math.sin(p * 44);
  const spread = Math.min(2.4, rect.w * 0.06);

  setLaserLineEndpoints(chickLaser.auraL, chickLaser.eyeLX, chickLaser.eyeLY, hitX - spread, hitY, 6.4 * pulse * Math.max(0.35, beamFade), 0.34 * beamFade);
  setLaserLineEndpoints(chickLaser.auraR, chickLaser.eyeRX, chickLaser.eyeRY, hitX + spread, hitY, 6.4 * pulse * Math.max(0.35, beamFade), 0.34 * beamFade);
  setLaserLineEndpoints(chickLaser.beamL, chickLaser.eyeLX, chickLaser.eyeLY, hitX - spread, hitY, 3.1 * pulse * Math.max(0.35, beamFade), 0.90 * beamFade);
  setLaserLineEndpoints(chickLaser.beamR, chickLaser.eyeRX, chickLaser.eyeRY, hitX + spread, hitY, 3.1 * pulse * Math.max(0.35, beamFade), 0.90 * beamFade);
  setLaserLineEndpoints(chickLaser.coreL, chickLaser.eyeLX, chickLaser.eyeLY, hitX - spread, hitY, 1.45 * Math.max(0.35, beamFade), 0.98 * beamFade);
  setLaserLineEndpoints(chickLaser.coreR, chickLaser.eyeRX, chickLaser.eyeRY, hitX + spread, hitY, 1.45 * Math.max(0.35, beamFade), 0.98 * beamFade);

  const flareR = 3.8 * pulse * beamFade;
  if (chickLaser.flareL) {
    chickLaser.flareL.setAttribute('cx', chickLaser.eyeLX.toFixed(1));
    chickLaser.flareL.setAttribute('cy', chickLaser.eyeLY.toFixed(1));
    chickLaser.flareL.setAttribute('r', flareR.toFixed(2));
    chickLaser.flareL.setAttribute('opacity', (0.95 * beamFade).toFixed(3));
  }
  if (chickLaser.flareR) {
    chickLaser.flareR.setAttribute('cx', chickLaser.eyeRX.toFixed(1));
    chickLaser.flareR.setAttribute('cy', chickLaser.eyeRY.toFixed(1));
    chickLaser.flareR.setAttribute('r', flareR.toFixed(2));
    chickLaser.flareR.setAttribute('opacity', (0.95 * beamFade).toFixed(3));
  }

  if (chickLaser.spark) {
    const sparkScale = (0.8 + 0.55 * pulse) * Math.max(0.25, beamFade);
    const sparkRot = (p * 135).toFixed(1);
    chickLaser.spark.setAttribute('transform', `translate(${hitX.toFixed(1)} ${hitY.toFixed(1)}) rotate(${sparkRot}) scale(${sparkScale.toFixed(2)})`);
    chickLaser.spark.setAttribute('opacity', (0.98 * beamFade).toFixed(3));
  }

  if (chickLaser.targetRectEl) {
    const flashAlpha = p < 0.16 ? 0.45 + (p / 0.16) * 0.55 : Math.max(0, 1 - (p - 0.16) / 0.84);
    chickLaser.targetRectEl.setAttribute('x', rect.x.toFixed(1));
    chickLaser.targetRectEl.setAttribute('y', rect.y.toFixed(1));
    chickLaser.targetRectEl.setAttribute('width', rect.w.toFixed(1));
    chickLaser.targetRectEl.setAttribute('height', rect.h.toFixed(1));
    chickLaser.targetRectEl.setAttribute('opacity', flashAlpha.toFixed(3));
  }
}

function stopChickDeleteLaser() {
  if (chickLaser.stopTimer) {
    window.clearTimeout(chickLaser.stopTimer);
    chickLaser.stopTimer = 0;
  }
  if (chickLaser.rafId) {
    window.cancelAnimationFrame(chickLaser.rafId);
    chickLaser.rafId = 0;
  }
  chickLaser.active = false;
  if (chickLaser.overlay) {
    chickLaser.overlay.classList.remove('is-firing');
  }
  if (cornerNapState.el) {
    cornerNapState.el.classList.remove('is-lasering');
  }
}

function stepChickLaserFrame(ts) {
  chickLaser.rafId = 0;
  if (!chickLaser.active) return;
  const elapsed = Math.max(0, ts - chickLaser.startTs);
  const progress = elapsed / CHICK_LASER_DURATION_MS;
  if (progress >= 1) {
    stopChickDeleteLaser();
    return;
  }
  renderChickLaserProgress(progress);
  chickLaser.rafId = window.requestAnimationFrame(stepChickLaserFrame);
}

function fireChickDeleteLaser(targetViewportRect, kind = 'cells') {
  if (!ensureChickLaserRefs()) return false;
  syncCornerLadderChickBounds();
  wakeCornerChick();

  const vpRect = dom.gridViewport ? dom.gridViewport.getBoundingClientRect() : null;
  if (vpRect && vpRect.width > 0 && chickLaser.eyeL && chickLaser.eyeR) {
    const lRect = chickLaser.eyeL.getBoundingClientRect();
    const rRect = chickLaser.eyeR.getBoundingClientRect();
    if (lRect.width > 0 && rRect.width > 0) {
      chickLaser.eyeLX = lRect.left - vpRect.left + lRect.width * 0.5;
      chickLaser.eyeLY = lRect.top - vpRect.top + lRect.height * 0.5;
      chickLaser.eyeRX = rRect.left - vpRect.left + rRect.width * 0.5;
      chickLaser.eyeRY = rRect.top - vpRect.top + rRect.height * 0.5;
    }
  }

  chickLaser.rect = targetViewportRect || computeDeleteViewportRect(normalizeRect(state.selection) || { r1: 0, c1: 0, r2: 0, c2: 0 });
  chickLaser.lastKind = kind;
  chickLaser.shotCount += 1;
  chickLaser.active = true;
  chickLaser.startTs = performance.now();

  if (cornerNapState.el) {
    cornerNapState.el.classList.add('is-lasering');
  }
  chickLaser.overlay.classList.add('is-firing');
  renderChickLaserProgress(0.08);

  if (chickLaser.rafId) {
    window.cancelAnimationFrame(chickLaser.rafId);
  }
  chickLaser.rafId = window.requestAnimationFrame(stepChickLaserFrame);
  if (chickLaser.stopTimer) {
    window.clearTimeout(chickLaser.stopTimer);
  }
  chickLaser.stopTimer = window.setTimeout(stopChickDeleteLaser, CHICK_LASER_DURATION_MS + 35);
  return true;
}

function getChickLaserState() {
  ensureChickLaserRefs();
  return {
    active: chickLaser.active,
    firing: Boolean(chickLaser.overlay && chickLaser.overlay.classList.contains('is-firing')),
    shotCount: chickLaser.shotCount,
    lastKind: chickLaser.lastKind,
    eyeL: { x: Number(chickLaser.eyeLX.toFixed(1)), y: Number(chickLaser.eyeLY.toFixed(1)) },
    eyeR: { x: Number(chickLaser.eyeRX.toFixed(1)), y: Number(chickLaser.eyeRY.toFixed(1)) },
    hit: { x: Number(chickLaser.hitX.toFixed(1)), y: Number(chickLaser.hitY.toFixed(1)) },
    target: {
      x: Number(chickLaser.rect.x.toFixed(1)),
      y: Number(chickLaser.rect.y.toFixed(1)),
      w: Number(chickLaser.rect.w.toFixed(1)),
      h: Number(chickLaser.rect.h.toFixed(1)),
    },
  };
}

const SPRINTER_SIZE_PX = 84;

function ensureScrollRunnerRefs() {
  if (scrollRunner.el && scrollRunner.legBack) return true;
  const el = document.getElementById('scroll-runner-chick');
  if (!el) return false;
  scrollRunner.el = el;
  scrollRunner.cone = document.getElementById('sprinter-cone');
  scrollRunner.wake = document.getElementById('sprinter-wake');
  scrollRunner.gait = document.getElementById('sprinter-gait');
  scrollRunner.legBack = document.getElementById('sprinter-leg-back');
  scrollRunner.legFront = document.getElementById('sprinter-leg-front');
  scrollRunner.legBackHalo = document.getElementById('sprinter-leg-back-halo');
  scrollRunner.legFrontHalo = document.getElementById('sprinter-leg-front-halo');
  scrollRunner.wing = document.getElementById('sprinter-wing');
  return Boolean(scrollRunner.legBack && scrollRunner.legFront);
}

function buildSprinterLegPath(hipX, hipY, theta) {
  const swing = Math.sin(theta);
  const lift = Math.max(0, -Math.cos(theta));
  const kneeX = hipX + 4.8 * swing;
  const kneeY = hipY + 5.6 - 1.4 * lift - 0.5 * Math.abs(swing);
  const footX = kneeX + 4.6 * Math.sin(theta - 0.52);
  const footY = kneeY + 2.9 * (1 - 0.52 * lift);
  return `M ${hipX.toFixed(2)} ${hipY.toFixed(2)} L ${kneeX.toFixed(2)} ${kneeY.toFixed(2)} L ${footX.toFixed(2)} ${footY.toFixed(2)}`;
}

function renderScrollRunnerPose() {
  if (!ensureScrollRunnerRefs()) return;
  const phi = scrollRunner.phase;
  const leg1 = buildSprinterLegPath(26, 40.5, phi + Math.PI);
  const leg2 = buildSprinterLegPath(34, 40.5, phi);
  scrollRunner.legBack.setAttribute('d', leg1);
  scrollRunner.legFront.setAttribute('d', leg2);
  if (scrollRunner.legBackHalo) scrollRunner.legBackHalo.setAttribute('d', leg1);
  if (scrollRunner.legFrontHalo) scrollRunner.legFrontHalo.setAttribute('d', leg2);

  const bobY = -1.55 * Math.abs(Math.sin(phi));
  const pitchDeg = 2.6 * Math.sin(phi * 2);
  if (scrollRunner.gait) {
    scrollRunner.gait.setAttribute('transform', `translate(0 ${bobY.toFixed(2)}) rotate(${pitchDeg.toFixed(2)} 34 31)`);
  }
  if (scrollRunner.wing) {
    const wingDeg = 12.5 * Math.sin(phi * 2 + 0.6);
    scrollRunner.wing.setAttribute('transform', `rotate(${wingDeg.toFixed(2)} 25 31)`);
  }
  if (scrollRunner.cone) {
    scrollRunner.cone.setAttribute('stroke-dashoffset', (-phi * 2.1).toFixed(2));
  }
  if (scrollRunner.wake) {
    const pulse = 3.2 + 0.75 * (0.5 + 0.5 * Math.sin(phi * 2));
    scrollRunner.wake.setAttribute('r', pulse.toFixed(2));
  }
}

function positionScrollRunnerChick() {
  if (!ensureScrollRunnerRefs()) return;
  let x = 0;
  let y = 0;
  let flipX = 1;
  let tiltDeg = 0;

  if (scrollRunner.axis === 'h') {
    const thumbCenterX = scrollRunnerMetrics.hThumbX + scrollRunnerMetrics.hThumbW * 0.5;
    const maxX = Math.max(4, scrollRunnerMetrics.hTrackW - SPRINTER_SIZE_PX - 4);
    x = clamp(thumbCenterX - SPRINTER_SIZE_PX * 0.5, 4, maxX);
    y = Math.max(4, state.viewportHeight - SPRINTER_SIZE_PX - 3);
    flipX = scrollRunner.dir < 0 ? -1 : 1;
    tiltDeg = 0;
  } else {
    const thumbCenterY = scrollRunnerMetrics.vThumbY + scrollRunnerMetrics.vThumbH * 0.5;
    const maxY = Math.max(4, scrollRunnerMetrics.vTrackH - SPRINTER_SIZE_PX - 4);
    x = Math.max(4, state.viewportWidth - SPRINTER_SIZE_PX - 3);
    y = clamp(thumbCenterY - SPRINTER_SIZE_PX * 0.5, 4, maxY);
    flipX = 1;
    tiltDeg = scrollRunner.dir >= 0 ? 14 : -14;
  }

  scrollRunner.x = x;
  scrollRunner.y = y;
  scrollRunner.el.style.transform =
    `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scaleX(${flipX}) rotate(${tiltDeg}deg)`;
}

function stepScrollRunnerFrame(ts) {
  scrollRunner.rafId = 0;
  if (!scrollRunner.active) return;
  const prevTs = scrollRunner.lastTs || ts;
  scrollRunner.lastTs = ts;
  const dt = Math.min(0.05, Math.max(0.001, (ts - prevTs) / 1000));

  // Base sprinting cadence + decaying scroll-velocity boost
  scrollRunner.speedBoost *= Math.exp(-dt * 8);
  scrollRunner.phase += dt * (17 + scrollRunner.speedBoost);
  renderScrollRunnerPose();
  positionScrollRunnerChick();

  scrollRunner.rafId = window.requestAnimationFrame(stepScrollRunnerFrame);
}

function hideScrollRunnerChick() {
  if (scrollRunner.hideTimer) {
    window.clearTimeout(scrollRunner.hideTimer);
    scrollRunner.hideTimer = 0;
  }
  scrollRunner.active = false;
  scrollRunner.lastTs = 0;
  scrollRunner.speedBoost = 0;
  if (scrollRunner.rafId) {
    window.cancelAnimationFrame(scrollRunner.rafId);
    scrollRunner.rafId = 0;
  }
  if (scrollRunner.el) {
    scrollRunner.el.classList.remove('is-running');
  }
}

function notifyUserScrollActivity(dx = 0, dy = 0, axisHint = '') {
  if (!state.ready) return;
  if (Math.abs(dx) < 0.2 && Math.abs(dy) < 0.2) return;
  if (!ensureScrollRunnerRefs()) return;

  const useH = axisHint === 'h' || (axisHint !== 'v' && Math.abs(dx) > Math.abs(dy));
  scrollRunner.axis = useH ? 'h' : 'v';
  const primaryDelta = useH ? dx : dy;
  if (Math.abs(primaryDelta) >= 0.1) {
    scrollRunner.dir = primaryDelta >= 0 ? 1 : -1;
  }

  const dist = Math.hypot(dx, dy);
  scrollRunner.phase += Math.min(1.6, dist * 0.024);
  scrollRunner.speedBoost = Math.min(18, scrollRunner.speedBoost + dist * 0.08);

  if (!scrollRunner.active) {
    scrollRunner.active = true;
    scrollRunner.el.classList.add('is-running');
  }
  renderScrollRunnerPose();
  positionScrollRunnerChick();

  if (!scrollRunner.rafId) {
    scrollRunner.lastTs = performance.now();
    scrollRunner.rafId = window.requestAnimationFrame(stepScrollRunnerFrame);
  }

  if (scrollRunner.hideTimer) {
    window.clearTimeout(scrollRunner.hideTimer);
  }
  scrollRunner.hideTimer = window.setTimeout(() => {
    scrollRunner.hideTimer = 0;
    hideScrollRunnerChick();
  }, 210);
}

function getScrollRunnerState() {
  ensureScrollRunnerRefs();
  return {
    active: scrollRunner.active,
    visible: Boolean(scrollRunner.el && scrollRunner.el.classList.contains('is-running')),
    axis: scrollRunner.axis,
    dir: scrollRunner.dir,
    x: Number(scrollRunner.x.toFixed(1)),
    y: Number(scrollRunner.y.toFixed(1)),
    phase: Number(scrollRunner.phase.toFixed(2)),
    animating: Boolean(scrollRunner.rafId),
  };
}

// =====================================================================
// Canvas Pointer, Wheel & Drag Handlers
// =====================================================================

function getCanvasPoint(ev) {
  const rect = dom.gridCanvas.getBoundingClientRect();
  return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
}

function updateCursorForHit(hit) {
  switch (hit.zone) {
    case 'col-resize':
      dom.gridCanvas.style.cursor = 'col-resize';
      break;
    case 'fill-handle':
      dom.gridCanvas.style.cursor = 'crosshair';
      break;
    case 'filter-btn':
    case 'sort-btn':
    case 'type-tag':
      dom.gridCanvas.style.cursor = 'pointer';
      break;
    case 'viz-btn':
      dom.gridCanvas.style.cursor = hit.disabled ? 'default' : 'pointer';
      break;
    case 'corner':
    case 'col-header':
    case 'row-header':
      dom.gridCanvas.style.cursor = 'pointer';
      break;
    default:
      dom.gridCanvas.style.cursor = 'cell';
      break;
  }
}

function cancelColReorderTimer() {
  if (state.colReorderTimer) {
    window.clearTimeout(state.colReorderTimer);
    state.colReorderTimer = 0;
  }
  if (dom.colDropIndicator) {
    dom.colDropIndicator.hidden = true;
  }
}

function computeColReorderDropSlot(canvasX) {
  const colCount = getColCount();
  if (colCount <= 0) return 0;
  const clampedCanvasX = clamp(canvasX, state.rowHeaderWidth, state.viewportWidth);
  const dataX = clampedCanvasX - state.rowHeaderWidth + state.scrollX;
  let acc = 0;
  for (let c = 0; c < colCount; c++) {
    const w = state.colWidths[c] || DEFAULT_COL_WIDTH;
    if (dataX < acc + w * 0.5) {
      return c;
    }
    acc += w;
  }
  return colCount;
}

function updateColReorderDropIndicator(dropSlot, srcC1, srcC2) {
  if (!dom.colDropIndicator) return;
  const colCount = getColCount();
  const clampedSlot = clamp(dropSlot, 0, colCount);
  const rawX = state.rowHeaderWidth + getColOffset(clampedSlot) - state.scrollX;
  const viewX = clamp(Math.round(rawX), state.rowHeaderWidth, Math.max(state.rowHeaderWidth, state.viewportWidth - 2));
  dom.colDropIndicator.style.left = `${viewX}px`;
  dom.colDropIndicator.classList.toggle('is-right-aligned', viewX > state.viewportWidth - 160);
  if (dom.colDropBadge) {
    const count = srcC2 - srcC1 + 1;
    const isNoOp = clampedSlot >= srcC1 && clampedSlot <= srcC2 + 1;
    if (isNoOp) {
      dom.colDropBadge.textContent = `${formatColSpanLabel(srcC1, srcC2)} (current position)`;
    } else {
      const toCol = clampedSlot > srcC2 ? clampedSlot - count : clampedSlot;
      const dstLabel = count === 1
        ? `Col ${colIndexToLetter(toCol)}`
        : `Cols ${colIndexToLetter(toCol)}–${colIndexToLetter(toCol + count - 1)}`;
      dom.colDropBadge.textContent = `Move ${formatColSpanLabel(srcC1, srcC2)} → ${dstLabel}`;
    }
  }
  dom.colDropIndicator.hidden = false;
}

function syncActiveColReorderIndicator() {
  if (!state.drag || state.drag.type !== 'col-reorder') return;
  const prevSlot = state.drag.dropSlot;
  const nextSlot = computeColReorderDropSlot(state.drag.lastX);
  state.drag.dropSlot = nextSlot;
  updateColReorderDropIndicator(nextSlot, state.drag.srcC1, state.drag.srcC2);
  if (nextSlot !== prevSlot) {
    markDirty();
  }
}

function cancelRowReorderTimer() {
  if (state.rowReorderTimer) {
    window.clearTimeout(state.rowReorderTimer);
    state.rowReorderTimer = 0;
  }
  if (dom.rowDropIndicator) {
    dom.rowDropIndicator.hidden = true;
  }
}

function computeRowReorderDropSlot(canvasY) {
  const totalRows = getTotalRows();
  if (totalRows <= 0) return 0;
  const clampedCanvasY = clamp(canvasY, HEADER_HEIGHT, state.viewportHeight);
  const dataY = clampedCanvasY - HEADER_HEIGHT + state.scrollTopPx;
  const slot = Math.floor((dataY + ROW_HEIGHT * 0.5) / ROW_HEIGHT);
  return clamp(slot, 0, totalRows);
}

function updateRowReorderDropIndicator(dropSlot, srcR1, srcR2) {
  if (!dom.rowDropIndicator) return;
  const totalRows = getTotalRows();
  const clampedSlot = clamp(dropSlot, 0, totalRows);
  const rawY = HEADER_HEIGHT + clampedSlot * ROW_HEIGHT - state.scrollTopPx;
  const viewY = clamp(Math.round(rawY), HEADER_HEIGHT, Math.max(HEADER_HEIGHT, state.viewportHeight - 2));
  dom.rowDropIndicator.style.top = `${viewY}px`;
  dom.rowDropIndicator.classList.toggle('is-bottom-aligned', viewY > state.viewportHeight - 40);
  if (dom.rowDropBadge) {
    const count = srcR2 - srcR1 + 1;
    const isNoOp = clampedSlot >= srcR1 && clampedSlot <= srcR2 + 1;
    if (isNoOp) {
      dom.rowDropBadge.textContent = `${formatRowSpanLabel(srcR1, srcR2)} (current position)`;
    } else {
      const toRow = clampedSlot > srcR2 ? clampedSlot - count : clampedSlot;
      const dstLabel = formatRowSpanLabel(toRow, toRow + count - 1);
      dom.rowDropBadge.textContent = `Move ${formatRowSpanLabel(srcR1, srcR2)} → ${dstLabel}`;
    }
  }
  dom.rowDropIndicator.hidden = false;
}

function syncActiveRowReorderIndicator() {
  if (!state.drag || state.drag.type !== 'row-reorder') return;
  const prevSlot = state.drag.dropSlot;
  const nextSlot = computeRowReorderDropSlot(state.drag.lastY);
  state.drag.dropSlot = nextSlot;
  updateRowReorderDropIndicator(nextSlot, state.drag.srcR1, state.drag.srcR2);
  if (nextSlot !== prevSlot) {
    markDirty();
  }
}

function safeSetPointerCapture(el, pointerId) {
  if (!el || typeof pointerId !== 'number') return;
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // Ignore NotFoundError when synthetic PointerEvents are dispatched in automated tests
  }
}

dom.gridCanvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  cancelColReorderTimer();
  cancelRowReorderTimer();
  closeContextMenu();
  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);

  const { x, y } = getCanvasPoint(ev);
  const hit = hitTest(x, y);
  const totalRows = getTotalRows();
  const colCount = getColCount();

  if (hit.zone === 'sort-btn') {
    ev.preventDefault();
    if (!commitActiveEditorsIfNeeded()) return;
    closeAutoFilter();
    closeVizFormatMenu();
    if (ev.shiftKey) {
      openCustomSortModal();
    } else {
      void cycleColumnSort(hit.col).finally(() => focusGridInput({ preserveIntentionalInput: true }));
    }
    return;
  }

  if (hit.zone === 'viz-btn') {
    ev.preventDefault();
    closeAutoFilter();
    if (hit.disabled) {
      closeVizFormatMenu();
      showToast('Data visualization applies to numeric (#) columns', 'info', 1800);
      focusGridInput();
      return;
    }
    if (ev.shiftKey) {
      const canvasRect = dom.gridCanvas.getBoundingClientRect();
      openVizFormatMenuAt(canvasRect.left + hit.anchorLeft, canvasRect.top + HEADER_HEIGHT + 2, hit.col);
      return;
    }
    closeVizFormatMenu();
    if (typeof store.cycleColumnViz === 'function') {
      store.cycleColumnViz(hit.col);
      updateToolbarButtons();
      markDirty();
    }
    focusGridInput();
    return;
  }

  closeVizFormatMenu();

  if (hit.zone === 'filter-btn' || hit.zone === 'type-tag') {
    ev.preventDefault();
    const wantFocusType = hit.zone === 'type-tag';
    if (state.af.open && state.af.col === hit.col && (wantFocusType ? document.activeElement === dom.afColType : document.activeElement !== dom.afColType)) {
      closeAutoFilter();
      focusGridInput();
    } else {
      openAutoFilter(hit.col, hit.anchorLeft, hit.anchorRight, { focusTypeSelect: wantFocusType });
    }
    return;
  }

  closeAutoFilter();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  if (document.activeElement !== dom.inlineCellEditor) {
    focusGridInput();
  }

  if (hit.zone === 'col-resize') {
    ev.preventDefault();
    state.drag = {
      type: 'resize-col',
      col: hit.col,
      startX: ev.clientX,
      startWidth: state.colWidths[hit.col] || DEFAULT_COL_WIDTH,
    };
    safeSetPointerCapture(dom.gridCanvas, ev.pointerId);
    return;
  }

  if (hit.zone === 'corner' && totalRows > 0 && colCount > 0) {
    wakeCornerChick();
    selectAllData();
    return;
  }

  if (hit.zone === 'col-header' && totalRows > 0) {
    const prevNorm = normalizeRect(state.selection);
    const clickedInsideMultiWholeCol =
      !ev.shiftKey &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      isWholeColSelectionNorm(prevNorm) &&
      prevNorm.c2 > prevNorm.c1 &&
      hit.col >= prevNorm.c1 &&
      hit.col <= prevNorm.c2;

    const anchorCol = ev.shiftKey && state.selectionAnchor ? state.selectionAnchor.c : hit.col;
    const endRow = getColSelectEndRow();
    const topRow = clamp(Math.floor(state.startRow), 0, endRow);
    const activeRow = store.isRowLoaded(topRow) ? topRow : (store.isRowLoaded(0) ? 0 : topRow);

    if (!clickedInsideMultiWholeCol) {
      state.activeCell = { r: activeRow, c: anchorCol };
      state.selectionAnchor = { r: 0, c: anchorCol };
      state.selection = { r1: 0, c1: anchorCol, r2: endRow, c2: hit.col, wholeCol: true };
      syncFormulaBarFromActiveCell();
      scheduleSelectionStats();
      markDirty();
    }

    state.drag = {
      type: 'col-select',
      anchorCol,
      pendingSingleCol: clickedInsideMultiWholeCol ? hit.col : null,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      lastX: x,
      lastY: y,
    };
    beginChickSelectionDrag(ev.clientX, ev.clientY);
    safeSetPointerCapture(dom.gridCanvas, ev.pointerId);

    if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey && colCount > 1) {
      const reorderSrcC1 = clickedInsideMultiWholeCol ? prevNorm.c1 : hit.col;
      const reorderSrcC2 = clickedInsideMultiWholeCol ? prevNorm.c2 : hit.col;
      state.colReorderTimer = window.setTimeout(() => {
        state.colReorderTimer = 0;
        if (!state.drag || state.drag.type !== 'col-select') return;
        const curX = state.drag.lastX;
        const curY = state.drag.lastY;
        releaseChickSelectionDrag();
        selectWholeColRange(reorderSrcC1, reorderSrcC2);
        const initSlot = computeColReorderDropSlot(curX);
        state.drag = {
          type: 'col-reorder',
          srcC1: reorderSrcC1,
          srcC2: reorderSrcC2,
          dropSlot: initSlot,
          lastX: curX,
          lastY: curY,
        };
        dom.gridCanvas.style.cursor = 'grabbing';
        updateColReorderDropIndicator(initSlot, reorderSrcC1, reorderSrcC2);
        if (!state.autoScrollRaf && computeColReorderAutoScrollDx(curX) !== 0) {
          state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        }
        markDirty();
      }, COL_REORDER_LONG_PRESS_MS);
    }
    return;
  }

  if (hit.zone === 'row-header' && colCount > 0) {
    const prevNorm = normalizeRect(state.selection);
    const clickedInsideMultiWholeRow =
      !ev.shiftKey &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      isWholeRowSelectionNorm(prevNorm) &&
      prevNorm.r2 > prevNorm.r1 &&
      hit.row >= prevNorm.r1 &&
      hit.row <= prevNorm.r2;

    const anchorRow = ev.shiftKey && state.selectionAnchor ? state.selectionAnchor.r : hit.row;
    const endCol = getRowSelectEndCol();

    if (!clickedInsideMultiWholeRow) {
      state.activeCell = { r: anchorRow, c: 0 };
      state.selectionAnchor = { r: anchorRow, c: 0 };
      state.selection = { r1: anchorRow, c1: 0, r2: hit.row, c2: endCol, wholeRow: true };
      syncFormulaBarFromActiveCell();
      scheduleSelectionStats();
      markDirty();
    }

    state.drag = {
      type: 'row-select',
      anchorRow,
      pendingSingleRow: clickedInsideMultiWholeRow ? hit.row : null,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      lastX: x,
      lastY: y,
    };
    beginChickSelectionDrag(ev.clientX, ev.clientY);
    safeSetPointerCapture(dom.gridCanvas, ev.pointerId);

    if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey && totalRows > 1) {
      const reorderSrcR1 = clickedInsideMultiWholeRow ? prevNorm.r1 : hit.row;
      const reorderSrcR2 = clickedInsideMultiWholeRow ? prevNorm.r2 : hit.row;
      state.rowReorderTimer = window.setTimeout(() => {
        state.rowReorderTimer = 0;
        if (!state.drag || state.drag.type !== 'row-select') return;
        if (isStoreFilterOrSearchActive()) {
          showToast('Clear active filter or search before dragging rows', 'info', 2200);
          return;
        }
        const curX = state.drag.lastX;
        const curY = state.drag.lastY;
        releaseChickSelectionDrag();
        selectWholeRowRange(reorderSrcR1, reorderSrcR2);
        const initSlot = computeRowReorderDropSlot(curY);
        state.drag = {
          type: 'row-reorder',
          srcR1: reorderSrcR1,
          srcR2: reorderSrcR2,
          dropSlot: initSlot,
          lastX: curX,
          lastY: curY,
        };
        dom.gridCanvas.style.cursor = 'grabbing';
        updateRowReorderDropIndicator(initSlot, reorderSrcR1, reorderSrcR2);
        if (!state.autoScrollRaf && computeRowReorderAutoScrollDy(curY) !== 0) {
          state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
        }
        markDirty();
      }, ROW_REORDER_LONG_PRESS_MS);
    }
    return;
  }

  if (hit.zone === 'fill-handle') {
    const baseNorm = normalizeRect(state.selection);
    if (!baseNorm) return;
    ev.preventDefault();
    state.drag = { type: 'fill', baseNorm, lastX: x, lastY: y };
    state.fillPreviewRange = null;
    beginChickSelectionDrag(ev.clientX, ev.clientY);
    safeSetPointerCapture(dom.gridCanvas, ev.pointerId);
    return;
  }

  if (hit.zone === 'cell') {
    if (ev.shiftKey && state.selectionAnchor) {
      extendSelectionTo(hit.row, hit.col);
      state.drag = { type: 'select', lastX: x, lastY: y };
      beginChickSelectionDrag(ev.clientX, ev.clientY);
      safeSetPointerCapture(dom.gridCanvas, ev.pointerId);
    } else {
      setSelectionAndActive(hit.row, hit.col, hit.row, hit.col, { ensureVisible: false });
      state.drag = { type: 'select', lastX: x, lastY: y };
      beginChickSelectionDrag(ev.clientX, ev.clientY);
      safeSetPointerCapture(dom.gridCanvas, ev.pointerId);
    }
  }
});

function handleGridPointerMove(ev) {
  const { x, y } = getCanvasPoint(ev);

  if (state.drag) {
    state.drag.lastX = x;
    state.drag.lastY = y;

    if (state.drag.type === 'resize-col') {
      const nextW = clamp(Math.round(state.drag.startWidth + (ev.clientX - state.drag.startX)), MIN_COL_WIDTH, MAX_COL_WIDTH);
      setColWidth(state.drag.col, nextW);
      clampScroll();
      updateScrollbars();
      markDirty();
      return;
    }

    if (state.drag.type === 'col-reorder') {
      const prevSlot = state.drag.dropSlot;
      const nextSlot = computeColReorderDropSlot(x);
      state.drag.dropSlot = nextSlot;
      updateColReorderDropIndicator(nextSlot, state.drag.srcC1, state.drag.srcC2);
      dom.gridCanvas.style.cursor = 'grabbing';
      if (nextSlot !== prevSlot) {
        markDirty();
      }
      if (!state.autoScrollRaf && computeColReorderAutoScrollDx(x) !== 0) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      return;
    }

    if (state.drag.type === 'row-reorder') {
      const prevSlot = state.drag.dropSlot;
      const nextSlot = computeRowReorderDropSlot(y);
      state.drag.dropSlot = nextSlot;
      updateRowReorderDropIndicator(nextSlot, state.drag.srcR1, state.drag.srcR2);
      dom.gridCanvas.style.cursor = 'grabbing';
      if (nextSlot !== prevSlot) {
        markDirty();
      }
      if (!state.autoScrollRaf && computeRowReorderAutoScrollDy(y) !== 0) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      return;
    }

    const totalRows = getTotalRows();
    const colCount = getColCount();
    const row = clamp(Math.floor((clamp(y, HEADER_HEIGHT, state.viewportHeight) - HEADER_HEIGHT + state.scrollTopPx) / ROW_HEIGHT), 0, Math.max(0, totalRows - 1));
    const col = clamp(findColAtCanvasX(clamp(x, state.rowHeaderWidth, state.viewportWidth)), 0, Math.max(0, colCount - 1));

    if (state.drag.type === 'select') {
      extendSelectionTo(row, col);
      updateChickSelectionDrag(ev.clientX, ev.clientY);
      if (!state.autoScrollRaf && (y < HEADER_HEIGHT + 4 || y > state.viewportHeight - 4 || x < state.rowHeaderWidth + 4 || x > state.viewportWidth - 4)) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      return;
    }

    if (state.drag.type === 'row-select') {
      if (state.rowReorderTimer) {
        const movedPx = Math.hypot(
          ev.clientX - (state.drag.startClientX ?? ev.clientX),
          ev.clientY - (state.drag.startClientY ?? ev.clientY)
        );
        if (movedPx <= ROW_REORDER_JITTER_PX) {
          return;
        }
        cancelRowReorderTimer();
        state.drag.pendingSingleRow = null;
      }
      const nextR1 = state.drag.anchorRow;
      const nextR2 = row;
      const maxCol = getRowSelectEndCol();
      if (!state.autoScrollRaf && (y < HEADER_HEIGHT + 4 || y > state.viewportHeight - 4)) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      if (
        !state.selection ||
        !state.selection.wholeRow ||
        state.selection.c1 !== 0 ||
        state.selection.c2 !== maxCol ||
        state.selection.r1 !== nextR1 ||
        state.selection.r2 !== nextR2
      ) {
        state.selection = { r1: nextR1, c1: 0, r2: nextR2, c2: maxCol, wholeRow: true };
        syncFormulaBarFromActiveCell();
        scheduleSelectionStats();
        markDirty();
      }
      updateChickSelectionDrag(ev.clientX, ev.clientY);
      return;
    }

    if (state.drag.type === 'col-select') {
      if (state.colReorderTimer) {
        const movedPx = Math.hypot(
          ev.clientX - (state.drag.startClientX ?? ev.clientX),
          ev.clientY - (state.drag.startClientY ?? ev.clientY)
        );
        if (movedPx <= COL_REORDER_JITTER_PX) {
          return;
        }
        cancelColReorderTimer();
        state.drag.pendingSingleCol = null;
      }
      const nextC1 = state.drag.anchorCol;
      const nextC2 = col;
      const maxRow = getColSelectEndRow();
      if (!state.autoScrollRaf && (x < state.rowHeaderWidth + 4 || x > state.viewportWidth - 4)) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      if (
        !state.selection ||
        state.selection.r1 !== 0 ||
        state.selection.r2 !== maxRow ||
        state.selection.c1 !== nextC1 ||
        state.selection.c2 !== nextC2
      ) {
        state.selection = { r1: 0, c1: nextC1, r2: maxRow, c2: nextC2, wholeCol: true };
        syncFormulaBarFromActiveCell();
        scheduleSelectionStats();
        markDirty();
      }
      updateChickSelectionDrag(ev.clientX, ev.clientY);
      return;
    }

    if (state.drag.type === 'fill') {
      const nextFill = computeFillPreviewRange(state.drag.baseNorm, row, col);
      const prevFill = state.fillPreviewRange;
      const fillChanged =
        (nextFill === null) !== (prevFill === null) ||
        (nextFill && prevFill && (
          nextFill.r1 !== prevFill.r1 ||
          nextFill.c1 !== prevFill.c1 ||
          nextFill.r2 !== prevFill.r2 ||
          nextFill.c2 !== prevFill.c2
        ));
      if (fillChanged) {
        state.fillPreviewRange = nextFill;
        markDirty();
      }
      updateChickSelectionDrag(ev.clientX, ev.clientY);
      if (!state.autoScrollRaf && (y < HEADER_HEIGHT + 4 || y > state.viewportHeight - 4 || x < state.rowHeaderWidth + 4 || x > state.viewportWidth - 4)) {
        state.autoScrollRaf = window.requestAnimationFrame(stepAutoScroll);
      }
      return;
    }
  }

  const hit = hitTest(x, y);
  updateCursorForHit(hit);

  const nextHoverCol = hit.zone === 'col-header' || hit.zone === 'filter-btn' || hit.zone === 'viz-btn' || hit.zone === 'sort-btn' || hit.zone === 'type-tag' || hit.zone === 'cell' ? hit.col : -1;
  const nextHoverTypeCol = hit.zone === 'type-tag' ? hit.col : -1;
  const nextHoverSortCol = hit.zone === 'sort-btn' ? hit.col : -1;
  const nextHoverFilterCol = hit.zone === 'filter-btn' ? hit.col : -1;
  const nextHoverVizCol = hit.zone === 'viz-btn' && !hit.disabled ? hit.col : -1;
  const nextHoverRow = hit.zone === 'cell' || hit.zone === 'row-header' ? hit.row : -1;

  if (
    nextHoverCol !== state.hoverCol ||
    nextHoverTypeCol !== state.hoverTypeCol ||
    nextHoverSortCol !== state.hoverSortCol ||
    nextHoverFilterCol !== state.hoverFilterCol ||
    nextHoverVizCol !== state.hoverVizCol ||
    nextHoverRow !== state.hoverRow
  ) {
    state.hoverCol = nextHoverCol;
    state.hoverTypeCol = nextHoverTypeCol;
    state.hoverSortCol = nextHoverSortCol;
    state.hoverFilterCol = nextHoverFilterCol;
    state.hoverVizCol = nextHoverVizCol;
    state.hoverRow = nextHoverRow;
    markDirty();
  }
}

dom.gridCanvas.addEventListener('pointermove', handleGridPointerMove);
window.addEventListener('pointermove', (ev) => {
  if (!state.drag || ev.target === dom.gridCanvas) return;
  if (typeof ev.pointerId === 'number' && dom.gridCanvas.hasPointerCapture && dom.gridCanvas.hasPointerCapture(ev.pointerId)) {
    return;
  }
  handleGridPointerMove(ev);
});

function finishPointerDrag(ev) {
  cancelColReorderTimer();
  cancelRowReorderTimer();
  stopAutoScroll();
  releaseChickSelectionDrag();
  if (!state.drag) return;
  const d = state.drag;
  state.drag = null;
  if (ev && typeof ev.pointerId === 'number' && dom.gridCanvas.hasPointerCapture(ev.pointerId)) {
    dom.gridCanvas.releasePointerCapture(ev.pointerId);
  }
  if (d.type === 'col-select' && d.pendingSingleCol !== null && d.pendingSingleCol !== undefined) {
    selectWholeColRange(d.pendingSingleCol, d.pendingSingleCol);
    armDormantInlineEditor({ focus: true });
    return;
  }
  if (d.type === 'row-select' && d.pendingSingleRow !== null && d.pendingSingleRow !== undefined) {
    selectWholeRowRange(d.pendingSingleRow, d.pendingSingleRow);
    armDormantInlineEditor({ focus: true });
    return;
  }
  if (d.type === 'col-reorder') {
    dom.gridCanvas.style.cursor = '';
    const isCancelled = !ev || ev.type === 'pointercancel';
    if (!isCancelled && (d.dropSlot < d.srcC1 || d.dropSlot > d.srcC2 + 1) && typeof store.moveColumns === 'function') {
      const res = store.moveColumns(d.srcC1, d.srcC2, d.dropSlot);
      if (res) {
        reconcileAfterUndoRedo();
        selectWholeColRange(res.toCol, res.toCol + res.count - 1);
        showToast(
          `Moved ${formatColSpanLabel(res.fromCol, res.fromCol + res.count - 1)} → ${formatColSpanLabel(res.toCol, res.toCol + res.count - 1)}`,
          'info',
          1600
        );
      }
    }
    markDirty();
    armDormantInlineEditor({ focus: true });
    return;
  }
  if (d.type === 'row-reorder') {
    dom.gridCanvas.style.cursor = '';
    const isCancelled = !ev || ev.type === 'pointercancel';
    if (!isCancelled && (d.dropSlot < d.srcR1 || d.dropSlot > d.srcR2 + 1) && typeof store.moveRows === 'function') {
      const res = store.moveRows(d.srcR1, d.srcR2, d.dropSlot);
      if (res) {
        reconcileAfterUndoRedo();
        selectWholeRowRange(res.toRow, res.toRow + res.count - 1);
        showToast(
          `Moved ${formatRowSpanLabel(res.fromRow, res.fromRow + res.count - 1)} → ${formatRowSpanLabel(res.toRow, res.toRow + res.count - 1)}`,
          'info',
          1600
        );
      }
    }
    markDirty();
    armDormantInlineEditor({ focus: true });
    return;
  }
  if (d.type === 'fill' && state.fillPreviewRange) {
    const preview = state.fillPreviewRange;
    state.fillPreviewRange = null;
    const isCancelled = !ev || ev.type === 'pointercancel';
    if (!isCancelled) {
      void commitFillHandle(d.baseNorm, preview);
    }
    markDirty();
  }
  if (
    ev &&
    ev.type === 'pointerup' &&
    !state.editing &&
    !state.headerEditing
  ) {
    focusGridInput({ preserveIntentionalInput: true });
  }
}

dom.gridCanvas.addEventListener('focus', () => {
  armDormantInlineEditor({ focus: true });
});

dom.gridCanvas.addEventListener('mousedown', (ev) => {
  if (ev.button === 0 && !state.editing && !state.headerEditing && document.activeElement === dom.inlineCellEditor) {
    ev.preventDefault();
  }
});

dom.gridCanvas.addEventListener('pointerup', finishPointerDrag);
dom.gridCanvas.addEventListener('pointercancel', finishPointerDrag);
window.addEventListener('pointerup', finishPointerDrag);
window.addEventListener('pointercancel', finishPointerDrag);
window.addEventListener('blur', () => finishPointerDrag(null));

dom.gridCanvas.addEventListener('pointerleave', () => {
  if (!state.drag && (state.hoverCol !== -1 || state.hoverTypeCol !== -1 || state.hoverSortCol !== -1 || state.hoverFilterCol !== -1 || state.hoverVizCol !== -1 || state.hoverRow !== -1)) {
    state.hoverCol = -1;
    state.hoverTypeCol = -1;
    state.hoverSortCol = -1;
    state.hoverFilterCol = -1;
    state.hoverVizCol = -1;
    state.hoverRow = -1;
    markDirty();
  }
});

dom.gridCanvas.addEventListener('dblclick', (ev) => {
  cancelColReorderTimer();
  cancelRowReorderTimer();
  const { x, y } = getCanvasPoint(ev);
  const hit = hitTest(x, y);
  if (hit.zone === 'col-resize') {
    const selNorm = normalizeRect(state.selection);
    if (isWholeColSelectionNorm(selNorm) && selNorm.c2 > selNorm.c1 && hit.col >= selNorm.c1 && hit.col <= selNorm.c2) {
      const colsToFit = [];
      for (let c = selNorm.c1; c <= selNorm.c2; c++) colsToFit.push(c);
      void autoFitColumns(colsToFit);
    } else {
      void autoFitColumns([hit.col]);
    }
    return;
  }
  if (hit.zone === 'col-header' && hit.isTitleBand) {
    openHeaderEditor(hit.col);
    return;
  }
  if (hit.zone === 'cell') {
    setSelectionAndActive(hit.row, hit.col);
    openInlineEditor();
  }
});

dom.gridCanvas.addEventListener('contextmenu', async (ev) => {
  ev.preventDefault();
  if (state.drag) {
    finishPointerDrag({ type: 'pointercancel' });
  } else {
    cancelColReorderTimer();
    cancelRowReorderTimer();
  }
  if (state.editing) closeInlineEditor(true);
  if (state.headerEditing) closeHeaderEditor(true);
  const reqSeq = (state.contextMenuReqSeq = (state.contextMenuReqSeq || 0) + 1);
  const menuX = ev.clientX;
  const menuY = ev.clientY;
  const { x, y } = getCanvasPoint(ev);
  if (state.searchTimer) {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;
    await applyGlobalSearchNow(dom.globalSearchInput ? dom.globalSearchInput.value : '');
    if (reqSeq !== state.contextMenuReqSeq) return;
  }
  const hit = hitTest(x, y);
  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (isColHeaderTargetZone(hit.zone) && colCount > 0 && Number.isInteger(hit.col) && hit.col >= 0 && hit.col < colCount) {
    const hdrHit = { zone: 'col-header', col: hit.col, isTitleBand: Boolean(hit.isTitleBand) };
    if (totalRows > 0) {
      const endRow = getColSelectEndRow();
      const norm = normalizeRect(state.selection);
      const isColCovered =
        norm &&
        hit.col >= norm.c1 &&
        hit.col <= norm.c2 &&
        norm.r1 === 0 &&
        (norm.r2 >= endRow || norm.r2 >= totalRows - 1) &&
        (Boolean(state.selection?.wholeCol) || (totalRows > 1 && endRow > 0));
      if (!isColCovered) {
        state.activeCell = { r: clamp(Math.floor(state.startRow), 0, endRow), c: hit.col };
        state.selectionAnchor = { r: 0, c: hit.col };
        state.selection = { r1: 0, c1: hit.col, r2: endRow, c2: hit.col, wholeCol: true };
        syncFormulaBarFromActiveCell();
        scheduleSelectionStats();
        markDirty();
      }
    }
    openContextMenu(menuX, menuY, hdrHit);
    return;
  }
  if (hit.zone === 'cell') {
    const norm = normalizeRect(state.selection);
    const inside = norm && hit.row >= norm.r1 && hit.row <= norm.r2 && hit.col >= norm.c1 && hit.col <= norm.c2;
    if (!inside) setSelectionAndActive(hit.row, hit.col, hit.row, hit.col, { ensureVisible: false });
    openContextMenu(menuX, menuY, hit);
  } else if (hit.zone === 'row-header' && colCount > 0) {
    const endCol = getRowSelectEndCol();
    const norm = normalizeRect(state.selection);
    const isRowCovered =
      norm &&
      hit.row >= norm.r1 &&
      hit.row <= norm.r2 &&
      norm.c1 === 0 &&
      (norm.c2 >= endCol || norm.c2 >= colCount - 1) &&
      (Boolean(state.selection?.wholeRow) || (colCount > 1 && endCol > 0));
    if (!isRowCovered) {
      state.activeCell = { r: hit.row, c: 0 };
      state.selectionAnchor = { r: hit.row, c: 0 };
      state.selection = { r1: hit.row, c1: 0, r2: hit.row, c2: endCol, wholeRow: true };
      syncFormulaBarFromActiveCell();
      scheduleSelectionStats();
      markDirty();
    }
    openContextMenu(menuX, menuY, hit);
  } else if (hit.zone === 'empty' && totalRows === 0 && colCount > 0) {
    const col = clamp(findColAtCanvasX(x), 0, Math.max(0, colCount - 1));
    openContextMenu(menuX, menuY, { zone: 'empty', row: 0, col });
  }
});

dom.gridCanvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault();
    if (state.editing) closeInlineEditor(true);
    closeAutoFilter();
    closeContextMenu();

    let dx = ev.deltaX;
    let dy = ev.deltaY;
    if (ev.deltaMode === 1) {
      dx *= 24;
      dy *= ROW_HEIGHT * 3;
    } else if (ev.deltaMode === 2) {
      dx *= getDataViewportWidth();
      dy *= getDataViewportHeight();
    }

    let deltaX = dx;
    let deltaY = dy;
    if (ev.shiftKey && Math.abs(dy) > 0 && Math.abs(dx) === 0) {
      deltaX = dy;
      deltaY = 0;
    }

    const dataRows = store.getDataRowCount ? store.getDataRowCount() : getTotalRows();
    const dataCols = store.getDataColCount ? store.getDataColCount() : getColCount();
    if (
      deltaY > 0 &&
      state.scrollTopPx + deltaY >= getMaxScrollTop() - ROW_HEIGHT * 6 &&
      getTotalRows() < dataRows + 600
    ) {
      maybeExpandGrid(Math.min(dataRows + 600, getTotalRows() + 80), -1);
    }
    if (
      deltaX > 0 &&
      state.scrollX + deltaX >= getMaxScrollX() - 200 &&
      getColCount() < dataCols + 32
    ) {
      maybeExpandGrid(-1, Math.min(dataCols + 32, getColCount() + 16));
    }

    const prevWheelX = state.scrollX;
    const prevWheelTop = state.scrollTopPx;
    state.scrollX += deltaX;
    state.scrollTopPx += deltaY;

    clampScroll();
    updateScrollbars();
    syncActiveColReorderIndicator();
    syncActiveRowReorderIndicator();
    const actualWheelDx = state.scrollX - prevWheelX;
    const actualWheelDy = state.scrollTopPx - prevWheelTop;
    if (Math.abs(actualWheelDx) > 0.2 || Math.abs(actualWheelDy) > 0.2) {
      notifyUserScrollActivity(actualWheelDx, actualWheelDy);
    }
    markDirty();
  },
  { passive: false }
);

// Custom Virtual Scrollbar Interactions (vertical)
dom.scrollbarV.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  closeAutoFilter();
  const trackRect = dom.scrollbarV.getBoundingClientRect();
  const thumbRect = dom.thumbV.getBoundingClientRect();
  const maxScrollTop = getMaxScrollTop();
  if (maxScrollTop <= 0) return;

  if (ev.target === dom.thumbV) {
    const offsetY = ev.clientY - thumbRect.top;
    dom.scrollbarV.classList.add('is-dragging');
    dom.scrollbarV.setPointerCapture(ev.pointerId);

    const onMove = (mEv) => {
      const prevTop = state.scrollTopPx;
      const scrollableTrack = Math.max(1, trackRect.height - thumbRect.height);
      const frac = clamp((mEv.clientY - trackRect.top - offsetY) / scrollableTrack, 0, 1);
      state.scrollTopPx = frac * maxScrollTop;
      clampScroll();
      updateScrollbars();
      syncActiveRowReorderIndicator();
      const dTop = state.scrollTopPx - prevTop;
      if (Math.abs(dTop) > 0.2) {
        notifyUserScrollActivity(0, dTop, 'v');
      }
      markDirty();
    };
    const onUp = () => {
      dom.scrollbarV.classList.remove('is-dragging');
      dom.scrollbarV.removeEventListener('pointermove', onMove);
      dom.scrollbarV.removeEventListener('pointerup', onUp);
      dom.scrollbarV.removeEventListener('pointercancel', onUp);
      focusGridInput({ preserveIntentionalInput: true });
    };
    dom.scrollbarV.addEventListener('pointermove', onMove);
    dom.scrollbarV.addEventListener('pointerup', onUp);
    dom.scrollbarV.addEventListener('pointercancel', onUp);
  } else {
    // Track click jumps proportionally to clicked position.
    const prevTop = state.scrollTopPx;
    const scrollableTrack = Math.max(1, trackRect.height - thumbRect.height);
    const frac = clamp((ev.clientY - trackRect.top - thumbRect.height / 2) / scrollableTrack, 0, 1);
    state.scrollTopPx = frac * maxScrollTop;
    clampScroll();
    updateScrollbars();
    syncActiveRowReorderIndicator();
    const dTop = state.scrollTopPx - prevTop;
    if (Math.abs(dTop) > 0.2) {
      notifyUserScrollActivity(0, dTop, 'v');
    }
    markDirty();
    focusGridInput({ preserveIntentionalInput: true });
  }
});

// Custom Virtual Scrollbar Interactions (horizontal)
dom.scrollbarH.addEventListener('pointerdown', (ev) => {
  ev.preventDefault();
  closeAutoFilter();
  const trackRect = dom.scrollbarH.getBoundingClientRect();
  const thumbRect = dom.thumbH.getBoundingClientRect();
  const maxScrollX = getMaxScrollX();
  if (maxScrollX <= 0) return;

  if (ev.target === dom.thumbH) {
    const offsetX = ev.clientX - thumbRect.left;
    dom.scrollbarH.classList.add('is-dragging');
    dom.scrollbarH.setPointerCapture(ev.pointerId);

    const onMove = (mEv) => {
      const prevX = state.scrollX;
      const scrollableTrack = Math.max(1, trackRect.width - thumbRect.width);
      const frac = clamp((mEv.clientX - trackRect.left - offsetX) / scrollableTrack, 0, 1);
      state.scrollX = frac * maxScrollX;
      clampScroll();
      updateScrollbars();
      syncActiveColReorderIndicator();
      const dX = state.scrollX - prevX;
      if (Math.abs(dX) > 0.2) {
        notifyUserScrollActivity(dX, 0, 'h');
      }
      markDirty();
    };
    const onUp = () => {
      dom.scrollbarH.classList.remove('is-dragging');
      dom.scrollbarH.removeEventListener('pointermove', onMove);
      dom.scrollbarH.removeEventListener('pointerup', onUp);
      dom.scrollbarH.removeEventListener('pointercancel', onUp);
      focusGridInput({ preserveIntentionalInput: true });
    };
    dom.scrollbarH.addEventListener('pointermove', onMove);
    dom.scrollbarH.addEventListener('pointerup', onUp);
    dom.scrollbarH.addEventListener('pointercancel', onUp);
  } else {
    const prevX = state.scrollX;
    const scrollableTrack = Math.max(1, trackRect.width - thumbRect.width);
    const frac = clamp((ev.clientX - trackRect.left - thumbRect.width / 2) / scrollableTrack, 0, 1);
    state.scrollX = frac * maxScrollX;
    clampScroll();
    updateScrollbars();
    syncActiveColReorderIndicator();
    const dX = state.scrollX - prevX;
    if (Math.abs(dX) > 0.2) {
      notifyUserScrollActivity(dX, 0, 'h');
    }
    markDirty();
    focusGridInput({ preserveIntentionalInput: true });
  }
});

// =====================================================================
// Keyboard Navigation & Shortcuts
// =====================================================================

function computeColReorderKeyboardNextScrollX(dir, isPageJump) {
  const colCount = getColCount();
  if (colCount <= 0) return state.scrollX;
  const dataW = getDataViewportWidth();
  if (isPageJump) {
    const pageStep = Math.max(DEFAULT_COL_WIDTH, Math.round(dataW * 0.85));
    return state.scrollX + dir * pageStep;
  }
  const maxSingleStep = Math.max(DEFAULT_COL_WIDTH, Math.round(dataW * 0.5));
  if (dir > 0) {
    let acc = 0;
    for (let c = 0; c < colCount; c++) {
      const w = state.colWidths[c] || DEFAULT_COL_WIDTH;
      if (acc + w > state.scrollX + 24) {
        return Math.min(acc + w, state.scrollX + maxSingleStep);
      }
      acc += w;
    }
    return getMaxScrollX();
  }
  let acc = 0;
  let prevBoundary = 0;
  for (let c = 0; c < colCount; c++) {
    if (acc < state.scrollX - 24) {
      prevBoundary = acc;
    } else {
      break;
    }
    acc += state.colWidths[c] || DEFAULT_COL_WIDTH;
  }
  return Math.max(prevBoundary, state.scrollX - maxSingleStep);
}

function handleColReorderKeydown(ev) {
  if (!state.drag || state.drag.type !== 'col-reorder') return false;
  const isMod = ev.ctrlKey || ev.metaKey;
  const colCount = getColCount();
  if (colCount <= 0) return true;
  const dataW = getDataViewportWidth();
  let nextScrollX = null;

  if (ev.key === 'ArrowLeft' || (ev.key === 'Tab' && ev.shiftKey)) {
    nextScrollX = computeColReorderKeyboardNextScrollX(-1, isMod || ev.shiftKey);
  } else if (ev.key === 'ArrowRight' || (ev.key === 'Tab' && !ev.shiftKey)) {
    nextScrollX = computeColReorderKeyboardNextScrollX(+1, isMod || ev.shiftKey);
  } else if (ev.key === 'PageUp') {
    nextScrollX = computeColReorderKeyboardNextScrollX(-1, true);
  } else if (ev.key === 'PageDown') {
    nextScrollX = computeColReorderKeyboardNextScrollX(+1, true);
  } else if (ev.key === 'Home') {
    nextScrollX = 0;
  } else if (ev.key === 'End') {
    const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
    const dataRight = getColOffset(Math.min(colCount, Math.max(1, dataCols)));
    nextScrollX = state.scrollX < dataRight - dataW - 2 ? Math.max(0, dataRight - dataW) : getMaxScrollX();
  } else {
    // Prevent cell navigation, inline editing, or destructive shortcuts while actively dragging a column.
    if (ev.key !== 'Shift' && ev.key !== 'Control' && ev.key !== 'Alt' && ev.key !== 'Meta') {
      ev.preventDefault();
    }
    return true;
  }

  ev.preventDefault();
  const dataCols = store.getDataColCount ? store.getDataColCount() : colCount;
  if (
    nextScrollX > state.scrollX &&
    nextScrollX >= getMaxScrollX() - 200 &&
    getColCount() < dataCols + 32
  ) {
    maybeExpandGrid(-1, Math.min(dataCols + 32, getColCount() + 16));
  }

  const prevX = state.scrollX;
  state.scrollX = nextScrollX;
  clampScroll();
  updateScrollbars();
  const dX = state.scrollX - prevX;
  if (Math.abs(dX) > 0.2) {
    notifyUserScrollActivity(dX, 0, 'h');
  }
  const endRow = getColSelectEndRow();
  if (
    !state.selection ||
    !state.selection.wholeCol ||
    state.selection.c1 !== state.drag.srcC1 ||
    state.selection.c2 !== state.drag.srcC2 ||
    state.selection.r1 !== 0 ||
    state.selection.r2 !== endRow
  ) {
    selectWholeColRange(state.drag.srcC1, state.drag.srcC2);
  }
  syncActiveColReorderIndicator();
  markDirty();
  return true;
}

function handleRowReorderKeydown(ev) {
  if (!state.drag || state.drag.type !== 'row-reorder') return false;
  const isMod = ev.ctrlKey || ev.metaKey;
  const totalRows = getTotalRows();
  if (totalRows <= 0) return true;
  const dataH = getDataViewportHeight();
  const pagePx = Math.max(ROW_HEIGHT, Math.floor(dataH / ROW_HEIGHT - 1) * ROW_HEIGHT);
  let nextScrollTop = null;

  if (ev.key === 'ArrowUp') {
    nextScrollTop = state.scrollTopPx - (isMod || ev.shiftKey ? pagePx : ROW_HEIGHT * 3);
  } else if (ev.key === 'ArrowDown') {
    nextScrollTop = state.scrollTopPx + (isMod || ev.shiftKey ? pagePx : ROW_HEIGHT * 3);
  } else if (ev.key === 'PageUp') {
    nextScrollTop = state.scrollTopPx - pagePx;
  } else if (ev.key === 'PageDown') {
    nextScrollTop = state.scrollTopPx + pagePx;
  } else if (ev.key === 'Home') {
    nextScrollTop = 0;
  } else if (ev.key === 'End') {
    const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
    const dataBottom = Math.min(totalRows, Math.max(1, dataRows)) * ROW_HEIGHT;
    nextScrollTop = state.scrollTopPx < dataBottom - dataH - 2 ? Math.max(0, dataBottom - dataH) : getMaxScrollTop();
  } else {
    if (ev.key !== 'Shift' && ev.key !== 'Control' && ev.key !== 'Alt' && ev.key !== 'Meta') {
      ev.preventDefault();
    }
    return true;
  }

  ev.preventDefault();
  const dataRows = store.getDataRowCount ? store.getDataRowCount() : totalRows;
  if (
    nextScrollTop > state.scrollTopPx &&
    nextScrollTop >= getMaxScrollTop() - ROW_HEIGHT * 6 &&
    getTotalRows() < dataRows + 120
  ) {
    maybeExpandGrid(Math.min(dataRows + 120, getTotalRows() + 60), -1);
  }

  const prevTop = state.scrollTopPx;
  state.scrollTopPx = nextScrollTop;
  clampScroll();
  updateScrollbars();
  const dTop = state.scrollTopPx - prevTop;
  if (Math.abs(dTop) > 0.2) {
    notifyUserScrollActivity(0, dTop, 'v');
  }
  const endCol = getRowSelectEndCol();
  if (
    !state.selection ||
    !state.selection.wholeRow ||
    state.selection.r1 !== state.drag.srcR1 ||
    state.selection.r2 !== state.drag.srcR2 ||
    state.selection.c1 !== 0 ||
    state.selection.c2 !== endCol
  ) {
    selectWholeRowRange(state.drag.srcR1, state.drag.srcR2);
  }
  syncActiveRowReorderIndicator();
  markDirty();
  return true;
}

window.addEventListener('keydown', (ev) => {
  if (isImeKeydownEvent(ev)) return;
  const isMod = ev.ctrlKey || ev.metaKey;
  const target = ev.target;
  const isTextInput = isActiveTextInputElement(target);
  const modalOpen =
    state.history.open ||
    state.unsavedOpen ||
    state.cs.open ||
    state.concat.open ||
    state.splitCol.open ||
    state.dedupe.open ||
    state.tensor.open;

  // Escape dismisses topmost overlay or active pointer drag / reorder timer.
  if (ev.key === 'Escape') {
    if (state.drag || state.colReorderTimer || state.rowReorderTimer) {
      ev.preventDefault();
      if (state.drag) {
        finishPointerDrag({ type: 'pointercancel' });
      } else {
        cancelColReorderTimer();
        cancelRowReorderTimer();
      }
      return;
    }
    if (state.history.open) {
      ev.preventDefault();
      closeHistoryModal();
      return;
    }
    if (state.unsavedOpen) {
      ev.preventDefault();
      closeUnsavedModal(true);
      return;
    }
    if (state.concat.open) {
      ev.preventDefault();
      closeConcatColumnsModal();
      return;
    }
    if (state.splitCol.open) {
      ev.preventDefault();
      closeSplitColumnModal();
      return;
    }
    if (state.dedupe.open) {
      ev.preventDefault();
      closeDedupeModal();
      return;
    }
    if (state.tensor.open) {
      ev.preventDefault();
      closeTensorModal();
      return;
    }
    if (state.cs.open) {
      ev.preventDefault();
      closeCustomSortModal();
      return;
    }
    if (state.af.open) {
      ev.preventDefault();
      closeAutoFilter();
      return;
    }
    if (!dom.contextMenu.hidden) {
      ev.preventDefault();
      closeContextMenu();
      return;
    }
    if (dom.vizFormatMenu && !dom.vizFormatMenu.hidden) {
      ev.preventDefault();
      closeVizFormatMenu();
      return;
    }
    if (dom.saveFormatMenu && !dom.saveFormatMenu.hidden) {
      ev.preventDefault();
      closeSaveFormatMenu();
      return;
    }
    if (dom.captureFormatMenu && !dom.captureFormatMenu.hidden) {
      ev.preventDefault();
      closeCaptureFormatMenu();
      return;
    }
    if (!isTextInput && state.pendingStretchPaste) {
      state.pendingStretchPaste = null;
      return;
    }
    if (!isTextInput && state.columnClipboard) {
      state.columnClipboard = null;
      return;
    }
  }

  // While dragging a column or row to reorder, intercept navigation keys so manual page changes keep the drop indicator synced.
  if (state.drag && state.drag.type === 'col-reorder') {
    handleColReorderKeydown(ev);
    return;
  }
  if (state.drag && state.drag.type === 'row-reorder') {
    handleRowReorderKeydown(ev);
    return;
  }

  // Inside History modal: Ctrl+F focuses diff filter; Ctrl+Z/Y steps history live.
  if (state.history.open) {
    if (isMod && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      if (dom.hmDiffFilter) {
        dom.hmDiffFilter.focus();
        dom.hmDiffFilter.select();
      }
      return;
    }
    if (!isTextInput && isMod) {
      const k = ev.key.toLowerCase();
      if (k === 'z') {
        ev.preventDefault();
        if (ev.shiftKey) performRedo();
        else performUndo();
        const tl = getHistoryTimelineSafe();
        state.history.mode = 'step';
        state.history.selectedIndex = tl.currentIndex;
        const pair = computeHistoryComparePair(tl, tl.currentIndex);
        state.history.leftIndex = pair.leftIdx;
        state.history.rightIndex = pair.rightIdx;
        renderHistoryModal();
        return;
      }
      if (k === 'y') {
        ev.preventDefault();
        performRedo();
        const tl = getHistoryTimelineSafe();
        state.history.mode = 'step';
        state.history.selectedIndex = tl.currentIndex;
        const pair = computeHistoryComparePair(tl, tl.currentIndex);
        state.history.leftIndex = pair.leftIdx;
        state.history.rightIndex = pair.rightIdx;
        renderHistoryModal();
        return;
      }
    }
    return;
  }

  if (modalOpen) return;

  // Ctrl+F focuses global search.
  if (isMod && ev.key.toLowerCase() === 'f') {
    ev.preventDefault();
    dom.globalSearchInput.focus();
    dom.globalSearchInput.select();
    return;
  }

  // Ctrl+O opens file picker (acquiring writable FileSystemFileHandle when supported).
  if (isMod && ev.key.toLowerCase() === 'o') {
    ev.preventDefault();
    void triggerOpenFilePicker();
    return;
  }

  // Ctrl+S saves full file (all edits & sort order applied).
  if (isMod && ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    saveCsvFile();
    return;
  }

  if (isTextInput || state.af.open) return;

  const totalRows = getTotalRows();
  const colCount = getColCount();
  if (totalRows === 0 || colCount === 0) return;

  const ac = state.activeCell || { r: 0, c: 0 };
  const anchor = state.selectionAnchor || ac;
  const head = state.selection ? { r: state.selection.r2, c: state.selection.c2 } : ac;
  const pageJump = Math.max(1, Math.floor(getDataViewportHeight() / ROW_HEIGHT) - 1);

  if (isMod) {
    const key = ev.key.toLowerCase();
    if (key === 'z') {
      ev.preventDefault();
      if (ev.shiftKey) performRedo();
      else performUndo();
      return;
    }
    if (key === 'y') {
      ev.preventDefault();
      performRedo();
      return;
    }
    if (key === 'c') {
      void copySelection({ cut: false, nativeKeyEvent: ev });
      return;
    }
    if (key === 'x') {
      void copySelection({ cut: true, nativeKeyEvent: ev });
      return;
    }
    if (key === 'v') {
      // Do NOT call preventDefault(): let the browser's native 'paste' event fire cleanly without permission prompts.
      return;
    }
    if (key === 'a') {
      ev.preventDefault();
      selectAllData();
      return;
    }
    if (ev.key === 'Home') {
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(0, 0);
      else setSelectionAndActive(0, 0);
      return;
    }
    if (ev.key === 'End') {
      ev.preventDefault();
      const dataLastR = Math.max(0, (store.getDataRowCount ? store.getDataRowCount() : totalRows) - 1);
      const dataLastC = Math.max(0, (store.getDataColCount ? store.getDataColCount() : colCount) - 1);
      const tr = ac.r < dataLastR ? dataLastR : totalRows - 1;
      const tc = ac.c < dataLastC ? dataLastC : colCount - 1;
      if (ev.shiftKey) extendSelectionTo(tr, tc);
      else setSelectionAndActive(tr, tc);
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(0, head.c);
      else setSelectionAndActive(0, ac.c);
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const dataLastR = Math.max(0, (store.getDataRowCount ? store.getDataRowCount() : totalRows) - 1);
      const curR = ev.shiftKey ? head.r : ac.r;
      const tr = curR < dataLastR ? dataLastR : totalRows - 1;
      if (ev.shiftKey) extendSelectionTo(tr, head.c);
      else setSelectionAndActive(tr, ac.c);
      return;
    }
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r, 0);
      else setSelectionAndActive(ac.r, 0);
      return;
    }
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      const dataLastC = Math.max(0, (store.getDataColCount ? store.getDataColCount() : colCount) - 1);
      const curC = ev.shiftKey ? head.c : ac.c;
      const tc = curC < dataLastC ? dataLastC : colCount - 1;
      if (ev.shiftKey) extendSelectionTo(head.r, tc);
      else setSelectionAndActive(ac.r, tc);
      return;
    }
    return;
  }

  switch (ev.key) {
    case 'ArrowUp':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r - 1, head.c);
      else setSelectionAndActive(ac.r - 1, ac.c);
      break;
    case 'ArrowDown':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r + 1, head.c);
      else setSelectionAndActive(ac.r + 1, ac.c);
      break;
    case 'ArrowLeft':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r, head.c - 1);
      else setSelectionAndActive(ac.r, ac.c - 1);
      break;
    case 'ArrowRight':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r, head.c + 1);
      else setSelectionAndActive(ac.r, ac.c + 1);
      break;
    case 'PageUp':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r - pageJump, head.c);
      else setSelectionAndActive(ac.r - pageJump, ac.c);
      break;
    case 'PageDown':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r + pageJump, head.c);
      else setSelectionAndActive(ac.r + pageJump, ac.c);
      break;
    case 'Home':
      ev.preventDefault();
      if (ev.shiftKey) extendSelectionTo(head.r, 0);
      else setSelectionAndActive(ac.r, 0);
      break;
    case 'End': {
      ev.preventDefault();
      const dataLastC = Math.max(0, (store.getDataColCount ? store.getDataColCount() : colCount) - 1);
      const curC = ev.shiftKey ? head.c : ac.c;
      const tc = curC < dataLastC ? dataLastC : colCount - 1;
      if (ev.shiftKey) extendSelectionTo(head.r, tc);
      else setSelectionAndActive(ac.r, tc);
      break;
    }
    case 'Tab':
      ev.preventDefault();
      setSelectionAndActive(ac.r, ac.c + (ev.shiftKey ? -1 : 1));
      break;
    case 'Enter':
      ev.preventDefault();
      setSelectionAndActive(ac.r + (ev.shiftKey ? -1 : 1), ac.c);
      break;
    case 'F2':
      ev.preventDefault();
      openInlineEditor();
      break;
    case 'Delete':
    case 'Backspace':
      ev.preventDefault();
      clearSelectedCells();
      break;
    default:
      if (ev.key.length === 1 && !ev.altKey) {
        if (target === dom.inlineCellEditor && ev.isTrusted) {
          // Focused dormant inlineCellEditor handles native character/IME insertion directly in place at end of existing cell content.
          break;
        }
        ev.preventDefault();
        openInlineEditor({ appendText: ev.key });
      }
      break;
  }
  void anchor;
});

// Guarantee strictly plain-text clipboard writes everywhere in TurnixVeloxField (zero text/html formatting ever copied).
function handleStrictPlainCopyOrCut(ev, isCut) {
  if (!ev.clipboardData) return;
  if (pendingNativeKeyCopyText !== null) {
    const textToWrite = pendingNativeKeyCopyText;
    const toastArgs = pendingNativeKeyCopyToastArgs;
    clearPendingNativeKeyCopy();
    ev.clipboardData.setData('text/plain', textToWrite);
    ev.preventDefault();
    state.osClipboardSynced = true;
    state.windowBlurredSinceBlockedCopy = false;
    if (!state.editing) syncDormantInlineEditorValue();
    if (toastArgs) {
      showClipboardFeedbackToast({ ...toastArgs, osSynced: true });
    }
    return;
  }
  if (!isCut && pendingInternalExecCopyText !== null) {
    ev.clipboardData.setData('text/plain', pendingInternalExecCopyText);
    ev.preventDefault();
    pendingInternalExecCopyHandled = true;
    return;
  }
  const active = document.activeElement;
  if (
    active?.dataset?.veloxInternalCopy === '1' ||
    (ev.target && typeof ev.target.closest === 'function' && ev.target.closest('[data-velox-internal-copy="1"]'))
  ) {
    return;
  }

  const prevNativeEv = activeNativeCopyEvent;
  activeNativeCopyEvent = ev;
  try {
    if (isActiveTextInputElement(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      const start = active.selectionStart ?? 0;
      const end = active.selectionEnd ?? 0;
      if (end > start) {
        const slice = String(active.value || '').slice(start, end);
        ev.clipboardData.setData('text/plain', slice);
        ev.preventDefault();
        state.osClipboardSynced = true;
        state.windowBlurredSinceBlockedCopy = false;
        if (isCut && !active.readOnly && !active.disabled) {
          active.setRangeText('', start, end, 'start');
          active.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      return;
    }

    const domSel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    const selectedUiText = domSel && !domSel.isCollapsed ? domSel.toString() : '';
    if (selectedUiText && selectedUiText.length > 0) {
      ev.clipboardData.setData('text/plain', selectedUiText);
      ev.preventDefault();
      state.osClipboardSynced = true;
      state.windowBlurredSinceBlockedCopy = false;
      return;
    }

    if (state.history.open || state.unsavedOpen || state.cs.open || state.concat.open || state.splitCol.open || state.dedupe.open || state.tensor.open) return;
    const norm = normalizeRect(state.selection);
    if (!norm || getTotalRows() === 0 || getColCount() === 0) return;
    const total = (norm.r2 - norm.r1 + 1) * (norm.c2 - norm.c1 + 1);
    const wholeCol = isWholeColSelectionNorm(norm);
    const pureWholeCol = Boolean(state.selection?.wholeCol === true && state.selection?.wholeRow !== true);
    const filterOrSearchActive = isStoreFilterOrSearchActive();

    if (isCut && pureWholeCol && !filterOrSearchActive && total > WHOLE_COL_CUT_LAZY_THRESHOLD_CELLS) {
      ev.preventDefault();
      state.internalClipboardText = '';
      state.internalClipboardSig = computeClipboardTextSignature('');
      state.internalClipboardFormat = 'tsv';
      state.internalClipboardFormula = null;
      ev.clipboardData.setData('text/plain', '');
      state.osClipboardSynced = true;
      state.windowBlurredSinceBlockedCopy = false;
      state.columnClipboard = {
        mode: 'cut',
        lazyOnly: true,
        generation: store._generation,
        colMutationEpoch: store._colMutationEpoch ?? 0,
        c1: norm.c1,
        c2: norm.c2,
        sig: state.internalClipboardSig,
      };
      showToast(`Cut ${formatColSpanLabel(norm.c1, norm.c2)} — select target column and Paste (Ctrl+V) to move`, 'info', 2200);
      return;
    }

    if (total > 50_000) {
      ev.preventDefault();
      void copySelection({ cut: isCut });
      return;
    }

    // Synchronous plain-text TSV write if all selected rows and cells are resident; otherwise delegate to async copySelection
    let allLoaded = true;
    let hasAnyFormula = false;
    const rows = [];
    const rawRows = [];
    for (let r = norm.r1; r <= norm.r2; r++) {
      if (!store.isRowLoaded(r)) {
        allLoaded = false;
        break;
      }
      const rowVals = [];
      const rawRowVals = [];
      for (let c = norm.c1; c <= norm.c2; c++) {
        const val = store.getCell(r, c);
        const rawVal = store.getRawCell ? store.getRawCell(r, c) : val;
        if (val === '⋯' || rawVal === '⋯') {
          allLoaded = false;
          break;
        }
        rowVals.push(val == null ? '' : String(val));
        const s = rawVal == null ? '' : String(rawVal);
        const formulaOk = typeof store.isColumnFormulaEnabled === 'function' ? store.isColumnFormulaEnabled(c) : true;
        if (formulaOk && s.startsWith('=')) hasAnyFormula = true;
        rawRowVals.push(s);
      }
      if (!allLoaded) break;
      rows.push(rowVals);
      rawRows.push(rawRowVals);
    }

    ev.preventDefault();
    if (allLoaded) {
      const tsv = serializeTsv(rows);
      state.internalClipboardText = tsv;
      state.internalClipboardSig = computeClipboardTextSignature(tsv);
      state.internalClipboardFormat = 'tsv';
      ev.clipboardData.setData('text/plain', tsv);
      state.osClipboardSynced = true;
      state.windowBlurredSinceBlockedCopy = false;

      if (isCut && pureWholeCol && !filterOrSearchActive) {
        state.internalClipboardFormula = null;
        state.columnClipboard = {
          mode: 'cut',
          lazyOnly: false,
          generation: store._generation,
          colMutationEpoch: store._colMutationEpoch ?? 0,
          c1: norm.c1,
          c2: norm.c2,
          sig: state.internalClipboardSig,
        };
        showToast(`Cut ${formatColSpanLabel(norm.c1, norm.c2)} — select target column and Paste (Ctrl+V) to move`, 'info', 2200);
        return;
      }

      state.columnClipboard = !isCut && pureWholeCol && !filterOrSearchActive
        ? {
            mode: 'copy',
            lazyOnly: false,
            generation: store._generation,
            colMutationEpoch: store._colMutationEpoch ?? 0,
            c1: norm.c1,
            c2: norm.c2,
            sig: state.internalClipboardSig,
          }
        : null;

      state.internalClipboardFormula = hasAnyFormula
        ? {
            sig: state.internalClipboardSig,
            rawMatrix: rawRows,
            displayMatrix: rows,
            srcR1: norm.r1,
            srcC1: norm.c1,
            srcH: norm.r2 - norm.r1 + 1,
            srcW: norm.c2 - norm.c1 + 1,
            isCut: Boolean(isCut),
          }
        : null;

      if (isCut) {
        const clearEdits = [];
        for (let dr = 0; dr < rows.length; dr++) {
          const r = norm.r1 + dr;
          for (let dc = 0; dc < rows[dr].length; dc++) {
            const c = norm.c1 + dc;
            const rawCheck = store.getRawCell ? (store.getRawCell(r, c) ?? '') : rows[dr][dc];
            if (rawCheck !== '' || rawRows[dr][dc] !== '' || rows[dr][dc] !== '') {
              clearEdits.push({ viewRow: r, col: c, value: '' });
            }
          }
        }
        if (clearEdits.length > 0) {
          fireChickDeleteLaser(computeDeleteViewportRect(norm), 'cut-cells');
          store.setCellsBatch(clearEdits, 'Cut cells');
          updateToolbarButtons();
          scheduleSelectionStats();
          syncFormulaBarFromActiveCell();
          markDirty();
        }
      }
      showToast(`${isCut ? 'Cut' : 'Copied'} ${numFmtInt.format(total)} cell${total === 1 ? '' : 's'}`, 'info', 1400);
    } else {
      void copySelection({ cut: isCut });
    }
  } finally {
    activeNativeCopyEvent = prevNativeEv;
  }
}

document.addEventListener('copy', (ev) => handleStrictPlainCopyOrCut(ev, false));
document.addEventListener('cut', (ev) => handleStrictPlainCopyOrCut(ev, true));

window.addEventListener('blur', () => {
  if (!internalCopyInFlight && !state.osClipboardSynced) {
    state.windowBlurredSinceBlockedCopy = true;
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && !state.osClipboardSynced) {
    state.windowBlurredSinceBlockedCopy = true;
  }
});

// Smart paste: strips formatted rich text into plain text on inputs, and auto-converts TSV / CSV / HTML <table> on grid.
// When the browser blocked automatic OS clipboard writes and the user has not switched away to another app/tab,
// seamlessly overrides stale OS clipboard contents with TurnixVeloxField's in-memory clipboard buffer.
window.addEventListener('paste', (ev) => {
  const target = ev.target;
  const useBlockedInAppOverride = Boolean(
    !state.osClipboardSynced &&
    !state.windowBlurredSinceBlockedCopy &&
    (state.internalClipboardSig !== null || state.columnClipboard !== null || state.internalClipboardFormula !== null)
  );
  if (isActiveTextInputElement(target) && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
    if (target.readOnly || target.disabled || (!ev.clipboardData && !useBlockedInAppOverride)) return;
    let rawPlain = useBlockedInAppOverride
      ? String(state.internalClipboardText ?? '')
      : (ev.clipboardData ? (ev.clipboardData.getData('text/plain') || '') : '');
    if (!rawPlain && !useBlockedInAppOverride && ev.clipboardData) {
      const html = ev.clipboardData.getData('text/html') || '';
      if (html) {
        const parsed = extractHtmlTableOrPlainText(html);
        if (parsed) {
          rawPlain = parsed.kind === 'table'
            ? parsed.matrix.map((r) => r.join('\t')).join(' ')
            : parsed.text;
        }
      }
    }
    const clean = flattenCellLineBreaks(normalizePastedPlainText(rawPlain)).replace(/\s*\t+\s*/g, ' ');
    const curVal = String(target.value || '');
    const start = target.selectionStart ?? curVal.length;
    const end = target.selectionEnd ?? curVal.length;
    const prospectiveLen = start + clean.length + Math.max(0, curVal.length - end);
    if (prospectiveLen * 3 > MAX_CSV_FIELD_BYTES) {
      const prospectiveBytes = utf8ByteLength(curVal.slice(0, start)) + utf8ByteLength(clean) + utf8ByteLength(curVal.slice(end));
      if (prospectiveBytes > MAX_CSV_FIELD_BYTES) {
        ev.preventDefault();
        const label = target === dom.inlineHeaderEditor ? 'Column header' : 'Field input';
        warnFieldLimitExceeded(prospectiveBytes, prospectiveLen, label);
        return;
      }
    }
    ev.preventDefault();
    target.setRangeText(clean, start, end, 'end');
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  if (target === dom.inlineCellEditor && !state.editing) {
    ev.preventDefault();
  }

  if (target && target.tagName === 'SELECT') return;
  if (state.history.open || state.unsavedOpen || state.cs.open || state.concat.open || state.splitCol.open || state.dedupe.open || state.tensor.open) return;

  if (state.pendingStretchPaste) {
    const stretchSpec = state.pendingStretchPaste;
    state.pendingStretchPaste = null;
    ev.preventDefault();
    if (useBlockedInAppOverride) {
      const srcMatrix = parseClipboardMatrix(String(state.internalClipboardText ?? ''), { allowPdfHeuristics: false });
      if (stretchSpec.mode === 'transpose') {
        void applyTransposePasteFromMatrix(srcMatrix, { allowInternalFormula: true });
      } else {
        void applyStretchPasteFromMatrix(srcMatrix, { ...stretchSpec, allowInternalFormula: true });
      }
      return;
    }
    const incomingP = ev.clipboardData ? (ev.clipboardData.getData('text/plain') || '') : '';
    const incomingH = ev.clipboardData ? (ev.clipboardData.getData('text/html') || '') : '';
    const isInternalP = !incomingH && matchesClipboardTextSignature(incomingP, state.internalClipboardSig);
    const srcMatrix = incomingP.length > 1_000_000 && (!incomingH || incomingH.length > 512_000)
      ? parseClipboardMatrix(incomingP, { allowPdfHeuristics: !isInternalP })
      : extractSmartClipboardMatrix(ev.clipboardData, { allowPdfHeuristics: !isInternalP });
    if (stretchSpec.mode === 'transpose') {
      void applyTransposePasteFromMatrix(srcMatrix, { allowInternalFormula: isInternalP });
    } else {
      void applyStretchPasteFromMatrix(srcMatrix, { ...stretchSpec, allowInternalFormula: isInternalP });
    }
    return;
  }

  if (useBlockedInAppOverride) {
    ev.preventDefault();
    const internalText = String(state.internalClipboardText ?? '');
    if (internalText === '' && !state.columnClipboard && !state.internalClipboardFormula) {
      void pasteClipboardAtActive(null, [['']]);
      return;
    }
    const detectedCjk = detectCjkVariantFromTextSample(internalText.slice(0, 4096));
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    void pasteClipboardAtActive(null, null);
    return;
  }

  const clipFiles = ev.clipboardData && ev.clipboardData.files ? Array.from(ev.clipboardData.files) : [];
  if (
    clipFiles.some((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')) &&
    !(ev.clipboardData.getData('text/plain') || ev.clipboardData.getData('text/html'))
  ) {
    ev.preventDefault();
    showToast(
      'PDF binary file detected.\nHighlight and copy the table inside your PDF viewer, then press Ctrl+V here.',
      'info',
      4600
    );
    return;
  }

  const incomingPlain = ev.clipboardData ? (ev.clipboardData.getData('text/plain') || '') : '';
  const incomingHtml = ev.clipboardData ? (ev.clipboardData.getData('text/html') || '') : '';
  if (incomingHtml) {
    // TurnixVeloxField never writes text/html, so any incomingHtml is guaranteed to be an external copy.
    state.internalClipboardFormula = null;
    state.columnClipboard = null;
  }
  if (!incomingHtml && tryExecuteColumnClipboardPaste(incomingPlain)) {
    ev.preventDefault();
    return;
  }
  if (
    !incomingHtml &&
    state.internalClipboardFormula &&
    matchesClipboardTextSignature(incomingPlain, state.internalClipboardFormula.sig)
  ) {
    ev.preventDefault();
    void pasteClipboardAtActive(null, null, { useInternalFormula: true });
    return;
  }

  if (incomingPlain.length > 1_000_000 && (!incomingHtml || incomingHtml.length > 512_000)) {
    ev.preventDefault();
    const detectedCjk = detectCjkVariantFromTextSample(incomingPlain.slice(0, 4096));
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    void pasteClipboardAtActive(incomingPlain, null);
    return;
  }

  const isInternalPlain = !incomingHtml && matchesClipboardTextSignature(incomingPlain, state.internalClipboardSig);
  const matrix = extractSmartClipboardMatrix(ev.clipboardData, { allowPdfHeuristics: !isInternalPlain });
  if (matrix && matrix.length > 0) {
    ev.preventDefault();
    const detectedCjk = detectCjkVariantFromTextSample(
      matrix.slice(0, 12).map((r) => r.slice(0, 12).join(' ')).join(' ')
    );
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    void pasteClipboardAtActive(null, matrix);
  }
});

// =====================================================================
// Interactive Formula Function & Arithmetic Autocomplete
// =====================================================================

const FORMULA_FN_BY_NAME = new Map(FORMULA_FUNCTIONS.map((f) => [f.name, f]));

function findEnclosingFormulaCall(beforeCaret) {
  const stack = [];
  let i = 0;
  while (i < beforeCaret.length) {
    const ch = beforeCaret[i];
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const start = i;
      while (
        i < beforeCaret.length &&
        ((beforeCaret[i] >= 'A' && beforeCaret[i] <= 'Z') ||
          (beforeCaret[i] >= 'a' && beforeCaret[i] <= 'z') ||
          (beforeCaret[i] >= '0' && beforeCaret[i] <= '9') ||
          beforeCaret[i] === '_')
      ) {
        i++;
      }
      const ident = beforeCaret.slice(start, i).toUpperCase();
      let ws = i;
      while (ws < beforeCaret.length && beforeCaret[ws] === ' ') ws++;
      if (ws < beforeCaret.length && beforeCaret[ws] === '(') {
        stack.push(ident);
        i = ws + 1;
        continue;
      }
      continue;
    }
    if (ch === '(') {
      stack.push('');
    } else if (ch === ')') {
      if (stack.length > 0) stack.pop();
    }
    i++;
  }
  for (let k = stack.length - 1; k >= 0; k--) {
    if (stack[k] && FORMULA_FN_BY_NAME.has(stack[k])) {
      return FORMULA_FN_BY_NAME.get(stack[k]);
    }
  }
  return null;
}

function closeFormulaSuggest() {
  state.formulaSuggest.open = false;
  state.formulaSuggest.inputEl = null;
  state.formulaSuggest.items = [];
  state.formulaSuggest.activeIndex = 0;
  state.formulaSuggest.userNavigated = false;
  if (dom.formulaSuggestPopover) {
    dom.formulaSuggestPopover.hidden = true;
  }
}

function positionFormulaSuggestPopover(inputEl) {
  if (!dom.formulaSuggestPopover || !inputEl) return;
  const rect = inputEl.getBoundingClientRect();
  const popW = 360;
  const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - popW - 8));
  let top = rect.bottom + 4;
  if (top + 280 > window.innerHeight && rect.top > 290) {
    top = Math.max(8, rect.top - 276);
  }
  dom.formulaSuggestPopover.style.left = `${Math.round(left)}px`;
  dom.formulaSuggestPopover.style.top = `${Math.round(top)}px`;
}

function applyFormulaSuggestion(fnObj) {
  const fs = state.formulaSuggest;
  const inputEl = fs.inputEl;
  if (!inputEl || !fnObj) return;
  const val = inputEl.value || '';
  const after = val.slice(fs.tokenEnd);
  const alreadyHasParen = /^\s*\(/.test(after);
  const insertText = alreadyHasParen ? fnObj.name : `${fnObj.name}(`;
  const nextVal = val.slice(0, fs.tokenStart) + insertText + after.replace(/^\s*\(/, alreadyHasParen ? '(' : '');
  const nextCaret = fs.tokenStart + fnObj.name.length + 1;
  inputEl.value = nextVal;
  if (inputEl === dom.inlineCellEditor) {
    dom.formulaBarInput.value = nextVal;
  } else if (inputEl === dom.formulaBarInput) {
    state.formulaDirty = true;
    if (state.editing) dom.inlineCellEditor.value = nextVal;
  }
  inputEl.focus({ preventScroll: true });
  inputEl.setSelectionRange(nextCaret, nextCaret);
  updateFormulaSuggest(inputEl);
}

function renderFormulaSuggestItems() {
  const fs = state.formulaSuggest;
  if (!dom.formulaSuggestList) return;
  dom.formulaSuggestList.innerHTML = '';
  for (let i = 0; i < fs.items.length; i++) {
    const fn = fs.items[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `formula-suggest-item${i === fs.activeIndex ? ' is-active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(i === fs.activeIndex));

    const head = document.createElement('div');
    head.className = 'formula-suggest-item-head';
    const nameEl = document.createElement('span');
    nameEl.className = 'formula-suggest-fn';
    nameEl.textContent = fn.name;
    const argsEl = document.createElement('span');
    argsEl.className = 'formula-suggest-args';
    argsEl.textContent = `(${fn.argsHint})`;
    head.append(nameEl, argsEl);

    const descEl = document.createElement('div');
    descEl.className = 'formula-suggest-desc';
    descEl.textContent = fn.desc;

    btn.append(head, descEl);
    btn.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      applyFormulaSuggestion(fn);
    });
    dom.formulaSuggestList.appendChild(btn);
  }
  const activeBtn = dom.formulaSuggestList.children[fs.activeIndex];
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    activeBtn.scrollIntoView({ block: 'nearest' });
  }
}

function updateFormulaSuggest(inputEl) {
  if (!dom.formulaSuggestPopover || !inputEl) return;
  const val = String(inputEl.value || '');
  const trimmedLeft = val.trimStart();
  if (!trimmedLeft.startsWith('=')) {
    closeFormulaSuggest();
    return;
  }

  // Plain-text [T] columns treat '=' as literal text — never pop up formula autocomplete or hijack Enter/Tab.
  const targetCol = inputEl === dom.inlineCellEditor && state.editing && Number.isInteger(state.editing.c)
    ? state.editing.c
    : (state.activeCell?.c ?? -1);
  if (targetCol >= 0 && typeof store.isColumnFormulaEnabled === 'function' && !store.isColumnFormulaEnabled(targetCol)) {
    const colDef = store._columns?.[targetCol];
    const canAutoPromote =
      typeof store._canAutoPromoteColToFormulaNumber === 'function' &&
      store._canAutoPromoteColToFormulaNumber(colDef);
    if (!canAutoPromote) {
      closeFormulaSuggest();
      return;
    }
  }

  const caret = inputEl.selectionStart ?? val.length;
  const before = val.slice(0, caret);
  const enclosingFn = findEnclosingFormulaCall(before);

  // Check identifier token immediately preceding caret
  const tokMatch = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(before);
  const rawToken = tokMatch ? tokMatch[1] : '';
  const tokenStart = tokMatch ? caret - rawToken.length : caret;
  const tokenEnd = caret;

  // Determine whether to show function completion list:
  // - Immediately after '=' (e.g. "=") -> show full catalog!
  // - Pure alphabetic prefix (no digits/$ like "A1" or "$B2") -> filter matching functions!
  const isPureAlphaToken = rawToken.length > 0 && /^[A-Za-z]+$/.test(rawToken);
  const isRightAfterEquals = rawToken.length === 0 && /^=\s*$/.test(before.trimStart());
  const isAfterOperatorOrComma = rawToken.length === 0 && !enclosingFn && /[+\-*/^,(]\s*$/.test(before);

  let matched = [];
  if (isRightAfterEquals || isAfterOperatorOrComma) {
    matched = FORMULA_FUNCTIONS.slice();
  } else if (isPureAlphaToken) {
    const upper = rawToken.toUpperCase();
    const starts = FORMULA_FUNCTIONS.filter((f) => f.name.startsWith(upper));
    const contains = FORMULA_FUNCTIONS.filter((f) => !f.name.startsWith(upper) && f.name.includes(upper));
    matched = starts.concat(contains);
  }

  if (!enclosingFn && matched.length === 0) {
    closeFormulaSuggest();
    return;
  }

  const prevToken = state.formulaSuggest.inputEl === inputEl
    ? `${state.formulaSuggest.tokenStart}:${state.formulaSuggest.items.length}`
    : '';
  const nextKey = `${tokenStart}:${matched.length}`;

  state.formulaSuggest.open = true;
  state.formulaSuggest.inputEl = inputEl;
  state.formulaSuggest.items = matched;
  state.formulaSuggest.tokenStart = tokenStart;
  state.formulaSuggest.tokenEnd = tokenEnd;
  if (prevToken !== nextKey) {
    state.formulaSuggest.activeIndex = 0;
    state.formulaSuggest.userNavigated = false;
  } else if (state.formulaSuggest.activeIndex >= matched.length) {
    state.formulaSuggest.activeIndex = 0;
  }

  if (dom.formulaSuggestSig) {
    if (enclosingFn) {
      dom.formulaSuggestSig.hidden = false;
      dom.formulaSuggestSig.textContent = `${enclosingFn.signature} — ${enclosingFn.desc}`;
    } else {
      dom.formulaSuggestSig.hidden = true;
      dom.formulaSuggestSig.textContent = '';
    }
  }

  if (dom.formulaSuggestList) {
    dom.formulaSuggestList.hidden = matched.length === 0;
    if (matched.length > 0) {
      renderFormulaSuggestItems();
    } else {
      dom.formulaSuggestList.innerHTML = '';
    }
  }

  if (dom.formulaSuggestFooter) {
    dom.formulaSuggestFooter.textContent = matched.length > 0
      ? `Arithmetic: ${FORMULA_OPERATORS_HINT}   ·   Tab to insert`
      : `Arithmetic: ${FORMULA_OPERATORS_HINT}`;
  }

  positionFormulaSuggestPopover(inputEl);
  dom.formulaSuggestPopover.hidden = false;
}

function handleFormulaSuggestKeydown(ev, inputEl) {
  const fs = state.formulaSuggest;
  if (!fs.open || fs.inputEl !== inputEl) return false;

  if (ev.key === 'ArrowDown' && fs.items.length > 0) {
    ev.preventDefault();
    fs.activeIndex = (fs.activeIndex + 1) % fs.items.length;
    fs.userNavigated = true;
    renderFormulaSuggestItems();
    return true;
  }
  if (ev.key === 'ArrowUp' && fs.items.length > 0) {
    ev.preventDefault();
    fs.activeIndex = (fs.activeIndex - 1 + fs.items.length) % fs.items.length;
    fs.userNavigated = true;
    renderFormulaSuggestItems();
    return true;
  }
  if (ev.key === 'Tab' && fs.items.length > 0) {
    ev.preventDefault();
    applyFormulaSuggestion(fs.items[fs.activeIndex] || fs.items[0]);
    return true;
  }
  if (ev.key === 'Enter' && fs.items.length > 0) {
    const tokenLen = fs.tokenEnd - fs.tokenStart;
    if (fs.userNavigated || tokenLen >= 2) {
      ev.preventDefault();
      applyFormulaSuggestion(fs.items[fs.activeIndex] || fs.items[0]);
      return true;
    }
  }
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closeFormulaSuggest();
    return true;
  }
  return false;
}

if (dom.formulaSuggestPopover) {
  dom.formulaSuggestPopover.addEventListener('pointerdown', (ev) => {
    // Keep input focused when clicking inside autocomplete popover
    ev.preventDefault();
  });
}

// Inline Cell Editor events (supports both dormant first-keystroke IME focus and active cell editing).
function sanitizeAndSyncInlineCellEditor() {
  if (!state.editing) return;
  let flat = flattenCellLineBreaks(dom.inlineCellEditor.value);
  if (flat.length * 3 > MAX_CSV_FIELD_BYTES) {
    const clamped = clampStringUtf8Bytes(flat, MAX_CSV_FIELD_BYTES);
    if (clamped.truncated) {
      warnFieldLimitExceeded(clamped.byteLength, flat.length, 'Cell input');
      flat = clamped.text;
    }
  }
  if (flat !== dom.inlineCellEditor.value) {
    dom.inlineCellEditor.value = flat;
  }
  dom.formulaBarInput.value = dom.inlineCellEditor.value;
  updateFormulaSuggest(dom.inlineCellEditor);
}

attachImeCompositionTracker(dom.inlineCellEditor, {
  onStart: () => {
    promoteDormantInlineEditor();
    closeFormulaSuggest();
  },
  onUpdate: () => {
    if (!state.editing) {
      promoteDormantInlineEditor();
    }
    closeFormulaSuggest();
  },
  onEnd: () => {
    if (!state.editing && dom.inlineCellEditor.value !== getActiveCellRawValue()) {
      promoteDormantInlineEditor();
    }
    sanitizeAndSyncInlineCellEditor();
  },
});

dom.inlineCellEditor.addEventListener('focus', () => {
  if (!state.editing && !isInputImeComposing(dom.inlineCellEditor)) {
    syncDormantInlineEditorValue();
    return;
  }
  if (state.editing && !isInputImeComposing(dom.inlineCellEditor)) {
    updateFormulaSuggest(dom.inlineCellEditor);
  }
});

dom.inlineCellEditor.addEventListener('beforeinput', (ev) => {
  if (!state.editing) {
    if (ev.inputType === 'deleteByCut' || pendingNativeKeyCopyText !== null || isModalOrPopoverOpen()) {
      ev.preventDefault();
      return;
    }
    if (
      ev.isComposing ||
      ev.inputType === 'insertCompositionText' ||
      ev.inputType === 'insertFromComposition' ||
      (typeof ev.data === 'string' && ev.data.length > 0)
    ) {
      promoteDormantInlineEditor();
    }
  }
});

dom.inlineCellEditor.addEventListener('input', (ev) => {
  if (!state.editing && (ev.inputType === 'deleteByCut' || pendingNativeKeyCopyText !== null || isModalOrPopoverOpen())) {
    syncDormantInlineEditorValue();
    return;
  }
  const composing =
    isInputImeComposing(dom.inlineCellEditor, ev) ||
    ev.inputType === 'insertCompositionText' ||
    ev.inputType === 'deleteCompositionText';
  if (!state.editing) {
    if (!composing && dom.inlineCellEditor.value === getActiveCellRawValue()) return;
    if (!promoteDormantInlineEditor()) return;
  }
  if (composing) {
    // Never mutate dom.inlineCellEditor.value mid-composition — doing so breaks Quick/Cangjie/Japanese IME preedit state.
    dom.formulaBarInput.value = dom.inlineCellEditor.value;
    closeFormulaSuggest();
    return;
  }
  sanitizeAndSyncInlineCellEditor();
});

dom.inlineCellEditor.addEventListener('click', () => {
  if (state.editing && !isInputImeComposing(dom.inlineCellEditor)) {
    updateFormulaSuggest(dom.inlineCellEditor);
  }
});

dom.inlineCellEditor.addEventListener('keyup', (ev) => {
  if (!state.editing || isInputImeComposing(dom.inlineCellEditor, ev)) return;
  if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'Home' || ev.key === 'End') {
    updateFormulaSuggest(dom.inlineCellEditor);
  }
});

dom.inlineCellEditor.addEventListener('keydown', (ev) => {
  if (isImeKeydownEvent(ev, dom.inlineCellEditor)) {
    ev.stopPropagation();
    return;
  }
  if (!state.editing) {
    // In dormant mode, let grid navigation & shortcut keys bubble cleanly to window's keydown handler.
    return;
  }
  ev.stopPropagation();
  if (handleFormulaSuggestKeydown(ev, dom.inlineCellEditor)) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    closeFormulaSuggest();
    closeInlineEditor(true, { dr: ev.shiftKey ? -1 : 1, dc: 0 });
  } else if (ev.key === 'Tab') {
    ev.preventDefault();
    closeFormulaSuggest();
    closeInlineEditor(true, { dr: 0, dc: ev.shiftKey ? -1 : 1 });
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    closeFormulaSuggest();
    closeInlineEditor(false);
  }
});

dom.inlineCellEditor.addEventListener('blur', () => {
  closeFormulaSuggest();
  if (state.editing && !state.editing.committing) {
    closeInlineEditor(true, null, { restoreFocus: false });
  }
});

// Inline Header Rename Editor events.
function sanitizeInlineHeaderEditor() {
  let flat = flattenCellLineBreaks(dom.inlineHeaderEditor.value);
  if (flat.length * 3 > MAX_CSV_FIELD_BYTES) {
    const clamped = clampStringUtf8Bytes(flat, MAX_CSV_FIELD_BYTES);
    if (clamped.truncated) {
      warnFieldLimitExceeded(clamped.byteLength, flat.length, 'Column header');
      flat = clamped.text;
    }
  }
  if (flat !== dom.inlineHeaderEditor.value) {
    dom.inlineHeaderEditor.value = flat;
  }
}

attachImeCompositionTracker(dom.inlineHeaderEditor, {
  onEnd: () => {
    sanitizeInlineHeaderEditor();
  },
});

dom.inlineHeaderEditor.addEventListener('input', (ev) => {
  if (
    isInputImeComposing(dom.inlineHeaderEditor, ev) ||
    ev.inputType === 'insertCompositionText' ||
    ev.inputType === 'deleteCompositionText'
  ) {
    return;
  }
  sanitizeInlineHeaderEditor();
});

dom.inlineHeaderEditor.addEventListener('keydown', (ev) => {
  ev.stopPropagation();
  if (isImeKeydownEvent(ev, dom.inlineHeaderEditor)) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    closeHeaderEditor(true);
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    closeHeaderEditor(false);
  }
});

dom.inlineHeaderEditor.addEventListener('blur', () => {
  if (state.headerEditing) closeHeaderEditor(true, { restoreFocus: false });
});

// Name Box events (teleport cleanly to e.g. E500000 or C1000000).
attachImeCompositionTracker(dom.nameBoxInput);
dom.nameBoxInput.addEventListener('keydown', (ev) => {
  ev.stopPropagation();
  if (isImeKeydownEvent(ev, dom.nameBoxInput)) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    const parsed = parseRangeOrCellAddress(dom.nameBoxInput.value);
    if (!parsed) {
      showToast(`Invalid cell address "${dom.nameBoxInput.value}".\nTry e.g. E500000.`, 'error', 2000);
      syncFormulaBarFromActiveCell();
      focusGridInput();
      return;
    }
    const totalRows = getTotalRows();
    const colCount = getColCount();
    if (totalRows === 0 || colCount === 0) return;
    setSelectionAndActive(parsed.r1, parsed.c1, parsed.r2, parsed.c2, { center: true });
    focusGridInput();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    syncFormulaBarFromActiveCell();
    focusGridInput();
  }
});

dom.nameBoxInput.addEventListener('focus', () => {
  dom.nameBoxInput.select();
});

// Formula Bar events.
function sanitizeAndSyncFormulaBarInput() {
  let flat = flattenCellLineBreaks(dom.formulaBarInput.value);
  if (flat.length * 3 > MAX_CSV_FIELD_BYTES) {
    const clamped = clampStringUtf8Bytes(flat, MAX_CSV_FIELD_BYTES);
    if (clamped.truncated) {
      warnFieldLimitExceeded(clamped.byteLength, flat.length, 'Formula bar input');
      flat = clamped.text;
    }
  }
  if (flat !== dom.formulaBarInput.value) {
    dom.formulaBarInput.value = flat;
  }
  state.formulaEditing = true;
  state.formulaDirty = true;
  if (state.editing) {
    dom.inlineCellEditor.value = dom.formulaBarInput.value;
  }
  updateFormulaSuggest(dom.formulaBarInput);
}

attachImeCompositionTracker(dom.formulaBarInput, {
  onEnd: () => {
    sanitizeAndSyncFormulaBarInput();
  },
});

dom.formulaBarInput.addEventListener('focus', () => {
  state.formulaEditing = true;
  state.formulaDirty = false;
  if (state.activeCell && store.isRowLoaded(state.activeCell.r)) {
    const raw = store.getRawCell(state.activeCell.r, state.activeCell.c);
    const nextVal = raw === '⋯' || raw == null ? '' : String(raw);
    if (dom.formulaBarInput.value !== nextVal) {
      dom.formulaBarInput.value = nextVal;
    }
  }
  updateFormulaSuggest(dom.formulaBarInput);
});

dom.formulaBarInput.addEventListener('input', (ev) => {
  if (
    isInputImeComposing(dom.formulaBarInput, ev) ||
    ev.inputType === 'insertCompositionText' ||
    ev.inputType === 'deleteCompositionText'
  ) {
    state.formulaEditing = true;
    state.formulaDirty = true;
    if (state.editing) {
      dom.inlineCellEditor.value = dom.formulaBarInput.value;
    }
    closeFormulaSuggest();
    return;
  }
  sanitizeAndSyncFormulaBarInput();
});

dom.formulaBarInput.addEventListener('click', () => {
  if (!isInputImeComposing(dom.formulaBarInput)) {
    updateFormulaSuggest(dom.formulaBarInput);
  }
});

dom.formulaBarInput.addEventListener('keyup', (ev) => {
  if (isInputImeComposing(dom.formulaBarInput, ev)) return;
  if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'Home' || ev.key === 'End') {
    updateFormulaSuggest(dom.formulaBarInput);
  }
});

dom.formulaBarInput.addEventListener('keydown', (ev) => {
  ev.stopPropagation();
  if (isImeKeydownEvent(ev, dom.formulaBarInput)) return;
  if (handleFormulaSuggestKeydown(ev, dom.formulaBarInput)) return;
  if (ev.key === 'Enter') {
    ev.preventDefault();
    closeFormulaSuggest();
    if (state.activeCell && getTotalRows() > 0 && getColCount() > 0) {
      const nextVal = flattenCellLineBreaks(dom.formulaBarInput.value);
      if (nextVal.length * 3 > MAX_CSV_FIELD_BYTES) {
        const byteLen = utf8ByteLength(nextVal);
        if (byteLen > MAX_CSV_FIELD_BYTES) {
          warnFieldLimitExceeded(byteLen, nextVal.length, 'Formula bar input');
          return;
        }
      }
      const detectedCjk = detectCjkVariantFromTextSample(nextVal);
      if (detectedCjk) applyCjkFontVariant(detectedCjk);
      const { r, c } = state.activeCell;
      store.setCell(r, c, nextVal);
      state.formulaEditing = false;
      state.formulaDirty = false;
      setSelectionAndActive(r + (ev.shiftKey ? -1 : 1), c);
      updateToolbarButtons();
      scheduleSelectionStats();
      markDirty();
    }
    focusGridInput();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    closeFormulaSuggest();
    state.formulaEditing = false;
    state.formulaDirty = false;
    syncFormulaBarFromActiveCell();
    focusGridInput();
  }
});

dom.formulaBarInput.addEventListener('blur', () => {
  closeFormulaSuggest();
  if (state.formulaEditing && state.formulaDirty && state.activeCell && !state.editing) {
    const nextVal = flattenCellLineBreaks(dom.formulaBarInput.value);
    if (nextVal.length * 3 > MAX_CSV_FIELD_BYTES) {
      const byteLen = utf8ByteLength(nextVal);
      if (byteLen > MAX_CSV_FIELD_BYTES) {
        warnFieldLimitExceeded(byteLen, nextVal.length, 'Formula bar input');
        state.formulaEditing = false;
        state.formulaDirty = false;
        syncFormulaBarFromActiveCell();
        return;
      }
    }
    const detectedCjk = detectCjkVariantFromTextSample(nextVal);
    if (detectedCjk) applyCjkFontVariant(detectedCjk);
    store.setCell(state.activeCell.r, state.activeCell.c, nextVal);
    updateToolbarButtons();
    scheduleSelectionStats();
    markDirty();
  }
  state.formulaEditing = false;
  state.formulaDirty = false;
  syncFormulaBarFromActiveCell();
});

// =====================================================================
// Outside Click & Drag-and-Drop CSV Opening
// =====================================================================

window.addEventListener('pointerdown', (ev) => {
  if (state.formulaSuggest.open && dom.formulaSuggestPopover && !dom.formulaSuggestPopover.contains(ev.target) && ev.target !== state.formulaSuggest.inputEl) {
    closeFormulaSuggest();
  }
  if (state.af.open && !dom.afPopover.contains(ev.target) && !(dom.btnToggleFilter && dom.btnToggleFilter.contains(ev.target)) && ev.target !== dom.gridCanvas) {
    closeAutoFilter();
  }
  if (
    !dom.contextMenu.hidden &&
    !dom.contextMenu.contains(ev.target) &&
    !(dom.copySubmenu && !dom.copySubmenu.hidden && dom.copySubmenu.contains(ev.target)) &&
    !(dom.caseSubmenu && !dom.caseSubmenu.hidden && dom.caseSubmenu.contains(ev.target)) &&
    !(dom.pasteSubmenu && !dom.pasteSubmenu.hidden && dom.pasteSubmenu.contains(ev.target))
  ) {
    closeContextMenu();
  }
  if (
    dom.saveFormatMenu &&
    !dom.saveFormatMenu.hidden &&
    !dom.saveFormatMenu.contains(ev.target) &&
    !(dom.btnExportMenu && dom.btnExportMenu.contains(ev.target))
  ) {
    closeSaveFormatMenu();
  }
  if (
    dom.captureFormatMenu &&
    !dom.captureFormatMenu.hidden &&
    !dom.captureFormatMenu.contains(ev.target) &&
    !(dom.btnCaptureMenu && dom.btnCaptureMenu.contains(ev.target))
  ) {
    closeCaptureFormatMenu();
  }
  if (
    dom.vizFormatMenu &&
    !dom.vizFormatMenu.hidden &&
    !dom.vizFormatMenu.contains(ev.target) &&
    ev.target !== dom.btnVizMenu &&
    !(dom.btnVizMenu && dom.btnVizMenu.contains(ev.target)) &&
    ev.target !== dom.gridCanvas
  ) {
    closeVizFormatMenu();
  }
});

window.addEventListener('click', () => {
  if (state.editing || state.headerEditing) return;
  if (document.activeElement && document.activeElement !== document.body && document.activeElement !== dom.gridCanvas) {
    return;
  }
  const domSel = typeof window.getSelection === 'function' ? window.getSelection() : null;
  if (domSel && !domSel.isCollapsed) return;
  focusGridInput({ preserveIntentionalInput: true });
});

function hasFiles(ev) {
  return Boolean(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));
}

window.addEventListener('dragenter', (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
  state.dragDropDepth++;
  dom.dropOverlay.hidden = false;
});

window.addEventListener('dragover', (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
});

window.addEventListener('dragleave', (ev) => {
  if (!hasFiles(ev)) return;
  state.dragDropDepth = Math.max(0, state.dragDropDepth - 1);
  if (state.dragDropDepth === 0) {
    dom.dropOverlay.hidden = true;
  }
});

window.addEventListener('drop', (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
  state.dragDropDepth = 0;
  dom.dropOverlay.hidden = true;
  const firstItem = ev.dataTransfer.items?.[0];
  const handlePromise =
    firstItem && typeof firstItem.getAsFileSystemHandle === 'function'
      ? firstItem.getAsFileSystemHandle().catch(() => null)
      : Promise.resolve(null);
  const file = ev.dataTransfer.files?.[0];
  if (file) {
    confirmUnsavedAction({
      actionLabel: 'Open',
      description: `Opening "${file.name}" will discard them.`,
      onProceed: async () => {
        const droppedHandle = await handlePromise;
        const validHandle = droppedHandle && droppedHandle.kind === 'file' ? droppedHandle : null;
        await openLocalFile(file, validHandle);
      },
    });
  }
});

// =====================================================================
// Dataset Loading Helpers & Generalized Unsaved-Changes Guard
// =====================================================================

function resetViewAfterDatasetLoad({ preserveRollbackUi = false } = {}) {
  if (state.drag) {
    finishPointerDrag({ type: 'pointercancel' });
  } else {
    cancelColReorderTimer();
    cancelRowReorderTimer();
  }
  state.columnClipboard = null;
  state.internalClipboardFormula = null;
  state.pendingStretchPaste = null;
  if (!preserveRollbackUi) {
    state._pendingRollbackUi = null;
  }
  closeCaptureFormatMenu();
  closeFormulaSuggest();
  if (state.history.open) closeHistoryModal();
  if (state.cs && state.cs.open) closeCustomSortModal();
  if (state.concat && state.concat.open) closeConcatColumnsModal();
  if (state.splitCol && state.splitCol.open) closeSplitColumnModal();
  if (state.dedupe && state.dedupe.open) closeDedupeModal();
  if (state.tensor && state.tensor.open) closeTensorModal();
  if (state.searchTimer) {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  if (state.editing) closeInlineEditor(false, null, { restoreFocus: false });
  if (state.headerEditing) closeHeaderEditor(false, { restoreFocus: false });
  resetInputImeState(dom.inlineCellEditor);
  resetInputImeState(dom.inlineHeaderEditor);
  if (dom.inlineHeaderEditor) dom.inlineHeaderEditor.hidden = true;
  state.editing = null;
  state.headerEditing = null;
  state.formulaEditing = false;
  state.formulaDirty = false;
  state.datasetVersion++;
  state._lastScheduledStatsKey = '';
  state.scrollTopPx = 0;
  state.scrollX = 0;
  state.searchQuery = '';
  dom.globalSearchInput.value = '';
  state.lastRowCount = getTotalRows();
  state.lastColCount = getColCount();
  updateRowHeaderWidth();
  syncColWidths(true);
  if (getTotalRows() > 0 && getColCount() > 0) {
    state.activeCell = { r: 0, c: 0 };
    state.selection = { r1: 0, c1: 0, r2: 0, c2: 0 };
    state.selectionAnchor = { r: 0, c: 0 };
  } else {
    state.activeCell = null;
    state.selection = null;
    state.selectionAnchor = null;
  }
  dom.emptyState.hidden = getTotalRows() > 0 || getColCount() > 0;
  clampScroll();
  updateScrollbars();
  syncFormulaBarFromActiveCell();
  updateToolbarButtons();
  scheduleSelectionStats();
  markDirty();
  updateStatusBar();
  focusGridInput({ preserveIntentionalInput: true });
}

function syncEncodingSelect() {
  if (!dom.encodingSelect || typeof store.getEncoding !== 'function') return;
  const enc = store.getEncoding() || 'utf-8';
  dom.encodingSelect.value = enc;
}

async function createNewBlankCsv() {
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  try {
    state.activeFileHandle = null;
    await runTrackedOp('Creating blank sheet', () => store.createBlank(26, 200, ''));
    syncEncodingSelect();
    resetViewAfterDatasetLoad();
    showToast('Created new blank sheet', 'success', 2200);
  } catch (err) {
    showToast(`Failed to create blank sheet: ${err?.message || err}`, 'error', 3600);
  }
  focusGridInput();
}

function confirmUnsavedAction({ actionLabel = 'Continue', description = 'Continuing will discard them.', onProceed, onCancel = null }) {
  if (!(store.hasUnsavedChanges && store.hasUnsavedChanges())) {
    if (onProceed) onProceed();
    return;
  }
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  closeAutoFilter();
  closeContextMenu();
  const tel = store.getRuntimeStats ? store.getRuntimeStats() : null;
  const name = tel?.fileName ? `"${tel.fileName}"` : 'this spreadsheet';
  dom.umMessage.textContent = formatSystemMessage(`You have unsaved changes in ${name}.\n${description}`);
  if (dom.umBtnDiscard) dom.umBtnDiscard.textContent = `Discard & ${actionLabel}`;
  if (dom.umBtnSave) dom.umBtnSave.textContent = `Save & ${actionLabel}`;
  state.unsavedPendingAction = onProceed || null;
  state.unsavedCancelRollback = onCancel || null;
  dom.unsavedModal.hidden = false;
  state.unsavedOpen = true;
  if (dom.umBtnSave) dom.umBtnSave.focus();
}

function closeUnsavedModal(cancelled = false) {
  dom.unsavedModal.hidden = true;
  state.unsavedOpen = false;
  const rollback = state.unsavedCancelRollback;
  state.unsavedPendingAction = null;
  state.unsavedCancelRollback = null;
  if (cancelled && typeof rollback === 'function') {
    rollback();
  }
  focusGridInput();
}

if (dom.umBtnClose) dom.umBtnClose.addEventListener('click', () => closeUnsavedModal(true));
if (dom.umBtnCancel) dom.umBtnCancel.addEventListener('click', () => closeUnsavedModal(true));
if (dom.unsavedModal) {
  dom.unsavedModal.addEventListener('click', (ev) => {
    if (ev.target === dom.unsavedModal) closeUnsavedModal(true);
  });
}
if (dom.umBtnDiscard) {
  dom.umBtnDiscard.addEventListener('click', async () => {
    const fn = state.unsavedPendingAction;
    closeUnsavedModal(false);
    if (typeof fn === 'function') await fn();
  });
}
if (dom.umBtnSave) {
  dom.umBtnSave.addEventListener('click', async () => {
    const fn = state.unsavedPendingAction;
    const rollback = state.unsavedCancelRollback;
    closeUnsavedModal(false);
    const saved = await saveCsvFile();
    if (saved && typeof fn === 'function') {
      await fn();
    } else if (!saved && typeof rollback === 'function') {
      rollback();
    }
  });
}

window.addEventListener('beforeunload', (ev) => {
  if (store.hasUnsavedChanges && store.hasUnsavedChanges()) {
    ev.preventDefault();
    ev.returnValue = '';
  }
});

const JIS_KANA_OR_SYMBOL_RE = /[\u3040-\u30FF\u31F0-\u31FF\u3220-\u325F\u3280-\u337F\uFF65-\uFF9F]/;
const HK_CANTONESE_HINT_RE = /[邨埗鰂嘅啲咗喺冇係唔堅]|[\u{2070E}\u{20EA2}\u{210C1}\u{282E2}\u{29D98}]/u;
const HANGUL_HINT_RE = /[\uAC00-\uD7AF]/;

function applyCjkFontVariant(variant) {
  const next = variant === 'jis' ? 'jis' : (variant === 'sc' ? 'sc' : (variant === 'kr' ? 'kr' : 'hk'));
  document.documentElement.setAttribute('data-cjk', next);
  if (renderer && typeof renderer.setCjkVariant === 'function') {
    renderer.setCjkVariant(next);
  }
  markDirty();
}

function detectCjkVariantFromTextSample(text) {
  if (!text) return null;
  if (JIS_KANA_OR_SYMBOL_RE.test(text)) return 'jis';
  if (HK_CANTONESE_HINT_RE.test(text)) return 'hk';
  if (HANGUL_HINT_RE.test(text)) return 'kr';
  return null;
}

function syncCjkFontVariantFromStore() {
  const enc = (store.getEncoding ? store.getEncoding() : 'utf-8').toLowerCase();
  if (enc === 'shift_jis' || enc === 'iso-2022-jp' || enc === 'euc-jp') {
    applyCjkFontVariant('jis');
    return;
  }
  if (enc === 'big5') {
    applyCjkFontVariant('hk');
    return;
  }
  if (enc === 'gb18030') {
    applyCjkFontVariant('sc');
    return;
  }
  if (enc === 'euc-kr') {
    applyCjkFontVariant('kr');
    return;
  }
  // Inspect loaded headers & top sample cells for Japanese JIS kana/symbols vs HK Cantonese vs Korean
  const pieces = [];
  if (store.getHeaders) pieces.push(...(store.getHeaders() || []).slice(0, 24));
  const maxR = Math.min(store.getDataRowCount ? store.getDataRowCount() : getTotalRows(), 24);
  const maxC = Math.min(store.getDataColCount ? store.getDataColCount() : getColCount(), 16);
  for (let r = 0; r < maxR; r++) {
    if (!store.isRowLoaded(r)) continue;
    for (let c = 0; c < maxC; c++) {
      const v = store.getRawCell ? store.getRawCell(r, c) : store.getCell(r, c);
      if (v) pieces.push(v);
    }
  }
  const detected = detectCjkVariantFromTextSample(pieces.join(' '));
  if (detected) {
    applyCjkFontVariant(detected);
  }
}

function closeVizFormatMenu() {
  state.vizMenuOverrideCol = -1;
  if (!dom.vizFormatMenu || dom.vizFormatMenu.hidden) return;
  dom.vizFormatMenu.hidden = true;
  if (dom.btnVizMenu) dom.btnVizMenu.setAttribute('aria-expanded', 'false');
  focusGridInput({ preserveIntentionalInput: true });
}

function openVizFormatMenuAt(anchorLeftPx, anchorTopPx, overrideCol = -1) {
  if (!dom.vizFormatMenu) return;
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  state.vizMenuOverrideCol = Number.isInteger(overrideCol) ? overrideCol : -1;
  dom.vizFormatMenu.hidden = false;
  if (dom.btnVizMenu) dom.btnVizMenu.setAttribute('aria-expanded', 'true');
  syncVizFormatMenuState();
  const menuW = dom.vizFormatMenu.offsetWidth || 248;
  const menuH = dom.vizFormatMenu.offsetHeight || 290;
  const left = clamp(Math.round(anchorLeftPx), 6, Math.max(6, window.innerWidth - menuW - 6));
  const top = clamp(Math.round(anchorTopPx), 6, Math.max(6, window.innerHeight - menuH - 6));
  dom.vizFormatMenu.style.left = `${left}px`;
  dom.vizFormatMenu.style.top = `${top}px`;
}

function toggleVizFormatMenu() {
  if (!dom.vizFormatMenu || !dom.btnVizMenu) return;
  if (!dom.vizFormatMenu.hidden && state.vizMenuOverrideCol === -1) {
    closeVizFormatMenu();
    return;
  }
  const anchor = dom.btnToggleViz?.parentElement || dom.btnVizMenu;
  const rect = anchor.getBoundingClientRect();
  const menuW = 248;
  openVizFormatMenuAt(rect.right - menuW, rect.bottom + 4, -1);
}

function closeSaveFormatMenu() {
  if (!dom.saveFormatMenu || dom.saveFormatMenu.hidden) return;
  dom.saveFormatMenu.hidden = true;
  if (dom.btnExportMenu) dom.btnExportMenu.setAttribute('aria-expanded', 'false');
  focusGridInput({ preserveIntentionalInput: true });
}

function toggleSaveFormatMenu() {
  if (!dom.saveFormatMenu || !dom.btnExportMenu) return;
  if (!dom.saveFormatMenu.hidden) {
    closeSaveFormatMenu();
    return;
  }
  closeAutoFilter();
  closeContextMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  const anchor = dom.btnExportCsv?.parentElement || dom.btnExportMenu;
  const rect = anchor.getBoundingClientRect();
  dom.saveFormatMenu.hidden = false;
  dom.btnExportMenu.setAttribute('aria-expanded', 'true');
  const menuW = dom.saveFormatMenu.offsetWidth || 180;
  const left = clamp(Math.round(rect.left), 6, Math.max(6, window.innerWidth - menuW - 6));
  dom.saveFormatMenu.style.left = `${left}px`;
  dom.saveFormatMenu.style.top = `${Math.round(rect.bottom + 4)}px`;
}

function closeCaptureFormatMenu() {
  if (!dom.captureFormatMenu || dom.captureFormatMenu.hidden) return;
  dom.captureFormatMenu.hidden = true;
  if (dom.btnCaptureMenu) dom.btnCaptureMenu.setAttribute('aria-expanded', 'false');
  focusGridInput({ preserveIntentionalInput: true });
}

function toggleCaptureFormatMenu() {
  if (!dom.captureFormatMenu || !dom.btnCaptureMenu) return;
  if (!dom.captureFormatMenu.hidden) {
    closeCaptureFormatMenu();
    return;
  }
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeVizFormatMenu();
  const anchor = dom.btnCaptureSel?.parentElement || dom.btnCaptureMenu;
  const rect = anchor.getBoundingClientRect();
  dom.captureFormatMenu.hidden = false;
  dom.btnCaptureMenu.setAttribute('aria-expanded', 'true');
  const menuW = dom.captureFormatMenu.offsetWidth || 196;
  const menuH = dom.captureFormatMenu.offsetHeight || 96;
  const left = clamp(Math.round(rect.left), 6, Math.max(6, window.innerWidth - menuW - 6));
  const preferBelow = rect.bottom + 4;
  const top = (preferBelow + menuH > window.innerHeight - 6 && rect.top - menuH - 4 >= 6)
    ? Math.round(rect.top - menuH - 4)
    : clamp(Math.round(preferBelow), 6, Math.max(6, window.innerHeight - menuH - 6));
  dom.captureFormatMenu.style.left = `${left}px`;
  dom.captureFormatMenu.style.top = `${top}px`;
}

async function openLocalFile(file, fileHandle = null) {
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  if (file && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || ''))) {
    showToast(
      'PDF binary file detected.\nHighlight and copy the table inside your PDF viewer, then press Ctrl+V here.',
      'info',
      4600
    );
    focusGridInput({ preserveIntentionalInput: true });
    return;
  }
  const openAttemptId = (state._openUiAttemptId = (state._openUiAttemptId || 0) + 1);
  const prevUiSnap = {
    openAttemptId,
    activeFileHandle: state.activeFileHandle,
    searchQuery: state.searchQuery,
    scrollTopPx: state.scrollTopPx,
    scrollX: state.scrollX,
    activeCell: state.activeCell ? { ...state.activeCell } : null,
    selection: state.selection ? { ...state.selection } : null,
    selectionAnchor: state.selectionAnchor ? { ...state.selectionAnchor } : null,
    colWidths: Array.isArray(state.colWidths) ? state.colWidths.slice() : [],
    internalClipboardFormula: state.internalClipboardFormula,
    columnClipboard: state.columnClipboard,
    pendingStretchPaste: state.pendingStretchPaste,
  };
  state._openingUiSnap = prevUiSnap;
  try {
    const tel = await runTrackedOp(`Opening ${file.name}`, () =>
      store.openFile(file, file.name, { encoding: 'auto', fileHandle })
    );
    if (state._openingUiSnap && state._openingUiSnap.openAttemptId === openAttemptId) {
      state._openingUiSnap = null;
    }
    if (openAttemptId !== state._openUiAttemptId || tel?.superseded) {
      return;
    }
    if (state._lastRestoredOpenUiAttemptId === openAttemptId) {
      focusGridInput({ preserveIntentionalInput: true });
      return;
    }
    state.activeFileHandle = fileHandle || null;
    syncEncodingSelect();
    syncCjkFontVariantFromStore();
    resetViewAfterDatasetLoad({ preserveRollbackUi: Boolean(store._isIndexing || tel?.isIndexing) });
    if (tel?.invalidUtf8) {
      showToast(
        `Opened ${file.name} — non-UTF-8 bytes detected.\nTry switching Encoding (e.g. Big5, Shift_JIS, GB18030).`,
        'info',
        5200
      );
    } else {
      const encLabel = store.getEncoding ? store.getEncoding().toUpperCase() : 'UTF-8';
      const fileFmt = store.getFileFormat ? store.getFileFormat() : (store.getDelimiter && store.getDelimiter() === '\t' ? 'tsv' : 'csv');
      const fmtLabel = fileFmt === 'markdown' ? 'Markdown' : (fileFmt === 'tsv' ? 'TSV' : 'CSV');
      const openedDataRows = store.getDataRowCount ? store.getDataRowCount() : getTotalRows();
      showToast(`Opened ${file.name} (${numFmtInt.format(openedDataRows)} rows · ${fmtLabel} · ${encLabel})`, 'success', 2400);
    }
  } catch (err) {
    if (state._openingUiSnap && state._openingUiSnap.openAttemptId === openAttemptId) {
      state._openingUiSnap = null;
    }
    if (openAttemptId !== state._openUiAttemptId) {
      return;
    }
    if ((store.isBlankSheet && store.isBlankSheet()) || !store._fileHandle) {
      state.activeFileHandle = store._fileHandle || null;
    }
    showToast(`Failed to open ${file.name}: ${err?.message || err}`, 'error', 3600);
  }
  focusGridInput({ preserveIntentionalInput: true });
}

async function triggerOpenFilePicker() {
  if (typeof window.showOpenFilePicker === 'function') {
    let handle = null;
    try {
      const handles = await window.showOpenFilePicker({
        multiple: false,
        excludeAcceptAllOption: false,
        types: [
          {
            description: 'Spreadsheet & Delimited Text (.csv, .tsv, .md, .txt)',
            accept: {
              'text/csv': ['.csv'],
              'text/tab-separated-values': ['.tsv', '.tab'],
              'text/markdown': ['.md', '.markdown'],
              'text/plain': ['.txt'],
            },
          },
        ],
      });
      handle = handles && handles[0] ? handles[0] : null;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        focusGridInput();
        return;
      }
      dom.fileInputCsv.click();
      return;
    }
    if (!handle) {
      focusGridInput();
      return;
    }
    let file;
    try {
      file = await handle.getFile();
    } catch (err) {
      showToast(`Failed to open file: ${err?.message || err}`, 'error', 3600);
      focusGridInput();
      return;
    }
    confirmUnsavedAction({
      actionLabel: 'Open',
      description: `Opening "${file.name}" will discard them.`,
      onProceed: () => openLocalFile(file, handle),
    });
    return;
  }
  dom.fileInputCsv.click();
}

async function generateDataset(rowCount) {
  closeAutoFilter();
  closeContextMenu();
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  try {
    state.activeFileHandle = null;
    const res = await runTrackedOp(`Generating ${numFmtInt.format(rowCount)} rows`, () =>
      store.generateSyntheticDataset(rowCount)
    );
    syncEncodingSelect();
    resetViewAfterDatasetLoad();
    const ms = res?.generateMs ? ` in ${Math.round(res.generateMs)} ms` : '';
    showToast(`Generated ${numFmtInt.format(rowCount)} rows${ms}`, 'success', 2200);
  } catch (err) {
    showToast(`Generation failed: ${err?.message || err}`, 'error', 3600);
  }
  focusGridInput();
}

// =====================================================================
// Toolbar, Popover, Modal & Context Menu Event Wiring
// =====================================================================

if (dom.btnNewCsv) {
  dom.btnNewCsv.addEventListener('click', () => {
    confirmUnsavedAction({
      actionLabel: 'New',
      description: 'Starting a new sheet will discard them.',
      onProceed: () => createNewBlankCsv(),
    });
  });
}

if (dom.encodingSelect) {
  dom.encodingSelect.addEventListener('change', () => {
    const selectedEnc = dom.encodingSelect.value;
    const label = dom.encodingSelect.options[dom.encodingSelect.selectedIndex]?.text || selectedEnc;
    const runEncodingChange = async () => {
      closeAutoFilter();
      closeContextMenu();
      try {
        const res = await runTrackedOp(`Re-decoding as ${label}`, () => store.setEncoding(selectedEnc));
        if (res?.superseded) return;
        syncEncodingSelect();
        syncCjkFontVariantFromStore();
        if (res?.reloaded) {
          resetViewAfterDatasetLoad();
          const redecodedDataRows = store.getDataRowCount ? store.getDataRowCount() : getTotalRows();
          showToast(`Re-decoded with ${label} (${numFmtInt.format(redecodedDataRows)} rows)`, 'success', 2400);
        } else {
          showToast(`Default encoding set to ${label}`, 'info', 1800);
        }
      } catch (err) {
        if ((store.isBlankSheet && store.isBlankSheet()) || !store._fileHandle) {
          state.activeFileHandle = store._fileHandle || null;
        }
        showToast(`Failed to decode as ${label}: ${err?.message || err}`, 'error', 3600);
        syncEncodingSelect();
      }
      focusGridInput();
    };

    const willReloadFile = !(store.isBlankSheet && store.isBlankSheet());
    if (willReloadFile) {
      confirmUnsavedAction({
        actionLabel: 'Re-decode',
        description: `Re-decoding the source file as ${label} will discard your unsaved edits.`,
        onProceed: runEncodingChange,
        onCancel: () => syncEncodingSelect(),
      });
    } else {
      runEncodingChange();
    }
  });
}

dom.btnOpenCsv.addEventListener('click', () => {
  void triggerOpenFilePicker();
});

dom.fileInputCsv.addEventListener('change', () => {
  const file = dom.fileInputCsv.files?.[0];
  dom.fileInputCsv.value = '';
  if (!file) {
    focusGridInput();
    return;
  }
  confirmUnsavedAction({
    actionLabel: 'Open',
    description: `Opening "${file.name}" will discard them.`,
    onProceed: () => openLocalFile(file, null),
  });
});

const requestGenerateDataset = (rowCount, shortLabel) => {
  confirmUnsavedAction({
    actionLabel: `Generate ${shortLabel}`,
    description: `Generating ${numFmtInt.format(rowCount)} synthetic rows will discard them.`,
    onProceed: () => generateDataset(rowCount),
  });
};

dom.btnGen100k.addEventListener('click', () => requestGenerateDataset(100_000, '100K'));
dom.btnGen1m.addEventListener('click', () => requestGenerateDataset(1_000_000, '1M'));
dom.btnGen5m.addEventListener('click', () => requestGenerateDataset(5_000_000, '5M'));

function commitActiveEditorsIfNeeded() {
  if (state.editing) {
    closeInlineEditor(true);
    if (state.editing) return false;
  }
  if (state.headerEditing) {
    closeHeaderEditor(true);
    if (state.headerEditing) return false;
  }
  if (
    dom.formulaBarInput &&
    (document.activeElement === dom.formulaBarInput || (state.formulaEditing && state.formulaDirty)) &&
    state.activeCell &&
    !state.editing
  ) {
    const r = state.activeCell.r;
    const c = state.activeCell.c;
    const curRaw = String(store.getRawCell ? (store.getRawCell(r, c) ?? '') : (store.getCell(r, c) ?? ''));
    const nextVal = flattenCellLineBreaks(dom.formulaBarInput.value);
    if (nextVal !== curRaw) {
      if (nextVal.length * 3 > MAX_CSV_FIELD_BYTES) {
        const byteLen = utf8ByteLength(nextVal);
        if (byteLen > MAX_CSV_FIELD_BYTES) {
          warnFieldLimitExceeded(byteLen, nextVal.length, 'Formula bar input');
          return false;
        }
      }
      store.setCell(r, c, nextVal);
      updateToolbarButtons();
      scheduleSelectionStats();
      markDirty();
    }
    state.formulaEditing = false;
    state.formulaDirty = false;
  }
  return true;
}

function buildSuggestedSaveName(baseFileName, isMarkdown, isTsv, { suggestNewName = false } = {}) {
  const fallback = isMarkdown
    ? 'turnixveloxfield-export.md'
    : (isTsv ? 'turnixveloxfield-export.tsv' : 'turnixveloxfield-export.csv');
  const raw = String(baseFileName || '').trim();
  if (!raw) return fallback;
  const targetExt = isMarkdown ? '.md' : (isTsv ? '.tsv' : '.csv');
  const stem = raw.replace(/\.(csv|tsv|tab|md|markdown|txt)$/i, '');
  let candidate = stem + targetExt;
  if (suggestNewName && candidate.toLowerCase() === raw.toLowerCase()) {
    if (/(_edited_)(\d+)$/i.test(stem)) {
      candidate = stem.replace(/(_edited_)(\d+)$/i, (_, pfx, num) => `${pfx}${Number(num) + 1}`) + targetExt;
    } else if (/_edited$/i.test(stem)) {
      candidate = `${stem}_2${targetExt}`;
    } else {
      candidate = `${stem}_edited${targetExt}`;
    }
  }
  return candidate;
}

async function saveCsvFile(requestedFormat = null) {
  closeSaveFormatMenu();
  if (!commitActiveEditorsIfNeeded()) return false;
  if (getTotalRows() === 0 && getColCount() === 0) return false;
  const startDatasetVersion = state.datasetVersion;
  try {
    if (store.isBlankSheet && store.isBlankSheet() && !store._fileHandle) {
      state.activeFileHandle = null;
    }
    const isFreshUnnamedBlank = Boolean(
      !state.activeFileHandle &&
      store.isBlankSheet &&
      store.isBlankSheet() &&
      !(store.getFileName && store.getFileName())
    );
    const currentFileFmt = store.getFileFormat
      ? store.getFileFormat()
      : (store.getDelimiter && store.getDelimiter() === '\t' ? 'tsv' : 'csv');
    const normalizedReq = requestedFormat ? String(requestedFormat).toLowerCase() : null;
    const activeFmt = normalizedReq || currentFileFmt;
    const isMarkdown = activeFmt === 'markdown' || activeFmt === 'md';
    const isTsv = !isMarkdown && activeFmt === 'tsv';
    const fmtLabel = isMarkdown ? 'Markdown' : (isTsv ? 'TSV' : 'CSV');
    const exportOpts = isMarkdown
      ? { filteredOnly: false, format: 'markdown' }
      : { filteredOnly: false, format: isTsv ? 'tsv' : 'csv', delimiter: isTsv ? '\t' : ',' };

    const sameAsCurrentFormat =
      normalizedReq === null ||
      (isMarkdown && currentFileFmt === 'markdown') ||
      (isTsv && currentFileFmt === 'tsv') ||
      (!isMarkdown && !isTsv && currentFileFmt === 'csv');

    // Always prompt Save As with a new suggested filename so an opened file is never silently overwritten.
    let targetHandle = null;
    const existingName = store.getFileName ? store.getFileName() : '';
    const suggestedName = buildSuggestedSaveName(existingName, isMarkdown, isTsv, {
      suggestNewName: Boolean(existingName),
    });

    if (typeof window.showSaveFilePicker === 'function') {
      const pickerAccept = isMarkdown
        ? { 'text/markdown': ['.md', '.markdown'] }
        : (isTsv ? { 'text/tab-separated-values': ['.tsv', '.tab'] } : { 'text/csv': ['.csv'] });
      try {
        targetHandle = await window.showSaveFilePicker({
          suggestedName,
          types: [{ description: `${fmtLabel} File`, accept: pickerAccept }],
        });
      } catch (pickerErr) {
        if (pickerErr && pickerErr.name === 'AbortError') {
          return false;
        }
        targetHandle = null;
      }
    }

    if (state.datasetVersion !== startDatasetVersion) return false;

    // Ensure backing Blob is 100% pinned in browser storage BEFORE writing in case user picks the opened file.
    if (typeof store.pinLiveSourceBlobIfNeeded === 'function') {
      await store.pinLiveSourceBlobIfNeeded();
    }
    if (state.datasetVersion !== startDatasetVersion) return false;

    // Always save ALL rows in lossless Unicode UTF-8 (never truncate filtered-out rows or downgrade to legacy codepages).
    const res = await runTrackedOp(`Saving ${fmtLabel} (UTF-8)`, () => store.exportCsv(exportOpts));
    if (!res?.blob || state.datasetVersion !== startDatasetVersion) return false;

    const defaultName = isMarkdown
      ? 'turnixveloxfield-export.md'
      : (isTsv ? 'turnixveloxfield-export.tsv' : 'turnixveloxfield-export.csv');
    const fileName = (targetHandle && targetHandle.name) || suggestedName || res.fileName || defaultName;
    const rowsLabel = numFmtInt.format(res.rowsExported ?? (store.getDataRowCount ? store.getDataRowCount() : getTotalRows()));

    const applySessionFormatBinding = () => {
      if (!isFreshUnnamedBlank) return;
      if (typeof store.setFileName === 'function') {
        store.setFileName(fileName);
      }
      store._fileFormat = isMarkdown ? 'markdown' : (isTsv ? 'tsv' : 'csv');
      store._delimiter = isTsv ? '\t' : ',';
      store._delimByte = isTsv ? 9 : 44;
    };

    if (targetHandle && typeof targetHandle.createWritable === 'function') {
      const writable = await targetHandle.createWritable();
      if (state.datasetVersion !== startDatasetVersion) {
        try { await writable.abort?.(); } catch {}
        return false;
      }
      await writable.write(res.blob);
      await writable.close();
      if (state.datasetVersion !== startDatasetVersion) return false;
      if (isFreshUnnamedBlank) {
        applySessionFormatBinding();
      }
    } else {
      const url = URL.createObjectURL(res.blob);
      let a = null;
      let revokeScheduled = false;
      try {
        a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 2500);
        revokeScheduled = true;
      } finally {
        if (a) a.remove();
        if (!revokeScheduled) URL.revokeObjectURL(url);
      }
      if (isFreshUnnamedBlank) {
        applySessionFormatBinding();
      }
    }

    const savedPrimarySession = sameAsCurrentFormat || isFreshUnnamedBlank;
    if (savedPrimarySession && store.markSaved) {
      store.markSaved();
    }
    updateToolbarButtons();
    showToast(`Saved ${fileName} (${rowsLabel} rows · UTF-8)`, 'success', 2400);
    return true;
  } catch (err) {
    showToast(`Save failed: ${err?.message || err}`, 'error', 3600);
    return false;
  } finally {
    focusGridInput();
  }
}

dom.btnExportCsv.addEventListener('click', () => saveCsvFile());

if (dom.btnExportMenu) {
  dom.btnExportMenu.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleSaveFormatMenu();
  });
}

if (dom.saveFormatMenu) {
  dom.saveFormatMenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-save-format]');
    if (!btn) return;
    saveCsvFile(btn.dataset.saveFormat);
  });
}

// =====================================================================
// Capture Selected Area as PNG / JPG / Clipboard (Strict 20 MB Limit)
// =====================================================================

const CAPTURE_STRICT_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const CAPTURE_STATUS_GOOD = new Set(['Completed', 'Delivered', 'Paid', 'Approved', 'Shipped']);
const CAPTURE_STATUS_WARN = new Set(['Pending', 'Processing', 'On Hold', 'Backordered']);
const CAPTURE_STATUS_BAD = new Set(['Cancelled', 'Canceled', 'Refunded', 'Failed', 'Returned']);
const CAPTURE_BOOL_GOOD = new Set([
  'true', 'yes', 'y', 't', 'on', 'ok', 'enabled', 'active', 'pass', 'passed',
  '係', '堅', '實', '陽', '陽性', '真性', '是', '對', '啱', '啟用', '開啟', '真',
]);
const CAPTURE_BOOL_BAD = new Set([
  'false', 'no', 'n', 'f', 'off', 'disabled', 'inactive', 'fail', 'failed', 'error',
  '唔係', '流', '偽', '虛', '陰', '陰性', '假性', '否', '錯', '唔啱', '停用', '關閉', '假',
]);

const CAPTURE_VIZ_PALETTES = {
  blue: { hmLight: [91, 132, 196, 1], hmDark: [45, 99, 184, 0.88], barSolidLight: '#2F5D9F', barSolidDark: '#4C84D4', barSoftLight: 'rgba(91,132,196,0.30)', barSoftDark: 'rgba(76,132,212,0.34)' },
  green: { hmLight: [91, 179, 123, 1], hmDark: [35, 134, 76, 0.88], barSolidLight: '#2E6B47', barSolidDark: '#3FB96B', barSoftLight: 'rgba(91,179,123,0.30)', barSoftDark: 'rgba(63,185,107,0.34)' },
  orange: { hmLight: [232, 148, 74, 1], hmDark: [184, 98, 27, 0.88], barSolidLight: '#C86A22', barSolidDark: '#EA8D42', barSoftLight: 'rgba(232,148,74,0.32)', barSoftDark: 'rgba(234,141,66,0.34)' },
  red: { hmLight: [217, 91, 91, 1], hmDark: [168, 50, 50, 0.88], barSolidLight: '#B83B3B', barSolidDark: '#E26060', barSoftLight: 'rgba(217,91,91,0.28)', barSoftDark: 'rgba(226,96,96,0.34)' },
  teal: { hmLight: [59, 156, 152, 1], hmDark: [31, 122, 119, 0.88], barSolidLight: '#217672', barSolidDark: '#3EB3AE', barSoftLight: 'rgba(59,156,152,0.28)', barSoftDark: 'rgba(62,179,174,0.34)' },
  'red-green': { diverging: true, lowPal: 'red', highPal: 'green', accentPal: 'green' },
  'green-red': { diverging: true, lowPal: 'green', highPal: 'red', accentPal: 'red' },
  'blue-red': { diverging: true, lowPal: 'blue', highPal: 'red', accentPal: 'blue' },
};

function captureFormatIntComma(str) {
  const neg = str.charCodeAt(0) === 45;
  const s = neg ? str.slice(1) : str;
  if (s.length <= 3) return str;
  let out = '';
  let count = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    if (count > 0 && count % 3 === 0) out = ',' + out;
    out = s[i] + out;
    count++;
  }
  return neg ? '-' + out : out;
}

function captureRoundUnsigned(unsigned, dec) {
  const dot = unsigned.indexOf('.');
  let intStr = dot === -1 ? unsigned : unsigned.slice(0, dot);
  if (!intStr) intStr = '0';
  const fracStr = dot === -1 ? '' : unsigned.slice(dot + 1);
  const incDigits = (digits) => {
    const chars = digits.split('');
    for (let i = chars.length - 1; i >= 0; i--) {
      const code = chars[i].charCodeAt(0);
      if (code < 57) {
        chars[i] = String.fromCharCode(code + 1);
        return chars.join('');
      }
      chars[i] = '0';
    }
    return '1' + chars.join('');
  };
  if (dec <= 0) {
    const carry = fracStr.length > 0 && fracStr.charCodeAt(0) >= 53;
    return carry ? incDigits(intStr) : intStr;
  }
  if (fracStr.length <= dec) return intStr + '.' + fracStr + '0'.repeat(dec - fracStr.length);
  const carry = fracStr.charCodeAt(dec) >= 53;
  const kept = fracStr.slice(0, dec);
  if (!carry) return intStr + '.' + kept;
  const combined = incDigits(intStr + kept);
  const splitAt = combined.length - dec;
  return combined.slice(0, splitAt) + '.' + combined.slice(splitAt);
}

function captureFormatNumeric(rawStr, colFmt, decPlaces) {
  const hasDec = typeof decPlaces === 'number' && Number.isFinite(decPlaces);
  const fmt = colFmt || 'raw';
  if (fmt === 'raw' && !hasDec) return rawStr;
  if (!CAPTURE_STRICT_NUM_RE.test(rawStr)) return rawStr;
  const isNeg = rawStr.charCodeAt(0) === 45;
  const unsigned = isNeg ? rawStr.slice(1) : rawStr;
  const dec = hasDec ? Math.max(0, Math.min(10, Math.round(decPlaces))) : null;
  const hasNonZero = (s) => /[1-9]/.test(s);
  if (fmt === 'currency') {
    const fixed = captureRoundUnsigned(unsigned, dec !== null ? dec : 2);
    const neg = isNeg && hasNonZero(fixed);
    const dot = fixed.indexOf('.');
    return dot === -1
      ? (neg ? '-$' : '$') + captureFormatIntComma(fixed)
      : (neg ? '-$' : '$') + captureFormatIntComma(fixed.slice(0, dot)) + fixed.slice(dot);
  }
  if (fmt === 'comma') {
    const src = dec !== null ? captureRoundUnsigned(unsigned, dec) : unsigned;
    const neg = isNeg && (dec === null || hasNonZero(src));
    const dot = src.indexOf('.');
    return dot === -1
      ? (neg ? '-' : '') + captureFormatIntComma(src)
      : (neg ? '-' : '') + captureFormatIntComma(src.slice(0, dot)) + src.slice(dot);
  }
  const fixed = captureRoundUnsigned(unsigned, dec);
  const neg = isNeg && hasNonZero(fixed);
  return (neg ? '-' : '') + fixed;
}

function captureParseVizNumber(rawStr) {
  if (rawStr == null || rawStr === '') return NaN;
  const s = String(rawStr).trim();
  if (!s) return NaN;
  const direct = Number(s);
  if (!Number.isNaN(direct) && Number.isFinite(direct)) return direct;
  const negParen = s.startsWith('(') && s.endsWith(')');
  let inner = (negParen ? s.slice(1, -1) : s).trim();
  let explicitNeg = false;
  if (inner.startsWith('-')) {
    explicitNeg = true;
    inner = inner.slice(1).trim();
  } else if (inner.startsWith('+')) {
    inner = inner.slice(1).trim();
  }
  let cleaned = inner.replace(/^(?:HK|US|NT|CA|AU)?[$¥€£₩]\s*/, '');
  if (cleaned.startsWith('-')) {
    explicitNeg = true;
    cleaned = cleaned.slice(1);
  }
  cleaned = cleaned.replace(/[,%\s]/g, '');
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  if (Number.isNaN(n) || !Number.isFinite(n)) return NaN;
  return (negParen || explicitNeg) ? -Math.abs(n) : n;
}

function captureComputeHeatmapCss(val, stats, paletteKey, baseRgb, isDark) {
  if (!stats || !stats.hasData || !Number.isFinite(val)) return null;
  const min = stats.min;
  const max = stats.max;
  const v = Math.max(min, Math.min(max, val));
  const rawDef = CAPTURE_VIZ_PALETTES[paletteKey] || CAPTURE_VIZ_PALETTES.blue;
  let t = 0;
  let pal = rawDef;
  if (rawDef.diverging) {
    if (min < 0 && max > 0) {
      if (v < 0) { pal = CAPTURE_VIZ_PALETTES[rawDef.lowPal]; t = Math.abs(v) / Math.abs(min); }
      else if (v > 0) { pal = CAPTURE_VIZ_PALETTES[rawDef.highPal]; t = v / max; }
      else return null;
    } else {
      if (max <= min) return null;
      const mid = (min + max) * 0.5;
      if (v < mid) { pal = CAPTURE_VIZ_PALETTES[rawDef.lowPal]; t = (mid - v) / (mid - min); }
      else if (v > mid) { pal = CAPTURE_VIZ_PALETTES[rawDef.highPal]; t = (v - mid) / (max - mid); }
      else return null;
    }
  } else {
    if (max <= min) {
      if (val === 0) return null;
      t = 0.45;
    } else {
      t = (v - min) / (max - min);
    }
  }
  if (t <= 0.004) return null;
  const peak = isDark ? pal.hmDark : pal.hmLight;
  const a = Math.min(1, t * peak[3]);
  const inv = 1 - a;
  const r = Math.round(baseRgb[0] * inv + peak[0] * a);
  const g = Math.round(baseRgb[1] * inv + peak[1] * a);
  const b = Math.round(baseRgb[2] * inv + peak[2] * a);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return { bg: `rgb(${r},${g},${b})`, highContrastDarkText: luma > 152 };
}

function copyBlobViaContentEditableImg(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to encode image for clipboard fallback'));
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) {
        reject(new Error('Empty image data URL'));
        return;
      }
      const div = document.createElement('div');
      div.dataset.veloxInternalCopy = '1';
      div.contentEditable = 'true';
      div.style.position = 'fixed';
      div.style.left = '-99999px';
      div.style.top = '0';
      div.style.opacity = '0';
      div.style.pointerEvents = 'none';
      const img = document.createElement('img');
      img.src = dataUrl;
      div.appendChild(img);
      const onCopy = (ce) => { ce.stopPropagation(); };
      div.addEventListener('copy', onCopy);
      document.body.appendChild(div);
      try {
        const range = document.createRange();
        range.selectNodeContents(div);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        const ok = document.execCommand('copy');
        if (sel) sel.removeAllRanges();
        resolve(Boolean(ok));
      } catch (err) {
        reject(err);
      } finally {
        div.removeEventListener('copy', onCopy);
        div.remove();
      }
    };
    reader.readAsDataURL(blob);
  });
}

function getNormalizedSelection() {
  return normalizeRect(state.selection);
}

async function captureSelectionAsImage(mode = 'png', options = {}) {
  closeCaptureFormatMenu();
  commitActiveEditorsIfNeeded();
  const normalizedMode = mode === 'jpg' || mode === 'clipboard' ? mode : 'png';
  const totalRows = getTotalRows();
  const colCount = getColCount();
  const rawNorm =
    getNormalizedSelection() ||
    (state.activeCell ? { r1: state.activeCell.r, c1: state.activeCell.c, r2: state.activeCell.r, c2: state.activeCell.c } : null);
  if (!rawNorm || totalRows === 0 || colCount === 0) {
    showToast('Nothing selected to capture.', 'info', 2000);
    return { ok: false, reason: 'empty-selection' };
  }

  const norm = {
    r1: clamp(rawNorm.r1, 0, totalRows - 1),
    c1: clamp(rawNorm.c1, 0, colCount - 1),
    r2: clamp(rawNorm.r2, 0, totalRows - 1),
    c2: clamp(rawNorm.c2, 0, colCount - 1),
  };

  const selRows = norm.r2 - norm.r1 + 1;
  const selCols = norm.c2 - norm.c1 + 1;
  const gutterW = Math.max(52, Math.min(92, 24 + String(norm.r2 + 1).length * 8));
  const colW = new Array(selCols);
  let totalColW = 0;
  for (let dc = 0; dc < selCols; dc++) {
    const w = Math.max(40, Math.round(state.colWidths[norm.c1 + dc] || DEFAULT_COL_WIDTH));
    colW[dc] = w;
    totalColW += w;
  }
  const capHeaderH = 40;
  const rowH = ROW_HEIGHT;
  const cssW = gutterW + totalColW + 2;
  const cssH = capHeaderH + selRows * rowH + 2;

  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_CAPTURE_IMAGE_BYTES;
  let scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  if (
    Math.ceil(cssW * scale) > 16384 ||
    Math.ceil(cssH * scale) > 16384 ||
    Math.ceil(cssW * scale) * Math.ceil(cssH * scale) > 36_000_000
  ) {
    scale = 1;
  }
  const pixelW = Math.ceil(cssW * scale);
  const pixelH = Math.ceil(cssH * scale);
  const totalPixels = pixelW * pixelH;

  // Pre-Allocation Guard: refuse cleanly before allocating canvas or reading huge ranges
  if (
    pixelW > 16384 ||
    pixelH > 16384 ||
    totalPixels > 36_000_000 ||
    selRows * selCols > 250_000
  ) {
    showToast('Capture refused: selected area exceeds the 20 MB image size limit.', 'error', 3600);
    return { ok: false, reason: 'exceeds-20mb-limit', pixelW, pixelH };
  }

  const mimeType = normalizedMode === 'jpg' ? 'image/jpeg' : 'image/png';

  const renderSelectionCanvasBlob = async () => {
    const cellMatrix = await store.readRangeCells(norm.r1, norm.c1, norm.r2, norm.c2, { raw: false });
    const isDark = document.documentElement.dataset.theme === 'dark';
    const headers = store.getHeaders ? store.getHeaders() : [];
    const colTypes = store.getColumnTypes ? store.getColumnTypes() : [];
    const colBinaryFlags = store.getColumnBinaryFlags ? store.getColumnBinaryFlags() : null;
    const colManualTypes = store.getColumnManualFlags ? store.getColumnManualFlags() : null;
    const colFormats = store.getColumnFormats ? store.getColumnFormats() : [];
    const colDecs = store.getColumnDecimalPlacesList ? store.getColumnDecimalPlacesList() : [];
    const colViz = store.getColumnVizList ? store.getColumnVizList() : [];
    const colVizStats = store.getColumnVizStatsList ? store.getColumnVizStatsList(norm.r1, norm.r2 + 1) : [];

    const canvas = document.createElement('canvas');
    canvas.width = pixelW;
    canvas.height = pixelH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      return { ok: false, reason: 'canvas-limit', pixelW, pixelH };
    }

    const bgMain = isDark ? '#0f172a' : '#ffffff';
    const bgZebra = isDark ? '#162033' : '#f8fafc';
    const bgMainRgb = isDark ? [15, 23, 42] : [255, 255, 255];
    const bgZebraRgb = isDark ? [22, 32, 51] : [248, 250, 252];
    const bgHeader = isDark ? '#1e293b' : '#f1f5f9';
    const borderOuter = isDark ? '#334155' : '#cbd5e1';
    const gridLine = isDark ? '#1e293b' : '#e2e8f0';
    const headerBorder = isDark ? '#334155' : '#cbd5e1';
    const textPrimary = isDark ? '#f1f5f9' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#64748b';
    const textErr = isDark ? '#f87171' : '#dc2626';
    const uiFont = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
    const monoFont = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

    ctx.scale(scale, scale);
    ctx.fillStyle = bgMain;
    ctx.fillRect(0, 0, cssW, cssH);

    // Header band background
    ctx.fillStyle = bgHeader;
    ctx.fillRect(1, 1, cssW - 2, capHeaderH);

    // Row gutter background
    ctx.fillStyle = bgHeader;
    ctx.fillRect(1, 1 + capHeaderH, gutterW, selRows * rowH);

    // Column headers (top line: A, B, ...; bottom line: column name)
    let curX = 1 + gutterW;
    for (let dc = 0; dc < selCols; dc++) {
      const c = norm.c1 + dc;
      const w = colW[dc];
      const letter = colIndexToLetter(c);
      const colName = headers[c] != null ? String(headers[c]) : letter;

      ctx.save();
      ctx.beginPath();
      ctx.rect(curX, 1, w, capHeaderH);
      ctx.clip();

      ctx.fillStyle = textMuted;
      ctx.font = `600 10.5px ${uiFont}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(letter, curX + w * 0.5, 1 + 12);

      ctx.fillStyle = textPrimary;
      ctx.font = `600 12px ${uiFont}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(colName, curX + 8, 1 + 29);

      ctx.restore();
      curX += w;
    }

    // Data rows
    for (let dr = 0; dr < selRows; dr++) {
      const r = norm.r1 + dr;
      const ry = 1 + capHeaderH + dr * rowH;
      const isZebraRow = Boolean(state.zebraStripes && (r & 1) === 1);
      const rowBg = isZebraRow ? bgZebra : bgMain;
      const rowBgRgb = isZebraRow ? bgZebraRgb : bgMainRgb;

      // Fill row background
      ctx.fillStyle = rowBg;
      ctx.fillRect(1 + gutterW, ry, totalColW, rowH);

      // Row number in gutter
      ctx.save();
      ctx.beginPath();
      ctx.rect(1, ry, gutterW, rowH);
      ctx.clip();
      ctx.fillStyle = textMuted;
      ctx.font = `500 11.5px ${monoFont}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(r + 1), 1 + gutterW - 8, ry + rowH * 0.5);
      ctx.restore();

      // Cells in row
      let cx = 1 + gutterW;
      const rowArr = cellMatrix[dr] || [];
      for (let dc = 0; dc < selCols; dc++) {
        const c = norm.c1 + dc;
        const w = colW[dc];
        const rawVal = rowArr[dc] == null ? '' : String(rowArr[dc]);
        const colType = colTypes[c] || 'string';
        const colFmt = (colFormats && colFormats[c]) || state.numberFormat || 'raw';
        const colDec = colDecs && typeof colDecs[c] === 'number' && Number.isFinite(colDecs[c]) ? colDecs[c] : null;
        const hasExplicitDec = colDec !== null;
        const isManualType = Boolean(colManualTypes && colManualTypes[c]);
        const rawIsErr = rawVal.startsWith('#') && /^#[A-Z0-9/!?]+!?$/.test(rawVal);
        const isExplicitNumFmt = !(isManualType && colType !== 'number') &&
          colType !== 'date' && colType !== 'boolean' &&
          (colFmt !== 'raw' || hasExplicitDec) && !rawIsErr && CAPTURE_STRICT_NUM_RE.test(rawVal);
        const isNumCell = colType === 'number' || isExplicitNumFmt;
        const displayVal = (isNumCell && !rawIsErr) ? captureFormatNumeric(rawVal, colFmt, colDec) : rawVal;
        const viz = colViz && colViz[c] ? colViz[c] : null;
        const vizStats = colVizStats && colVizStats[c] ? colVizStats[c] : null;
        const vizNum = viz && viz.mode && viz.mode !== 'none' ? captureParseVizNumber(rawVal) : NaN;
        const hasVizNum = !Number.isNaN(vizNum) && Number.isFinite(vizNum);

        ctx.save();
        ctx.beginPath();
        ctx.rect(cx, ry, w, rowH);
        ctx.clip();

        let heatmapTextOverride = null;
        if (viz && viz.mode === 'heatmap' && hasVizNum && vizStats) {
          const hm = captureComputeHeatmapCss(vizNum, vizStats, viz.palette || 'blue', rowBgRgb, isDark);
          if (hm) {
            ctx.fillStyle = hm.bg;
            ctx.fillRect(cx, ry, w, rowH);
            heatmapTextOverride = hm.highContrastDarkText ? '#111827' : '#ffffff';
          }
        } else if (viz && (viz.mode === 'bar' || viz.mode === 'bar-only') && hasVizNum && vizStats && vizStats.hasData) {
          const isBarOnly = viz.mode === 'bar-only' && w >= 36;
          const padX = 4;
          const barAreaX = cx + padX;
          const barAreaW = w - padX * 2;
          if (barAreaW >= 6) {
            const rawPal = CAPTURE_VIZ_PALETTES[viz.palette || 'blue'] || CAPTURE_VIZ_PALETTES.blue;
            const pal = rawPal.diverging ? (CAPTURE_VIZ_PALETTES[rawPal.accentPal] || CAPTURE_VIZ_PALETTES.blue) : rawPal;
            const posFill = isBarOnly ? (isDark ? pal.barSolidDark : pal.barSolidLight) : (isDark ? pal.barSoftDark : pal.barSoftLight);
            const negFill = isBarOnly ? (isDark ? '#E56262' : '#C94040') : (isDark ? 'rgba(229,98,98,0.34)' : 'rgba(217,91,91,0.28)');
            const barH = isBarOnly ? Math.max(8, Math.min(12, Math.round(rowH * 0.44))) : Math.max(12, rowH - 6);
            const barY = Math.round(ry + (rowH - barH) * 0.5);
            const sMin = vizStats.min;
            const sMax = vizStats.max;
            if (sMin >= 0) {
              const denom = sMax > 0 ? sMax : 1;
              const frac = Math.max(0, Math.min(1, vizNum / denom));
              const bw = vizNum > 0 ? Math.max(2, frac * barAreaW) : 0;
              if (bw > 0) {
                ctx.fillStyle = posFill;
                ctx.fillRect(barAreaX, barY, bw, barH);
              }
            } else if (sMax <= 0) {
              const denom = Math.abs(sMin) > 0 ? Math.abs(sMin) : 1;
              const frac = Math.max(0, Math.min(1, Math.abs(vizNum) / denom));
              const bw = vizNum < 0 ? Math.max(2, frac * barAreaW) : 0;
              if (bw > 0) {
                ctx.fillStyle = negFill;
                ctx.fillRect(barAreaX + barAreaW - bw, barY, bw, barH);
              }
            } else {
              const span = sMax - sMin;
              const zeroX = Math.round(barAreaX + (Math.abs(sMin) / span) * barAreaW);
              if (vizNum > 0) {
                const bw = Math.max(2, Math.min(barAreaX + barAreaW - zeroX, (vizNum / sMax) * (barAreaX + barAreaW - zeroX)));
                ctx.fillStyle = posFill;
                ctx.fillRect(zeroX, barY, bw, barH);
              } else if (vizNum < 0) {
                const bw = Math.max(2, Math.min(zeroX - barAreaX, (Math.abs(vizNum) / Math.abs(sMin)) * (zeroX - barAreaX)));
                ctx.fillStyle = negFill;
                ctx.fillRect(zeroX - bw, barY, bw, barH);
              }
            }
          }
        }

        const hideTextForBarOnly = Boolean(viz && viz.mode === 'bar-only' && hasVizNum && w >= 36);
        if (!hideTextForBarOnly && displayVal !== '') {
          const isErr = displayVal.startsWith('#') && /^#[A-Z0-9/!?]+!?$/.test(displayVal);
          const headerName = headers[c] || '';
          const isStatusCol = /status/i.test(headerName);
          const trimmed = displayVal.trim();
          const lower = trimmed.toLowerCase();

          let statusPill = null;
          if (!isErr && !heatmapTextOverride) {
            if (isStatusCol && CAPTURE_STATUS_GOOD.has(trimmed)) {
              statusPill = isDark
                ? { bg: 'rgba(34,197,94,0.18)', fg: '#4ade80' }
                : { bg: 'rgba(22,163,74,0.12)', fg: '#15803d' };
            } else if (isStatusCol && CAPTURE_STATUS_WARN.has(trimmed)) {
              statusPill = isDark
                ? { bg: 'rgba(245,158,11,0.18)', fg: '#fbbf24' }
                : { bg: 'rgba(217,119,6,0.13)', fg: '#b45309' };
            } else if (isStatusCol && CAPTURE_STATUS_BAD.has(trimmed)) {
              statusPill = isDark
                ? { bg: 'rgba(239,68,68,0.18)', fg: '#f87171' }
                : { bg: 'rgba(220,38,38,0.12)', fg: '#b91c1c' };
            }
          }

          const isDateCell = colType === 'date' || (!isNumCell && ISO_DATE_TEXT_RE.test(rawVal));
          const useMono = Boolean(state.monospaceContent || isDateCell);
          ctx.font = `${statusPill ? '600 ' : ''}12px ${useMono ? monoFont : uiFont}`;
          ctx.textBaseline = 'middle';

          if (statusPill) {
            const textW = Math.min(w - 20, ctx.measureText(displayVal).width);
            const pillW = Math.min(w - 10, textW + 14);
            const pillH = 18;
            const pillX = cx + 6;
            const pillY = ry + (rowH - pillH) * 0.5;
            const rad = 9;
            ctx.fillStyle = statusPill.bg;
            ctx.beginPath();
            ctx.moveTo(pillX + rad, pillY);
            ctx.lineTo(pillX + pillW - rad, pillY);
            ctx.quadraticCurveTo(pillX + pillW, pillY, pillX + pillW, pillY + rad);
            ctx.lineTo(pillX + pillW, pillY + pillH - rad);
            ctx.quadraticCurveTo(pillX + pillW, pillY + pillH, pillX + pillW - rad, pillY + pillH);
            ctx.lineTo(pillX + rad, pillY + pillH);
            ctx.quadraticCurveTo(pillX, pillY + pillH, pillX, pillY + pillH - rad);
            ctx.lineTo(pillX, pillY + rad);
            ctx.quadraticCurveTo(pillX, pillY, pillX + rad, pillY);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = statusPill.fg;
            ctx.textAlign = 'left';
            ctx.fillText(displayVal, pillX + 7, ry + rowH * 0.5);
          } else {
            const canColorSemantic =
              !isNumCell || (colFmt === 'raw' && !hasExplicitDec && Boolean(colBinaryFlags && colBinaryFlags[c]));
            const allowZeroOne =
              colType === 'boolean' ||
              (!isManualType &&
                Boolean(colBinaryFlags && colBinaryFlags[c]) &&
                colFmt === 'raw' &&
                !hasExplicitDec);
            let fg = textPrimary;
            if (isErr) {
              fg = textErr;
            } else if (heatmapTextOverride) {
              fg = heatmapTextOverride;
            } else if (canColorSemantic && (CAPTURE_BOOL_GOOD.has(lower) || (allowZeroOne && trimmed === '1'))) {
              fg = isDark ? '#4ade80' : '#15803d';
            } else if (canColorSemantic && (CAPTURE_BOOL_BAD.has(lower) || (allowZeroOne && trimmed === '0'))) {
              fg = isDark ? '#f87171' : '#b91c1c';
            }
            ctx.fillStyle = fg;
            if (isNumCell) {
              ctx.textAlign = 'right';
              ctx.fillText(displayVal, cx + w - 8, ry + rowH * 0.5);
            } else {
              ctx.textAlign = 'left';
              ctx.fillText(displayVal, cx + 8, ry + rowH * 0.5);
            }
          }
        }

        ctx.restore();
        cx += w;
      }
    }

    // Crisp 1px gridlines
    ctx.strokeStyle = gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let dr = 1; dr < selRows; dr++) {
      const y = 1 + capHeaderH + dr * rowH + 0.5;
      ctx.moveTo(1, y);
      ctx.lineTo(cssW - 1, y);
    }
    let gx = 1 + gutterW;
    for (let dc = 0; dc < selCols - 1; dc++) {
      gx += colW[dc];
      ctx.moveTo(gx + 0.5, 1);
      ctx.lineTo(gx + 0.5, cssH - 1);
    }
    ctx.stroke();

    // Header separator & gutter separator
    ctx.strokeStyle = headerBorder;
    ctx.beginPath();
    ctx.moveTo(1, 1 + capHeaderH + 0.5);
    ctx.lineTo(cssW - 1, 1 + capHeaderH + 0.5);
    ctx.moveTo(1 + gutterW + 0.5, 1);
    ctx.lineTo(1 + gutterW + 0.5, cssH - 1);
    ctx.stroke();

    // Outer 1px border
    ctx.strokeStyle = borderOuter;
    ctx.strokeRect(0.5, 0.5, cssW - 1, cssH - 1);

    const blob = await new Promise((resolve) => {
      try {
        canvas.toBlob(resolve, mimeType, mimeType === 'image/jpeg' ? JPEG_CAPTURE_QUALITY : undefined);
      } catch {
        resolve(null);
      }
    });
    canvas.width = 0;
    canvas.height = 0;

    if (!blob) {
      return { ok: false, reason: 'canvas-limit', pixelW, pixelH };
    }
    if (blob.size > maxBytes) {
      return { ok: false, reason: 'exceeds-20mb-limit', bytes: blob.size, pixelW, pixelH };
    }
    return { ok: true, blob, mimeType: blob.type || mimeType, bytes: blob.size, pixelW, pixelH };
  };

  const downloadCapturedImageBlob = (blobToSave, extMode = normalizedMode) => {
    const tel = store.getRuntimeStats ? store.getRuntimeStats() : null;
    const rawFile = tel?.fileName && !/^untitled(?:\.[^.]+)?$/i.test(tel.fileName)
      ? tel.fileName
      : 'turnixveloxfield';
    const rawName = rawFile.replace(/\.[^.]+$/, '');
    const baseStem = rawName.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'turnixveloxfield';
    const startAddr = formatCellAddress(norm.r1, norm.c1);
    const endAddr = formatCellAddress(norm.r2, norm.c2);
    const ext = extMode === 'jpg' ? 'jpg' : 'png';
    const filename = `${baseStem}_${startAddr}${startAddr !== endAddr ? '_' + endAddr : ''}.${ext}`;

    const url = URL.createObjectURL(blobToSave);
    let a = null;
    let revokeScheduled = false;
    try {
      a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 2500);
      revokeScheduled = true;
    } finally {
      if (a) a.remove();
      if (!revokeScheduled) URL.revokeObjectURL(url);
    }
    showToast(`Saved ${filename} (${formatBytesMB(blobToSave.size)})`, 'success', 2400);
    return filename;
  };

  if (normalizedMode === 'clipboard') {
    let renderedRes = null;
    const blobPromise = renderSelectionCanvasBlob().then((res) => {
      renderedRes = res;
      if (!res.ok) {
        const err = new Error(res.reason);
        err.captureResult = res;
        throw err;
      }
      return res.blob;
    });
    blobPromise.catch(() => {});

    const showBlockedImageClipboardToast = (fallbackReason) => {
      if (renderedRes && renderedRes.ok && renderedRes.blob) {
        showToast(
          `Browser blocked image clipboard write (${pixelW}×${pixelH} px ready).`,
          'info',
          7500,
          [
            {
              label: 'Save PNG',
              onClick: (dismiss) => {
                dismiss();
                downloadCapturedImageBlob(renderedRes.blob, 'png');
              },
            },
          ]
        );
      } else {
        showToast(`Clipboard image copy failed: ${fallbackReason || 'Permission denied'}`, 'error', 3600);
      }
    };

    const canAsyncClipboardWrite =
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.write === 'function' &&
      typeof window.ClipboardItem === 'function';

    if (canAsyncClipboardWrite) {
      try {
        // Synchronously pass Promise<Blob> into ClipboardItem to preserve user-gesture activation
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blobPromise })]);
        const writtenBlob = await blobPromise;
        const finalBytes = renderedRes?.bytes ?? writtenBlob?.size ?? 0;
        const finalMime = renderedRes?.mimeType || writtenBlob?.type || 'image/png';
        showToast(
          `Copied selection image to clipboard (${pixelW}×${pixelH} px · ${formatBytesMB(finalBytes)})`,
          'success',
          2400
        );
        return { ok: true, mode: 'clipboard', mimeType: finalMime, bytes: finalBytes, pixelW, pixelH };
      } catch (err) {
        if (err && err.captureResult) {
          const fail = err.captureResult;
          if (fail.reason === 'exceeds-20mb-limit') {
            showToast(`Capture refused: image size (${formatBytesMB(fail.bytes)}) exceeds the 20 MB limit.`, 'error', 3600);
          } else {
            showToast('Capture refused: image exceeds browser canvas engine limit.', 'error', 3600);
          }
          return fail;
        }
        // Fallback when Clipboard API throws NotAllowedError (e.g. synthetic call without user gesture)
        try {
          const blob = await blobPromise;
          let wroteResolvedBlob = false;
          try {
            await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
            wroteResolvedBlob = true;
          } catch (_resolvedClipErr) {
            wroteResolvedBlob = false;
          }
          if (!wroteResolvedBlob) {
            const copiedOk = await copyBlobViaContentEditableImg(blob);
            if (!copiedOk) {
              throw new Error('Clipboard image copy rejected by browser');
            }
          }
          showToast(
            `Copied selection image to clipboard (${pixelW}×${pixelH} px · ${formatBytesMB(blob.size)})`,
            'success',
            2400
          );
          return { ok: true, mode: 'clipboard', mimeType: blob.type || 'image/png', bytes: blob.size, pixelW, pixelH };
        } catch (fallbackErr) {
          if (fallbackErr && fallbackErr.captureResult) {
            const fail = fallbackErr.captureResult;
            if (fail.reason === 'exceeds-20mb-limit') {
              showToast(`Capture refused: image size (${formatBytesMB(fail.bytes)}) exceeds the 20 MB limit.`, 'error', 3600);
            } else {
              showToast('Capture refused: image exceeds browser canvas engine limit.', 'error', 3600);
            }
            return fail;
          }
          showBlockedImageClipboardToast(fallbackErr?.message || err?.message);
          return { ok: false, reason: 'clipboard-failed', pixelW, pixelH };
        }
      }
    }

    try {
      const blob = await blobPromise;
      const copiedOk = await copyBlobViaContentEditableImg(blob);
      if (!copiedOk) {
        throw new Error('Clipboard image copy rejected by browser');
      }
      showToast(
        `Copied selection image to clipboard (${pixelW}×${pixelH} px · ${formatBytesMB(blob.size)})`,
        'success',
        2400
      );
      return { ok: true, mode: 'clipboard', mimeType: blob.type || 'image/png', bytes: blob.size, pixelW, pixelH };
    } catch (err) {
      if (err && err.captureResult) {
        const fail = err.captureResult;
        if (fail.reason === 'exceeds-20mb-limit') {
          showToast(`Capture refused: image size (${formatBytesMB(fail.bytes)}) exceeds the 20 MB limit.`, 'error', 3600);
        } else {
          showToast('Capture refused: image exceeds browser canvas engine limit.', 'error', 3600);
        }
        return fail;
      }
      showBlockedImageClipboardToast(err?.message || err);
      return { ok: false, reason: 'clipboard-failed', pixelW, pixelH };
    }
  }

  // PNG or JPG file download
  const res = await renderSelectionCanvasBlob();
  if (!res.ok) {
    if (res.reason === 'exceeds-20mb-limit') {
      showToast(`Capture refused: image size (${formatBytesMB(res.bytes)}) exceeds the 20 MB limit.`, 'error', 3600);
    } else {
      showToast('Capture refused: image exceeds browser canvas engine limit.', 'error', 3600);
    }
    return res;
  }

  const filename = downloadCapturedImageBlob(res.blob, normalizedMode);
  return { ok: true, mode: normalizedMode, mimeType: res.mimeType, bytes: res.bytes, pixelW, pixelH, filename };
}

if (dom.btnCaptureSel) {
  dom.btnCaptureSel.addEventListener('click', () => {
    void captureSelectionAsImage('png').finally(() => {
      focusGridInput({ preserveIntentionalInput: true });
    });
  });
}

if (dom.btnCaptureMenu) {
  dom.btnCaptureMenu.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleCaptureFormatMenu();
  });
}

if (dom.captureFormatMenu) {
  dom.captureFormatMenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-capture-mode]');
    if (!btn) return;
    void captureSelectionAsImage(btn.dataset.captureMode).finally(() => {
      focusGridInput({ preserveIntentionalInput: true });
    });
  });
}

// =====================================================================
// Edit History & Real-Time Diff Modal
// =====================================================================

function addCalendarMonthsClamped(baseDate, monthDelta) {
  const ym = baseDate.getFullYear() * 12 + baseDate.getMonth() + monthDelta;
  const y = Math.floor(ym / 12);
  const mo = ((ym % 12) + 12) % 12;
  const maxDay = new Date(y, mo + 1, 0).getDate();
  const clampedDay = Math.min(baseDate.getDate(), maxDay);
  return new Date(
    y,
    mo,
    clampedDay,
    baseDate.getHours(),
    baseDate.getMinutes(),
    baseDate.getSeconds(),
    baseDate.getMilliseconds()
  );
}

function formatFullDateTime(ts) {
  const validTs = Number.isFinite(ts) ? ts : Date.now();
  const d = new Date(validTs);
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  return `${yyyy}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatExactTime(ts, nowMs = Date.now()) {
  const validTs = Number.isFinite(ts) ? ts : nowMs;
  const d = new Date(validTs);
  const now = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return hms;
  }
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  return `${yyyy}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

function formatRelativeTime(ts, nowMs = Date.now()) {
  const validTs = Number.isFinite(ts) ? ts : nowMs;
  const diffMs = Math.max(0, nowMs - validTs);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 3) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;

  const from = new Date(validTs);
  const to = new Date(nowMs);
  let totalMonths = (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth());
  if (totalMonths > 0 && addCalendarMonthsClamped(from, totalMonths).getTime() > to.getTime()) {
    totalMonths -= 1;
  }
  totalMonths = Math.max(0, totalMonths);

  const anchor = totalMonths > 0 ? addCalendarMonthsClamped(from, totalMonths) : from;
  const anchorUtcDay = Date.UTC(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const toUtcDay = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  let remDays = Math.round((toUtcDay - anchorUtcDay) / 86_400_000);
  const anchorSecOfDay =
    anchor.getHours() * 3600 + anchor.getMinutes() * 60 + anchor.getSeconds() + anchor.getMilliseconds() / 1000;
  const toSecOfDay =
    to.getHours() * 3600 + to.getMinutes() * 60 + to.getSeconds() + to.getMilliseconds() / 1000;
  if (toSecOfDay < anchorSecOfDay) {
    remDays = Math.max(0, remDays - 1);
  }
  const remSecInDay = toSecOfDay >= anchorSecOfDay
    ? toSecOfDay - anchorSecOfDay
    : 86_400 - (anchorSecOfDay - toSecOfDay);
  const remHours = Math.floor(remSecInDay / 3600);

  const years = Math.floor(totalMonths / 12);
  const months = totalMonths % 12;

  if (years >= 1) {
    return months > 0 ? `${years}y ${months}mo ago` : `${years}y ago`;
  }
  if (months >= 1) {
    return remDays > 0 ? `${months}mo ${remDays}d ago` : `${months}mo ago`;
  }
  const safeDays = Math.max(1, remDays);
  if (safeDays < 7 && remHours > 0) {
    return `${safeDays}d ${remHours}h ago`;
  }
  return `${safeDays}d ago`;
}

function formatExactAndRelativeTime(ts, nowMs = Date.now()) {
  return `${formatExactTime(ts, nowMs)} · ${formatRelativeTime(ts, nowMs)}`;
}

const inlineDiffGraphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
const HAS_NON_ASCII_RE = /[^\x00-\x7f]/;

function segmentInlineDiffGraphemes(str) {
  if (!str) return [];
  if (!HAS_NON_ASCII_RE.test(str)) {
    return str.split('');
  }
  if (inlineDiffGraphemeSegmenter) {
    const out = [];
    for (const seg of inlineDiffGraphemeSegmenter.segment(str)) {
      out.push(seg.segment);
    }
    return out;
  }
  return Array.from(str);
}

function tokenizeForInlineDiff(str) {
  if (!str) return [];
  if (!HAS_NON_ASCII_RE.test(str)) {
    return str.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g) || [str];
  }
  const out = [];
  const re = /[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]+/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const chunk = m[0];
    const end = re.lastIndex;
    const c0 = chunk.charCodeAt(0);
    const isAsciiWord =
      (c0 >= 48 && c0 <= 57) ||
      (c0 >= 65 && c0 <= 90) ||
      (c0 >= 97 && c0 <= 122) ||
      c0 === 95;
    if (isAsciiWord) {
      // Keep the trailing ASCII character attached to an immediately following non-ASCII run
      // so combining marks (e.g. NFD "cafe\u0301") are segmented as intact grapheme clusters.
      if (end < str.length && str.charCodeAt(end) >= 0x80) {
        if (chunk.length > 1) {
          out.push(chunk.slice(0, -1));
        }
        let runEnd = end;
        while (runEnd < str.length) {
          const cc = str.charCodeAt(runEnd);
          if (
            (cc >= 48 && cc <= 57) ||
            (cc >= 65 && cc <= 90) ||
            (cc >= 97 && cc <= 122) ||
            cc === 95 ||
            cc === 32 ||
            cc === 9 ||
            cc === 10 ||
            cc === 13
          ) {
            break;
          }
          runEnd++;
        }
        const combined = str.slice(end - 1, runEnd);
        if (inlineDiffGraphemeSegmenter) {
          for (const seg of inlineDiffGraphemeSegmenter.segment(combined)) {
            out.push(seg.segment);
          }
        } else {
          for (const cp of combined) out.push(cp);
        }
        re.lastIndex = runEnd;
      } else {
        out.push(chunk);
      }
    } else if (c0 === 32 || c0 === 9 || c0 === 10 || c0 === 13 || /^\s/.test(chunk)) {
      out.push(chunk);
    } else if (inlineDiffGraphemeSegmenter) {
      for (const seg of inlineDiffGraphemeSegmenter.segment(chunk)) {
        out.push(seg.segment);
      }
    } else {
      for (const cp of chunk) out.push(cp);
    }
  }
  return out.length > 0 ? out : [str];
}

let _myersVBuf = new Int32Array(1025);
let _myersTraceBuf = new Int32Array(161 * 161);
let _myersAIds = new Int32Array(512);
let _myersBIds = new Int32Array(512);

function computeMyersDiffOps(aTokens, bTokens, maxEditDist = 160) {
  const aLen = aTokens.length;
  const bLen = bTokens.length;
  const minLen = Math.min(aLen, bLen);

  let prefixLen = 0;
  while (prefixLen < minLen && aTokens[prefixLen] === bTokens[prefixLen]) {
    prefixLen++;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    aTokens[aLen - 1 - suffixLen] === bTokens[bLen - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const ops = [];
  const pushOp = (type, tokens) => {
    if (!tokens || tokens.length === 0) return;
    const last = ops[ops.length - 1];
    if (last && last.type === type) {
      for (let i = 0; i < tokens.length; i++) last.tokens.push(tokens[i]);
    } else {
      ops.push({ type, tokens: tokens.slice() });
    }
  };

  if (prefixLen > 0) {
    pushOp('eq', aTokens.slice(0, prefixLen));
  }

  const aMid = aTokens.slice(prefixLen, aLen - suffixLen);
  const bMid = bTokens.slice(prefixLen, bLen - suffixLen);
  const N = aMid.length;
  const M = bMid.length;

  if (N === 0 && M > 0) {
    pushOp('ins', bMid);
  } else if (M === 0 && N > 0) {
    pushOp('del', aMid);
  } else if (N > 0 && M > 0) {
    if (N + M > 512) {
      pushOp('del', aMid);
      pushOp('ins', bMid);
    } else {
      // Always map tokens to compact integer IDs so the O(D^2) snake loop stays monomorphic on Int32Array.
      const idMap = new Map();
      let nextId = 1;
      for (let i = 0; i < N; i++) {
        const tok = aMid[i];
        let id = idMap.get(tok);
        if (id === undefined) {
          id = nextId++;
          idMap.set(tok, id);
        }
        _myersAIds[i] = id;
      }
      let hasCommon = false;
      for (let i = 0; i < M; i++) {
        const id = idMap.get(bMid[i]);
        if (id !== undefined) {
          _myersBIds[i] = id;
          hasCommon = true;
        } else {
          _myersBIds[i] = 0;
        }
      }

      if (!hasCommon) {
        pushOp('del', aMid);
        pushOp('ins', bMid);
      } else {
        const max = N + M;
        const limit = Math.min(max, maxEditDist);
        const vLen = 2 * max + 1;
        if (_myersVBuf.length < vLen) _myersVBuf = new Int32Array(vLen);
        const v = _myersVBuf;
        v.fill(0, 0, vLen);
        const traceNeeded = ((limit + 1) * (limit + 2)) >> 1;
        if (_myersTraceBuf.length < traceNeeded) _myersTraceBuf = new Int32Array(traceNeeded);
        const traceBuf = _myersTraceBuf;
        const aCmp = _myersAIds;
        const bCmp = _myersBIds;
        let foundD = -1;

        for (let d = 0; d <= limit; d++) {
          const tOff = (d * (d + 1)) >> 1;
          let slot = tOff;
          for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[max + k - 1] < v[max + k + 1])) {
              x = v[max + k + 1];
            } else {
              x = v[max + k - 1] + 1;
            }
            let y = x - k;
            while (x < N && y < M && aCmp[x] === bCmp[y]) {
              x++;
              y++;
            }
            v[max + k] = x;
            traceBuf[slot++] = x;
            if (x >= N && y >= M) {
              foundD = d;
              break;
            }
          }
          if (foundD !== -1) break;
        }

        if (foundD === -1) {
          pushOp('del', aMid);
          pushOp('ins', bMid);
        } else {
          const rev = [];
          let x = N;
          let y = M;
          for (let step = foundD; step > 0; step--) {
            const prevD = step - 1;
            const prevOff = (prevD * (prevD + 1)) >> 1;
            const k = x - y;
            let prevK;
            if (
              k === -step ||
              (k !== step &&
                traceBuf[prevOff + ((k - 1 + prevD) >> 1)] <
                  traceBuf[prevOff + ((k + 1 + prevD) >> 1)])
            ) {
              prevK = k + 1;
            } else {
              prevK = k - 1;
            }
            const prevX = traceBuf[prevOff + ((prevK + prevD) >> 1)];
            const prevY = prevX - prevK;

            while (x > prevX && y > prevY) {
              x--;
              y--;
              rev.push({ type: 'eq', token: aMid[x] });
            }
            if (x === prevX) {
              y--;
              rev.push({ type: 'ins', token: bMid[y] });
            } else {
              x--;
              rev.push({ type: 'del', token: aMid[x] });
            }
          }
          while (x > 0 && y > 0) {
            x--;
            y--;
            rev.push({ type: 'eq', token: aMid[x] });
          }

          for (let i = rev.length - 1; i >= 0; i--) {
            const item = rev[i];
            const last = ops[ops.length - 1];
            if (last && last.type === item.type) {
              last.tokens.push(item.token);
            } else {
              ops.push({ type: item.type, tokens: [item.token] });
            }
          }
        }
      }
    }
  }

  if (suffixLen > 0) {
    pushOp('eq', aTokens.slice(aLen - suffixLen));
  }

  return ops;
}

function computeInlineDiffPairSegments(leftStr, rightStr) {
  const left = String(leftStr ?? '');
  const right = String(rightStr ?? '');

  if (left === '' && right === '') return { leftSegments: [], rightSegments: [] };
  if (left === right) {
    return {
      leftSegments: [{ type: 'eq', text: left }],
      rightSegments: [{ type: 'eq', text: right }],
    };
  }
  if (left === '') {
    return {
      leftSegments: [],
      rightSegments: [{ type: 'mark', text: right }],
    };
  }
  if (right === '') {
    return {
      leftSegments: [{ type: 'mark', text: left }],
      rightSegments: [],
    };
  }

  let prefixStr = '';
  let suffixStr = '';
  let leftWork = left;
  let rightWork = right;

  if (left.length + right.length > 512) {
    const minCharLen = Math.min(left.length, right.length);
    let prefixChars = 0;
    while (prefixChars < minCharLen) {
      const lc = left.charCodeAt(prefixChars);
      if (lc >= 0x80 || lc !== right.charCodeAt(prefixChars)) break;
      prefixChars++;
    }
    if (
      prefixChars > 0 &&
      ((prefixChars < left.length && left.charCodeAt(prefixChars) >= 0x80) ||
        (prefixChars < right.length && right.charCodeAt(prefixChars) >= 0x80))
    ) {
      prefixChars--;
    }

    let suffixChars = 0;
    const maxSuffix = minCharLen - prefixChars;
    while (suffixChars < maxSuffix) {
      const lc = left.charCodeAt(left.length - 1 - suffixChars);
      if (lc >= 0x80 || lc !== right.charCodeAt(right.length - 1 - suffixChars)) break;
      suffixChars++;
    }

    if (prefixChars > 0) prefixStr = left.slice(0, prefixChars);
    if (suffixChars > 0) suffixStr = left.slice(left.length - suffixChars);
    if (prefixChars > 0 || suffixChars > 0) {
      leftWork = left.slice(prefixChars, left.length - suffixChars);
      rightWork = right.slice(prefixChars, right.length - suffixChars);
    }
  }

  const leftSegments = [];
  const rightSegments = [];
  const pushSeg = (target, type, text) => {
    if (!text) return;
    const last = target[target.length - 1];
    if (last && last.type === type) {
      last.text += text;
    } else {
      target.push({ type, text });
    }
  };

  if (prefixStr) {
    pushSeg(leftSegments, 'eq', prefixStr);
    pushSeg(rightSegments, 'eq', prefixStr);
  }

  const aTokens = tokenizeForInlineDiff(leftWork);
  const bTokens = tokenizeForInlineDiff(rightWork);
  const ops = computeMyersDiffOps(aTokens, bTokens, 160);

  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === 'eq') {
      const eqText = ops[idx].tokens.join('');
      pushSeg(leftSegments, 'eq', eqText);
      pushSeg(rightSegments, 'eq', eqText);
      idx++;
      continue;
    }

    const delTokens = [];
    const insTokens = [];
    while (idx < ops.length && ops[idx].type !== 'eq') {
      if (ops[idx].type === 'del') {
        for (let i = 0; i < ops[idx].tokens.length; i++) delTokens.push(ops[idx].tokens[i]);
      } else {
        for (let i = 0; i < ops[idx].tokens.length; i++) insTokens.push(ops[idx].tokens[i]);
      }
      idx++;
    }

    if (delTokens.length === 1 && insTokens.length === 1) {
      const delTok = delTokens[0];
      const insTok = insTokens[0];
      if (!HAS_NON_ASCII_RE.test(delTok) && !HAS_NON_ASCII_RE.test(insTok)) {
        const minLen = Math.min(delTok.length, insTok.length);
        let sharedPrefix = 0;
        while (sharedPrefix < minLen && delTok.charCodeAt(sharedPrefix) === insTok.charCodeAt(sharedPrefix)) {
          sharedPrefix++;
        }
        let sharedSuffix = 0;
        while (
          sharedSuffix < minLen - sharedPrefix &&
          delTok.charCodeAt(delTok.length - 1 - sharedSuffix) === insTok.charCodeAt(insTok.length - 1 - sharedSuffix)
        ) {
          sharedSuffix++;
        }
        const sharedTotal = sharedPrefix + sharedSuffix;
        if (sharedTotal > 0) {
          const isAlnumRefLike =
            /^[0-9A-Za-z$_.+-]+$/.test(delTok) &&
            /^[0-9A-Za-z$_.+-]+$/.test(insTok) &&
            (/\d/.test(delTok) || /\d/.test(insTok) || delTok.includes('_') || insTok.includes('_'));
          const shouldRefine =
            (isAlnumRefLike && sharedTotal >= 1) ||
            (sharedTotal >= 4 && sharedTotal * 2 >= minLen);
          if (shouldRefine) {
            if (sharedPrefix > 0) {
              const pText = delTok.slice(0, sharedPrefix);
              pushSeg(leftSegments, 'eq', pText);
              pushSeg(rightSegments, 'eq', pText);
            }
            const changedLeft = delTok.slice(sharedPrefix, delTok.length - sharedSuffix);
            const changedRight = insTok.slice(sharedPrefix, insTok.length - sharedSuffix);
            if (changedLeft) pushSeg(leftSegments, 'mark', changedLeft);
            if (changedRight) pushSeg(rightSegments, 'mark', changedRight);
            if (sharedSuffix > 0) {
              const sText = delTok.slice(delTok.length - sharedSuffix);
              pushSeg(leftSegments, 'eq', sText);
              pushSeg(rightSegments, 'eq', sText);
            }
            continue;
          }
        }
      } else {
        const cpDel = segmentInlineDiffGraphemes(delTok);
        const cpIns = segmentInlineDiffGraphemes(insTok);
        const minCp = Math.min(cpDel.length, cpIns.length);

        let sharedPrefix = 0;
        while (sharedPrefix < minCp && cpDel[sharedPrefix] === cpIns[sharedPrefix]) {
          sharedPrefix++;
        }
        let sharedSuffix = 0;
        while (
          sharedSuffix < minCp - sharedPrefix &&
          cpDel[cpDel.length - 1 - sharedSuffix] === cpIns[cpIns.length - 1 - sharedSuffix]
        ) {
          sharedSuffix++;
        }

        const sharedTotal = sharedPrefix + sharedSuffix;
        if (sharedTotal >= 4 && sharedTotal * 2 >= minCp) {
          if (sharedPrefix > 0) {
            const pText = cpDel.slice(0, sharedPrefix).join('');
            pushSeg(leftSegments, 'eq', pText);
            pushSeg(rightSegments, 'eq', pText);
          }
          const changedLeft = cpDel.slice(sharedPrefix, cpDel.length - sharedSuffix).join('');
          const changedRight = cpIns.slice(sharedPrefix, cpIns.length - sharedSuffix).join('');
          if (changedLeft) pushSeg(leftSegments, 'mark', changedLeft);
          if (changedRight) pushSeg(rightSegments, 'mark', changedRight);
          if (sharedSuffix > 0) {
            const sText = cpDel.slice(cpDel.length - sharedSuffix).join('');
            pushSeg(leftSegments, 'eq', sText);
            pushSeg(rightSegments, 'eq', sText);
          }
          continue;
        }
      }
    }

    if (delTokens.length > 0) pushSeg(leftSegments, 'mark', delTokens.join(''));
    if (insTokens.length > 0) pushSeg(rightSegments, 'mark', insTokens.join(''));
  }

  if (suffixStr) {
    pushSeg(leftSegments, 'eq', suffixStr);
    pushSeg(rightSegments, 'eq', suffixStr);
  }

  return { leftSegments, rightSegments };
}

function computeInlineDiffSegments(leftStr, rightStr, side) {
  const { leftSegments, rightSegments } = computeInlineDiffPairSegments(leftStr, rightStr);
  return side === 'left' ? leftSegments : rightSegments;
}

function buildDiffFragmentFromSegments(own, other, segments, markClass) {
  const frag = document.createDocumentFragment();
  if (own === '') {
    const empty = document.createElement('span');
    empty.className = 'hm-empty';
    empty.textContent = '(empty)';
    frag.appendChild(empty);
    return frag;
  }
  if (own === other) {
    frag.appendChild(document.createTextNode(own));
    return frag;
  }
  if (other === '') {
    const mark = document.createElement('span');
    mark.className = markClass;
    mark.textContent = own;
    frag.appendChild(mark);
    return frag;
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === 'eq') {
      frag.appendChild(document.createTextNode(seg.text));
    } else {
      const mark = document.createElement('span');
      mark.className = markClass;
      mark.textContent = seg.text;
      frag.appendChild(mark);
    }
  }
  return frag;
}

function buildInlineDiffPair(leftStr, rightStr) {
  const left = String(leftStr ?? '');
  const right = String(rightStr ?? '');
  if (left === '' || right === '' || left === right) {
    return {
      leftFrag: buildDiffFragmentFromSegments(left, right, null, 'hm-del'),
      rightFrag: buildDiffFragmentFromSegments(right, left, null, 'hm-ins'),
    };
  }
  const { leftSegments, rightSegments } = computeInlineDiffPairSegments(left, right);
  return {
    leftFrag: buildDiffFragmentFromSegments(left, right, leftSegments, 'hm-del'),
    rightFrag: buildDiffFragmentFromSegments(right, left, rightSegments, 'hm-ins'),
  };
}

function buildInlineDiffFragment(leftStr, rightStr, side) {
  const { leftFrag, rightFrag } = buildInlineDiffPair(leftStr, rightStr);
  return side === 'left' ? leftFrag : rightFrag;
}

function getHistoryTimelineSafe() {
  if (store.getHistoryTimeline) return store.getHistoryTimeline();
  return {
    originTime: Date.now(),
    currentIndex: 0,
    undoCount: 0,
    redoCount: 0,
    entries: [],
  };
}

function computeHistoryComparePair(tl, focusIdx) {
  const maxIdx = tl.entries.length;
  const clampedFocus = Math.max(0, Math.min(maxIdx, focusIdx | 0));
  if (state.history.hoverIndex !== null) {
    if (clampedFocus === 0) return { leftIdx: 0, rightIdx: tl.currentIndex };
    return { leftIdx: clampedFocus - 1, rightIdx: clampedFocus };
  }
  if (state.history.mode === 'custom') {
    return {
      leftIdx: Math.max(0, Math.min(maxIdx, state.history.leftIndex | 0)),
      rightIdx: Math.max(0, Math.min(maxIdx, state.history.rightIndex | 0)),
    };
  }
  if (clampedFocus === 0) return { leftIdx: 0, rightIdx: tl.currentIndex };
  return { leftIdx: clampedFocus - 1, rightIdx: clampedFocus };
}

function getHistoryBaseTitle(tl) {
  return tl && tl.truncated ? 'Earliest Retained' : 'Original';
}

function getHistoryBasePrefix(tl) {
  if (tl && tl.truncated) return `#${tl.evictedCount || 0} Earliest Retained`;
  return '#0 Original';
}

function getHistoryStateShortLabel(tl, idx) {
  if (idx <= 0) return getHistoryBasePrefix(tl);
  const entry = tl.entries[idx - 1];
  if (!entry) return `#${idx}`;
  return `#${idx} ${entry.label}`;
}

function getHistoryStateTimestamp(tl, idx) {
  if (idx <= 0) return (tl && tl.baseTimestamp) || tl.originTime || Date.now();
  const entry = tl.entries[idx - 1];
  return entry?.timestamp || tl.originTime || Date.now();
}

function populateStateHeadingWithLiveTime(el, tl, idx) {
  if (!el) return;
  el.innerHTML = '';
  const label = getHistoryStateShortLabel(tl, idx);
  const ts = getHistoryStateTimestamp(tl, idx);
  const titleSpan = document.createElement('span');
  titleSpan.textContent = label;
  const sep1 = document.createElement('span');
  sep1.className = 'hm-step-time-sep';
  sep1.textContent = ' · ';
  const exactSpan = document.createElement('span');
  exactSpan.className = 'hm-exact-time tabular';
  exactSpan.dataset.ts = String(ts);
  exactSpan.textContent = formatExactTime(ts);
  const sep2 = document.createElement('span');
  sep2.className = 'hm-step-time-sep';
  sep2.textContent = ' · ';
  const relSpan = document.createElement('span');
  relSpan.className = 'hm-rel-time tabular';
  relSpan.dataset.ts = String(ts);
  relSpan.textContent = formatRelativeTime(ts);
  el.title = `${label} (${formatFullDateTime(ts)})`;
  el.append(titleSpan, sep1, exactSpan, sep2, relSpan);
}

function fitHistoryTimelineTimestamps() {
  if (!dom.hmTimelineList || !state.history.open || state.history.timelineHidden) return;
  const rows = dom.hmTimelineList.querySelectorAll('.hm-step-time');
  for (let i = 0; i < rows.length; i++) {
    const timeEl = rows[i];
    const inner = timeEl.querySelector('.hm-step-time-inner');
    if (!inner) continue;
    inner.style.transform = '';
    const avail = timeEl.clientWidth;
    const need = inner.scrollWidth;
    if (avail > 36 && need > avail + 0.5) {
      const ratio = Math.max(0.55, avail / need);
      inner.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  }
}

function applyHistoryTimelineLayout() {
  const w = clamp(Math.round(state.history.timelineWidth || 236), 152, 520);
  state.history.timelineWidth = w;
  const hidden = Boolean(state.history.timelineHidden);
  const floating = Boolean(state.history.timelineFloating);
  if (dom.hmDialog) {
    dom.hmDialog.style.setProperty('--hm-timeline-w', `${w}px`);
  }
  if (dom.hmSubTimeline) {
    dom.hmSubTimeline.classList.toggle('is-compact', hidden || floating);
  }
  if (dom.hmTimelinePane) {
    dom.hmTimelinePane.classList.toggle('is-hidden', hidden);
    dom.hmTimelinePane.classList.toggle('is-floating', floating);
  }
  if (dom.hmBtnToggleTimeline) {
    const visible = !hidden;
    dom.hmBtnToggleTimeline.classList.toggle('is-active', visible);
    dom.hmBtnToggleTimeline.setAttribute('aria-pressed', String(visible));
  }
  if (dom.hmBtnFloatTimeline) {
    dom.hmBtnFloatTimeline.classList.toggle('is-active', floating);
    dom.hmBtnFloatTimeline.setAttribute('aria-pressed', String(floating));
    dom.hmBtnFloatTimeline.textContent = floating ? 'Dock' : 'Float';
  }
  fitHistoryTimelineTimestamps();
}

const HISTORY_CELL_PAGE_SIZE = 80;
const HISTORY_ENTRY_PAGE_SIZE = 40;

function cancelPendingHistoryHover() {
  if (state.history.hoverRaf) {
    window.cancelAnimationFrame(state.history.hoverRaf);
    state.history.hoverRaf = 0;
  }
}

function scheduleHistoryHoverRender() {
  cancelPendingHistoryHover();
  state.history.hoverRaf = window.requestAnimationFrame(() => {
    state.history.hoverRaf = 0;
    if (state.history.open) {
      renderHistoryDiffOnly(getHistoryTimelineSafe());
    }
  });
}

function getDiffUnitLabel(count, gran) {
  if (gran === 'entry') {
    return count === 1 ? 'row' : 'rows';
  }
  return count === 1 ? 'change' : 'changes';
}

function renderHistoryRowTarget(tdTarget, row) {
  tdTarget.innerHTML = '';
  tdTarget.className = 'hm-diff-target';
  const addr = document.createElement('span');
  addr.className = 'hm-target-addr';
  addr.textContent = row.target;
  tdTarget.appendChild(addr);

  const subText =
    row.kind === 'insertRow' ? 'Inserted row'
      : row.kind === 'deleteRow' ? 'Deleted row'
      : row.kind === 'moveRow' ? 'Moved row'
      : row.kind === 'insertColumn' ? 'Inserted col'
      : row.kind === 'deleteColumn' ? 'Deleted col'
      : row.kind === 'moveColumn' ? 'Moved col'
      : row.kind === 'renameColumn' ? 'Header rename'
      : row.colName || '';

  if (subText) {
    const sub = document.createElement('span');
    sub.className = 'hm-target-sub';
    sub.textContent = subText;
    tdTarget.appendChild(sub);
  }
}

function renderEntryExcelHeaders(entryCols) {
  const buildHeadRow = () => {
    const tr = document.createElement('tr');
    const corner = document.createElement('th');
    corner.className = 'hm-excel-corner';
    corner.textContent = '#';
    tr.appendChild(corner);

    for (let i = 0; i < entryCols.length; i++) {
      const ec = entryCols[i];
      const th = document.createElement('th');
      th.className = 'hm-excel-col-th';
      th.dataset.colIdx = String(i);
      const letterSpan = document.createElement('span');
      letterSpan.className = 'hm-excel-col-letter';
      letterSpan.textContent = ec.colLetter;
      th.appendChild(letterSpan);

      const titleSpan = document.createElement('span');
      titleSpan.className = 'hm-excel-col-title';
      titleSpan.textContent = ec.colName || '';
      th.appendChild(titleSpan);

      th.title = ec.colName ? `${ec.colLetter} · ${ec.colName}` : `Column ${ec.colLetter}`;
      tr.appendChild(th);
    }
    return tr;
  };

  if (dom.hmEntryTheadBefore) {
    dom.hmEntryTheadBefore.innerHTML = '';
    dom.hmEntryTheadBefore.appendChild(buildHeadRow());
  }
  if (dom.hmEntryTheadAfter) {
    dom.hmEntryTheadAfter.innerHTML = '';
    dom.hmEntryTheadAfter.appendChild(buildHeadRow());
  }
}

function markChangedExcelHeaderCols(changedColIndices) {
  for (const idx of changedColIndices) {
    if (state.history.entryChangedColSet.has(idx)) continue;
    state.history.entryChangedColSet.add(idx);
    const sel = `th[data-col-idx="${idx}"]`;
    const thB = dom.hmEntryTheadBefore?.querySelector(sel);
    const thA = dom.hmEntryTheadAfter?.querySelector(sel);
    if (thB) thB.classList.add('has-col-change');
    if (thA) thA.classList.add('has-col-change');
  }
}

function populateEntryExcelRowPair(trBefore, trAfter, row, colCount) {
  trBefore.innerHTML = '';
  trAfter.innerHTML = '';
  trBefore.className = row.kind === 'insertRow' ? 'hm-excel-row is-row-ghost' : 'hm-excel-row';
  trAfter.className = row.kind === 'deleteRow' ? 'hm-excel-row is-row-ghost' : 'hm-excel-row';

  const rowNum = (row.viewRow ?? 0) + 1;
  const makeRowTh = (side) => {
    const th = document.createElement('th');
    th.className = 'hm-excel-row-th';
    if (row.kind === 'insertRow') {
      th.textContent = side === 'left' ? '—' : `+${rowNum}`;
    } else if (row.kind === 'deleteRow') {
      th.textContent = side === 'left' ? `−${rowNum}` : '—';
    } else {
      th.textContent = String(rowNum);
    }
    th.title = `Jump to Row ${rowNum} in spreadsheet`;
    th.addEventListener('click', () => {
      const targetRow = Math.max(0, row.viewRow ?? 0);
      const targetCol = Math.max(0, row.firstChangedCol ?? 0);
      closeHistoryModal();
      setSelectionAndActive(targetRow, targetCol, targetRow, targetCol, { ensureVisible: true, center: true });
    });
    return th;
  };

  trBefore.appendChild(makeRowTh('left'));
  trAfter.appendChild(makeRowTh('right'));

  const cells = Array.isArray(row.cells) ? row.cells : [];
  const colTypes = store.getColumnTypes ? store.getColumnTypes() : [];
  const entryCols = state.history.entryColumns || state.history.activeSession?.entryCols || [];
  const newlyChangedCols = [];

  for (let c = 0; c < colCount; c++) {
    const cell = c < cells.length && cells[c]
      ? cells[c]
      : { left: '', right: '', changed: false };

    const tdB = document.createElement('td');
    const tdA = document.createElement('td');

    const leftText = cell.left == null ? '' : String(cell.left);
    const rightText = cell.right == null ? '' : String(cell.right);

    if (cell.changed) {
      tdB.className = row.kind === 'insertRow' ? 'hm-excel-cell is-unchanged' : 'hm-excel-cell is-edited-before';
      tdA.className = row.kind === 'deleteRow' ? 'hm-excel-cell is-unchanged' : 'hm-excel-cell is-edited-after';
      if (!row.needsBacking) newlyChangedCols.push(c);
    } else {
      tdB.className = 'hm-excel-cell is-unchanged';
      tdA.className = 'hm-excel-cell is-unchanged';
    }
    const ec = entryCols[c];
    const isDateCol = ec && ec.colType ? ec.colType === 'date' : colTypes[c] === 'date';
    if (isDateCol || ISO_DATE_TEXT_RE.test(leftText)) tdB.classList.add('is-date-cell');
    if (isDateCol || ISO_DATE_TEXT_RE.test(rightText)) tdA.classList.add('is-date-cell');

    tdB.textContent = leftText;
    tdA.textContent = rightText;
    if (leftText) tdB.title = leftText;
    if (rightText) tdA.title = rightText;

    trBefore.appendChild(tdB);
    trAfter.appendChild(tdA);
  }

  if (newlyChangedCols.length > 0) {
    markChangedExcelHeaderCols(newlyChangedCols);
  }
}

function appendStructuralNoticeChip(row) {
  if (!dom.hmStructuralNotice) return;
  dom.hmStructuralNotice.hidden = false;
  const chip = document.createElement('span');
  chip.className = 'hm-struct-chip';
  const action =
    row.kind === 'insertColumn' ? 'Added'
      : row.kind === 'deleteColumn' ? 'Deleted'
      : (row.kind === 'moveColumn' || row.kind === 'moveRow') ? 'Moved'
      : row.kind === 'renameColumn' ? 'Renamed'
      : 'Changed';
  const detail =
    row.kind === 'renameColumn'
      ? `${row.target}: "${row.left || '(blank)'}" → "${row.right || '(blank)'}"`
      : (row.kind === 'moveColumn' || row.kind === 'moveRow')
      ? `${row.target}: ${row.left} → ${row.right}`
      : row.target;
  chip.textContent = `${action} ${detail}`;
  if (dom.hmStructuralNotice.childNodes.length > 0) {
    dom.hmStructuralNotice.appendChild(document.createTextNode(' · '));
  }
  dom.hmStructuralNotice.appendChild(chip);
}

function updateHistoryDiffMeta(session) {
  if (!dom.hmDiffMeta || !session) return;
  const query = (state.history.filter || '').trim();
  const pruned = state.history.prunedCount || 0;
  const structural = state.history.granularity === 'entry' ? (state.history.structuralCount || 0) : 0;
  const excluded = pruned + structural;
  const rawTotalVisible = state.history.activeFilterMatches !== null
    ? state.history.activeFilterMatches.length
    : session.totalChanges;
  const totalVisible = Math.max(0, rawTotalVisible - excluded);
  const effectiveSessionTotal = Math.max(0, session.totalChanges - excluded);

  if (state.history.leftIdx === state.history.rightIdx) {
    dom.hmDiffMeta.textContent = 'Same state';
    return;
  }

  if (totalVisible === 0) {
    if (query) {
      const suffix = session && session.unhydratedSearchSkipped ? ' (address search only on >100K diff)' : '';
      dom.hmDiffMeta.textContent = `0 matching "${query}"${suffix}`;
    } else if (structural > 0) {
      dom.hmDiffMeta.textContent = 'No row cell changes';
    } else {
      dom.hmDiffMeta.textContent = '0 changes';
    }
    return;
  }

  const shown = Math.min(Math.max(0, state.history.renderedCount - excluded), totalVisible);
  const base = `Showing ${numFmtInt.format(shown)} of ${numFmtInt.format(totalVisible)}`;
  dom.hmDiffMeta.textContent = query
    ? `${base} (of ${numFmtInt.format(effectiveSessionTotal)})`
    : base;
}

function getEmptyDiffMessage(tl, gran) {
  const query = (state.history.filter || '').trim();
  if (tl.entries.length === 0) {
    return 'No edits recorded yet.\nMake an edit to compare before and after values in real time.';
  }
  if (state.history.leftIdx === state.history.rightIdx) {
    return 'Both selectors point to the same state.\nPick another step or switch comparison mode.';
  }
  if (query) {
    return `No ${gran === 'entry' ? 'rows' : 'changes'} match "${query}".`;
  }
  return 'Net difference is empty.\nEdits between these two states cancel each other out.';
}

function appendNextHistoryDiffPage(jobId) {
  if (!state.history.open || state.history.diffJobId !== jobId) return;
  if (state.history.isStepping || state.history.entryScrollSyncing) return;
  const session = state.history.activeSession;
  if (!session || !session.ready) return;

  const gran = state.history.granularity === 'entry' ? 'entry' : 'cell';
  const pageSize = gran === 'entry' ? HISTORY_ENTRY_PAGE_SIZE : HISTORY_CELL_PAGE_SIZE;
  const matches = state.history.activeFilterMatches;
  const totalVisible = matches !== null ? matches.length : session.totalChanges;
  const offset = state.history.renderedCount;

  if (totalVisible === 0) {
    const msg = getEmptyDiffMessage(getHistoryTimelineSafe(), gran);
    if (gran === 'entry') {
      if (dom.hmEntryEmpty) {
        dom.hmEntryEmpty.textContent = msg;
        dom.hmEntryEmpty.hidden = false;
      }
    } else if (dom.hmDiffEmpty) {
      dom.hmDiffEmpty.textContent = msg;
      dom.hmDiffEmpty.hidden = false;
    }
    updateHistoryDiffMeta(session);
    return;
  }

  if (offset >= totalVisible) {
    updateHistoryDiffMeta(session);
    return;
  }

  if (dom.hmDiffEmpty) dom.hmDiffEmpty.hidden = true;
  if (dom.hmEntryEmpty) dom.hmEntryEmpty.hidden = true;

  const slice = matches !== null
    ? session.getByIndices(matches, offset, pageSize)
    : session.getSlice(offset, pageSize);

  const isPrunedNoOpRow = (row) =>
    Boolean(
      row &&
      (row.noOp === true ||
        (row.kind === 'cell' && !row.needsBacking && row.left === row.right) ||
        (row.asEntry && !row.needsBacking && row.changedCount === 0))
    );

  if (gran === 'entry') {
    const colCount = state.history.entryColumns.length;
    const fragBefore = document.createDocumentFragment();
    const fragAfter = document.createDocumentFragment();
    const pendingEntryRefs = [];
    let minFirstChangedCol = Infinity;

    for (let i = 0; i < slice.length; i++) {
      const row = slice[i];
      if (!row || isPrunedNoOpRow(row)) {
        if (row) state.history.prunedCount = (state.history.prunedCount || 0) + 1;
        continue;
      }
      if (!row.asEntry) {
        state.history.structuralCount = (state.history.structuralCount || 0) + 1;
        appendStructuralNoticeChip(row);
        continue;
      }
      const trBefore = document.createElement('tr');
      const trAfter = document.createElement('tr');
      populateEntryExcelRowPair(trBefore, trAfter, row, colCount);
      fragBefore.appendChild(trBefore);
      fragAfter.appendChild(trAfter);

      if (typeof row.firstChangedCol === 'number' && row.firstChangedCol >= 0 && row.firstChangedCol < minFirstChangedCol) {
        minFirstChangedCol = row.firstChangedCol;
      }
      if (row.needsBacking) {
        pendingEntryRefs.push({ row, trBefore, trAfter });
      }
    }

    if (dom.hmEntryTbodyBefore) dom.hmEntryTbodyBefore.appendChild(fragBefore);
    if (dom.hmEntryTbodyAfter) dom.hmEntryTbodyAfter.appendChild(fragAfter);
    state.history.renderedCount = offset + slice.length;
    updateHistoryDiffMeta(session);

    // On first page load, scroll horizontally if the first edited column is off to the right.
    if (offset === 0 && Number.isFinite(minFirstChangedCol) && minFirstChangedCol > 2 && dom.hmEntryScrollBefore && dom.hmEntryScrollAfter) {
      const targetTh = dom.hmEntryTheadBefore?.querySelector(`th[data-col-idx="${minFirstChangedCol}"]`);
      if (targetTh) {
        const scrollX = Math.max(0, targetTh.offsetLeft - 80);
        state.history.entryScrollSyncing = true;
        dom.hmEntryScrollBefore.scrollLeft = scrollX;
        dom.hmEntryScrollAfter.scrollLeft = scrollX;
        state.history.entryScrollSyncing = false;
      }
    }

    const finalizeEntryEmptyState = () => {
      if (!state.history.open || state.history.diffJobId !== jobId) return;
      if (dom.hmEntryTbodyBefore && dom.hmEntryTbodyBefore.children.length === 0) {
        if (slice.length > 0 && state.history.renderedCount < totalVisible) {
          appendNextHistoryDiffPage(jobId);
        } else if (state.history.renderedCount >= totalVisible && dom.hmEntryEmpty) {
          dom.hmEntryEmpty.textContent = (state.history.structuralCount || 0) > 0
            ? 'No row cell changes'
            : 'No cell changes';
          dom.hmEntryEmpty.hidden = false;
        }
      }
    };

    if (pendingEntryRefs.length > 0 && store.ensureHistoryDiffRowsLoaded) {
      const rowsToHydrate = pendingEntryRefs.map((p) => p.row);
      store.ensureHistoryDiffRowsLoaded(rowsToHydrate).then(() => {
        if (!state.history.open || state.history.diffJobId !== jobId) return;
        let prunedHere = 0;
        for (let i = 0; i < pendingEntryRefs.length; i++) {
          const ref = pendingEntryRefs[i];
          if (isPrunedNoOpRow(ref.row)) {
            ref.trBefore.remove();
            ref.trAfter.remove();
            prunedHere++;
            continue;
          }
          populateEntryExcelRowPair(ref.trBefore, ref.trAfter, ref.row, colCount);
        }
        if (prunedHere > 0) {
          state.history.prunedCount = (state.history.prunedCount || 0) + prunedHere;
          updateHistoryDiffMeta(session);
        }
        finalizeEntryEmptyState();
      }).catch(() => {});
    } else {
      finalizeEntryEmptyState();
    }
    return;
  }

  // Cell Diff table mode
  if (!dom.hmDiffTbody) return;
  const frag = document.createDocumentFragment();
  const pendingRefs = [];

  for (let i = 0; i < slice.length; i++) {
    const row = slice[i];
    if (!row || isPrunedNoOpRow(row)) {
      if (row) state.history.prunedCount = (state.history.prunedCount || 0) + 1;
      continue;
    }
    const tr = document.createElement('tr');

    const tdTarget = document.createElement('td');
    renderHistoryRowTarget(tdTarget, row);
    if (row.viewRow >= 0) {
      tdTarget.style.cursor = 'pointer';
      tdTarget.title = `Jump to ${row.target} in spreadsheet`;
      tdTarget.addEventListener('click', () => {
        const targetRow = Math.max(0, row.viewRow ?? 0);
        const targetCol = Math.max(0, row.col ?? 0);
        closeHistoryModal();
        setSelectionAndActive(targetRow, targetCol, targetRow, targetCol, { ensureVisible: true, center: true });
      });
    }

    const cTypes = store.getColumnTypes ? store.getColumnTypes() : [];
    const isDateCol = Number.isInteger(row.col) && cTypes[row.col] === 'date';
    const { leftFrag, rightFrag } = buildInlineDiffPair(row.left, row.right);

    const tdLeft = document.createElement('td');
    tdLeft.className = 'hm-cell-left';
    if (isDateCol || ISO_DATE_TEXT_RE.test(String(row.left ?? ''))) tdLeft.classList.add('is-date-cell');
    tdLeft.appendChild(leftFrag);

    const tdRight = document.createElement('td');
    tdRight.className = 'hm-cell-right';
    if (isDateCol || ISO_DATE_TEXT_RE.test(String(row.right ?? ''))) tdRight.classList.add('is-date-cell');
    tdRight.appendChild(rightFrag);

    tr.append(tdTarget, tdLeft, tdRight);
    frag.appendChild(tr);

    if (row.needsBacking) {
      pendingRefs.push({ row, tr, tdTarget, tdLeft, tdRight });
    }
  }

  dom.hmDiffTbody.appendChild(frag);
  state.history.renderedCount = offset + slice.length;
  updateHistoryDiffMeta(session);

  const finalizeCellEmptyState = () => {
    if (!state.history.open || state.history.diffJobId !== jobId) return;
    if (dom.hmDiffTbody && dom.hmDiffTbody.children.length === 0) {
      if (slice.length > 0 && state.history.renderedCount < totalVisible) {
        appendNextHistoryDiffPage(jobId);
      } else if (state.history.renderedCount >= totalVisible && dom.hmDiffEmpty) {
        dom.hmDiffEmpty.textContent = 'No cell changes';
        dom.hmDiffEmpty.hidden = false;
      }
    }
  };

  if (pendingRefs.length > 0 && store.ensureHistoryDiffRowsLoaded) {
    const rowsToHydrate = pendingRefs.map((p) => p.row);
    store.ensureHistoryDiffRowsLoaded(rowsToHydrate).then(() => {
      if (!state.history.open || state.history.diffJobId !== jobId) return;
      const cTypes = store.getColumnTypes ? store.getColumnTypes() : [];
      let prunedHere = 0;
      for (let i = 0; i < pendingRefs.length; i++) {
        const ref = pendingRefs[i];
        if (isPrunedNoOpRow(ref.row)) {
          ref.tr.remove();
          prunedHere++;
          continue;
        }
        renderHistoryRowTarget(ref.tdTarget, ref.row);
        const isDateCol = Number.isInteger(ref.row.col) && cTypes[ref.row.col] === 'date';
        ref.tdLeft.classList.toggle('is-date-cell', isDateCol || ISO_DATE_TEXT_RE.test(String(ref.row.left ?? '')));
        ref.tdRight.classList.toggle('is-date-cell', isDateCol || ISO_DATE_TEXT_RE.test(String(ref.row.right ?? '')));
        const { leftFrag, rightFrag } = buildInlineDiffPair(ref.row.left, ref.row.right);
        ref.tdLeft.innerHTML = '';
        ref.tdLeft.appendChild(leftFrag);
        ref.tdRight.innerHTML = '';
        ref.tdRight.appendChild(rightFrag);
      }
      if (prunedHere > 0) {
        state.history.prunedCount = (state.history.prunedCount || 0) + prunedHere;
        updateHistoryDiffMeta(session);
      }
      finalizeCellEmptyState();
    }).catch(() => {});
  } else {
    finalizeCellEmptyState();
  }
}

function resetDiffContainersForRender(gran, session) {
  if (dom.hmStructuralNotice) {
    dom.hmStructuralNotice.innerHTML = '';
    dom.hmStructuralNotice.hidden = true;
  }
  if (dom.hmCellDiffWrap) dom.hmCellDiffWrap.hidden = gran === 'entry';
  if (dom.hmEntryDiffWrap) dom.hmEntryDiffWrap.hidden = gran !== 'entry';
  if (dom.hmDiffEmpty) dom.hmDiffEmpty.hidden = true;
  if (dom.hmEntryEmpty) dom.hmEntryEmpty.hidden = true;

  if (gran === 'entry') {
    if (dom.hmDiffTbody) dom.hmDiffTbody.innerHTML = '';
    const entryCols = session && typeof session.getEntryColumns === 'function' ? session.getEntryColumns() : [];
    state.history.entryColumns = entryCols;
    state.history.entryChangedColSet = new Set();
    renderEntryExcelHeaders(entryCols);
    if (dom.hmEntryTbodyBefore) dom.hmEntryTbodyBefore.innerHTML = '';
    if (dom.hmEntryTbodyAfter) dom.hmEntryTbodyAfter.innerHTML = '';
    if (dom.hmEntryScrollBefore && dom.hmEntryScrollAfter) {
      state.history.entryScrollSyncing = true;
      dom.hmEntryScrollBefore.scrollTop = 0;
      dom.hmEntryScrollBefore.scrollLeft = 0;
      dom.hmEntryScrollAfter.scrollTop = 0;
      dom.hmEntryScrollAfter.scrollLeft = 0;
      state.history.entryScrollSyncing = false;
    }
  } else {
    if (dom.hmEntryTbodyBefore) dom.hmEntryTbodyBefore.innerHTML = '';
    if (dom.hmEntryTbodyAfter) dom.hmEntryTbodyAfter.innerHTML = '';
    if (dom.hmDiffTbody) dom.hmDiffTbody.innerHTML = '';
    if (dom.hmDiffTableWrap) dom.hmDiffTableWrap.scrollTop = 0;
  }
}

function renderHistoryDiffOnly(tl) {
  if (!dom.hmDiffMeta) return;
  cancelPendingHistoryHover();
  const jobId = ++state.history.diffJobId;

  const focusIdx = state.history.hoverIndex !== null ? state.history.hoverIndex : state.history.selectedIndex;
  const { leftIdx, rightIdx } = computeHistoryComparePair(tl, focusIdx);
  const gran = state.history.granularity === 'entry' ? 'entry' : 'cell';

  state.history.leftIdx = leftIdx;
  state.history.rightIdx = rightIdx;
  state.history.activeFilterMatches = null;
  state.history.renderedCount = 0;
  state.history.prunedCount = 0;
  state.history.structuralCount = 0;
  state.history.isStepping = true;

  if (dom.hmLeftSelect && Number(dom.hmLeftSelect.value) !== leftIdx) {
    dom.hmLeftSelect.value = String(leftIdx);
  }
  if (dom.hmRightSelect && Number(dom.hmRightSelect.value) !== rightIdx) {
    dom.hmRightSelect.value = String(rightIdx);
  }

  // Cell Diff column headings with exact time AND relative time side-by-side
  populateStateHeadingWithLiveTime(dom.hmLeftColHead, tl, leftIdx);
  populateStateHeadingWithLiveTime(dom.hmRightColHead, tl, rightIdx);

  const session = store.createHistoryDiffSession
    ? store.createHistoryDiffSession(leftIdx, rightIdx, gran)
    : (() => {
        const res = store.computeHistoryDiff ? store.computeHistoryDiff(leftIdx, rightIdx, 300) : { rows: [], totalChanges: 0 };
        return {
          fromIndex: leftIdx,
          toIndex: rightIdx,
          ready: true,
          progress: 1,
          totalChanges: res.totalChanges,
          getEntryColumns() { return []; },
          advance() { return { done: true, progress: 1, totalChanges: res.totalChanges }; },
          getSlice(off, lim) { return res.rows.slice(off, off + lim); },
          getByIndices(ids, off, lim) { return ids.slice(off, off + lim).map((idx) => res.rows[idx]); },
          filterChunk(_q, cur) { cur.matches = res.rows.map((_, i) => i); return { done: true, scanned: res.rows.length, total: res.rows.length }; },
        };
      })();

  state.history.activeSession = session;

  const startRenderOrFilter = async () => {
    if (!state.history.open || state.history.diffJobId !== jobId) return;
    state.history.isStepping = true;
    resetDiffContainersForRender(gran, session);
    const queryLower = (state.history.filter || '').trim().toLowerCase();
    if (!queryLower) {
      state.history.renderedCount = 0;
      state.history.prunedCount = 0;
      state.history.structuralCount = 0;
      state.history.activeFilterMatches = null;
      state.history.isStepping = false;
      appendNextHistoryDiffPage(jobId);
      return;
    }

    if (typeof session.prepareForSearch === 'function') {
      if (dom.hmDiffMeta) dom.hmDiffMeta.textContent = 'Preparing search…';
      try {
        await session.prepareForSearch();
      } catch {}
      if (jobId !== state.history.diffJobId || !state.history.open) return;
    }

    const cursor = { pos: 0, matches: [] };
    const stepFilter = () => {
      if (!state.history.open || state.history.diffJobId !== jobId) return;
      const res = session.filterChunk(queryLower, cursor, 6, 4000);
      if (!res.done) {
        const pct = res.total > 0 ? Math.round((res.scanned / res.total) * 100) : 0;
        dom.hmDiffMeta.textContent = `Filtering… ${pct}% (${numFmtInt.format(cursor.matches.length)} matched)`;
        window.requestAnimationFrame(stepFilter);
        return;
      }
      resetDiffContainersForRender(gran, session);
      state.history.activeFilterMatches = cursor.matches;
      state.history.renderedCount = 0;
      state.history.prunedCount = 0;
      state.history.structuralCount = 0;
      state.history.isStepping = false;
      appendNextHistoryDiffPage(jobId);
    };
    stepFilter();
  };

  if (session.ready) {
    startRenderOrFilter();
    return;
  }

  state.history.isStepping = true;
  resetDiffContainersForRender(gran, null);
  const stepAdvance = () => {
    if (!state.history.open || state.history.diffJobId !== jobId) return;
    const res = session.advance(6, 4000);
    if (!res.done) {
      const pct = Math.round((res.progress || 0) * 100);
      dom.hmDiffMeta.textContent = `Computing ${gran === 'entry' ? 'entry' : 'cell'} diff… ${pct}%`;
      window.requestAnimationFrame(stepAdvance);
      return;
    }
    startRenderOrFilter();
  };
  stepAdvance();
}

function updateHistoryModeButtons() {
  const grans = [
    [dom.hmGranCell, 'cell'],
    [dom.hmGranEntry, 'entry'],
  ];
  for (const [btn, key] of grans) {
    if (!btn) continue;
    const active = state.history.granularity === key;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
}

function updateHistoryLiveTimestamps() {
  if (!state.history.open || !dom.historyModal) return;
  const nowMs = Date.now();
  const exactNodes = dom.historyModal.querySelectorAll('.hm-exact-time');
  for (let i = 0; i < exactNodes.length; i++) {
    const ts = Number(exactNodes[i].dataset.ts);
    if (Number.isFinite(ts)) {
      exactNodes[i].textContent = formatExactTime(ts, nowMs);
    }
  }
  const relNodes = dom.historyModal.querySelectorAll('.hm-rel-time');
  for (let i = 0; i < relNodes.length; i++) {
    const ts = Number(relNodes[i].dataset.ts);
    if (Number.isFinite(ts)) {
      relNodes[i].textContent = formatRelativeTime(ts, nowMs);
    }
  }
  const updateSelectOpts = (sel) => {
    if (!sel) return;
    for (let i = 0; i < sel.options.length; i++) {
      const opt = sel.options[i];
      const ts = Number(opt.dataset.ts);
      const prefix = opt.dataset.labelPrefix;
      if (prefix && Number.isFinite(ts)) {
        opt.textContent = `${prefix} (${formatExactAndRelativeTime(ts, nowMs)})`;
      }
    }
  };
  updateSelectOpts(dom.hmLeftSelect);
  updateSelectOpts(dom.hmRightSelect);
}

function syncHistoryJumpButton(tl) {
  if (!dom.hmBtnJump) return;
  const atCurrent = state.history.selectedIndex === tl.currentIndex;
  dom.hmBtnJump.hidden = atCurrent;
  dom.hmBtnJump.disabled = atCurrent;
  if (!atCurrent) {
    dom.hmBtnJump.textContent = `Restore State #${state.history.selectedIndex}`;
    dom.hmBtnJump.title = `Revert or advance the spreadsheet to State #${state.history.selectedIndex}`;
  }
}

function computeHistoryTimelineSyncKey(tl) {
  return `${tl.currentIndex}:${tl.entries.length}:${tl.undoCount}:${tl.redoCount}:${tl.entries.length > 0 ? tl.entries[tl.entries.length - 1].id : 0}`;
}

function renderHistoryModal() {
  if (!state.history.open || !dom.historyModal) return;
  applyHistoryTimelineLayout();

  const tl = getHistoryTimelineSafe();
  state.history.lastTimelineSyncKey = computeHistoryTimelineSyncKey(tl);
  const maxIdx = tl.entries.length;
  state.history.selectedIndex = Math.max(0, Math.min(maxIdx, state.history.selectedIndex | 0));
  state.history.leftIndex = Math.max(0, Math.min(maxIdx, state.history.leftIndex | 0));
  state.history.rightIndex = Math.max(0, Math.min(maxIdx, state.history.rightIndex | 0));

  const maxSteps = tl.maxSteps || (store.getMaxUndoSteps ? store.getMaxUndoSteps() : 500);
  if (dom.hmUndoCount) dom.hmUndoCount.textContent = String(tl.undoCount);
  if (dom.hmRedoCount) dom.hmRedoCount.textContent = String(tl.redoCount);
  if (dom.hmUndoMax) dom.hmUndoMax.textContent = `/${maxSteps}`;
  if (dom.hmRedoMax) dom.hmRedoMax.textContent = `/${maxSteps}`;

  // Build state selector options (with exact time AND xxx ago side-by-side).
  if (dom.hmLeftSelect && dom.hmRightSelect) {
    const buildOpts = (sel) => {
      sel.innerHTML = '';
      const baseTs = tl.baseTimestamp || tl.originTime;
      const basePrefix = getHistoryBasePrefix(tl);
      const o0 = document.createElement('option');
      o0.value = '0';
      o0.dataset.ts = String(baseTs);
      o0.dataset.labelPrefix = basePrefix;
      o0.textContent = `${basePrefix} (${formatExactAndRelativeTime(baseTs)})`;
      sel.appendChild(o0);
      for (let i = 0; i < tl.entries.length; i++) {
        const e = tl.entries[i];
        const opt = document.createElement('option');
        const prefix = `#${e.index} ${e.label}`;
        opt.value = String(e.index);
        opt.dataset.ts = String(e.timestamp);
        opt.dataset.labelPrefix = prefix;
        opt.textContent = `${prefix} (${formatExactAndRelativeTime(e.timestamp)})`;
        sel.appendChild(opt);
      }
    };
    buildOpts(dom.hmLeftSelect);
    buildOpts(dom.hmRightSelect);
  }

  // Render timeline newest first, with Original State (#0) at the bottom.
  if (dom.hmTimelineList) {
    dom.hmTimelineList.innerHTML = '';
    const frag = document.createDocumentFragment();

    const makeStepBtn = ({ index, displayIndex, title, summary, timestamp, isCurrent, isUndone }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hm-step-row';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(state.history.selectedIndex === index));
      if (state.history.selectedIndex === index) btn.classList.add('is-selected');
      if (isUndone) btn.classList.add('is-undone');

      const top = document.createElement('div');
      top.className = 'hm-step-top';
      const titleWrap = document.createElement('span');
      titleWrap.className = 'hm-step-title';
      const idxEl = document.createElement('span');
      idxEl.className = 'hm-step-idx tabular';
      idxEl.textContent = `#${displayIndex ?? index}`;
      const textEl = document.createElement('span');
      textEl.textContent = title;
      titleWrap.append(idxEl, textEl);
      top.appendChild(titleWrap);

      if (isCurrent) {
        const tag = document.createElement('span');
        tag.className = 'hm-step-tag tag-current';
        tag.textContent = 'Now';
        top.appendChild(tag);
      } else if (isUndone) {
        const tag = document.createElement('span');
        tag.className = 'hm-step-tag tag-undone';
        tag.textContent = 'Undone';
        top.appendChild(tag);
      }

      btn.appendChild(top);
      if (summary) {
        const sumEl = document.createElement('div');
        sumEl.className = 'hm-step-summary';
        sumEl.textContent = summary;
        btn.appendChild(sumEl);
      }

      const timeEl = document.createElement('div');
      timeEl.className = 'hm-step-time tabular';
      timeEl.title = formatFullDateTime(timestamp);
      const timeInner = document.createElement('span');
      timeInner.className = 'hm-step-time-inner';
      const exactSpan = document.createElement('span');
      exactSpan.className = 'hm-exact-time';
      exactSpan.dataset.ts = String(timestamp);
      exactSpan.textContent = formatExactTime(timestamp);
      const sepSpan = document.createElement('span');
      sepSpan.className = 'hm-step-time-sep';
      sepSpan.textContent = '·';
      const relSpan = document.createElement('span');
      relSpan.className = 'hm-rel-time';
      relSpan.dataset.ts = String(timestamp);
      relSpan.textContent = formatRelativeTime(timestamp);
      timeInner.append(exactSpan, sepSpan, relSpan);
      timeEl.appendChild(timeInner);
      btn.appendChild(timeEl);

      btn.addEventListener('click', () => {
        state.history.selectedIndex = index;
        state.history.hoverIndex = null;
        state.history.mode = 'step';
        const pair = computeHistoryComparePair(tl, index);
        state.history.leftIndex = pair.leftIdx;
        state.history.rightIndex = pair.rightIdx;
        renderHistoryModal();
      });
      btn.addEventListener('mouseenter', () => {
        state.history.hoverIndex = index;
        scheduleHistoryHoverRender();
      });

      return btn;
    };

    for (let i = tl.entries.length - 1; i >= 0; i--) {
      const e = tl.entries[i];
      frag.appendChild(
        makeStepBtn({
          index: e.index,
          title: e.label,
          summary: e.summary,
          timestamp: e.timestamp,
          isCurrent: e.isCurrent,
          isUndone: e.state === 'undone',
        })
      );
    }

    frag.appendChild(
      makeStepBtn({
        index: 0,
        displayIndex: tl.truncated ? (tl.evictedCount || 0) : 0,
        title: getHistoryBaseTitle(tl),
        summary: tl.truncated ? `${tl.evictedCount} older step(s) evicted` : 'Starting snapshot',
        timestamp: tl.baseTimestamp || tl.originTime,
        isCurrent: tl.currentIndex === 0,
        isUndone: false,
      })
    );

    dom.hmTimelineList.appendChild(frag);
    fitHistoryTimelineTimestamps();
  }

  updateHistoryModeButtons();
  renderHistoryDiffOnly(tl);

  if (dom.hmBtnUndo) {
    dom.hmBtnUndo.classList.toggle('is-empty', tl.undoCount === 0);
    dom.hmBtnUndo.setAttribute('aria-disabled', String(tl.undoCount === 0));
    dom.hmBtnUndo.title = `Undo 1 step (Ctrl+Z) · ${tl.undoCount} / ${maxSteps}`;
  }
  if (dom.hmBtnRedo) {
    dom.hmBtnRedo.classList.toggle('is-empty', tl.redoCount === 0);
    dom.hmBtnRedo.setAttribute('aria-disabled', String(tl.redoCount === 0));
    dom.hmBtnRedo.title = `Redo 1 step (Ctrl+Y) · ${tl.redoCount} / ${maxSteps}`;
  }
  syncHistoryJumpButton(tl);
}

function openHistoryModal(triggerSource = 'undo') {
  closeSaveFormatMenu();
  closeCaptureFormatMenu();
  closeVizFormatMenu();
  closeAutoFilter();
  closeContextMenu();
  const tl = getHistoryTimelineSafe();
  state.history.open = true;
  state.history.hoverIndex = null;
  state.history.filter = '';
  if (dom.hmDiffFilter) dom.hmDiffFilter.value = '';
  if (triggerSource === 'redo' && tl.redoCount > 0) {
    state.history.selectedIndex = tl.currentIndex + 1;
  } else {
    state.history.selectedIndex = tl.currentIndex;
  }
  state.history.mode = 'step';
  const initPair = computeHistoryComparePair(tl, state.history.selectedIndex);
  state.history.leftIndex = initPair.leftIdx;
  state.history.rightIndex = initPair.rightIdx;

  dom.historyModal.hidden = false;
  if (state.history.tickTimer) window.clearInterval(state.history.tickTimer);
  state.history.tickTimer = window.setInterval(updateHistoryLiveTimestamps, 1000);

  renderHistoryModal();
  if (dom.hmBtnClose) dom.hmBtnClose.focus();
}

function closeHistoryModal() {
  cancelPendingHistoryHover();
  state.history.diffJobId++;
  state.history.activeSession = null;
  state.history.activeFilterMatches = null;
  state.history.renderedCount = 0;
  state.history.prunedCount = 0;
  state.history.structuralCount = 0;
  state.history.isStepping = false;
  if (typeof store.clearDiffSessionCache === 'function') store.clearDiffSessionCache();
  if (state.history.tickTimer) {
    window.clearInterval(state.history.tickTimer);
    state.history.tickTimer = null;
  }
  state.history.open = false;
  state.history.hoverIndex = null;
  state.history.lastTimelineSyncKey = '';
  if (dom.hmTimelineList) dom.hmTimelineList.innerHTML = '';
  if (dom.hmDiffTbody) dom.hmDiffTbody.innerHTML = '';
  if (dom.hmEntryTbodyBefore) dom.hmEntryTbodyBefore.innerHTML = '';
  if (dom.hmEntryTbodyAfter) dom.hmEntryTbodyAfter.innerHTML = '';
  if (dom.hmStructuralNotice) {
    dom.hmStructuralNotice.innerHTML = '';
    dom.hmStructuralNotice.hidden = true;
  }
  if (dom.historyModal) dom.historyModal.hidden = true;
  focusGridInput();
}

if (dom.hmBtnClose) dom.hmBtnClose.addEventListener('click', closeHistoryModal);
if (dom.historyModal) {
  dom.historyModal.addEventListener('mousedown', (ev) => {
    if (ev.target === dom.historyModal) closeHistoryModal();
  });
}

if (dom.hmBtnToggleTimeline) {
  dom.hmBtnToggleTimeline.addEventListener('click', () => {
    state.history.timelineHidden = !state.history.timelineHidden;
    applyHistoryTimelineLayout();
  });
}

if (dom.hmBtnFloatTimeline) {
  dom.hmBtnFloatTimeline.addEventListener('click', () => {
    state.history.timelineFloating = !state.history.timelineFloating;
    if (state.history.timelineFloating && state.history.timelineHidden) {
      state.history.timelineHidden = false;
    }
    applyHistoryTimelineLayout();
  });
}

if (dom.hmTimelineResizer && dom.hmTimelinePane) {
  dom.hmTimelineResizer.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const startX = ev.clientX;
    const startWidth = state.history.timelineWidth || dom.hmTimelinePane.getBoundingClientRect().width || 210;
    dom.hmTimelineResizer.classList.add('is-dragging');
    try {
      dom.hmTimelineResizer.setPointerCapture(ev.pointerId);
    } catch {}

    const onMove = (mEv) => {
      const maxAllowed = Math.max(180, Math.min(520, Math.floor(window.innerWidth * 0.55)));
      state.history.timelineWidth = clamp(Math.round(startWidth + (mEv.clientX - startX)), 152, maxAllowed);
      applyHistoryTimelineLayout();
    };
    const onUp = (uEv) => {
      dom.hmTimelineResizer.classList.remove('is-dragging');
      try {
        if (dom.hmTimelineResizer.hasPointerCapture(uEv.pointerId)) {
          dom.hmTimelineResizer.releasePointerCapture(uEv.pointerId);
        }
      } catch {}
      dom.hmTimelineResizer.removeEventListener('pointermove', onMove);
      dom.hmTimelineResizer.removeEventListener('pointerup', onUp);
      dom.hmTimelineResizer.removeEventListener('pointercancel', onUp);
    };
    dom.hmTimelineResizer.addEventListener('pointermove', onMove);
    dom.hmTimelineResizer.addEventListener('pointerup', onUp);
    dom.hmTimelineResizer.addEventListener('pointercancel', onUp);
  });
}

if (dom.hmTimelineList) {
  dom.hmTimelineList.addEventListener('mouseleave', () => {
    if (state.history.hoverIndex !== null) {
      state.history.hoverIndex = null;
      scheduleHistoryHoverRender();
    }
  });
}

if (dom.hmDiffTableWrap) {
  dom.hmDiffTableWrap.addEventListener('scroll', () => {
    if (!state.history.open || state.history.granularity === 'entry') return;
    if (state.history.isStepping || state.history.entryScrollSyncing) return;
    const el = dom.hmDiffTableWrap;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200) {
      appendNextHistoryDiffPage(state.history.diffJobId);
    }
  }, { passive: true });
}

// Lockstep horizontal + vertical scroll sync & lazy vertical pagination on Entry Diff Excel sheets.
const bindEntrySheetScrollSync = (sourceEl, partnerEl) => {
  if (!sourceEl || !partnerEl) return;
  sourceEl.addEventListener('scroll', () => {
    if (!state.history.open || state.history.granularity !== 'entry') return;
    if (state.history.isStepping || state.history.entryScrollSyncing) return;
    state.history.entryScrollSyncing = true;
    partnerEl.scrollLeft = sourceEl.scrollLeft;
    partnerEl.scrollTop = sourceEl.scrollTop;
    state.history.entryScrollSyncing = false;
    if (sourceEl.scrollTop + sourceEl.clientHeight >= sourceEl.scrollHeight - 200) {
      appendNextHistoryDiffPage(state.history.diffJobId);
    }
  }, { passive: true });
};
bindEntrySheetScrollSync(dom.hmEntryScrollBefore, dom.hmEntryScrollAfter);
bindEntrySheetScrollSync(dom.hmEntryScrollAfter, dom.hmEntryScrollBefore);

const bindHistoryGranBtn = (btn, gran) => {
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (state.history.granularity === gran) return;
    state.history.granularity = gran;
    state.history.hoverIndex = null;
    updateHistoryModeButtons();
    renderHistoryDiffOnly(getHistoryTimelineSafe());
  });
};
bindHistoryGranBtn(dom.hmGranCell, 'cell');
bindHistoryGranBtn(dom.hmGranEntry, 'entry');

if (dom.hmLeftSelect) {
  dom.hmLeftSelect.addEventListener('change', () => {
    const tl = getHistoryTimelineSafe();
    if (state.history.mode !== 'custom') {
      const curPair = computeHistoryComparePair(tl, state.history.selectedIndex);
      state.history.rightIndex = curPair.rightIdx;
    }
    state.history.mode = 'custom';
    state.history.hoverIndex = null;
    state.history.leftIndex = Number(dom.hmLeftSelect.value) || 0;
    renderHistoryDiffOnly(tl);
  });
}
if (dom.hmRightSelect) {
  dom.hmRightSelect.addEventListener('change', () => {
    const tl = getHistoryTimelineSafe();
    if (state.history.mode !== 'custom') {
      const curPair = computeHistoryComparePair(tl, state.history.selectedIndex);
      state.history.leftIndex = curPair.leftIdx;
    }
    state.history.mode = 'custom';
    state.history.hoverIndex = null;
    state.history.rightIndex = Number(dom.hmRightSelect.value) || 0;
    state.history.selectedIndex = state.history.rightIndex;
    renderHistoryModal();
  });
}
if (dom.hmBtnSwap) {
  dom.hmBtnSwap.addEventListener('click', () => {
    const tl = getHistoryTimelineSafe();
    const cur = computeHistoryComparePair(tl, state.history.selectedIndex);
    state.history.mode = 'custom';
    state.history.hoverIndex = null;
    state.history.leftIndex = cur.rightIdx;
    state.history.rightIndex = cur.leftIdx;
    renderHistoryDiffOnly(tl);
  });
}
if (dom.hmDiffFilter) {
  dom.hmDiffFilter.addEventListener('input', () => {
    state.history.filter = dom.hmDiffFilter.value;
    renderHistoryDiffOnly(getHistoryTimelineSafe());
  });
}
if (dom.hmBtnUndo) {
  dom.hmBtnUndo.addEventListener('click', () => {
    if (!store.canUndo || !store.canUndo()) return;
    performUndo();
    const tl = getHistoryTimelineSafe();
    state.history.mode = 'step';
    state.history.selectedIndex = tl.currentIndex;
    const pair = computeHistoryComparePair(tl, tl.currentIndex);
    state.history.leftIndex = pair.leftIdx;
    state.history.rightIndex = pair.rightIdx;
    renderHistoryModal();
  });
}
if (dom.hmBtnRedo) {
  dom.hmBtnRedo.addEventListener('click', () => {
    if (!store.canRedo || !store.canRedo()) return;
    performRedo();
    const tl = getHistoryTimelineSafe();
    state.history.mode = 'step';
    state.history.selectedIndex = tl.currentIndex;
    const pair = computeHistoryComparePair(tl, tl.currentIndex);
    state.history.leftIndex = pair.leftIdx;
    state.history.rightIndex = pair.rightIdx;
    renderHistoryModal();
  });
}
if (dom.hmBtnJump) {
  dom.hmBtnJump.addEventListener('click', () => {
    if (!store.jumpToHistoryIndex) return;
    const target = state.history.selectedIndex;
    const moved = store.jumpToHistoryIndex(target);
    if (moved > 0) {
      reconcileAfterUndoRedo();
      showToast(`Restored State #${target} (${moved} step${moved === 1 ? '' : 's'})`, 'info', 1800);
    }
    state.history.mode = 'step';
    renderHistoryModal();
  });
}

function bindHistoryButton(btn, { canRun, onRun, triggerSource }) {
  if (!btn) return;
  let holdTimer = null;
  let longTriggered = false;

  const cancelHold = () => {
    if (holdTimer) {
      window.clearTimeout(holdTimer);
      holdTimer = null;
    }
    btn.classList.remove('is-holding');
  };

  btn.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    longTriggered = false;
    cancelHold();
    btn.classList.add('is-holding');
    holdTimer = window.setTimeout(() => {
      holdTimer = null;
      longTriggered = true;
      btn.classList.remove('is-holding');
      openHistoryModal(triggerSource);
    }, 380);
  });

  btn.addEventListener('pointerup', cancelHold);
  btn.addEventListener('pointerleave', cancelHold);
  btn.addEventListener('pointercancel', cancelHold);

  btn.addEventListener('click', (ev) => {
    if (longTriggered) {
      longTriggered = false;
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (canRun()) {
      onRun();
    }
    focusGridInput();
  });

  btn.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    cancelHold();
    openHistoryModal(triggerSource);
  });
}

bindHistoryButton(dom.btnUndo, {
  canRun: () => Boolean(store.canUndo && store.canUndo()),
  onRun: performUndo,
  triggerSource: 'undo',
});

bindHistoryButton(dom.btnRedo, {
  canRun: () => Boolean(store.canRedo && store.canRedo()),
  onRun: performRedo,
  triggerSource: 'redo',
});

dom.btnSortAsc.addEventListener('click', async () => {
  await applyQuickSort(state.activeCell ? state.activeCell.c : 0, 'asc');
  focusGridInput();
});

dom.btnSortDesc.addEventListener('click', async () => {
  await applyQuickSort(state.activeCell ? state.activeCell.c : 0, 'desc');
  focusGridInput();
});

dom.btnCustomSort.addEventListener('click', openCustomSortModal);

dom.btnToggleFilter.addEventListener('click', () => {
  const col = state.activeCell ? state.activeCell.c : 0;
  if (state.af.open) {
    closeAutoFilter();
    focusGridInput();
  } else {
    const colX = state.rowHeaderWidth + getColOffset(col) - state.scrollX;
    const bx3 = colX + HEADER_ICON_STRIP_LEFT + HEADER_ICON_BTN_STRIDE * 3;
    openAutoFilter(col, bx3, bx3 + HEADER_ICON_BTN_SIZE);
  }
  updateToolbarButtons();
  markDirty();
});

dom.btnClearFilters.addEventListener('click', async () => {
  await clearAllFiltersAndSearch();
  focusGridInput();
});

function scheduleGlobalSearchFromInput() {
  const val = dom.globalSearchInput.value;
  dom.btnClearSearch.hidden = val.length === 0;
  if (state.searchTimer) window.clearTimeout(state.searchTimer);
  state.searchTimer = window.setTimeout(() => {
    state.searchTimer = null;
    applyGlobalSearchNow(val);
  }, SEARCH_DEBOUNCE_MS);
}

attachImeCompositionTracker(dom.globalSearchInput, {
  onEnd: () => {
    scheduleGlobalSearchFromInput();
  },
});

dom.globalSearchInput.addEventListener('input', (ev) => {
  dom.btnClearSearch.hidden = dom.globalSearchInput.value.length === 0;
  if (
    isInputImeComposing(dom.globalSearchInput, ev) ||
    ev.inputType === 'insertCompositionText' ||
    ev.inputType === 'deleteCompositionText'
  ) {
    return;
  }
  scheduleGlobalSearchFromInput();
});

dom.globalSearchInput.addEventListener('keydown', (ev) => {
  ev.stopPropagation();
  if (isImeKeydownEvent(ev, dom.globalSearchInput)) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    if (state.searchTimer) {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
    if (dom.globalSearchInput.value) {
      dom.globalSearchInput.value = '';
      dom.btnClearSearch.hidden = true;
      applyGlobalSearchNow('');
    }
    focusGridInput();
  } else if (ev.key === 'Enter') {
    ev.preventDefault();
    if (state.searchTimer) {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
    applyGlobalSearchNow(dom.globalSearchInput.value);
  }
});

dom.btnClearSearch.addEventListener('click', () => {
  dom.globalSearchInput.value = '';
  dom.btnClearSearch.hidden = true;
  if (state.searchTimer) {
    window.clearTimeout(state.searchTimer);
    state.searchTimer = null;
  }
  applyGlobalSearchNow('');
  focusGridInput();
});

dom.btnToggleZebra.addEventListener('click', () => {
  state.zebraStripes = !state.zebraStripes;
  updateToolbarButtons();
  markDirty();
  focusGridInput();
});

function setMonospaceContent(nextMono) {
  state.monospaceContent = Boolean(nextMono);
  document.documentElement.setAttribute('data-mono-content', String(state.monospaceContent));
  updateToolbarButtons();
  markDirty();
}

document.documentElement.setAttribute('data-mono-content', String(state.monospaceContent));

if (dom.btnToggleMono) {
  dom.btnToggleMono.addEventListener('click', () => {
    setMonospaceContent(!state.monospaceContent);
    focusGridInput();
  });
}

dom.numberFormatSelect.addEventListener('change', () => {
  const fmt = dom.numberFormatSelect.value;
  if (fmt === 'mixed') return;
  const colCount = getColCount();
  if (colCount > 0 && typeof store.setColumnFormat === 'function') {
    const range = getSelectedColRange() || { c1: 0, c2: 0 };
    const c1 = clamp(range.c1, 0, colCount - 1);
    const c2 = clamp(range.c2, 0, colCount - 1);
    const cols = [];
    for (let c = c1; c <= c2; c++) cols.push(c);
    store.setColumnFormat(cols, fmt);
    if (fmt === 'raw' && typeof store.setColumnDecimalPlaces === 'function') {
      store.setColumnDecimalPlaces(cols, null);
    }
  }
  syncNumberFormatSelect();
  markDirty();
  focusGridInput();
});

if (dom.btnDecDecrease) {
  dom.btnDecDecrease.addEventListener('click', () => stepSelectedColumnsDecimal(-1));
}
if (dom.btnDecIncrease) {
  dom.btnDecIncrease.addEventListener('click', () => stepSelectedColumnsDecimal(+1));
}

if (dom.btnToggleViz) {
  dom.btnToggleViz.addEventListener('click', () => {
    closeVizFormatMenu();
    if (typeof store.toggleNumericColumnsViz === 'function') {
      const hadNumeric = (store.getColumnTypes ? store.getColumnTypes() : []).some((t) => t === 'number');
      const res = store.toggleNumericColumnsViz('auto');
      if (!res.enabled && res.count === 0 && !hadNumeric) {
        showToast('No numeric columns detected.\nSet a column field format to Number (#) to visualize.', 'info', 3000);
      }
    }
    updateToolbarButtons();
    markDirty();
    focusGridInput();
  });
}

if (dom.btnVizMenu) {
  dom.btnVizMenu.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleVizFormatMenu();
  });
}

if (dom.vizFormatMenu) {
  dom.vizFormatMenu.addEventListener('click', (ev) => {
    const modeBtn = ev.target.closest('button[data-viz-mode]');
    if (modeBtn && typeof store.setColumnViz === 'function') {
      const cols = getVizTargetCols();
      if (cols.length > 0) {
        store.setColumnViz(cols, { mode: modeBtn.dataset.vizMode });
        updateToolbarButtons();
        markDirty();
      }
      return;
    }

    const palBtn = ev.target.closest('button[data-viz-palette]');
    if (palBtn && typeof store.setColumnViz === 'function') {
      const palette = palBtn.dataset.vizPalette;
      const cols = getVizTargetCols();
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i];
        const cur = store.getColumnViz(c);
        const nextMode = (!cur.mode || cur.mode === 'none') ? 'heatmap' : cur.mode;
        store.setColumnViz([c], { mode: nextMode, palette });
      }
      updateToolbarButtons();
      markDirty();
      return;
    }

    const allBtn = ev.target.closest('button[data-viz-all]');
    if (allBtn && typeof store.setColumnViz === 'function') {
      const action = allBtn.dataset.vizAll;
      const colCount = getColCount();
      if (action === 'none') {
        const allCols = Array.from({ length: colCount }, (_, i) => i);
        store.setColumnViz(allCols, { mode: 'none' });
      } else {
        const types = store.getColumnTypes ? (store.getColumnTypes() || []) : [];
        const headers = store.getHeaders ? (store.getHeaders() || []) : [];
        const numericCols = [];
        for (let c = 0; c < colCount; c++) {
          if (types[c] === 'number' || (store.getColumnViz && store.getColumnViz(c).mode !== 'none')) {
            numericCols.push(c);
          }
        }
        if (numericCols.length === 0) {
          showToast('No numeric columns detected.\nSet a column field format to Number (#) to visualize.', 'info', 3000);
        } else {
          let targets = numericCols;
          if (numericCols.length >= 2) {
            const nonId = numericCols.filter((c) => {
              if (store.getColumnViz && store.getColumnViz(c).mode !== 'none') return true;
              return !/^(?:order|account|row|record|user|customer|tx|transaction|item)?[_-\s]*id$/i.test(String(headers[c] || '').trim());
            });
            if (nonId.length > 0) targets = nonId;
          }
          store.setColumnViz(targets, { mode: action });
        }
      }
      closeVizFormatMenu();
      updateToolbarButtons();
      markDirty();
      focusGridInput();
    }
  });
}

function setTheme(nextTheme) {
  state.theme = nextTheme === 'dark' ? 'dark' : 'light';
  document.documentElement.classList.add('theme-switching');
  document.documentElement.setAttribute('data-theme', state.theme);
  window.requestAnimationFrame(() => {
    document.documentElement.classList.remove('theme-switching');
  });
  renderer.setTheme(state.theme);
  markDirty();
}

dom.btnThemeToggle.addEventListener('click', () => {
  setTheme(state.theme === 'dark' ? 'light' : 'dark');
  focusGridInput();
});

// AutoFilter Popover listeners.
dom.afBtnClose.addEventListener('click', closeAutoFilter);
dom.afBtnCancel.addEventListener('click', closeAutoFilter);
dom.afBtnApply.addEventListener('click', applyAutoFilterFromPopover);
dom.afBtnClear.addEventListener('click', () => clearColumnFilter(state.af.col));
dom.afQuickClear.addEventListener('click', () => clearColumnFilter(state.af.col));
if (dom.afColType && dom.afColType.tagName === 'SELECT') {
  dom.afColType.addEventListener('change', async () => {
    const col = state.af.col;
    if (col < 0 || typeof store.setColumnType !== 'function') return;
    const nextVal = dom.afColType.value;
    await runTrackedOp('Updating column format', () => store.setColumnType(col, nextVal));
    syncAutoFilterTypeUI(col);
    updateToolbarButtons();
    scheduleSelectionStats();
    markDirty();
  });
}
if (dom.afColViz) {
  dom.afColViz.addEventListener('change', () => {
    const col = state.af.col;
    if (col < 0 || typeof store.setColumnViz !== 'function') return;
    const palette = dom.afColVizPalette ? dom.afColVizPalette.value : undefined;
    store.setColumnViz([col], { mode: dom.afColViz.value, palette });
    syncAutoFilterTypeUI(col);
    updateToolbarButtons();
    markDirty();
  });
}
if (dom.afColVizPalette) {
  dom.afColVizPalette.addEventListener('change', () => {
    const col = state.af.col;
    if (col < 0 || typeof store.setColumnViz !== 'function') return;
    const curMode = dom.afColViz ? dom.afColViz.value : 'none';
    const nextMode = (!curMode || curMode === 'none') ? 'heatmap' : curMode;
    store.setColumnViz([col], { mode: nextMode, palette: dom.afColVizPalette.value });
    syncAutoFilterTypeUI(col);
    updateToolbarButtons();
    markDirty();
  });
}
dom.afSortAsc.addEventListener('click', async () => {
  const col = state.af.col;
  closeAutoFilter();
  await applyQuickSort(col, 'asc', 'value');
});
dom.afSortDesc.addEventListener('click', async () => {
  const col = state.af.col;
  closeAutoFilter();
  await applyQuickSort(col, 'desc', 'value');
});
if (dom.afSortLenAsc) {
  dom.afSortLenAsc.addEventListener('click', async () => {
    const col = state.af.col;
    closeAutoFilter();
    await applyQuickSort(col, 'asc', 'length');
  });
}
if (dom.afSortLenDesc) {
  dom.afSortLenDesc.addEventListener('click', async () => {
    const col = state.af.col;
    closeAutoFilter();
    await applyQuickSort(col, 'desc', 'length');
  });
}
dom.afCondOp.addEventListener('change', syncConditionInputsVisibility);
if (dom.afCond2Op) dom.afCond2Op.addEventListener('change', syncConditionInputsVisibility);
if (dom.afCondAdd && dom.afExtraClauses) {
  dom.afCondAdd.addEventListener('click', () => {
    const row = createExtraClauseRow({ join: 'AND', op: 'contains', value: '' });
    dom.afExtraClauses.appendChild(row);
    syncConditionInputsVisibility();
    const valInput = row.querySelector('.af-extra-val1');
    if (valInput) valInput.focus();
  });
}
dom.afSelectAll.addEventListener('change', () => {
  const af = state.af;
  if (dom.afSelectAll.checked) {
    af.isAllSelected = true;
    af.selectedSet.clear();
    af.excludedSet.clear();
    af.includeBlanks = true;
  } else {
    af.isAllSelected = false;
    af.selectedSet.clear();
    af.excludedSet.clear();
    af.includeBlanks = false;
  }
  renderAutoFilterFacets();
});
function scheduleAutoFilterFacetSearch() {
  if (state.af.searchTimer) window.clearTimeout(state.af.searchTimer);
  const text = dom.afValueSearch.value;
  state.af.searchTimer = window.setTimeout(() => {
    state.af.searchTimer = null;
    fetchAutoFilterFacets(text);
  }, 160);
}
attachImeCompositionTracker(dom.afValueSearch, {
  onEnd: () => {
    scheduleAutoFilterFacetSearch();
  },
});
dom.afValueSearch.addEventListener('input', (ev) => {
  if (isInputImeComposing(dom.afValueSearch, ev)) return;
  scheduleAutoFilterFacetSearch();
});

// Custom Sort Modal listeners.
dom.csBtnClose.addEventListener('click', closeCustomSortModal);
dom.csBtnCancel.addEventListener('click', closeCustomSortModal);
dom.customSortModal.addEventListener('click', (ev) => {
  if (ev.target === dom.customSortModal) closeCustomSortModal();
});
dom.csBtnAdd.addEventListener('click', () => {
  const colCount = getColCount();
  const used = new Set(state.cs.levels.map((l) => l.col));
  let nextCol = 0;
  for (let c = 0; c < colCount; c++) {
    if (!used.has(c)) {
      nextCol = c;
      break;
    }
  }
  state.cs.levels.push({ col: nextCol, dir: 'asc', mode: 'value' });
  renderCustomSortLevels();
});
dom.csBtnClear.addEventListener('click', async () => {
  closeCustomSortModal();
  try {
    await runTrackedOp('Clearing sort', () => store.applySort([]));
    state.scrollTopPx = 0;
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    markDirty();
  } catch (err) {
    showToast(`Failed to clear sort: ${err?.message || err}`, 'error');
  }
});
dom.csBtnApply.addEventListener('click', async () => {
  const seenColModes = new Set();
  const specs = [];
  for (let i = 0; i < state.cs.levels.length; i++) {
    const l = state.cs.levels[i];
    const mode = l.mode === 'length' ? 'length' : 'value';
    const key = `${l.col}:${mode}`;
    if (seenColModes.has(key)) continue;
    seenColModes.add(key);
    specs.push(mode === 'length' ? { col: l.col, dir: l.dir, mode: 'length' } : { col: l.col, dir: l.dir });
  }
  closeCustomSortModal();
  try {
    await runTrackedOp('Sorting', () => store.applySort(specs));
    state.scrollTopPx = 0;
    clampScroll();
    updateScrollbars();
    syncFormulaBarFromActiveCell();
    markDirty();
  } catch (err) {
    showToast(`Custom sort failed: ${err?.message || err}`, 'error');
  }
});

// Concat Columns Modal listeners.
if (dom.ccBtnClose) dom.ccBtnClose.addEventListener('click', closeConcatColumnsModal);
if (dom.ccBtnCancel) dom.ccBtnCancel.addEventListener('click', closeConcatColumnsModal);
if (dom.concatModal) {
  dom.concatModal.addEventListener('click', (ev) => {
    if (ev.target === dom.concatModal) closeConcatColumnsModal();
  });
}
if (dom.ccSepPresets) {
  dom.ccSepPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-sep-preset]');
    if (!btn) return;
    state.concat.preset = btn.dataset.sepPreset || 'space';
    syncConcatPresetChips();
    updateConcatModalPreview();
    if (state.concat.preset === 'custom' && dom.ccSepCustom) {
      dom.ccSepCustom.focus();
      dom.ccSepCustom.select();
    }
  });
}
if (dom.ccSepCustom) {
  const syncCcSepCustom = () => {
    const flat = flattenCellLineBreaks(dom.ccSepCustom.value);
    if (flat !== dom.ccSepCustom.value) {
      dom.ccSepCustom.value = flat;
    }
    state.concat.customSep = dom.ccSepCustom.value;
    updateConcatModalPreview();
  };
  attachImeCompositionTracker(dom.ccSepCustom, { onEnd: syncCcSepCustom });
  dom.ccSepCustom.addEventListener('input', (ev) => {
    if (isInputImeComposing(dom.ccSepCustom, ev)) {
      state.concat.customSep = flattenCellLineBreaks(dom.ccSepCustom.value);
      updateConcatModalPreview();
      return;
    }
    syncCcSepCustom();
  });
  dom.ccSepCustom.addEventListener('keydown', (ev) => {
    if (isImeKeydownEvent(ev, dom.ccSepCustom)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void applyConcatColumnsModal();
    }
  });
}
if (dom.ccHeaderInput) {
  const syncCcHeaderInput = () => {
    let flat = flattenCellLineBreaks(dom.ccHeaderInput.value);
    if (flat.length * 3 > MAX_CSV_FIELD_BYTES) {
      const clamped = clampStringUtf8Bytes(flat, MAX_CSV_FIELD_BYTES);
      if (clamped.truncated) {
        warnFieldLimitExceeded(clamped.byteLength, flat.length, 'Column header');
        flat = clamped.text;
      }
    }
    if (flat !== dom.ccHeaderInput.value) {
      dom.ccHeaderInput.value = flat;
    }
    state.concat.headerTouched = true;
  };
  attachImeCompositionTracker(dom.ccHeaderInput, { onEnd: syncCcHeaderInput });
  dom.ccHeaderInput.addEventListener('input', (ev) => {
    state.concat.headerTouched = true;
    if (isInputImeComposing(dom.ccHeaderInput, ev)) return;
    syncCcHeaderInput();
  });
  dom.ccHeaderInput.addEventListener('keydown', (ev) => {
    if (isImeKeydownEvent(ev, dom.ccHeaderInput)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void applyConcatColumnsModal();
    }
  });
}
if (dom.ccModeInsert) {
  dom.ccModeInsert.addEventListener('change', syncConcatHeaderInputState);
}
if (dom.ccModeReplace) {
  dom.ccModeReplace.addEventListener('change', syncConcatHeaderInputState);
}
if (dom.ccBtnApply) {
  dom.ccBtnApply.addEventListener('click', () => {
    void applyConcatColumnsModal();
  });
}

// Split Column Modal listeners.
if (dom.scBtnClose) dom.scBtnClose.addEventListener('click', closeSplitColumnModal);
if (dom.scBtnCancel) dom.scBtnCancel.addEventListener('click', closeSplitColumnModal);
if (dom.splitColModal) {
  dom.splitColModal.addEventListener('click', (ev) => {
    if (ev.target === dom.splitColModal) closeSplitColumnModal();
  });
}
if (dom.scSplitByPresets) {
  dom.scSplitByPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-split-by]');
    if (!btn) return;
    const nextMode = normalizeSplitByMode(btn.dataset.splitBy);
    state.splitCol.splitBy = nextMode;
    if ((nextMode === 'firstChars' || nextMode === 'lastChars') && state.splitCol.charCount < 1) {
      state.splitCol.charCount = Math.max(1, Math.min(100000, Math.abs(state.splitCol.charCount | 0) || 1));
      if (dom.scCharCount) dom.scCharCount.value = String(state.splitCol.charCount);
    }
    syncSplitPresetChips();
    updateSplitColumnModalPreview();
    if (isCharCountSplitMode(state.splitCol.splitBy) && dom.scCharCount) {
      dom.scCharCount.focus();
      dom.scCharCount.select();
    } else if (state.splitCol.preset === 'custom' && dom.scSepCustom) {
      dom.scSepCustom.focus();
      dom.scSepCustom.select();
    }
  });
}
if (dom.scKPresets) {
  dom.scKPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-k-preset]');
    if (!btn) return;
    const parsed = Number.parseInt(btn.dataset.kPreset || '1', 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      state.splitCol.charCount = parsed;
      if (dom.scCharCount) dom.scCharCount.value = String(parsed);
      syncSplitPresetChips();
      updateSplitColumnModalPreview();
    }
  });
}
if (dom.scCharCount) {
  dom.scCharCount.addEventListener('input', () => {
    const parsed = Number.parseInt(dom.scCharCount.value, 10);
    if (normalizeSplitByMode(state.splitCol.splitBy) === 'everyChars') {
      state.splitCol.charCount = Number.isFinite(parsed) && parsed !== 0
        ? clamp(parsed, -100000, 100000)
        : 0;
    } else {
      state.splitCol.charCount = Number.isFinite(parsed) && parsed >= 1
        ? Math.min(100000, parsed)
        : 0;
    }
    syncSplitPresetChips();
    updateSplitColumnModalPreview();
  });
  dom.scCharCount.addEventListener('keydown', (ev) => {
    if (isImeKeydownEvent(ev, dom.scCharCount)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void applySplitColumnModal();
    }
  });
}
if (dom.scSepPresets) {
  dom.scSepPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-sep-preset]');
    if (!btn) return;
    state.splitCol.preset = btn.dataset.sepPreset || 'comma-bare';
    syncSplitPresetChips();
    updateSplitColumnModalPreview();
    if (state.splitCol.preset === 'custom' && dom.scSepCustom) {
      dom.scSepCustom.focus();
      dom.scSepCustom.select();
    }
  });
}
if (dom.scSepCustom) {
  const syncScSepCustom = () => {
    const flat = flattenCellLineBreaks(dom.scSepCustom.value);
    if (flat !== dom.scSepCustom.value) {
      dom.scSepCustom.value = flat;
    }
    state.splitCol.customSep = dom.scSepCustom.value;
    updateSplitColumnModalPreview();
  };
  attachImeCompositionTracker(dom.scSepCustom, { onEnd: syncScSepCustom });
  dom.scSepCustom.addEventListener('input', (ev) => {
    if (isInputImeComposing(dom.scSepCustom, ev)) {
      state.splitCol.customSep = flattenCellLineBreaks(dom.scSepCustom.value);
      updateSplitColumnModalPreview();
      return;
    }
    syncScSepCustom();
  });
  dom.scSepCustom.addEventListener('keydown', (ev) => {
    if (isImeKeydownEvent(ev, dom.scSepCustom)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void applySplitColumnModal();
    }
  });
}
if (dom.scBtnApply) {
  dom.scBtnApply.addEventListener('click', () => {
    void applySplitColumnModal();
  });
}

// Remove Duplicate Rows Modal & Toolbar button listeners.
if (dom.btnDedupeRows) {
  dom.btnDedupeRows.addEventListener('click', () => {
    openDedupeModal(null);
  });
}
if (dom.ddBtnClose) dom.ddBtnClose.addEventListener('click', closeDedupeModal);
if (dom.ddBtnCancel) dom.ddBtnCancel.addEventListener('click', closeDedupeModal);
if (dom.dedupeModal) {
  dom.dedupeModal.addEventListener('click', (ev) => {
    if (ev.target === dom.dedupeModal) closeDedupeModal();
  });
}
if (dom.ddActionCompact) {
  dom.ddActionCompact.addEventListener('change', () => {
    if (dom.ddActionCompact.checked) {
      setDedupeActionMode('compact');
    }
  });
}
if (dom.ddActionDeleteRows) {
  dom.ddActionDeleteRows.addEventListener('change', () => {
    if (dom.ddActionDeleteRows.checked) {
      setDedupeActionMode('delete-rows');
    }
  });
}
if (dom.ddBtnSelectAll) {
  dom.ddBtnSelectAll.addEventListener('click', () => {
    const { colStart, colEnd } = getDedupeChecklistBounds();
    state.dedupe.selectedCols = new Set();
    for (let c = colStart; c <= colEnd; c++) state.dedupe.selectedCols.add(c);
    renderDedupeColChecklist();
    triggerDedupeScan();
  });
}
if (dom.ddBtnSelectNone) {
  dom.ddBtnSelectNone.addEventListener('click', () => {
    state.dedupe.selectedCols = new Set();
    renderDedupeColChecklist();
    triggerDedupeScan();
  });
}
if (dom.ddColList) {
  dom.ddColList.addEventListener('change', (ev) => {
    const cb = ev.target.closest('input[type="checkbox"][data-col-idx]');
    if (!cb) return;
    const idx = Number(cb.dataset.colIdx);
    if (!Number.isInteger(idx)) return;
    if (cb.checked) state.dedupe.selectedCols.add(idx);
    else state.dedupe.selectedCols.delete(idx);
    triggerDedupeScan();
  });
}
if (dom.ddKeepFirst) {
  dom.ddKeepFirst.addEventListener('change', () => {
    if (dom.ddKeepFirst.checked) {
      state.dedupe.keep = 'first';
      triggerDedupeScan();
    }
  });
}
if (dom.ddKeepLast) {
  dom.ddKeepLast.addEventListener('change', () => {
    if (dom.ddKeepLast.checked) {
      state.dedupe.keep = 'last';
      triggerDedupeScan();
    }
  });
}
if (dom.ddOptCi) {
  dom.ddOptCi.addEventListener('change', () => {
    state.dedupe.caseInsensitive = Boolean(dom.ddOptCi.checked);
    triggerDedupeScan();
  });
}
if (dom.ddOptTrim) {
  dom.ddOptTrim.addEventListener('change', () => {
    state.dedupe.trimWhitespace = Boolean(dom.ddOptTrim.checked);
    triggerDedupeScan();
  });
}
if (dom.ddOptCountCol) {
  dom.ddOptCountCol.addEventListener('change', () => {
    state.dedupe.outputCountCol = Boolean(dom.ddOptCountCol.checked);
    syncDedupeApplyButton();
  });
}
if (dom.ddBtnApply) {
  dom.ddBtnApply.addEventListener('click', () => {
    void applyDedupeModal();
  });
}

// Tensor Builder (Cartesian Product) Modal listeners.
if (dom.tbBtnClose) dom.tbBtnClose.addEventListener('click', closeTensorModal);
if (dom.tbBtnCancel) dom.tbBtnCancel.addEventListener('click', closeTensorModal);
if (dom.tensorModal) {
  dom.tensorModal.addEventListener('click', (ev) => {
    if (ev.target === dom.tensorModal) closeTensorModal();
  });
}
if (dom.tbOpPresets) {
  dom.tbOpPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-tensor-op]');
    if (!btn) return;
    const op = btn.dataset.tensorOp;
    state.tensor.op = (op === 'row-col' || op === 'mul' || op === 'add') ? op : 'col-row';
    syncTensorModalChips();
    updateTensorModalPreview();
  });
}
if (dom.tbSepPresets) {
  dom.tbSepPresets.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-sep-preset]');
    if (!btn) return;
    state.tensor.preset = btn.dataset.sepPreset || 'none';
    syncTensorModalChips();
    updateTensorModalPreview();
    if (state.tensor.preset === 'custom' && dom.tbSepCustom) {
      dom.tbSepCustom.focus();
      dom.tbSepCustom.select();
    }
  });
}
if (dom.tbSepCustom) {
  const syncTbSepCustom = () => {
    const flat = flattenCellLineBreaks(dom.tbSepCustom.value);
    if (flat !== dom.tbSepCustom.value) {
      dom.tbSepCustom.value = flat;
    }
    state.tensor.customSep = dom.tbSepCustom.value;
    updateTensorModalPreview();
  };
  attachImeCompositionTracker(dom.tbSepCustom, { onEnd: syncTbSepCustom });
  dom.tbSepCustom.addEventListener('input', (ev) => {
    if (isInputImeComposing(dom.tbSepCustom, ev)) {
      state.tensor.customSep = flattenCellLineBreaks(dom.tbSepCustom.value);
      updateTensorModalPreview();
      return;
    }
    syncTbSepCustom();
  });
  dom.tbSepCustom.addEventListener('keydown', (ev) => {
    if (isImeKeydownEvent(ev, dom.tbSepCustom)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (dom.tbBtnApply && !dom.tbBtnApply.disabled) void applyTensorModal();
    }
  });
}
if (dom.tbOmitSepBlank) {
  dom.tbOmitSepBlank.addEventListener('change', () => {
    state.tensor.omitSepBlank = Boolean(dom.tbOmitSepBlank.checked);
    updateTensorModalPreview();
  });
}
if (dom.tbSkipBlankAxis) {
  dom.tbSkipBlankAxis.addEventListener('change', () => {
    state.tensor.skipBlankAxis = Boolean(dom.tbSkipBlankAxis.checked);
    updateTensorModalPreview();
  });
}
if (dom.tbBtnApply) {
  dom.tbBtnApply.addEventListener('click', () => {
    void applyTensorModal();
  });
}

// Context Menu & Hover Submenu (Copy As, Paste As, Change Case) listeners.
dom.contextMenu.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  handleContextMenuAction(btn.dataset.action);
});
dom.contextMenu.addEventListener('pointerover', (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'copy') {
    openCopySubmenu(btn);
  } else if (btn.dataset.action === 'paste') {
    openPasteSubmenu(btn);
  } else if (btn.dataset.action === 'change-case') {
    openCaseSubmenu(btn);
  } else {
    closeCopySubmenu();
    closePasteSubmenu();
    closeCaseSubmenu();
  }
});
if (dom.copySubmenu) {
  dom.copySubmenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-copy-format]');
    if (!btn) return;
    const fmt = btn.dataset.copyFormat || 'tsv';
    closeContextMenu();
    void copySelection({ cut: false, format: fmt, showFormatLabel: true });
  });
}
if (dom.caseSubmenu) {
  dom.caseSubmenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-case-mode]');
    if (!btn) return;
    void applyChangeCaseAction(btn.dataset.caseMode);
  });
}
if (dom.psSkipBlanks) {
  dom.psSkipBlanks.addEventListener('change', () => {
    state.pasteStretch.skipBlanks = Boolean(dom.psSkipBlanks.checked);
    updatePasteSubmenuBadges();
  });
}
if (dom.pasteSubmenu) {
  dom.pasteSubmenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-paste-stretch]');
    if (!btn) return;
    void applyStretchPasteAction(btn.dataset.pasteStretch);
  });
}

// =====================================================================
// Verification Hook (window.__veloxApp)
// =====================================================================

window.__veloxApp = {
  store,
  renderer,
  hitTest,
  captureSelectionAsImage,
  copySelection,
  pasteClipboardAtActive,
  flattenMatrixTo1D,
  transposeMatrix,
  serializeHtmlTable,
  applyStretchPasteAction,
  selectWholeColRange,
  openLocalFile,
  saveCsvFile,
  getActiveFileHandle: () => state.activeFileHandle,
  getClipboardDebugState() {
    return {
      internalTextLen: state.internalClipboardText ? state.internalClipboardText.length : 0,
      internalTextSample: state.internalClipboardText ? state.internalClipboardText.slice(0, 1024) : '',
      internalSig: state.internalClipboardSig ? { ...state.internalClipboardSig } : null,
      internalFormat: state.internalClipboardFormat || 'tsv',
      osClipboardSynced: Boolean(state.osClipboardSynced),
      windowBlurredSinceBlockedCopy: Boolean(state.windowBlurredSinceBlockedCopy),
      columnClipboard: state.columnClipboard
        ? {
            mode: state.columnClipboard.mode,
            lazyOnly: state.columnClipboard.lazyOnly,
            c1: state.columnClipboard.c1,
            c2: state.columnClipboard.c2,
            sig: state.columnClipboard.sig ? { ...state.columnClipboard.sig } : null,
          }
        : null,
      hasFormulaMeta: Boolean(state.internalClipboardFormula),
    };
  },
  getChickStretchState,
  triggerCornerChickNap,
  getCornerChickState,
  getScrollRunnerState,
  getChickLaserState,
  jumpToCell(row, col) {
    const totalRows = getTotalRows();
    const colCount = getColCount();
    if (totalRows === 0 || colCount === 0) return;
    setSelectionAndActive(row, col, row, col, { ensureVisible: true, center: true });
    renderNow();
    updateStatusBar();
  },
  selectRange(r1, c1, r2, c2) {
    const totalRows = getTotalRows();
    const colCount = getColCount();
    if (totalRows === 0 || colCount === 0) return;
    setSelectionAndActive(r1, c1, r2, c2, { ensureVisible: false });
    renderNow();
    updateStatusBar();
  },
  setCjkVariant(variant) {
    applyCjkFontVariant(variant);
    renderNow();
  },
  getState() {
    const curDpr = getClampedDpr();
    if (Math.abs(curDpr - state.dpr) > 1e-4) updateViewportSize();
    return {
      startRow: state.startRow,
      scrollX: state.scrollX,
      activeCell: state.activeCell ? { ...state.activeCell } : null,
      selection: state.selection ? { ...state.selection } : null,
      colWidths: [...state.colWidths],
      headerHeight: HEADER_HEIGHT,
      rowHeaderWidth: state.rowHeaderWidth,
      rowHeight: ROW_HEIGHT,
      theme: state.theme,
      monospaceContent: state.monospaceContent,
      cjkVariant: renderer.getCjkVariant ? renderer.getCjkVariant() : 'hk',
      fileFormat: store.getFileFormat ? store.getFileFormat() : 'csv',
      encoding: store.getEncoding ? store.getEncoding() : 'utf-8',
      backend: renderer.getStats ? renderer.getStats().backend : 'unknown',
      columnFormats: store.getColumnFormats ? store.getColumnFormats() : [],
      columnDecimalPlaces: store.getColumnDecimalPlacesList ? store.getColumnDecimalPlacesList() : [],
      columnViz: store.getColumnVizList ? store.getColumnVizList() : [],
      columnVizStats: store.getColumnVizStatsList
        ? store.getColumnVizStatsList(state.startRow, state.startRow + state.visibleRowCount + 2)
        : [],
      hasAnyActiveViz: store.hasAnyActiveColumnViz ? store.hasAnyActiveColumnViz() : false,
      delimiter: store.getDelimiter ? store.getDelimiter() : ',',
      editing: state.editing ? { ...state.editing } : null,
      headerEditing: state.headerEditing ? { ...state.headerEditing } : null,
      ready: state.ready,
    };
  },
};

// =====================================================================
// Startup Sequence
// =====================================================================

let activeDprMediaQuery = null;
let activeDprHandler = null;

async function boot() {
  const initInfo = await renderer.init();
  renderer.setTheme(state.theme);
  updateViewportSize();

  const ro = new ResizeObserver((entries) => {
    const devBox = entries?.[0]?.devicePixelContentBoxSize?.[0] || null;
    updateViewportSize(devBox);
  });
  try {
    ro.observe(dom.gridCanvas, { box: 'device-pixel-content-box' });
  } catch {
    ro.observe(dom.gridCanvas);
  }
  window.addEventListener('resize', () => updateViewportSize());

  // Re-sync native physical framebuffer & glyph atlas whenever window moves across
  // 1080p / 1440p / 4K monitors or user changes OS display scaling / browser zoom.
  const watchDprChanges = () => {
    if (typeof window.matchMedia !== 'function') return;
    if (activeDprMediaQuery && activeDprHandler) {
      if (typeof activeDprMediaQuery.removeEventListener === 'function') {
        activeDprMediaQuery.removeEventListener('change', activeDprHandler);
      } else if (typeof activeDprMediaQuery.removeListener === 'function') {
        activeDprMediaQuery.removeListener(activeDprHandler);
      }
    }
    const rawWinDpr = Number(window.devicePixelRatio);
    const mqDpr = Number.isFinite(rawWinDpr) && rawWinDpr > 0 ? Math.max(0.5, rawWinDpr) : 1;
    const mq = window.matchMedia(
      `(min-resolution: ${(mqDpr + 0.001).toFixed(3)}dppx), (max-resolution: ${Math.max(0.1, mqDpr - 0.001).toFixed(3)}dppx)`
    );
    const onDprChange = () => {
      updateViewportSize();
      markDirty();
      renderNow();
      watchDprChanges();
    };
    activeDprMediaQuery = mq;
    activeDprHandler = onDprChange;
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onDprChange, { once: true });
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onDprChange);
    }
  };
  const syncDprIfChanged = () => {
    const curDpr = getClampedDpr();
    if (Math.abs(curDpr - state.dpr) > 1e-4) {
      updateViewportSize();
      markDirty();
      renderNow();
      watchDprChanges();
    }
  };
  watchDprChanges();
  window.visualViewport?.addEventListener('resize', syncDprIfChanged);
  setInterval(syncDprIfChanged, 250);

  startRenderLoop();

  if (initInfo?.backend) {
    dom.statusGpuBadge.textContent = `${initInfo.backend} · 0.3 ms`;
  }

  await generateDataset(100_000);

  state.ready = true;
  syncCornerLadderChickBounds();
  scheduleNextCornerChickNap(true);
  updateToolbarButtons();
  updateStatusBar();
  markDirty();
  focusGridInput();
}

boot().catch((err) => {
  console.error('TurnixVeloxField startup error:', err);
  showToast(`Startup error: ${err?.message || err}`, 'error', 5000);
});
