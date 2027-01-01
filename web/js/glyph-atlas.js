/**
 * HiDPI Dynamic Shelf-Packed Glyph Texture Atlas
 *
 * Pure ES module, zero external dependencies.
 * Packs regular, bold, and compact-bold glyphs into a single 2048x2048 RGBA
 * Canvas2D backing texture rendered in pure white alpha mask so GPU shaders
 * can tint any foreground color accurately without dark fringes or halos.
 */

export const ATLAS_SIZE = 2048;
export const GLYPH_PADDING = 2; // integer px padding between packed glyphs
export const INK_MARGIN = 2;    // integer px margin for ClearType RGB subpixel fringes

export const STYLE_REGULAR = 0;
export const STYLE_BOLD = 1;
export const STYLE_SMALL_BOLD = 2;
export const STYLE_MONO = 3;

const LATIN_SANS_PREFIX =
  "'Segoe UI', -apple-system, BlinkMacSystemFont, system-ui, Roboto, 'Helvetica Neue', 'DejaVu Sans', 'Liberation Sans', Arial";
const LATIN_MONO_PREFIX =
  "'JetBrains Mono', 'SFMono-Regular', ui-monospace, 'Cascadia Mono', Menlo, Monaco, Consolas, 'DejaVu Sans Mono', 'Liberation Mono'";

const CJK_SANS_STACKS = {
  jis: "'BIZ UDPGothic', 'Hiragino Kaku Gothic ProN', 'Hiragino Sans', 'Yu Gothic UI', 'Yu Gothic', 'Meiryo UI', 'Meiryo', 'MS PGothic', 'Noto Sans CJK JP', 'Source Han Sans JP', 'IPAexGothic', 'IPAPGothic', 'IPAGothic', 'VL PGothic', 'TakaoPGothic', 'Hiragino Mincho ProN', 'Yu Mincho', 'BIZ UDPMincho', 'MS PMincho', 'IPAmjMincho', 'Noto Serif CJK JP'",
  hk: "'PingFang HK', 'PingFang TC', 'Heiti TC', 'Microsoft JhengHei UI', 'Microsoft JhengHei', 'MingLiU_HKSCS', 'MingLiU_HKSCS-ExtB', 'Noto Sans CJK HK', 'Noto Sans CJK TC', 'Noto Serif CJK HK', 'Source Han Sans HK', 'Source Han Sans HC', 'Source Han Sans TC', 'AR PL UMing HK'",
  sc: "'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Source Han Sans SC', 'WenQuanYi Zen Hei'",
  kr: "'Apple SD Gothic Neo', 'Malgun Gothic', 'Noto Sans CJK KR', 'Source Han Sans KR'",
};

const CJK_MONO_STACKS = {
  jis: "'BIZ UDGothic', 'MS Gothic', 'Osaka-Mono', 'Noto Sans Mono CJK JP', 'IPAGothic', 'VL Gothic', 'TakaoGothic', 'Hiragino Kaku Gothic ProN', 'Yu Gothic', 'Meiryo', 'BIZ UDMincho', 'MS Mincho', 'IPAmjMincho', 'Noto Sans CJK JP', 'Noto Serif CJK JP'",
  hk: "'Noto Sans Mono CJK HK', 'Noto Sans Mono CJK TC', 'MingLiU_HKSCS', 'MingLiU_HKSCS-ExtB', 'PingFang HK', 'PingFang TC', 'Heiti TC', 'Microsoft JhengHei UI', 'Noto Sans CJK HK', 'Noto Sans CJK TC', 'Noto Serif CJK HK', 'Source Han Sans HK', 'Source Han Sans HC', 'AR PL UMing HK'",
  sc: "'Noto Sans Mono CJK SC', 'WenQuanYi Zen Hei Mono', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans CJK SC'",
  kr: "'Noto Sans Mono CJK KR', 'Malgun Gothic', 'Noto Sans CJK KR'",
};

const CJK_EXT_FALLBACK_TAIL =
  "'MingLiU_HKSCS-ExtB', 'MingLiU-ExtB', 'PMingLiU-ExtB', 'SimSun-ExtB', 'Arial Unicode MS', 'Unifont-JP', 'Unifont', 'Unifont Upper'";

export function detectDefaultCjkVariant() {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    const lang = navigator.language.toLowerCase();
    if (lang.startsWith('ja')) return 'jis';
    if (lang.includes('cn') || lang.includes('hans') || lang.includes('sg')) return 'sc';
    if (lang.startsWith('ko')) return 'kr';
  }
  return 'hk';
}

export function buildCjkFontFamily(isMono = false, variant = 'hk') {
  const stacks = isMono ? CJK_MONO_STACKS : CJK_SANS_STACKS;
  const order = variant === 'jis'
    ? ['jis', 'hk', 'sc', 'kr']
    : (variant === 'sc'
      ? ['sc', 'hk', 'jis', 'kr']
      : (variant === 'kr' ? ['kr', 'jis', 'hk', 'sc'] : ['hk', 'jis', 'sc', 'kr']));
  const cjkChain = order.map((k) => stacks[k]).join(', ');
  const prefix = isMono ? LATIN_MONO_PREFIX : LATIN_SANS_PREFIX;
  const generic = isMono ? 'monospace' : 'sans-serif';
  return `${prefix}, ${cjkChain}, ${CJK_EXT_FALLBACK_TAIL}, ${generic}`;
}

export const BASE_FONT_FAMILY = buildCjkFontFamily(false, 'hk');
export const MONO_FONT_FAMILY = buildCjkFontFamily(true, 'hk');

const STYLE_SPECS = [
  { weight: '400', sizeCss: 13, isMono: false },   // STYLE_REGULAR: crisp integer spreadsheet cell text
  { weight: '600', sizeCss: 13, isMono: false },   // STYLE_BOLD: column headers, active row numbers
  { weight: '600', sizeCss: 11, isMono: false },   // STYLE_SMALL_BOLD: column letters, sort badges, type tags
  { weight: '400', sizeCss: 12.5, isMono: true },  // STYLE_MONO: ISO dates & monospace content mode
];

const GRAPHEME_SEGMENTER = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

const BMP_COMBINING_MARK_RE = /\p{M}/u;

function isCombiningOrClusterCodeUnit(code) {
  // Fast range checks + Unicode Mark (\p{M}) fallback for all BMP combining/spacing/enclosing marks,
  // Hangul Jamo (L/V/T + Ext-A/B), ZWNJ/ZWJ, kana dakuten/handakuten, variation selectors, and UTF-16 surrogates.
  if (
    (code >= 0x0300 && code <= 0x036F) ||
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x1100 && code <= 0x11FF) ||
    (code >= 0x1AB0 && code <= 0x1AFF) ||
    (code >= 0x1DC0 && code <= 0x1DFF) ||
    code === 0x200C ||
    code === 0x200D ||
    (code >= 0x20D0 && code <= 0x20FF) ||
    code === 0x3099 ||
    code === 0x309A ||
    (code >= 0xA960 && code <= 0xA97F) ||
    (code >= 0xD7B0 && code <= 0xDFFF) || // Hangul Jamo Ext-B + UTF-16 high/low surrogates (CJK Ext-B..I, IVS, Emoji)
    (code >= 0xFE00 && code <= 0xFE2F) ||
    code === 0xFF9E ||
    code === 0xFF9F
  ) {
    return true;
  }
  return BMP_COMBINING_MARK_RE.test(String.fromCharCode(code));
}

/**
 * Iterate user-perceived grapheme clusters in `str`, normalizing multi-codepoint
 * combining sequences (e.g. NFD accented Latin `e\u0301` -> `é`, Vietnamese
 * stacked diacritics, kana dakuten `か\u3099` -> `が`, CJK Ext-B surrogates, IVS)
 * so accented letters and CJK never split into detached marks or tofu boxes.
 * If `cb(grapheme)` returns `false`, iteration stops early.
 * @param {string} str
 * @param {(grapheme: string) => (boolean|void)} cb
 */
export function forEachGrapheme(str, cb) {
  const len = str.length;
  if (len === 0) return;

  let needsComplex = false;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x0300 && isCombiningOrClusterCodeUnit(c)) {
      needsComplex = true;
      break;
    }
  }

  if (!needsComplex) {
    for (let i = 0; i < len; i++) {
      if (cb(str[i]) === false) return;
    }
    return;
  }

  if (GRAPHEME_SEGMENTER) {
    for (const seg of GRAPHEME_SEGMENTER.segment(str)) {
      const raw = seg.segment;
      const cluster = raw.length > 1 ? raw.normalize('NFC') : raw;
      if (cb(cluster) === false) return;
    }
    return;
  }

  // Pure-JS fallback when Intl.Segmenter is unavailable
  const hangulType = (cp) => {
    if ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0xA960 && cp <= 0xA97C)) return 1; // L
    if ((cp >= 0x1160 && cp <= 0x11A7) || (cp >= 0xD7B0 && cp <= 0xD7C6)) return 2; // V
    if ((cp >= 0x11A8 && cp <= 0x11FF) || (cp >= 0xD7CB && cp <= 0xD7FB)) return 3; // T
    if (cp >= 0xAC00 && cp <= 0xD7A3) return (cp - 0xAC00) % 28 === 0 ? 4 : 5; // LV / LVT
    return 0;
  };
  let i = 0;
  while (i < len) {
    let end = i + 1;
    const c0 = str.charCodeAt(i);
    let cp0 = c0;
    if (c0 >= 0xD800 && c0 <= 0xDBFF && end < len) {
      const c1 = str.charCodeAt(end);
      if (c1 >= 0xDC00 && c1 <= 0xDFFF) {
        cp0 = ((c0 - 0xD800) << 10) + (c1 - 0xDC00) + 0x10000;
        end++;
      }
    }
    let prevHangul = hangulType(cp0);
    let pairedRegional = false;
    while (end < len) {
      const afterZwj = end > i && str.charCodeAt(end - 1) === 0x200D;
      const cn = str.charCodeAt(end);
      if (cn >= 0xD800 && cn <= 0xDBFF && end + 1 < len) {
        const cn2 = str.charCodeAt(end + 1);
        if (cn2 >= 0xDC00 && cn2 <= 0xDFFF) {
          const cp = ((cn - 0xD800) << 10) + (cn2 - 0xDC00) + 0x10000;
          if (
            afterZwj ||
            (cp >= 0xE0100 && cp <= 0xE01EF) ||
            (cp >= 0xE0020 && cp <= 0xE007F) ||
            (cp >= 0x1F3FB && cp <= 0x1F3FF) ||
            BMP_COMBINING_MARK_RE.test(str.slice(end, end + 2))
          ) {
            prevHangul = 0;
            end += 2;
            continue;
          }
          if (
            !pairedRegional &&
            cp0 >= 0x1F1E6 && cp0 <= 0x1F1FF &&
            cp >= 0x1F1E6 && cp <= 0x1F1FF
          ) {
            prevHangul = 0;
            pairedRegional = true;
            end += 2;
            continue;
          }
        }
        break;
      }
      const nextHangul = hangulType(cn);
      if (nextHangul !== 0 && !afterZwj) {
        const canJoinHangul =
          (prevHangul === 1 && (nextHangul === 1 || nextHangul === 2 || nextHangul === 4 || nextHangul === 5)) ||
          ((prevHangul === 2 || prevHangul === 4) && (nextHangul === 2 || nextHangul === 3)) ||
          ((prevHangul === 3 || prevHangul === 5) && nextHangul === 3);
        if (canJoinHangul) {
          prevHangul = nextHangul;
          end++;
          continue;
        }
        break;
      }
      if (
        afterZwj ||
        ((cn < 0xD800 || cn > 0xDFFF) && !(cn >= 0x1100 && cn <= 0x11FF) && isCombiningOrClusterCodeUnit(cn))
      ) {
        prevHangul = 0;
        end++;
      } else {
        break;
      }
    }
    const raw = str.slice(i, end);
    const cluster = raw.length > 1 ? raw.normalize('NFC') : raw;
    if (cb(cluster) === false) return;
    i = end;
  }
}

const EXTRA_SYMBOLS = [
  '⋯', '↑', '↓', '▾', '▲', '▼', '•', '–', '—', '…',
  '¥', '€', '£', '✓', '#', '×', '±', '°', '§', '→',
  '←', '∞', '≠', '≤', '≥',
];

const SMALL_PREWARM_CHARS =
  ' 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#↑↓▾▲▼.-/%:×(),';

const TABULAR_DIGITS = '0123456789';

const HEADER_VECTOR_ICON_KEYS = [
  'type-string', 'type-number', 'type-date', 'type-boolean',
  'sort-none', 'sort-asc', 'sort-desc', 'sort-asc-compact', 'sort-desc-compact',
  'viz-bars', 'filter-funnel',
];

function createAtlasCanvas(size) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    return canvas;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(size, size);
  }
  return null;
}

function normalizeStyle(styleOrBold) {
  if (typeof styleOrBold === 'number') {
    if (styleOrBold === STYLE_BOLD || styleOrBold === STYLE_SMALL_BOLD || styleOrBold === STYLE_MONO) {
      return styleOrBold;
    }
    return STYLE_REGULAR;
  }
  return styleOrBold ? STYLE_BOLD : STYLE_REGULAR;
}

export class GlyphAtlas {
  /**
   * @param {object} [options]
   * @param {number} [options.size=2048]
   * @param {number} [options.dpr=1]
   */
  constructor(options = {}) {
    this.size = options.size || ATLAS_SIZE;
    this.padding = GLYPH_PADDING;
    this.scale = this._clampScale(options.dpr || 1);
    this._isDark = Boolean(options.isDark);
    this._cjkVariant = options.cjkVariant || detectDefaultCjkVariant();

    this.canvas = createAtlasCanvas(this.size);
    this.ctx = this.canvas
      ? this.canvas.getContext('2d', { willReadFrequently: true, alpha: false })
      : null;

    /** @type {Array<Map<string, object>>} */
    this._maps = [new Map(), new Map(), new Map(), new Map()];
    this._fonts = ['', '', '', ''];
    this._cssFonts = new Array(STYLE_SPECS.length);
    this._metrics = [
      { ascentCss: 10, descentCss: 3, lineHeightCss: 14, tabularDigitAdvancePx: 0 },
      { ascentCss: 10, descentCss: 3, lineHeightCss: 14, tabularDigitAdvancePx: 0 },
      { ascentCss: 8.5, descentCss: 2.5, lineHeightCss: 12, tabularDigitAdvancePx: 0 },
      { ascentCss: 9.5, descentCss: 3, lineHeightCss: 13.5, tabularDigitAdvancePx: 0 },
    ];

    this._cursorX = this.padding;
    this._cursorY = this.padding;
    this._shelfHeight = 0;
    this._glyphCount = 0;

    this._dirty = false;
    this._fullDirty = false;
    this._rebuiltDirty = false;
    this._dirtyMinY = 0;
    this._dirtyMaxY = this.size;

    this._generation = 1;
    this._rebuiltThisFrame = false;

    this._initFonts();
    this._iconMap = new Map();
    this._clearAndWarm();
  }

  _clampScale(dpr) {
    const n = Number(dpr);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return Math.max(0.5, Math.min(4, n));
  }

  _initFonts() {
    const sansFam = buildCjkFontFamily(false, this._cjkVariant);
    const monoFam = buildCjkFontFamily(true, this._cjkVariant);
    for (let i = 0; i < STYLE_SPECS.length; i++) {
      const spec = STYLE_SPECS[i];
      const px = Math.max(8, spec.sizeCss * this.scale);
      this._fonts[i] = `${spec.weight} ${px}px ${spec.isMono ? monoFam : sansFam}`;
      this._cssFonts[i] = `${spec.weight} ${spec.sizeCss}px ${spec.isMono ? monoFam : sansFam}`;
    }

    if (!this.ctx) return;

    for (let i = 0; i < STYLE_SPECS.length; i++) {
      this.ctx.font = this._fonts[i];
      this.ctx.textBaseline = 'alphabetic';
      this.ctx.textAlign = 'left';

      const probe = this.ctx.measureText('Hg|Áy09');
      const fallbackPx = STYLE_SPECS[i].sizeCss * this.scale;
      const asc = Number.isFinite(probe.fontBoundingBoxAscent) && probe.fontBoundingBoxAscent > 0
        ? probe.fontBoundingBoxAscent
        : (Number.isFinite(probe.actualBoundingBoxAscent) && probe.actualBoundingBoxAscent > 0
          ? probe.actualBoundingBoxAscent
          : fallbackPx * 0.82);
      const desc = Number.isFinite(probe.fontBoundingBoxDescent) && probe.fontBoundingBoxDescent > 0
        ? probe.fontBoundingBoxDescent
        : (Number.isFinite(probe.actualBoundingBoxDescent) && probe.actualBoundingBoxDescent > 0
          ? probe.actualBoundingBoxDescent
          : fallbackPx * 0.22);

      // Compute uniform tabular digit advance so numeric columns align pixel-perfectly.
      let maxDigitW = 0;
      for (let d = 0; d < TABULAR_DIGITS.length; d++) {
        const w = this.ctx.measureText(TABULAR_DIGITS[d]).width;
        if (w > maxDigitW) maxDigitW = w;
      }

      this._metrics[i] = {
        ascentCss: asc / this.scale,
        descentCss: desc / this.scale,
        lineHeightCss: (asc + desc) / this.scale,
        tabularDigitAdvancePx: maxDigitW,
      };
    }
  }

  _clearAndWarm() {
    for (let i = 0; i < this._maps.length; i++) {
      this._maps[i].clear();
    }
    if (this._iconMap) this._iconMap.clear();
    this._cursorX = this.padding;
    this._cursorY = this.padding;
    this._shelfHeight = 0;
    this._glyphCount = 0;

    if (this.ctx) {
      this.ctx.fillStyle = this._isDark ? '#000000' : '#FFFFFF';
      this.ctx.fillRect(0, 0, this.size, this.size);
      this.ctx.textBaseline = 'alphabetic';
      this.ctx.textAlign = 'left';
      this.ctx.fillStyle = this._isDark ? '#FFFFFF' : '#000000';
    }

    // Keep _fullDirty false so consumeDirtyRegion() only reads back and uploads
    // the prewarmed [0, _dirtyMaxY] strip instead of a 16 MB full-atlas readback;
    // all live glyphs after rebuild reside in [0, _dirtyMaxY], and subsequent packs
    // mark their own newly allocated rows dirty before GPU sampling.
    this._fullDirty = false;
    this._rebuiltDirty = true;
    this._dirty = true;
    this._dirtyMinY = 0;
    this._dirtyMaxY = 1;

    this._prewarm();
    this._dirtyMinY = 0;
    this._dirtyMaxY = Math.min(this.size, Math.max(1, this._cursorY + this._shelfHeight + this.padding));
  }

  _prewarm() {
    if (!this.ctx) return;

    // Printable ASCII 0x20..0x7E in regular and bold
    for (let code = 0x20; code <= 0x7E; code++) {
      const ch = String.fromCharCode(code);
      this._packGlyph(ch, STYLE_REGULAR, false);
      this._packGlyph(ch, STYLE_BOLD, false);
    }

    // Common UI, currency, sort, and loading symbols in regular and bold
    for (let i = 0; i < EXTRA_SYMBOLS.length; i++) {
      const ch = EXTRA_SYMBOLS[i];
      this._packGlyph(ch, STYLE_REGULAR, false);
      this._packGlyph(ch, STYLE_BOLD, false);
    }

    // Compact bold subset for column letters, sort badges, and type indicators
    for (const ch of SMALL_PREWARM_CHARS) {
      this._packGlyph(ch, STYLE_SMALL_BOLD, false);
    }

    // Prewarm common date/number/ASCII characters in STYLE_MONO
    for (let code = 0x20; code <= 0x7E; code++) {
      this._packGlyph(String.fromCharCode(code), STYLE_MONO, false);
    }

    if (this._iconMap) {
      for (let i = 0; i < HEADER_VECTOR_ICON_KEYS.length; i++) {
        this._packVectorIcon(HEADER_VECTOR_ICON_KEYS[i], false);
      }
    }
  }

  /**
   * Call once at the start of each rendered frame so overflow rebuild happens
   * at most once per frame.
   */
  beginFrame() {
    this._rebuiltThisFrame = false;
  }

  /**
   * Switch light/dark polarity for opaque RGB subpixel rasterization.
   * @param {boolean} isDark
   * @returns {boolean} true if atlas was rebuilt
   */
  setDarkMode(isDark) {
    const next = Boolean(isDark);
    if (next === this._isDark) return false;
    this._isDark = next;
    this._generation++;
    this._clearAndWarm();
    return true;
  }

  /**
   * Update device pixel ratio scaling. Rebuilds the atlas only if the clamped
   * scale actually changes.
   * @param {number} dpr
   * @returns {boolean} true if atlas was rebuilt
   */
  setScale(dpr) {
    const next = this._clampScale(dpr);
    if (Math.abs(next - this.scale) < 1e-4) return false;
    this.scale = next;
    this._generation++;
    this._initFonts();
    this._clearAndWarm();
    return true;
  }

  /**
   * Switch CJK font priority ('jis' | 'hk' | 'sc' | 'kr') and rebuild glyph atlas if changed.
   * @param {'jis' | 'hk' | 'sc' | 'kr'} variant
   * @returns {boolean} true if atlas was rebuilt
   */
  setCjkVariant(variant) {
    const next = variant === 'jis' ? 'jis' : (variant === 'sc' ? 'sc' : (variant === 'kr' ? 'kr' : 'hk'));
    if (next === this._cjkVariant) return false;
    this._cjkVariant = next;
    this._generation++;
    this._initFonts();
    this._clearAndWarm();
    return true;
  }

  getCjkVariant() {
    return this._cjkVariant || 'hk';
  }

  /** @returns {number} monotonic counter incremented whenever the atlas is rebuilt */
  get generation() {
    return this._generation;
  }

  /** @returns {number} total packed glyphs currently resident in the atlas */
  get glyphCount() {
    return this._glyphCount;
  }

  /** @returns {boolean} */
  get isDirty() {
    return this._dirty;
  }

  /**
   * Returns baseline metrics in CSS pixels for a style.
   * @param {boolean|number} [styleOrBold=false]
   */
  getLineMetrics(styleOrBold = false) {
    return this._metrics[normalizeStyle(styleOrBold)];
  }

  /**
   * Returns the CSS font string for Canvas2D fallback rendering.
   * @param {boolean|number} [styleOrBold=false]
   * @returns {string}
   */
  getCssFont(styleOrBold = false) {
    const idx = normalizeStyle(styleOrBold);
    if (this._cssFonts && this._cssFonts[idx]) return this._cssFonts[idx];
    const spec = STYLE_SPECS[idx];
    const fam = buildCjkFontFamily(Boolean(spec.isMono), this._cjkVariant);
    return `${spec.weight} ${spec.sizeCss}px ${fam}`;
  }

  /**
   * Fast text width measurement in CSS pixels.
   * @param {string} text
   * @param {boolean|number} [isBold=false]
   * @returns {number}
   */
  measureText(text, isBold = false) {
    if (text == null) return 0;
    const str = String(text);
    if (str.length === 0) return 0;

    const style = normalizeStyle(isBold);
    let width = 0;

    forEachGrapheme(str, (cluster) => {
      const g = this.getGlyph(cluster, style);
      if (g) width += g.advanceCss;
    });

    return width;
  }

  /**
   * Look up (or dynamically pack on demand) a single glyph or grapheme cluster.
   * @param {string} ch
   * @param {boolean|number} [styleOrBold=false]
   * @returns {{ u0: number, v0: number, u1: number, v1: number, widthCss: number, heightCss: number, advanceCss: number, bearingXCss: number, bearingYCss: number, empty?: boolean }}
   */
  getGlyph(ch, styleOrBold = false) {
    const key = ch.length > 1 ? ch.normalize('NFC') : ch;
    const style = normalizeStyle(styleOrBold);
    const map = this._maps[style];
    const existing = map.get(key);
    if (existing !== undefined) return existing;
    return this._packGlyph(key, style, true);
  }

  /**
   * Mark horizontal strip [y, y + h) dirty for incremental GPU texture upload.
   * @param {number} y
   * @param {number} h
   */
  _markDirtyRows(y, h) {
    const top = Math.max(0, Math.floor(y));
    const bottom = Math.min(this.size, Math.ceil(y + h));
    if (!this._dirty) {
      this._dirty = true;
      this._dirtyMinY = top;
      this._dirtyMaxY = bottom;
    } else {
      if (top < this._dirtyMinY) this._dirtyMinY = top;
      if (bottom > this._dirtyMaxY) this._dirtyMaxY = bottom;
    }
  }

  _packGlyph(ch, style, allowRebuild) {
    const map = this._maps[style];
    const already = map.get(ch);
    if (already !== undefined) return already;

    if (!this.ctx) {
      const approxAdvPx = STYLE_SPECS[style].sizeCss * 0.56 * this.scale;
      const stub = {
        u0: 0, v0: 0, u1: 0, v1: 0,
        slotX: 0, slotY: 0, slotW: 0, slotH: 0,
        widthCss: 0, heightCss: 0,
        advanceCss: approxAdvPx / this.scale,
        advancePx: approxAdvPx,
        bearingXCss: 0, bearingYCss: 0,
        bearingXPx: 0, bearingYPx: 0,
        empty: true,
      };
      map.set(ch, stub);
      this._glyphCount++;
      return stub;
    }

    const ctx = this.ctx;
    ctx.font = this._fonts[style];
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    const m = ctx.measureText(ch);
    const rawAdvancePx = Number.isFinite(m.width) ? m.width : 0;

    // Apply uniform tabular advance for ASCII digits 0..9
    const isDigit = ch.length === 1 && ch.charCodeAt(0) >= 0x30 && ch.charCodeAt(0) <= 0x39;
    const tabularPx = this._metrics[style].tabularDigitAdvancePx;
    const advancePx = (isDigit && tabularPx > rawAdvancePx) ? tabularPx : rawAdvancePx;
    const digitCenterShiftPx = (isDigit && tabularPx > rawAdvancePx)
      ? (tabularPx - rawAdvancePx) * 0.5
      : 0;

    // Whitespace, RFC 4180 CRLF/LF/CR line breaks, and C0/C1 control chars need no texture pixels
    const code0 = ch.charCodeAt(0);
    const isLineBreak = ch === '\r\n' || ch === '\n' || ch === '\r';
    const isZeroInkCtrl = !isLineBreak && ch.length === 1 && ((code0 < 0x20 && code0 !== 0x09) || (code0 >= 0x7f && code0 <= 0x9f));
    if (ch === ' ' || ch === '\t' || ch === '\u00A0' || isLineBreak || isZeroInkCtrl) {
      let emptyAdvPx = advancePx;
      if (isZeroInkCtrl) {
        emptyAdvPx = 0;
      } else if (ch === '\t' || isLineBreak) {
        const spWidth = Number.isFinite(ctx.measureText(' ').width) && ctx.measureText(' ').width > 0
          ? ctx.measureText(' ').width
          : STYLE_SPECS[style].sizeCss * 0.32 * this.scale;
        emptyAdvPx = ch === '\t' ? spWidth * 2 : spWidth;
      }
      const emptyGlyph = {
        u0: 0, v0: 0, u1: 0, v1: 0,
        slotX: 0, slotY: 0, slotW: 0, slotH: 0,
        widthCss: 0, heightCss: 0,
        advanceCss: emptyAdvPx / this.scale,
        advancePx: emptyAdvPx,
        bearingXCss: 0, bearingYCss: 0,
        bearingXPx: 0, bearingYPx: 0,
        empty: true,
      };
      map.set(ch, emptyGlyph);
      this._glyphCount++;
      return emptyGlyph;
    }

    // Extra 1px safety headroom for non-ASCII diacritics (e.g. Vietnamese Ấ/Ệ, cedillas, CJK strokes)
    const padExtra = (ch.length > 1 || ch.charCodeAt(0) >= 0x80) ? 1 : 0;
    const bboxLeft = Number.isFinite(m.actualBoundingBoxLeft)
      ? Math.max(0, Math.ceil(m.actualBoundingBoxLeft) + padExtra)
      : padExtra;
    const bboxRight = Number.isFinite(m.actualBoundingBoxRight)
      ? Math.max(1, Math.ceil(m.actualBoundingBoxRight) + padExtra)
      : Math.max(1, Math.ceil(rawAdvancePx) + padExtra);
    const bboxAscent = Number.isFinite(m.actualBoundingBoxAscent)
      ? Math.max(0, Math.ceil(m.actualBoundingBoxAscent) + padExtra)
      : Math.ceil(this._metrics[style].ascentCss * this.scale) + padExtra;
    const bboxDescent = Number.isFinite(m.actualBoundingBoxDescent)
      ? Math.max(0, Math.ceil(m.actualBoundingBoxDescent) + padExtra)
      : Math.ceil(this._metrics[style].descentCss * this.scale) + padExtra;

    // Ensure non-zero slot bounds even for unusual control/fallback glyphs
    const drawLeft = bboxLeft;
    const drawTop = bboxAscent;
    const inkW = Math.max(1, drawLeft + Math.max(bboxRight, Math.ceil(rawAdvancePx), 1));
    const inkH = Math.max(1, drawTop + Math.max(bboxDescent, 1));

    const slotW = inkW + INK_MARGIN * 2;
    const slotH = inkH + INK_MARGIN * 2;

    if (slotW + this.padding * 2 > this.size || slotH + this.padding * 2 > this.size) {
      return this._fallbackGlyph(ch, style, advancePx);
    }

    // Advance shelf if needed
    if (this._cursorX + slotW + this.padding > this.size) {
      this._cursorX = this.padding;
      this._cursorY += this._shelfHeight + this.padding;
      this._shelfHeight = 0;
    }

    // Overflow check: clear and rebuild atlas once if completely full
    if (this._cursorY + slotH + this.padding > this.size) {
      if (allowRebuild && !this._rebuiltThisFrame) {
        this._rebuiltThisFrame = true;
        this._generation++;
        this._clearAndWarm();
        return this._packGlyph(ch, style, false);
      }
      return this._fallbackGlyph(ch, style, advancePx);
    }

    const slotX = this._cursorX;
    const slotY = this._cursorY;

    // Paint opaque polarity-matched background then render glyph for native RGB subpixel AA
    ctx.fillStyle = this._isDark ? '#000000' : '#FFFFFF';
    ctx.fillRect(slotX, slotY, slotW, slotH);
    ctx.font = this._fonts[style];
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = this._isDark ? '#FFFFFF' : '#000000';
    ctx.fillText(ch, slotX + INK_MARGIN + drawLeft, slotY + INK_MARGIN + drawTop);

    this._cursorX += slotW + this.padding;
    if (slotH > this._shelfHeight) this._shelfHeight = slotH;

    this._markDirtyRows(slotY, slotH);

    const invSize = 1 / this.size;
    const invScale = 1 / this.scale;
    const bearingXPx = digitCenterShiftPx - (drawLeft + INK_MARGIN);
    const bearingYPx = drawTop + INK_MARGIN;
    const glyph = {
      u0: slotX * invSize,
      v0: slotY * invSize,
      u1: (slotX + slotW) * invSize,
      v1: (slotY + slotH) * invSize,
      slotX,
      slotY,
      slotW,
      slotH,
      widthCss: slotW * invScale,
      heightCss: slotH * invScale,
      advanceCss: advancePx * invScale,
      advancePx,
      bearingXCss: bearingXPx * invScale,
      bearingYCss: bearingYPx * invScale,
      bearingXPx,
      bearingYPx,
      empty: false,
    };

    map.set(ch, glyph);
    this._glyphCount++;
    return glyph;
  }

  _fallbackGlyph(ch, style, advancePx) {
    const q = this._maps[style].get('?');
    if (q) return q;
    const advPx = Math.max(4, advancePx);
    return {
      u0: 0, v0: 0, u1: 0, v1: 0,
      slotX: 0, slotY: 0, slotW: 0, slotH: 0,
      widthCss: 0, heightCss: 0,
      advanceCss: advPx / this.scale,
      advancePx: advPx,
      bearingXCss: 0, bearingYCss: 0,
      bearingXPx: 0, bearingYPx: 0,
      empty: true,
    };
  }

  _drawIconVector(ctx, iconKey, ox, oy, sizePx, colorCss) {
    ctx.save();
    ctx.translate(ox, oy);
    const s = sizePx / 12;
    ctx.scale(s, s);
    ctx.fillStyle = colorCss;
    ctx.strokeStyle = colorCss;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    switch (iconKey) {
      case 'type-string': {
        const p = new Path2D('M1.6 2.0H10.4V4.1H9.1V3.25H6.7V9.3H8.15V10.4H3.85V9.3H5.3V3.25H2.9V4.1H1.6V2.0Z');
        ctx.fill(p);
        break;
      }
      case 'type-number': {
        ctx.lineWidth = 1.35;
        const p = new Path2D('M4.5 1.7L3.5 10.3 M8.5 1.7L7.5 10.3 M1.8 4.4H10.3 M1.7 7.6H10.2');
        ctx.stroke(p);
        break;
      }
      case 'type-date': {
        ctx.lineWidth = 1.2;
        const p = new Path2D('M2.3 2.7H9.7A0.9 0.9 0 0 1 10.6 3.6V9.7A0.9 0.9 0 0 1 9.7 10.6H2.3A0.9 0.9 0 0 1 1.4 9.7V3.6A0.9 0.9 0 0 1 2.3 2.7Z M1.4 5.1H10.6 M4.1 1.3V3.3 M7.9 1.3V3.3');
        ctx.stroke(p);
        ctx.fillRect(3.3, 6.5, 2.1, 2.1);
        break;
      }
      case 'type-boolean': {
        ctx.lineWidth = 1.25;
        const p = new Path2D('M3.8 3.3H8.2A2.7 2.7 0 0 1 8.2 8.7H3.8A2.7 2.7 0 0 1 3.8 3.3Z');
        ctx.stroke(p);
        ctx.beginPath();
        ctx.arc(8.0, 6.0, 1.5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'sort-none': {
        const p = new Path2D('M6.0 1.4L9.3 5.0H2.7Z M6.0 10.6L2.7 7.0H9.3Z');
        ctx.fill(p);
        break;
      }
      case 'sort-asc': {
        const p = new Path2D('M6.0 2.0L10.3 9.5H1.7Z');
        ctx.fill(p);
        break;
      }
      case 'sort-desc': {
        const p = new Path2D('M1.7 2.5H10.3L6.0 10.0Z');
        ctx.fill(p);
        break;
      }
      case 'sort-asc-compact': {
        const p = new Path2D('M3.7 2.7L6.8 8.8H0.6Z');
        ctx.fill(p);
        break;
      }
      case 'sort-desc-compact': {
        const p = new Path2D('M0.6 3.2H6.8L3.7 9.3Z');
        ctx.fill(p);
        break;
      }
      case 'viz-bars': {
        const p = new Path2D('M1.5 7.2H3.7V10.4H1.5Z M4.9 4.5H7.1V10.4H4.9Z M8.3 1.7H10.5V10.4H8.3Z');
        ctx.fill(p);
        break;
      }
      case 'filter-funnel': {
        const p = new Path2D('M1.2 1.8H10.8V2.85L7.2 6.45V10.35L4.8 9.15V6.45L1.2 2.85Z');
        ctx.fill(p);
        break;
      }
    }
    ctx.restore();
  }

  _packVectorIcon(iconKey, allowRebuild = true) {
    if (!this.ctx || !this._iconMap) return null;
    const existing = this._iconMap.get(iconKey);
    if (existing !== undefined) return existing;

    const inkPx = Math.max(8, Math.round(12 * this.scale));
    const slotW = inkPx + INK_MARGIN * 2;
    const slotH = inkPx + INK_MARGIN * 2;

    if (slotW + this.padding * 2 > this.size || slotH + this.padding * 2 > this.size) {
      return null;
    }

    if (this._cursorX + slotW + this.padding > this.size) {
      this._cursorX = this.padding;
      this._cursorY += this._shelfHeight + this.padding;
      this._shelfHeight = 0;
    }

    if (this._cursorY + slotH + this.padding > this.size) {
      if (allowRebuild && !this._rebuiltThisFrame) {
        this._rebuiltThisFrame = true;
        this._generation++;
        this._clearAndWarm();
        return this._packVectorIcon(iconKey, false);
      }
      return null;
    }

    const slotX = this._cursorX;
    const slotY = this._cursorY;

    this.ctx.fillStyle = this._isDark ? '#000000' : '#FFFFFF';
    this.ctx.fillRect(slotX, slotY, slotW, slotH);
    this._drawIconVector(
      this.ctx,
      iconKey,
      slotX + INK_MARGIN,
      slotY + INK_MARGIN,
      inkPx,
      this._isDark ? '#FFFFFF' : '#000000',
    );

    this._cursorX += slotW + this.padding;
    if (slotH > this._shelfHeight) this._shelfHeight = slotH;
    this._markDirtyRows(slotY, slotH);

    const entry = { slotX, slotY, slotW, slotH, inkPx };
    this._iconMap.set(iconKey, entry);
    return entry;
  }

  getVectorIcon(iconKey) {
    return this._iconMap.get(iconKey) || this._packVectorIcon(iconKey, true);
  }

  drawVectorIcon(ctx, iconKey, cssX, cssY, cssSize, colorCss) {
    this._drawIconVector(ctx, iconKey, cssX, cssY, cssSize, colorCss);
  }

  /**
   * Consume the accumulated dirty horizontal strip for GPU upload.
   * Returns RGB per-channel subpixel coverage in [0..255] with alpha=255.
   * @returns {null | { x: number, y: number, width: number, height: number, data: Uint8Array, full: boolean, rebuilt: boolean }}
   */
  consumeDirtyRegion() {
    if (!this._dirty || !this.ctx) return null;

    const full = this._fullDirty;
    const rebuilt = this._rebuiltDirty;
    const y = full ? 0 : Math.max(0, this._dirtyMinY);
    const maxY = full ? this.size : Math.min(this.size, this._dirtyMaxY);
    const height = Math.max(1, maxY - y);

    const imageData = this.ctx.getImageData(0, y, this.size, height);
    const out = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);

    if (!this._isDark) {
      // Light mode: black text on white canvas -> invert RGB into coverage in place
      for (let i = 0; i < out.length; i += 4) {
        out[i] = 255 - out[i];
        out[i + 1] = 255 - out[i + 1];
        out[i + 2] = 255 - out[i + 2];
        out[i + 3] = 255;
      }
    } else {
      // Dark mode: white text on black canvas -> RGB is already coverage; ensure opaque alpha
      for (let i = 3; i < out.length; i += 4) {
        out[i] = 255;
      }
    }

    this._dirty = false;
    this._fullDirty = false;
    this._rebuiltDirty = false;
    this._dirtyMinY = this.size;
    this._dirtyMaxY = 0;

    return { x: 0, y, width: this.size, height, data: out, full, rebuilt };
  }
}
