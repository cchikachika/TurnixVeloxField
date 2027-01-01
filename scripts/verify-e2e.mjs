#!/usr/bin/env node
/**
 * TurnixVeloxField zero-dependency headless Chrome CDP E2E verifier & benchmark suite.
 * Spawns headless Chrome with SwiftShader WebGL2, tests the standalone air-gapped
 * ../TurnixVeloxField.html bundle (override with VELOX_URL), saves visual screenshots
 * under /tmp, and prints structured benchmark metrics.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const BASE_URL = process.env.VELOX_URL || new URL('../TurnixVeloxField.html', import.meta.url).href;
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const USER_DATA_DIR = '/tmp/velox-chrome-test';
const CHROME_BIN = process.env.CHROME_BIN || '/opt/google/chrome/chrome';
const WATCHDOG_MS = Number(process.env.VELOX_WATCHDOG_MS || 25000);

const SCREENSHOTS = {
  desktop: '/tmp/velox_verify_desktop.png',
  row50k: '/tmp/velox_verify_row50k.png',
  autofilter: '/tmp/velox_verify_autofilter.png',
  sortModal: '/tmp/velox_verify_sort_modal.png',
  dark: '/tmp/velox_verify_dark.png',
  viewport1280: '/tmp/velox_verify_1280.png',
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function waitForCdp(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1500);
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for Chrome CDP on port ${port}: ${lastErr?.message || lastErr}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(e.error || new Error('CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const fns = this.listeners.get(msg.method);
        if (fns) {
          for (const fn of fns) fn(msg.params || {});
        }
      }
    });
    this.ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async send(method, params = {}, timeoutMs = 60000) {
    await this.ready;
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { awaitPromise = true, timeoutMs = 60000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
      },
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Unknown eval exception';
      throw new Error(`Page eval exception: ${desc}`);
    }
    return res.result?.value;
  }

  async screenshot(outPath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(res.data, 'base64');
    fs.writeFileSync(outPath, buf);
    return buf.length;
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await sleep(30);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(30);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async pressKey(key, code = key, windowsVirtualKeyCode = 0) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode });
    await sleep(20);
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function waitForPageCondition(cdp, expr, timeoutMs = 60000, pollMs = 100, label = expr) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expr);
    if (val) return val;
    await sleep(pollMs);
  }
  throw new Error(`Timed out waiting for condition (${timeoutMs}ms): ${label}`);
}

async function ensureRowsLoaded(cdp, rowIndices, timeoutMs = 20000) {
  await cdp.eval(`(async () => {
    const store = window.__veloxApp.store;
    const rows = ${JSON.stringify(rowIndices)};
    for (const r of rows) {
      store.prefetchViewport(r, r + 1);
      store.getCell(r, 0);
    }
    const deadline = performance.now() + ${timeoutMs};
    while (performance.now() < deadline) {
      const missing = rows.filter((r) => !store.isRowLoaded(r));
      if (missing.length === 0) return true;
      for (const r of missing) {
        store.getCell(r, 0);
      }
      await new Promise((res) => setTimeout(res, 40));
    }
    throw new Error('Timed out waiting for sampled rows to load: ' + rows.filter((r) => !store.isRowLoaded(r)).join(','));
  })()`, { timeoutMs: timeoutMs + 5000 });
}

function logStep(name, detail) {
  console.log(`[PASS] ${name}: ${detail}`);
}

async function main() {
  fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });

  const chromeArgs = [
    '--headless=new',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${USER_DATA_DIR}`,
    'about:blank',
  ];

  const chrome = spawn(CHROME_BIN, chromeArgs, {
    stdio: 'ignore',
    detached: true,
  });

  const killChromeGroup = (sig = 'SIGKILL') => {
    if (!chrome || !chrome.pid) return;
    try {
      process.kill(-chrome.pid, sig);
    } catch {}
  };

  const watchdog = setTimeout(() => {
    console.error(`\n[FAIL] Watchdog timeout exceeded (${WATCHDOG_MS}ms)`);
    killChromeGroup('SIGKILL');
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
    process.exit(1);
  }, WATCHDOG_MS);
  watchdog.unref();

  let cdp = null;
  const exceptions = [];
  const consoleErrors = [];
  const consoleWarnings = [];
  const logErrors = [];
  const externalRequests = [];

  try {
    const target = await waitForCdp(CDP_PORT, 15000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        JSON.stringify(params.exceptionDetails);
      exceptions.push(desc);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      if (params.type === 'error') consoleErrors.push(text);
      if (params.type === 'warning') consoleWarnings.push(text);
    });
    cdp.on('Log.entryAdded', (params) => {
      const e = params.entry || {};
      if (e.level === 'error') {
        logErrors.push(`${e.source}: ${e.text} (${e.url || ''})`);
      }
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      const url = params.request?.url || '';
      if (/^(?:https?|wss?|ftp):/i.test(url)) {
        externalRequests.push(url);
      }
    });

    // Navigate & time first paint
    const navStart = Date.now();
    await cdp.send('Page.navigate', { url: BASE_URL });

    // Wait for Phase-0 first paint (header + page 0 visible)
    const firstPaintInfo = await waitForPageCondition(
      cdp,
      `(() => {
        const app = window.__veloxApp;
        if (!app || !app.store || !app.renderer) return null;
        const st = app.getState();
        const rows = app.store.getTotalPhysicalRows();
        if (!st.ready || rows <= 0) return null;
        const stats = app.store.getRuntimeStats();
        if (!app.store.isRowLoaded(0)) return null;
        return {
          rows,
          firstCell: app.store.getCell(0, 0),
          backend: st.backend,
          isIndexing: stats.isIndexing,
          indexProgress: stats.indexProgress,
          totalBytes: stats.totalBytes,
          residentBytes: stats.residentBytes,
          lazySavingsPct: stats.lazySavingsPct,
        };
      })()`,
      15000,
      25,
      'Phase-0 first paint',
    );
    const firstPaintMs = Date.now() - navStart;
    logStep('Phase-0 First Paint', `${firstPaintMs} ms (backend=${firstPaintInfo.backend}, cell[0,0]=${firstPaintInfo.firstCell})`);

    // Test 2: Air-gapped standalone CSP, TurnixVeloxField branding, icons & zero external network requests
    const airGapMeta = await cdp.eval(`(() => {
      const brandIcon = document.querySelector('.brand-icon');
      const brandIconStyle = brandIcon ? getComputedStyle(brandIcon) : null;
      const hmIcon = document.querySelector('#history-modal .hm-title-icon');
      const hmIconStyle = hmIcon ? getComputedStyle(hmIcon) : null;
      const faviconHref = document.querySelector('link[rel="icon"]')?.getAttribute('href') || '';
      return {
        standalone: window.__VELOX_STANDALONE === true,
        csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '',
        referrer: document.querySelector('meta[name="referrer"]')?.getAttribute('content') || '',
        title: document.title || '',
        brandTitle: document.querySelector('.brand-title')?.textContent.trim() || '',
        brandPadTop: brandIconStyle ? brandIconStyle.paddingTop : '',
        brandHasWhiteOutline: Boolean(brandIcon?.innerHTML.includes('#FFFFFF')),
        faviconHasWhiteOutline: faviconHref.includes('%23FFFFFF') || faviconHref.includes('#FFFFFF'),
        hmPadTop: hmIconStyle ? hmIconStyle.paddingTop : '',
        hmHasWhiteOutline: Boolean(hmIcon?.innerHTML.includes('#FFFFFF')),
      };
    })()`);
    assert.equal(airGapMeta.standalone, true, 'window.__VELOX_STANDALONE must be true');
    assert.ok(airGapMeta.title.includes('TurnixVeloxField'), `Expected document.title to include TurnixVeloxField, got "${airGapMeta.title}"`);
    assert.equal(airGapMeta.brandTitle, 'TurnixVeloxField', `Expected .brand-title === 'TurnixVeloxField', got "${airGapMeta.brandTitle}"`);
    assert.equal(airGapMeta.brandPadTop, '1px', `Expected .brand-icon padding 1px, got "${airGapMeta.brandPadTop}"`);
    assert.equal(airGapMeta.brandHasWhiteOutline, true, 'Expected .brand-icon SVG to have #FFFFFF outer outline');
    assert.equal(airGapMeta.faviconHasWhiteOutline, true, 'Expected favicon SVG to have #FFFFFF outer outline');
    assert.equal(airGapMeta.hmPadTop, '1px', `Expected .hm-title-icon padding 1px, got "${airGapMeta.hmPadTop}"`);
    assert.equal(airGapMeta.hmHasWhiteOutline, true, 'Expected .hm-title-icon SVG to have #FFFFFF outer outline');
    assert.ok(airGapMeta.csp.includes("connect-src 'none'"), `CSP missing connect-src 'none': ${airGapMeta.csp}`);
    assert.equal(airGapMeta.referrer, 'no-referrer', `Expected referrer=no-referrer, got ${airGapMeta.referrer}`);
    assert.equal(externalRequests.length, 0, `External network requests detected: ${externalRequests.join(', ')}`);
    logStep('Air-Gap & CSP', `standalone=true, brand=${airGapMeta.brandTitle}, icons=OK, referrer=no-referrer, externalRequests=0`);

    // Wait for full background indexing of initial standalone dataset (100,000 rows)
    const indexWaitStart = Date.now();
    const afterIndex = await waitForPageCondition(
      cdp,
      `(() => {
        const stats = window.__veloxApp.store.getRuntimeStats();
        if (stats.isIndexing) return null;
        return {
          rows: window.__veloxApp.store.getTotalPhysicalRows(),
          viewRows: window.__veloxApp.store.getRowCount(),
          colCount: window.__veloxApp.store.getColCount(),
          dataColCount: window.__veloxApp.store.getDataColCount(),
          headers: window.__veloxApp.store.getHeaders(),
          colTypes: window.__veloxApp.store.getColumnTypes(),
          stats,
        };
      })()`,
      15000,
      50,
      'Standalone dataset background indexing',
    );
    const indexMs = firstPaintMs + (Date.now() - indexWaitStart);
    const totalRows = afterIndex.rows;
    assert.equal(totalRows, 100_000, `Expected 100,000 physical rows, got ${totalRows}`);
    assert.equal(afterIndex.dataColCount, 10, `Expected 10 data columns, got ${afterIndex.dataColCount}`);
    assert.ok(afterIndex.colCount >= 26, `Expected >= 26 total columns with virtual runway, got ${afterIndex.colCount}`);
    logStep(
      'Background Indexing',
      `${totalRows.toLocaleString('en-US')} rows in ~${indexMs} ms (totalBytes=${afterIndex.stats.totalBytes}, workers=${afterIndex.stats.workerCount})`,
    );

    // Wait a few rAFs so FPS & stats settle cleanly
    await cdp.eval(`new Promise((r) => { let n = 0; const tick = () => (++n >= 6 ? r() : requestAnimationFrame(tick)); requestAnimationFrame(tick); })`);

    // Test 3: GPU Renderer stats, watermark readiness, screenshot & pixel diversity
    const wmReady = await cdp.eval('window.__veloxApp.renderer.isWatermarkReady()');
    assert.equal(wmReady, true, 'Expected bottom-layer watermark SVG asset to decode cleanly');
    const gpuStats = await cdp.eval('window.__veloxApp.renderer.getStats()');
    assert.ok(
      gpuStats.backend === 'WebGPU' || gpuStats.backend === 'WebGL2',
      `Expected WebGPU or WebGL2 backend, got ${gpuStats.backend}`,
    );
    assert.equal(gpuStats.drawCalls, 3, `Expected 3 drawCalls (Layer 0 watermark + Pass 1 rects + Pass 2 glyphs), got ${gpuStats.drawCalls}`);

    // Sample canvas pixels directly after a forced synchronous frame render on an offscreen 2D canvas
    const pixelCheck = await cdp.eval(`(() => {
      const canvas = document.getElementById('grid-canvas');
      const rect = canvas.getBoundingClientRect();
      const app = window.__veloxApp;
      const st = app.getState();
      // Trigger a fresh frame draw and immediately copy to 2D canvas so preserveDrawingBuffer=false is safe
      app.renderer.render({
        viewportWidth: rect.width,
        viewportHeight: rect.height,
        headerHeight: st.headerHeight,
        rowHeaderWidth: st.rowHeaderWidth,
        rowHeight: st.rowHeight,
        scrollX: st.scrollX,
        startRow: st.startRow,
        subRowOffsetPx: 0,
        visibleRowCount: Math.ceil((rect.height - st.headerHeight) / st.rowHeight) + 1,
        totalRows: app.store.getRowCount(),
        colWidths: st.colWidths,
        headers: app.store.getHeaders(),
        columnTypes: app.store.getColumnTypes(),
        sortSpecs: app.store.getSortSpecs(),
        filteredCols: new Set(Object.keys(app.store.getActiveFilters()).map(Number)),
        hoverCol: -1,
        hoverFilterCol: -1,
        hoverRow: -1,
        activeCell: st.activeCell,
        selection: st.selection,
        fillPreviewRange: null,
        zebraStripes: true,
        searchQuery: '',
        getCellDisplay: (r, c) => app.store.getCell(r, c),
        isRowLoaded: (r) => app.store.isRowLoaded(r),
        numberFormat: 'raw',
      });
      const probe = document.createElement('canvas');
      probe.width = Math.max(1, Math.floor(rect.width));
      probe.height = Math.max(1, Math.floor(rect.height));
      const ctx = probe.getContext('2d');
      ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
      const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
      const unique = new Set();
      let nonTransparent = 0;
      const sampleStep = 4 * 17;
      for (let i = 0; i < data.length; i += sampleStep) {
        const a = data[i + 3];
        if (a > 0) nonTransparent++;
        if (unique.size < 64) {
          unique.add(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3));
        }
      }
      const px = (x, y) => {
        const ix = Math.min(probe.width - 1, Math.max(0, Math.floor(x)));
        const iy = Math.min(probe.height - 1, Math.max(0, Math.floor(y)));
        const idx = (iy * probe.width + ix) * 4;
        return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
      };
      // Sample header, zebra row, white row, active cell border (top edge of A1)
      let greenBorderPixels = 0;
      for (let x = st.rowHeaderWidth + 2; x < st.rowHeaderWidth + st.colWidths[0] - 2; x++) {
        const [r, g, b] = px(x, st.headerHeight + 1);
        if (g > r + 20 && g > b) greenBorderPixels++;
      }
      let lumaSum = 0;
      let lumaCount = 0;
      for (let y = st.headerHeight + 40; y < probe.height - 20; y += 20) {
        for (let x = st.rowHeaderWidth + 20; x < probe.width - 20; x += 40) {
          const [r, g, b] = px(x, y);
          lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lumaCount++;
        }
      }
      return {
        width: probe.width,
        height: probe.height,
        nonTransparent,
        uniqueQuantizedColors: unique.size,
        greenBorderPixels,
        headerPixel: px(st.rowHeaderWidth + 20, 12),
        gridPixel: px(st.rowHeaderWidth + 40, st.headerHeight + 40),
        avgGridLuma: lumaCount ? lumaSum / lumaCount : 0,
      };
    })()`);

    assert.ok(pixelCheck.nonTransparent > 1000, 'Canvas appears blank/transparent');
    assert.ok(pixelCheck.uniqueQuantizedColors >= 6, `Expected diverse colors, got ${pixelCheck.uniqueQuantizedColors}`);
    assert.ok(pixelCheck.greenBorderPixels > 10, `Expected Excel emerald active cell border, got ${pixelCheck.greenBorderPixels} px`);
    const desktopShotBytes = await cdp.screenshot(SCREENSHOTS.desktop);
    logStep(
      'GPU Renderer & Pixels',
      `backend=${gpuStats.backend}, drawCalls=${gpuStats.drawCalls}, fps=${gpuStats.fps?.toFixed?.(1) ?? gpuStats.fps}, rects=${gpuStats.rectInstances}, glyphs=${gpuStats.glyphInstances}, uniqueColors=${pixelCheck.uniqueQuantizedColors}, emeraldBorderPx=${pixelCheck.greenBorderPixels}, shot=${desktopShotBytes}B`,
    );

    // Test 4: True Lazy Loading on 100,000 rows + Name Box jump
    const statsBeforeJump = await cdp.eval('window.__veloxApp.store.getRuntimeStats()');
    assert.ok(
      statsBeforeJump.residentBytes < 0.20 * statsBeforeJump.totalBytes,
      `residentBytes (${statsBeforeJump.residentBytes}) >= 20% of totalBytes (${statsBeforeJump.totalBytes})`,
    );
    assert.ok(statsBeforeJump.lazySavingsPct > 80, `Expected lazySavingsPct > 80, got ${statsBeforeJump.lazySavingsPct}`);

    // Jump to E50000 via #name-box-input
    await cdp.eval(`(() => {
      const nb = document.getElementById('name-box-input');
      nb.focus();
      nb.value = 'E50000';
      nb.dispatchEvent(new Event('input', { bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await waitForPageCondition(
      cdp,
      `(() => {
        const app = window.__veloxApp;
        const st = app.getState();
        if (!st.activeCell || st.activeCell.r !== 49999 || st.activeCell.c !== 4) return null;
        if (!app.store.isRowLoaded(49999)) return null;
        const val = app.store.getCell(49999, 4);
        if (val === '⋯') return null;
        return { activeCell: st.activeCell, orderId: app.store.getCell(49999, 0), product: val, startRow: st.startRow };
      })()`,
      10000,
      40,
      'Jump to E50000 & lazy Blob slice load',
    ).then((info) => {
      assert.equal(info.orderId, '150000', `Expected OrderID 150000 at row 50000, got ${info.orderId}`);
      logStep('Jump E50000', `OrderID=${info.orderId}, Product=${JSON.stringify(info.product)}, startRow=${info.startRow}`);
    });
    await sleep(100);
    await cdp.screenshot(SCREENSHOTS.row50k);

    // Jump to A99990 via #name-box-input
    await cdp.eval(`(() => {
      const nb = document.getElementById('name-box-input');
      nb.focus();
      nb.value = 'A99990';
      nb.dispatchEvent(new Event('input', { bubbles: true }));
      nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    const jump99 = await waitForPageCondition(
      cdp,
      `(() => {
        const app = window.__veloxApp;
        const st = app.getState();
        if (!st.activeCell || st.activeCell.r !== 99989 || st.activeCell.c !== 0) return null;
        if (!app.store.isRowLoaded(99989)) return null;
        const val = app.store.getCell(99989, 0);
        if (val === '⋯') return null;
        return { activeCell: st.activeCell, orderId: val, revenue: app.store.getCell(99989, 8) };
      })()`,
      10000,
      40,
      'Jump to A99990 & lazy Blob slice load',
    );
    assert.equal(jump99.orderId, '199990', `Expected OrderID 199990 at row 99990, got ${jump99.orderId}`);

    const statsAfterJump = await cdp.eval('window.__veloxApp.store.getRuntimeStats()');
    assert.ok(
      statsAfterJump.residentBytes < 0.20 * statsAfterJump.totalBytes,
      `Post-jump residentBytes (${statsAfterJump.residentBytes}) >= 20% of totalBytes (${statsAfterJump.totalBytes})`,
    );
    assert.ok(statsAfterJump.lazySavingsPct > 80, `Post-jump lazySavingsPct (${statsAfterJump.lazySavingsPct}) <= 80`);
    logStep(
      'Lazy Loading (Blob.slice)',
      `OrderID@99990=${jump99.orderId}, resident=${(statsAfterJump.residentBytes / 1048576).toFixed(2)} MB / ${(statsAfterJump.totalBytes / 1048576).toFixed(2)} MB (${statsAfterJump.lazySavingsPct.toFixed(2)}% lazy)`,
    );

    // Test 5: Multicore Sort on 100,000 rows
    const sort1Res = await cdp.eval(`window.__veloxApp.store.applySort([{ col: 8, dir: 'desc' }])`, { timeoutMs: 15000 });
    assert.ok(sort1Res.rowCount >= totalRows, `Expected sort1Res.rowCount >= ${totalRows}, got ${sort1Res.rowCount}`);
    const sort1SampleIdx = [0, 100, 1000, 25000, 50000, 75000, 99000, 99999];
    await ensureRowsLoaded(cdp, sort1SampleIdx);
    const sort1Vals = await cdp.eval(`(() => {
      const s = window.__veloxApp.store;
      return ${JSON.stringify(sort1SampleIdx)}.map((r) => ({ r, v: s.getCell(r, 8) }));
    })()`);
    let seenBlank = false;
    let prevNum = Infinity;
    for (const item of sort1Vals) {
      if (item.v === '') {
        seenBlank = true;
      } else {
        assert.equal(seenBlank, false, `Non-blank value ${item.v} found after blank at row ${item.r}`);
        const num = Number(item.v);
        assert.ok(Number.isFinite(num), `Invalid numeric Revenue at row ${item.r}: ${item.v}`);
        assert.ok(num <= prevNum + 1e-9, `Sort desc violated at row ${item.r}: ${num} > ${prevNum}`);
        prevNum = num;
      }
    }
    logStep('Sort 1-Col (Revenue desc)', `${sort1Res.sortMs.toFixed(1)} ms, sampled=${sort1Vals.map((x) => `${x.r}:${x.v}`).join(', ')}`);

    // 2-column custom sort: Region asc, Revenue desc
    const sort2Res = await cdp.eval(`window.__veloxApp.store.applySort([{ col: 2, dir: 'asc' }, { col: 8, dir: 'desc' }])`, { timeoutMs: 15000 });
    assert.ok(sort2Res.rowCount >= totalRows, `Expected sort2Res.rowCount >= ${totalRows}, got ${sort2Res.rowCount}`);
    const sort2SampleIdx = [0, 100, 1000, 25000, 25001, 50000, 50001, 75000, 75001, 99000, 99999];
    await ensureRowsLoaded(cdp, sort2SampleIdx);
    const sort2Vals = await cdp.eval(`(() => {
      const s = window.__veloxApp.store;
      return ${JSON.stringify(sort2SampleIdx)}.map((r) => ({ r, region: s.getCell(r, 2), rev: s.getCell(r, 8) }));
    })()`);
    for (let i = 1; i < sort2Vals.length; i++) {
      const a = sort2Vals[i - 1];
      const b = sort2Vals[i];
      if (a.region === b.region) {
        if (a.rev === '') {
          assert.equal(b.rev, '', `Non-blank Revenue after blank inside ${a.region}`);
        } else if (b.rev !== '') {
          assert.ok(Number(b.rev) <= Number(a.rev) + 1e-9, `Secondary Revenue desc violated at row ${b.r}`);
        }
      } else {
        assert.ok(a.region.localeCompare(b.region) <= 0, `Primary Region asc violated: ${a.region} > ${b.region}`);
      }
    }
    logStep('Sort 2-Col (Region asc, Revenue desc)', `${sort2Res.sortMs.toFixed(1)} ms, first=${sort2Vals[0].region}/${sort2Vals[0].rev}, last=${sort2Vals.at(-1).region}/${sort2Vals.at(-1).rev}`);

    await cdp.eval(`window.__veloxApp.store.applySort([])`, { timeoutMs: 15000 });

    // Test 6: Multicore AutoFilter, Facets & Global Search
    const facetsRes = await cdp.eval(`window.__veloxApp.store.getColumnFacets(2, { limit: 50 })`, { timeoutMs: 15000 });
    const facetSum = facetsRes.values.reduce((acc, item) => acc + item.count, 0) + facetsRes.blanksCount;
    assert.equal(facetSum, totalRows, `Facets count sum (${facetSum}) !== ${totalRows}`);
    assert.ok(facetsRes.values.length >= 4, `Expected >=4 regions, got ${facetsRes.values.length}`);
    logStep('Column Facets (Region)', `${facetsRes.scanMs.toFixed(1)} ms, sum=${facetSum}, values=${facetsRes.values.map((v) => `${v.value}:${v.count}`).join(', ')}, blanks=${facetsRes.blanksCount}`);

    const filterRes = await cdp.eval(`window.__veloxApp.store.applyFilters({
      2: { allowedValues: ['Asia-Pacific'], includeBlanks: false },
      8: { condition: { op: 'gt', value: '1000' } },
    }, '')`, { timeoutMs: 15000 });
    assert.ok(filterRes.matchedRows > 0 && filterRes.matchedRows < totalRows, `Unexpected matchedRows: ${filterRes.matchedRows}`);
    // Wait for throttled status bar DOM update (~220ms)
    await sleep(300);
    const statusText = await cdp.eval(`document.getElementById('status-row-count').textContent`);
    const expectedFormatted = filterRes.matchedRows.toLocaleString('en-US');
    assert.ok(statusText.includes(expectedFormatted), `Status bar "${statusText}" missing exact count "${expectedFormatted}"`);

    const fSamples = [0, Math.floor(filterRes.matchedRows / 4), Math.floor(filterRes.matchedRows / 2), filterRes.matchedRows - 1];
    await ensureRowsLoaded(cdp, fSamples);
    const fRows = await cdp.eval(`(() => {
      const s = window.__veloxApp.store;
      return ${JSON.stringify(fSamples)}.map((r) => ({ r, region: s.getCell(r, 2), rev: s.getCell(r, 8) }));
    })()`);
    for (const row of fRows) {
      assert.equal(row.region, 'Asia-Pacific', `Filtered row ${row.r} Region=${row.region} !== Asia-Pacific`);
      assert.ok(Number(row.rev) > 1000, `Filtered row ${row.r} Revenue=${row.rev} <= 1000`);
    }
    logStep('Filter (Region=Asia-Pacific & Rev>1000)', `${filterRes.filterMs.toFixed(1)} ms, matched=${expectedFormatted}, status="${statusText.trim()}"`);

    // Global search
    const searchRes = await cdp.eval(`window.__veloxApp.store.setGlobalSearch('Display Hub 4K')`, { timeoutMs: 15000 });
    assert.ok(searchRes.matchedRows > 0 && searchRes.matchedRows < filterRes.matchedRows, `Global search matchedRows=${searchRes.matchedRows} should shrink below ${filterRes.matchedRows}`);
    await ensureRowsLoaded(cdp, [0, Math.min(searchRes.matchedRows - 1, 100)]);
    const searchRow0 = await cdp.eval(`(() => {
      const s = window.__veloxApp.store;
      return Array.from({ length: s.getColCount() }, (_, c) => s.getCell(0, c)).join('|');
    })()`);
    assert.ok(searchRow0.toLowerCase().includes('display hub 4k'), `Search row 0 did not match query: ${searchRow0}`);
    logStep('Global Search ("Display Hub 4K")', `${searchRes.filterMs.toFixed(1)} ms, matched=${searchRes.matchedRows}`);

    // Clear all filters
    await cdp.eval(`window.__veloxApp.store.clearAllFilters()`, { timeoutMs: 15000 });
    await sleep(300);
    const restoredDataCount = await cdp.eval(`window.__veloxApp.store.getDataRowCount()`);
    const restoredCount = await cdp.eval(`window.__veloxApp.store.getRowCount()`);
    const restoredStatus = await cdp.eval(`document.getElementById('status-row-count').textContent`);
    assert.equal(restoredDataCount, totalRows, `clearAllFilters restored ${restoredDataCount} data rows instead of ${totalRows}`);
    assert.ok(restoredCount >= totalRows, `clearAllFilters view rows (${restoredCount}) < ${totalRows}`);
    logStep('Clear Filters', `restored=${restoredCount}, status="${restoredStatus.trim()}"`);

    // Test 9 (run while the 100K standalone dataset is active for realistic screenshots!): UI Popovers & Theme
    await cdp.eval(`window.__veloxApp.jumpToCell(0, 0)`);
    await sleep(150);

    // Custom Sort modal via clicking #btn-custom-sort
    await cdp.eval(`document.getElementById('btn-custom-sort').click()`);
    await sleep(150);
    const sortModalVisible = await cdp.eval(`!document.getElementById('custom-sort-modal').hidden`);
    assert.equal(sortModalVisible, true, '#custom-sort-modal did not open');
    await cdp.screenshot(SCREENSHOTS.sortModal);
    await cdp.pressKey('Escape', 'Escape', 27);
    await sleep(100);
    const sortModalClosed = await cdp.eval(`document.getElementById('custom-sort-modal').hidden`);
    assert.equal(sortModalClosed, true, '#custom-sort-modal did not dismiss on Escape');

    // AutoFilter popover via real canvas click on column C (Region) filter button
    const afClickCoords = await cdp.eval(`(() => {
      const app = window.__veloxApp;
      const st = app.getState();
      const rect = document.getElementById('grid-canvas').getBoundingClientRect();
      let colX = st.rowHeaderWidth - st.scrollX;
      for (let c = 0; c < 2; c++) colX += st.colWidths[c];
      const filterCenterX = rect.left + colX + 70;
      const filterCenterY = rect.top + 30;
      return { x: filterCenterX, y: filterCenterY };
    })()`);
    await cdp.clickAt(afClickCoords.x, afClickCoords.y);
    const afState = await waitForPageCondition(
      cdp,
      `(() => {
        const pop = document.getElementById('autofilter-popover');
        if (pop.hidden) return null;
        const boxes = pop.querySelectorAll('input[type="checkbox"]');
        if (boxes.length < 4) return null;
        return { open: true, checkboxes: boxes.length, textLen: pop.textContent.length };
      })()`,
      15000,
      100,
      'AutoFilter popover facets loaded',
    );
    await sleep(150);
    await cdp.screenshot(SCREENSHOTS.autofilter);
    await cdp.pressKey('Escape', 'Escape', 27);
    await sleep(100);
    const afClosed = await cdp.eval(`document.getElementById('autofilter-popover').hidden`);
    assert.equal(afClosed, true, '#autofilter-popover did not dismiss on Escape');

    // Theme toggle to dark & back
    await cdp.eval(`document.getElementById('btn-theme-toggle').click()`);
    await sleep(250);
    const darkState = await cdp.eval(`(() => {
      const theme = document.documentElement.getAttribute('data-theme');
      const canvas = document.getElementById('grid-canvas');
      const rect = canvas.getBoundingClientRect();
      const app = window.__veloxApp;
      const st = app.getState();
      app.renderer.render({
        viewportWidth: rect.width,
        viewportHeight: rect.height,
        headerHeight: st.headerHeight,
        rowHeaderWidth: st.rowHeaderWidth,
        rowHeight: st.rowHeight,
        scrollX: st.scrollX,
        startRow: st.startRow,
        subRowOffsetPx: 0,
        visibleRowCount: Math.ceil((rect.height - st.headerHeight) / st.rowHeight) + 1,
        totalRows: app.store.getRowCount(),
        colWidths: st.colWidths,
        headers: app.store.getHeaders(),
        columnTypes: app.store.getColumnTypes(),
        sortSpecs: app.store.getSortSpecs(),
        filteredCols: new Set(),
        hoverCol: -1,
        hoverFilterCol: -1,
        hoverRow: -1,
        activeCell: st.activeCell,
        selection: st.selection,
        fillPreviewRange: null,
        zebraStripes: true,
        searchQuery: '',
        getCellDisplay: (r, c) => app.store.getCell(r, c),
        isRowLoaded: (r) => app.store.isRowLoaded(r),
        numberFormat: 'raw',
      });
      const probe = document.createElement('canvas');
      probe.width = Math.max(1, Math.floor(rect.width));
      probe.height = Math.max(1, Math.floor(rect.height));
      const ctx = probe.getContext('2d');
      ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
      const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
      let lumaSum = 0, count = 0;
      for (let y = st.headerHeight + 40; y < probe.height - 20; y += 20) {
        for (let x = st.rowHeaderWidth + 20; x < probe.width - 20; x += 40) {
          const i = (y * probe.width + x) * 4;
          lumaSum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          count++;
        }
      }
      return { theme, avgGridLuma: count ? lumaSum / count : 0 };
    })()`);
    assert.equal(darkState.theme, 'dark', `Expected dark theme, got ${darkState.theme}`);
    assert.ok(darkState.avgGridLuma < 80 && darkState.avgGridLuma < pixelCheck.avgGridLuma - 100, `Dark theme canvas luma (${darkState.avgGridLuma.toFixed(1)}) did not darken from light (${pixelCheck.avgGridLuma.toFixed(1)})`);
    await cdp.screenshot(SCREENSHOTS.dark);
    await cdp.eval(`document.getElementById('btn-theme-toggle').click()`);
    await sleep(150);
    const lightAgain = await cdp.eval(`document.documentElement.getAttribute('data-theme')`);
    assert.equal(lightAgain, 'light', 'Failed to toggle back to light theme');
    logStep('UI Popovers & Theme', `sortModal=OK, autofilterCheckboxes=${afState.checkboxes}, lightLuma=${pixelCheck.avgGridLuma.toFixed(1)}, darkLuma=${darkState.avgGridLuma.toFixed(1)}`);

    // Responsive 1280x712 ribbon check (zero horizontal overflow & no clipping)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 712,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const layout1280 = await cdp.eval(`(() => {
      const tb = document.querySelector('.ribbon, .ribbon-toolbar, header');
      const sb = document.querySelector('.status-bar, footer');
      const vizBtn = document.getElementById('btn-viz-menu') || tb?.lastElementChild;
      const themeBtn = document.getElementById('btn-theme-toggle');
      const gpuBadge = document.getElementById('status-gpu-badge');
      const brand = document.querySelector('.brand') || tb?.firstElementChild;
      const vizRect = vizBtn ? vizBtn.getBoundingClientRect() : null;
      const themeRect = themeBtn ? themeBtn.getBoundingClientRect() : null;
      const gpuRect = gpuBadge ? gpuBadge.getBoundingClientRect() : null;
      const brandRect = brand ? brand.getBoundingClientRect() : null;
      return {
        docScrollW: document.documentElement.scrollWidth,
        docClientW: document.documentElement.clientWidth,
        tbScrollW: tb ? tb.scrollWidth : 0,
        tbClientW: tb ? tb.clientWidth : 0,
        sbScrollW: sb ? sb.scrollWidth : 0,
        sbClientW: sb ? sb.clientWidth : 0,
        brandLeft: brandRect ? brandRect.left : 0,
        vizRight: vizRect ? vizRect.right : 0,
        themeLeft: themeRect ? themeRect.left : 0,
        themeRight: themeRect ? themeRect.right : 0,
        gpuRight: gpuRect ? gpuRect.right : 0,
        statusControlsInBar: Boolean(
          sb &&
          sb.contains(themeBtn) &&
          sb.contains(document.getElementById('btn-capture-sel')) &&
          sb.contains(document.getElementById('btn-toggle-zebra')) &&
          sb.contains(document.getElementById('btn-toggle-mono')) &&
          sb.contains(document.getElementById('btn-gen-100k'))
        ),
      };
    })()`);
    assert.ok(layout1280.tbScrollW <= layout1280.tbClientW, `1280px ribbon overflow: scrollWidth=${layout1280.tbScrollW} > clientWidth=${layout1280.tbClientW}`);
    assert.ok(layout1280.sbScrollW <= layout1280.sbClientW, `1280px status-bar overflow: scrollWidth=${layout1280.sbScrollW} > clientWidth=${layout1280.sbClientW}`);
    assert.ok(layout1280.docScrollW <= layout1280.docClientW, `1280px document overflow: scrollWidth=${layout1280.docScrollW} > clientWidth=${layout1280.docClientW}`);
    assert.ok(layout1280.brandLeft >= 0 && layout1280.vizRight <= 1280, `1280px ribbon clipped: brandLeft=${layout1280.brandLeft}, vizRight=${layout1280.vizRight}`);
    assert.ok(layout1280.themeRight <= 1280 && layout1280.gpuRight <= 1280, `1280px status-bar clipped: themeRight=${layout1280.themeRight}, gpuRight=${layout1280.gpuRight}`);
    assert.strictEqual(layout1280.statusControlsInBar, true, 'Expected status controls (#btn-theme-toggle, #btn-capture-sel, #btn-toggle-zebra, #btn-toggle-mono, #btn-gen-100k) to be inside .status-bar');
    await cdp.screenshot(SCREENSHOTS.viewport1280);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(100);
    logStep('1280x712 Toolbar Layout', `tb=${layout1280.tbScrollW}/${layout1280.tbClientW}, sb=${layout1280.sbScrollW}/${layout1280.sbClientW}, brandLeft=${layout1280.brandLeft.toFixed(1)}, vizRight=${layout1280.vizRight.toFixed(1)}, theme=${layout1280.themeLeft.toFixed(1)}..${layout1280.themeRight.toFixed(1)}, gpuRight=${layout1280.gpuRight.toFixed(1)}, statusControlsInBar=${layout1280.statusControlsInBar}`);

    // Test 7: Editing, Safe Formula Math, Undo/Redo & Streaming CSV Export
    await ensureRowsLoaded(cdp, [0, 1, 2, 3, 4]);
    const editCheck = await cdp.eval(`(async () => {
      const s = window.__veloxApp.store;
      const origProd = s.getCell(0, 4);
      const origRev = s.getCell(0, 8);
      const fVals = [0, 1, 2, 3, 4].map((r) => Number(s.getCell(r, 5)));
      const expectedSum = fVals.reduce((a, b) => a + b, 0);

      s.setCell(0, 4, 'VeloxTestWidget');
      const prodAfter = s.getCell(0, 4);

      s.setCell(0, 8, '=SUM(F1:F5)');
      const rawFormula = s.getRawCell(0, 8);
      const evalFormula = s.getCell(0, 8);

      // Circular reference safety test on numeric column (Revenue col 8, row 1 -> I2)
      s.setCell(1, 8, '=I2');
      const cycleVal = s.getCell(1, 8);
      const uCycle = s.undo();

      // Plain-text [T] column (Status col 9) must NOT evaluate '=' or '=J1'
      s.setCell(0, 9, '=');
      const plainBareEq = s.getCell(0, 9);
      s.setCell(0, 9, '=J1');
      const plainFormulaText = s.getCell(0, 9);
      s.undo();
      s.undo();

      const u1 = s.undo();
      const revAfterUndo = s.getCell(0, 8);
      const u2 = s.undo();
      const prodAfterUndo = s.getCell(0, 4);

      const r1 = s.redo();
      const prodAfterRedo = s.getCell(0, 4);
      const r2 = s.redo();
      const revAfterRedo = s.getCell(0, 8);

      // Undo back to clean state
      s.undo();
      s.undo();

      return {
        origProd, origRev, expectedSum,
        prodAfter, rawFormula, evalFormula,
        cycleVal, uCycle, plainBareEq, plainFormulaText,
        u1, revAfterUndo, u2, prodAfterUndo,
        r1, prodAfterRedo, r2, revAfterRedo,
      };
    })()`);
    assert.equal(editCheck.prodAfter, 'VeloxTestWidget');
    assert.equal(editCheck.rawFormula, '=SUM(F1:F5)');
    assert.ok(Math.abs(Number(editCheck.evalFormula) - editCheck.expectedSum) < 1e-4, `Formula =SUM(F1:F5) got ${editCheck.evalFormula}, expected ${editCheck.expectedSum}`);
    assert.ok(editCheck.cycleVal.toUpperCase().includes('CYCLE') || editCheck.cycleVal.startsWith('#'), `Expected cycle error guard, got ${editCheck.cycleVal}`);
    assert.equal(editCheck.plainBareEq, '=');
    assert.equal(editCheck.plainFormulaText, '=J1');
    assert.equal(editCheck.u1, true);
    assert.equal(editCheck.u2, true);
    assert.equal(editCheck.revAfterUndo, editCheck.origRev);
    assert.equal(editCheck.prodAfterUndo, editCheck.origProd);
    assert.equal(editCheck.r1, true);
    assert.equal(editCheck.r2, true);
    assert.equal(editCheck.prodAfterRedo, 'VeloxTestWidget');
    assert.ok(Math.abs(Number(editCheck.revAfterRedo) - editCheck.expectedSum) < 1e-4);

    // Filtered CSV export check (RFC 4180 quotes on OrderID 100003: "Monitor 27"", 4K")
    const exportFiltered = await cdp.eval(`(async () => {
      const s = window.__veloxApp.store;
      s.setCell(2, 4, 'Monitor 27", 4K');
      await s.setGlobalSearch('100003');
      const exp = await s.exportCsv({ filteredOnly: true });
      const text = await exp.blob.text();
      await s.clearAllFilters();
      s.undo();
      return { rowsExported: exp.rowsExported, exportMs: exp.exportMs, size: exp.blob.size, text };
    })()`, { timeoutMs: 60000 });
    assert.ok(exportFiltered.rowsExported >= 1, 'Filtered CSV export returned 0 rows');
    assert.ok(exportFiltered.text.startsWith('OrderID,Timestamp,Region,Category,Product,UnitPrice,Quantity,DiscountPct,Revenue,Status'), 'Bad CSV header');
    assert.ok(exportFiltered.text.includes('"Monitor 27"", 4K"'), `RFC 4180 escaped quote missing in export: ${exportFiltered.text}`);

    // Full CSV export check
    const exportFull = await cdp.eval(`(async () => {
      const s = window.__veloxApp.store;
      const exp = await s.exportCsv({ filteredOnly: false });
      const head = await exp.blob.slice(0, 200).text();
      const tail = await exp.blob.slice(Math.max(0, exp.blob.size - 200)).text();
      return { rowsExported: exp.rowsExported, exportMs: exp.exportMs, size: exp.blob.size, head, tail };
    })()`, { timeoutMs: 15000 });
    assert.equal(exportFull.rowsExported, totalRows, `Full export rowsExported=${exportFull.rowsExported}`);
    assert.ok(exportFull.head.startsWith('OrderID,Timestamp,'), 'Full export header invalid');
    assert.ok(exportFull.size > 5_000_000, `Full export size too small: ${exportFull.size}`);
    logStep(
      'Edit/Formula/Undo/Export',
      `=SUM(F1:F5)=${editCheck.evalFormula}, cycle=${editCheck.cycleVal}, filteredExport=${exportFiltered.rowsExported} rows (${exportFiltered.exportMs.toFixed(1)} ms), fullExport=${totalRows} rows ${(exportFull.size / 1048576).toFixed(1)} MB (${exportFull.exportMs.toFixed(1)} ms)`,
    );

    // Test 8: Pure Client-Side Synthetic Lazy Blob Mode (200,000 rows, ZERO external requests)
    const synthTargetRows = 200_000;
    const synthRes = await cdp.eval(`window.__veloxApp.store.generateSyntheticDataset(${synthTargetRows})`, { timeoutMs: 15000 });
    assert.equal(synthRes.rowCount, synthTargetRows, `Synthetic rowCount=${synthRes.rowCount}`);
    const synthAfterIdx = await waitForPageCondition(
      cdp,
      `(() => {
        const stats = window.__veloxApp.store.getRuntimeStats();
        if (stats.isIndexing) return null;
        return { rows: window.__veloxApp.store.getTotalPhysicalRows(), stats };
      })()`,
      15000,
      50,
      'Synthetic 200K indexing',
    );
    assert.equal(synthAfterIdx.rows, synthTargetRows);
    assert.ok(synthAfterIdx.stats.lazySavingsPct > 80, `Synthetic lazySavingsPct=${synthAfterIdx.stats.lazySavingsPct}`);
    const synthSort = await cdp.eval(`window.__veloxApp.store.applySort([{ col: 8, dir: 'desc' }])`, { timeoutMs: 15000 });
    assert.ok(synthSort.rowCount >= synthTargetRows, `Expected synthSort.rowCount >= ${synthTargetRows}, got ${synthSort.rowCount}`);
    await ensureRowsLoaded(cdp, [0, 100000, synthTargetRows - 1]);
    const synthSortedCheck = await cdp.eval(`(() => {
      const s = window.__veloxApp.store;
      return [0, 100000, ${synthTargetRows - 1}].map((r) => s.getCell(r, 8));
    })()`);
    assert.ok(Number(synthSortedCheck[0]) >= Number(synthSortedCheck[1]), `Synthetic sort violated: ${synthSortedCheck}`);
    logStep(
      'Synthetic 200K Blob Mode',
      `genMs=${synthRes.generateMs.toFixed(1)} ms, sortMs=${synthSort.sortMs.toFixed(1)} ms, lazySavings=${synthAfterIdx.stats.lazySavingsPct.toFixed(2)}%`,
    );

    // Test 1: Zero runtime exceptions, zero console errors, zero external network requests
    assert.equal(externalRequests.length, 0, `External network requests detected: ${externalRequests.join(', ')}`);
    assert.equal(exceptions.length, 0, `Uncaught exceptions: ${exceptions.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`);
    assert.equal(logErrors.length, 0, `Browser log errors: ${logErrors.join(' | ')}`);
    logStep('Zero Errors & Air-Gap', `exceptions=0, consoleErrors=0, logErrors=0, externalRequests=0 (warnings=${consoleWarnings.length})`);

    const metrics = {
      url: BASE_URL,
      firstPaintMs,
      indexMs,
      residentBytes: statsAfterJump.residentBytes,
      totalBytes: statsAfterJump.totalBytes,
      lazySavingsPct: Number(statsAfterJump.lazySavingsPct.toFixed(2)),
      sort1ColMs: Number(sort1Res.sortMs.toFixed(1)),
      sort2ColMs: Number(sort2Res.sortMs.toFixed(1)),
      filterMs: Number(filterRes.filterMs.toFixed(1)),
      filterMatchedRows: filterRes.matchedRows,
      facetsMs: Number(facetsRes.scanMs.toFixed(1)),
      searchMs: Number(searchRes.filterMs.toFixed(1)),
      exportFullMs: Number(exportFull.exportMs.toFixed(1)),
      synthGenMs: Number(synthRes.generateMs.toFixed(1)),
      synthSortMs: Number(synthSort.sortMs.toFixed(1)),
      gpuBackend: gpuStats.backend,
      fps: Number((gpuStats.fps || 0).toFixed(1)),
      drawCalls: gpuStats.drawCalls,
      rectInstances: gpuStats.rectInstances,
      glyphInstances: gpuStats.glyphInstances,
      atlasGlyphCount: gpuStats.atlasGlyphCount,
      standalone: airGapMeta.standalone,
      workerCount: afterIndex.stats.workerCount,
      externalRequests: externalRequests.length,
      screenshots: SCREENSHOTS,
      warnings: consoleWarnings,
    };
    console.log('\n=== TURNIXVELOXFIELD BENCHMARK SUMMARY ===');
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    clearTimeout(watchdog);
    if (cdp) cdp.close();
    killChromeGroup('SIGTERM');
    await sleep(250);
    killChromeGroup('SIGKILL');
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });
    if (exceptions.length || consoleErrors.length || logErrors.length) {
      console.error('\n--- CAPTURED ERRORS ---');
      if (exceptions.length) console.error('Exceptions:', exceptions);
      if (consoleErrors.length) console.error('Console errors:', consoleErrors);
      if (logErrors.length) console.error('Log errors:', logErrors);
    }
  }

  if (!process.argv.includes('--e2e-only') && process.env.SKIP_REGRESSIONS !== '1') {
    const regScript = fileURLToPath(new URL('./verify-regressions.mjs', import.meta.url));
    console.log('\n=== RUNNING REGRESSION SUITE (verify-regressions.mjs) ===');
    const regEnv = { ...process.env };
    if (process.env.VELOX_URL) regEnv.VELOX_URL = process.env.VELOX_URL;
    if (process.env.CHROME_BIN) regEnv.CHROME_BIN = process.env.CHROME_BIN;
    if (process.env.CDP_PORT) regEnv.CDP_PORT = String(CDP_PORT);
    const res = spawnSync(process.execPath, [regScript], {
      stdio: 'inherit',
      env: regEnv,
    });
    if (res.error) throw res.error;
    if (typeof res.status === 'number' && res.status !== 0) {
      process.exit(res.status);
    }
    if (res.signal) {
      throw new Error(`verify-regressions.mjs terminated by signal ${res.signal}`);
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL]', err.stack || err.message || err);
  process.exit(1);
});
