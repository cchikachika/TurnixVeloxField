#!/usr/bin/env node
/**
 * Zero-dependency bundler that builds a single self-contained offline HTML file:
 *   <repo>/TurnixVeloxField.html
 *
 * Double-click TurnixVeloxField.html in any desktop browser (Windows, macOS, Linux, ChromeOS):
 * - No Node.js, no local server, no build step, 100% offline.
 * - Uses classic <script> (no type="module") so file:// works with zero CORS errors.
 * - Embeds the Web Worker source via Blob URL (with automatic non-blocking main-thread
 *   fallback if the browser blocks Workers on file://).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');
const JS_DIR = path.join(WEB_DIR, 'js');
const OUT_FILE = path.join(ROOT, 'TurnixVeloxField.html');

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function escapeClosingScript(js) {
  return js
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeClosingStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

/**
 * Strips top-level ES module `import { ... } from '...'` statements (single or multi-line).
 */
function stripImports(src) {
  return src.replace(/^import\s+(?:[\s\S]*?\s+from\s+)?['"][^'"]+['"];?\s*$/gm, '');
}

/**
 * Parses top-level ES module `import { ... } from '...'` statements and emits
 * `const { ... } = __mod_...;` destructuring lines using moduleVarMap.
 */
function extractImportBindings(src, moduleVarMap) {
  const lines = [];
  const importRe = /^import\s+\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"];?\s*$/gm;
  let match;
  while ((match = importRe.exec(src)) !== null) {
    const specifiers = match[1];
    const modPath = match[2];
    const modVar = moduleVarMap[modPath];
    if (!modVar) {
      throw new Error(`Unknown module import: ${modPath}`);
    }
    const bindings = [];
    for (const rawPart of specifiers.split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      const pieces = part.split(/\s+as\s+/);
      const imported = pieces[0]?.trim();
      const local = (pieces[1] || pieces[0])?.trim();
      if (imported && local) {
        bindings.push(imported === local ? imported : `${imported}: ${local}`);
      }
    }
    if (bindings.length > 0) {
      lines.push(`const { ${bindings.join(', ')} } = ${modVar};`);
    }
  }
  return lines.join('\n');
}

/**
 * Extracts exported identifier names and strips `export` keywords so a module body can run
 * inside a classic IIFE returning `{ ...exports }`.
 */
function wrapModuleIIFE(src, { prelude = '', extraTransform = (s) => s } = {}) {
  let code = stripImports(src);
  code = extraTransform(code);

  const exportedNames = new Set();

  code = code.replace(
    /^export\s+(?:async\s+)?(function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
    (match, _kind, name) => {
      exportedNames.add(name);
      return match.replace(/^export\s+/, '');
    }
  );

  // Strip any remaining bare `export { ... }` (supporting `foo as bar`).
  const exportEntries = [];
  code = code.replace(/^export\s+\{([^}]+)\};?\s*$/gm, (_m, list) => {
    for (const part of list.split(',')) {
      const pieces = part.trim().split(/\s+as\s+/);
      const localName = pieces[0]?.trim();
      const aliasName = (pieces[1] || pieces[0])?.trim();
      if (localName && aliasName) {
        if (localName === aliasName) exportedNames.add(localName);
        else exportEntries.push(`${aliasName}: ${localName}`);
      }
    }
    return '';
  });

  const exportList = Array.from(exportedNames);
  const returnProps = [...exportList, ...exportEntries];
  return {
    exportList,
    code: `(() => {\n${prelude}\n${code}\nreturn { ${returnProps.join(', ')} };\n})()`,
  };
}

function buildStandalone() {
  const html = readText(path.join(WEB_DIR, 'index.html'));
  const css = readText(path.join(WEB_DIR, 'css', 'styles.css'));

  const csvSrc = readText(path.join(JS_DIR, 'csv-slice-parser.js'));
  const workerSrcRaw = readText(path.join(JS_DIR, 'worker-task.js'));
  const gpuComputeSrc = readText(path.join(JS_DIR, 'gpu-compute.js'));
  const storeSrc = readText(path.join(JS_DIR, 'lazy-store.js'));
  const atlasSrc = readText(path.join(JS_DIR, 'glyph-atlas.js'));
  const gpuSrc = readText(path.join(JS_DIR, 'gpu-renderer.js'));
  const appSrc = readText(path.join(JS_DIR, 'app.js'));

  // 1. Build self-contained classic Web Worker source string (csv-slice-parser + worker-task).
  const workerCsvMod = wrapModuleIIFE(csvSrc);
  const workerBody = stripImports(workerSrcRaw);
  const classicWorkerSource = `'use strict';
const __w_csv = ${workerCsvMod.code};
(() => {
const { ${workerCsvMod.exportList.join(', ')} } = __w_csv;
${workerBody}
})();
`;

  // Syntax-check classic worker source before embedding.
  new Function(classicWorkerSource);

  // 2. Build frontend classic IIFE modules in dependency order.
  const csvMod = wrapModuleIIFE(csvSrc);
  const gpuComputeMod = wrapModuleIIFE(gpuComputeSrc);
  const storeMod = wrapModuleIIFE(storeSrc, {
    prelude: `const { ${csvMod.exportList.join(', ')} } = __mod_csv;\nconst { ${gpuComputeMod.exportList.join(', ')} } = __mod_gpu_compute;`,
    extraTransform: (s) => s.replace(/new URL\(['"]\.\/worker-task\.js['"],\s*import\.meta\.url\)/g, 'null'),
  });
  const atlasMod = wrapModuleIIFE(atlasSrc);
  const gpuMod = wrapModuleIIFE(gpuSrc, {
    prelude: `const { ${atlasMod.exportList.join(', ')} } = __mod_atlas;`,
  });
  const appImportBindings = extractImportBindings(appSrc, {
    './lazy-store.js': '__mod_store',
    './gpu-renderer.js': '__mod_gpu',
    './csv-slice-parser.js': '__mod_csv',
    './glyph-atlas.js': '__mod_atlas',
    './gpu-compute.js': '__mod_gpu_compute',
  });
  const appBody = stripImports(appSrc);

  const inlineJs = escapeClosingScript(`'use strict';
window.__VELOX_STANDALONE = true;
window.__VELOX_WORKER_SOURCE = ${JSON.stringify(classicWorkerSource)};

const __mod_csv = ${csvMod.code};
const __mod_gpu_compute = ${gpuComputeMod.code};
const __mod_store = ${storeMod.code};
const __mod_atlas = ${atlasMod.code};
const __mod_gpu = ${gpuMod.code};

(() => {
${appImportBindings}
${appBody}
})();
`);

  // Ensure zero leftover `import.meta` or ESM syntax inside classic inline script.
  if (/\bimport\.meta\b/.test(inlineJs)) {
    throw new Error('Standalone bundle still contains import.meta reference!');
  }

  // Syntax-check the entire inline script without executing it.
  new Function(inlineJs);

  // 3. Assemble standalone HTML with strict offline CSP and no-referrer policy.
  const cssLinkRe = /<link\s+rel="stylesheet"\s+href="\.\/css\/styles\.css"\s*\/?>/i;
  const scriptTagRe = /<script\s+type="module"\s+src="\.\/js\/app\.js"\s*><\/script>/i;

  if (!cssLinkRe.test(html)) {
    throw new Error('Could not find stylesheet link tag in web/index.html');
  }
  if (!scriptTagRe.test(html)) {
    throw new Error('Could not find module script tag in web/index.html');
  }

  const STANDALONE_CSP = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; worker-src blob:; child-src blob:; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${STANDALONE_CSP}">`;
  const referrerMetaTag = '<meta name="referrer" content="no-referrer">';

  let outHtml = html;
  const cspRe = /<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/i;
  if (cspRe.test(outHtml)) {
    outHtml = outHtml.replace(cspRe, () => cspMetaTag);
  } else {
    outHtml = outHtml.replace(/(<meta\s+charset=["']UTF-8["'][^>]*>)/i, `$1\n  ${cspMetaTag}`);
  }
  const referrerRe = /<meta\s+name=["']referrer["'][^>]*>/i;
  if (referrerRe.test(outHtml)) {
    outHtml = outHtml.replace(referrerRe, () => referrerMetaTag);
  } else {
    outHtml = outHtml.replace(/(<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>)/i, `$1\n  ${referrerMetaTag}`);
  }

  outHtml = outHtml.replace(
    cssLinkRe,
    () => `<style>\n${escapeClosingStyle(css)}\n</style>`
  );
  outHtml = outHtml.replace(
    scriptTagRe,
    () => `<script>\n${inlineJs}\n</script>`
  );

  // 4. Build-Time High-Security Air-Gap Gate
  const FORBIDDEN_PATTERNS = [
    { name: 'telemetry', re: /telemetry/i },
    { name: 'openHttp/openHttpRange', re: /\bopenHttp(?:Range)?\b/ },
    { name: '/api/samples', re: /\/api\/samples/ },
    { name: 'btn-load-sample-1m', re: /btn-load-sample-1m/ },
    { name: 'external http(s) URL', re: /https?:\/\/(?!www\.w3\.org\/2000\/svg(?=['"\s>]|$))/i },
    { name: 'navigator.clipboard read/text', re: /navigator\.clipboard\.(?:read|readText|writeText)\b/ },
    { name: 'File System Access directory picker', re: /\bshowDirectory(?:File)?Picker\b/ },
    { name: 'persistent web storage', re: /\b(?:localStorage|sessionStorage|indexedDB)\b/ },
    { name: 'WebGL debug renderer fingerprinting', re: /WEBGL_debug_renderer_info|UNMASKED_RENDERER_WEBGL/ },
    { name: 'fetch()', re: /\bfetch\s*\(/ },
    { name: 'XMLHttpRequest/WebSocket/EventSource', re: /new\s+(?:XMLHttpRequest|WebSocket|EventSource)\b/ },
    { name: 'sendBeacon()', re: /\.sendBeacon\s*\(/ },
    { name: 'external ws/wss/ftp URL', re: /\b(?:wss?|ftp):\/\//i },
    { name: 'WebGPU adapter fingerprinting', re: /\badapter\.info\b|\brequestAdapterInfo\s*\(/ },
    { name: 'permissions/geolocation/mediaDevices/Notification', re: /\bnavigator\.(?:permissions|geolocation|mediaDevices)\b|\bnew\s+Notification\s*\(/ },
    { name: 'CacheStorage / cookie access', re: /\bdocument\.cookie\b|\bcaches\.open\s*\(/ },
    { name: 'WebRTC / WebTransport instantiation', re: /\bnew\s+(?:webkit)?RTCPeerConnection\b|\bnew\s+WebTransport\b/ },
    { name: 'importScripts()', re: /\bimportScripts\s*\(/ },
    { name: 'HTML ping / preconnect / dns-prefetch', re: /<a\b[^>]*\bping\s*=|<link\b[^>]*\brel\s*=\s*["'](?:preconnect|dns-prefetch|prefetch|prerender)["']/i },
  ];
  for (const { name, re } of FORBIDDEN_PATTERNS) {
    const match = outHtml.match(re);
    if (match) {
      const idx = match.index ?? 0;
      const sample = outHtml
        .slice(Math.max(0, idx - 30), Math.min(outHtml.length, idx + match[0].length + 30))
        .replace(/\s+/g, ' ');
      throw new Error(
        `[build-standalone] High-Security Air-Gap Gate FAILED: forbidden pattern "${name}" (${re}) matched: "${sample}"`
      );
    }
  }

  fs.writeFileSync(OUT_FILE, outHtml, 'utf8');
  const bytes = Buffer.byteLength(outHtml, 'utf8');
  console.log(`[build-standalone] Wrote ${OUT_FILE} (${bytes} bytes, ${(bytes / 1024).toFixed(1)} KB)`);
  console.log(`[build-standalone] Worker source: ${Buffer.byteLength(classicWorkerSource, 'utf8')} bytes, Syntax check: OK, Air-Gap Gate: PASS`);
}

buildStandalone();
