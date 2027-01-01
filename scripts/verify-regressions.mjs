#!/usr/bin/env node
/**
 * TurnixVeloxField zero-dependency regression verification suite.
 * Covers CSV parsing & exact math, formula engine, lazy store & worker parity,
 * IO save/load & encoding, GPU compute/renderer/glyph-atlas, standalone build
 * air-gap checks, and headless Chrome CDP App UI / clipboard / AutoFilter /
 * History / Safe Always-Save-As behavior.
 *
 * CLI flags:
 *   --unit-only        Run Node unit/store/IO/renderer/atlas/build checks only (no Chrome)
 *   --bundle <path>    Override target standalone HTML bundle path (never overwritten)
 *
 * Environment variables:
 *   VELOX_URL          Target bundle file:// or http:// URL (default: ../TurnixVeloxField.html)
 *   CHROME_BIN         Path to Chrome/Chromium binary (auto-detected if unset)
 *   CDP_PORT           Base CDP port for sequential headless Chrome runs (default: 9230)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UNIT_ONLY = process.argv.includes('--unit-only');
const BASE_CDP_PORT = Number(process.env.CDP_PORT || 9230);

function resolveBundleUrl() {
  const idx = process.argv.indexOf('--bundle');
  if (idx !== -1 && process.argv[idx + 1]) {
    const raw = process.argv[idx + 1];
    if (/^(?:file|https?):\/\//i.test(raw)) return raw;
    return pathToFileURL(path.resolve(raw)).href;
  }
  if (process.env.VELOX_URL) return process.env.VELOX_URL;
  return new URL('../TurnixVeloxField.html', import.meta.url).href;
}

function detectChromeBin() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const candidates = [
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`No Chrome/Chromium binary found (checked ${candidates.join(', ')})`);
}

const P = await import(pathToFileURL(path.join(ROOT, 'web/js/csv-slice-parser.js')).href);
const { LazyCsvStore } = await import(pathToFileURL(path.join(ROOT, 'web/js/lazy-store.js')).href);
const { GpuGridRenderer } = await import(pathToFileURL(path.join(ROOT, 'web/js/gpu-renderer.js')).href);

const enc = new TextEncoder();
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}: ${err && err.stack ? err.stack : err}`);
  }
}

const WORKER_SHIM_BOOTSTRAP = `
import { parentPort, workerData } from 'node:worker_threads';
globalThis.self = {
  onmessage: null,
  postMessage(msg, transfer) {
    parentPort.postMessage(msg, transfer || []);
  }
};
await import(workerData.url);
parentPort.on('message', (data) => {
  if (typeof globalThis.self.onmessage === 'function') {
    globalThis.self.onmessage({ data });
  }
});
`;

async function withWorkerShim(fn) {
  const prevWorker = globalThis.Worker;
  globalThis.Worker = class ShimWorker {
    constructor(url) {
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this._nw = new NodeWorker(WORKER_SHIM_BOOTSTRAP, {
        eval: true,
        workerData: { url: String(url) },
      });
      this._nw.on('message', (data) => {
        if (typeof this.onmessage === 'function') this.onmessage({ data });
      });
      this._nw.on('error', (err) => {
        if (typeof this.onerror === 'function') this.onerror(err);
      });
      this._nw.on('messageerror', (err) => {
        if (typeof this.onmessageerror === 'function') this.onmessageerror(err);
      });
    }
    postMessage(data, transfer) {
      this._nw.postMessage(data, transfer || []);
    }
    terminate() {
      return this._nw.terminate();
    }
  };
  try {
    return await fn();
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = prevWorker;
  }
}

function makeMockDisk(name, initialBytes, failAtOffset = -1) {
  let disk = initialBytes;
  let ver = 1;
  const mkFile = (bytes, v) => {
    const b = new Blob([bytes]);
    return {
      size: bytes.length,
      name,
      type: 'text/plain',
      lastModified: 1700000000000 + v,
      slice(s, e) {
        const sl = b.slice(s, e);
        return {
          size: sl.size,
          async arrayBuffer() {
            if ((failAtOffset >= 0 && s >= failAtOffset) || v !== ver) {
              const err = new Error('NotReadableError');
              err.name = 'NotReadableError';
              throw err;
            }
            return sl.arrayBuffer();
          },
        };
      },
      async arrayBuffer() {
        if (v !== ver) {
          const err = new Error('NotReadableError');
          err.name = 'NotReadableError';
          throw err;
        }
        return b.arrayBuffer();
      },
    };
  };
  return {
    handle: { kind: 'file', name, async getFile() { return mkFile(disk, ver); } },
    overwrite(nextBytes) { disk = nextBytes; ver++; },
  };
}

async function openCsvStore(s, csv, name = 't.csv', opts = { hasHeader: true }) {
  await s.openFile(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name, opts);
  await s._indexingPromise;
}

async function withCdpPage(url, cdpPort, uddDir, extraFlags, fn) {
  const chromeBin = detectChromeBin();
  fs.mkdirSync(uddDir, { recursive: true });
  const proc = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--user-data-dir=${uddDir}`,
    `--remote-debugging-port=${cdpPort}`,
    '--window-size=1280,800',
    '--no-first-run',
    ...extraFlags,
    'about:blank',
  ], { detached: true, stdio: 'ignore' });
  const exitPromise = new Promise((resolve) => proc.once('exit', resolve));
  const killGroup = (sig) => {
    try { process.kill(-proc.pid, sig); } catch {}
    try { proc.kill(sig); } catch {}
  };
  try {
    let version = null;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) { version = await r.json(); break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(version, `Chrome failed to start on CDP port ${cdpPort}`);
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page') || targets[0];
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result);
      }
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const mid = id++;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
    const evalJs = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      return r.result?.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url });
    try {
      await fn({ send, evalJs });
    } finally {
      ws.close();
    }
  } finally {
    killGroup('SIGTERM');
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 400))]);
    killGroup('SIGKILL');
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 400))]);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvf-reg-'));

try {
  // =========================================================================
  // 1. CSV Parser & Exact Math
  // =========================================================================

  await test('CSV Parser: extractFieldSpan/scanRecordFieldSpans/decodeField trailing-char parity', () => {
    const starts = new Int32Array(4);
    const ends = new Int32Array(4);
    const flags = new Uint8Array(4);
    for (const [line, expected0] of [
      ['"abc"def,ghi', 'abcdef'],
      ['"a" ,b', 'a '],
      ['"a"b""c,d', 'ab""c'],
      ['"a""b"c""d,e', 'a"bc""d'],
      ['""=A1,e', '=A1'],
      ['"valid",next', 'valid'],
      ['"unclosed""tail', 'unclosed"tail'],
    ]) {
      const b = enc.encode(line);
      const rec = P.parseRecord(b, 0, b.length, 44);
      assert.equal(rec.fields[0], expected0, `parseRecord(${line})`);
      const span = P.extractFieldSpan(b, 0, b.length, 44, 0);
      assert.equal(span.found, true);
      assert.equal(P.decodeField(b, span.start, span.end, span.isQuoted), expected0, `extractFieldSpan(${line})`);
      P.scanRecordFieldSpans(b, 0, b.length, 44, starts, ends, flags);
      assert.equal(P.decodeField(b, starts[0], ends[0], (flags[0] & 1) !== 0), expected0, `scanRecordFieldSpans(${line})`);
      assert.equal(P.equalsBytesCS(b, span.start, span.end, enc.encode(expected0), expected0, span.isQuoted), true);
    }
    const b = enc.encode('"abc"def,ghi');
    P.scanRecordFieldSpans(b, 0, b.length, 44, starts, ends, flags);
    assert.equal(P.containsBytesCI(b, starts[0], ends[0], enc.encode('def'), 'def', (flags[0] & 1) !== 0), true);
    assert.equal(P.parseRecord(enc.encode('"a\nb",c'), 0, 7, 44).fields[0], 'a b');
  });

  await test('CSV Parser: >8MB quoted truncation drops trailing chars & matches decodeField at exact boundary', () => {
    const M = P.MAX_CSV_FIELD_BYTES;
    const truncRaw = enc.encode('"' + '""'.repeat(M / 2 + 10) + '"TRAILING');
    const truncRec = P.parseRecord(truncRaw, 0, truncRaw.length, 44);
    assert.equal(truncRec.truncatedFields, 1);
    assert.equal(truncRec.fields[0].length, M / 2);
    assert.equal(truncRec.fields[0].endsWith('TRAILING'), false);

    for (const sample of [
      '"' + '""'.repeat(M / 2) + '"TAIL',
      '"' + 'a'.repeat(M - 2) + '""' + '"TAIL',
    ]) {
      const b = enc.encode(sample);
      const pr = P.parseRecord(b, 0, b.length, 44);
      const sp = P.extractFieldSpan(b, 0, b.length, 44, 0);
      const dv = P.decodeField(b, sp.start, sp.end, sp.isQuoted);
      assert.equal(dv, pr.fields[0]);
    }
  });

  await test('CSV Parser: containsBytesCS/equalsBytesCS match decodeField U+FFFD on invalid UTF-8', () => {
    const bad = new Uint8Array([0x80, 0x61, 0xff]);
    const decoded = P.decodeField(bad, 0, bad.length, false);
    assert.equal(decoded, '\ufffda\ufffd');
    assert.equal(P.equalsBytesCS(bad, 0, bad.length, enc.encode(decoded), decoded, false), true);
    assert.equal(P.containsBytesCS(bad, 0, bad.length, enc.encode('\ufffd'), '\ufffd', false), true);
    const ok = enc.encode('日本語テスト');
    assert.equal(P.equalsBytesCS(ok, 0, ok.length, ok, '日本語テスト', false), true);
    assert.equal(P.containsBytesCS(ok, 0, ok.length, enc.encode('語テ'), '語テ', false), true);
  });

  await test('CSV Parser: matchFilterCondition handles empty and doubled inline OR/AND terms', () => {
    assert.equal(P.matchFilterCondition('abc', { op: 'contains', value: 'foo OR ' }, 'string'), false);
    assert.equal(P.matchFilterCondition('xyz', { op: 'starts', value: 'foo OR ' }, 'string'), false);
    assert.equal(P.matchFilterCondition('xyz', { op: 'ends', value: 'foo OR ' }, 'string'), false);
    assert.equal(P.matchFilterCondition('', { op: 'eq', value: 'foo OR ' }, 'string'), false);
    assert.equal(P.matchFilterCondition('', { op: 'eq', value: ' OR foo' }, 'string'), false);
    assert.equal(P.matchFilterCondition('foo', { op: 'eq', value: 'foo OR ' }, 'string'), true);
    assert.equal(P.matchFilterCondition('foo', { op: 'contains', value: 'foo AND ' }, 'string'), true);
    assert.equal(P.matchFilterCondition('bar', { op: 'contains', value: 'foo AND ' }, 'string'), false);
    assert.equal(P.matchFilterCondition('abc', { op: 'contains', value: ' OR ' }, 'string'), true);
    assert.equal(P.matchFilterCondition('bar', { op: 'eq', value: 'foo OR OR bar' }, 'string'), true);
    assert.equal(P.matchFilterCondition('OR bar', { op: 'eq', value: 'foo OR OR bar' }, 'string'), false);
    assert.equal(P.matchFilterCondition('bar', { op: 'eq', value: 'foo OR  OR bar' }, 'string'), true);
    assert.equal(P.matchFilterCondition('foo', { op: 'contains', value: 'foo AND  AND o' }, 'string'), true);
    assert.equal(P.matchFilterCondition('OR', { op: 'eq', value: 'foo OR OR' }, 'string'), false);
    assert.equal(P.matchFilterCondition('AND', { op: 'eq', value: 'foo AND AND' }, 'string'), false);
    assert.equal(P.matchFilterCondition('OR', { op: 'eq', value: 'OR OR bar' }, 'string'), false);
    assert.equal(P.matchFilterCondition('bar', { op: 'eq', value: 'OR OR bar' }, 'string'), true);
  });

  await test('CSV Parser: applyTextCaseTransform handles NFD combining marks at camel boundaries', () => {
    const nfd = 'cafe\u0301Latte';
    assert.equal(P.applyTextCaseTransform(nfd, 'snake'), 'cafe\u0301_latte');
    assert.equal(P.applyTextCaseTransform(nfd, 'kebab'), 'cafe\u0301-latte');
    assert.equal(P.applyTextCaseTransform(nfd, 'camel'), 'cafe\u0301Latte');
    assert.equal(P.applyTextCaseTransform(nfd, 'title'), 'Cafe\u0301 Latte');
    assert.equal(P.applyTextCaseTransform('E\u0301A\u0301b', 'snake'), 'e\u0301_a\u0301b');
  });

  await test('CSV Parser: compareExactDecimalStrings handles sub-float64, extreme negative exponents, and sign-space-$', () => {
    assert.equal(P.compareExactDecimalStrings('1e-325', '0'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-325', '-1e-325'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-324', '2e-324'), -1);
    assert.equal(P.compareExactDecimalStrings('1e-324', '0'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-403', '0'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-403', '-1e-403'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-500', '0'), 1);
    assert.equal(P.compareExactDecimalStrings('1e-403', '1e-500'), 1);
    assert.equal(P.compareExactDecimalStrings('0', '-0'), 0);
    assert.equal(P.compareExactDecimalStrings('- $1,000.50', '-1000.5'), 0);
    assert.equal(P.compareExactDecimalStrings('$- 1,000.50', '-1000.5'), 0);
    assert.equal(P.parseSortableNumber('- $1,000.50'), -1000.5);
    assert.equal(P.parseSortableNumber('+ $1,000.50'), 1000.5);
    assert.equal(P.parseSortableNumber('$ - 100'), -100);
    assert.equal(P.parseSortableNumber('$ + 100'), 100);
    assert.equal(P.parseSortableNumber('$ - 1,000.50'), -1000.5);
    assert.equal(P.parseSortableNumber('$ - 0'), 0);
    assert.ok(P.compareSortValues('- $1,000.50', '100', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('100', '!abc', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('- $1,000.50', '!abc', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('$ - 100', '100', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('$ - 100', '!abc', 'number', 'asc') < 0);
    const big310Sort = '1' + '0'.repeat(309);
    const negBig310 = '-' + big310Sort;
    const zeroGiantExp = '0e+' + '9'.repeat(1001);
    assert.ok(P.compareSortValues(negBig310, '100', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('100', '#N/A', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues(negBig310, '#N/A', 'number', 'asc') < 0);
    assert.equal(P.compareSortValues(zeroGiantExp, big310Sort, 'number', 'asc'), -1);
    assert.equal(P.compareSortValues(big310Sort, zeroGiantExp, 'number', 'asc'), 1);
    assert.equal(P.compareSortValues(zeroGiantExp, big310Sort, 'number', 'desc'), 1);
    assert.equal(P.compareSortValues(big310Sort, zeroGiantExp, 'number', 'desc'), -1);
    assert.ok(P.compareSortValues(zeroGiantExp, '100', 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('100', big310Sort, 'number', 'asc') < 0);
    const tinyGiantExp = '1e-' + '9'.repeat(1001);
    const big310Dollar = '$' + big310Sort;
    assert.equal(Number.isNaN(P.parseNumericValue(tinyGiantExp)), true);
    assert.equal(Number.isNaN(P.parseSortableNumber(tinyGiantExp)), true);
    assert.equal(Number.isNaN(P.compareExactDecimalStrings(tinyGiantExp, '0')), true);
    assert.ok(P.compareSortValues('0', big310Dollar, 'number', 'asc') < 0);
    assert.ok(P.compareSortValues(big310Dollar, tinyGiantExp, 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('0', tinyGiantExp, 'number', 'asc') < 0);
    assert.ok(P.compareSortValues('1e-403', tinyGiantExp, 'number', 'asc') < 0);
    assert.equal(P.compareExactDecimalStrings('1e' + '0'.repeat(1050) + '5', '100000'), 0);
    assert.deepEqual(P.parseCellRef('A9007199254740992'), { row: 9007199254740991, col: 0 });
    assert.equal(P.parseCellRef('A9007199254740993'), null);
  });

  // =========================================================================
  // 2. Formula Engine
  // =========================================================================

  await test('Formula Engine: ROUND avoids EPSILON explosion and handles >300-digit rounding', () => {
    const empty = () => '';
    for (const [f, exp] of [
      ['=ROUND(0, 16)', '0'],
      ['=ROUND(-0, 16)', '0'],
      ['=ROUND(0, 100)', '0'],
      ['=ROUND(1e-20, 16)', '0'],
      ['=ROUND(-1e-20, 16)', '0'],
      ['=ROUND(0.00001, 16)', '0.00001'],
      ['=ROUND(1.005, 2)', '1.01'],
      ['=ROUND(2.5, 0)', '3'],
      ['=ROUND(-2.5, 0)', '-3'],
      ['=ROUND(1250, -2)', '1300'],
      ['=ROUND(1e-200, 16)', '0'],
    ]) {
      assert.equal(P.evaluateFormula(f, empty), exp, f);
    }
    const big310 = '1' + '0'.repeat(309);
    const getA1 = (r, c) => (r === 0 && c === 0 ? big310 : '');
    assert.equal(P.evaluateFormula('=ROUND(A1, -301)', getA1), big310);
    assert.equal(P.evaluateFormula('=ROUND(A1, -309)', getA1), big310);
    assert.equal(P.evaluateFormula('=ROUND(A1, -311)', getA1), '0');
  });

  await test('Formula Engine: scientific notation literals (>15 digits) and scientific zero normalization', () => {
    for (const [litF, cellVal, exp] of [
      ['=1.0000000000000001e20', '1.0000000000000001e20', '100000000000000010000'],
      ['=1.0000000000000001e16', '1.0000000000000001e16', '10000000000000001'],
      ['=1.2345678901234567e16', '1.2345678901234567e16', '12345678901234567'],
      ['=1.0000000000000001e-5 + 1', '1.0000000000000001e-5', '1.000010000000000000001'],
    ]) {
      assert.equal(P.evaluateFormula(litF, () => ''), exp, litF);
      const refF = litF.replace(/^=[^+\s]+/, '=A1');
      assert.equal(P.evaluateFormula(refF, (r, c) => (r === 0 && c === 0 ? cellVal : '')), exp, refF);
    }
    assert.equal(P.evaluateFormula('=0.0000000000000000e-1000', () => ''), '0');
    assert.equal(P.evaluateFormula('=-0.0000000000000000e-1000', () => ''), '0');
  });

  await test('Formula Engine: MOD uses exact BigInt scaled decimal arithmetic', () => {
    const empty = () => '';
    for (const [f, exp] of [
      ['=MOD(0.3, 0.1)', '0'],
      ['=MOD(0.6, 0.2)', '0'],
      ['=MOD(0.7, 0.1)', '0'],
      ['=MOD(1.4, 0.2)', '0'],
      ['=MOD(1.2, 0.4)', '0'],
      ['=MOD(10000000000000000.3, 0.1)', '0'],
      ['=MOD(-3, 2)', '1'],
      ['=MOD(5, 0)', '#DIV/0!'],
    ]) {
      assert.equal(P.evaluateFormula(f, empty), exp, f);
    }
  });

  await test('Formula Engine: 310-digit cells work across arithmetic, SUM, AVERAGE, COUNT, MIN, MAX, currency, and commas', () => {
    const big310 = '1' + '0'.repeat(309);
    const big310x2 = '2' + '0'.repeat(309);
    const big310Dollar = '$' + big310;
    const big310Comma = '1,' + '000,'.repeat(102) + '000';
    const expPlus1 = '1' + '0'.repeat(308) + '1';
    assert.equal(P.evaluateFormula(`=${big310}+1`, () => ''), expPlus1);
    assert.equal(P.evaluateFormula('=A1+1', (r, c) => (r === 0 && c === 0 ? big310 : '')), expPlus1);
    assert.equal(P.evaluateFormula('=A1+1', (r, c) => (r === 0 && c === 0 ? big310Dollar : '')), expPlus1);
    assert.equal(P.evaluateFormula('=A1+1', (r, c) => (r === 0 && c === 0 ? big310Comma : '')), expPlus1);
    assert.equal(P.evaluateFormula('=SUM(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1') : '')), expPlus1);
    assert.equal(P.evaluateFormula('=SUM(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e-101') : '')), big310);
    assert.equal(P.evaluateFormula('=SUM(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e308') : '')), '11' + '0'.repeat(308));
    assert.equal(P.evaluateFormula('=SUM(A1:A3)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e308') : '')), '12' + '0'.repeat(308));
    assert.equal(P.evaluateFormula('=SUM(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e101') : '')), '1' + '0'.repeat(207) + '1' + '0'.repeat(101));
    assert.equal(P.evaluateFormula('=AVERAGE(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e-101') : '')), '5' + '0'.repeat(308));
    assert.equal(P.evaluateFormula('=COUNT(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1') : '')), '2');
    assert.equal(P.evaluateFormula('=MIN(A1, B1)', (r, c) => (r === 0 ? (c === 0 ? big310x2 : big310) : '')), big310);
    assert.equal(P.evaluateFormula('=MAX(A1, B1)', (r, c) => (r === 0 ? (c === 0 ? big310 : big310x2) : '')), big310x2);
    assert.equal(P.evaluateFormula('=A1+1', (r, c) => (r === 0 && c === 0 ? '1e309' : '')), '#VALUE!');
    const stdev155 = Number(P.evaluateFormula('=STDEV(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? '1e155' : '-1e155') : '')));
    assert.ok(Number.isFinite(stdev155) && Math.abs(stdev155 - Math.SQRT2 * 1e155) / (Math.SQRT2 * 1e155) < 1e-12);
    const stdev160 = Number(P.evaluateFormula('=STDEV(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? '1e160' : '0') : '')));
    assert.ok(Number.isFinite(stdev160) && Math.abs(stdev160 - (1e160 / Math.SQRT2)) / (1e160 / Math.SQRT2) < 1e-12);
    assert.equal(P.evaluateFormula('=STDEV(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? big310 : '1e308') : '')), '6.36396103067893e+308');
    const halfSqrt2_309 = '7071067811865475' + '0'.repeat(293);
    const halfSqrt2_310 = '7071067811865475' + '0'.repeat(294);
    assert.equal(P.evaluateFormula('=STDEV(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? halfSqrt2_309 : '-' + halfSqrt2_309) : '')), '1e+309');
    assert.equal(P.evaluateFormula('=STDEV(A1:A2)', (r, c) => (c === 0 ? (r === 0 ? halfSqrt2_310 : '-' + halfSqrt2_310) : '')), '1e+310');
  });

  await test('Formula Engine: diamond DAG memoization avoids exponential blowup and keeps #CYCLE! detection', () => {
    const depth = 35;
    let calls = 0;
    const getCell = (r, c) => {
      calls++;
      if (c === 0 && r === depth) return '1';
      if (c === 0 && r >= 0 && r < depth) return `=A${r + 2}+A${r + 2}`;
      return '';
    };
    const t0 = performance.now();
    assert.equal(P.evaluateFormula('=A1', getCell), String(2n ** BigInt(depth)));
    assert.ok(calls < 200);
    assert.ok(performance.now() - t0 < 500);
    const cyc = (r, c) => (c === 0 && r === 0 ? '=A2' : (c === 0 && r === 1 ? '=A1' : ''));
    assert.equal(P.evaluateFormula('=A1', cyc), '#CYCLE!');
    assert.equal(P.evaluateFormula('=A1+1', (r, c) => (c === 0 && r === 0 ? '=1+1' : ''), { isFormulaCol: () => false }), '#VALUE!');
    const deep = (r, c) => {
      if (c === 0 && r === 63) return '7';
      if (c === 0 && r >= 0 && r < 63) return `=A${r + 2}`;
      if (c === 1 && r === 0) return '=A1';
      if (c === 1 && r === 1) return '=B1';
      return '';
    };
    assert.equal(P.evaluateFormula('=B2', deep), '#CYCLE!');
    assert.equal(P.evaluateFormula('=A1', deep), '7');
  });

  // =========================================================================
  // 3. Store & Worker Parity
  // =========================================================================

  await test('Store & Worker Parity: copyColumnsTo -> insertColumn chronological translateCol ops + undo/redo', async () => {
    await withWorkerShim(async () => {
      const rows = ['a,b,c'];
      for (let r = 0; r < 64; r++) rows.push(`10,=A${r + 1}*2,500`);
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 8 });
      await openCsvStore(s, rows.join('\n') + '\n', 'peer1.csv');
      await s.setColumnType(1, 'number');
      s.insertColumn(3, 'D');
      await s.setColumnType(3, 'number');
      s.copyColumnsTo(1, 1, 3);
      s._pageCache.clear();
      await s.applyFilters({ 3: { condition: { op: 'eq', value: '1000' } } }, '');
      assert.equal(s.getDataRowCount(), 64);
      await s.clearAllFilters();
      s.insertColumn(2, 'BLANK_C');
      await s.ensureRangeLoaded(20, 25);
      assert.equal((await s.readRangeCells(0, 4, 0, 4, { raw: true }))[0][0], '=D1*2');
      assert.equal((await s.readRangeCells(25, 4, 25, 4, { raw: true }))[0][0], '=D26*2');
      assert.equal((await s.readRangeCells(25, 4, 25, 4))[0][0], '1000');
      s.undo();
      s.undo();
      s.redo();
      s.redo();
      await s.ensureRangeLoaded(20, 25);
      assert.equal((await s.readRangeCells(25, 4, 25, 4))[0][0], '1000');
      s._pool.terminate();
    });
  });

  await test('Store & Worker Parity: concatSpec formula column preserves baseOpId across toggles & does not double-shift in split scan', async () => {
    await withWorkerShim(async () => {
      // Toggle string -> number preserves initial base op id (case A & B)
      const s1 = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s1, 'base,raw\n10,tag|=A1*3\n20,tag|=A2*3\n', 't1.csv');
      await s1.splitColumn(1, { separator: '|' });
      await s1.setColumnType(3, 'number');
      s1.setCell(0, 3, '=A1*4');
      s1.insertColumn(0, 'NEW_A');
      await s1.setColumnType(4, 'string');
      await s1.setColumnType(4, 'number');
      assert.deepEqual(await s1.readRangeCells(0, 4, 1, 4), [['40'], ['60']]);
      assert.deepEqual(await s1.readRangeCells(0, 4, 1, 4, { raw: true }), [['=B1*4'], ['=B2*3']]);
      await s1.applyFilters({ 4: { condition: { op: 'eq', value: '60' } } }, '');
      assert.equal(s1.getDataRowCount(), 1);
      s1._pool.terminate();

      const s2 = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s2, 'A,B,raw\n10,999,tag|=A1*3\n20,888,tag|=A2*3\n', 't2.csv');
      await s2.splitColumn(2, { separator: '|' });
      await s2.setColumnType(4, 'number');
      s2.copyColumnsTo(4, 4, 5);
      await s2.setColumnType(5, 'string');
      await s2.setColumnType(5, 'number');
      assert.deepEqual(await s2.readRangeCells(0, 5, 1, 5), [['2997'], ['2664']]);
      s2._pool.terminate();

      // Worker scanColumnSplitParts must not double-apply formula ops on shifted concatSpec formula col
      const lines = ['a,b,raw'];
      for (let r = 0; r < 40; r++) lines.push(`10,999,tag|=A${r + 1}*3`);
      const s3 = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s3, lines.join('\n') + '\n', 't3.csv');
      await s3.splitColumn(2, { separator: '|' });
      await s3.setColumnType(4, 'number');
      s3.insertColumn(0, 'PRE');
      s3._pageCache.clear();
      const scan = await s3.scanColumnSplitParts(5, '9', 10);
      assert.deepEqual(scan, { maxParts: 1, rowsWithSep: 0 });
      s3._pool.terminate();
    });
  });

  await test('Store: whole-column splitColumn and concatColumns follow evaluated vs plain-text raw formula state', async () => {
    // 1. splitColumn on formula-enabled (number) column uses evaluated value (insert & replace, undo/redo, export)
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num\n10\n=25/2\n', 'split_eval.csv');
      assert.equal(s.getColumnTypes()[0], 'number');
      assert.deepEqual(await s.splitColumn(0, { separator: '/', wholeCol: true }), { splitCount: 0, noMatch: true });

      const insRes = await s.splitColumn(0, { separator: '.', replaceSource: false, wholeCol: true });
      assert.deepEqual(insRes, { atCol: 1, splitCount: 2, mode: 'insert', splitMode: 'separator' });
      assert.deepEqual(await s.readRangeCells(0, 1, 1, 2), [['10', ''], ['12', '5']]);
      const csvIns = await (await s.exportCsv()).blob.text();
      assert.equal(csvIns, 'num,num 1,num 2\n10,10,\n=25/2,12,5\n');

      s.undo();
      assert.equal(s.getDataColCount(), 1);
      assert.deepEqual(await s.readRangeCells(0, 0, 1, 0), [['10'], ['12.5']]);
      s.redo();
      assert.deepEqual(await s.readRangeCells(0, 1, 1, 2), [['10', ''], ['12', '5']]);
      s.undo();

      const repRes = await s.splitColumn(0, { separator: '.', replaceSource: true, wholeCol: true });
      assert.deepEqual(repRes, { atCol: 0, splitCount: 2, mode: 'replace' });
      assert.deepEqual(await s.readRangeCells(0, 0, 1, 1), [['10', ''], ['12', '5']]);
      assert.equal(await (await s.exportCsv()).blob.text(), 'num 1,num 2\n10,\n12,5\n');
      s._pool.terminate();
    }

    // 2. splitColumn shadows partSpec cleanly for empty remainder / non-matching evaluated formula row
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num\n10.5\n=5+5\n', 'split_shadow.csv');
      assert.equal(s.getColumnTypes()[0], 'number');
      await s.splitColumn(0, { separator: '.', replaceSource: false, wholeCol: true });
      assert.deepEqual(await s.readRangeCells(0, 1, 1, 2), [['10', '5'], ['10', '']]);
      assert.equal(await (await s.exportCsv()).blob.text(), 'num,num 1,num 2\n10.5,10,5\n=5+5,10,\n');
      s._pool.terminate();
    }

    // 3. splitColumn on shifted physical formula (insertColumn(0) shifts =A1*2.5 -> =B1*2.5)
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num\n5\n=A1*2.5\n', 'split_shift.csv');
      s.insertColumn(0, 'lead');
      assert.equal(s.getRawCell(1, 1), '=B1*2.5');
      assert.equal(s.getCell(1, 1), '12.5');
      await s.splitColumn(1, { separator: '.', replaceSource: false, wholeCol: true });
      assert.deepEqual(await s.readRangeCells(0, 2, 1, 3), [['5', ''], ['12', '5']]);
      s._pool.terminate();
    }

    // 4. splitColumn on plain-text ([T]) column splits raw unevaluated input
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num\n10\n=25/2\n', 'split_text.csv');
      await s.setColumnType(0, 'string');
      assert.deepEqual(await s.splitColumn(0, { separator: '.', wholeCol: true }), { splitCount: 0, noMatch: true });
      await s.splitColumn(0, { separator: '/', replaceSource: false, wholeCol: true });
      assert.deepEqual(await s.readRangeCells(0, 1, 1, 2), [['10', ''], ['=25', '2']]);
      s._pool.terminate();
    }

    // 5. splitColumn on formula error evaluation (#DIV/0!) and whitespace-only '=' raw cell
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num\n10\n=1/0\n"=   "\n', 'split_err_ws.csv');
      await s.setColumnType(0, 'number');
      await s.splitColumn(0, { separator: '/', replaceSource: false, wholeCol: true });
      assert.deepEqual(await s.readRangeCells(0, 1, 2, 2), [['10', ''], ['#DIV', '0!'], ['=   ', '']]);
      s._pool.terminate();
    }

    // 6. concatColumns mixes formula-enabled evaluated col + plain-text raw col, with insertColumn shift + undo/redo + export
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num,txt\n5,ok\n=A1*2.5,=raw\n', 'concat_mix.csv');
      assert.deepEqual(s.getColumnTypes().slice(0, 2), ['number', 'string']);
      s.insertColumn(0, 'lead');
      const res = await s.concatColumns(1, 2, { separator: '|', headerName: 'joined', replaceSource: false, wholeCol: true });
      assert.equal(res.atCol, 3);
      assert.deepEqual(await s.readRangeCells(0, 3, 1, 3), [['5|ok'], ['12.5|=raw']]);
      assert.equal(await (await s.exportCsv()).blob.text(), 'lead,num,txt,joined\n,5,ok,5|ok\n,=B1*2.5,=raw,12.5|=raw\n');
      s.undo();
      assert.equal(s.getDataColCount(), 3);
      s.redo();
      assert.deepEqual(await s.readRangeCells(0, 3, 1, 3), [['5|ok'], ['12.5|=raw']]);
      s._pool.terminate();
    }

    // 7. concatColumns on plain-text ([T]) columns concatenates raw unevaluated formula strings
    {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      await openCsvStore(s, 'num,txt\n5,ok\n=25/2,=raw\n', 'concat_raw.csv');
      await s.setColumnType(0, 'string');
      await s.concatColumns(0, 1, { separator: '|', headerName: 'joined', replaceSource: false, wholeCol: true });
      assert.deepEqual(await s.readRangeCells(0, 2, 1, 2), [['5|ok'], ['=25/2|=raw']]);
      assert.equal(await (await s.exportCsv()).blob.text(), 'num,txt,joined\n5,ok,5|ok\n=25/2,=raw,=25/2|=raw\n');
      s._pool.terminate();
    }
  });

  await test('Store: compound undo remains atomic under 500-step and 200k-change eviction', async () => {
    // 1. setHasHeader(true) at 500-step cap
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      await openCsvStore(s, 'H1,H2\n10,alpha\n20,beta\n', 'nohdr.csv', { hasHeader: false });
      for (let i = 0; i < 500; i++) s.setCell(2, 1, `e${i}`);
      await s.setHasHeader(true);
      s.undo();
      const rows = await s.readRangeCells(0, 0, s.getDataRowCount() - 1, 1);
      assert.equal(s.getDataRowCount(), 3);
      assert.deepEqual(rows[0], ['H1', 'H2']);
      s._pool.terminate();
    }
    // 2. setHasHeader(false) at 500-step cap
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      await openCsvStore(s, 'H1,H2\n10,alpha\n20,beta\n', 'hdr.csv', { hasHeader: true });
      for (let i = 0; i < 500; i++) s.setCell(1, 1, `e${i}`);
      await s.setHasHeader(false);
      s.undo();
      const rows = await s.readRangeCells(0, 0, s.getDataRowCount() - 1, 1);
      assert.equal(s.getDataRowCount(), 2);
      assert.deepEqual(rows[0], ['10', 'alpha']);
      s._pool.terminate();
    }
    // 3. removeDuplicateRows(outputCountCol) at 500-step cap
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      await openCsvStore(s, 'k,v\na,1\na,2\nb,3\n');
      for (let i = 0; i < 500; i++) s.setCell(2, 1, `e${i}`);
      await s.removeDuplicateRows({ keyCols: [0], keep: 'first', outputCountCol: true, countHeader: 'Cnt' });
      assert.equal(s._undoStack[s._undoStack.length - 1]?.type, 'compound');
      s.undo();
      assert.equal(s.getDataRowCount(), 3);
      assert.equal(s.getHeaders()[2], '');
      s._pool.terminate();
    }
    // 4. removeDuplicateRows(outputCountCol) on >200k-row CSV must not evict its own deleteRows sub-entry
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 256 });
      const lines = ['k,v'];
      for (let i = 0; i < 205000; i++) lines.push(`k${i % 1001},${i}`);
      await openCsvStore(s, lines.join('\n') + '\n', 'dup205k.csv');
      await s.removeDuplicateRows({ keyCols: [0], keep: 'first', outputCountCol: true, countHeader: 'Cnt' });
      assert.equal(s.getDataRowCount(), 1001);
      s.undo();
      assert.equal(s.getDataRowCount(), 205000);
      assert.equal(s.getHeaders()[2], '');
      s._pool.terminate();
    }
  });

  await test('Store: auto-type inference preserves multi-column formula context across setColumnType(auto) and setHasHeader', async () => {
    // Numeric formula =A<r>*2
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['A,F,S'];
      for (let i = 0; i < 10; i++) lines.push(`${i + 1},=A${i + 1}*2,txt_${i}`);
      await openCsvStore(s, lines.join('\n') + '\n', 'f1.csv');
      assert.equal(s.getColumnTypes()[1], 'number');
      await s.setColumnType(1, 'string');
      await s.setColumnType(1, 'auto');
      assert.equal(s.getColumnTypes()[1], 'number');
      assert.equal((await s.readRangeCells(0, 1, 0, 1))[0][0], '2');
      s._pool.terminate();
    }
    // Non-numeric date-ref formula =A<r> keeps exact initType parity across string -> auto
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['D,FD'];
      for (let i = 0; i < 10; i++) lines.push(`2025-01-0${(i % 9) + 1},=A${i + 1}`);
      await openCsvStore(s, lines.join('\n') + '\n', 'f2.csv');
      const initType = s.getColumnTypes()[1];
      await s.setColumnType(1, 'number');
      await s.setColumnType(1, 'auto');
      assert.equal(s.getColumnTypes()[1], initType);
      s._pool.terminate();
    }
    // Text-referencing formula =B<r> stays string across setColumnType(auto) and setHasHeader(true)
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['A,B,F'];
      for (let i = 0; i < 10; i++) lines.push(`${i + 1},hello_${i},=B${i + 1}`);
      await openCsvStore(s, lines.join('\n') + '\n', 'f3.csv', { hasHeader: false });
      assert.equal(s.getColumnTypes()[2], 'string');
      await s.setHasHeader(true);
      assert.equal(s.getColumnTypes()[2], 'string');
      await s.setColumnType(2, 'string');
      await s.setColumnType(2, 'auto');
      assert.equal(s.getColumnTypes()[2], 'string');
      s._pool.terminate();
    }
    // Shifted physical formula col after insertColumn + moveColumns (string -> auto)
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['A,B,F'];
      for (let i = 0; i < 10; i++) lines.push(`${i + 1},hello_${i},=A${i + 1}*2`);
      await openCsvStore(s, lines.join('\n') + '\n', 'm.csv');
      s.insertColumn(0, 'PRE');
      s.moveColumns(3, 3, 0);
      await s.setColumnType(0, 'string');
      await s.setColumnType(0, 'auto');
      assert.equal(s.getColumnTypes()[0], 'number');
      assert.equal((await s.readRangeCells(0, 0, 0, 0))[0][0], '2');
      s._pool.terminate();
    }
    // Shifted concatSpec formula col after insertColumn(0) with text in PRE (string -> auto)
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['A,raw'];
      for (let i = 0; i < 10; i++) lines.push(`${i + 1},t|=A${i + 1}*3`);
      await openCsvStore(s, lines.join('\n') + '\n', 'c.csv');
      await s.splitColumn(1, { separator: '|' });
      await s.setColumnType(3, 'number');
      s.insertColumn(0, 'PRE');
      for (let i = 0; i < 10; i++) s.setCell(i, 0, 'text');
      await s.setColumnType(4, 'string');
      await s.setColumnType(4, 'auto');
      assert.equal(s.getColumnTypes()[4], 'number');
      assert.equal((await s.readRangeCells(0, 4, 0, 4))[0][0], '3');
      s._pool.terminate();
    }
    // Filtered view (A >= 30) samples canonical rows so text-referencing formulas =B30..=B40 stay string
    {
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      const lines = ['A,B,FT'];
      for (let i = 0; i < 40; i++) lines.push(`${i + 1},hello_${i},=B${i + 1}`);
      await openCsvStore(s, lines.join('\n') + '\n', 'flt.csv');
      await s.applyFilters({ 0: { condition: { op: 'gte', value: '30' } } }, '');
      await s.setColumnType(2, 'string');
      await s.setColumnType(2, 'auto');
      assert.equal(s.getColumnTypes()[2], 'string');
      s._pool.terminate();
    }
  });

  await test('Store: cold-page 6-hop formula dependency chain matches warm evaluation across read, copy, stats, and filter', async () => {
    await withWorkerShim(async () => {
      const s = new LazyCsvStore({ workerCount: 2, pageSize: 16 });
      const lines = ['A,B,C,D,E,F'];
      for (let i = 0; i < 96; i++) {
        const a = i === 0 ? '5' : '0';
        const b = i === 16 ? '=A1+1' : '0';
        const c = i === 32 ? '=B17*2' : '0';
        const d = i === 48 ? '=C33+3' : '0';
        const e = i === 64 ? '=D49*4' : '0';
        const f = i === 80 ? '=E65+5' : '0';
        lines.push(`${a},${b},${c},${d},${e},${f}`);
      }
      await openCsvStore(s, lines.join('\n') + '\n', 'chain.csv');
      for (const col of [1, 2, 3, 4, 5]) await s.setColumnType(col, 'number');
      const evict = () => {
        s._pageCache.clear();
        s._parsedRowLRU?.clear?.();
        if (s._formulaEvalCache) s._formulaEvalCache.clear();
      };
      await s.ensureRangeLoaded(0, 95);
      assert.equal((await s.readRangeCells(80, 5, 80, 5))[0][0], '65');
      evict();
      assert.equal((await s.readRangeCells(80, 5, 80, 5))[0][0], '65');
      evict();
      assert.equal((await s.serializeRangeText(80, 5, 80, 5, { format: 'tsv' })).text, '65');
      evict();
      assert.equal((await s.computeSelectionStats({ r1: 80, c1: 5, r2: 80, c2: 5 })).sum, 65);
      evict();
      await s.applyFilters({ 5: { condition: { op: 'eq', value: '65' } } }, '');
      assert.equal(s.getDataRowCount(), 1);
      s._pool.terminate();
    });
  });

  // =========================================================================
  // 4. IO Save/Load & Encoding
  // =========================================================================

  await test('IO & Encoding: ISO-2022-JP auto-detected across full 256 KB sample without false positives on ANSI ESC', async () => {
    const jisSeq = new Uint8Array([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x38, 0x6c, 0x1b, 0x28, 0x42]);
    for (const padLen of [0, 65530, 65532, 65540]) {
      const hdr = enc.encode('a,b\n');
      const padRow = enc.encode('x'.repeat(padLen) + ',0\n');
      const tail = enc.encode(',1\n');
      const buf = new Uint8Array(hdr.length + padRow.length + jisSeq.length + tail.length);
      let off = 0;
      buf.set(hdr, off); off += hdr.length;
      buf.set(padRow, off); off += padRow.length;
      buf.set(jisSeq, off); off += jisSeq.length;
      buf.set(tail, off);
      const s = new LazyCsvStore({ workerCount: 1, pageSize: 16 });
      await s.openFile(new Blob([buf]), 'jis.csv', { hasHeader: true, encoding: 'auto' });
      await s._indexingPromise;
      assert.equal(s.getEncoding(), 'iso-2022-jp', `padLen=${padLen}`);
      assert.deepEqual((await s.readRangeCells(1, 0, 1, 1))[0], ['日本語', '1']);
      s._pool.terminate();
    }
    // JIS X 0201 katakana ESC ( I without kanji ESC $ B
    {
      const kata = new Uint8Array([0x6b, 0x2c, 0x76, 0x0a, 0x1b, 0x28, 0x49, 0x31, 0x32, 0x33, 0x1b, 0x28, 0x42, 0x2c, 0x31, 0x0a]);
      const s = new LazyCsvStore({ workerCount: 1 });
      await s.openFile(new Blob([kata]), 'kata.csv', { hasHeader: true, encoding: 'auto' });
      await s._indexingPromise;
      assert.equal(s.getEncoding(), 'iso-2022-jp');
      assert.deepEqual((await s.readRangeCells(0, 0, 0, 1))[0], ['ｱｲｳ', '1']);
      s._pool.terminate();
    }
    const ansi = new LazyCsvStore({ workerCount: 1 });
    await ansi.openFile(
      new Blob([new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0x31, 0x2c, 0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x0a])]),
      'ansi.csv',
      { encoding: 'auto' }
    );
    await ansi._indexingPromise;
    assert.equal(ansi.getEncoding(), 'utf-8');
    ansi._pool.terminate();

    // Superseded setEncoding() propagates { superseded: true, reloaded: false }
    {
      const s = new LazyCsvStore({ workerCount: 1 });
      let release;
      const gate = new Promise((r) => { release = r; });
      const head = new Uint8Array([0xff, 0xfe, ...Array.from(enc.encode('B,V\n1,2\n')).flatMap((c) => [c, 0])]);
      const sb = new Blob([head]);
      await openCsvStore(s, 'A,B\n1,2\n', 'A.csv');
      s._originalBlob = {
        size: 66 * 1024 * 1024,
        lastModified: 1000,
        slice(st, e) {
          if (e <= 262144) return sb.slice(0, Math.min(head.length, e));
          return { size: e - st, async arrayBuffer() { await gate; return new Uint8Array(Math.min(e - st, 1024)).fill(0x41).buffer; } };
        },
        async arrayBuffer() { throw new Error('skip'); },
      };
      const pSetEnc = s.setEncoding('utf-16le');
      await new Promise((r) => setTimeout(r, 15));
      await openCsvStore(s, 'C,V\n1,2\n3,4\n', 'fastC.csv');
      release();
      const res = await pSetEnc;
      assert.equal(res.superseded, true);
      assert.equal(res.reloaded, false);
      assert.equal(s.getFileName(), 'fastC.csv');
      s._pool.terminate();
    }
  });

  await test('IO & Encoding: Markdown backtick round-trip, CR-only input (LF output), and headerless literal --- row 1', async () => {
    // Backtick round-trip
    const s = new LazyCsvStore({ workerCount: 1 });
    await openCsvStore(s, 'C0,C1\nx,y\n', 'bt.csv');
    s.setCell(0, 0, 'a`b');
    s.setCell(0, 1, 'c`d');
    const exp = await s.exportCsv({ format: 'markdown' });
    const mdText = await exp.blob.text();
    assert.equal(mdText.includes('\r'), false, 'Markdown output must remain LF-only');
    const s2 = new LazyCsvStore({ workerCount: 1 });
    await s2.openFile(exp.blob, 'bt.md', { encoding: 'auto' });
    await s2._indexingPromise;
    assert.deepEqual((await s2.readRangeCells(0, 0, 0, 1))[0], ['a`b', 'c`d']);
    s._pool.terminate();
    s2._pool.terminate();

    // CR-only Markdown
    const sCr = new LazyCsvStore({ workerCount: 1 });
    await sCr.openFile(new Blob([enc.encode('| a | b |\r| --- | --- |\r| 1 | 2 |\r| 3 | 4 |\r')]), 'cr.md', { encoding: 'auto' });
    await sCr._indexingPromise;
    assert.equal(sCr.getFileFormat(), 'markdown');
    assert.deepEqual(sCr.getHeaders().slice(0, 2), ['a', 'b']);
    assert.equal(sCr.getDataRowCount(), 2);
    assert.deepEqual(await sCr.readRangeCells(0, 0, 1, 1), [['1', '2'], ['3', '4']]);
    sCr._pool.terminate();

    // Headerless Markdown with literal | --- | --- | row 1
    const sHl = new LazyCsvStore({ workerCount: 1 });
    await sHl.openFile(new Blob([enc.encode('| --- | --- |\n| --- | --- |\n| foo | bar |\n')]), 'hdrless.md', { encoding: 'auto' });
    await sHl._indexingPromise;
    assert.equal(sHl.hasHeader(), false);
    assert.deepEqual(await sHl.readRangeCells(0, 0, 1, 1), [['---', '---'], ['foo', 'bar']]);
    sHl._pool.terminate();
  });

  await test('IO: late-rejected files, Markdown transcode errors, and indexing catch preserve open session and resume half-indexed sessions', async () => {
    const makeGood = async () => {
      const errors = [];
      const store = new LazyCsvStore({
        workerCount: 2,
        onProgress: (p) => { if (p?.phase === 'error') errors.push(p.error); },
      });
      const handle = { kind: 'file', name: 'good.csv' };
      await store.openFile(new Blob([enc.encode('Name,Val\nAlice,10\nBob,20\n')]), 'good.csv', { encoding: 'auto', fileHandle: handle });
      await store._indexingPromise;
      store.setCell(0, 1, '999');
      return { store, errors };
    };

    // Case A: Mid-file NUL past PHASE0_SAMPLE_BYTES
    {
      const { store, errors } = await makeGood();
      const buf = new Uint8Array(P.PHASE0_SAMPLE_BYTES + 1024).fill(0x61);
      for (let i = 0; i < buf.length; i += 32) { buf[i + 1] = 0x2c; buf[i + 31] = 0x0a; }
      buf[P.PHASE0_SAMPLE_BYTES + 100] = 0x00;
      await store.openFile(new Blob([buf]), 'midnul.csv');
      await store._indexingPromise;
      assert.equal(errors.length, 1);
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store.isBlankSheet(), false);
      assert.equal(Boolean(store._fileHandle), true);
      assert.equal(store.getCell(0, 1), '999');
      assert.equal(store.canUndo(), true);
      store._pool.terminate();
    }

    // Case B: >32 MB zero-newline bomb
    {
      const { store, errors } = await makeGood();
      const chunk = new Uint8Array(1024 * 1024).fill(0x61);
      await store.openFile(new Blob(Array.from({ length: 34 }, () => chunk)), 'bomb.csv');
      await store._indexingPromise;
      assert.equal(errors.length, 1);
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store.getCell(0, 1), '999');
      store._pool.terminate();
    }

    // Case C: Post-transcode binary rejection (UTF-16LE with dense control bytes)
    {
      const { store } = await makeGood();
      const chars = 'a,b\n'.repeat(10) + '\x01'.repeat(20);
      const arr = new Uint8Array(2 + chars.length * 2);
      arr[0] = 0xff; arr[1] = 0xfe;
      for (let i = 0; i < chars.length; i++) { arr[2 + i * 2] = chars.charCodeAt(i); arr[3 + i * 2] = 0; }
      await assert.rejects(() => store.openFile(new Blob([arr]), 'utf16ctrl.csv', { encoding: 'auto' }));
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store.getCell(0, 1), '999');
      store._pool.terminate();
    }

    // Case D: Markdown transcode read error preserves active session
    {
      const { store } = await makeGood();
      const mdHead = enc.encode('| a | b |\n| --- | --- |\n' + '| 1 | 2 |\n'.repeat(1000));
      const mdSample = new Blob([mdHead]);
      const badMd = {
        size: 66 * 1024 * 1024,
        name: 'bad.md',
        lastModified: 1234,
        slice(st, e) {
          if (e <= 262144) return mdSample.slice(0, Math.min(mdHead.length, e));
          return { size: e - st, async arrayBuffer() { const err = new Error('NotReadableError'); err.name = 'NotReadableError'; throw err; } };
        },
        async arrayBuffer() { throw new Error('no'); },
      };
      await assert.rejects(() => store.openFile(badMd, 'bad.md', { encoding: 'auto' }), (e) => e?.name === 'NotReadableError');
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store.getCell(0, 1), '999');
      store._pool.terminate();
    }

    // Case E: _runBackgroundIndexing catch block restores previous session
    {
      const { store, errors } = await makeGood();
      const head = enc.encode('A,B\n' + 'a,1\n'.repeat(100000));
      const headBlob = new Blob([head]);
      const flaky = {
        size: 66 * 1024 * 1024,
        name: 'bigflaky.csv',
        lastModified: 5555,
        slice(st, e) {
          if (e <= 4 * 1024 * 1024) return headBlob.slice(0, Math.min(head.length, e));
          return { size: e - st, async arrayBuffer() { const err = new Error('NotReadableError'); err.name = 'NotReadableError'; throw err; } };
        },
        async arrayBuffer() { throw new Error('no'); },
      };
      await store.openFile(flaky, 'bigflaky.csv', { fileHandle: { kind: 'file', name: 'bigflaky.csv' } });
      await store._indexingPromise;
      assert.equal(errors.length, 1);
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store._fileHandle?.name, 'good.csv');
      assert.equal(store.getCell(0, 1), '999');
      assert.equal(store._prevSessionSnapshot, null);
      store._pool.terminate();
    }

    // Case F: Restoring a half-indexed session resumes indexing to exact row count
    {
      const s = new LazyCsvStore({ workerCount: 2 });
      const rows = ['A,B'];
      for (let i = 0; i < 60000; i++) rows.push(`r${i},${i}`);
      await s.openFile(new Blob([enc.encode(rows.join('\n') + '\n')]), 'good1.csv');
      const midBuf = new Uint8Array(P.PHASE0_SAMPLE_BYTES + 1024).fill(0x61);
      for (let i = 0; i < midBuf.length; i += 32) { midBuf[i + 1] = 0x2c; midBuf[i + 31] = 0x0a; }
      midBuf[P.PHASE0_SAMPLE_BYTES + 100] = 0x00;
      await s.openFile(new Blob([midBuf]), 'midnul.csv');
      await s._indexingPromise;
      assert.equal(s.getFileName(), 'good1.csv');
      assert.equal(s.getDataRowCount(), 60000);
      assert.equal(s._isIndexing, false);
      s._pool.terminate();
    }

    // Case G: Chained late-rejected opens A -> B(mid-file NUL) -> C(mid-file NUL) restore A intact
    {
      const { store, errors } = await makeGood();
      const mkNul = () => {
        const b = new Uint8Array(P.PHASE0_SAMPLE_BYTES + 1024).fill(0x61);
        for (let i = 0; i < b.length; i += 32) { b[i + 1] = 0x2c; b[i + 31] = 0x0a; }
        b[P.PHASE0_SAMPLE_BYTES + 100] = 0x00;
        return new Blob([b]);
      };
      await store.openFile(mkNul(), 'B_midnul.csv', { fileHandle: { kind: 'file', name: 'B_midnul.csv' } });
      await store.openFile(mkNul(), 'C_midnul.csv', { fileHandle: { kind: 'file', name: 'C_midnul.csv' } });
      await store._indexingPromise;
      await new Promise((r) => setTimeout(r, 80));
      await store._indexingPromise;
      assert.equal(errors.length, 2);
      assert.equal(store.getFileName(), 'good.csv');
      assert.equal(store.isBlankSheet(), false);
      assert.equal(store._fileHandle?.name, 'good.csv');
      assert.equal(store.getCell(0, 1), '999');
      assert.equal(store.canUndo(), true);
      store._pool.terminate();
    }
  });

  await test('IO: >64 MB non-UTF-8/Markdown pinning, mid-pin clean abort, stale readRange error, and stale _originalBlob save safety', async () => {
    // >64 MB Shift_JIS independent _originalBlob pinning
    {
      const hdr = new Uint8Array([0x96, 0xbc, 0x91, 0x4f, 0x2c, 0x56, 0x0a]);
      const blk = enc.encode('abc,1234567890\n'.repeat(65536));
      const parts = [hdr];
      let total = hdr.length;
      while (total < 66 * 1024 * 1024) { parts.push(blk); total += blk.length; }
      const bigBytes = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) { bigBytes.set(p, pos); pos += p.length; }
      const d = makeMockDisk('big-sjis.csv', bigBytes);
      const s = new LazyCsvStore({ workerCount: 2 });
      const origFile = await d.handle.getFile();
      await s.openFile(origFile, 'big-sjis.csv', { encoding: 'shift_jis', fileHandle: d.handle });
      await s._indexingPromise;
      await s.pinLiveSourceBlobIfNeeded();
      assert.notEqual(s._originalBlob, origFile);
      d.overwrite(enc.encode('OVERWRITTEN,999\n'));
      await s.setEncoding('shift_jis');
      await s._indexingPromise;
      assert.equal(s.getHeaders()[0], '名前');
      assert.deepEqual([s.getCell(0, 0), s.getCell(0, 1)], ['abc', '1234567890']);
      s._pool.terminate();
    }

    // Mid-pin NotReadableError aborts cleanly without splicing two file versions
    {
      const d = makeMockDisk('big.csv', new Uint8Array(10 * 1024 * 1024).fill(0x61), 8 * 1024 * 1024);
      const s = new LazyCsvStore({ workerCount: 1 });
      s._source = { blob: await d.handle.getFile() };
      s._fileHandle = d.handle;
      s._indexingPromise = Promise.resolve();
      await assert.rejects(() => s.pinLiveSourceBlobIfNeeded(), (e) => e?.name === 'NotReadableError');
      s._pool.terminate();
    }

    // ByteRangeSource.readRange throws NotReadableError instead of swapping handles against stale _pageOffsets
    {
      const oldCsv = enc.encode('id,name\n1,alice\n2,bob\n');
      const d = makeMockDisk('stale.csv', oldCsv);
      const s = new LazyCsvStore({ workerCount: 1 });
      const origFile = await d.handle.getFile();
      await s.openFile(origFile, 'stale.csv', { fileHandle: d.handle });
      await s._indexingPromise;
      s._source.blob = origFile;
      s._pageCache.clear();
      s._parsedRowLRU.clear();
      d.overwrite(enc.encode('X,Y\n999,completely_different_length_row\n'));
      await assert.rejects(() => s.ensureRangeLoaded(0, 1), (e) => e?.name === 'NotReadableError');
      s._pool.terminate();
    }

    // Stale _originalBlob must not block pinLiveSourceBlobIfNeeded when _source.blob is valid
    {
      const s = new LazyCsvStore({ workerCount: 1 });
      await openCsvStore(s, 'A,B\n1,2\n', 'ok.csv');
      s._originalBlob = {
        size: 10 * 1024 * 1024,
        lastModified: 1234,
        slice() { return { async arrayBuffer() { const e = new Error('NotReadableError'); e.name = 'NotReadableError'; throw e; } }; },
      };
      await s.pinLiveSourceBlobIfNeeded();
      assert.equal(s.getCell(0, 0), '1');
      s._pool.terminate();
    }
  });

  // =========================================================================
  // 5. GPU Renderer & Glyph Atlas (Node Unit Checks)
  // =========================================================================

  await test('GPU Renderer: heatmap and inline bar avoid NaN and collapsed zeroX at ±1e308', () => {
    const prevPath2D = globalThis.Path2D;
    const prevDoc = globalThis.document;
    globalThis.Path2D = class Path2D {};
    const mockCtx = {
      font: '', textBaseline: 'alphabetic', textAlign: 'left', fillStyle: '', strokeStyle: '',
      lineWidth: 1, lineCap: 'round', lineJoin: 'round',
      fillRect() {}, fillText() {}, save() {}, restore() {}, translate() {}, scale() {},
      fill() {}, stroke() {}, beginPath() {}, arc() {},
      measureText: () => ({
        width: 7, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 7,
        actualBoundingBoxAscent: 9, actualBoundingBoxDescent: 3,
        fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 3,
      }),
      getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    };
    const mockCanvas = { width: 800, height: 600, getContext: () => mockCtx };
    globalThis.document = { createElement: () => mockCanvas };
    try {
      const renderer = new GpuGridRenderer(mockCanvas);
      renderer._cssWidth = 800;
      renderer._cssHeight = 600;
      renderer._dpr = 1;
      renderer._buildScene({
        viewportWidth: 800, viewportHeight: 600, headerHeight: 66, rowHeaderWidth: 60, rowHeight: 26,
        scrollX: 0, startRow: 0, subRowOffsetPx: 0, totalRows: 3, visibleRowCount: 3,
        colWidths: [120, 120, 120],
        headers: ['hm_seq', 'hm_div', 'bar_mix'],
        columnTypes: ['number', 'number', 'number'],
        columnViz: [
          { mode: 'heatmap', palette: 'blue' },
          { mode: 'heatmap', palette: 'red-green' },
          { mode: 'bar', palette: 'blue' },
        ],
        columnVizStats: [
          { hasData: true, min: -1e308, max: 1e308 },
          { hasData: true, min: 1e308, max: 1.5e308 },
          { hasData: true, min: -1e308, max: 1e308 },
        ],
        getCellDisplay: (r, c) => (c === 1 ? ['1e308', '1.2e308', '1.5e308'][r] : ['-1e308', '0', '1e308'][r]),
        isRowLoaded: () => true,
      }, true);
      let nanRects = 0;
      const barRects = [];
      for (let i = 0; i < renderer._rectCount; i++) {
        const b = i * 16;
        if (Number.isNaN(renderer._rectData[b + 4]) || Number.isNaN(renderer._rectData[b + 5]) || Number.isNaN(renderer._rectData[b + 6])) {
          nanRects++;
        }
        const x = renderer._rectData[b], y = renderer._rectData[b + 1], w = renderer._rectData[b + 2], h = renderer._rectData[b + 3];
        if (x >= 300 && x <= 420 && y >= 66 && y < 144) barRects.push(`${x},${y},${w},${h}`);
      }
      let nanGlyphs = 0;
      for (let i = 0; i < renderer._glyphCount; i++) {
        if (Number.isNaN(renderer._glyphData[i * 20 + 16])) nanGlyphs++;
      }
      assert.equal(nanRects, 0);
      assert.equal(nanGlyphs, 0);
      assert.ok(barRects.includes('360,69,1,20'), `expected zero line at x=360 in ${barRects.join(' | ')}`);
      assert.ok(barRects.includes('306,70,54,19'), `expected neg bar [306..360] in ${barRects.join(' | ')}`);
      assert.ok(barRects.includes('360,122,54,19'), `expected pos bar [360..414] in ${barRects.join(' | ')}`);
    } finally {
      if (prevPath2D === undefined) delete globalThis.Path2D; else globalThis.Path2D = prevPath2D;
      if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    }
  });

  await test('Glyph Atlas: pure-JS forEachGrapheme fallback handles Hangul Jamo & astral combining marks', async () => {
    const savedSeg = Intl.Segmenter;
    Intl.Segmenter = undefined;
    try {
      const atlas = await import(`${pathToFileURL(path.join(ROOT, 'web/js/glyph-atlas.js')).href}?noSeg=${Date.now()}`);
      const collect = (s) => {
        const out = [];
        atlas.forEachGrapheme(s, (g) => { out.push(g); });
        return out;
      };
      assert.deepEqual(collect('\u1100\u1161\u1102\u1161'), ['가', '나']);
      assert.deepEqual(collect('\u1100\u1161\u11A8\u1102\u1161'), ['각', '나']);
      assert.deepEqual(collect('a\u{1D165}b'), ['a\u{1D165}', 'b']);
      assert.deepEqual(collect('\u{11000}\u{11001}x'), ['\u{11000}\u{11001}', 'x']);
    } finally {
      Intl.Segmenter = savedSeg;
    }
  });

  // =========================================================================
  // 6. Build & Air-Gap
  // =========================================================================

  await test('Build & Air-Gap: URL gate rejects spoofed www.w3.org/2000/svg URLs while allowing exact SVG xmlns', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/build-standalone.mjs'), 'utf8');
    const m = src.match(/\{\s*name:\s*'external http\(s\) URL',\s*re:\s*(\/.*?\/[a-z]*)\s*\}/);
    assert.ok(m);
    const re = new RegExp(m[1].slice(1, m[1].lastIndexOf('/')), m[1].slice(m[1].lastIndexOf('/') + 1));
    for (const ok of ['xmlns="http://www.w3.org/2000/svg"', "xmlns='http://www.w3.org/2000/svg'", 'xmlns=http://www.w3.org/2000/svg>']) {
      assert.equal(re.test(ok), false, ok);
    }
    for (const evil of [
      'https://www.w3.org/2000/svg.attacker.example/beacon',
      'https://www.w3.org/2000/svg/exfil',
      'http://www.w3.org/2000/svg?data=secret',
      'https://www.w3.org/2000/svg@evil.example/',
      'https://www.w3.org/2000/svg#frag',
      'https://www.w3.org/2000/svg:8080',
    ]) {
      assert.equal(re.test(evil), true, evil);
    }
  });

  // =========================================================================
  // 7. Headless Chrome CDP Tests (WebGPU Compute + App UI / Workers / Save As)
  // =========================================================================

  if (!UNIT_ONLY) {
    await test('GPU Compute (CDP WebGPU): bitonic sort compiles, sorts 4 & 1025 rows asc/desc, and fails closed on invalid WGSL', async () => {
      const html = `<!DOCTYPE html><html><body><pre id="out">START</pre><script type="module">
import { GpuComputeEngine } from '/tvf/web/js/gpu-compute.js';
import { float64ToSortableU64 } from '/tvf/web/js/csv-slice-parser.js';
const out = document.getElementById('out');
const log = (s) => { out.textContent += '\\n' + s; };
const eng = new GpuComputeEngine();
const avail = await eng.isAvailable();
log('avail:' + avail);
const errs = [];
if (avail) eng._device.addEventListener('uncapturederror', (e) => errs.push(e.error?.message || String(e.error)));
function pack(vals, rowIds, flags) {
  const u = new Uint32Array(vals.length * 4);
  for (let i = 0; i < vals.length; i++) {
    if (flags && flags[i] !== 0) { u[i * 4 + 2] = rowIds[i]; u[i * 4 + 3] = flags[i]; }
    else { float64ToSortableU64(vals[i], u, i * 4); u[i * 4 + 2] = rowIds[i]; u[i * 4 + 3] = 0; }
  }
  return u;
}
const r1 = await eng.sortKeyValuePairs(pack([30, 10, 40, 20], [101, 102, 103, 104]), 4, 'asc');
const r2 = await eng.sortKeyValuePairs(pack([30, 10, 40, 20], [101, 102, 103, 104]), 4, 'desc');
log('asc4:' + JSON.stringify(r1 ? Array.from(r1.rowIds) : null));
log('desc4:' + JSON.stringify(r2 ? Array.from(r2.rowIds) : null));
const n = 1025, vals = [], rids = [], flg = [];
let seed = 42;
for (let i = 0; i < n; i++) {
  seed = (seed * 1664525 + 1013904223) >>> 0; rids[i] = i;
  if (i % 17 === 0) { vals[i] = 0; flg[i] = 2; }
  else if (i % 13 === 0) { vals[i] = -0; flg[i] = 0; }
  else { vals[i] = ((seed % 200) - 100); flg[i] = 0; }
}
const r3 = await eng.sortKeyValuePairs(pack(vals, rids, flg), n, 'asc');
const expAsc = rids.slice().sort((a, b) => flg[a] !== flg[b] ? flg[a] - flg[b] : (flg[a] === 0 && vals[a] !== vals[b] ? vals[a] - vals[b] : a - b));
log('ok1025asc:' + Boolean(r3 && r3.rowIds.length === n && expAsc.every((id, i) => r3.rowIds[i] === id)));
const r4 = await eng.sortKeyValuePairs(pack(vals, rids, flg), n, 'desc');
const expDesc = rids.slice().sort((a, b) => flg[a] !== flg[b] ? flg[a] - flg[b] : (flg[a] === 0 && vals[a] !== vals[b] ? vals[b] - vals[a] : a - b));
log('ok1025desc:' + Boolean(r4 && r4.rowIds.length === n && expDesc.every((id, i) => r4.rowIds[i] === id)));
log('uncaptured:' + errs.length);
eng.destroy();
const src = await (await fetch('/tvf/web/js/gpu-compute.js')).text();
const brokenMod = await import(URL.createObjectURL(new Blob([src.replace('var<workgroup> sdata:', 'var<workgroup> shared:')], { type: 'text/javascript' })));
const badEng = new brokenMod.GpuComputeEngine();
log('badAvail:' + (await badEng.isAvailable()));
log('badRes:' + ((await badEng.sortKeyValuePairs(pack([30, 10, 40, 20], [101, 102, 103, 104]), 4, 'asc')) === null ? 'null' : 'NONNULL'));
badEng.destroy();
out.textContent += '\\nDONE';
</script></body></html>`;
      fs.writeFileSync(path.join(tmpDir, 'wgsl.html'), html);
      const srv = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        const fp = u.startsWith('/tvf/') ? path.join(ROOT, u.slice(5)) : path.join(tmpDir, u);
        if (!fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
        res.writeHead(200, { 'Content-Type': fp.endsWith('.js') ? 'text/javascript' : 'text/html' });
        fs.createReadStream(fp).pipe(res);
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      try {
        await withCdpPage(
          `http://127.0.0.1:${srv.address().port}/wgsl.html`,
          BASE_CDP_PORT,
          path.join(tmpDir, 'udd-wgsl'),
          ['--enable-unsafe-webgpu', '--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader'],
          async ({ evalJs }) => {
            let text = '';
            for (let i = 0; i < 80; i++) {
              text = await evalJs('document.getElementById("out")?.textContent || ""');
              if (text.includes('DONE')) break;
              await new Promise((r) => setTimeout(r, 200));
            }
            assert.ok(text.includes('avail:true'), text);
            assert.ok(text.includes('asc4:[102,104,101,103]'), text);
            assert.ok(text.includes('desc4:[103,101,104,102]'), text);
            assert.ok(text.includes('ok1025asc:true'), text);
            assert.ok(text.includes('ok1025desc:true'), text);
            assert.ok(text.includes('uncaptured:0'), text);
            assert.ok(text.includes('badAvail:false'), text);
            assert.ok(text.includes('badRes:null'), text);
          }
        );
      } finally {
        srv.close();
      }
    });

    const bundleUrl = resolveBundleUrl();
    await withCdpPage(
      bundleUrl,
      BASE_CDP_PORT + 1,
      path.join(tmpDir, 'udd-app'),
      ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
      async ({ send, evalJs }) => {
        for (let i = 0; i < 80; i++) {
          try { if (await evalJs('Boolean(window.__veloxApp && window.__veloxApp.getState().ready)')) break; } catch {}
          await new Promise((r) => setTimeout(r, 150));
        }

        const resetNew = async (rows = null) => {
          await evalJs(`(async () => {
            const app = window.__veloxApp;
            document.getElementById('btn-new-csv').click();
            await new Promise(r => setTimeout(r, 30));
            const um = document.getElementById('unsaved-modal');
            if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 50)); }
            else { await new Promise(r => setTimeout(r, 40)); }
            ${rows ? `await app.store.pasteMatrix(0, 0, ${JSON.stringify(rows)}, { rowLimit: ${rows.length}, label: 'seed' });` : ''}
          })()`);
        };

        await test('App UI (CDP): dataset load clears internalClipboardFormula & pendingStretchPaste', async () => {
          await resetNew([['10', '=A1*2']]);
          const r = await evalJs(`(async () => {
            const app = window.__veloxApp;
            app.store.setColumnType(0, 'number'); app.store.setColumnType(1, 'number');
            app.selectRange(0, 1, 0, 1);
            document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
            document.getElementById('btn-new-csv').click();
            await new Promise(r => setTimeout(r, 30));
            const um = document.getElementById('unsaved-modal');
            if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 50)); }
            const metaAfterNew = app.getClipboardDebugState().hasFormulaMeta;
            app.selectRange(0, 0, 0, 0);
            const dt = new DataTransfer(); dt.setData('text/plain', '20');
            document.getElementById('inline-cell-editor').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
            await new Promise(r => setTimeout(r, 40));
            const val = app.store.getRawCell(0, 0);

            // Formula-suggest popover must close when loading a new dataset
            await app.openLocalFile(new File(['10,20\\n30,40\\n'], 'n.csv', { type: 'text/csv' }), null);
            await new Promise(r => setTimeout(r, 30));
            app.store.setColumnType(0, 'number');
            app.selectRange(0, 0, 0, 0);
            const fb = document.getElementById('formula-bar-input');
            fb.focus(); fb.value = '=su'; fb.setSelectionRange(3, 3);
            fb.dispatchEvent(new Event('input', { bubbles: true }));
            const fsOpenBefore = !document.getElementById('formula-suggest-popover')?.hidden;
            await app.openLocalFile(new File(['X\\n1\\n'], 'x.csv', { type: 'text/csv' }), null);
            await new Promise(r => setTimeout(r, 30));
            const fsOpenAfter = !document.getElementById('formula-suggest-popover')?.hidden;
            return { metaAfterNew, val, fsOpenBefore, fsOpenAfter };
          })()`);
          assert.equal(r.metaAfterNew, false);
          assert.equal(r.val, '20');
          assert.equal(r.fsOpenBefore, true);
          assert.equal(r.fsOpenAfter, false);
        });

        await test('App UI (CDP): sort-btn commits dirty formulaBarInput before sorting and preserves post-sort typing', async () => {
          await resetNew([['3', 'z'], ['1', 'a'], ['2', 'm']]);
          await evalJs(`(async () => {
            const app = window.__veloxApp;
            app.store.renameColumn(0, 'Num');
            app.store.renameColumn(1, 'Let');
            app.selectRange(0, 1, 0, 1);
          })()`);
          const fbPos = await evalJs(`(() => { const r = document.getElementById('formula-bar-input').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
          const sortPos = await evalJs(`(() => { const cv = document.getElementById('grid-canvas'); const r = cv.getBoundingClientRect(); for (let y = 4; y < 52; y += 2) for (let x = 20; x < 200; x += 2) { const h = window.__veloxApp.hitTest(x, y); if (h.zone === 'sort-btn' && h.col === 0) return { x: r.left + x, y: r.top + y }; } return null; })()`);
          const c1Pos = await evalJs(`(() => { const st = window.__veloxApp.getState(); const r = document.getElementById('grid-canvas').getBoundingClientRect(); return { x: r.left + st.rowHeaderWidth + 200, y: r.top + st.headerHeight + 12 }; })()`);
          assert.ok(sortPos, 'sort-btn not found');
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fbPos.x, y: fbPos.y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fbPos.x, y: fbPos.y, button: 'left', clickCount: 1 });
          await send('Input.insertText', { text: '_ONE' });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sortPos.x, y: sortPos.y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sortPos.x, y: sortPos.y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 150));
          await send('Input.insertText', { text: '_TWO' });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c1Pos.x, y: c1Pos.y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c1Pos.x, y: c1Pos.y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 90));
          const rows = await evalJs(`[0, 1, 2].map(r => [window.__veloxApp.store.getRawCell(r, 0), window.__veloxApp.store.getRawCell(r, 1)])`);
          assert.deepEqual(rows, [['1', 'a_TWO'], ['2', 'm'], ['3', 'z_ONE']]);
        });

        await test('App UI (CDP): clipboard paste preserves comma-grouped >15-digit numbers, currencies, and accounting parens over rounded HTML', async () => {
          for (const [plain, html, exact] of [
            ['id\tname\n9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>9.0072E+15</td><td>Alice</td></tr></table>', '9,007,199,254,740,993'],
            ['id\tname\n€9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>€9.0072E+15</td><td>Alice</td></tr></table>', '€9,007,199,254,740,993'],
            ['id\tname\nHK$9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>HK$9.0072E+15</td><td>Alice</td></tr></table>', 'HK$9,007,199,254,740,993'],
            ['id\tname\n¥9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>¥9.0072E+15</td><td>Alice</td></tr></table>', '¥9,007,199,254,740,993'],
            ['id\tname\n£9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>£9.0072E+15</td><td>Alice</td></tr></table>', '£9,007,199,254,740,993'],
            ['id\tname\n$-9,007,199,254,740,993\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>$-9.0072E+15</td><td>Alice</td></tr></table>', '$-9,007,199,254,740,993'],
            ['id\tname\n(9,007,199,254,740,993)\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>(9.0072E+15)</td><td>Alice</td></tr></table>', '(9,007,199,254,740,993)'],
            ['id\tname\n($9,007,199,254,740,993)\tAlice', '<table><tr><td>id</td><td>name</td></tr><tr><td>($9.0072E+15)</td><td>Alice</td></tr></table>', '($9,007,199,254,740,993)'],
            ['Title\n€9,007,199,254,740,993\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>€9.0072E+15</td><td>Alice Smith</td></tr></table>', '€9,007,199,254,740,993'],
            ['Title\n(9,007,199,254,740,993)\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>(9.0072E+15)</td><td>Alice Smith</td></tr></table>', '(9,007,199,254,740,993)'],
            ['Title\n9,007,199,254,740,993 USD\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>9.0072E+15 USD</td><td>Alice Smith</td></tr></table>', '9,007,199,254,740,993 USD'],
            ['Title\n9,007,199,254,740,993 €\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>9.0072E+15 €</td><td>Alice Smith</td></tr></table>', '9,007,199,254,740,993 €'],
            ['Title\n-($9,007,199,254,740,993)\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>-($9.0072E+15)</td><td>Alice Smith</td></tr></table>', '-($9,007,199,254,740,993)'],
            ['Title\n+($9,007,199,254,740,993)\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>-($9.0072E+15)</td><td>Alice Smith</td></tr></table>', '-($9.0072E+15)'],
            ['Title\n+($9,007,199,254,740,993)\tAlice Smith', '<table><tr><td colspan="2">Title</td></tr><tr><td>9.0072E+15</td><td>Alice Smith</td></tr></table>', '+($9,007,199,254,740,993)'],
          ]) {
            const act = await evalJs(`(async () => {
              const app = window.__veloxApp;
              await app.openLocalFile(new File(['a,b\\n1,2\\n'], 't.csv', { type: 'text/csv' }), null);
              await new Promise(r => setTimeout(r, 30));
              app.selectRange(0, 0, 0, 0);
              const dt = new DataTransfer();
              dt.setData('text/plain', ${JSON.stringify(plain)});
              dt.setData('text/html', ${JSON.stringify(html)});
              document.getElementById('inline-cell-editor').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
              await new Promise(r => setTimeout(r, 40));
              return app.store.getRawCell(1, 0);
            })()`);
            assert.equal(act, exact);
          }
        });

        await test('App UI (CDP): Tensor Builder add/mul uses exact BigInt arithmetic', async () => {
          const got = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const runOp = async (op, top, left) => {
              document.getElementById('btn-new-csv').click();
              await new Promise(r => setTimeout(r, 30));
              const um = document.getElementById('unsaved-modal');
              if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 60)); }
              else { await new Promise(r => setTimeout(r, 50)); }
              await app.store.pasteMatrix(0, 0, [['', ...top], [left, ...top.map(() => '')]], { rowLimit: 2, label: 'seed' });
              app.selectRange(0, 0, 1, top.length);
              const st = app.getState();
              const cv = document.getElementById('grid-canvas');
              const r = cv.getBoundingClientRect();
              cv.dispatchEvent(new MouseEvent('contextmenu', { clientX: r.left + st.rowHeaderWidth + 30, clientY: r.top + st.headerHeight + 12, bubbles: true, cancelable: true }));
              await new Promise(r => setTimeout(r, 60));
              document.querySelector('[data-action="build-tensor"]').click();
              await new Promise(r => setTimeout(r, 60));
              document.querySelector('#tb-op-presets button[data-tensor-op="' + op + '"]').click();
              document.getElementById('tb-btn-apply').click();
              await new Promise(r => setTimeout(r, 80));
              return top.map((_, i) => app.store.getRawCell(1, 1 + i));
            };
            return {
              add: await runOp('add', ['1', '2'], '9007199254740993'),
              mul: await runOp('mul', ['2', '3'], '9007199254740993'),
            };
          })()`);
          assert.deepEqual(got, {
            add: ['9007199254740994', '9007199254740995'],
            mul: ['18014398509481986', '27021597764222979'],
          });
        });

        await test('App UI (CDP): stretch-paste formula rewriting (#REF! for non-standalone & non-variadic blank ranges, mixed $ locks)', async () => {
          const got = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const reset = async (rows) => {
              document.getElementById('btn-new-csv').click();
              await new Promise(r => setTimeout(r, 30));
              const um = document.getElementById('unsaved-modal');
              if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 50)); }
              await app.store.pasteMatrix(0, 0, rows, { rowLimit: rows.length, label: 'seed' });
            };
            const runBlank = async (formula) => {
              await reset([['', '', formula]]);
              app.store.setColumnType(2, 'number');
              app.selectRange(0, 0, 0, 2);
              document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
              app.selectRange(1, 0, 1, 0);
              document.getElementById('ps-skip-blanks').checked = true;
              document.getElementById('ps-skip-blanks').dispatchEvent(new Event('change'));
              await app.applyStretchPasteAction('row-major-col');
              return app.store.getRawCell(1, 0);
            };
            const sumPlus = await runBlank('=SUM(A1:B1+10)');
            const sumMul = await runBlank('=SUM(10, A1:B1*2)');
            const idxBlank = await runBlank('=INDEX(A1:B1, 1)');
            const ifBlank = await runBlank('=IF(A1:B1, 1, 2)');
            const roundBlank = await runBlank('=ROUND(A1:B1, 2)');
            await reset([['1', '10'], ['2', '=SUM(A$1:A2)']]);
            app.store.setColumnType(0, 'number'); app.store.setColumnType(1, 'number');
            app.selectRange(0, 0, 1, 1);
            document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
            app.selectRange(2, 0, 2, 0);
            await app.applyStretchPasteAction('col-major-col');
            const mixedRowLock = app.store.getRawCell(5, 0);
            await reset([['1', '2'], ['3', '=SUM($A1:B1)']]);
            app.store.setColumnType(0, 'number'); app.store.setColumnType(1, 'number');
            app.selectRange(0, 0, 1, 1);
            document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
            app.selectRange(2, 2, 2, 2);
            await app.applyStretchPasteAction('row-major-col');
            const mixedColLock = app.store.getRawCell(5, 2);
            return { sumPlus, sumMul, idxBlank, ifBlank, roundBlank, mixedRowLock, mixedColLock };
          })()`);
          assert.deepEqual(got, {
            sumPlus: '=SUM(#REF!+10)',
            sumMul: '=SUM(10, #REF!*2)',
            idxBlank: '=INDEX(#REF!, 1)',
            ifBlank: '=IF(#REF!, 1, 2)',
            roundBlank: '=ROUND(#REF!, 2)',
            mixedRowLock: '=SUM(A$1:A4)',
            mixedColLock: '=SUM($A3:C4)',
          });
        });

        await test('App UI (CDP): Markdown paste cleans multi-backtick spans and odd-backslash escapes cleanly', async () => {
          for (const [md, exp] of [
            ['| K |\n| --- |\n| `[a](b)` |', '[a](b)'],
            ['| K |\n| --- |\n| `**x**` |', '**x**'],
            ['| K |\n| --- |\n| `~~y~~` |', '~~y~~'],
            ['| K |\n| --- |\n| `*z*` |', '*z*'],
            ['| K |\n| --- |\n| `<br>` |', '<br>'],
            ['| K |\n| --- |\n| `a\\\\` |', 'a\\'],
            ['| K | V |\n| --- | --- |\n| ``a|b`` | ok |', 'a|b'],
            ['| K |\n| --- |\n| **a\\\\** |', 'a\\'],
            ['| K |\n| --- |\n| ~~a\\\\~~ |', 'a\\'],
          ]) {
            const act = await evalJs(`(async () => {
              const app = window.__veloxApp;
              await app.openLocalFile(new File(['X,Y\\n1,2\\n'], 't.csv', { type: 'text/csv' }), null);
              await new Promise(r => setTimeout(r, 30));
              app.selectRange(0, 0, 0, 0);
              const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(md)});
              document.getElementById('inline-cell-editor').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
              await new Promise(r => setTimeout(r, 30));
              return app.store.getRawCell(1, 0);
            })()`);
            assert.equal(act, exp, md);
          }
          // Markdown copySelection & serializeRangeText must escape unmatched backticks so paste-back preserves columns
          const rt = await evalJs(`(async () => {
            const app = window.__veloxApp;
            await app.openLocalFile(new File(['H1,H2,H3\\n\`a,b\`,c\\n'], 'mdbt.csv', { type: 'text/csv' }), null);
            await new Promise(r => setTimeout(r, 40));
            app.selectRange(0, 0, 0, 2);
            await app.copySelection({ format: 'markdown' });
            const mdCopied = app.getClipboardDebugState().internalTextSample;
            const mdSer = (await app.store.serializeRangeText(0, 0, 0, 2, { format: 'markdown' }))?.text ?? '';
            const pasteBack = async (mdStr) => {
              await app.openLocalFile(new File(['X,Y,Z\\n1,2,3\\n'], 'dst.csv', { type: 'text/csv' }), null);
              await new Promise(r => setTimeout(r, 30));
              app.selectRange(0, 0, 0, 0);
              const dt = new DataTransfer(); dt.setData('text/plain', mdStr);
              document.getElementById('inline-cell-editor').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
              await new Promise(r => setTimeout(r, 30));
              return [0, 1, 2].map(c => app.store.getRawCell(1, c));
            };
            return { copied: await pasteBack(mdCopied), serialized: await pasteBack(mdSer) };
          })()`);
          assert.deepEqual(rt.copied, ['`a', 'b`', 'c']);
          assert.deepEqual(rt.serialized, ['`a', 'b`', 'c']);
        });

        await test('App UI (CDP): AutoFilter trims searchText, flushes debounce, awaits in-flight fetch, and retries stale facets', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const wait = (ms) => new Promise(r => setTimeout(r, ms));
            const openAf = async (rows) => {
              document.getElementById('btn-new-csv').click();
              await wait(30);
              const um = document.getElementById('unsaved-modal');
              if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await wait(60); }
              else { await wait(50); }
              await app.store.pasteMatrix(0, 0, rows, { rowLimit: rows.length, label: 'seed' });
              const cv = document.getElementById('grid-canvas');
              const rect = cv.getBoundingClientRect();
              for (let y = 4; y < 52; y += 2) for (let x = 20; x < 200; x += 2) {
                const h = app.hitTest(x, y);
                if (h.zone === 'filter-btn' && h.col === 0) {
                  cv.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: rect.left + x, clientY: rect.top + y, bubbles: true, cancelable: true }));
                  await wait(80); return;
                }
              }
            };
            await openAf([['alpha', '1'], ['beta', '2'], ['', '3']]);
            const srch = document.getElementById('af-value-search');
            srch.value = ' blank ';
            srch.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(240);
            const shownRows = document.querySelectorAll('#af-facets-list .af-value-row').length;
            document.getElementById('af-btn-apply').click();
            await wait(90);
            const blankRows = app.store.getRowCount();

            await openAf([['alpha', '1'], ['beta', '2'], ['', '3']]);
            const srch2 = document.getElementById('af-value-search');
            srch2.value = 'alpha';
            srch2.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('af-btn-apply').click();
            await wait(120);
            const immediateRows = app.store.getRowCount();

            const orig = app.store.getColumnFacets.bind(app.store);
            try {
              let slowOnce = true;
              app.store.getColumnFacets = async (col, opts) => {
                if (opts && opts.search === 'alpha' && slowOnce) { slowOnce = false; await wait(260); }
                return orig(col, opts);
              };
              await openAf([['alpha', '1'], ['beta', '2'], ['gamma', '3']]);
              const srch3 = document.getElementById('af-value-search');
              srch3.value = 'alpha';
              srch3.dispatchEvent(new Event('input', { bubbles: true }));
              await wait(200);
              document.getElementById('af-btn-apply').click();
              await wait(340);
              const inFlightRows = app.store.getRowCount();

              let staleOnce = true;
              app.store.getColumnFacets = async (col, opts) => {
                if (opts && opts.search === 'alpha' && staleOnce) { staleOnce = false; return { stale: true }; }
                return orig(col, opts);
              };
              await openAf([['alpha', '1'], ['beta', '2'], ['gamma', '3']]);
              const srch4 = document.getElementById('af-value-search');
              srch4.value = 'alpha';
              srch4.dispatchEvent(new Event('input', { bubbles: true }));
              document.getElementById('af-btn-apply').click();
              await wait(220);
              const staleRows = app.store.getRowCount();

              // Transient throw during Apply flush must abort cleanly, and clicking Apply again retries and succeeds
              let blipOnce = true;
              app.store.getColumnFacets = async (col, opts) => {
                if (opts && opts.search === 'alpha' && blipOnce) { blipOnce = false; throw new Error('transient boom'); }
                return orig(col, opts);
              };
              await openAf([['alpha', '1'], ['beta', '2'], ['gamma', '3']]);
              const srch5 = document.getElementById('af-value-search');
              srch5.value = 'alpha';
              srch5.dispatchEvent(new Event('input', { bubbles: true }));
              document.getElementById('af-btn-apply').click();
              await wait(140);
              const throwRows = app.store.getRowCount();
              document.getElementById('af-btn-apply').click();
              await wait(140);
              const retryApplyRows = app.store.getRowCount();
              document.getElementById('af-btn-cancel')?.click();

              // Pure condition filter must still apply even if facet loading fails on open
              app.store.getColumnFacets = async () => { throw new Error('facet down'); };
              await openAf([['alpha', '1'], ['beta', '2'], ['gamma', '3']]);
              await wait(60);
              document.getElementById('af-cond-op').value = 'eq';
              document.getElementById('af-cond-op').dispatchEvent(new Event('change'));
              document.getElementById('af-cond-val1').value = 'beta';
              document.getElementById('af-btn-apply').click();
              await wait(120);
              const pureCondRows = app.store.getRowCount();
              document.getElementById('af-btn-cancel')?.click();

              // Exhausted stale retries during Apply flush must abort cleanly
              app.store.getColumnFacets = async (col, opts) => {
                if (opts && opts.search === 'alpha') return { stale: true };
                return orig(col, opts);
              };
              await openAf([['alpha', '1'], ['beta', '2'], ['gamma', '3']]);
              const srch6 = document.getElementById('af-value-search');
              srch6.value = 'alpha';
              srch6.dispatchEvent(new Event('input', { bubbles: true }));
              document.getElementById('af-btn-apply').click();
              await wait(300);
              const staleExhaustRows = app.store.getRowCount();
              document.getElementById('af-btn-cancel')?.click();

              return { shownRows, blankRows, immediateRows, inFlightRows, staleRows, throwRows, retryApplyRows, pureCondRows, staleExhaustRows };
            } finally {
              app.store.getColumnFacets = orig;
            }
          })()`);
          assert.deepEqual(res, {
            shownRows: 1,
            blankRows: 1,
            immediateRows: 1,
            inFlightRows: 1,
            staleRows: 1,
            throwRows: 200,
            retryApplyRows: 1,
            pureCondRows: 1,
            staleExhaustRows: 200,
          });
        });

        await test('App UI (CDP): Escape and clearAllFiltersAndSearch cancel pending global search debounce', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const wait = (ms) => new Promise(r => setTimeout(r, ms));
            const reset = async () => {
              document.getElementById('btn-new-csv').click();
              await wait(30);
              const um = document.getElementById('unsaved-modal');
              if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await wait(60); }
              else { await wait(50); }
              await app.store.pasteMatrix(0, 0, [['alpha', '1'], ['beta', '2'], ['gamma', '3']], { rowLimit: 3, label: 'seed' });
            };
            await reset();
            const gs = document.getElementById('global-search-input');
            gs.focus(); gs.value = 'alpha';
            gs.dispatchEvent(new Event('input', { bubbles: true }));
            gs.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            await wait(340);
            const escRows = app.store.getRowCount();
            await reset();
            await app.store.applyFilters({ 0: { condition: { op: 'notEmpty' } } }, '');
            await wait(50);
            gs.focus(); gs.value = 'beta';
            gs.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('btn-clear-filters').click();
            await wait(340);
            return { escRows, clearRows: app.store.getRowCount(), clearHidden: document.getElementById('btn-clear-search').hidden };
          })()`);
          assert.deepEqual(res, { escRows: 200, clearRows: 200, clearHidden: true });
        });

        await test('App UI (CDP): History modal Ctrl+Z resets custom compare mode to step', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            document.getElementById('btn-new-csv').click();
            await new Promise(r => setTimeout(r, 30));
            const um = document.getElementById('unsaved-modal');
            if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 60)); }
            else { await new Promise(r => setTimeout(r, 50)); }
            await app.store.pasteMatrix(0, 0, [['a', '1'], ['b', '2']], { rowLimit: 2, label: 'seed' });
            app.store.setCell(0, 0, 'A_EDIT');
            const btn = document.getElementById('btn-undo');
            btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
            await new Promise(r => setTimeout(r, 650));
            btn.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
            await new Promise(r => setTimeout(r, 100));
            const ls = document.getElementById('hm-left-select');
            ls.value = '0';
            ls.dispatchEvent(new Event('change'));
            await new Promise(r => setTimeout(r, 100));
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 100));
            const out = {
              curIdx: app.store.getHistoryTimeline().currentIndex,
              left: document.getElementById('hm-left-col-head').textContent,
              right: document.getElementById('hm-right-col-head').textContent,
              jumpHidden: document.getElementById('hm-btn-jump').hidden,
            };
            document.getElementById('hm-btn-close')?.click();
            return out;
          })()`);
          assert.equal(res.curIdx, 1);
          assert.match(res.left, /^#0 /);
          assert.match(res.right, /^#1 /);
          assert.equal(res.jumpHidden, true);
        });

        await test('App UI (CDP): mid-file NUL rollback preserves open session, handle, search input, selection, and scroll', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const rows = ['Name,Val'];
            for (let i = 0; i < 200; i++) rows.push((i % 2 === 0 ? 'Alice' : 'Bob') + i + ',' + i);
            const hGood = { kind: 'file', name: 'searchgood.csv', getFile: async () => new File([rows.join('\\n') + '\\n'], 'searchgood.csv') };
            await app.openLocalFile(await hGood.getFile(), hGood);
            await app.store._indexingPromise;
            app.store.setCell(0, 1, '777');
            const searchEl = document.getElementById('global-search-input');
            searchEl.value = 'Alice';
            searchEl.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 320));
            await app.store.applyFilters(new Map(), 'Alice');
            app.jumpToCell(50, 0);
            const before = {
              handle: app.getActiveFileHandle()?.name || null,
              fileName: app.store.getFileName(),
              rows: app.store.getRowCount(),
              cell01: app.store.getCell(0, 1),
              storeQuery: app.store._globalQuery,
              inputValue: searchEl.value,
              clearHidden: document.getElementById('btn-clear-search').hidden,
              activeCell: app.getState().activeCell,
              startRow: app.getState().startRow,
            };
            const mkNulFile = (name) => {
              const b = new Uint8Array(262144 + 1024).fill(0x61);
              for (let i = 0; i < b.length; i += 32) { b[i + 1] = 0x2c; b[i + 31] = 0x0a; }
              b[262144 + 100] = 0x00;
              return new File([b], name);
            };
            await app.openLocalFile(mkNulFile('midnul_b.csv'), null);
            await app.openLocalFile(mkNulFile('midnul_c.csv'), null);
            await app.store._indexingPromise;
            await new Promise(r => setTimeout(r, 120));
            await app.store._indexingPromise;
            await new Promise(r => setTimeout(r, 60));
            const after = {
              handle: app.getActiveFileHandle()?.name || null,
              fileName: app.store.getFileName(),
              rows: app.store.getRowCount(),
              cell01: app.store.getCell(0, 1),
              storeQuery: app.store._globalQuery,
              inputValue: searchEl.value,
              clearHidden: document.getElementById('btn-clear-search').hidden,
              activeCell: app.getState().activeCell,
              startRow: app.getState().startRow,
            };
            return { before, after };
          })()`);
          assert.deepEqual(res.after, res.before);
        });

        await test('App UI (CDP): superseded concurrent openLocalFile never clobbers newer dataset handle or view', async () => {
          const out = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const store = app.store;
            const enc = new TextEncoder();
            let releaseB;
            const bGate = new Promise((r) => { releaseB = r; });
            const bHead = new Uint8Array([0xff, 0xfe, ...Array.from(enc.encode('B,V\\n1,2\\n')).flatMap(c => [c, 0])]);
            const bSample = new Blob([bHead]);
            const slowB = {
              size: 66 * 1024 * 1024, name: 'slowB.csv', lastModified: 1234,
              slice(s, e) {
                if (e <= 262144) return bSample.slice(0, Math.min(bHead.length, e));
                return { size: e - s, arrayBuffer: async () => { await bGate; return new Uint8Array(Math.min(e - s, 1024)).fill(0x41).buffer; } };
              },
              arrayBuffer: async () => { throw new Error('skip'); },
            };
            const pB = app.openLocalFile(slowB, { kind: 'file', name: 'slowB.csv' });
            await new Promise(r => setTimeout(r, 20));
            await app.openLocalFile(new File(['C1,C2\\nhello,world\\n'], 'fastC.csv'), { kind: 'file', name: 'fastC.csv' });
            await store._indexingPromise;
            const before = { storeFile: store.getFileName(), handle: app.getActiveFileHandle()?.name || null, cell00: store.getCell(0, 0) };
            releaseB();
            await pB;
            await new Promise(r => setTimeout(r, 40));
            const after = { storeFile: store.getFileName(), handle: app.getActiveFileHandle()?.name || null, cell00: store.getCell(0, 0) };

            // Also cover slow initial sample readRange superseded by fastC.csv
            let relS;
            const gS = new Promise(r => { relS = r; });
            const bytesS = enc.encode('B_HDR,B_VAL\\nfrom_B,999\\n');
            const blobS = new Blob([bytesS]);
            const slowSampleB = {
              size: bytesS.length, name: 'slowSampleB.csv', lastModified: 1234,
              slice(s, e) { const sl = blobS.slice(s, e); return { size: sl.size, async arrayBuffer() { await gS; return sl.arrayBuffer(); } }; },
              async arrayBuffer() { await gS; return blobS.arrayBuffer(); },
            };
            const pS = app.openLocalFile(slowSampleB, { kind: 'file', name: 'slowSampleB.csv' });
            await new Promise(r => setTimeout(r, 20));
            await app.openLocalFile(new File(['C_HDR,C_VAL\\nfrom_C,111\\n'], 'fastC2.csv'), { kind: 'file', name: 'fastC2.csv' });
            await store._indexingPromise;
            relS();
            await pS;
            await new Promise(r => setTimeout(r, 40));
            const sampleRace = { storeFile: store.getFileName(), handle: app.getActiveFileHandle()?.name || null, cell00: store.getCell(0, 0) };

            // Also cover slow <=64MB snapshot arrayBuffer() superseded by New Blank
            let relSnap;
            const gSnap = new Promise(r => { relSnap = r; });
            const bytesSnap = enc.encode('B_HDR,B_VAL\\nfrom_B_snap,888\\n');
            const blobSnap = new Blob([bytesSnap]);
            const slowSnapB = {
              size: bytesSnap.length, name: 'slowSnapB.csv', lastModified: 1234,
              slice(s, e) { return blobSnap.slice(s, e); },
              async arrayBuffer() { await gSnap; return blobSnap.arrayBuffer(); },
            };
            const pSnap = app.openLocalFile(slowSnapB, { kind: 'file', name: 'slowSnapB.csv' });
            await new Promise(r => setTimeout(r, 20));
            document.getElementById('btn-new-csv')?.click();
            await new Promise(r => setTimeout(r, 30));
            document.getElementById('um-btn-discard')?.click();
            await new Promise(r => setTimeout(r, 60));
            relSnap();
            await pSnap;
            await new Promise(r => setTimeout(r, 40));
            const snapRace = { isBlank: store.isBlankSheet(), storeFile: store.getFileName(), cell00: store.getCell(0, 0) };

            return { before, after, sampleRace, snapRace };
          })()`);
          assert.deepEqual(out.after, out.before);
          assert.equal(out.after.handle, 'fastC.csv');
          assert.deepEqual(out.sampleRace, { storeFile: 'fastC2.csv', handle: 'fastC2.csv', cell00: 'from_C' });
          assert.deepEqual(out.snapRace, { isBlank: true, storeFile: '', cell00: '' });
        });

        await test('App UI (CDP): real Web Workers match main thread on copyColumnsTo + shifted concatSpec split scan', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const rows1 = ['a,b,c'];
            for (let r = 0; r < 64; r++) rows1.push('10,=A' + (r + 1) + '*2,500');
            await app.openLocalFile(new File([rows1.join('\\n') + '\\n'], 'p1.csv', { type: 'text/csv' }), null);
            await app.store._indexingPromise;
            app.store.setColumnType(1, 'number');
            app.store.insertColumn(3, 'D');
            app.store.setColumnType(3, 'number');
            app.store.copyColumnsTo(1, 1, 3);
            app.store._pageCache.clear();
            await app.store.applyFilters({ 3: { condition: { op: 'eq', value: '1000' } } });
            const matchedCopy = app.store.getRowCount();

            const rows2 = ['a,b,raw'];
            for (let r = 0; r < 40; r++) rows2.push('10,999,tag|=A' + (r + 1) + '*3');
            await app.openLocalFile(new File([rows2.join('\\n') + '\\n'], 'p2.csv', { type: 'text/csv' }), null);
            await app.store._indexingPromise;
            await app.store.splitColumn(2, { separator: '|' });
            await app.store.setColumnType(4, 'number');
            app.store.insertColumn(0, 'PRE');
            app.store._pageCache.clear();
            const scan = await app.store.scanColumnSplitParts(5, '9', 10);
            return { workers: app.store._pool.supported, matchedCopy, scan };
          })()`);
          assert.equal(res.workers, true);
          assert.equal(res.matchedCopy, 64);
          assert.deepEqual(res.scan, { maxParts: 1, rowsWithSep: 0 });
        });

        await test('App UI (CDP): Safe Always-Save-As prompts smart new names, never silently overwrites, preserves dirty on cancel, and pins on manual same-file overwrite', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const origPicker = window.showSaveFilePicker;
            const origPin = app.store.pinLiveSourceBlobIfNeeded.bind(app.store);
            const origCreateEl = document.createElement.bind(document);
            try {
              // 1. Opened file with activeFileHandle: never silently writes to activeFileHandle; suggests _edited / _edited_2 / _edited_3 / cross-format .tsv
              let silentOverwriteCalls = 0;
              const openHandle = {
                kind: 'file',
                name: 'data.csv',
                async getFile() { return new File(['Name,Val\\nAlice,10\\n'], 'data.csv'); },
                async createWritable() {
                  silentOverwriteCalls++;
                  return { async write() {}, async close() {} };
                },
              };
              await app.openLocalFile(await openHandle.getFile(), openHandle);
              await app.store._indexingPromise;
              app.store.setCell(0, 1, '99');

              const suggestedNames = [];
              let pickerWrites = 0;
              const makeTargetHandle = (name) => ({
                kind: 'file',
                name,
                async createWritable() {
                  pickerWrites++;
                  return { async write() {}, async close() {} };
                },
              });

              window.showSaveFilePicker = async (opts) => {
                suggestedNames.push(opts.suggestedName);
                return makeTargetHandle(opts.suggestedName);
              };

              const okCsv = await app.saveCsvFile();
              const handleAfterCsv = app.getActiveFileHandle()?.name || null;
              const dirtyAfterCsv = app.store.hasUnsavedChanges();

              // Cross-format save (.tsv)
              await app.saveCsvFile('tsv');

              // Open data_edited.csv -> suggests data_edited_2.csv; open data_edited_2.csv -> suggests data_edited_3.csv
              await app.openLocalFile(new File(['a,b\\n1,2\\n'], 'data_edited.csv'), null);
              await app.store._indexingPromise;
              await app.saveCsvFile();
              await app.openLocalFile(new File(['a,b\\n1,2\\n'], 'data_edited_2.csv'), null);
              await app.store._indexingPromise;
              await app.saveCsvFile();

              // Unnamed blank sheet -> turnixveloxfield-export.csv
              document.getElementById('btn-new-csv').click();
              await new Promise(r => setTimeout(r, 40));
              const um = document.getElementById('unsaved-modal');
              if (um && !um.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 50)); }
              app.store.setCell(0, 0, 'hello');
              await app.saveCsvFile();

              // 2. AbortError cancels save and preserves dirty state
              await app.openLocalFile(await openHandle.getFile(), openHandle);
              await app.store._indexingPromise;
              app.store.setCell(0, 1, '123');
              window.showSaveFilePicker = async () => {
                const err = new Error('User cancelled');
                err.name = 'AbortError';
                throw err;
              };
              const abortOk = await app.saveCsvFile();
              const dirtyAfterAbort = app.store.hasUnsavedChanges();

              // 3. <a download> fallback uses data_edited.csv (not raw data.csv)
              window.showSaveFilePicker = undefined;
              let capturedDownloadName = null;
              document.createElement = (tag, ...rest) => {
                const el = origCreateEl(tag, ...rest);
                if (String(tag).toLowerCase() === 'a') {
                  el.click = () => { capturedDownloadName = el.download; };
                }
                return el;
              };
              const dlOk = await app.saveCsvFile();
              document.createElement = origCreateEl;

              // 4. Manual same-file selection in OS picker still invokes pinLiveSourceBlobIfNeeded BEFORE createWritable
              const callOrder = [];
              const sameHandle = {
                kind: 'file',
                name: 'data.csv',
                async getFile() { return new File(['Name,Val\\nAlice,10\\n'], 'data.csv'); },
                async createWritable() {
                  callOrder.push('createWritable');
                  return { async write() {}, async close() {} };
                },
              };
              await app.openLocalFile(await sameHandle.getFile(), sameHandle);
              await app.store._indexingPromise;
              app.store.setCell(0, 1, '555');
              app.store.pinLiveSourceBlobIfNeeded = async () => {
                callOrder.push('pin');
                return origPin();
              };
              window.showSaveFilePicker = async () => {
                callOrder.push('picker');
                return sameHandle;
              };
              const sameOk = await app.saveCsvFile();
              app.store.pinLiveSourceBlobIfNeeded = origPin;

              // 5. Cross-format export never clears dirty even when activeFileHandle is null
              window.showSaveFilePicker = async (opts) => makeTargetHandle(opts.suggestedName);
              await app.openLocalFile(new File(['a,b\\n1,2\\n'], 'handleless.csv', { type: 'text/csv' }), null);
              await app.store._indexingPromise;
              app.store.setCell(0, 0, '99');
              await app.saveCsvFile('markdown');
              const dirtyHandlelessCrossFmt = app.store.hasUnsavedChanges();

              document.getElementById('btn-new-csv').click();
              await new Promise(r => setTimeout(r, 40));
              const um2 = document.getElementById('unsaved-modal');
              if (um2 && !um2.hidden) { document.getElementById('um-btn-discard').click(); await new Promise(r => setTimeout(r, 50)); }
              app.store.setCell(0, 0, 'hi');
              await app.saveCsvFile('tsv');
              app.store.setCell(0, 0, 'hi2');
              await app.saveCsvFile('csv');
              const dirtyBlankCrossFmt = app.store.hasUnsavedChanges();

              return {
                silentOverwriteCalls,
                pickerWrites,
                okCsv,
                handleAfterCsv,
                dirtyAfterCsv,
                suggestedNames,
                abortOk,
                dirtyAfterAbort,
                dlOk,
                capturedDownloadName,
                sameOk,
                callOrder,
                dirtyHandlelessCrossFmt,
                dirtyBlankCrossFmt,
              };
            } finally {
              window.showSaveFilePicker = origPicker;
              app.store.pinLiveSourceBlobIfNeeded = origPin;
              document.createElement = origCreateEl;
            }
          })()`);
          assert.equal(res.silentOverwriteCalls, 0);
          assert.equal(res.pickerWrites, 8);
          assert.equal(res.okCsv, true);
          assert.equal(res.handleAfterCsv, 'data.csv');
          assert.equal(res.dirtyAfterCsv, false);
          assert.deepEqual(res.suggestedNames, [
            'data_edited.csv',
            'data.tsv',
            'data_edited_2.csv',
            'data_edited_3.csv',
            'turnixveloxfield-export.csv',
          ]);
          assert.equal(res.abortOk, false);
          assert.equal(res.dirtyAfterAbort, true);
          assert.equal(res.dlOk, true);
          assert.equal(res.capturedDownloadName, 'data_edited.csv');
          assert.equal(res.sameOk, true);
          assert.deepEqual(res.callOrder, ['picker', 'pin', 'createWritable']);
          assert.equal(res.dirtyHandlelessCrossFmt, true);
          assert.equal(res.dirtyBlankCrossFmt, true);
        });

        await test('App UI (CDP): real Web Workers split and concat physical formula cells based on evaluated vs plain-text state', async () => {
          const res = await evalJs(`(async () => {
            const app = window.__veloxApp;
            const s = app.store;

            // 1. Formula-enabled (number) column: split on evaluated value (including insertColumn shift)
            const rows1 = ['num,txt'];
            for (let r = 0; r < 32; r++) {
              rows1.push(r === 0 ? '5,ok' : (r % 2 === 1 ? '=A1*2.5,=raw' : '=5+5,even'));
            }
            await app.openLocalFile(new File([rows1.join('\\n') + '\\n'], 'eval_split.csv', { type: 'text/csv' }), null);
            await s._indexingPromise;
            s.insertColumn(0, 'lead');
            s._pageCache.clear();
            const splitNoMatch = await s.splitColumn(1, { separator: '*', wholeCol: true });
            const splitOk = await s.splitColumn(1, { separator: '.', replaceSource: false, wholeCol: true });
            const splitCells = await s.readRangeCells(0, 2, 3, 3);
            const splitExport = await (await s.exportCsv()).blob.text();

            // 2. Plain-text ([T]) column: split on raw unevaluated input
            await app.openLocalFile(new File([rows1.join('\\n') + '\\n'], 'raw_split.csv', { type: 'text/csv' }), null);
            await s._indexingPromise;
            await s.setColumnType(0, 'string');
            s._pageCache.clear();
            const rawNoMatch = await s.splitColumn(0, { separator: '9', wholeCol: true });
            const rawSplitDot = await s.splitColumn(0, { separator: '.', replaceSource: false, wholeCol: true });
            const rawSplitDotCells = await s.readRangeCells(0, 1, 2, 2);
            s.undo();
            const rawSplitOk = await s.splitColumn(0, { separator: '*', replaceSource: false, wholeCol: true });
            const rawSplitCells = await s.readRangeCells(0, 1, 2, 2);

            // 3. Mixed evaluated + plain-text whole-column concat (with insertColumn shift + undo/redo)
            await app.openLocalFile(new File([rows1.join('\\n') + '\\n'], 'mix_concat.csv', { type: 'text/csv' }), null);
            await s._indexingPromise;
            s.insertColumn(0, 'lead');
            s._pageCache.clear();
            await s.concatColumns(1, 2, { separator: '|', headerName: 'joined', replaceSource: false, wholeCol: true });
            const concatEvalCells = await s.readRangeCells(0, 3, 2, 3);
            s.undo();
            const colCountAfterUndo = s.getDataColCount();
            s.redo();
            const concatEvalRedo = await s.readRangeCells(0, 3, 2, 3);

            // 4. Plain-text ([T]) whole-column concat uses raw input
            await app.openLocalFile(new File([rows1.join('\\n') + '\\n'], 'raw_concat.csv', { type: 'text/csv' }), null);
            await s._indexingPromise;
            await s.setColumnType(0, 'string');
            s._pageCache.clear();
            await s.concatColumns(0, 1, { separator: '|', headerName: 'joined', replaceSource: false, wholeCol: true });
            const concatRawCells = await s.readRangeCells(0, 2, 2, 2);

            return {
              workers: s._pool.supported,
              splitNoMatch,
              splitOk,
              splitCells,
              splitExportFirstLines: splitExport.split('\\n').slice(0, 4),
              rawNoMatch,
              rawSplitDot,
              rawSplitDotCells,
              rawSplitOk,
              rawSplitCells,
              concatEvalCells,
              colCountAfterUndo,
              concatEvalRedo,
              concatRawCells,
            };
          })()`);
          assert.equal(res.workers, true);
          assert.deepEqual(res.splitNoMatch, { splitCount: 0, noMatch: true });
          assert.deepEqual(res.splitOk, { atCol: 2, splitCount: 2, mode: 'insert', splitMode: 'separator' });
          assert.deepEqual(res.splitCells, [['5', ''], ['12', '5'], ['10', ''], ['12', '5']]);
          assert.deepEqual(res.splitExportFirstLines, [
            'lead,num,num 1,num 2,txt',
            ',5,5,,ok',
            ',=B1*2.5,12,5,=raw',
            ',=5+5,10,,even',
          ]);
          assert.deepEqual(res.rawNoMatch, { splitCount: 0, noMatch: true });
          assert.deepEqual(res.rawSplitDot, { atCol: 1, splitCount: 2, mode: 'insert', splitMode: 'separator' });
          assert.deepEqual(res.rawSplitDotCells, [['5', ''], ['=A1*2', '5'], ['=5+5', '']]);
          assert.deepEqual(res.rawSplitOk, { atCol: 1, splitCount: 2, mode: 'insert', splitMode: 'separator' });
          assert.deepEqual(res.rawSplitCells, [['5', ''], ['=A1', '2.5'], ['=5+5', '']]);
          assert.deepEqual(res.concatEvalCells, [['5|ok'], ['12.5|=raw'], ['10|even']]);
          assert.equal(res.colCountAfterUndo, 3);
          assert.deepEqual(res.concatEvalRedo, [['5|ok'], ['12.5|=raw'], ['10|even']]);
          assert.deepEqual(res.concatRawCells, [['5|ok'], ['=A1*2.5|=raw'], ['=5+5|even']]);
        });
      }
    );
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
