#!/usr/bin/env python3
"""TurnixVeloxField benchmark: run it on your own machine to get real numbers.

It opens TurnixVeloxField.html in your installed Chromium-based browser
(Chrome, Edge, Brave, Vivaldi, Chromium) with a throw-away profile, generates the
built-in synthetic dataset (5,000,000 rows by default), then times the
same operations shown on the landing page.

Only the Python standard library is used. Python 3.8 or newer.

    python3 scripts/benchmark.py                 # 5M rows, visible window
    python3 scripts/benchmark.py --rows 1000000  # 100000 / 1000000 / 5000000
    python3 scripts/benchmark.py --repeat 5 --export --json result.json
    python3 scripts/benchmark.py --browser "C:\\Path\\To\\msedge.exe"

Keep the browser window in front and leave the machine alone while it runs.
A visible window is the default because headless mode may fall back to a
software GPU. The profile is deleted afterwards. Nothing leaves your machine.
"""
import argparse
import base64
import json
import os
import platform
import shutil
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
T_START = time.perf_counter()


def log(msg):
    print(f'[{time.perf_counter() - T_START:7.1f}s] {msg}', flush=True)
GEN_BUTTON = {100_000: 'btn-gen-100k', 1_000_000: 'btn-gen-1m', 5_000_000: 'btn-gen-5m'}


# ---------------------------------------------------------------- browser ---
def find_browser():
    cands = []
    sysname = platform.system()
    if sysname == 'Windows':
        for base in (os.environ.get('PROGRAMFILES'), os.environ.get('PROGRAMFILES(X86)'), os.environ.get('LOCALAPPDATA')):
            if not base:
                continue
            cands += [
                Path(base, 'Google/Chrome/Application/chrome.exe'),
                Path(base, 'Microsoft/Edge/Application/msedge.exe'),
                Path(base, 'BraveSoftware/Brave-Browser/Application/brave.exe'),
                Path(base, 'Chromium/Application/chrome.exe'),
                Path(base, 'Vivaldi/Application/vivaldi.exe'),
            ]
    elif sysname == 'Darwin':
        for app in ('Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi'):
            cands.append(Path('/Applications', f'{app}.app', 'Contents/MacOS', app))
            cands.append(Path.home() / 'Applications' / f'{app}.app' / 'Contents/MacOS' / app)
    for name in ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
                 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', 'vivaldi', 'vivaldi-stable', 'chrome', 'msedge'):
        p = shutil.which(name)
        if p:
            cands.append(Path(p))
    for c in cands:
        if c.exists():
            return str(c)
    return None


def devtools(port, path, method='GET', timeout=5):
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read().decode()
    return json.loads(body) if body.strip().startswith(('{', '[')) else body


def open_tab(port, url):
    # Open our own tab. Never reuse an existing target: in Vivaldi (and some
    # other browsers) the browser UI itself is a "page" target.
    q = urllib.parse.quote(url, safe='')
    try:
        return devtools(port, f'/json/new?{q}', 'PUT', 15)
    except urllib.error.HTTPError as e:
        if e.code in (404, 405):
            return devtools(port, f'/json/new?{q}', 'GET', 15)
        raise


def page_targets(port):
    try:
        return [t for t in devtools(port, '/json/list')
                if t.get('type') == 'page' and t.get('webSocketDebuggerUrl')
                and not t.get('url', '').startswith(('chrome-extension://', 'devtools://'))]
    except OSError:
        return []


def responsive(target, timeout=4):
    cdp = CDP(target['webSocketDebuggerUrl'])
    try:
        if cdp.ev('1 + 1', timeout) == 2:
            return cdp
    except (TimeoutError, OSError, RuntimeError):
        pass
    cdp.close()
    return None


def attach_app(port, url, limit=90):
    """Open the app in a new foreground tab and return a live DevTools session.

    Vivaldi (and possibly other Chromium browsers) never loads a tab that is
    created before its window UI is ready, or that stays in the background,
    and a session attached to such a tab never answers. Tested sequence:
    give the UI a few seconds, open a new tab, wait, activate it, attach.
    Every step retries and logs.
    """
    log('  giving the browser window 4 s to finish starting ...')
    time.sleep(4)
    end = time.time() + limit
    tab, opened, n = None, 0, 0
    while time.time() < end:
        n += 1
        if tab is None or (time.time() - opened > 20):
            log('  opening a new tab with the app')
            try:
                tab = open_tab(port, url)
                opened = time.time()
                time.sleep(2)
            except Exception as e:
                log(f'  could not open a tab: {e}')
                time.sleep(1.5)
                continue
        try:
            devtools(port, f"/json/activate/{tab['id']}")
            log(f"  activated tab {tab['id'][:8]}")
        except Exception as e:
            log(f'  could not activate the tab: {e}')
        cands = [t for t in page_targets(port) if t.get('id') == tab['id']]
        cands += [t for t in page_targets(port)
                  if t.get('url', '').startswith(url) and t.get('id') != tab['id']]
        for t in cands:
            cdp = responsive(t)
            if cdp:
                log(f"  tab {t['id'][:8]} answered")
                if not cdp.ev('location.href', 10).startswith(url):
                    cdp.send('Page.navigate', {'url': url}, 30)
                return cdp
        log(f'  tab not answering yet (try {n})')
        time.sleep(1.5)
    sys.exit('No browser tab answered DevTools within 90 s. Close every window of this browser and retry, or try another browser with --browser.')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


# -------------------------------------------- minimal WebSocket (RFC 6455) ---
class WS:
    def __init__(self, url, timeout=600):
        u = urllib.parse.urlparse(url)
        self.sock = socket.create_connection((u.hostname, u.port or 80), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f'GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\n'
               f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n')
        self.sock.sendall(req.encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError('WebSocket handshake failed')
            buf += chunk
        if b' 101 ' not in buf.split(b'\r\n', 1)[0]:
            raise ConnectionError(buf.split(b'\r\n', 1)[0].decode(errors='replace'))
        self.rest = buf.split(b'\r\n\r\n', 1)[1]

    def _recv(self, n):
        while len(self.rest) < n:
            chunk = self.sock.recv(max(65536, n - len(self.rest)))
            if not chunk:
                raise ConnectionError('WebSocket closed')
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def send(self, text):
        data = text.encode()
        head = bytearray([0x81])
        n = len(data)
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126); head += struct.pack('>H', n)
        else:
            head.append(0x80 | 127); head += struct.pack('>Q', n)
        mask = os.urandom(4)
        self.sock.sendall(bytes(head) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv(self):
        msg = b''
        while True:
            b0, b1 = self._recv(2)
            op, n = b0 & 0x0F, b1 & 0x7F
            if n == 126:
                n = struct.unpack('>H', self._recv(2))[0]
            elif n == 127:
                n = struct.unpack('>Q', self._recv(8))[0]
            payload = self._recv(n)
            if op == 0x9:      # ping -> pong
                self.sock.sendall(bytes([0x8A, 0x80 | len(payload)]) + b'\0\0\0\0' + payload)
                continue
            if op == 0x8:
                raise ConnectionError('WebSocket closed by browser')
            msg += payload
            if b0 & 0x80:
                return msg.decode()


class CDP:
    def __init__(self, ws_url):
        self.ws = WS(ws_url)
        self.id = 0

    def send(self, method, params=None, timeout=60):
        self.id += 1
        mid = self.id
        self.ws.sock.settimeout(timeout)
        self.ws.send(json.dumps({'id': mid, 'method': method, 'params': params or {}}))
        try:
            while True:
                m = json.loads(self.ws.recv())
                if m.get('id') == mid:
                    if 'error' in m:
                        raise RuntimeError(f"{method}: {m['error']}")
                    return m.get('result', {})
        except socket.timeout:
            raise TimeoutError(f'The browser did not answer {method} within {timeout} s') from None

    def close(self):
        try:
            self.ws.sock.close()
        except OSError:
            pass

    def ev(self, expr, timeout=60):
        r = self.send('Runtime.evaluate', {'expression': expr, 'returnByValue': True, 'awaitPromise': True}, timeout)
        if 'exceptionDetails' in r:
            raise RuntimeError(json.dumps(r['exceptionDetails'])[:400])
        return r.get('result', {}).get('value')


# -------------------------------------------------------------- benchmark ---
STATS_JS = ("(() => { try { const s = window.__veloxApp.store; const r = s.getRuntimeStats(); "
            "return { rows: s.getTotalPhysicalRows(), idx: r.isIndexing, bytes: r.totalBytes, workers: r.workerCount }; } "
            "catch (e) { return null; } })()")

ENV_JS = """(async () => {
  const out = { userAgent: navigator.userAgent, cores: navigator.hardwareConcurrency, deviceMemoryGB: navigator.deviceMemory || null };
  try { const gl = document.createElement('canvas').getContext('webgl2'); const x = gl && gl.getExtension('WEBGL_debug_renderer_info');
        out.webgl2Renderer = gl ? (x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : null; } catch (e) { out.webgl2Renderer = null; }
  try { const a = navigator.gpu && await navigator.gpu.requestAdapter(); const i = a && (a.info || (a.requestAdapterInfo && await a.requestAdapterInfo()));
        out.webgpu = a ? [i && i.vendor, i && i.architecture, i && i.description].filter(Boolean).join(' / ') || 'available' : 'unavailable'; } catch (e) { out.webgpu = 'unavailable'; }
  const b = document.getElementById('status-gpu-badge'); out.appBackend = b ? b.textContent.trim() : null;
  return out; })()"""

OPS = [
    ('Sort, 2 columns', 'sort2', "window.__veloxApp.store.applySort([{ col: 2, dir: 'asc' }, { col: 8, dir: 'desc' }])", "window.__veloxApp.store.applySort([])"),
    ('Sort, 1 column', 'sort1', "window.__veloxApp.store.applySort([{ col: 8, dir: 'desc' }])", "window.__veloxApp.store.applySort([])"),
    ('Global search', 'search', "window.__veloxApp.store.setGlobalSearch('Display Hub 4K')", "window.__veloxApp.store.clearAllFilters()"),
    ('Value counts', 'facets', "window.__veloxApp.store.getColumnFacets(2, { limit: 50 })", None),
    ('Filter (value + condition)', 'filter', "window.__veloxApp.store.applyFilters({ 2: { allowedValues: ['Asia-Pacific'], includeBlanks: false }, 8: { condition: { op: 'gt', value: '1000' } } }, '')", "window.__veloxApp.store.clearAllFilters()"),
]


def wait_for(cdp, pred, timeout, step=0.1, what='the app'):
    end = time.time() + timeout
    last = 0
    while time.time() < end:
        try:
            s = cdp.ev(STATS_JS, 20)
        except TimeoutError:
            log(f'  waiting for {what}: page busy, no answer in 20 s')
            continue
        if s and pred(s):
            return s
        if time.time() - last >= 1:
            last = time.time()
            if s:
                log(f"  waiting for {what}: {s['rows']:,} rows, indexing={s['idx']}, {(s['bytes'] or 0) / 1048576:.0f} MB")
            else:
                log(f'  waiting for {what}: app not ready yet')
        time.sleep(step)
    raise TimeoutError(f'timed out waiting for {what}')


def fmt_s(ms):
    return f'{ms / 1000:.2f} s' if ms >= 1000 else f'{ms:.0f} ms'


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--rows', type=int, default=5_000_000, choices=sorted(GEN_BUTTON))
    ap.add_argument('--repeat', type=int, default=3, help='runs per operation (median is reported)')
    ap.add_argument('--app', default=str(ROOT / 'TurnixVeloxField.html'), help='path to TurnixVeloxField.html')
    ap.add_argument('--browser', default=None, help='path to a Chromium-based browser executable')
    ap.add_argument('--headless', action='store_true', help='run headless (may use a software GPU)')
    ap.add_argument('--export', action='store_true', help='also time a full CSV export')
    ap.add_argument('--json', default=None, help='write raw results to this JSON file')
    ap.add_argument('--flag', action='append', default=[], help='extra browser flag (repeatable)')
    a = ap.parse_args()

    app = Path(a.app).resolve()
    if not app.exists():
        sys.exit(f'App not found: {app}\nDownload TurnixVeloxField.html from the release page and pass --app.')
    browser = a.browser or find_browser()
    if not browser:
        sys.exit('No Chromium-based browser found. Pass --browser /path/to/chrome')

    log(f'Python {platform.python_version()} on {platform.system()} {platform.release()}')
    log(f'App:     {app}')
    log(f'Browser: {browser}')
    port = free_port()
    profile = tempfile.mkdtemp(prefix='tvf-bench-')
    args = [browser, f'--remote-debugging-port={port}', f'--user-data-dir={profile}', '--no-first-run',
            '--no-default-browser-check', '--disable-extensions', '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
            '--window-size=1440,900', *a.flag, 'about:blank']
    if a.headless:
        args.insert(1, '--headless=new')
    log(f"Launching browser ({'headless' if a.headless else 'visible window'}), DevTools port {port}")
    log(f'Temporary profile: {profile}')
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    result = {'rows': a.rows, 'repeat': a.repeat, 'browser': browser, 'headless': a.headless,
              'os': f'{platform.system()} {platform.release()} ({platform.machine()})',
              'cpu': platform.processor() or platform.machine()}
    try:
        log('Connecting to the browser ...')
        ver = None
        for i in range(150):
            if proc.poll() is not None:
                sys.exit(f'The browser exited right away (code {proc.returncode}). Close all of its windows, or pass a different --browser.')
            try:
                ver = devtools(port, '/json/version')
                break
            except OSError:
                pass
            if i and i % 10 == 0:
                log(f'  still connecting ({i // 5} s)')
            time.sleep(0.2)
        if not ver:
            sys.exit('Could not reach the browser DevTools port. Close all windows of this browser and retry.')
        log(f"Connected to {ver.get('Browser', 'browser')}")
        log('Finding a live tab and opening the app ...')
        cdp = attach_app(port, app.as_uri())
        log('Attached to the tab. Waiting for the app to start ...')
        wait_for(cdp, lambda s: s['rows'] > 0 and s['idx'] is False, 120, 0.2, 'the app to load')
        log('App loaded. Settling for 2 s ...')
        time.sleep(2)

        log(f'Generating {a.rows:,} rows (this is the slow part for 5M) ...')
        btn = GEN_BUTTON[a.rows]
        t0 = time.perf_counter()
        cdp.ev(f"document.getElementById('{btn}').click()")
        time.sleep(0.3)
        cdp.ev("(() => { const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent && "
               f"/^(Generate|Discard|Proceed|Continue)/i.test(x.textContent.trim()) && x.id !== '{btn}'); if (b) b.click(); }})()")
        s = wait_for(cdp, lambda s: s['rows'] >= a.rows, 900, 0.1, 'generation')
        first = (time.perf_counter() - t0) * 1000
        s = wait_for(cdp, lambda s: s['rows'] >= a.rows and s['idx'] is False, 1800, 0.1, 'indexing')
        ready = (time.perf_counter() - t0) * 1000
        result.update(firstRowsMs=round(first), fullyIndexedMs=round(ready), bytes=s['bytes'], workers=s['workers'])
        print(f'  first rows      {fmt_s(first)}')
        print(f"  fully indexed   {fmt_s(ready)}  ({s['bytes'] / 1048576:.0f} MB, {s['workers']} workers)", flush=True)
        time.sleep(1.5)

        log('Reading GPU / browser info ...')
        result['env'] = cdp.ev(ENV_JS, 30)
        log(f"  WebGL2 renderer: {result['env'].get('webgl2Renderer')}")
        log(f"  WebGPU adapter:  {result['env'].get('webgpu')}")
        ops = {}
        for label, key, expr, reset in OPS:
            runs = []
            for n in range(a.repeat):
                log(f'{label}: run {n + 1}/{a.repeat} ...')
                t = time.perf_counter()
                cdp.ev(expr, 1800)
                runs.append((time.perf_counter() - t) * 1000)
                log(f'  done in {fmt_s(runs[-1])}')
                if reset:
                    cdp.ev(reset)
                time.sleep(0.3)
            ops[key] = {'label': label, 'runsMs': [round(x, 1) for x in runs], 'medianMs': round(statistics.median(runs), 1)}
            print(f'  {label:<27} {fmt_s(statistics.median(runs))}  (runs: {", ".join(fmt_s(x) for x in runs)})', flush=True)
        if a.export:
            log('Full CSV export ...')
            t = time.perf_counter()
            cdp.ev("(async () => { const e = await window.__veloxApp.store.exportCsv({ filteredOnly: false }); return e.rowsExported; })()", 3600)
            ops['export'] = {'label': 'Full CSV export', 'runsMs': [round((time.perf_counter() - t) * 1000, 1)]}
            ops['export']['medianMs'] = ops['export']['runsMs'][0]
            print(f"  {'Full CSV export':<27} {fmt_s(ops['export']['medianMs'])}")
        result['ops'] = ops
        result['externalRequests'] = cdp.ev("performance.getEntriesByType('resource').filter((e) => !/^(data|blob|file):/.test(e.name)).length")
        result['env']['appBackend'] = cdp.ev("(document.getElementById('status-gpu-badge') || {}).textContent || null")
    finally:
        log('Closing the browser and deleting the temporary profile ...')
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(profile, ignore_errors=True)

    env = result['env']
    print('\nEnvironment')
    for k, v in (('OS', result['os']), ('CPU', f"{result['cpu']}, {env.get('cores')} logical cores"),
                 ('Browser', env.get('userAgent')), ('WebGL2 renderer', env.get('webgl2Renderer')),
                 ('WebGPU adapter', env.get('webgpu')), ('App GPU backend', env.get('appBackend')),
                 ('External requests', result['externalRequests'])):
        print(f'  {k:<18} {v}')
    if env.get('webgl2Renderer') and any(w in env['webgl2Renderer'] for w in ('SwiftShader', 'llvmpipe', 'Software')):
        print('\n  WARNING: the browser is using a software renderer. Enable hardware acceleration and rerun without --headless.')

    print(f"\nMarkdown ({a.rows:,} rows, median of {a.repeat})\n")
    print('| Operation | Time |\n|---|---|')
    print(f"| First rows visible | {fmt_s(result['firstRowsMs'])} |")
    print(f"| Fully indexed | {fmt_s(result['fullyIndexedMs'])} |")
    for v in result['ops'].values():
        print(f"| {v['label']} | {fmt_s(v['medianMs'])} |")
    if a.json:
        Path(a.json).write_text(json.dumps(result, indent=2))
        print(f'\nSaved {a.json}')


if __name__ == '__main__':
    main()
