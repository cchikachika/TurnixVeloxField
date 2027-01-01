/**
 * 2-Pass Instanced GPU Grid Renderer for TurnixVeloxField
 *
 * Pure ES module, zero external dependencies.
 * Backend fallback chain:
 *   1. WebGPU (WGSL, navigator.gpu)
 *   2. WebGL2 (GLSL #version 300 es, drawArraysInstanced)
 *   3. Canvas2D (HiDPI safety fallback)
 *
 * Every GPU frame executes in 2 instanced passes (+ bottom-layer watermark quad):
 *   - Layer 0 (watermarkPipeline): bottom-right Quantum Vacuum Foam Borb (<0|a a†|0>),
 *     drawn immediately over canvasBg and occluded naturally whenever cells are non-empty.
 *   - Pass 1 (rectPipeline): 16 f32 (64 B) per instance — cell fills, zebra,
 *     search highlights, selection, borders, dashed fill preview, fill handle,
 *     headers, funnel icons, select-all triangle, and snapped 1px gridlines.
 *   - Pass 2 (glyphPipeline): 16 f32 (64 B) per instance — shelf-packed alpha
 *     mask text quads with exact per-instance CSS-pixel clipRect discard.
 */

import {
  GlyphAtlas,
  STYLE_REGULAR,
  STYLE_BOLD,
  STYLE_SMALL_BOLD,
  STYLE_MONO,
  forEachGrapheme,
} from './glyph-atlas.js';

const FLOATS_PER_INSTANCE = 16;
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4; // 64 bytes (Pass 1 rects)
const GLYPH_FLOATS_PER_INSTANCE = 20;
const GLYPH_BYTES_PER_INSTANCE = GLYPH_FLOATS_PER_INSTANCE * 4; // 80 bytes (Pass 2 glyphs)
const INITIAL_RECT_CAPACITY = 16384;
const INITIAL_GLYPH_CAPACITY = 32768;

const WATERMARK_SVG_DATA_URI = 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2264%22%20height%3D%2264%22%20viewBox%3D%220%200%2064%2064%22%20fill%3D%22none%22%20aria-label%3D%22Turnix%20(Turnix%20velox%20%C2%B7%20%26lt%3B0%7Ca%20a%E2%80%A0%7C0%26gt%3B)%20-%20Virtual%20Vacuum%20Foam%20Borb%22%3E%20%3Ccircle%20cx%3D%2232%22%20cy%3D%2232%22%20r%3D%2224%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.76%22%20stroke-dasharray%3D%223.5%202.5%22%20opacity%3D%220.68%22%20%2F%3E%20%3Cpath%20d%3D%22M%2030%205.8%20L%2033.5%208%20L%2030%2010.2%20M%2034%2053.8%20L%2030.5%2056%20L%2034%2058.2%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.5%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20%2F%3E%20%3Cpath%20d%3D%22M%2017%2042.5%20C%2017%2035.5%2018.4%2030.2%2020.8%2026%20C%2022.2%2020%2026.5%2016.5%2032%2016.5%20C%2037.5%2016.5%2041.8%2020%2043.2%2026%20C%2045.6%2030.2%2047%2035.5%2047%2042.5%20Z%22%20fill%3D%22%23D48B5C%22%20%2F%3E%20%3Cpath%20d%3D%22M%2022.8%2042.5%20C%2023.2%2035.8%2027%2032.2%2032%2032.2%20C%2037%2032.2%2040.8%2035.8%2041.2%2042.5%20Z%22%20fill%3D%22%23F7E9D7%22%20%2F%3E%20%3Cpath%20d%3D%22M%2014.8%2040.5%20C%2014.8%2037.5%2017.5%2036.2%2020.5%2038.5%20C%2019.5%2041.2%2016.8%2042.2%2014.8%2040.5%20Z%20M%2049.2%2040.5%20C%2049.2%2037.5%2046.5%2036.2%2043.5%2038.5%20C%2044.5%2041.2%2047.2%2042.2%2049.2%2040.5%20Z%22%20fill%3D%22%23875135%22%20%2F%3E%20%3Cpath%20d%3D%22M%2032%2023%20L%2036%2026.6%20L%2032%2030.4%20L%2028%2026.6%20Z%22%20fill%3D%22%236E8296%22%20%2F%3E%20%3Ccircle%20cx%3D%2225.6%22%20cy%3D%2224.5%22%20r%3D%222.56%22%20fill%3D%22%23F7E9D7%22%20%2F%3E%20%3Ccircle%20cx%3D%2225.6%22%20cy%3D%2224.5%22%20r%3D%222.05%22%20fill%3D%22%23181412%22%20%2F%3E%20%3Ccircle%20cx%3D%2225.15%22%20cy%3D%2223.84%22%20r%3D%220.78%22%20fill%3D%22%23FFFFFF%22%20%2F%3E%20%3Ccircle%20cx%3D%2238.4%22%20cy%3D%2224.5%22%20r%3D%222.56%22%20fill%3D%22%23F7E9D7%22%20%2F%3E%20%3Ccircle%20cx%3D%2238.4%22%20cy%3D%2224.5%22%20r%3D%222.05%22%20fill%3D%22%23181412%22%20%2F%3E%20%3Ccircle%20cx%3D%2237.95%22%20cy%3D%2223.84%22%20r%3D%220.78%22%20fill%3D%22%23FFFFFF%22%20%2F%3E%20%3Cpath%20d%3D%22M%2011.5%2042.5%20Q%2016.6%2039%2021.8%2042.5%20T%2032%2042.5%20T%2042.2%2042.5%20T%2052.5%2042.5%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.97%22%20stroke-linecap%3D%22round%22%20%2F%3E%20%3Ccircle%20cx%3D%2221%22%20cy%3D%2248%22%20r%3D%222.1%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.4%22%20%2F%3E%20%3Ccircle%20cx%3D%2228%22%20cy%3D%2250.2%22%20r%3D%221.4%22%20fill%3D%22%237C3AED%22%20%2F%3E%20%3Ccircle%20cx%3D%2236.5%22%20cy%3D%2249%22%20r%3D%222.3%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.4%22%20%2F%3E%20%3Ccircle%20cx%3D%2243.5%22%20cy%3D%2247.2%22%20r%3D%221.4%22%20fill%3D%22%23D48B5C%22%20%2F%3E%20%3Ccircle%20cx%3D%2218.5%22%20cy%3D%2221.5%22%20r%3D%221.4%22%20fill%3D%22%237C3AED%22%20opacity%3D%220.75%22%20%2F%3E%20%3Ccircle%20cx%3D%2246.5%22%20cy%3D%2220%22%20r%3D%221.7%22%20stroke%3D%22%237C3AED%22%20stroke-width%3D%221.3%22%20%2F%3E%20%3C%2Fsvg%3E';
const WATERMARK_SIZE_CSS = 148;
const WATERMARK_MARGIN_RIGHT = 16;
const WATERMARK_MARGIN_BOTTOM = 14;
const WATERMARK_MAX_TEX_PX = 512;
const WATERMARK_OPACITY_LIGHT = 0.45;
const WATERMARK_OPACITY_DARK = 0.48;

const BORDER_MODE_SOLID = 0.0;
const BORDER_MODE_HOLLOW = 1.0;
const BORDER_MODE_DASHED = 2.0;
const BORDER_MODE_CORNER_TRIANGLE = 3.0;
const BORDER_MODE_FUNNEL = 4.0;
const BORDER_MODE_SORT_ASC = 5.0;
const BORDER_MODE_SORT_DESC = 6.0;

const HEADER_LETTER_BAND_H = 19;
const HEADER_ICON_BAND_TOP = 19;
const HEADER_CONTROLS_BOTTOM_Y = 41;
const ICON_BTN_W = 16;
const ICON_BTN_H = 16;
const ICON_STRIP_LEFT = 5;
const ICON_BTN_STRIDE = 19; // 16px button + 3px gap -> offsets 5, 24, 43, 62
const CELL_PAD_X = 7;

const STRICT_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_CELL_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2})?/;
const ERROR_PREFIX_RE = /^#(?:ERR|CYCLE|DIV\/0!|NUM!|REF!|VALUE!|NAME\?|N\/A)/i;

// ---------------------------------------------------------------------------
// Themes (pre-parsed RGBA float tuples in [0..1] for zero-alloc rendering)
// ---------------------------------------------------------------------------

function rgba(hex, alpha = 1) {
  const h = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
  const n = parseInt(h, 16);
  return [
    ((n >> 16) & 255) / 255,
    ((n >> 8) & 255) / 255,
    (n & 255) / 255,
    alpha,
  ];
}

function rgbaToCss(c) {
  const r = Math.round(c[0] * 255);
  const g = Math.round(c[1] * 255);
  const b = Math.round(c[2] * 255);
  return c[3] >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${c[3]})`;
}

function blendColorRgb(base, overlay) {
  const a = overlay[3];
  const inv = 1 - a;
  return [
    base[0] * inv + overlay[0] * a,
    base[1] * inv + overlay[1] * a,
    base[2] * inv + overlay[2] * a,
    1,
  ];
}

function buildTheme(def) {
  const out = {};
  for (const key of Object.keys(def)) {
    out[key] = def[key];
    out[key + 'Css'] = rgbaToCss(def[key]);
  }
  return out;
}

const THEMES = {
  light: buildTheme({
    canvasBg: rgba('#FFFFFF', 1),
    zebraBg: rgba('#F8FAFC', 1),
    zebraWmTint: rgba('#5082B4', 0.04),
    gridLine: rgba('#E2E8F0', 1),
    hoverRowBg: rgba('#F1F5F9', 0.65),
    searchMatchBg: rgba('#FEF3C7', 1),
    selectionFill: rgba('#107C41', 0.10),
    selectionBorder: rgba('#107C41', 0.85),
    activeBorder: rgba('#107C41', 1),
    fillHandleOuter: rgba('#FFFFFF', 1),
    fillHandleInner: rgba('#107C41', 1),
    fillPreviewFill: rgba('#107C41', 0.06),
    fillPreviewBorder: rgba('#107C41', 0.9),
    headerBg: rgba('#F1F5F9', 1),
    headerHoverBg: rgba('#E2E8F0', 0.85),
    headerActiveBg: rgba('#E2EFE8', 1),
    headerFilteredBg: rgba('#E6F4EC', 1),
    headerActiveAccent: rgba('#107C41', 1),
    headerBorder: rgba('#CBD5E1', 1),
    headerBorderSubtle: rgba('#DCE3EC', 1),
    headerShadow1: rgba('#0F172A', 0.07),
    headerShadow2: rgba('#0F172A', 0.03),
    cornerTriangle: rgba('#94A3B8', 1),
    filterBtnBg: rgba('#FFFFFF', 0.85),
    filterBtnBorder: rgba('#CBD5E1', 1),
    filterBtnHoverBg: rgba('#DCEFE4', 1),
    filterBtnHoverBorder: rgba('#107C41', 0.65),
    filterBtnActiveBg: rgba('#107C41', 1),
    filterIcon: rgba('#1E293B', 1),
    filterIconActive: rgba('#FFFFFF', 1),
    iconSubtle: rgba('#64748B', 1),
    iconDisabled: rgba('#94A3B8', 0.65),
    iconBtnDisabledBg: rgba('#F8FAFC', 0.65),
    iconBtnDisabledBorder: rgba('#DCE3EC', 1),
    typeBtnManualBg: rgba('#DCEFE4', 1),
    typeBtnManualBorder: rgba('#107C41', 0.55),
    textPrimary: rgba('#111827', 1),
    textMuted: rgba('#111827', 1),
    textLoading: rgba('#64748B', 1),
    textHeaderLetter: rgba('#111827', 1),
    textHeaderTitle: rgba('#111827', 1),
    textHeaderActive: rgba('#0B5C2F', 1),
    textTypeTag: rgba('#1E293B', 1),
    textSortBadge: rgba('#107C41', 1),
    textError: rgba('#DC2626', 1),
    textStatusGood: rgba('#166534', 1),
    textStatusWarn: rgba('#92400E', 1),
    textStatusBad: rgba('#991B1B', 1),
  }),
  dark: buildTheme({
    canvasBg: rgba('#181A1F', 1),
    zebraBg: rgba('#1E2128', 1),
    zebraWmTint: rgba('#AEC9FF', 0.04),
    gridLine: rgba('#262A33', 1),
    hoverRowBg: rgba('#252A34', 0.72),
    searchMatchBg: rgba('#4A3B14', 0.92),
    selectionFill: rgba('#2EA043', 0.18),
    selectionBorder: rgba('#2EA043', 0.9),
    activeBorder: rgba('#2EA043', 1),
    fillHandleOuter: rgba('#181A1F', 1),
    fillHandleInner: rgba('#3FB950', 1),
    fillPreviewFill: rgba('#2EA043', 0.10),
    fillPreviewBorder: rgba('#3FB950', 0.92),
    headerBg: rgba('#20242C', 1),
    headerHoverBg: rgba('#2B313C', 1),
    headerActiveBg: rgba('#1F3327', 1),
    headerFilteredBg: rgba('#1C3026', 1),
    headerActiveAccent: rgba('#2EA043', 1),
    headerBorder: rgba('#333945', 1),
    headerBorderSubtle: rgba('#292E38', 1),
    headerShadow1: rgba('#000000', 0.28),
    headerShadow2: rgba('#000000', 0.12),
    cornerTriangle: rgba('#566070', 1),
    filterBtnBg: rgba('#262B35', 0.95),
    filterBtnBorder: rgba('#3C4352', 1),
    filterBtnHoverBg: rgba('#243E2D', 1),
    filterBtnHoverBorder: rgba('#3FB950', 0.75),
    filterBtnActiveBg: rgba('#2EA043', 1),
    filterIcon: rgba('#E2E8F0', 1),
    filterIconActive: rgba('#FFFFFF', 1),
    iconSubtle: rgba('#94A3B8', 1),
    iconDisabled: rgba('#64748B', 0.55),
    iconBtnDisabledBg: rgba('#1E222A', 0.65),
    iconBtnDisabledBorder: rgba('#2C313C', 1),
    typeBtnManualBg: rgba('#2EA043', 0.22),
    typeBtnManualBorder: rgba('#3FB950', 0.55),
    textPrimary: rgba('#F1F5F9', 1),
    textMuted: rgba('#F1F5F9', 1),
    textLoading: rgba('#94A3B8', 1),
    textHeaderLetter: rgba('#F1F5F9', 1),
    textHeaderTitle: rgba('#F1F5F9', 1),
    textHeaderActive: rgba('#56D364', 1),
    textTypeTag: rgba('#E2E8F0', 1),
    textSortBadge: rgba('#3FB950', 1),
    textError: rgba('#F87171', 1),
    textStatusGood: rgba('#4ADE80', 1),
    textStatusWarn: rgba('#FBBF24', 1),
    textStatusBad: rgba('#F87171', 1),
  }),
};

// ---------------------------------------------------------------------------
// WGSL Shaders (WebGPU)
// ---------------------------------------------------------------------------

const WGSL_RECT_SHADER = /* wgsl */ `
struct Uniforms {
  cssRes: vec2<f32>,
  pixelRes: vec2<f32>,
  dpr: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

struct RectIn {
  @location(0) rect: vec4<f32>,
  @location(1) color: vec4<f32>,
  @location(2) clipRect: vec4<f32>,
  @location(3) params: vec4<f32>, // borderWidth, borderFlag, radius, pad
};

struct RectOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) vPos: vec2<f32>,
  @location(1) vRect: vec4<f32>,
  @location(2) vColor: vec4<f32>,
  @location(3) vClip: vec4<f32>,
  @location(4) vParams: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: RectIn) -> RectOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0)
  );
  let corner = corners[vid];
  let posCss = inst.rect.xy + corner * inst.rect.zw;
  let ndcX = (posCss.x / u.cssRes.x) * 2.0 - 1.0;
  let ndcY = 1.0 - (posCss.y / u.cssRes.y) * 2.0;

  var out: RectOut;
  out.clipPos = vec4<f32>(ndcX, ndcY, 0.0, 1.0);
  out.vPos = posCss;
  out.vRect = inst.rect;
  out.vColor = inst.color;
  out.vClip = inst.clipRect;
  out.vParams = inst.params;
  return out;
}

fn sdRoundBox(p: vec2<f32>, b: vec2<f32>, r: f32) -> f32 {
  let q = abs(p) - b + vec2<f32>(r, r);
  return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
}

@fragment
fn fs_main(in: RectOut) -> @location(0) vec4<f32> {
  if (in.vPos.x < in.vClip.x || in.vPos.x > in.vClip.z ||
      in.vPos.y < in.vClip.y || in.vPos.y > in.vClip.w) {
    discard;
  }

  let w = in.vRect.z;
  let h = in.vRect.w;
  let lx = in.vPos.x - in.vRect.x;
  let ly = in.vPos.y - in.vRect.y;
  let bw = in.vParams.x;
  let mode = in.vParams.y;
  let rad = in.vParams.z;
  let aa = max(0.55 / max(u.dpr, 1.0), 0.25);

  var alpha = in.vColor.a;

  if (mode < 0.5) {
    // Mode 0: Solid fill (optional rounded corners)
    if (rad > 0.0) {
      let halfSize = vec2<f32>(w, h) * 0.5;
      let p = vec2<f32>(lx, ly) - halfSize;
      let r = min(rad, min(halfSize.x, halfSize.y));
      let d = sdRoundBox(p, halfSize, r);
      alpha = alpha * clamp(0.5 - d / (aa * 1.6), 0.0, 1.0);
    }
  } else if (mode < 1.5) {
    // Mode 1: Hollow border frame
    if (rad > 0.0) {
      let halfSize = vec2<f32>(w, h) * 0.5;
      let p = vec2<f32>(lx, ly) - halfSize;
      let r = min(rad, min(halfSize.x, halfSize.y));
      let d = sdRoundBox(p, halfSize, r);
      let outerCov = clamp(0.5 - d / (aa * 1.5), 0.0, 1.0);
      let innerCov = clamp(0.5 - (d + bw) / (aa * 1.5), 0.0, 1.0);
      alpha = alpha * max(0.0, outerCov - innerCov);
    } else {
      if (lx >= bw && lx <= (w - bw) && ly >= bw && ly <= (h - bw)) {
        discard;
      }
    }
  } else if (mode < 2.5) {
    // Mode 2: Dashed hollow border frame (Excel fill preview)
    let onH = (ly < bw || ly > (h - bw));
    let onV = (lx < bw || lx > (w - bw));
    if (!onH && !onV) {
      discard;
    }
    var dashKeep = false;
    if (onH && fract(lx / 8.0) <= 0.58) {
      dashKeep = true;
    }
    if (onV && fract(ly / 8.0) <= 0.58) {
      dashKeep = true;
    }
    if (!dashKeep) {
      discard;
    }
  } else if (mode < 3.5) {
    // Mode 3: Select-all corner right triangle (bottom-right half)
    let nu = lx / max(w, 0.001);
    let nv = ly / max(h, 0.001);
    let diag = (nu + nv - 1.0) * min(w, h) * 0.7071;
    let cov = clamp(0.5 + diag / (aa * 1.4), 0.0, 1.0);
    alpha = alpha * cov;
  } else if (mode < 4.5) {
    // Mode 4: Crisp Excel AutoFilter funnel icon SDF
    let nu = lx / max(w, 0.001);
    let nv = ly / max(h, 0.001);
    let cx = abs(nu - 0.5);
    var inShape = 0.0;
    if (nv >= 0.08 && nv <= 0.17) {
      let edge = 0.45 - cx;
      inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
    } else if (nv > 0.17 && nv <= 0.53) {
      let t = (nv - 0.17) / 0.36;
      let halfW = mix(0.42, 0.12, t);
      let edge = halfW - cx;
      inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
    } else if (nv > 0.53 && nv <= 0.92) {
      let bottom = 0.77 + (nu - 0.38) * 0.62;
      if (nv <= bottom) {
        let edge = 0.12 - cx;
        inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
      }
    }
    alpha = alpha * inShape;
  } else if (mode < 5.5) {
    // Mode 5: Filled upward sort triangle
    let nu = lx / max(w, 0.001);
    let nv = ly / max(h, 0.001);
    let cx = abs(nu - 0.5);
    let t = (nv - 0.10) / 0.80;
    let halfW = t * 0.46;
    let dSide = (halfW - cx) * w * 0.87;
    let dTop = (nv - 0.10) * h;
    let dBot = (0.90 - nv) * h;
    let d = min(dSide, min(dTop, dBot));
    let cov = clamp(0.5 + d / (aa * 1.35), 0.0, 1.0);
    alpha = alpha * cov;
  } else {
    // Mode 6: Filled downward sort triangle
    let nu = lx / max(w, 0.001);
    let nv = ly / max(h, 0.001);
    let cx = abs(nu - 0.5);
    let t = ((1.0 - nv) - 0.10) / 0.80;
    let halfW = t * 0.46;
    let dSide = (halfW - cx) * w * 0.87;
    let dTop = (nv - 0.10) * h;
    let dBot = (0.90 - nv) * h;
    let d = min(dSide, min(dTop, dBot));
    let cov = clamp(0.5 + d / (aa * 1.35), 0.0, 1.0);
    alpha = alpha * cov;
  }

  if (alpha <= 0.003) {
    discard;
  }
  return vec4<f32>(in.vColor.rgb, alpha);
}
`;

const WGSL_GLYPH_SHADER = /* wgsl */ `
struct Uniforms {
  cssRes: vec2<f32>,
  pixelRes: vec2<f32>,
  dpr: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var t_atlas: texture_2d<f32>;

struct GlyphIn {
  @location(0) rectPx: vec4<f32>,     // pxX, pxY, slotW, slotH
  @location(1) atlasRect: vec4<f32>,  // slotX, slotY, slotW, slotH
  @location(2) fgColor: vec4<f32>,
  @location(3) clipPx: vec4<f32>,
  @location(4) bgColor: vec4<f32>,
};

struct GlyphOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) vPosPx: vec2<f32>,
  @location(1) vLocalPx: vec2<f32>,
  @location(2) vAtlasRect: vec4<f32>,
  @location(3) vFg: vec4<f32>,
  @location(4) vClipPx: vec4<f32>,
  @location(5) vBg: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: GlyphIn) -> GlyphOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0)
  );
  let corner = corners[vid];
  let localPx = corner * inst.rectPx.zw;
  let posPx = inst.rectPx.xy + localPx;
  let ndcX = (posPx.x / u.pixelRes.x) * 2.0 - 1.0;
  let ndcY = 1.0 - (posPx.y / u.pixelRes.y) * 2.0;

  var out: GlyphOut;
  out.clipPos = vec4<f32>(ndcX, ndcY, 0.0, 1.0);
  out.vPosPx = posPx;
  out.vLocalPx = localPx;
  out.vAtlasRect = inst.atlasRect;
  out.vFg = inst.fgColor;
  out.vClipPx = inst.clipPx;
  out.vBg = inst.bgColor;
  return out;
}

@fragment
fn fs_main(in: GlyphOut) -> @location(0) vec4<f32> {
  if (in.vPosPx.x < in.vClipPx.x || in.vPosPx.x > in.vClipPx.z ||
      in.vPosPx.y < in.vClipPx.y || in.vPosPx.y > in.vClipPx.w) {
    discard;
  }
  let maxLocal = max(vec2<i32>(in.vAtlasRect.zw) - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let local = clamp(vec2<i32>(floor(in.vLocalPx)), vec2<i32>(0, 0), maxLocal);
  let cov = textureLoad(t_atlas, vec2<i32>(in.vAtlasRect.xy) + local, 0).rgb;
  let maxCov = max(cov.r, max(cov.g, cov.b));
  if (maxCov <= 0.004) {
    discard;
  }
  let rgb = mix(in.vBg.rgb, in.vFg.rgb, cov * in.vFg.a);
  return vec4<f32>(rgb, 1.0);
}
`;

// ---------------------------------------------------------------------------
// GLSL ES 3.00 Shaders (WebGL2 fallback)
// ---------------------------------------------------------------------------

const GLSL_RECT_VERT = `#version 300 es
precision highp float;

uniform vec2 u_resolution;

layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_color;
layout(location = 2) in vec4 a_clip;
layout(location = 3) in vec4 a_params;

out vec2 v_pos;
out vec4 v_rect;
out vec4 v_color;
out vec4 v_clip;
out vec4 v_params;

void main() {
  const vec2 corners[6] = vec2[6](
    vec2(0.0, 0.0),
    vec2(1.0, 0.0),
    vec2(0.0, 1.0),
    vec2(0.0, 1.0),
    vec2(1.0, 0.0),
    vec2(1.0, 1.0)
  );
  vec2 corner = corners[gl_VertexID];
  vec2 posCss = a_rect.xy + corner * a_rect.zw;
  float ndcX = (posCss.x / u_resolution.x) * 2.0 - 1.0;
  float ndcY = 1.0 - (posCss.y / u_resolution.y) * 2.0;

  gl_Position = vec4(ndcX, ndcY, 0.0, 1.0);
  v_pos = posCss;
  v_rect = a_rect;
  v_color = a_color;
  v_clip = a_clip;
  v_params = a_params;
}
`;

const GLSL_RECT_FRAG = `#version 300 es
precision highp float;

uniform float u_dpr;

in vec2 v_pos;
in vec4 v_rect;
in vec4 v_color;
in vec4 v_clip;
in vec4 v_params;

out vec4 outColor;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r, r);
  return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  if (v_pos.x < v_clip.x || v_pos.x > v_clip.z ||
      v_pos.y < v_clip.y || v_pos.y > v_clip.w) {
    discard;
  }

  float w = v_rect.z;
  float h = v_rect.w;
  float lx = v_pos.x - v_rect.x;
  float ly = v_pos.y - v_rect.y;
  float bw = v_params.x;
  float mode = v_params.y;
  float rad = v_params.z;
  float aa = max(0.55 / max(u_dpr, 1.0), 0.25);

  float alpha = v_color.a;

  if (mode < 0.5) {
    if (rad > 0.0) {
      vec2 halfSize = vec2(w, h) * 0.5;
      vec2 p = vec2(lx, ly) - halfSize;
      float r = min(rad, min(halfSize.x, halfSize.y));
      float d = sdRoundBox(p, halfSize, r);
      alpha *= clamp(0.5 - d / (aa * 1.6), 0.0, 1.0);
    }
  } else if (mode < 1.5) {
    if (rad > 0.0) {
      vec2 halfSize = vec2(w, h) * 0.5;
      vec2 p = vec2(lx, ly) - halfSize;
      float r = min(rad, min(halfSize.x, halfSize.y));
      float d = sdRoundBox(p, halfSize, r);
      float outerCov = clamp(0.5 - d / (aa * 1.5), 0.0, 1.0);
      float innerCov = clamp(0.5 - (d + bw) / (aa * 1.5), 0.0, 1.0);
      alpha *= max(0.0, outerCov - innerCov);
    } else {
      if (lx >= bw && lx <= (w - bw) && ly >= bw && ly <= (h - bw)) {
        discard;
      }
    }
  } else if (mode < 2.5) {
    bool onH = (ly < bw || ly > (h - bw));
    bool onV = (lx < bw || lx > (w - bw));
    if (!onH && !onV) {
      discard;
    }
    bool dashKeep = false;
    if (onH && fract(lx / 8.0) <= 0.58) {
      dashKeep = true;
    }
    if (onV && fract(ly / 8.0) <= 0.58) {
      dashKeep = true;
    }
    if (!dashKeep) {
      discard;
    }
  } else if (mode < 3.5) {
    float nu = lx / max(w, 0.001);
    float nv = ly / max(h, 0.001);
    float diag = (nu + nv - 1.0) * min(w, h) * 0.7071;
    alpha *= clamp(0.5 + diag / (aa * 1.4), 0.0, 1.0);
  } else if (mode < 4.5) {
    float nu = lx / max(w, 0.001);
    float nv = ly / max(h, 0.001);
    float cx = abs(nu - 0.5);
    float inShape = 0.0;
    if (nv >= 0.08 && nv <= 0.17) {
      float edge = 0.45 - cx;
      inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
    } else if (nv > 0.17 && nv <= 0.53) {
      float t = (nv - 0.17) / 0.36;
      float halfW = mix(0.42, 0.12, t);
      float edge = halfW - cx;
      inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
    } else if (nv > 0.53 && nv <= 0.92) {
      float bottom = 0.77 + (nu - 0.38) * 0.62;
      if (nv <= bottom) {
        float edge = 0.12 - cx;
        inShape = clamp(0.5 + (edge * w) / (aa * 1.6), 0.0, 1.0);
      }
    }
    alpha *= inShape;
  } else if (mode < 5.5) {
    // Mode 5: Filled upward sort triangle
    float nu = lx / max(w, 0.001);
    float nv = ly / max(h, 0.001);
    float cx = abs(nu - 0.5);
    float t = (nv - 0.10) / 0.80;
    float halfW = t * 0.46;
    float dSide = (halfW - cx) * w * 0.87;
    float dTop = (nv - 0.10) * h;
    float dBot = (0.90 - nv) * h;
    float d = min(dSide, min(dTop, dBot));
    float cov = clamp(0.5 + d / (aa * 1.35), 0.0, 1.0);
    alpha *= cov;
  } else {
    // Mode 6: Filled downward sort triangle
    float nu = lx / max(w, 0.001);
    float nv = ly / max(h, 0.001);
    float cx = abs(nu - 0.5);
    float t = ((1.0 - nv) - 0.10) / 0.80;
    float halfW = t * 0.46;
    float dSide = (halfW - cx) * w * 0.87;
    float dTop = (nv - 0.10) * h;
    float dBot = (0.90 - nv) * h;
    float d = min(dSide, min(dTop, dBot));
    float cov = clamp(0.5 + d / (aa * 1.35), 0.0, 1.0);
    alpha *= cov;
  }

  if (alpha <= 0.003) {
    discard;
  }
  outColor = vec4(v_color.rgb, alpha);
}
`;

const GLSL_GLYPH_VERT = `#version 300 es
precision highp float;

uniform vec2 u_pixelRes;

layout(location = 0) in vec4 a_rectPx;
layout(location = 1) in vec4 a_atlasRect;
layout(location = 2) in vec4 a_fgColor;
layout(location = 3) in vec4 a_clipPx;
layout(location = 4) in vec4 a_bgColor;

out vec2 v_posPx;
out vec2 v_localPx;
out vec4 v_atlasRect;
out vec4 v_fgColor;
out vec4 v_clipPx;
out vec4 v_bgColor;

void main() {
  const vec2 corners[6] = vec2[6](
    vec2(0.0, 0.0),
    vec2(1.0, 0.0),
    vec2(0.0, 1.0),
    vec2(0.0, 1.0),
    vec2(1.0, 0.0),
    vec2(1.0, 1.0)
  );
  vec2 corner = corners[gl_VertexID];
  vec2 localPx = corner * a_rectPx.zw;
  vec2 posPx = a_rectPx.xy + localPx;
  float ndcX = (posPx.x / u_pixelRes.x) * 2.0 - 1.0;
  float ndcY = 1.0 - (posPx.y / u_pixelRes.y) * 2.0;

  gl_Position = vec4(ndcX, ndcY, 0.0, 1.0);
  v_posPx = posPx;
  v_localPx = localPx;
  v_atlasRect = a_atlasRect;
  v_fgColor = a_fgColor;
  v_clipPx = a_clipPx;
  v_bgColor = a_bgColor;
}
`;

const GLSL_GLYPH_FRAG = `#version 300 es
precision highp float;

uniform sampler2D u_atlas;

in vec2 v_posPx;
in vec2 v_localPx;
in vec4 v_atlasRect;
in vec4 v_fgColor;
in vec4 v_clipPx;
in vec4 v_bgColor;

out vec4 outColor;

void main() {
  if (v_posPx.x < v_clipPx.x || v_posPx.x > v_clipPx.z ||
      v_posPx.y < v_clipPx.y || v_posPx.y > v_clipPx.w) {
    discard;
  }
  ivec2 maxLocal = max(ivec2(v_atlasRect.zw) - ivec2(1, 1), ivec2(0, 0));
  ivec2 local = clamp(ivec2(floor(v_localPx)), ivec2(0, 0), maxLocal);
  vec3 cov = texelFetch(u_atlas, ivec2(v_atlasRect.xy) + local, 0).rgb;
  float maxCov = max(cov.r, max(cov.g, cov.b));
  if (maxCov <= 0.004) {
    discard;
  }
  vec3 rgb = mix(v_bgColor.rgb, v_fgColor.rgb, cov * v_fgColor.a);
  outColor = vec4(rgb, 1.0);
}
`;

const WGSL_WATERMARK_SHADER = /* wgsl */ `
struct WmUniforms {
  rectPx: vec4<f32>,
  clipPx: vec4<f32>,
  resPx: vec2<f32>,
  opacity: f32,
  pad0: f32,
};

@group(0) @binding(0) var<uniform> u: WmUniforms;
@group(0) @binding(1) var t_wm: texture_2d<f32>;

struct WmOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) vPosPx: vec2<f32>,
  @location(1) vLocalPx: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> WmOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0)
  );
  let c = corners[vid];
  let localPx = c * u.rectPx.zw;
  let posPx = u.rectPx.xy + localPx;
  let ndcX = (posPx.x / u.resPx.x) * 2.0 - 1.0;
  let ndcY = 1.0 - (posPx.y / u.resPx.y) * 2.0;
  var out: WmOut;
  out.clipPos = vec4<f32>(ndcX, ndcY, 0.0, 1.0);
  out.vPosPx = posPx;
  out.vLocalPx = localPx;
  return out;
}

@fragment
fn fs_main(in: WmOut) -> @location(0) vec4<f32> {
  if (in.vPosPx.x < u.clipPx.x || in.vPosPx.x > u.clipPx.z ||
      in.vPosPx.y < u.clipPx.y || in.vPosPx.y > u.clipPx.w) {
    discard;
  }
  let maxCoord = max(vec2<i32>(u.rectPx.zw) - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let coord = clamp(vec2<i32>(floor(in.vLocalPx)), vec2<i32>(0, 0), maxCoord);
  let texel = textureLoad(t_wm, coord, 0);
  let a = texel.a * u.opacity;
  if (a <= 0.003) {
    discard;
  }
  return vec4<f32>(texel.rgb, a);
}
`;

const GLSL_WATERMARK_VERT = `#version 300 es
precision highp float;

uniform vec4 u_rectPx;
uniform vec2 u_resPx;

out vec2 v_posPx;
out vec2 v_localPx;

void main() {
  const vec2 corners[6] = vec2[6](
    vec2(0.0, 0.0),
    vec2(1.0, 0.0),
    vec2(0.0, 1.0),
    vec2(0.0, 1.0),
    vec2(1.0, 0.0),
    vec2(1.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];
  vec2 localPx = c * u_rectPx.zw;
  vec2 posPx = u_rectPx.xy + localPx;
  float ndcX = (posPx.x / u_resPx.x) * 2.0 - 1.0;
  float ndcY = 1.0 - (posPx.y / u_resPx.y) * 2.0;
  gl_Position = vec4(ndcX, ndcY, 0.0, 1.0);
  v_posPx = posPx;
  v_localPx = localPx;
}
`;

const GLSL_WATERMARK_FRAG = `#version 300 es
precision highp float;

uniform sampler2D u_wmTex;
uniform vec4 u_rectPx;
uniform vec4 u_clipPx;
uniform float u_opacity;

in vec2 v_posPx;
in vec2 v_localPx;

out vec4 outColor;

void main() {
  if (v_posPx.x < u_clipPx.x || v_posPx.x > u_clipPx.z ||
      v_posPx.y < u_clipPx.y || v_posPx.y > u_clipPx.w) {
    discard;
  }
  ivec2 maxCoord = max(ivec2(u_rectPx.zw) - ivec2(1, 1), ivec2(0, 0));
  ivec2 coord = clamp(ivec2(floor(v_localPx)), ivec2(0, 0), maxCoord);
  vec4 texel = texelFetch(u_wmTex, coord, 0);
  float a = texel.a * u_opacity;
  if (a <= 0.003) {
    discard;
  }
  outColor = vec4(texel.rgb, a);
}
`;

// ---------------------------------------------------------------------------
// Fast Formatting & Layout Helpers
// ---------------------------------------------------------------------------

function colToLetter(index) {
  let n = index;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function formatIntComma(n) {
  const raw = String(typeof n === 'number' ? Math.trunc(n) : n);
  const neg = raw.charCodeAt(0) === 45;
  const s = neg ? raw.slice(1) : raw;
  const len = s.length;
  if (len <= 3) return raw;
  let out = '';
  let count = 0;
  for (let i = len - 1; i >= 0; i--) {
    if (count > 0 && count % 3 === 0) out = ',' + out;
    out = s[i] + out;
    count++;
  }
  return neg ? '-' + out : out;
}

function incrementUnsignedDigitString(digits) {
  const chars = digits.split('');
  let i = chars.length - 1;
  while (i >= 0) {
    const code = chars[i].charCodeAt(0);
    if (code < 57) {
      chars[i] = String.fromCharCode(code + 1);
      return chars.join('');
    }
    chars[i] = '0';
    i--;
  }
  return '1' + chars.join('');
}

function roundUnsignedDecimalString(unsigned, dec) {
  const dot = unsigned.indexOf('.');
  let intStr = dot === -1 ? unsigned : unsigned.slice(0, dot);
  if (intStr.length === 0) intStr = '0';
  const fracStr = dot === -1 ? '' : unsigned.slice(dot + 1);

  if (dec <= 0) {
    const carry = fracStr.length > 0 && fracStr.charCodeAt(0) >= 53;
    return carry ? incrementUnsignedDigitString(intStr) : intStr;
  }

  if (fracStr.length <= dec) {
    return intStr + '.' + fracStr + '0'.repeat(dec - fracStr.length);
  }

  const carry = fracStr.charCodeAt(dec) >= 53;
  const kept = fracStr.slice(0, dec);
  if (!carry) {
    return intStr + '.' + kept;
  }
  const combined = incrementUnsignedDigitString(intStr + kept);
  const splitAt = combined.length - dec;
  return combined.slice(0, splitAt) + '.' + combined.slice(splitAt);
}

function hasAnyNonZeroDigit(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 49 && c <= 57) return true;
  }
  return false;
}

export { STYLE_REGULAR, STYLE_BOLD, STYLE_SMALL_BOLD, STYLE_MONO };

export function formatNumericDisplay(rawStr, colFormat, decimalPlaces = null) {
  const hasExplicitDec = typeof decimalPlaces === 'number' && Number.isFinite(decimalPlaces);
  const fmt = colFormat || 'raw';
  if (fmt === 'raw' && !hasExplicitDec) return rawStr;
  if (!STRICT_NUM_RE.test(rawStr)) return rawStr;

  const isNeg = rawStr.charCodeAt(0) === 45;
  const unsigned = isNeg ? rawStr.slice(1) : rawStr;
  const dec = hasExplicitDec ? Math.max(0, Math.min(10, Math.round(decimalPlaces))) : null;

  if (fmt === 'currency') {
    const fixed = roundUnsignedDecimalString(unsigned, dec !== null ? dec : 2);
    const roundedNeg = isNeg && hasAnyNonZeroDigit(fixed);
    const dot = fixed.indexOf('.');
    if (dot === -1) {
      return (roundedNeg ? '-$' : '$') + formatIntComma(fixed);
    }
    const intPart = formatIntComma(fixed.slice(0, dot));
    return (roundedNeg ? '-$' : '$') + intPart + fixed.slice(dot);
  }

  if (fmt === 'comma') {
    if (dec !== null) {
      const fixed = roundUnsignedDecimalString(unsigned, dec);
      const roundedNeg = isNeg && hasAnyNonZeroDigit(fixed);
      const dot = fixed.indexOf('.');
      if (dot === -1) {
        return (roundedNeg ? '-' : '') + formatIntComma(fixed);
      }
      const intPart = formatIntComma(fixed.slice(0, dot));
      return (roundedNeg ? '-' : '') + intPart + fixed.slice(dot);
    }
    // comma formatting preserving existing fractional digits with arbitrary precision
    const dot = unsigned.indexOf('.');
    if (dot === -1) {
      return (isNeg ? '-' : '') + formatIntComma(unsigned);
    }
    const intPart = formatIntComma(unsigned.slice(0, dot));
    return (isNeg ? '-' : '') + intPart + unsigned.slice(dot);
  }

  // raw with explicit decimal places (no commas, no currency symbol)
  const fixed = roundUnsignedDecimalString(unsigned, dec);
  const roundedNeg = isNeg && hasAnyNonZeroDigit(fixed);
  return (roundedNeg ? '-' : '') + fixed;
}

function isColFiltered(filteredCols, col) {
  if (!filteredCols) return false;
  if (filteredCols instanceof Set) return filteredCols.has(col);
  if (Array.isArray(filteredCols)) return filteredCols.includes(col);
  if (typeof filteredCols.has === 'function') return filteredCols.has(col);
  if (typeof filteredCols === 'object') return Boolean(filteredCols[col]);
  return false;
}

function hasAnyFilteredCols(filteredCols) {
  if (!filteredCols) return false;
  if (filteredCols instanceof Set) return filteredCols.size > 0;
  if (Array.isArray(filteredCols)) return filteredCols.length > 0;
  if (typeof filteredCols.size === 'number') return filteredCols.size > 0;
  if (typeof filteredCols === 'object') return Object.keys(filteredCols).length > 0;
  return false;
}

function normalizeRange(range) {
  if (!range) return null;
  const r1 = Math.trunc(range.r1);
  const c1 = Math.trunc(range.c1);
  const r2 = Math.trunc(range.r2);
  const c2 = Math.trunc(range.c2);
  if (!Number.isFinite(r1) || !Number.isFinite(c1) || !Number.isFinite(r2) || !Number.isFinite(c2)) {
    return null;
  }
  return {
    rMin: Math.min(r1, r2),
    rMax: Math.max(r1, r2),
    cMin: Math.min(c1, c2),
    cMax: Math.max(c1, c2),
  };
}

function colTypeTag(type) {
  if (type === 'number') return '#';
  if (type === 'date') return 'D';
  if (type === 'boolean') return 'T/F';
  return 'Aa';
}

const STATUS_GOOD_SET = new Set([
  'Completed', 'Delivered', 'Paid', 'Approved', 'Shipped',
]);
const STATUS_WARN_SET = new Set([
  'Pending', 'Processing', 'On Hold', 'Backordered',
]);
const STATUS_BAD_SET = new Set([
  'Cancelled', 'Canceled', 'Refunded', 'Failed', 'Returned',
]);

const BOOL_GOOD_SET = new Set([
  'true', 'yes', 'y', 't', 'on', 'ok', 'enabled', 'active', 'pass', 'passed',
  '1', '係', '堅', '實', '陽', '陽性', '真性',
  '是', '對', '啱', '啟用', '開啟', '真',
]);
const BOOL_BAD_SET = new Set([
  'false', 'no', 'n', 'f', 'off', 'disabled', 'inactive', 'fail', 'failed', 'error',
  '0', '唔係', '流', '偽', '虛', '陰', '陰性', '假性',
  '否', '錯', '唔啱', '停用', '關閉', '假',
]);

function pickStatusColor(text, theme) {
  if (STATUS_GOOD_SET.has(text)) return theme.textStatusGood;
  if (STATUS_WARN_SET.has(text)) return theme.textStatusWarn;
  if (STATUS_BAD_SET.has(text)) return theme.textStatusBad;
  return null;
}

function pickSemanticCellColor(text, headerName, theme, allowZeroOneBool = true) {
  const len = text.length;
  if (len === 0 || len > 16) return null;
  if (headerName && /status/i.test(headerName)) {
    const sc = pickStatusColor(text, theme);
    if (sc) return sc;
  }
  const lower = text.trim().toLowerCase();
  if (lower.length === 0 || lower.length > 10) return null;
  if (!allowZeroOneBool && (lower === '0' || lower === '1')) return null;
  if (BOOL_GOOD_SET.has(lower)) return theme.textStatusGood;
  if (BOOL_BAD_SET.has(lower)) return theme.textStatusBad;
  return null;
}

function compileGlShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkGlProgram(gl, vertSrc, fragSrc) {
  const vs = compileGlShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileGlShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// ---------------------------------------------------------------------------
// Per-Column Data Visualization (Heatmap Color Scales & Inline Bar Charts)
// ---------------------------------------------------------------------------

const PURE_WHITE_RGBA = [1, 1, 1, 1];
const PURE_DARK_TEXT_RGBA = rgba('#111827', 1);

const VIZ_NEG_SOLID_LIGHT = rgba('#C94040', 1);
const VIZ_NEG_SOLID_DARK = rgba('#E56262', 1);
const VIZ_NEG_SOFT_LIGHT = rgba('#D95B5B', 0.28);
const VIZ_NEG_SOFT_DARK = rgba('#E56262', 0.34);
const VIZ_ZERO_AXIS_LIGHT = rgba('#64748B', 0.55);
const VIZ_ZERO_AXIS_DARK = rgba('#94A3B8', 0.50);

const VIZ_PALETTE_DEFS = {
  blue: {
    hmLight: rgba('#5B84C4', 1),
    hmDark: rgba('#2D63B8', 0.88),
    barSolidLight: rgba('#2F5D9F', 1),
    barSolidDark: rgba('#4C84D4', 1),
    barSoftLight: rgba('#5B84C4', 0.30),
    barSoftDark: rgba('#4C84D4', 0.34),
  },
  green: {
    hmLight: rgba('#5BB37B', 1),
    hmDark: rgba('#23864C', 0.88),
    barSolidLight: rgba('#2E6B47', 1),
    barSolidDark: rgba('#3FB96B', 1),
    barSoftLight: rgba('#5BB37B', 0.30),
    barSoftDark: rgba('#3FB96B', 0.34),
  },
  orange: {
    hmLight: rgba('#E8944A', 1),
    hmDark: rgba('#B8621B', 0.88),
    barSolidLight: rgba('#C86A22', 1),
    barSolidDark: rgba('#EA8D42', 1),
    barSoftLight: rgba('#E8944A', 0.32),
    barSoftDark: rgba('#EA8D42', 0.34),
  },
  red: {
    hmLight: rgba('#D95B5B', 1),
    hmDark: rgba('#A83232', 0.88),
    barSolidLight: rgba('#B83B3B', 1),
    barSolidDark: rgba('#E26060', 1),
    barSoftLight: rgba('#D95B5B', 0.28),
    barSoftDark: rgba('#E26060', 0.34),
  },
  teal: {
    hmLight: rgba('#3B9C98', 1),
    hmDark: rgba('#1F7A77', 0.88),
    barSolidLight: rgba('#217672', 1),
    barSolidDark: rgba('#3EB3AE', 1),
    barSoftLight: rgba('#3B9C98', 0.28),
    barSoftDark: rgba('#3EB3AE', 0.34),
  },
  'red-green': {
    diverging: true,
    lowPal: 'red',
    highPal: 'green',
    accentPal: 'green',
  },
  'green-red': {
    diverging: true,
    lowPal: 'green',
    highPal: 'red',
    accentPal: 'red',
  },
  'blue-red': {
    diverging: true,
    lowPal: 'blue',
    highPal: 'red',
    accentPal: 'blue',
  },
};

function parseVizCellNumber(rawStr) {
  if (rawStr == null || rawStr === '') return NaN;
  const s = typeof rawStr === 'string' ? rawStr.trim() : String(rawStr).trim();
  if (!s) return NaN;
  const c0 = s.charCodeAt(0);
  if ((c0 >= 48 && c0 <= 57) || c0 === 45 || c0 === 43 || c0 === 46) {
    const direct = Number(s);
    if (!Number.isNaN(direct) && Number.isFinite(direct)) return direct;
  }
  const negParen = c0 === 40 && s.charCodeAt(s.length - 1) === 41;
  let inner = (negParen ? s.slice(1, -1) : s).trim();
  let explicitNeg = false;
  if (inner.charCodeAt(0) === 45) {
    explicitNeg = true;
    inner = inner.slice(1).trim();
  } else if (inner.charCodeAt(0) === 43) {
    inner = inner.slice(1).trim();
  }
  let cleaned = inner.replace(/^(?:HK|US|NT|CA|AU)?[$¥€£₩]\s*/, '');
  if (cleaned.charCodeAt(0) === 45) {
    explicitNeg = true;
    cleaned = cleaned.slice(1);
  } else if (cleaned.charCodeAt(0) === 43) {
    cleaned = cleaned.slice(1);
  }
  cleaned = cleaned.replace(/[,%\s]/g, '');
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  if (Number.isNaN(n) || !Number.isFinite(n)) return NaN;
  return (negParen || explicitNeg) ? -Math.abs(n) : n;
}

function getVizPaletteEntry(paletteKey) {
  const def = VIZ_PALETTE_DEFS[paletteKey] || VIZ_PALETTE_DEFS.blue;
  if (def.diverging) {
    return VIZ_PALETTE_DEFS[def.accentPal] || VIZ_PALETTE_DEFS.blue;
  }
  return def;
}

function getVizSolidAccent(paletteKey, isDark) {
  const pal = getVizPaletteEntry(paletteKey);
  return isDark ? pal.barSolidDark : pal.barSolidLight;
}

function computeHeatmapFillColor(val, stats, paletteKey, baseBg, isDark) {
  if (!stats || !stats.hasData || !Number.isFinite(val)) return null;
  const min = stats.min;
  const max = stats.max;
  const v = Math.max(min, Math.min(max, val));
  const rawDef = VIZ_PALETTE_DEFS[paletteKey] || VIZ_PALETTE_DEFS.blue;

  let t = 0;
  let pal = rawDef;
  if (rawDef.diverging) {
    if (min < 0 && max > 0) {
      if (v < 0) {
        pal = VIZ_PALETTE_DEFS[rawDef.lowPal];
        t = Math.abs(v) / Math.abs(min);
      } else if (v > 0) {
        pal = VIZ_PALETTE_DEFS[rawDef.highPal];
        t = v / max;
      } else {
        return null;
      }
    } else {
      if (max <= min) return null;
      const span = max - min;
      const mid = Number.isFinite(span) ? min + span * 0.5 : (min * 0.5 + max * 0.5);
      if (v < mid) {
        pal = VIZ_PALETTE_DEFS[rawDef.lowPal];
        t = (mid - v) / (mid - min);
      } else if (v > mid) {
        pal = VIZ_PALETTE_DEFS[rawDef.highPal];
        t = (v - mid) / (max - mid);
      } else {
        return null;
      }
    }
  } else {
    if (max <= min) {
      if (val === 0) return null;
      t = 0.45;
    } else {
      const span = max - min;
      t = Number.isFinite(span)
        ? (v - min) / span
        : (v * 0.5 - min * 0.5) / (max * 0.5 - min * 0.5);
    }
  }

  if (!Number.isFinite(t) || t <= 0.004) return null;
  const peak = isDark ? pal.hmDark : pal.hmLight;
  const a = Math.min(1, t * peak[3]);
  const inv = 1 - a;
  return [
    baseBg[0] * inv + peak[0] * a,
    baseBg[1] * inv + peak[1] * a,
    baseBg[2] * inv + peak[2] * a,
    1,
  ];
}

// ---------------------------------------------------------------------------
// GpuGridRenderer
// ---------------------------------------------------------------------------

export class GpuGridRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    this.canvas = canvas;
    this._themeName = 'light';
    this._theme = THEMES.light;

    this._cssWidth = 800;
    this._cssHeight = 600;
    const initRawDpr = typeof window !== 'undefined' ? Number(window.devicePixelRatio) : 1;
    this._dpr = Number.isFinite(initRawDpr) && initRawDpr > 0 ? Math.max(0.5, Math.min(4, initRawDpr)) : 1;

    this._atlas = new GlyphAtlas({ dpr: this._dpr });
    this._hasMultiSort = false;

    this._backend = 'Canvas2D';
    this._adapterInfo = 'Uninitialized';
    this._initialized = false;
    this._deviceLost = false;

    // CPU-side growable instance buffers (16 f32 = 64 bytes per instance)
    this._rectCapacity = INITIAL_RECT_CAPACITY;
    this._rectData = new Float32Array(this._rectCapacity * FLOATS_PER_INSTANCE);
    this._rectCount = 0;

    this._glyphCapacity = INITIAL_GLYPH_CAPACITY;
    this._glyphData = new Float32Array(this._glyphCapacity * GLYPH_FLOATS_PER_INSTANCE);
    this._glyphCount = 0;

    // WebGPU state
    this._gpuDevice = null;
    this._gpuCtx = null;
    this._gpuFormat = null;
    this._gpuUniformBuf = null;
    this._gpuUniformData = new Float32Array(8); // 32 bytes: cssRes(2), pixelRes(2), dpr(1), pad(3)
    this._gpuRectBuf = null;
    this._gpuRectBufCap = 0;
    this._gpuGlyphBuf = null;
    this._gpuGlyphBufCap = 0;
    this._gpuAtlasTex = null;
    this._gpuSampler = null;
    this._gpuRectPipeline = null;
    this._gpuGlyphPipeline = null;
    this._gpuRectBindGroup = null;
    this._gpuGlyphBindGroup = null;
    this._gpuAtlasUploadedOnce = false;
    this._gpuWmUniformBuf = null;
    this._gpuWmUniformData = new Float32Array(12); // 48 bytes: rectPx(4), clipPx(4), resPx(2), opacity(1), pad(1)
    this._gpuWmTex = null;
    this._gpuWmPipeline = null;
    this._gpuWmBindGroup = null;
    this._gpuWmUploadedPx = 0;

    // WebGL2 state
    this._gl = null;
    this._glRectProg = null;
    this._glGlyphProg = null;
    this._glRectVao = null;
    this._glGlyphVao = null;
    this._glRectVbo = null;
    this._glRectVboCap = 0;
    this._glGlyphVbo = null;
    this._glGlyphVboCap = 0;
    this._glAtlasTex = null;
    this._glRectResLoc = null;
    this._glRectDprLoc = null;
    this._glGlyphPixelResLoc = null;
    this._glGlyphAtlasLoc = null;
    this._glAtlasUploadedOnce = false;
    this._glWmProg = null;
    this._glWmVao = null;
    this._glWmTex = null;
    this._glWmRectPxLoc = null;
    this._glWmClipPxLoc = null;
    this._glWmResPxLoc = null;
    this._glWmOpacityLoc = null;
    this._glWmTexLoc = null;
    this._glWmUploadedPx = 0;

    // Canvas2D fallback state
    this._ctx2d = null;
    this._fallbackCanvas2d = null;

    // Bottom-layer empty-field watermark asset (100% inline data: SVG, zero network)
    this._onAssetReady = null;
    this._wmImg = null;
    this._wmImgLoaded = false;
    this._wmRasterCanvas = null;
    this._wmRasterPx = 0;
    this._wmRasterData = null;
    if (typeof Image !== 'undefined') {
      const wmImg = new Image();
      wmImg.onload = () => {
        this._wmImgLoaded = true;
        this._wmRasterPx = 0;
        this._gpuWmUploadedPx = 0;
        this._glWmUploadedPx = 0;
        if (typeof this._onAssetReady === 'function') {
          this._onAssetReady();
        }
      };
      wmImg.src = WATERMARK_SVG_DATA_URI;
      this._wmImg = wmImg;
    }

    // Cached per-frame helpers
    this._colLetters = [];
    this._sortMap = new Map();
    this._lastFrameState = null;

    // Performance stats / EMA stats
    this._fps = 0;
    this._frameTimeEmaMs = 0;
    this._lastFrameTimestamp = 0;
    this._lastDrawCalls = 0;
    this._lastRectCount = 0;
    this._lastGlyphCount = 0;
  }

  setOnAssetReady(fn) {
    this._onAssetReady = typeof fn === 'function' ? fn : null;
    if (this._wmImgLoaded && this._onAssetReady) {
      this._onAssetReady();
    }
  }

  isWatermarkReady() {
    return Boolean(this._wmImgLoaded);
  }

  _getWatermarkRaster(targetPx) {
    if (!this._wmImgLoaded || !this._wmImg || typeof document === 'undefined') return null;
    const px = Math.max(32, Math.min(WATERMARK_MAX_TEX_PX, Math.round(targetPx) || WATERMARK_SIZE_CSS));
    if (this._wmRasterData && this._wmRasterPx === px) {
      return { px, data: this._wmRasterData };
    }
    if (!this._wmRasterCanvas) {
      this._wmRasterCanvas = document.createElement('canvas');
    }
    const c = this._wmRasterCanvas;
    c.width = px;
    c.height = px;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, px, px);
    ctx.drawImage(this._wmImg, 0, 0, px, px);
    const imgData = ctx.getImageData(0, 0, px, px);
    this._wmRasterPx = px;
    this._wmRasterData = imgData.data;
    return { px, data: this._wmRasterData };
  }

  /**
   * Initialize the best available rendering backend: WebGPU -> WebGL2 -> Canvas2D.
   * @returns {Promise<{ backend: 'WebGPU' | 'WebGL2' | 'Canvas2D', adapterInfo: string }>}
   */
  async init() {
    if (this._initialized) {
      return { backend: this._backend, adapterInfo: this._adapterInfo };
    }

    // 1. Primary: WebGPU
    try {
      const ok = await this._initWebGPU();
      if (ok) {
        this._backend = 'WebGPU';
        this._initialized = true;
        return { backend: this._backend, adapterInfo: this._adapterInfo };
      }
    } catch {
      this._destroyWebGPU();
    }

    // 2. Secondary hardware fallback: WebGL2
    try {
      if (this._initWebGL2()) {
        this._backend = 'WebGL2';
        this._initialized = true;
        return { backend: this._backend, adapterInfo: this._adapterInfo };
      }
    } catch {
      this._destroyWebGL2();
    }

    // 3. Tertiary safety net: HiDPI Canvas2D
    this._initCanvas2D();
    this._backend = 'Canvas2D';
    this._adapterInfo = 'Canvas2D Software/Native';
    this._initialized = true;
    return { backend: this._backend, adapterInfo: this._adapterInfo };
  }

  async _initWebGPU() {
    if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
      return false;
    }

    let adapter = null;
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    } catch {
      adapter = null;
    }
    if (!adapter) {
      try {
        adapter = await navigator.gpu.requestAdapter();
      } catch {
        return false;
      }
    }
    if (!adapter) return false;

    const device = await adapter.requestDevice();
    if (!device) return false;

    const ctx = this.canvas.getContext('webgpu');
    if (!ctx) {
      try { device.destroy(); } catch { /* noop */ }
      return false;
    }

    const format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({
      device,
      format,
      alphaMode: 'opaque',
    });

    // Uniform buffer (32 bytes: cssRes, pixelRes, dpr, pad0..2)
    const uniformBuf = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    // Atlas texture (sampled via integer textureLoad in WGSL)
    const atlasTex = device.createTexture({
      size: { width: this._atlas.size, height: this._atlas.size, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });

    const blendState = {
      color: {
        srcFactor: 'src-alpha',
        dstFactor: 'one-minus-src-alpha',
        operation: 'add',
      },
      alpha: {
        srcFactor: 'one',
        dstFactor: 'one-minus-src-alpha',
        operation: 'add',
      },
    };

    const rectModule = device.createShaderModule({ code: WGSL_RECT_SHADER });
    const rectPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: rectModule,
        entryPoint: 'vs_main',
        buffers: [{
          arrayStride: BYTES_PER_INSTANCE,
          stepMode: 'instance',
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x4' },
            { shaderLocation: 1, offset: 16, format: 'float32x4' },
            { shaderLocation: 2, offset: 32, format: 'float32x4' },
            { shaderLocation: 3, offset: 48, format: 'float32x4' },
          ],
        }],
      },
      fragment: {
        module: rectModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend: blendState }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });

    const glyphModule = device.createShaderModule({ code: WGSL_GLYPH_SHADER });
    const glyphPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: glyphModule,
        entryPoint: 'vs_main',
        buffers: [{
          arrayStride: GLYPH_BYTES_PER_INSTANCE,
          stepMode: 'instance',
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x4' },
            { shaderLocation: 1, offset: 16, format: 'float32x4' },
            { shaderLocation: 2, offset: 32, format: 'float32x4' },
            { shaderLocation: 3, offset: 48, format: 'float32x4' },
            { shaderLocation: 4, offset: 64, format: 'float32x4' },
          ],
        }],
      },
      fragment: {
        module: glyphModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend: blendState }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });

    const wmUniformBuf = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const wmTex = device.createTexture({
      size: { width: WATERMARK_MAX_TEX_PX, height: WATERMARK_MAX_TEX_PX, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const wmModule = device.createShaderModule({ code: WGSL_WATERMARK_SHADER });
    const wmPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module: wmModule,
        entryPoint: 'vs_main',
      },
      fragment: {
        module: wmModule,
        entryPoint: 'fs_main',
        targets: [{ format, blend: blendState }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    const wmBindGroup = device.createBindGroup({
      layout: wmPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: wmUniformBuf } },
        { binding: 1, resource: wmTex.createView() },
      ],
    });

    const rectBindGroup = device.createBindGroup({
      layout: rectPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
      ],
    });

    const glyphBindGroup = device.createBindGroup({
      layout: glyphPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: atlasTex.createView() },
      ],
    });

    const rectBuf = device.createBuffer({
      size: this._rectCapacity * BYTES_PER_INSTANCE,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    const glyphBuf = device.createBuffer({
      size: this._glyphCapacity * GLYPH_BYTES_PER_INSTANCE,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    this._gpuDevice = device;
    this._gpuCtx = ctx;
    this._gpuFormat = format;
    this._gpuUniformBuf = uniformBuf;
    this._gpuAtlasTex = atlasTex;
    this._gpuSampler = null;
    this._gpuRectPipeline = rectPipeline;
    this._gpuGlyphPipeline = glyphPipeline;
    this._gpuRectBindGroup = rectBindGroup;
    this._gpuGlyphBindGroup = glyphBindGroup;
    this._gpuRectBuf = rectBuf;
    this._gpuRectBufCap = this._rectCapacity;
    this._gpuGlyphBuf = glyphBuf;
    this._gpuGlyphBufCap = this._glyphCapacity;
    this._gpuAtlasUploadedOnce = false;
    this._gpuWmUniformBuf = wmUniformBuf;
    this._gpuWmTex = wmTex;
    this._gpuWmPipeline = wmPipeline;
    this._gpuWmBindGroup = wmBindGroup;
    this._gpuWmUploadedPx = 0;
    this._adapterInfo = 'WebGPU';

    device.lost.then(() => {
      if (this._gpuDevice === device && !this._deviceLost) {
        this._deviceLost = true;
        this._fallbackAfterLoss();
      }
    }).catch(() => {});

    return true;
  }

  _destroyWebGPU() {
    try { this._gpuRectBuf?.destroy(); } catch { /* noop */ }
    try { this._gpuGlyphBuf?.destroy(); } catch { /* noop */ }
    try { this._gpuUniformBuf?.destroy(); } catch { /* noop */ }
    try { this._gpuAtlasTex?.destroy(); } catch { /* noop */ }
    try { this._gpuWmUniformBuf?.destroy(); } catch { /* noop */ }
    try { this._gpuWmTex?.destroy(); } catch { /* noop */ }
    try { this._gpuDevice?.destroy(); } catch { /* noop */ }
    this._gpuDevice = null;
    this._gpuCtx = null;
    this._gpuRectBuf = null;
    this._gpuGlyphBuf = null;
    this._gpuUniformBuf = null;
    this._gpuAtlasTex = null;
    this._gpuRectPipeline = null;
    this._gpuGlyphPipeline = null;
    this._gpuRectBindGroup = null;
    this._gpuGlyphBindGroup = null;
    this._gpuAtlasUploadedOnce = false;
    this._gpuWmUniformBuf = null;
    this._gpuWmTex = null;
    this._gpuWmPipeline = null;
    this._gpuWmBindGroup = null;
    this._gpuWmUploadedPx = 0;
  }

  _initWebGL2() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) return false;

    const rectProg = linkGlProgram(gl, GLSL_RECT_VERT, GLSL_RECT_FRAG);
    const glyphProg = linkGlProgram(gl, GLSL_GLYPH_VERT, GLSL_GLYPH_FRAG);
    const wmProg = linkGlProgram(gl, GLSL_WATERMARK_VERT, GLSL_WATERMARK_FRAG);
    if (!rectProg || !glyphProg || !wmProg) {
      if (rectProg) gl.deleteProgram(rectProg);
      if (glyphProg) gl.deleteProgram(glyphProg);
      if (wmProg) gl.deleteProgram(wmProg);
      return false;
    }

    const setupInstancedVao = (cap, floatsPerInst, attribCount) => {
      const strideBytes = floatsPerInst * 4;
      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, cap * strideBytes, gl.DYNAMIC_DRAW);
      for (let loc = 0; loc < attribCount; loc++) {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, strideBytes, loc * 16);
        gl.vertexAttribDivisor(loc, 1);
      }
      gl.bindVertexArray(null);
      return { vao, vbo };
    };

    const rectState = setupInstancedVao(this._rectCapacity, FLOATS_PER_INSTANCE, 4);
    const glyphState = setupInstancedVao(this._glyphCapacity, GLYPH_FLOATS_PER_INSTANCE, 5);
    const wmVao = gl.createVertexArray();

    const atlasTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      this._atlas.size,
      this._atlas.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );

    const wmTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, wmTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      WATERMARK_MAX_TEX_PX,
      WATERMARK_MAX_TEX_PX,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );

    let info = 'WebGL2';

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      if (this._gl === gl) {
        this._deviceLost = true;
        this._fallbackAfterLoss();
      }
    }, { once: true });

    this._gl = gl;
    this._glRectProg = rectProg;
    this._glGlyphProg = glyphProg;
    this._glRectVao = rectState.vao;
    this._glRectVbo = rectState.vbo;
    this._glRectVboCap = this._rectCapacity;
    this._glGlyphVao = glyphState.vao;
    this._glGlyphVbo = glyphState.vbo;
    this._glGlyphVboCap = this._glyphCapacity;
    this._glAtlasTex = atlasTex;
    this._glRectResLoc = gl.getUniformLocation(rectProg, 'u_resolution');
    this._glRectDprLoc = gl.getUniformLocation(rectProg, 'u_dpr');
    this._glGlyphPixelResLoc = gl.getUniformLocation(glyphProg, 'u_pixelRes');
    this._glGlyphAtlasLoc = gl.getUniformLocation(glyphProg, 'u_atlas');
    this._glAtlasUploadedOnce = false;
    this._glWmProg = wmProg;
    this._glWmVao = wmVao;
    this._glWmTex = wmTex;
    this._glWmRectPxLoc = gl.getUniformLocation(wmProg, 'u_rectPx');
    this._glWmClipPxLoc = gl.getUniformLocation(wmProg, 'u_clipPx');
    this._glWmResPxLoc = gl.getUniformLocation(wmProg, 'u_resPx');
    this._glWmOpacityLoc = gl.getUniformLocation(wmProg, 'u_opacity');
    this._glWmTexLoc = gl.getUniformLocation(wmProg, 'u_wmTex');
    this._glWmUploadedPx = 0;
    this._adapterInfo = info;
    return true;
  }

  _destroyWebGL2() {
    const gl = this._gl;
    if (!gl) return;
    try {
      if (this._glRectProg) gl.deleteProgram(this._glRectProg);
      if (this._glGlyphProg) gl.deleteProgram(this._glGlyphProg);
      if (this._glWmProg) gl.deleteProgram(this._glWmProg);
      if (this._glRectVao) gl.deleteVertexArray(this._glRectVao);
      if (this._glGlyphVao) gl.deleteVertexArray(this._glGlyphVao);
      if (this._glWmVao) gl.deleteVertexArray(this._glWmVao);
      if (this._glRectVbo) gl.deleteBuffer(this._glRectVbo);
      if (this._glGlyphVbo) gl.deleteBuffer(this._glGlyphVbo);
      if (this._glAtlasTex) gl.deleteTexture(this._glAtlasTex);
      if (this._glWmTex) gl.deleteTexture(this._glWmTex);
    } catch {
      // noop
    }
    this._gl = null;
    this._glRectProg = null;
    this._glGlyphProg = null;
    this._glWmProg = null;
    this._glRectVao = null;
    this._glGlyphVao = null;
    this._glWmVao = null;
    this._glRectVbo = null;
    this._glGlyphVbo = null;
    this._glAtlasTex = null;
    this._glWmTex = null;
    this._glRectResLoc = null;
    this._glRectDprLoc = null;
    this._glGlyphPixelResLoc = null;
    this._glGlyphAtlasLoc = null;
    this._glWmRectPxLoc = null;
    this._glWmClipPxLoc = null;
    this._glWmResPxLoc = null;
    this._glWmOpacityLoc = null;
    this._glWmTexLoc = null;
    this._glRectVboCap = 0;
    this._glGlyphVboCap = 0;
    this._glAtlasUploadedOnce = false;
    this._glWmUploadedPx = 0;
  }

  _removeFallbackCanvas2D() {
    if (this._fallbackCanvas2d) {
      this._fallbackCanvas2d.remove();
      this._fallbackCanvas2d = null;
    }
  }

  _syncFallbackCanvas2DSize() {
    const fc = this._fallbackCanvas2d;
    if (!fc || !this.canvas) return;
    if (fc.width !== this.canvas.width) fc.width = this.canvas.width;
    if (fc.height !== this.canvas.height) fc.height = this.canvas.height;
    fc.style.width = this.canvas.style.width || `${this._cssWidth}px`;
    fc.style.height = this.canvas.style.height || `${this._cssHeight}px`;
  }

  _initCanvas2D() {
    let ctx = null;
    try {
      ctx = this.canvas.getContext('2d', { alpha: false });
    } catch {
      ctx = null;
    }
    if (!ctx && typeof document !== 'undefined' && this.canvas && this.canvas.parentElement) {
      if (!this._fallbackCanvas2d) {
        const fc = document.createElement('canvas');
        fc.setAttribute('aria-hidden', 'true');
        fc.style.position = 'absolute';
        fc.style.left = '0';
        fc.style.top = '0';
        fc.style.pointerEvents = 'none';
        this.canvas.insertAdjacentElement('afterend', fc);
        this._fallbackCanvas2d = fc;
      }
      this._syncFallbackCanvas2DSize();
      ctx = this._fallbackCanvas2d.getContext('2d', { alpha: false });
    }
    this._ctx2d = ctx;
  }

  _fallbackAfterLoss() {
    if (this._backend === 'WebGPU') {
      this._destroyWebGPU();
      try {
        if (this._initWebGL2()) {
          this._backend = 'WebGL2';
          this._deviceLost = false;
          if (this._lastFrameState) this.render(this._lastFrameState);
          return;
        }
      } catch {
        this._destroyWebGL2();
      }
    } else if (this._backend === 'WebGL2') {
      this._destroyWebGL2();
    }
    this._initCanvas2D();
    this._backend = 'Canvas2D';
    this._adapterInfo = 'Canvas2D Fallback';
    this._deviceLost = false;
    if (this._lastFrameState) this.render(this._lastFrameState);
  }

  /**
   * Switch visual theme between 'light' and 'dark'.
   * @param {'light' | 'dark'} theme
   */
  setTheme(theme) {
    const key = theme === 'dark' ? 'dark' : 'light';
    this._themeName = key;
    this._theme = THEMES[key];
    if (this._atlas.setDarkMode(key === 'dark')) {
      this._gpuAtlasUploadedOnce = false;
      this._glAtlasUploadedOnce = false;
    }
  }

  /**
   * Switch CJK font priority ('jis' | 'hk' | 'sc' | 'kr') so Japanese JIS X 0213
   * and Hong Kong HKSCS each render with authentic glyph shapes and zero tofu.
   * @param {'jis' | 'hk' | 'sc' | 'kr'} variant
   */
  setCjkVariant(variant) {
    if (this._atlas && typeof this._atlas.setCjkVariant === 'function') {
      if (this._atlas.setCjkVariant(variant)) {
        this._gpuAtlasUploadedOnce = false;
        this._glAtlasUploadedOnce = false;
      }
    }
  }

  getCjkVariant() {
    return this._atlas && typeof this._atlas.getCjkVariant === 'function'
      ? this._atlas.getCjkVariant()
      : 'hk';
  }

  /**
   * Resize backing framebuffer and update HiDPI glyph atlas scale if needed.
   * @param {number} cssWidth
   * @param {number} cssHeight
   * @param {number} dpr
   */
  resize(cssWidth, cssHeight, dpr, exactPixelW = 0, exactPixelH = 0) {
    const rawW = Number(cssWidth);
    const rawH = Number(cssHeight);
    const nextW = Number.isFinite(rawW) && rawW > 0 ? Math.max(1, rawW) : 1;
    const nextH = Number.isFinite(rawH) && rawH > 0 ? Math.max(1, rawH) : 1;
    const rawDpr = Number(dpr);
    const winDpr = typeof window !== 'undefined' ? Number(window.devicePixelRatio) : 1;
    const baseDpr = Number.isFinite(rawDpr) && rawDpr > 0
      ? rawDpr
      : (Number.isFinite(winDpr) && winDpr > 0 ? winDpr : 1);
    const nextDpr = Math.max(0.5, Math.min(4, baseDpr));

    let maxDim = 16384;
    if (this._gpuDevice?.limits?.maxTextureDimension2D > 0) {
      maxDim = this._gpuDevice.limits.maxTextureDimension2D;
    } else if (this._gl) {
      if (!this._glMaxViewportDim) {
        try {
          const dims = this._gl.getParameter(this._gl.MAX_VIEWPORT_DIMS);
          const texMax = this._gl.getParameter(this._gl.MAX_TEXTURE_SIZE) || 16384;
          const vpMax = dims ? Math.min(dims[0] || 16384, dims[1] || 16384) : 16384;
          this._glMaxViewportDim = Math.max(1024, Math.min(texMax, vpMax));
        } catch {
          this._glMaxViewportDim = 16384;
        }
      }
      maxDim = this._glMaxViewportDim;
    }

    const rawExactW = Number(exactPixelW);
    const rawExactH = Number(exactPixelH);
    const useExact =
      Number.isFinite(rawExactW) && rawExactW > 0 &&
      Number.isFinite(rawExactH) && rawExactH > 0 &&
      !(Number.isFinite(rawDpr) && rawDpr > 4);
    const unClampedW = useExact ? Math.max(1, Math.round(rawExactW)) : Math.max(1, Math.round(nextW * nextDpr));
    const unClampedH = useExact ? Math.max(1, Math.round(rawExactH)) : Math.max(1, Math.round(nextH * nextDpr));
    const pixelW = Math.min(maxDim, unClampedW);
    const pixelH = Math.min(maxDim, unClampedH);

    this._dpr = nextDpr;
    this._cssWidth = pixelW / nextDpr;
    this._cssHeight = pixelH / nextDpr;

    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }

    if (this._atlas.setScale(nextDpr)) {
      this._gpuAtlasUploadedOnce = false;
      this._glAtlasUploadedOnce = false;
    }

    if (this._fallbackCanvas2d) {
      this._syncFallbackCanvas2DSize();
    }
  }

  /**
   * Measure text width in CSS pixels using the atlas metrics cache.
   * @param {string} text
   * @param {boolean} [isBold=false]
   * @returns {number}
   */
  measureText(text, isBold = false) {
    return this._atlas.measureText(text, isBold);
  }

  // -------------------------------------------------------------------------
  // Growable Instance Push Helpers
  // -------------------------------------------------------------------------

  _ensureRectCap(needed) {
    if (needed <= this._rectCapacity) return;
    let cap = this._rectCapacity;
    while (cap < needed) cap *= 2;
    const next = new Float32Array(cap * FLOATS_PER_INSTANCE);
    next.set(this._rectData.subarray(0, this._rectCount * FLOATS_PER_INSTANCE));
    this._rectData = next;
    this._rectCapacity = cap;
  }

  _ensureGlyphCap(needed) {
    if (needed <= this._glyphCapacity) return;
    let cap = this._glyphCapacity;
    while (cap < needed) cap *= 2;
    const next = new Float32Array(cap * GLYPH_FLOATS_PER_INSTANCE);
    next.set(this._glyphData.subarray(0, this._glyphCount * GLYPH_FLOATS_PER_INSTANCE));
    this._glyphData = next;
    this._glyphCapacity = cap;
  }

  _pushRect(x, y, w, h, color, clipMinX, clipMinY, clipMaxX, clipMaxY, borderWidth = 0, borderFlag = 0, radius = 0) {
    if (w <= 0 || h <= 0) return;
    if (clipMaxX <= clipMinX || clipMaxY <= clipMinY) return;
    // Quick instance-level frustum/clip cull
    if (x + w < clipMinX || x > clipMaxX || y + h < clipMinY || y > clipMaxY) return;

    const idx = this._rectCount;
    if (idx >= this._rectCapacity) this._ensureRectCap(idx + 1);
    const base = idx * FLOATS_PER_INSTANCE;
    const buf = this._rectData;
    buf[base] = x;
    buf[base + 1] = y;
    buf[base + 2] = w;
    buf[base + 3] = h;
    buf[base + 4] = color[0];
    buf[base + 5] = color[1];
    buf[base + 6] = color[2];
    buf[base + 7] = color[3];
    buf[base + 8] = clipMinX;
    buf[base + 9] = clipMinY;
    buf[base + 10] = clipMaxX;
    buf[base + 11] = clipMaxY;
    buf[base + 12] = borderWidth;
    buf[base + 13] = borderFlag;
    buf[base + 14] = radius;
    buf[base + 15] = 0;
    this._rectCount = idx + 1;
  }

  _pushGlyphQuad(pxX, pxY, slotW, slotH, slotX, slotY, fgColor, clipMinPxX, clipMinPxY, clipMaxPxX, clipMaxPxY, bgColor) {
    if (slotW <= 0 || slotH <= 0) return;
    if (pxX + slotW < clipMinPxX || pxX > clipMaxPxX || pxY + slotH < clipMinPxY || pxY > clipMaxPxY) return;

    const idx = this._glyphCount;
    if (idx >= this._glyphCapacity) this._ensureGlyphCap(idx + 1);
    const base = idx * GLYPH_FLOATS_PER_INSTANCE;
    const buf = this._glyphData;
    buf[base] = pxX;
    buf[base + 1] = pxY;
    buf[base + 2] = slotW;
    buf[base + 3] = slotH;
    buf[base + 4] = slotX;
    buf[base + 5] = slotY;
    buf[base + 6] = slotW;
    buf[base + 7] = slotH;
    buf[base + 8] = fgColor[0];
    buf[base + 9] = fgColor[1];
    buf[base + 10] = fgColor[2];
    buf[base + 11] = fgColor[3];
    buf[base + 12] = clipMinPxX;
    buf[base + 13] = clipMinPxY;
    buf[base + 14] = clipMaxPxX;
    buf[base + 15] = clipMaxPxY;
    buf[base + 16] = bgColor[0];
    buf[base + 17] = bgColor[1];
    buf[base + 18] = bgColor[2];
    buf[base + 19] = 1.0;
    this._glyphCount = idx + 1;
  }

  _emitTextRun(text, penX, centerY, style, color, clipMinX, clipMinY, clipMaxX, clipMaxY, align = 'left', bgColor = null) {
    if (!text) return;
    const str = String(text);
    if (str.length === 0) return;
    if (clipMaxX <= clipMinX || clipMaxY <= clipMinY) return;

    const metrics = this._atlas.getLineMetrics(style);
    const dpr = this._dpr;
    const baselinePx = Math.round((centerY + (metrics.ascentCss - metrics.descentCss) * 0.5) * dpr);
    const effBg = bgColor || this._theme.canvasBg;

    let x = penX;
    if (align === 'right') {
      x = penX - this._atlas.measureText(str, style);
    } else if (align === 'center') {
      x = penX - this._atlas.measureText(str, style) * 0.5;
    }

    let penPx = x * dpr;
    const clipMinPxX = clipMinX * dpr;
    const clipMinPxY = clipMinY * dpr;
    const clipMaxPxX = clipMaxX * dpr;
    const clipMaxPxY = clipMaxY * dpr;
    const startLimitPx = clipMinPxX - 24 * dpr;
    const endLimitPx = clipMaxPxX + 4 * dpr;

    forEachGrapheme(str, (ch) => {
      if (penPx > endLimitPx) return false;

      const g = this._atlas.getGlyph(ch, style);
      if (!g) return;

      const advPx = g.advancePx;
      if (!g.empty && penPx + advPx + 4 * dpr >= startLimitPx) {
        const pxX = Math.round(penPx + g.bearingXPx);
        const pxY = baselinePx - g.bearingYPx;
        this._pushGlyphQuad(
          pxX, pxY, g.slotW, g.slotH,
          g.slotX, g.slotY,
          color,
          clipMinPxX, clipMinPxY, clipMaxPxX, clipMaxPxY,
          effBg,
        );
      }

      penPx += advPx;
    });
  }

  _emitIconQuad(iconKey, btnCssX, btnCssY, btnCssW, btnCssH, fgColor, clipMinX, clipMinY, clipMaxX, clipMaxY, bgColor) {
    if (!this._atlas || typeof this._atlas.getVectorIcon !== 'function') return;
    const icon = this._atlas.getVectorIcon(iconKey);
    if (!icon) return;
    if (clipMaxX <= clipMinX || clipMaxY <= clipMinY) return;
    const dpr = this._dpr;
    const pxX = Math.round((btnCssX + btnCssW * 0.5) * dpr - icon.slotW * 0.5);
    const pxY = Math.round((btnCssY + btnCssH * 0.5) * dpr - icon.slotH * 0.5);
    this._pushGlyphQuad(
      pxX, pxY, icon.slotW, icon.slotH,
      icon.slotX, icon.slotY, fgColor,
      clipMinX * dpr, clipMinY * dpr, clipMaxX * dpr, clipMaxY * dpr,
      bgColor || this._theme.canvasBg,
    );
  }

  _resolveColumnHeaderButtons(vc, cType, isManualType, sortInfo, hasMultiSort, isFiltered, hasVizActive, cViz, hoverTypeCol, hoverSortCol, hoverVizCol, hoverFilterCol, t, isDarkTheme) {
    const by = HEADER_ICON_BAND_TOP + (HEADER_CONTROLS_BOTTOM_Y - HEADER_ICON_BAND_TOP - ICON_BTN_H) * 0.5;

    const typeIconKey = cType === 'number'
      ? 'type-number'
      : (cType === 'date' ? 'type-date' : (cType === 'boolean' ? 'type-boolean' : 'type-string'));
    const typeBtn = hoverTypeCol === vc.c
      ? { fill: t.filterBtnHoverBg, border: t.filterBtnHoverBorder, iconColor: t.headerActiveAccent }
      : (isManualType
        ? { fill: t.typeBtnManualBg, border: t.typeBtnManualBorder, iconColor: t.textHeaderActive }
        : { fill: t.filterBtnBg, border: t.filterBtnBorder, iconColor: t.filterIcon });

    const sortBtn = sortInfo
      ? {
          fill: t.filterBtnActiveBg,
          border: null,
          iconColor: t.filterIconActive,
          iconKey: hasMultiSort
            ? (sortInfo.dir === 'desc' ? 'sort-desc-compact' : 'sort-asc-compact')
            : (sortInfo.dir === 'desc' ? 'sort-desc' : 'sort-asc'),
          priorityText: hasMultiSort ? String(sortInfo.priority) : '',
        }
      : (hoverSortCol === vc.c
        ? { fill: t.filterBtnHoverBg, border: t.filterBtnHoverBorder, iconColor: t.headerActiveAccent, iconKey: 'sort-none', priorityText: '' }
        : { fill: t.filterBtnBg, border: t.filterBtnBorder, iconColor: t.iconSubtle, iconKey: 'sort-none', priorityText: '' });

    const canViz = cType === 'number' || hasVizActive;
    const vizBtn = hasVizActive
      ? { fill: getVizSolidAccent(cViz?.palette, isDarkTheme), border: null, iconColor: PURE_WHITE_RGBA }
      : (canViz && hoverVizCol === vc.c
        ? { fill: t.filterBtnHoverBg, border: t.filterBtnHoverBorder, iconColor: t.headerActiveAccent }
        : (canViz
          ? { fill: t.filterBtnBg, border: t.filterBtnBorder, iconColor: t.filterIcon }
          : { fill: t.iconBtnDisabledBg, border: t.iconBtnDisabledBorder, iconColor: t.iconDisabled }));

    const filterBtn = isFiltered
      ? { fill: t.filterBtnActiveBg, border: null, iconColor: t.filterIconActive }
      : (hoverFilterCol === vc.c
        ? { fill: t.filterBtnHoverBg, border: t.filterBtnHoverBorder, iconColor: t.headerActiveAccent }
        : { fill: t.filterBtnBg, border: t.filterBtnBorder, iconColor: t.filterIcon });

    return [
      { bx: vc.x + ICON_STRIP_LEFT + 0 * ICON_BTN_STRIDE, by, iconKey: typeIconKey, priorityText: '', ...typeBtn },
      { bx: vc.x + ICON_STRIP_LEFT + 1 * ICON_BTN_STRIDE, by, ...sortBtn },
      { bx: vc.x + ICON_STRIP_LEFT + 2 * ICON_BTN_STRIDE, by, iconKey: 'viz-bars', priorityText: '', ...vizBtn },
      { bx: vc.x + ICON_STRIP_LEFT + 3 * ICON_BTN_STRIDE, by, iconKey: 'filter-funnel', priorityText: '', ...filterBtn },
    ];
  }

  _ensureColCache(colCount) {
    while (this._colLetters.length < colCount) {
      this._colLetters.push(colToLetter(this._colLetters.length));
    }
  }

  // -------------------------------------------------------------------------
  // Scene Building (Shared by WebGPU & WebGL2; emits exact 2-pass instances)
  // -------------------------------------------------------------------------

  _buildScene(frameState, emitGlyphs) {
    const t = this._theme;
    const dpr = this._dpr;
    const lineW = 1 / dpr;
    const snap = (v) => Math.round(v * dpr) / dpr;

    const vpW = this._cssWidth || frameState.viewportWidth || 800;
    const vpH = this._cssHeight || frameState.viewportHeight || 600;
    const headerH = Math.max(24, Number(frameState.headerHeight) || 66);
    const rowHeaderW = Math.max(36, Number(frameState.rowHeaderWidth) || 60);
    const rowH = Math.max(16, Number(frameState.rowHeight) || 26);
    const scrollX = Math.max(0, Number(frameState.scrollX) || 0);
    const startRow = Math.max(0, Math.floor(Number(frameState.startRow) || 0));
    const subRowOffsetPx = Number(frameState.subRowOffsetPx) || 0;
    const totalRows = Math.max(0, Math.floor(Number(frameState.totalRows) || 0));
    const colWidths = Array.isArray(frameState.colWidths) ? frameState.colWidths : [];
    const headers = Array.isArray(frameState.headers) ? frameState.headers : [];
    const columnTypes = Array.isArray(frameState.columnTypes) ? frameState.columnTypes : [];
    const columnManualTypes = Array.isArray(frameState.columnManualTypes) ? frameState.columnManualTypes : null;
    const monospaceContent = Boolean(frameState.monospaceContent);
    const sortSpecs = Array.isArray(frameState.sortSpecs) ? frameState.sortSpecs : [];
    const filteredCols = frameState.filteredCols;
    const hoverCol = Number.isInteger(frameState.hoverCol) ? frameState.hoverCol : -1;
    const hoverTypeCol = Number.isInteger(frameState.hoverTypeCol) ? frameState.hoverTypeCol : -1;
    const hoverSortCol = Number.isInteger(frameState.hoverSortCol) ? frameState.hoverSortCol : -1;
    const hoverFilterCol = Number.isInteger(frameState.hoverFilterCol) ? frameState.hoverFilterCol : -1;
    const hoverVizCol = Number.isInteger(frameState.hoverVizCol) ? frameState.hoverVizCol : -1;
    const hoverRow = Number.isInteger(frameState.hoverRow) ? frameState.hoverRow : -1;
    const activeCell = frameState.activeCell || null;
    const rawSelection = normalizeRange(frameState.selection);
    const rawFillPreview = normalizeRange(frameState.fillPreviewRange);
    const zebraStripes = frameState.zebraStripes !== false;
    const searchRaw = typeof frameState.searchQuery === 'string' ? frameState.searchQuery.trim() : '';
    const searchLower = searchRaw ? searchRaw.toLowerCase() : '';
    const numberFormat = frameState.numberFormat || 'raw';
    const columnFormats = Array.isArray(frameState.columnFormats) ? frameState.columnFormats : null;
    const columnDecimalPlaces = Array.isArray(frameState.columnDecimalPlaces) ? frameState.columnDecimalPlaces : null;
    const columnBinaryFlags = Array.isArray(frameState.columnBinaryFlags) ? frameState.columnBinaryFlags : null;
    const columnViz = Array.isArray(frameState.columnViz) ? frameState.columnViz : null;
    const columnVizStats = Array.isArray(frameState.columnVizStats) ? frameState.columnVizStats : null;
    const isDarkTheme = this._themeName === 'dark';
    const getCellDisplay = typeof frameState.getCellDisplay === 'function' ? frameState.getCellDisplay : () => '';
    const isRowLoaded = typeof frameState.isRowLoaded === 'function' ? frameState.isRowLoaded : () => true;

    const colCount = colWidths.length;
    this._ensureColCache(colCount);

    const clampRange = (rng) => {
      if (!rng || totalRows <= 0 || colCount <= 0) return null;
      if (rng.rMax < 0 || rng.rMin >= totalRows || rng.cMax < 0 || rng.cMin >= colCount) return null;
      return {
        rMin: Math.max(0, Math.min(totalRows - 1, rng.rMin)),
        rMax: Math.max(0, Math.min(totalRows - 1, rng.rMax)),
        cMin: Math.max(0, Math.min(colCount - 1, rng.cMin)),
        cMax: Math.max(0, Math.min(colCount - 1, rng.cMax)),
      };
    };
    const selection = clampRange(rawSelection);
    const fillPreview = clampRange(rawFillPreview);

    this._sortMap.clear();
    let validSortCount = 0;
    for (let i = 0; i < sortSpecs.length; i++) {
      const sp = sortSpecs[i];
      if (sp && Number.isInteger(sp.col)) {
        validSortCount++;
        if (!this._sortMap.has(sp.col)) {
          this._sortMap.set(sp.col, { dir: sp.dir === 'desc' ? 'desc' : 'asc', priority: i + 1 });
        }
      }
    }
    this._hasMultiSort = validSortCount > 1;

    // Determine visible columns
    const visCols = [];
    let curX = rowHeaderW - scrollX;
    for (let c = 0; c < colCount; c++) {
      const w = Math.max(24, Number(colWidths[c]) || 100);
      if (curX + w >= rowHeaderW && curX <= vpW) {
        visCols.push({ c, x: curX, w });
      }
      curX += w;
      if (curX > vpW) break;
    }
    const contentRight = Math.min(vpW, curX);

    // Determine visible rows (always cover sub-row scroll remainder cleanly)
    const maxBodyRows = Math.ceil((vpH - headerH + subRowOffsetPx) / rowH) + 1;
    const requestedRows = Number(frameState.visibleRowCount) || 0;
    const rowCountToDraw = Math.max(0, Math.min(totalRows - startRow, Math.max(maxBodyRows, requestedRows)));
    const endRow = startRow + rowCountToDraw;
    const bodyRight = Math.max(rowHeaderW, contentRight);
    const bodyBottom = Math.min(vpH, headerH + rowCountToDraw * rowH - subRowOffsetPx);

    // Precompute selection / active coordinates
    const hasMultiSel = Boolean(selection && (selection.rMax > selection.rMin || selection.cMax > selection.cMin));
    const validActiveCell = activeCell &&
      activeCell.r >= 0 && activeCell.r < totalRows &&
      activeCell.c >= 0 && activeCell.c < colCount
      ? activeCell
      : null;
    const selRange = selection || (validActiveCell ? { rMin: validActiveCell.r, rMax: validActiveCell.r, cMin: validActiveCell.c, cMax: validActiveCell.c } : null);

    // Lookup pixel rect helper for a cell range
    const getColSpanX = (cMin, cMax) => {
      if (colCount <= 0) return null;
      const lo = Math.max(0, Math.min(colCount - 1, cMin));
      const hi = Math.max(lo, Math.min(colCount - 1, cMax));
      let x0 = Infinity;
      let x1 = -Infinity;
      let acc = rowHeaderW - scrollX;
      for (let c = 0; c < colCount; c++) {
        const w = Math.max(24, Number(colWidths[c]) || 100);
        if (c === lo) x0 = acc;
        if (c === hi) {
          x1 = acc + w;
          break;
        }
        acc += w;
      }
      if (!Number.isFinite(x0) || !Number.isFinite(x1)) return null;
      return { x0, x1 };
    };

    const getRowSpanY = (rMin, rMax) => {
      const y0 = headerH + (rMin - startRow) * rowH - subRowOffsetPx;
      const y1 = headerH + (rMax - startRow + 1) * rowH - subRowOffsetPx;
      return { y0, y1 };
    };

    // ---------------------------------------------------------------------
    // PASS 1: Rectangles (strictly back-to-front)
    // ---------------------------------------------------------------------
    this._rectCount = 0;

    // 1A. Body cell fills: zebra striping, row hover, per-column data visualization, search query match
    let hasVisibleViz = false;
    if (columnViz && columnVizStats) {
      for (let k = 0; k < visCols.length; k++) {
        const cv = columnViz[visCols[k].c];
        const cs = columnVizStats[visCols[k].c];
        if (cv && cv.mode && cv.mode !== 'none' && cs && cs.hasData) {
          hasVisibleViz = true;
          break;
        }
      }
    }

    const hasWm = Boolean(this._wmImgLoaded && vpW > rowHeaderW + 40 && vpH > headerH + 40);
    const wmW = WATERMARK_SIZE_CSS;
    const wmH = WATERMARK_SIZE_CSS;
    const wmX = vpW - wmW - WATERMARK_MARGIN_RIGHT;
    const wmY = vpH - wmH - WATERMARK_MARGIN_BOTTOM;

    for (let r = startRow; r < endRow; r++) {
      const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
      if (ry + rowH < headerH || ry > vpH) continue;

      const rowOverlapsWmY = hasWm && (ry + rowH > wmY) && (ry < wmY + wmH);

      if (zebraStripes && (r & 1) === 1 && bodyRight > rowHeaderW) {
        if (rowOverlapsWmY && bodyRight > wmX) {
          const leftEnd = Math.min(bodyRight, Math.max(rowHeaderW, wmX));
          if (leftEnd > rowHeaderW) {
            this._pushRect(rowHeaderW, ry, leftEnd - rowHeaderW, rowH, t.zebraBg, rowHeaderW, headerH, vpW, vpH);
          }
          const midStart = Math.max(rowHeaderW, wmX);
          const midEnd = Math.min(bodyRight, wmX + wmW);
          if (midEnd > midStart) {
            this._pushRect(midStart, ry, midEnd - midStart, rowH, t.zebraWmTint, rowHeaderW, headerH, vpW, vpH);
          }
          const rightStart = Math.max(rowHeaderW, wmX + wmW);
          if (bodyRight > rightStart) {
            this._pushRect(rightStart, ry, bodyRight - rightStart, rowH, t.zebraBg, rowHeaderW, headerH, vpW, vpH);
          }
        } else {
          this._pushRect(rowHeaderW, ry, bodyRight - rowHeaderW, rowH, t.zebraBg, rowHeaderW, headerH, vpW, vpH);
        }
      }

      if (rowOverlapsWmY) {
        const loaded = isRowLoaded(r);
        const cellBaseBg = (zebraStripes && (r & 1) === 1) ? t.zebraBg : t.canvasBg;
        for (let k = 0; k < visCols.length; k++) {
          const vc = visCols[k];
          if (vc.x + vc.w <= wmX || vc.x >= wmX + wmW) continue;
          const disp = loaded ? getCellDisplay(r, vc.c) : '⋯';
          if (!loaded || (disp != null && String(disp) !== '')) {
            this._pushRect(vc.x, ry, vc.w, rowH, cellBaseBg, rowHeaderW, headerH, vpW, vpH);
          }
        }
      }

      if (hoverRow === r && bodyRight > rowHeaderW) {
        this._pushRect(rowHeaderW, ry, bodyRight - rowHeaderW, rowH, t.hoverRowBg, rowHeaderW, headerH, vpW, vpH);
      }

      if (hasVisibleViz || searchLower) {
        const loaded = isRowLoaded(r);
        if (loaded) {
          let rowBaseBg = (zebraStripes && (r & 1) === 1) ? t.zebraBg : t.canvasBg;
          if (hoverRow === r) rowBaseBg = blendColorRgb(rowBaseBg, t.hoverRowBg);

          for (let k = 0; k < visCols.length; k++) {
            const vc = visCols[k];
            const disp = getCellDisplay(r, vc.c);
            if (disp == null || disp === '' || disp === '⋯') continue;
            const rawStr = String(disp);

            if (hasVisibleViz) {
              const cViz = columnViz[vc.c];
              const cStats = columnVizStats[vc.c];
              const vMode = cViz && cViz.mode;
              if (vMode && vMode !== 'none' && cStats && cStats.hasData) {
                const val = parseVizCellNumber(rawStr);
                if (!Number.isNaN(val)) {
                  if (vMode === 'heatmap') {
                    const hmColor = computeHeatmapFillColor(val, cStats, cViz.palette, rowBaseBg, isDarkTheme);
                    if (hmColor) {
                      this._pushRect(vc.x, ry, vc.w, rowH, hmColor, rowHeaderW, headerH, vpW, vpH);
                    }
                  } else if (vMode === 'bar' || vMode === 'bar-only') {
                    const isBarOnly = vMode === 'bar-only' && vc.w >= 36;
                    const padX = 6;
                    const barAreaX = vc.x + padX;
                    const barAreaW = vc.w - padX * 2;
                    if (barAreaW >= 6) {
                      const cLeft = Math.max(rowHeaderW, vc.x + 1);
                      const cTop = Math.max(headerH, ry + 1);
                      const cRight = Math.min(vpW, vc.x + vc.w - 1);
                      const cBot = Math.min(vpH, ry + rowH - 1);
                      if (cRight > cLeft && cBot > cTop) {
                        const pal = getVizPaletteEntry(cViz.palette);
                        const posFill = isBarOnly
                          ? (isDarkTheme ? pal.barSolidDark : pal.barSolidLight)
                          : (isDarkTheme ? pal.barSoftDark : pal.barSoftLight);
                        const negFill = isBarOnly
                          ? (isDarkTheme ? VIZ_NEG_SOLID_DARK : VIZ_NEG_SOLID_LIGHT)
                          : (isDarkTheme ? VIZ_NEG_SOFT_DARK : VIZ_NEG_SOFT_LIGHT);
                        const posCap = isDarkTheme ? pal.barSolidDark : pal.barSolidLight;
                        const negCap = isDarkTheme ? VIZ_NEG_SOLID_DARK : VIZ_NEG_SOLID_LIGHT;
                        const barH = isBarOnly
                          ? Math.max(6, Math.min(10, Math.round(rowH * 0.36)))
                          : Math.max(10, rowH - 7);
                        const barY = snap(ry + (rowH - barH) * 0.5);
                        const rad = isBarOnly ? 1.5 : 2;
                        const sMin = cStats.min;
                        const sMax = cStats.max;

                        if (sMin >= 0) {
                          const denom = sMax > 0 ? sMax : 1;
                          const frac = sMax > 0 ? Math.max(0, Math.min(1, val / denom)) : (val > 0 ? 1 : 0);
                          const bw = val > 0 ? Math.max(2, frac * barAreaW) : 0;
                          if (bw > 0) {
                            this._pushRect(barAreaX, barY, bw, barH, posFill, cLeft, cTop, cRight, cBot, 0, BORDER_MODE_SOLID, rad);
                            if (!isBarOnly && bw >= 3) {
                              this._pushRect(barAreaX + bw - 1.5, barY, 1.5, barH, posCap, cLeft, cTop, cRight, cBot);
                            }
                          }
                        } else if (sMax <= 0) {
                          const absMin = Math.abs(sMin);
                          const frac = absMin > 0 ? Math.max(0, Math.min(1, Math.abs(val) / absMin)) : (val < 0 ? 1 : 0);
                          const bw = val < 0 ? Math.max(2, frac * barAreaW) : 0;
                          if (bw > 0) {
                            const bx = barAreaX + barAreaW - bw;
                            this._pushRect(bx, barY, bw, barH, negFill, cLeft, cTop, cRight, cBot, 0, BORDER_MODE_SOLID, rad);
                            if (!isBarOnly && bw >= 3) {
                              this._pushRect(bx, barY, 1.5, barH, negCap, cLeft, cTop, cRight, cBot);
                            }
                          }
                        } else {
                          const span = sMax - sMin;
                          const negFrac = Number.isFinite(span)
                            ? (Math.abs(sMin) / span)
                            : ((Math.abs(sMin) * 0.5) / (sMax * 0.5 - sMin * 0.5));
                          const zeroX = snap(barAreaX + negFrac * barAreaW);
                          const axisColor = isDarkTheme ? VIZ_ZERO_AXIS_DARK : VIZ_ZERO_AXIS_LIGHT;
                          this._pushRect(zeroX, ry + 3, lineW, Math.max(4, rowH - 6), axisColor, cLeft, cTop, cRight, cBot);
                          if (val > 0) {
                            const maxRightW = Math.max(0, barAreaX + barAreaW - zeroX);
                            const bw = Math.max(1.5, Math.min(1, val / sMax) * maxRightW);
                            if (bw > 0) {
                              this._pushRect(zeroX, barY, bw, barH, posFill, cLeft, cTop, cRight, cBot, 0, BORDER_MODE_SOLID, rad);
                              if (!isBarOnly && bw >= 3) {
                                this._pushRect(zeroX + bw - 1.5, barY, 1.5, barH, posCap, cLeft, cTop, cRight, cBot);
                              }
                            }
                          } else if (val < 0) {
                            const maxLeftW = Math.max(0, zeroX - barAreaX);
                            const bw = Math.max(1.5, Math.min(1, Math.abs(val) / Math.abs(sMin)) * maxLeftW);
                            if (bw > 0) {
                              const bx = zeroX - bw;
                              this._pushRect(bx, barY, bw, barH, negFill, cLeft, cTop, cRight, cBot, 0, BORDER_MODE_SOLID, rad);
                              if (!isBarOnly && bw >= 3) {
                                this._pushRect(bx, barY, 1.5, barH, negCap, cLeft, cTop, cRight, cBot);
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }

            if (searchLower && rawStr.toLowerCase().includes(searchLower)) {
              this._pushRect(vc.x, ry, vc.w, rowH, t.searchMatchBg, rowHeaderW, headerH, vpW, vpH);
            }
          }
        }
      }
    }

    // 1B. Translucent Excel selection range fill (leaving active cell crisp inside multi-cell selection)
    if (hasMultiSel && selection) {
      const xs = getColSpanX(selection.cMin, selection.cMax);
      const ys = getRowSpanY(selection.rMin, selection.rMax);
      if (xs && ys) {
        const sx0 = Math.max(rowHeaderW, xs.x0);
        const sx1 = Math.min(vpW, xs.x1);
        const sy0 = Math.max(headerH, ys.y0);
        const sy1 = Math.min(vpH, ys.y1);

        const activeInside = activeCell &&
          activeCell.r >= selection.rMin && activeCell.r <= selection.rMax &&
          activeCell.c >= selection.cMin && activeCell.c <= selection.cMax;

        if (!activeInside) {
          this._pushRect(sx0, sy0, sx1 - sx0, sy1 - sy0, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
        } else {
          // Paint up to 4 strips around the anchor active cell
          const axs = getColSpanX(activeCell.c, activeCell.c);
          const ays = getRowSpanY(activeCell.r, activeCell.r);
          if (axs && ays) {
            const ax0 = Math.max(sx0, axs.x0);
            const ax1 = Math.min(sx1, axs.x1);
            const ay0 = Math.max(sy0, ays.y0);
            const ay1 = Math.min(sy1, ays.y1);
            // Top strip
            if (ay0 > sy0) this._pushRect(sx0, sy0, sx1 - sx0, ay0 - sy0, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
            // Bottom strip
            if (sy1 > ay1) this._pushRect(sx0, ay1, sx1 - sx0, sy1 - ay1, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
            // Left strip
            if (ax0 > sx0 && ay1 > ay0) this._pushRect(sx0, ay0, ax0 - sx0, ay1 - ay0, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
            // Right strip
            if (sx1 > ax1 && ay1 > ay0) this._pushRect(ax1, ay0, sx1 - ax1, ay1 - ay0, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
          } else {
            this._pushRect(sx0, sy0, sx1 - sx0, sy1 - sy0, t.selectionFill, rowHeaderW, headerH, vpW, vpH);
          }
        }
      }
    }

    // 1C. Device-pixel-snapped 1px gridlines
    if (bodyRight > rowHeaderW && bodyBottom > headerH) {
      for (let r = startRow; r < endRow; r++) {
        const ly = snap(headerH + (r - startRow + 1) * rowH - subRowOffsetPx) - lineW;
        if (ly >= headerH && ly <= vpH) {
          this._pushRect(rowHeaderW, ly, bodyRight - rowHeaderW, lineW, t.gridLine, rowHeaderW, headerH, vpW, vpH);
        }
      }
      for (let k = 0; k < visCols.length; k++) {
        const vc = visCols[k];
        const lx = snap(vc.x + vc.w) - lineW;
        if (lx >= rowHeaderW && lx <= vpW) {
          this._pushRect(lx, headerH, lineW, bodyBottom - headerH, t.gridLine, rowHeaderW, headerH, vpW, vpH);
        }
      }
    }

    // 1D. Fill preview dashed range (drawn during fill-handle drag)
    if (fillPreview) {
      const xs = getColSpanX(fillPreview.cMin, fillPreview.cMax);
      const ys = getRowSpanY(fillPreview.rMin, fillPreview.rMax);
      if (xs && ys && xs.x1 >= rowHeaderW && xs.x0 <= vpW && ys.y1 >= headerH && ys.y0 <= vpH) {
        const cx0 = Math.max(rowHeaderW - 32, xs.x0);
        const cx1 = Math.min(vpW + 32, xs.x1);
        const cy0 = Math.max(headerH - 32, ys.y0);
        const cy1 = Math.min(vpH + 32, ys.y1);
        const fx = cx0 >= rowHeaderW - 0.5 ? Math.max(rowHeaderW, snap(cx0) - lineW) : snap(cx0) - lineW;
        const fy = cy0 >= headerH - 0.5 ? Math.max(headerH, snap(cy0) - lineW) : snap(cy0) - lineW;
        const fw = Math.max(1, snap(cx1) - fx);
        const fh = Math.max(1, snap(cy1) - fy);
        this._pushRect(fx, fy, fw, fh, t.fillPreviewFill, rowHeaderW, headerH, vpW, vpH);
        this._pushRect(fx, fy, fw, fh, t.fillPreviewBorder, rowHeaderW, headerH, vpW, vpH, 2, BORDER_MODE_DASHED);
      }
    }

    // 1E. Multi-cell selection outer border frame
    if (hasMultiSel && selection) {
      const xs = getColSpanX(selection.cMin, selection.cMax);
      const ys = getRowSpanY(selection.rMin, selection.rMax);
      if (xs && ys && xs.x1 >= rowHeaderW && xs.x0 <= vpW && ys.y1 >= headerH && ys.y0 <= vpH) {
        const cx0 = Math.max(rowHeaderW - 32, xs.x0);
        const cx1 = Math.min(vpW + 32, xs.x1);
        const cy0 = Math.max(headerH - 32, ys.y0);
        const cy1 = Math.min(vpH + 32, ys.y1);
        const bx = cx0 >= rowHeaderW - 0.5 ? Math.max(rowHeaderW, snap(cx0) - lineW) : snap(cx0) - lineW;
        const by = cy0 >= headerH - 0.5 ? Math.max(headerH, snap(cy0) - lineW) : snap(cy0) - lineW;
        const bw = Math.max(1, snap(cx1) - bx);
        const bh = Math.max(1, snap(cy1) - by);
        this._pushRect(bx, by, bw, bh, t.selectionBorder, rowHeaderW, headerH, vpW, vpH, 2, BORDER_MODE_HOLLOW);
      }
    }

    // 1F. Active cell crisp 2px Excel Emerald border
    if (activeCell && activeCell.r >= 0 && activeCell.r < totalRows && activeCell.c >= 0 && activeCell.c < colCount) {
      const xs = getColSpanX(activeCell.c, activeCell.c);
      const ys = getRowSpanY(activeCell.r, activeCell.r);
      if (xs && ys && ys.y1 >= headerH && ys.y0 <= vpH && xs.x1 >= rowHeaderW && xs.x0 <= vpW) {
        const ax = xs.x0 >= rowHeaderW - 0.5 ? Math.max(rowHeaderW, snap(xs.x0) - lineW) : snap(xs.x0) - lineW;
        const ay = ys.y0 >= headerH - 0.5 ? Math.max(headerH, snap(ys.y0) - lineW) : snap(ys.y0) - lineW;
        const aw = Math.max(1, snap(xs.x1) - ax);
        const ah = Math.max(1, snap(ys.y1) - ay);
        this._pushRect(ax, ay, aw, ah, t.activeBorder, rowHeaderW, headerH, vpW, vpH, 2, BORDER_MODE_HOLLOW);
      }
    }

    // 1G. Bottom-right 6x6 fill handle square on selection / active cell
    if (selRange && selRange.rMax >= 0 && selRange.rMax < totalRows && selRange.cMax >= 0 && selRange.cMax < colCount) {
      const xs = getColSpanX(selRange.cMax, selRange.cMax);
      const ys = getRowSpanY(selRange.rMax, selRange.rMax);
      if (xs && ys) {
        const hx = snap(xs.x1 - 3);
        const hy = snap(ys.y1 - 3);
        if (hx + 4 >= rowHeaderW && hx - 4 <= vpW && hy + 4 >= headerH && hy - 4 <= vpH) {
          this._pushRect(hx - 1, hy - 1, 8, 8, t.fillHandleOuter, rowHeaderW, headerH, vpW, vpH);
          this._pushRect(hx, hy, 6, 6, t.fillHandleInner, rowHeaderW, headerH, vpW, vpH);
        }
      }
    }

    // 1H. Frozen Row Header Gutter
    this._pushRect(0, headerH, rowHeaderW, vpH - headerH, t.headerBg, 0, headerH, rowHeaderW, vpH);
    for (let r = startRow; r < endRow; r++) {
      const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
      if (ry + rowH < headerH || ry > vpH) continue;

      const isRowSel = Boolean(selRange && r >= selRange.rMin && r <= selRange.rMax);
      if (isRowSel) {
        this._pushRect(0, ry, rowHeaderW, rowH, t.headerActiveBg, 0, headerH, rowHeaderW, vpH);
        this._pushRect(rowHeaderW - 2.5, ry, 2.5, rowH, t.headerActiveAccent, 0, headerH, rowHeaderW, vpH);
      } else if (hoverRow === r) {
        this._pushRect(0, ry, rowHeaderW, rowH, t.headerHoverBg, 0, headerH, rowHeaderW, vpH);
      }

      const ly = snap(ry + rowH) - lineW;
      this._pushRect(0, ly, rowHeaderW, lineW, t.headerBorder, 0, headerH, rowHeaderW, vpH);
    }
    this._pushRect(snap(rowHeaderW) - lineW, headerH, lineW, vpH - headerH, t.headerBorder, 0, headerH, rowHeaderW + lineW, vpH);

    // 1I. Frozen Column Headers
    this._pushRect(rowHeaderW, 0, vpW - rowHeaderW, headerH, t.headerBg, rowHeaderW, 0, vpW, headerH);

    const letterBandY = snap(HEADER_LETTER_BAND_H);
    const controlsBottomY = snap(HEADER_CONTROLS_BOTTOM_Y);
    const hasMultiSort = this._hasMultiSort;

    for (let k = 0; k < visCols.length; k++) {
      const vc = visCols[k];
      const isColSel = Boolean(selRange && vc.c >= selRange.cMin && vc.c <= selRange.cMax);
      const isFiltered = isColFiltered(filteredCols, vc.c);
      const sortInfo = this._sortMap.get(vc.c) || null;
      const isSorted = Boolean(sortInfo);
      const isHovered = hoverCol === vc.c;
      const cType = columnTypes[vc.c] || 'string';
      const isManualType = Boolean(columnManualTypes && columnManualTypes[vc.c]);
      const cViz = columnViz ? columnViz[vc.c] : null;
      const hasVizActive = Boolean(cViz && cViz.mode && cViz.mode !== 'none');

      if (isColSel) {
        this._pushRect(vc.x, 0, vc.w, headerH, t.headerActiveBg, rowHeaderW, 0, vpW, headerH);
        this._pushRect(vc.x, headerH - 2.5, vc.w, 2.5, t.headerActiveAccent, rowHeaderW, 0, vpW, headerH);
      } else if (isFiltered || isSorted) {
        this._pushRect(vc.x, 0, vc.w, headerH, t.headerFilteredBg, rowHeaderW, 0, vpW, headerH);
      } else if (isHovered) {
        this._pushRect(vc.x, 0, vc.w, headerH, t.headerHoverBg, rowHeaderW, 0, vpW, headerH);
      }

      // Subtle hairlines separating Row 1 (letter), Row 2 (controls), Row 3 (title)
      this._pushRect(vc.x, letterBandY, vc.w, lineW, t.headerBorderSubtle, rowHeaderW, 0, vpW, headerH);
      this._pushRect(vc.x, controlsBottomY, vc.w, lineW, t.headerBorderSubtle, rowHeaderW, 0, vpW, headerH);

      // 4 static control pill backgrounds & borders in Row 2
      const stripClipL = Math.max(rowHeaderW, vc.x + 1);
      const stripClipR = Math.min(vpW, vc.x + vc.w - 1);
      if (stripClipR > stripClipL) {
        const btns = this._resolveColumnHeaderButtons(
          vc, cType, isManualType, sortInfo, hasMultiSort, isFiltered, hasVizActive, cViz,
          hoverTypeCol, hoverSortCol, hoverVizCol, hoverFilterCol, t, isDarkTheme,
        );
        for (let b = 0; b < btns.length; b++) {
          const spec = btns[b];
          const bx = snap(spec.bx);
          const by = snap(spec.by);
          this._pushRect(
            bx, by, ICON_BTN_W, ICON_BTN_H, spec.fill,
            stripClipL, HEADER_ICON_BAND_TOP, stripClipR, HEADER_CONTROLS_BOTTOM_Y,
            0, BORDER_MODE_SOLID, 3,
          );
          if (spec.border) {
            this._pushRect(
              bx, by, ICON_BTN_W, ICON_BTN_H, spec.border,
              stripClipL, HEADER_ICON_BAND_TOP, stripClipR, HEADER_CONTROLS_BOTTOM_Y,
              1, BORDER_MODE_HOLLOW, 3,
            );
          }
        }
      }

      // Column header resize separator
      const rx = snap(vc.x + vc.w) - lineW;
      this._pushRect(rx, 0, lineW, headerH, t.headerBorder, rowHeaderW, 0, vpW, headerH);
    }

    // Frozen header bottom border + crisp 2px subtle drop shadow
    this._pushRect(rowHeaderW, snap(headerH) - lineW, vpW - rowHeaderW, lineW, t.headerBorder, rowHeaderW, 0, vpW, headerH);
    this._pushRect(0, headerH, vpW, lineW, t.headerShadow1, 0, headerH, vpW, vpH);
    this._pushRect(0, headerH + lineW, vpW, lineW, t.headerShadow2, 0, headerH, vpW, vpH);

    // 1J. Top-Left Select-All Corner
    this._pushRect(0, 0, rowHeaderW, headerH, t.headerBg, 0, 0, rowHeaderW, headerH);
    this._pushRect(snap(rowHeaderW) - lineW, 0, lineW, headerH, t.headerBorder, 0, 0, rowHeaderW, headerH);
    this._pushRect(0, snap(headerH) - lineW, rowHeaderW, lineW, t.headerBorder, 0, 0, rowHeaderW, headerH);
    this._pushRect(
      snap(rowHeaderW - 15), snap(headerH - 15), 11, 11,
      t.cornerTriangle, 0, 0, rowHeaderW, headerH,
      0, BORDER_MODE_CORNER_TRIANGLE,
    );

    if (!emitGlyphs) return;

    // ---------------------------------------------------------------------
    // PASS 2: Glyphs (strictly clipped per cell/header/gutter)
    // ---------------------------------------------------------------------
    this._emitAllGlyphs({
      vpW, vpH, headerH, rowHeaderW, rowH, startRow, endRow, subRowOffsetPx,
      totalRows, visCols, headers, columnTypes, columnManualTypes, monospaceContent, filteredCols,
      selRange, hasMultiSel, selection, activeCell,
      hoverRow, hoverCol, hoverTypeCol, hoverSortCol, hoverFilterCol, hoverVizCol, zebraStripes,
      numberFormat, columnFormats, columnDecimalPlaces, columnBinaryFlags,
      columnViz, columnVizStats, isDarkTheme,
      getCellDisplay, isRowLoaded,
      searchLower,
    });
  }

  _emitAllGlyphs(ctx) {
    const {
      vpW, vpH, headerH, rowHeaderW, rowH, startRow, endRow, subRowOffsetPx,
      totalRows, visCols, headers, columnTypes, columnManualTypes, monospaceContent, filteredCols,
      selRange, hasMultiSel, selection, activeCell,
      hoverRow, hoverCol, hoverTypeCol, hoverSortCol, hoverFilterCol, hoverVizCol, zebraStripes,
      numberFormat, columnFormats, columnDecimalPlaces, columnBinaryFlags,
      columnViz, columnVizStats, isDarkTheme,
      getCellDisplay, isRowLoaded,
      searchLower,
    } = ctx;
    const t = this._theme;
    const dpr = this._dpr;
    const snap = (v) => Math.round(v * dpr) / dpr;

    const emitBodyAndHeaders = () => {
      this._glyphCount = 0;

      // Empty filter state hint
      if (totalRows === 0) {
        const msg = (hasAnyFilteredCols(filteredCols) || searchLower)
          ? 'No rows match the current filter'
          : 'No data loaded';
        this._emitTextRun(
          msg,
          rowHeaderW + Math.max(80, (vpW - rowHeaderW) * 0.5),
          headerH + Math.min(100, Math.max(40, (vpH - headerH) * 0.35)),
          STYLE_REGULAR,
          t.textMuted,
          rowHeaderW, headerH, vpW, vpH,
          'center',
          t.canvasBg,
        );
      } else {
        // 2A. Body cell text
        for (let r = startRow; r < endRow; r++) {
          const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
          if (ry + rowH < headerH || ry > vpH) continue;

          const clipTop = Math.max(headerH, ry);
          const clipBot = Math.min(vpH, ry + rowH);
          const centerY = ry + rowH * 0.5;
          const loaded = isRowLoaded(r);
          let rowBaseBg = (zebraStripes && (r & 1) === 1) ? t.zebraBg : t.canvasBg;
          if (hoverRow === r) {
            rowBaseBg = blendColorRgb(rowBaseBg, t.hoverRowBg);
          }

          for (let k = 0; k < visCols.length; k++) {
            const vc = visCols[k];
            const clipLeft = Math.max(rowHeaderW, vc.x + 2);
            const clipRight = Math.min(vpW, vc.x + vc.w - 2);
            if (clipRight <= clipLeft) continue;

            const inMultiSel = Boolean(
              hasMultiSel && selection &&
              r >= selection.rMin && r <= selection.rMax &&
              vc.c >= selection.cMin && vc.c <= selection.cMax &&
              !(activeCell && activeCell.r === r && activeCell.c === vc.c),
            );
            const baseBgWithSel = inMultiSel ? blendColorRgb(rowBaseBg, t.selectionFill) : rowBaseBg;

            if (!loaded) {
              this._emitTextRun(
                '⋯',
                vc.x + vc.w * 0.5,
                centerY,
                STYLE_REGULAR,
                t.textLoading,
                clipLeft, clipTop, clipRight, clipBot,
                'center',
                baseBgWithSel,
              );
              continue;
            }

            const rawDisp = getCellDisplay(r, vc.c);
            if (rawDisp == null || rawDisp === '') continue;
            const rawStr = String(rawDisp);

            if (rawStr === '⋯') {
              this._emitTextRun(
                '⋯',
                vc.x + vc.w * 0.5,
                centerY,
                STYLE_REGULAR,
                t.textLoading,
                clipLeft, clipTop, clipRight, clipBot,
                'center',
                baseBgWithSel,
              );
              continue;
            }

            const cViz = columnViz ? columnViz[vc.c] : null;
            const cVizStats = columnVizStats ? columnVizStats[vc.c] : null;
            const vizMode = (cViz && cViz.mode) || 'none';
            const vizNum = (vizMode !== 'none' && cVizStats && cVizStats.hasData)
              ? parseVizCellNumber(rawStr)
              : NaN;

            if (vizMode === 'bar-only' && !Number.isNaN(vizNum) && vc.w >= 36) {
              continue;
            }

            let cellBg = rowBaseBg;
            let heatmapActive = false;
            if (vizMode === 'heatmap' && !Number.isNaN(vizNum)) {
              const hm = computeHeatmapFillColor(vizNum, cVizStats, cViz.palette, cellBg, isDarkTheme);
              if (hm) {
                cellBg = hm;
                heatmapActive = true;
              }
            }
            if (searchLower && rawStr.toLowerCase().includes(searchLower)) {
              cellBg = blendColorRgb(cellBg, t.searchMatchBg);
              heatmapActive = false;
            }
            if (inMultiSel) {
              cellBg = blendColorRgb(cellBg, t.selectionFill);
            }

            const colFmt = (columnFormats && columnFormats[vc.c]) || numberFormat || 'raw';
            const colDec = columnDecimalPlaces ? columnDecimalPlaces[vc.c] : null;
            const hasExplicitDec = typeof colDec === 'number' && Number.isFinite(colDec);
            const cType = columnTypes[vc.c] || 'string';
            const isManualType = Boolean(columnManualTypes && columnManualTypes[vc.c]);
            const isErr = rawStr.charCodeAt(0) === 35 && ERROR_PREFIX_RE.test(rawStr);
            const isExplicitNumFmt = !(isManualType && cType !== 'number') &&
              cType !== 'date' && cType !== 'boolean' &&
              (colFmt !== 'raw' || hasExplicitDec) && !isErr && STRICT_NUM_RE.test(rawStr);
            const isNum = cType === 'number' || isExplicitNumFmt;
            const text = (isNum && !isErr)
              ? formatNumericDisplay(rawStr, colFmt, colDec)
              : rawStr;

            const isDateCell = cType === 'date' || (!isNum && ISO_DATE_CELL_RE.test(rawStr));
            const bodyStyle = (monospaceContent || isDateCell) ? STYLE_MONO : STYLE_REGULAR;

            let color = t.textPrimary;
            if (isErr) {
              color = t.textError;
            } else if (heatmapActive) {
              const lum = 0.299 * cellBg[0] + 0.587 * cellBg[1] + 0.114 * cellBg[2];
              color = lum < 0.59 ? PURE_WHITE_RGBA : PURE_DARK_TEXT_RGBA;
            } else if (!isNum || (colFmt === 'raw' && !hasExplicitDec && columnBinaryFlags && columnBinaryFlags[vc.c])) {
              const allowZeroOne = cType === 'boolean' || !isManualType;
              const sc = pickSemanticCellColor(text, headers[vc.c], t, allowZeroOne);
              if (sc) color = sc;
            }

            if (isNum) {
              this._emitTextRun(
                text,
                vc.x + vc.w - CELL_PAD_X,
                centerY,
                bodyStyle,
                color,
                clipLeft, clipTop, clipRight, clipBot,
                'right',
                cellBg,
              );
            } else {
              this._emitTextRun(
                text,
                vc.x + CELL_PAD_X,
                centerY,
                bodyStyle,
                color,
                clipLeft, clipTop, clipRight, clipBot,
                'left',
                cellBg,
              );
            }
          }
        }

        // 2B. Row header gutter numbers (1-based, tabular digits)
        for (let r = startRow; r < endRow; r++) {
          const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
          if (ry + rowH < headerH || ry > vpH) continue;
          const isRowSel = Boolean(selRange && r >= selRange.rMin && r <= selRange.rMax);
          const rHdrBg = isRowSel
            ? t.headerActiveBg
            : (hoverRow === r ? blendColorRgb(t.headerBg, t.headerHoverBg) : t.headerBg);
          this._emitTextRun(
            formatIntComma(r + 1),
            rowHeaderW - 8,
            ry + rowH * 0.5,
            isRowSel ? STYLE_BOLD : STYLE_REGULAR,
            isRowSel ? t.textHeaderActive : t.textMuted,
            2, Math.max(headerH, ry), rowHeaderW - 4, Math.min(vpH, ry + rowH),
            'right',
            rHdrBg,
          );
        }
      }

      // 2C. Frozen column headers (Row 1: letter; Row 2: 4 static control icons; Row 3: full-width CSV title)
      const letterCenterY = HEADER_LETTER_BAND_H * 0.5;
      const titleCenterY = HEADER_CONTROLS_BOTTOM_Y + (headerH - HEADER_CONTROLS_BOTTOM_Y) * 0.5;
      const hasMultiSort = this._hasMultiSort;

      for (let k = 0; k < visCols.length; k++) {
        const vc = visCols[k];
        const isColSel = Boolean(selRange && vc.c >= selRange.cMin && vc.c <= selRange.cMax);
        const isFiltered = isColFiltered(filteredCols, vc.c);
        const sortInfo = this._sortMap.get(vc.c) || null;
        const cHdrBg = isColSel
          ? t.headerActiveBg
          : (isFiltered || sortInfo ? t.headerFilteredBg : (hoverCol === vc.c ? blendColorRgb(t.headerBg, t.headerHoverBg) : t.headerBg));
        const letter = this._colLetters[vc.c] || colToLetter(vc.c);
        const title = headers[vc.c] != null ? String(headers[vc.c]) : letter;
        const cType = columnTypes[vc.c] || 'string';
        const isManualType = Boolean(columnManualTypes && columnManualTypes[vc.c]);
        const cViz = columnViz ? columnViz[vc.c] : null;
        const hasVizActive = Boolean(cViz && cViz.mode && cViz.mode !== 'none');

        const hdrClipL = Math.max(rowHeaderW, vc.x + 2);
        const hdrClipR = Math.min(vpW, vc.x + vc.w - 2);
        if (hdrClipR <= hdrClipL) continue;

        // Row 1: centered Excel column letter
        this._emitTextRun(
          letter,
          vc.x + vc.w * 0.5,
          letterCenterY,
          STYLE_SMALL_BOLD,
          isColSel ? t.textHeaderActive : t.textHeaderLetter,
          hdrClipL, 0, hdrClipR, HEADER_LETTER_BAND_H,
          'center',
          cHdrBg,
        );

        // Row 2: 4 static vector icons (+ optional multi-sort priority digit)
        const btns = this._resolveColumnHeaderButtons(
          vc, cType, isManualType, sortInfo, hasMultiSort, isFiltered, hasVizActive, cViz,
          hoverTypeCol, hoverSortCol, hoverVizCol, hoverFilterCol, t, isDarkTheme,
        );
        for (let b = 0; b < btns.length; b++) {
          const spec = btns[b];
          const bx = snap(spec.bx);
          const by = snap(spec.by);
          const effBtnBg = spec.fill[3] >= 0.999 ? spec.fill : blendColorRgb(cHdrBg, spec.fill);
          this._emitIconQuad(
            spec.iconKey,
            bx, by, ICON_BTN_W, ICON_BTN_H,
            spec.iconColor,
            hdrClipL, HEADER_ICON_BAND_TOP, hdrClipR, HEADER_CONTROLS_BOTTOM_Y,
            effBtnBg,
          );
          if (spec.priorityText) {
            this._emitTextRun(
              spec.priorityText,
              bx + 12,
              by + ICON_BTN_H * 0.5,
              STYLE_SMALL_BOLD,
              spec.iconColor,
              Math.max(hdrClipL, bx + 7), HEADER_ICON_BAND_TOP, Math.min(hdrClipR, bx + ICON_BTN_W), HEADER_CONTROLS_BOTTOM_Y,
              'center',
              effBtnBg,
            );
          }
        }

        // Row 3: 100% full column width dedicated to bold CSV column title
        const titleClipR = Math.min(vpW, vc.x + vc.w - 6);
        if (titleClipR > hdrClipL && title.length > 0) {
          this._emitTextRun(
            title,
            vc.x + CELL_PAD_X,
            titleCenterY,
            STYLE_BOLD,
            isColSel ? t.textHeaderActive : t.textHeaderTitle,
            hdrClipL, HEADER_CONTROLS_BOTTOM_Y, titleClipR, headerH - 1,
            'left',
            cHdrBg,
          );
        }
      }
    };

    const prevGen = this._atlas.generation;
    emitBodyAndHeaders();
    // If atlas overflowed and rebuilt mid-frame, re-emit Pass 2 once so all UVs match the new generation.
    if (this._atlas.generation !== prevGen) {
      emitBodyAndHeaders();
    }
  }

  // -------------------------------------------------------------------------
  // Main Render Entry Point
  // -------------------------------------------------------------------------

  /**
   * Render one spreadsheet frame.
   * @param {object} frameState
   */
  render(frameState) {
    if (!frameState) return;
    this._lastFrameState = frameState;
    if (!this._initialized || !this.canvas || this.canvas.width < 1 || this.canvas.height < 1) return;

    const tStart = performance.now();
    this._atlas.beginFrame();

    if (this._deviceLost && this._backend !== 'Canvas2D') {
      this._fallbackAfterLoss();
    }

    if (this._backend === 'WebGPU' && this._gpuDevice) {
      this._renderWebGPU(frameState);
    } else if (this._backend === 'WebGL2' && this._gl) {
      this._renderWebGL2(frameState);
    } else {
      this._renderCanvas2D(frameState);
    }

    const now = performance.now();
    const frameCpuMs = now - tStart;
    this._frameTimeEmaMs = this._frameTimeEmaMs === 0
      ? frameCpuMs
      : this._frameTimeEmaMs * 0.85 + frameCpuMs * 0.15;

    if (this._lastFrameTimestamp > 0) {
      const gap = now - this._lastFrameTimestamp;
      if (gap > 0 && gap < 500) {
        const instFps = Math.min(240, 1000 / gap);
        this._fps = this._fps === 0 ? instFps : this._fps * 0.85 + instFps * 0.15;
      }
    }
    this._lastFrameTimestamp = now;
  }

  _uploadAtlasWebGPU() {
    const device = this._gpuDevice;
    if (!device || !this._gpuAtlasTex) return;

    const dirty = this._atlas.consumeDirtyRegion();
    if (!dirty && this._gpuAtlasUploadedOnce) return;
    if (!dirty) return;

    device.queue.writeTexture(
      { texture: this._gpuAtlasTex, origin: { x: 0, y: dirty.y, z: 0 } },
      dirty.data,
      { bytesPerRow: dirty.width * 4, rowsPerImage: dirty.height },
      { width: dirty.width, height: dirty.height, depthOrArrayLayers: 1 },
    );
    this._gpuAtlasUploadedOnce = true;
  }

  _computeWatermarkDrawParams(frameState, vpW, vpH) {
    if (!this._wmImgLoaded) return null;
    const headerH = Math.max(24, Number(frameState.headerHeight) || 66);
    const rowHeaderW = Math.max(36, Number(frameState.rowHeaderWidth) || 60);
    if (vpW <= rowHeaderW + 40 || vpH <= headerH + 40) return null;
    const dpr = this._dpr;
    const wmPx = Math.max(32, Math.min(WATERMARK_MAX_TEX_PX, Math.round(WATERMARK_SIZE_CSS * dpr)));
    const raster = this._getWatermarkRaster(wmPx);
    if (!raster) return null;
    const xPx = Math.round((vpW - WATERMARK_SIZE_CSS - WATERMARK_MARGIN_RIGHT) * dpr);
    const yPx = Math.round((vpH - WATERMARK_SIZE_CSS - WATERMARK_MARGIN_BOTTOM) * dpr);
    const clipMinX = Math.round(rowHeaderW * dpr);
    const clipMinY = Math.round(headerH * dpr);
    const clipMaxX = this.canvas.width;
    const clipMaxY = this.canvas.height;
    const opacity = this._themeName === 'dark' ? WATERMARK_OPACITY_DARK : WATERMARK_OPACITY_LIGHT;
    return { raster, xPx, yPx, clipMinX, clipMinY, clipMaxX, clipMaxY, opacity, rowHeaderW, headerH };
  }

  _renderWebGPU(frameState) {
    const device = this._gpuDevice;
    const ctx = this._gpuCtx;
    if (!device || !ctx) return;

    this._buildScene(frameState, true);
    this._uploadAtlasWebGPU();

    const vpW = this._cssWidth || frameState.viewportWidth || 800;
    const vpH = this._cssHeight || frameState.viewportHeight || 600;
    this._gpuUniformData[0] = vpW;
    this._gpuUniformData[1] = vpH;
    this._gpuUniformData[2] = this.canvas.width;
    this._gpuUniformData[3] = this.canvas.height;
    this._gpuUniformData[4] = this._dpr;
    this._gpuUniformData[5] = 0;
    this._gpuUniformData[6] = 0;
    this._gpuUniformData[7] = 0;
    device.queue.writeBuffer(this._gpuUniformBuf, 0, this._gpuUniformData);

    const wm = (this._gpuWmPipeline && this._gpuWmTex && this._gpuWmUniformBuf && this._gpuWmBindGroup)
      ? this._computeWatermarkDrawParams(frameState, vpW, vpH)
      : null;
    if (wm) {
      if (this._gpuWmUploadedPx !== wm.raster.px) {
        device.queue.writeTexture(
          { texture: this._gpuWmTex, origin: { x: 0, y: 0, z: 0 } },
          wm.raster.data,
          { bytesPerRow: wm.raster.px * 4, rowsPerImage: wm.raster.px },
          { width: wm.raster.px, height: wm.raster.px, depthOrArrayLayers: 1 },
        );
        this._gpuWmUploadedPx = wm.raster.px;
      }
      const wu = this._gpuWmUniformData;
      wu[0] = wm.xPx;
      wu[1] = wm.yPx;
      wu[2] = wm.raster.px;
      wu[3] = wm.raster.px;
      wu[4] = wm.clipMinX;
      wu[5] = wm.clipMinY;
      wu[6] = wm.clipMaxX;
      wu[7] = wm.clipMaxY;
      wu[8] = this.canvas.width;
      wu[9] = this.canvas.height;
      wu[10] = wm.opacity;
      wu[11] = 0;
      device.queue.writeBuffer(this._gpuWmUniformBuf, 0, wu);
    }

    // Dynamic GPU instance buffer growth
    if (this._rectCount > this._gpuRectBufCap) {
      let nextCap = Math.max(1, this._gpuRectBufCap);
      while (nextCap < this._rectCount) nextCap *= 2;
      try { this._gpuRectBuf?.destroy(); } catch { /* noop */ }
      this._gpuRectBuf = device.createBuffer({
        size: nextCap * BYTES_PER_INSTANCE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this._gpuRectBufCap = nextCap;
    }
    if (this._glyphCount > this._gpuGlyphBufCap) {
      let nextCap = Math.max(1, this._gpuGlyphBufCap);
      while (nextCap < this._glyphCount) nextCap *= 2;
      try { this._gpuGlyphBuf?.destroy(); } catch { /* noop */ }
      this._gpuGlyphBuf = device.createBuffer({
        size: nextCap * GLYPH_BYTES_PER_INSTANCE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this._gpuGlyphBufCap = nextCap;
    }

    if (this._rectCount > 0) {
      device.queue.writeBuffer(
        this._gpuRectBuf,
        0,
        this._rectData.buffer,
        this._rectData.byteOffset,
        this._rectCount * BYTES_PER_INSTANCE,
      );
    }
    if (this._glyphCount > 0) {
      device.queue.writeBuffer(
        this._gpuGlyphBuf,
        0,
        this._glyphData.buffer,
        this._glyphData.byteOffset,
        this._glyphCount * GLYPH_BYTES_PER_INSTANCE,
      );
    }

    let currentTex;
    try {
      currentTex = ctx.getCurrentTexture();
    } catch {
      this._deviceLost = true;
      return;
    }

    const bg = this._theme.canvasBg;
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: currentTex.createView(),
        clearValue: { r: bg[0], g: bg[1], b: bg[2], a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });

    let drawCalls = 0;

    // Layer 0 (bottom layer): empty-field bottom-right watermark
    if (wm) {
      pass.setPipeline(this._gpuWmPipeline);
      pass.setBindGroup(0, this._gpuWmBindGroup);
      pass.draw(6, 1, 0, 0);
      drawCalls++;
    }

    // Pass 1: all rectangles, fills, gridlines, borders, funnel icons, triangles
    if (this._rectCount > 0) {
      pass.setPipeline(this._gpuRectPipeline);
      pass.setBindGroup(0, this._gpuRectBindGroup);
      pass.setVertexBuffer(0, this._gpuRectBuf);
      pass.draw(6, this._rectCount, 0, 0);
      drawCalls++;
    }

    // Pass 2: all RGB subpixel glyph quads with integer textureLoad & clipPx discard
    if (this._glyphCount > 0) {
      pass.setPipeline(this._gpuGlyphPipeline);
      pass.setBindGroup(0, this._gpuGlyphBindGroup);
      pass.setVertexBuffer(0, this._gpuGlyphBuf);
      pass.draw(6, this._glyphCount, 0, 0);
      drawCalls++;
    }

    pass.end();
    device.queue.submit([encoder.finish()]);

    this._lastDrawCalls = drawCalls;
    this._lastRectCount = this._rectCount;
    this._lastGlyphCount = this._glyphCount;
  }

  _uploadAtlasWebGL2() {
    const gl = this._gl;
    if (!gl || !this._glAtlasTex) return;

    const dirty = this._atlas.consumeDirtyRegion();
    if (!dirty && this._glAtlasUploadedOnce) return;
    if (!dirty) return;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this._glAtlasTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      dirty.y,
      dirty.width,
      dirty.height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      dirty.data,
    );
    this._glAtlasUploadedOnce = true;
  }

  _renderWebGL2(frameState) {
    const gl = this._gl;
    if (!gl || gl.isContextLost()) {
      this._deviceLost = true;
      return;
    }

    this._buildScene(frameState, true);
    this._uploadAtlasWebGL2();

    const vpW = this._cssWidth || frameState.viewportWidth || 800;
    const vpH = this._cssHeight || frameState.viewportHeight || 600;
    const bg = this._theme.canvasBg;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );

    let drawCalls = 0;

    // Layer 0 (bottom layer): empty-field bottom-right watermark
    const wm = (this._glWmProg && this._glWmVao && this._glWmTex)
      ? this._computeWatermarkDrawParams(frameState, vpW, vpH)
      : null;
    if (wm) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._glWmTex);
      if (this._glWmUploadedPx !== wm.raster.px) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          wm.raster.px,
          wm.raster.px,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          wm.raster.data,
        );
        this._glWmUploadedPx = wm.raster.px;
      }
      gl.useProgram(this._glWmProg);
      gl.uniform4f(this._glWmRectPxLoc, wm.xPx, wm.yPx, wm.raster.px, wm.raster.px);
      gl.uniform4f(this._glWmClipPxLoc, wm.clipMinX, wm.clipMinY, wm.clipMaxX, wm.clipMaxY);
      gl.uniform2f(this._glWmResPxLoc, this.canvas.width, this.canvas.height);
      gl.uniform1f(this._glWmOpacityLoc, wm.opacity);
      gl.uniform1i(this._glWmTexLoc, 0);
      gl.bindVertexArray(this._glWmVao);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      drawCalls++;
    }

    // Pass 1: instanced rects
    if (this._rectCount > 0) {
      gl.useProgram(this._glRectProg);
      gl.uniform2f(this._glRectResLoc, vpW, vpH);
      gl.uniform1f(this._glRectDprLoc, this._dpr);
      gl.bindVertexArray(this._glRectVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._glRectVbo);
      if (this._rectCount > this._glRectVboCap) {
        let nextCap = Math.max(1, this._glRectVboCap);
        while (nextCap < this._rectCount) nextCap *= 2;
        gl.bufferData(gl.ARRAY_BUFFER, nextCap * BYTES_PER_INSTANCE, gl.DYNAMIC_DRAW);
        this._glRectVboCap = nextCap;
      }
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        0,
        this._rectData.subarray(0, this._rectCount * FLOATS_PER_INSTANCE),
      );
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this._rectCount);
      drawCalls++;
    }

    // Pass 2: instanced RGB subpixel glyphs (exact physical pixel texelFetch)
    if (this._glyphCount > 0) {
      gl.useProgram(this._glGlyphProg);
      gl.uniform2f(this._glGlyphPixelResLoc, this.canvas.width, this.canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._glAtlasTex);
      gl.uniform1i(this._glGlyphAtlasLoc, 0);
      gl.bindVertexArray(this._glGlyphVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this._glGlyphVbo);
      if (this._glyphCount > this._glGlyphVboCap) {
        let nextCap = Math.max(1, this._glGlyphVboCap);
        while (nextCap < this._glyphCount) nextCap *= 2;
        gl.bufferData(gl.ARRAY_BUFFER, nextCap * GLYPH_BYTES_PER_INSTANCE, gl.DYNAMIC_DRAW);
        this._glGlyphVboCap = nextCap;
      }
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        0,
        this._glyphData.subarray(0, this._glyphCount * GLYPH_FLOATS_PER_INSTANCE),
      );
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this._glyphCount);
      drawCalls++;
    }

    gl.bindVertexArray(null);

    this._lastDrawCalls = drawCalls;
    this._lastRectCount = this._rectCount;
    this._lastGlyphCount = this._glyphCount;
  }

  // -------------------------------------------------------------------------
  // Tertiary Safety Net: Crisp HiDPI Canvas2D Fallback
  // -------------------------------------------------------------------------

  _renderCanvas2D(frameState) {
    if (!this._ctx2d) this._initCanvas2D();
    const ctx = this._ctx2d;
    if (!ctx) return;
    if (this._fallbackCanvas2d) this._syncFallbackCanvas2DSize();

    const t = this._theme;
    const dpr = this._dpr;
    const vpW = this._cssWidth || frameState.viewportWidth || 800;
    const vpH = this._cssHeight || frameState.viewportHeight || 600;
    const wmHeaderH = Math.max(24, Number(frameState.headerHeight) || 66);
    const wmRowHeaderW = Math.max(36, Number(frameState.rowHeaderWidth) || 60);

    // Build Pass 1 rects (reuses exact layout/clipping math)
    this._buildScene(frameState, false);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = t.canvasBgCss;
    ctx.fillRect(0, 0, vpW, vpH);

    // Layer 0 (bottom layer): empty-field bottom-right watermark
    if (this._wmImgLoaded && this._wmImg && vpW > wmRowHeaderW + 40 && vpH > wmHeaderH + 40) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(wmRowHeaderW, wmHeaderH, vpW - wmRowHeaderW, vpH - wmHeaderH);
      ctx.clip();
      ctx.globalAlpha = this._themeName === 'dark' ? WATERMARK_OPACITY_DARK : WATERMARK_OPACITY_LIGHT;
      ctx.drawImage(
        this._wmImg,
        vpW - WATERMARK_SIZE_CSS - WATERMARK_MARGIN_RIGHT,
        vpH - WATERMARK_SIZE_CSS - WATERMARK_MARGIN_BOTTOM,
        WATERMARK_SIZE_CSS,
        WATERMARK_SIZE_CSS,
      );
      ctx.restore();
    }

    // Draw Pass 1 rects
    const buf = this._rectData;
    for (let i = 0; i < this._rectCount; i++) {
      const b = i * FLOATS_PER_INSTANCE;
      const x = buf[b];
      const y = buf[b + 1];
      const w = buf[b + 2];
      const h = buf[b + 3];
      const r = Math.round(buf[b + 4] * 255);
      const g = Math.round(buf[b + 5] * 255);
      const bl = Math.round(buf[b + 6] * 255);
      const a = buf[b + 7];
      const cx0 = buf[b + 8];
      const cy0 = buf[b + 9];
      const cx1 = buf[b + 10];
      const cy1 = buf[b + 11];
      const bw = buf[b + 12];
      const mode = buf[b + 13];
      const rad = buf[b + 14];
      const colorCss = a >= 0.999 ? `rgb(${r},${g},${bl})` : `rgba(${r},${g},${bl},${a})`;

      ctx.save();
      ctx.beginPath();
      ctx.rect(cx0, cy0, Math.max(0, cx1 - cx0), Math.max(0, cy1 - cy0));
      ctx.clip();

      if (mode < 0.5) {
        ctx.fillStyle = colorCss;
        if (rad > 0 && typeof ctx.roundRect === 'function') {
          ctx.beginPath();
          ctx.roundRect(x, y, w, h, rad);
          ctx.fill();
        } else {
          ctx.fillRect(x, y, w, h);
        }
      } else if (mode < 1.5) {
        ctx.strokeStyle = colorCss;
        ctx.lineWidth = bw;
        const off = bw * 0.5;
        if (rad > 0 && typeof ctx.roundRect === 'function') {
          ctx.beginPath();
          ctx.roundRect(x + off, y + off, Math.max(0, w - bw), Math.max(0, h - bw), rad);
          ctx.stroke();
        } else {
          ctx.strokeRect(x + off, y + off, Math.max(0, w - bw), Math.max(0, h - bw));
        }
      } else if (mode < 2.5) {
        ctx.strokeStyle = colorCss;
        ctx.lineWidth = bw;
        ctx.setLineDash([5, 3]);
        const off = bw * 0.5;
        ctx.strokeRect(x + off, y + off, Math.max(0, w - bw), Math.max(0, h - bw));
        ctx.setLineDash([]);
      } else if (mode < 3.5) {
        ctx.fillStyle = colorCss;
        ctx.beginPath();
        ctx.moveTo(x + w, y);
        ctx.lineTo(x + w, y + h);
        ctx.lineTo(x, y + h);
        ctx.closePath();
        ctx.fill();
      } else if (mode < 4.5) {
        ctx.fillStyle = colorCss;
        ctx.beginPath();
        ctx.moveTo(x + w * 0.05, y + h * 0.10);
        ctx.lineTo(x + w * 0.95, y + h * 0.10);
        ctx.lineTo(x + w * 0.95, y + h * 0.18);
        ctx.lineTo(x + w * 0.62, y + h * 0.53);
        ctx.lineTo(x + w * 0.62, y + h * 0.90);
        ctx.lineTo(x + w * 0.38, y + h * 0.77);
        ctx.lineTo(x + w * 0.38, y + h * 0.53);
        ctx.lineTo(x + w * 0.05, y + h * 0.18);
        ctx.closePath();
        ctx.fill();
      } else if (mode < 5.5) {
        ctx.fillStyle = colorCss;
        ctx.beginPath();
        ctx.moveTo(x + w * 0.5, y + h * 0.10);
        ctx.lineTo(x + w * 0.96, y + h * 0.90);
        ctx.lineTo(x + w * 0.04, y + h * 0.90);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillStyle = colorCss;
        ctx.beginPath();
        ctx.moveTo(x + w * 0.04, y + h * 0.10);
        ctx.lineTo(x + w * 0.96, y + h * 0.10);
        ctx.lineTo(x + w * 0.5, y + h * 0.90);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Draw vector text in Canvas2D mode
    const snap = (v) => Math.round(v * dpr) / dpr;
    const headerH = Math.max(24, Number(frameState.headerHeight) || 66);
    const rowHeaderW = Math.max(36, Number(frameState.rowHeaderWidth) || 60);
    const rowH = Math.max(16, Number(frameState.rowHeight) || 26);
    const scrollX = Math.max(0, Number(frameState.scrollX) || 0);
    const startRow = Math.max(0, Math.floor(Number(frameState.startRow) || 0));
    const subRowOffsetPx = Number(frameState.subRowOffsetPx) || 0;
    const totalRows = Math.max(0, Math.floor(Number(frameState.totalRows) || 0));
    const colWidths = Array.isArray(frameState.colWidths) ? frameState.colWidths : [];
    const headers = Array.isArray(frameState.headers) ? frameState.headers : [];
    const columnTypes = Array.isArray(frameState.columnTypes) ? frameState.columnTypes : [];
    const columnManualTypes = Array.isArray(frameState.columnManualTypes) ? frameState.columnManualTypes : null;
    const monospaceContent = Boolean(frameState.monospaceContent);
    const filteredCols = frameState.filteredCols;
    const hoverTypeCol = Number.isInteger(frameState.hoverTypeCol) ? frameState.hoverTypeCol : -1;
    const hoverSortCol = Number.isInteger(frameState.hoverSortCol) ? frameState.hoverSortCol : -1;
    const hoverFilterCol = Number.isInteger(frameState.hoverFilterCol) ? frameState.hoverFilterCol : -1;
    const hoverVizCol = Number.isInteger(frameState.hoverVizCol) ? frameState.hoverVizCol : -1;
    const activeCell = frameState.activeCell || null;
    const selection = normalizeRange(frameState.selection);
    const hasMultiSel = Boolean(selection && (selection.rMax > selection.rMin || selection.cMax > selection.cMin));
    const selRange = selection || (activeCell
      ? { rMin: activeCell.r, rMax: activeCell.r, cMin: activeCell.c, cMax: activeCell.c }
      : null);
    const numberFormat = frameState.numberFormat || 'raw';
    const columnFormats = Array.isArray(frameState.columnFormats) ? frameState.columnFormats : null;
    const columnDecimalPlaces = Array.isArray(frameState.columnDecimalPlaces) ? frameState.columnDecimalPlaces : null;
    const columnBinaryFlags = Array.isArray(frameState.columnBinaryFlags) ? frameState.columnBinaryFlags : null;
    const columnViz = Array.isArray(frameState.columnViz) ? frameState.columnViz : null;
    const columnVizStats = Array.isArray(frameState.columnVizStats) ? frameState.columnVizStats : null;
    const zebraStripes = frameState.zebraStripes !== false;
    const hoverRow = Number.isInteger(frameState.hoverRow) ? frameState.hoverRow : -1;
    const isDarkTheme = this._themeName === 'dark';
    const getCellDisplay = typeof frameState.getCellDisplay === 'function' ? frameState.getCellDisplay : () => '';
    const isRowLoaded = typeof frameState.isRowLoaded === 'function' ? frameState.isRowLoaded : () => true;
    const searchRaw = typeof frameState.searchQuery === 'string' ? frameState.searchQuery.trim() : '';
    const searchLower = searchRaw ? searchRaw.toLowerCase() : '';

    const visCols = [];
    let curX = rowHeaderW - scrollX;
    for (let c = 0; c < colWidths.length; c++) {
      const w = Math.max(24, Number(colWidths[c]) || 100);
      if (curX + w >= rowHeaderW && curX <= vpW) visCols.push({ c, x: curX, w });
      curX += w;
      if (curX > vpW) break;
    }

    const maxBodyRows = Math.ceil((vpH - headerH + subRowOffsetPx) / rowH) + 1;
    const endRow = Math.min(totalRows, startRow + Math.max(maxBodyRows, Number(frameState.visibleRowCount) || 0));
    let textCount = 0;

    ctx.textBaseline = 'middle';

    if (totalRows === 0) {
      ctx.font = this._atlas.getCssFont(STYLE_REGULAR);
      ctx.fillStyle = t.textMutedCss;
      ctx.textAlign = 'center';
      const msg = (hasAnyFilteredCols(filteredCols) || searchRaw)
        ? 'No rows match the current filter'
        : 'No data loaded';
      ctx.fillText(msg, rowHeaderW + Math.max(80, (vpW - rowHeaderW) * 0.5), headerH + 64);
      textCount += msg.length;
    } else {
      const regularFont = this._atlas.getCssFont(STYLE_REGULAR);
      const monoFont = this._atlas.getCssFont(STYLE_MONO);
      for (let r = startRow; r < endRow; r++) {
        const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
        if (ry + rowH < headerH || ry > vpH) continue;
        const clipTop = Math.max(headerH, ry);
        const clipBot = Math.min(vpH, ry + rowH);
        const loaded = isRowLoaded(r);
        let rowBaseBg = (zebraStripes && (r & 1) === 1) ? t.zebraBg : t.canvasBg;
        if (hoverRow === r) rowBaseBg = blendColorRgb(rowBaseBg, t.hoverRowBg);

        for (let k = 0; k < visCols.length; k++) {
          const vc = visCols[k];
          const clipLeft = Math.max(rowHeaderW, vc.x + 2);
          const clipRight = Math.min(vpW, vc.x + vc.w - 2);
          if (clipRight <= clipLeft) continue;

          ctx.save();
          ctx.beginPath();
          ctx.rect(clipLeft, clipTop, clipRight - clipLeft, Math.max(0, clipBot - clipTop));
          ctx.clip();

          if (!loaded) {
            ctx.font = regularFont;
            ctx.fillStyle = t.textLoadingCss;
            ctx.textAlign = 'center';
            ctx.fillText('⋯', vc.x + vc.w * 0.5, ry + rowH * 0.5);
            textCount++;
          } else {
            const rawDisp = getCellDisplay(r, vc.c);
            if (rawDisp != null && rawDisp !== '') {
              const rawStr = String(rawDisp);
              if (rawStr === '⋯') {
                ctx.font = regularFont;
                ctx.fillStyle = t.textLoadingCss;
                ctx.textAlign = 'center';
                ctx.fillText('⋯', vc.x + vc.w * 0.5, ry + rowH * 0.5);
                textCount++;
              } else {
                const cViz = columnViz ? columnViz[vc.c] : null;
                const cVizStats = columnVizStats ? columnVizStats[vc.c] : null;
                const vizNum = (cViz && cViz.mode && cViz.mode !== 'none' && cVizStats && cVizStats.hasData)
                  ? parseVizCellNumber(rawStr)
                  : NaN;
                if (cViz && cViz.mode === 'bar-only' && !Number.isNaN(vizNum) && vc.w >= 36) {
                  ctx.restore();
                  continue;
                }

                const inMultiSel = Boolean(
                  hasMultiSel && selection &&
                  r >= selection.rMin && r <= selection.rMax &&
                  vc.c >= selection.cMin && vc.c <= selection.cMax &&
                  !(activeCell && activeCell.r === r && activeCell.c === vc.c),
                );
                let cellBg = rowBaseBg;
                let heatmapActive = false;
                if (cViz && cViz.mode === 'heatmap' && !Number.isNaN(vizNum)) {
                  const hm = computeHeatmapFillColor(vizNum, cVizStats, cViz.palette, cellBg, isDarkTheme);
                  if (hm) {
                    cellBg = hm;
                    heatmapActive = true;
                  }
                }
                if (searchLower && rawStr.toLowerCase().includes(searchLower)) {
                  cellBg = blendColorRgb(cellBg, t.searchMatchBg);
                  heatmapActive = false;
                }
                if (inMultiSel) {
                  cellBg = blendColorRgb(cellBg, t.selectionFill);
                }

                const colFmt = (columnFormats && columnFormats[vc.c]) || numberFormat || 'raw';
                const colDec = columnDecimalPlaces ? columnDecimalPlaces[vc.c] : null;
                const hasExplicitDec = typeof colDec === 'number' && Number.isFinite(colDec);
                const cType = columnTypes[vc.c] || 'string';
                const isManualType = Boolean(columnManualTypes && columnManualTypes[vc.c]);
                const isErr = rawStr.charCodeAt(0) === 35 && ERROR_PREFIX_RE.test(rawStr);
                const isExplicitNumFmt = !(isManualType && cType !== 'number') &&
                  cType !== 'date' && cType !== 'boolean' &&
                  (colFmt !== 'raw' || hasExplicitDec) && !isErr && STRICT_NUM_RE.test(rawStr);
                const isNum = cType === 'number' || isExplicitNumFmt;
                const text = (isNum && !isErr)
                  ? formatNumericDisplay(rawStr, colFmt, colDec)
                  : rawStr;
                const isDateCell = cType === 'date' || (!isNum && ISO_DATE_CELL_RE.test(rawStr));
                ctx.font = (monospaceContent || isDateCell) ? monoFont : regularFont;
                let cssColor = isErr ? t.textErrorCss : t.textPrimaryCss;
                if (!isErr && heatmapActive) {
                  const lum = 0.299 * cellBg[0] + 0.587 * cellBg[1] + 0.114 * cellBg[2];
                  cssColor = lum < 0.59 ? '#ffffff' : '#111827';
                } else if (!isErr && (!isNum || (colFmt === 'raw' && !hasExplicitDec && columnBinaryFlags && columnBinaryFlags[vc.c]))) {
                  const allowZeroOne = cType === 'boolean' || !isManualType;
                  const sc = pickSemanticCellColor(text, headers[vc.c], t, allowZeroOne);
                  if (sc) cssColor = rgbaToCss(sc);
                }
                ctx.fillStyle = cssColor;
                ctx.textAlign = isNum ? 'right' : 'left';
                ctx.fillText(text, isNum ? vc.x + vc.w - CELL_PAD_X : vc.x + CELL_PAD_X, ry + rowH * 0.5);
                textCount += text.length;
              }
            }
          }
          ctx.restore();
        }
      }

      // Row headers
      for (let r = startRow; r < endRow; r++) {
        const ry = headerH + (r - startRow) * rowH - subRowOffsetPx;
        if (ry + rowH < headerH || ry > vpH) continue;
        const isRowSel = Boolean(selRange && r >= selRange.rMin && r <= selRange.rMax);
        const label = formatIntComma(r + 1);
        ctx.font = this._atlas.getCssFont(isRowSel ? STYLE_BOLD : STYLE_REGULAR);
        ctx.fillStyle = isRowSel ? t.textHeaderActiveCss : t.textMutedCss;
        ctx.textAlign = 'right';
        ctx.fillText(label, rowHeaderW - 8, ry + rowH * 0.5);
        textCount += label.length;
      }
    }

    // Column headers (Row 1: letter; Row 2: 4 static control icons; Row 3: full-width CSV title)
    const letterCY = HEADER_LETTER_BAND_H * 0.5;
    const titleCY = HEADER_CONTROLS_BOTTOM_Y + (headerH - HEADER_CONTROLS_BOTTOM_Y) * 0.5;
    const hasMultiSort = this._hasMultiSort;
    for (let k = 0; k < visCols.length; k++) {
      const vc = visCols[k];
      const isColSel = Boolean(selRange && vc.c >= selRange.cMin && vc.c <= selRange.cMax);
      const isFiltered = isColFiltered(filteredCols, vc.c);
      const sortInfo = this._sortMap.get(vc.c) || null;
      const letter = this._colLetters[vc.c] || colToLetter(vc.c);
      const title = headers[vc.c] != null ? String(headers[vc.c]) : letter;
      const cType = columnTypes[vc.c] || 'string';
      const isManualType = Boolean(columnManualTypes && columnManualTypes[vc.c]);
      const cViz = columnViz ? columnViz[vc.c] : null;
      const hasVizActive = Boolean(cViz && cViz.mode && cViz.mode !== 'none');
      const hdrClipL = Math.max(rowHeaderW, vc.x + 2);
      const hdrClipR = Math.min(vpW, vc.x + vc.w - 2);
      if (hdrClipR <= hdrClipL) continue;

      ctx.save();
      ctx.beginPath();
      ctx.rect(hdrClipL, 0, hdrClipR - hdrClipL, headerH);
      ctx.clip();

      // Row 1: centered Excel column letter
      ctx.font = this._atlas.getCssFont(STYLE_SMALL_BOLD);
      ctx.fillStyle = isColSel ? t.textHeaderActiveCss : t.textHeaderLetterCss;
      ctx.textAlign = 'center';
      ctx.fillText(letter, vc.x + vc.w * 0.5, letterCY);
      textCount += letter.length;

      // Row 2: 4 static vector icons (+ optional multi-sort priority digit)
      ctx.save();
      ctx.beginPath();
      ctx.rect(hdrClipL, HEADER_ICON_BAND_TOP, hdrClipR - hdrClipL, HEADER_CONTROLS_BOTTOM_Y - HEADER_ICON_BAND_TOP);
      ctx.clip();
      const btns = this._resolveColumnHeaderButtons(
        vc, cType, isManualType, sortInfo, hasMultiSort, isFiltered, hasVizActive, cViz,
        hoverTypeCol, hoverSortCol, hoverVizCol, hoverFilterCol, t, isDarkTheme,
      );
      for (let b = 0; b < btns.length; b++) {
        const spec = btns[b];
        const bx = snap(spec.bx);
        const by = snap(spec.by);
        const iconColorCss = rgbaToCss(spec.iconColor);
        this._atlas.drawVectorIcon(ctx, spec.iconKey, bx + 2, by + 2, 12, iconColorCss);
        if (spec.priorityText) {
          ctx.font = this._atlas.getCssFont(STYLE_SMALL_BOLD);
          ctx.fillStyle = iconColorCss;
          ctx.textAlign = 'center';
          ctx.fillText(spec.priorityText, bx + 12, by + ICON_BTN_H * 0.5);
          textCount += spec.priorityText.length;
        }
      }
      ctx.restore();

      // Row 3: full-width CSV column title
      const titleClipR = Math.min(vpW, vc.x + vc.w - 6);
      if (titleClipR > hdrClipL && title.length > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(hdrClipL, HEADER_CONTROLS_BOTTOM_Y, Math.max(0, titleClipR - hdrClipL), headerH - HEADER_CONTROLS_BOTTOM_Y);
        ctx.clip();
        ctx.font = this._atlas.getCssFont(STYLE_BOLD);
        ctx.fillStyle = isColSel ? t.textHeaderActiveCss : t.textHeaderTitleCss;
        ctx.textAlign = 'left';
        ctx.fillText(title, vc.x + CELL_PAD_X, titleCY);
        ctx.restore();
        textCount += title.length;
      }
      ctx.restore();
    }

    ctx.restore();

    this._lastDrawCalls = 2;
    this._lastRectCount = this._rectCount;
    this._lastGlyphCount = textCount;
  }

  /**
   * Return renderer performance stats.
   * @returns {{ backend: string, fps: number, frameTimeMs: number, drawCalls: number, rectInstances: number, glyphInstances: number, atlasGlyphCount: number }}
   */
  getStats() {
    return {
      backend: this._backend,
      fps: Math.round(this._fps),
      frameTimeMs: Number(this._frameTimeEmaMs.toFixed(2)),
      drawCalls: this._lastDrawCalls,
      rectInstances: this._lastRectCount,
      glyphInstances: this._lastGlyphCount,
      atlasGlyphCount: this._atlas.glyphCount,
      atlasScale: this._atlas.scale,
      dpr: this._dpr,
      pixelWidth: this.canvas.width,
      pixelHeight: this.canvas.height,
    };
  }

  destroy() {
    this._destroyWebGPU();
    this._destroyWebGL2();
    this._removeFallbackCanvas2D();
    this._ctx2d = null;
    this._lastFrameState = null;
  }
}
