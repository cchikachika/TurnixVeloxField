# TurnixVeloxField

**English** | [日本語](README.ja.md) | [繁體中文（香港）](README.zh-HK.md)

An air-gapped, GPU-accelerated, single-file CSV and TSV editor (also imports Markdown tables; no `.xlsx` or binary spreadsheet files).
One HTML file. No server, no install, no network, no telemetry.

Landing page: https://cchikachika.github.io/TurnixVeloxField/
Download: https://github.com/cchikachika/TurnixVeloxField/releases/latest

> The big paid spreadsheet is trash. The big free one is the ultimate trash. That is why I made this. (cchikachika, author)

> [!WARNING]
> **This is a vibe-coded project. It comes with NO WARRANTY of any kind.**
>
> The code was written largely by AI coding agents under human direction ("vibe coding").
> It has automated tests, but it has not been professionally reviewed, and the code has not been reviewed line by line by a human.
> It is provided **"AS IS"**, without warranty of any kind, express or implied, including but not
> limited to merchantability, fitness for a particular purpose, and non-infringement.
> The authors are not liable for any data loss, corruption, or other damage arising from its use.
> **Keep backups of any file you open with it.**

![Main grid](docs/assets/grid-light.png)

## Quick start

1. Download `TurnixVeloxField.html` from the [Releases page](https://github.com/cchikachika/TurnixVeloxField/releases/latest).
2. Double-click it. It opens in your browser straight from `file://`.
3. Open a CSV / TSV / Markdown file, or play with the built-in 100K-row synthetic dataset.

Use a Chromium-based browser (Chrome, Edge, etc.). WebGPU is used when available, with a WebGL2 fallback.
Saving uses the File System Access API (Chromium) when available, with a download fallback.

## Highlights

### No server, no Docker nonsense.
The whole app is a single HTML file of about 2.2 MB. No server to run, no Docker image to pull, no runtime to install, no account to create. Zero npm dependencies.

![Blank sheet](docs/assets/blank.png)

### Lazy load, no 1,048,576-row cap
Files are read in slices on demand. Jump straight to row 5,000,000 of the built-in 5M-row dataset; the status bar shows only 0.4 MB of 470 MB held in RAM.

> Note: once uncompressed in memory, data can sometimes take up more space than the raw file.

![Row 5,000,000](docs/assets/row5m.png)

### GPU sort
Multi-level sort, including by string length, running as a WebGPU bitonic sort with a WebGL2 fallback.

![Custom sort](docs/assets/sort-modal.png)

### Tensor builder
Select a block with labels on the top row and left column, and fill it with every pairing (row + column, column + row, add, multiply). Size and RAM estimate shown before anything is written.

![Tensor builder](docs/assets/tensor-builder.png)

### Non-destructive view
Values are shown exactly as stored. Leading zeros, trailing zeros, and long IDs are never reformatted, rounded, or turned into scientific notation.

![Raw values](docs/assets/raw-view.png)

### BigInt support
Integers and decimals beyond 15 digits use BigInt arithmetic, so sums stay exact. Fill series also count up long IDs without losing a digit.

![Exact BigInt sums](docs/assets/bigint.png)

### The creation and annihilation operator chick
Named after the ladder operators of quantum mechanics, the chick sits on a ladder in the corner of the grid. When you clear, cut, or de-duplicate, it annihilates exactly those cells with an eye laser.

![Chick eye laser](docs/assets/chick-laser.png)

### The Minkowski field chick
Named after the flat spacetime of special relativity, this light-cone sprinter runs along the scrollbar thumb while you scroll, and rests about 0.2 seconds after you stop.

![Scrolling chick](docs/assets/scroll-chick.png)

### The quantum field chick
In the bottom-right corner of empty grid space, a watermark chick bathes in quantum vacuum foam (`<0|a a†|0>`) inside a virtual-particle loop. It is drawn on the bottom GPU layer, so non-empty cells naturally cover it whenever data reaches that corner.

<img src="docs/assets/quantum-chick.svg" alt="Quantum field chick" width="96" height="96">

## Features

**Performance**
- Lazy `Blob.slice` paging with a 20 MB page cache; large files are never fully loaded into memory.
- 4 Web Workers for indexing, plus WebGPU bitonic sort.
- GPU grid renderer (WebGPU / WebGL2) with a glyph atlas.
- Built-in synthetic datasets: 100K / 1M / 5M rows.

**Editing**
- Formula engine: `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `COUNTA`, `MEDIAN`, `VAR`, `STDEV`, `ROUND`, with exact decimal arithmetic up to 15+ digits.
- Plain-text columns (`[T]`) never evaluate `=`.
- Undo / Redo and a history timeline with cell-level diffs.
- Drag to reorder rows and columns (long press).
- Header row / data row toggle (headerless mode).
- IME input: Japanese, Cangjie, Quick.

**Data tools**
- Multi-level custom sort, including sort by string length (Unicode code points).
- AutoFilter with value counts, and global search.
- Split column by separator, first k / last k characters, or every k characters (negative k counts from the end).
- Concatenate columns; change case (8 modes).
- Unique rows, with an optional occurrence count column.
- Tensor builder (Cartesian product).
- Paste special: transpose, or stretch in Z / N order with blank skipping.
- Copy as CSV, TSV, Markdown table, or HTML table.

**Files**
- Input: plain-text RFC 4180 CSV, TSV, and Markdown tables (no `.xlsx` or binary spreadsheet formats).
- No newlines inside cells: in-cell line breaks are permanently disabled and converted to a single line on import.
- Output: `\n` line endings only.
- Save always opens "Save As" with a new suggested filename (such as `name_edited.csv`) so your original file is never silently overwritten.

**Look**
- Hand-drawn SVG icons and chick mascots.
- Dark mode (experimental, not yet tested).

## Screenshots

| | |
|---|---|
| ![AutoFilter](docs/assets/autofilter.png) | ![Main grid](docs/assets/grid-light.png) |

All screenshots are generated from the built-in synthetic dataset.

### Right-click menu

| | |
|---|---|
| ![Copy submenu](docs/assets/menu-copy.png) | ![Paste submenu](docs/assets/menu-paste.png) |
| Copy as CSV / TSV / Markdown / HTML, unique rows, concatenate, tensor builder | Paste transposed, skip blanks, paste as row / column (Z / N order), split column, change case |

## Security and privacy

- Zero network APIs: `fetch`, `XMLHttpRequest`, and `WebSocket` are locked. Verified: 0 external requests.
- No `localStorage`, `sessionStorage`, or `IndexedDB`.
- No clipboard read API, no directory picker.
- Strict CSP with `no-referrer` (omits `'unsafe-eval'` and `'wasm-unsafe-eval'`).
- The build script runs an Air-Gap Gate that fails the build if network code is found.

### Why no AVX-family SIMD or JIT

TurnixVeloxField does not support AVX-family CPU SIMD (AVX / AVX2 / AVX-512), WebAssembly, or runtime JIT code generation for three technical reasons:

1. **No non-human-readable bytecode.** Everything inside `TurnixVeloxField.html` — HTML, CSS, JavaScript, and GPU shaders — is plain text you can read and audit directly in View Source, with no opaque WebAssembly or native binary blobs.
2. **No dynamic code evaluation at runtime.** The Content Security Policy omits `'unsafe-eval'` and `'wasm-unsafe-eval'`, blocking `eval()`, `new Function()`, and runtime bytecode compilation. Formulas run through a fixed recursive-descent parser instead of compiling expressions at runtime.
3. **Browser sandbox and CPU portability.** A `file://` browser tab exposes no raw x86 AVX intrinsics, so the same single HTML file runs identically on x86-64 and ARM (including Apple Silicon) and in hardened JIT-disabled browser modes — offloading parallel work to WebGPU / WebGL2 shaders and Web Workers instead.

## Benchmarks

Built-in 1,000,000-row and 5,000,000-row datasets (the larger one is well past the 1,048,576-row limit of the best-known desktop spreadsheet).

**Test environment**

- OS: Windows 10
- Browser: Vivaldi (Chromium 152)
- CPU: AMD Ryzen, 16 threads
- Memory: 32 GB
- GPU: NVIDIA GeForce RTX 5080
- Compute backend: WebGPU, 16 workers
- Dataset: built-in generator, 10 columns
- Method: median of 5 runs
- Network: 0 external requests

Generate-and-index times are upper bounds. Results vary with hardware, browser and drivers.

| Operation | 5M rows | 1M rows |
|---|---|---|
| Generate and index (470 MB / 98 MB) | ≤ 1.5 s | ≤ 1.0 s |
| Sort, 2 columns | 2.64 s | 0.46 s |
| Sort, 1 column | 0.90 s | 0.20 s |
| Search | 0.75 s | 0.19 s |
| Value counts | 0.73 s | 0.16 s |
| Filter | 0.75 s | 0.17 s |
| Full CSV export | 11.1 s | 2.3 s |

To measure on your own machine with hardware acceleration (Python 3.8+, standard library only, uses your installed Chrome / Edge):

```sh
python3 scripts/benchmark.py            # 5,000,000 rows, median of 3 runs
python3 scripts/benchmark.py --help     # --rows, --repeat, --export, --json, --browser
```

## Build from source

Requires Node.js 18+. No npm dependencies.

```sh
node scripts/build-standalone.mjs      # writes TurnixVeloxField.html
node scripts/generate-sample.mjs       # optional: writes sample CSVs to samples/
node scripts/verify-e2e.mjs            # optional: headless Chrome E2E + benchmarks
```

`verify-e2e.mjs` needs a local Chrome (`CHROME_BIN` to override the path).

## Project layout

```
web/index.html          app shell
web/css/styles.css      styles
web/js/app.js           UI, editing, formulas, tools
web/js/lazy-store.js    lazy paged data store
web/js/csv-slice-parser.js
web/js/worker-task.js   Web Worker indexing
web/js/gpu-renderer.js  WebGPU / WebGL2 grid renderer
web/js/gpu-compute.js   WebGPU sort
web/js/glyph-atlas.js
scripts/                build, sample generator, E2E
docs/                   GitHub Pages landing page
```

## Fonts

TurnixVeloxField does not bundle or download any font files. It only requests the following fonts from the system by name and uses them when installed: Noto Sans CJK (HK / JP), Inter, and JetBrains Mono (all under the SIL Open Font License 1.1). Noto is a trademark of Google LLC. If they are not installed, the system default fonts are used.
[SIL Open Font License 1.1](https://openfontlicense.org/)

## Disclaimer

Vibe-coded. No warranty. Use at your own risk, and keep backups.
