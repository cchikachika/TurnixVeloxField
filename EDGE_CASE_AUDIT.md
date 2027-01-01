# Edge-Case & IO Audit Catalog

This document catalogs all **382** reproduction-backed edge-case and file IO bugs fixed in TurnixVeloxField, the Safe Always-Save-As persistence policy, the preserved design invariants, and the standalone regression test suite. Entries are grouped strictly by technical domain and subsystem.

## 1. Domain Summary

| Domain | Source Files | Subsystems Covered | Bugs Fixed |
| --- | --- | --- | ---: |
| 1. CSV Parser, Exact Math, Sort Comparators & Formula Engine | `web/js/csv-slice-parser.js` | Quoted field spans, 8 MB truncation & UTF-8 byte matching, inline `OR`/`AND` & date/boolean filters, NFD case transforms, exact decimal/BigInt comparators, formula evaluator & reference transformers | 75 |
| 2. Lazy Paged Store, Worker Parity, History Diff & Undo | `web/js/lazy-store.js`, `web/js/worker-task.js` | 20 MB LRU page cache, virtual tail & sparse bitmaps, multi-worker sort/merge/facets/dedupe/split, physical & `concatSpec` formula lineage, cold-page deps, formula auto-type, atomic undo & Myers/Mode-A/B history diff | 138 |
| 3. File IO, Format Round-Trips, Encoding, Rollback & Blob Pinning | `web/js/lazy-store.js`, `web/js/app.js` | CSV/TSV/Markdown import/export & escaping, encoding auto-detection & chunk straddles, binary guards, late-rejected session rollback & concurrent open races, `>64 MB` live-file pinning, Save dirty-state | 48 |
| 4. Application UI State, Smart Clipboard, Interactive Tools & Modals | `web/js/app.js`, `web/css/styles.css`, `web/index.html` | Dataset lifecycle, inline/header/formula-bar editors, IME & popovers, smart clipboard & HTML/MD reconciliation, copy/cut formula relocation, stretch/transpose paste, autofill, BigInt Tensor Builder, AutoFilter, search, sort, selection capture & history diff UI | 91 |
| 5. WebGPU Compute Sort, GPU Renderer, Glyph Atlas, Standalone Build & Air-Gap Security | `web/js/gpu-compute.js`, `web/js/gpu-renderer.js`, `web/js/glyph-atlas.js`, `scripts/build-standalone.mjs`, `web/js/app.js` | WGSL bitonic sort compilation & key extraction, WebGL2/WebGPU/Canvas2D renderer & `±1e308` viz, grapheme/CJK glyph atlas & eviction, bundler escaping, strict CSP, network lockdown & XSS/prototype-pollution guards | 30 |
| **Total** | | | **382** |

### Preserved Design Invariants

None of the following intentional behaviors were altered:

- **Line endings:** RFC 4180 CSV/TSV/Markdown output uses LF (`\n`) only.
- **Single-line cells:** In-cell newlines are permanently disabled and flattened to `' '` on import via `flattenCellLineBreaks`.
- **Plain-text columns:** Columns typed as `string` (`[T]`) never evaluate leading `=` formulas.
- **Non-destructive raw values:** Leading zeros (`007`), trailing decimal zeros (`1.50`), and `>15`-digit integers stay unrounded as stored.
- **Air-gap security:** Single-file standalone HTML (`TurnixVeloxField.html` / `docs/app.html`) with strict CSP, zero external network requests, zero `eval` / `new Function`, zero WebAssembly, and zero persistent web storage.
- **Preserved visual design & art:** Visual styling, layout choices, branding, and `docs/assets/**` were preserved without redesigns.

## 2. Safe Always-Save-As IO Persistence Policy

To prevent accidental destructive overwrites of opened source files, silent in-place saving was replaced with a Safe Always-Save-As flow in `web/js/app.js` (`buildSuggestedSaveName`, `saveCsvFile`), documented in `README.md`, `README.zh-HK.md`, and `README.ja.md`:

- `saveCsvFile()` / `Ctrl+S` never writes directly to `state.activeFileHandle`.
- When `window.showSaveFilePicker` is available, it always opens the picker with a distinct suggested filename:
  - Same-format named files append `_edited` or increment `_edited_N` (`data.csv` -> `data_edited.csv` -> `data_edited_2.csv` -> `data_edited_3.csv`).
  - Cross-format saves switch extensions (`data.csv` -> `data.tsv` / `data.md`).
  - Unnamed blank sheets default to `turnixveloxfield-export.{csv,tsv,md}`.
- When the picker is unavailable or throws a non-`AbortError` exception, `<a download>` fallback also uses `suggestedName` rather than the raw original filename.
- `AbortError` cancels immediately without clearing `dirty`.
- `store.pinLiveSourceBlobIfNeeded()` still runs before `exportCsv()` and `createWritable()`, protecting lazy backing `Blob` pages if the user manually selects the originally opened file inside the OS save dialog.
- `state.activeFileHandle` and `store._fileHandle` are not overwritten by the Save As target handle.
- Cross-format saves preserve `dirty === true` (see Bug 260).

## 3. Fixed Edge-Case Bugs by Domain (1-382)

### 3.1 CSV Parser, Exact Math, Sort Comparators & Formula Engine (`web/js/csv-slice-parser.js` — Bugs 1-75)

#### CSV Record Spans, Chunk Transducer, Truncation Boundaries & UTF-8 Byte Matching

1. **[Medium] TransducerStitcher.finalize() reports maxCols = 0 for 1-row 1-col CSV without newline (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* finalize() updated maxCols only when rowsCompleted > 0 or runningDelims > 0, returning maxCols = 0 for a single-value file without a delimiter or trailing newline; scanChunkTransducer also contained a dead converged flag.
   - *Fix:* Set this.maxCols = Math.max(1, this.maxCols, this.runningDelims + 1) unconditionally in TransducerStitcher.finalize() and removed the dead converged flag from scanChunkTransducer.

2. **[Low] parseNumericBytes trims NUL and ASCII control bytes instead of whitespace (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* Checking bytes[s] <= 32 trimmed '\x00' and ASCII control characters 1..8 and 14..31, causing parseNumericBytes('\x0042\x00') to return 42 while parseNumericValue returned NaN.
   - *Fix:* Replaced the <= 32 trim condition with isAsciiWhitespace(b) matching only byte 32 and bytes 9..13.

3. **[Medium] clampStringUtf8Bytes fast-path returns UTF-16 length instead of UTF-8 byteLength (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* When str.length * 3 <= maxBytes, clampStringUtf8Bytes returned byteLength: str.length rather than the actual UTF-8 byte length, under-reporting byte size for non-ASCII and astral strings.
   - *Fix:* Changed the fast path to return byteLength: utf8ByteLength(str).

4. **[High] parseRecord bypasses MAX_CSV_FIELD_BYTES on malformed quoted-plus-trailing fields (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* parseRecord checked quoted field bytes and trailing post-quote bytes separately against MAX_CSV_FIELD_BYTES and gated appending on UTF-16 value.length, allowing fields up to 16 MB to decode with truncatedFields === 0.
   - *Fix:* Computed remaining UTF-8 budget remBytes = MAX_CSV_FIELD_BYTES - utf8ByteLength(value), clamped trailing bytes via safeUtf8SliceEnd, and incremented truncatedFields whenever combined bytes exceeded MAX_CSV_FIELD_BYTES.

5. **[Medium] Unquoted U+2028/U+2029, C0/DEL, and >8 MB fields bypass decodeField in length sort and CS filters (`web/js/worker-task.js, web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* Raw-byte loops in handleSortChunk and handleExtractSortKeys and unquoted case-sensitive byte matchers assumed unquoted bytes mapped 1:1 to decoded code points without checking for U+2028/U+2029 (0xE2), C0/DEL bytes, invalid UTF-8, or spans exceeding MAX_CSV_FIELD_BYTES.
   - *Fix:* Added zero-allocation cleanliness checks (hasUnquotedFlattenOrClampBytes, countCleanUnquotedUtf8CodePoints, and isCleanUnquotedBytes) so affected spans fall back to decodeField.

6. **[Medium] containsBytesCI drops matches when Unicode lowercasing expands UTF-8 byte length (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* containsBytesCI rejected end - start < nLen before checking isAsciiSlice, dropping 2-byte U+0130 ('I' with dot above) before decodeField when compared against its 3-byte lowercased form 'i' + U+0307.
   - *Fix:* Moved the end - start < nLen early return inside the clean ASCII unquoted fast-path so non-ASCII spans fall through to decodeField.

7. **[High] `extractFieldSpan` / `scanRecordFieldSpans` vs `parseRecord` post-quote trailing characters (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* After a closing quote, `parseRecord` appended malformed trailing bytes up to the delimiter (`"abc"def,ghi` -> `'abcdef'`, `"a" ,b` -> `'a '`, `"a"b""c,d` -> `'ab""c'`), whereas `extractFieldSpan` and `scanRecordFieldSpans` skipped and dropped them (`'abc'`, `'a'`), breaking worker search/filter/sort parity.
   - *Fix:* Updated both span scanners and `decodeField` to retain post-quote trailing bytes up to the delimiter, matching `parseRecord`.

8. **[Low] `decodeField` vs `parseRecord` off-by-one closing-quote boundary at `MAX_CSV_FIELD_BYTES` (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* `decodeField` searched `i < start + MAX_CSV_FIELD_BYTES`, missing a closing `"` exactly at `start + MAX_CSV_FIELD_BYTES` where `parseRecord` treated the field as non-truncated and appended trailing bytes.
   - *Fix:* Extended the closing-quote scan bound to `Math.min(end, start + MAX_CSV_FIELD_BYTES + 1)` and matched `parseRecord`'s trailing check.

9. **[Medium] `parseRecord` truncation trailing append and `parseCellValue` 310-digit integer mismatch (`web/js/csv-slice-parser.js`)**
   - *Root cause & trigger:* (a) When a quoted field exceeded `MAX_CSV_FIELD_BYTES` (8 MB) and `""` unescaping shrank decoded length below 8 MB, `parseRecord` appended malformed post-quote trailing characters onto the truncated middle. (b) `tokenizeFormula` accepted 310-digit integer literals (`=10^309 + 1`), while `parseCellValue` rejected `Infinity` from `parseNumericValue`, causing `=A1+1` -> `#VALUE!`.
   - *Fix:* Suppressed post-quote trailing-character append when `wasTrunc` is true, and preserved valid exact 310-digit integers in `parseCellValue`.

10. **[Low] `isCleanUnquotedBytes` / `containsBytesCS` / `equalsBytesCS` invalid UTF-8 vs `U+FFFD` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `decodeField()` replaces invalid UTF-8 byte sequences (e.g., `[0x80, 0x61, 0xFF]`) with `U+FFFD`, whereas `isCleanUnquotedBytes` allowed raw-byte comparison that failed to match `U+FFFD`.
    - *Fix:* Restricted the raw-byte fast path to valid UTF-8 / ASCII slices so invalid UTF-8 falls back to decoded string matching.

#### Filter Predicates, Boolean/Date Parsing & Unicode Text Transforms

11. **[High] Numeric filter fast-path misses >15-digit scientific comparisons and $/comma values (`web/js/worker-task.js, web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* scanFilter enabled its float64 fast path for thresholds like '1e16' and parsed raw bytes without handling '$' or ',' characters; even after disabling the fast path, parseExactDecimalParts rejected scientific notation, falling back to float64 which rounded '10000000000000001' to 1e16.
    - *Fix:* Disabled the worker num_* fast path for thresholds >= 9e15 or fields containing >15 digits, '$', ',', or quotes, and added bounded scientific-notation expansion (|exp| <= 400) to parseExactDecimalParts.

12. **[Low] parseDateValue rolls invalid calendar dates like 2024-02-30 forward to March (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Regex-matched date strings were forwarded directly to V8's Date constructor without checking actual calendar bounds, silently converting 2024-02-30 into 2024-03-01.
    - *Fix:* Validated month (1..12), leap-year-aware days-in-month, and optional hour/minute/second bounds in parseDateValue, returning NaN for invalid dates.

13. **[High] parseDateValue suffers local-vs-UTC timezone skew, NaN on ISO-like strings, and year < 100 shift (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Calling Date.parse interpreted YYYY-MM-DD as UTC while parsing YYYY-MM-DD HH:MM:SS, YYYY/MM/DD, MM/DD/YYYY, and YYYY-M-D in local time, returned NaN on DATE_ISO_RE-matched forms like 2026-01-05T9:30, and shifted two-digit-range years like 0050 to 1950.
    - *Fix:* Replaced Date.parse with direct regex-capture UTC epoch calculation using Date.UTC, setUTCFullYear for years 0..99, and explicit fractional-millisecond and timezone-offset validation.

14. **[Medium] matchFilterSpec ignores empty string inside excludedValues (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* matchFilterSpec guarded excludedValues with !isBlank, causing excludedValues containing '' to erroneously keep blank cells when includeBlanks was undefined.
    - *Fix:* Returned false when isBlank && filterSpec.includeBlanks === undefined && excluded.has('').

15. **[Medium] `matchSingleConditionObject` empty terms from inline `OR` / `AND` splitting (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Inline `split(/\s+OR\s+/)` and `split(/\s+AND\s+/)` did not discard empty terms (unlike `cond.clauses`). Trailing or leading operators (`'foo OR '`, `' OR foo'`) produced `''`, matching all rows (`contains`/`starts`/`ends`) or all blank rows (`eq`).
    - *Fix:* Filtered out empty trimmed terms after splitting.

16. **[Medium] `matchSingleConditionObject` doubled `OR` / `AND` leaked operator text (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Consuming `/\s+OR\s+/` and `/\s+AND\s+/` regexes stripped whitespace around the first operator, leaving `'OR bar'` or `'AND o'` as literal match terms.
    - *Fix:* Switched to non-consuming whitespace lookaround splits.

17. **[Medium] `matchSingleConditionObject` trailing doubled `OR` / `AND` matched literal operator (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `/(?<=\s)OR(?=\s)/` required whitespace on both sides, so `'foo OR OR'` left trailing `' OR'`, trimmed to literal `'OR'`.
    - *Fix:* Updated inline split regexes to `/(?:^|(?<=\s))OR(?=\s|$)/` and `/(?:^|(?<=\s))AND(?=\s|$)/`.

18. **[Low] `applyTextCaseTransform` omitted `\p{M}*` on NFD combining marks (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `CASE_CAMEL_BOUNDARY_1_RE`, `CASE_CAMEL_BOUNDARY_2_RE`, and `CASE_HAS_CAMEL_OR_UNDERSCORE_RE` omitted `\p{M}*`, breaking camelCase word boundaries after decomposed accents (`'cafe\u0301Latte'` in `snake`/`kebab`/`camel`/`title`).
    - *Fix:* Added `\p{M}*` after letter classes in the camelCase boundary regexes.

#### Exact Decimal Parsing & Numeric Sort Comparator Orderings

19. **[Medium] Whitespace-only cells sort ahead of non-numeric text and empty strings (`web/js/csv-slice-parser.js, web/js/worker-task.js`)**
    - *Root cause & trigger:* compareSortValues, worker string dictionary keying, and handleSortChunk numeric (edited and raw byte) and date branches tested only empty string or zero byte length without trimming whitespace, assigning invalid-text rank instead of empty-last rank.
    - *Fix:* Normalized trimmed-empty strings and ASCII-whitespace-only raw byte slices to the empty-last bucket (tag 2) across compareSortValues and all string, numeric, and date branches in handleSortChunk.

20. **[High] Boolean sort classifies whitespace-only cells as invalid text instead of blank (`web/js/worker-task.js`)**
    - *Root cause & trigger:* The boolean branch in handleSortChunk checked str === '' without trimming, tagging whitespace-only cells as invalid text (tag 1) rather than blank (tag 2) so they sorted before empty strings.
    - *Fix:* Changed the boolean empty check in handleSortChunk to str.trim() === ''.

21. **[Low] parseExactDecimalParts accepts malformed commas and double currency signs (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseExactDecimalParts stripped '$' and ',' characters without validating sign count or thousands grouping, accepting malformed inputs like '$-$100' and '1,2,3' that parseNumericValue rejects as NaN.
    - *Fix:* Allowed at most one '$' sign and required strict 3-digit thousands grouping (/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$/) before stripping commas.

22. **[High] parseNumericBytes silently dropped fractional digits beyond 12 (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* The fast path in parseNumericBytes entered for any input with digits <= 15 without checking fracDigits <= 12, discarding trailing fractional digits and parsing '0.00000000000012' as 0 across worker filter, sort, and GPU key extraction.
    - *Fix:* Added && fracDigits <= 12 to the fast-path condition so inputs with more than 12 fractional digits fall back to parseNumericValue.

23. **[High] compareSortValues broke weak-ordering transitivity on currency and comma numbers vs text (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* When compareExactDecimalStrings returned NaN because one operand was non-numeric text, compareSortValues fell back to parseNumericValue, which returned NaN for '$1,234.50' and '-$99.95', misclassifying currency strings as text and violating transitivity.
    - *Fix:* Exported parseSortableNumber supporting currency and strict thousands-grouped syntax and switched compareSortValues to use it.

24. **[High] Currency and grouped-number grammar mismatch caused sort transitivity cycles and worker divergence (`web/js/csv-slice-parser.js, web/js/worker-task.js`)**
    - *Root cause & trigger:* parseExactDecimalParts and worker parseSortNumericStr accepted trailing-dot grouped numbers like '$1,234.' and rejected grouped scientific notation like '$1,234.5e2', whereas parseSortableNumber did the opposite, creating cycles such as '2000' < '$1,234.5e2' < '$1,234.' < '2000'.
    - *Fix:* Unified grouped and currency regex grammar plus Number.isFinite overflow checks across parseExactDecimalParts and parseSortableNumber, and delegated worker parseSortNumericStr and parseSortNumericBytes to parseSortableNumber.

25. **[Medium] Main-thread vs worker/GPU numeric sort mismatch on scientific float64 underflows (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseExactDecimalParts expanded scientific strings with |expShift| <= 400 (such as 1e-325..1e-400) as non-zero, while worker handleSortChunk and GPU handleExtractSortKeys treated short Number(s) === 0 strings as zero without storing them in bigStrs/longNumPairs.
    - *Fix:* Updated parseExactDecimalParts to return exact zero when a scientific-notation string underflows IEEE-754 float64 to 0.

26. **[Medium] Double-rounding in parseNumericBytes broke decimal vs scientific sort parity (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseNumericBytes computed intVal + frac / scale (two IEEE-754 roundings), producing 1-ULP differences from parseNumericValue on values like -1.91, -1.61, and 1.23456789012 and breaking worker/GPU vs main-thread sort parity.
    - *Fix:* Replaced the two-step calculation with single-rounded combined / scale where both combined and scale are exact float64 integers.

27. **[Medium] parseExactDecimalParts zeroed finite non-zero scientific numbers with raw |exp| > 400 (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseExactDecimalParts rejected Math.abs(expShift) > 400 before stripping leading and trailing mantissa zeros, falsely turning finite non-zero values like 1 followed by 100 zeros and e-401 (1e-301) into zero and breaking sort parity.
    - *Fix:* Normalized significant mantissa digits before computing splitPos and bounded Math.abs(splitPos) > 400 + sigDigits.length instead of raw expShift.

28. **[Low] parseExactDecimalParts failed to normalize non-scientific float64 underflows to zero (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* The numVal === 0 normalization check only ran when scientific notation ('e'/'E') was present, leaving fixed-point underflows like 0. followed by 330 zeros and 1 inconsistent with float64 zero.
    - *Fix:* Moved the if (numVal === 0) early zero return immediately after if (!Number.isFinite(numVal)) return null;.

29. **[Medium] `parseExactDecimalParts` / `compareExactDecimalStrings` sub-float64 zero collapse and sign-space-`$` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Checking `numVal === 0` collapsed non-zero sub-float64 decimals (`1e-325`, `1e-324`, `2e-324`) to `sign: 0` (making them equal to `0` and their own negation), and sign parsing did not skip whitespace between `+`/`-` and `$` (`'- $1,000.50'`, `'$- 1,000.50'`).
    - *Fix:* Removed the float64 zero shortcut and aligned sign-space-`$` skipping with `tryParseExactScaled`.

30. **[Low] `parseExactDecimalParts` collapsed `splitPos < -401` decimals to zero (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* String-padding expansion aborted for `|splitPos| > 400 + sigDigits.length`, returning `sign: 0` for `1e-403` and `1e-500`.
    - *Fix:* Replaced zero-padded string expansion with normalized `(sign, sigDigits, BigInt exp)` representation and comparison.

31. **[Medium] `parseSortableNumber` omitted sign-space-`$` skip, causing sort transitivity cycles (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `parseSortableNumber` returned `NaN` for `'- $1,000.50'` and `'+ $1,000.50'` while `compareExactDecimalStrings` accepted them, creating a cycle (`'- $1,000.50' < '100' < '!abc' < '- $1,000.50'`).
    - *Fix:* Skipped optional whitespace between leading `+`/`-` and `$` in `parseSortableNumber`.

32. **[Medium] `parseSortableNumber` rejected `'$ - 100'` / `'$ + 100'`, breaking sort transitivity (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Gating post-sign whitespace skipping on `if (!hasDollar)` rejected `$`-sign-space inputs that `parseExactDecimalParts` accepted, reintroducing comparator transitivity cycles.
    - *Fix:* Allowed post-sign whitespace skipping whenever `hasDollar || s[ws] === '$'`.

33. **[Medium] `compareSortValues` fallback caused transitivity cycles for `>1.797e308` pure decimals (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Falling back to float64 `parseSortableNumber` classified `-10^309` as non-numeric text against `'#N/A'`, creating `-10^309 < 100 < '#N/A' < -10^309`.
    - *Fix:* Classified numeric validity via `!Number.isNaN(na) || parseExactDecimalParts(a) !== null` (and likewise for `b`).

34. **[Medium] `parseExactDecimalParts` rejected zero with `>1000`-digit exponent and `compareSortValues` compared `NaN` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Checking `expStr.length > 1000` before zero-mantissa handling returned `null` for `'0e+' + '9'.repeat(1001)` while `parseSortableNumber` returned `0`; pairing it with `10^309` (`nb = NaN`) ran `0 < NaN`, breaking antisymmetry and transitivity.
    - *Fix:* Returned `{ sign: 0, sigDigits: '', exp: 0n }` for all-zero mantissas before the length check and guarded `if (aIsNum && bIsNum && !Number.isNaN(na) && !Number.isNaN(nb))`.

35. **[Low] Non-zero `>1000`-digit negative exponent disagreed across numeric parsers (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `parseExactDecimalParts` returned `null` for `'1e-' + '9'.repeat(1001)` while `parseSortableNumber` and `parseNumericValue` underflowed it to `0`, breaking equality and strict transitivity against `'1e-403'` and `'$1' + '0'.repeat(309)`.
    - *Fix:* Added `hasOversizedNonZeroExponent(s)` (O(1) fast-skip for `s.length <= 1002`), stripped leading zeros from `expStr` before enforcing the 1000-digit cap on non-zero mantissas across `parseNumericValue`, `parseSortableNumber`, and `parseExactDecimalParts`, while keeping zero mantissas and zero-padded short exponents (`1e0000...5`) valid.

#### Formula Engine, Reference Transformers & Arbitrary-Precision Arithmetic

36. **[Medium] Formula engine loses >15-digit precision in *, /, scalar functions, and mixed SUM (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseMulDiv and collectScalarArgs unwrapped exact decimal operands to float64, and SUM fell back to float64 whenever any term contained a decimal point, silently rounding results like =9007199254740993*2 and =SUM(9007199254740993, 0.5).
    - *Fix:* Added scaled-BigInt helpers (tryParseExactScaled, mulOrDivExact, collectRawArgs) to preserve >15-digit precision across literals, +, -, *, /, ABS, ROUND, FLOOR, CEIL, MOD, and mixed SUM.

37. **[Medium] Formula tokenizer accepts malformed numeric literals like 1.2.3 and 1e+ (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* tokenizeFormula scanned arbitrary repeated decimal points and dangling exponent markers and passed them to parseFloat, evaluating =1.2.3 to 1.2 and =1e+ to 1 instead of returning #ERROR!.
    - *Fix:* Validated numeric literal tokens strictly against /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/ and Number.isFinite (unless >15 digits), throwing #ERROR! on malformed tokens.

38. **[Medium] Formula ROUND biases negative halfway values toward zero (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Computing Math.round((args[0] + Number.EPSILON) * factor) shifted negative halfway values toward zero, returning -1 for ROUND(-1.005, 2) and -1 for ROUND(-1.5, 0).
    - *Fix:* Updated ROUND to round Math.abs(x) + Number.EPSILON and reapply the original sign for symmetric half-away-from-zero rounding.

39. **[High] deleteColumns fails to rewrite edited and physical CSV formulas or lex #REF! (`web/js/csv-slice-parser.js, web/js/lazy-store.js`)**
    - *Root cause & trigger:* Deleting columns never shifted surviving formula references (turning =SUM(B1:D1) and =C1*D1 into #CYCLE!), tokenizeFormula lacked #REF! literal support, and an initial fix rewrote only _cellEdits while leaving unedited physical CSV formulas unshifted.
    - *Fix:* Added #REF! token handling and shiftFormulaColumnsOnDelete, rewrote _cellEdits formulas with undo/redo formulaRewrites, and applied lazy on-read _physFormulaColOps rewriting to physical CSV formula reads.

40. **[Critical] insertColumn skips _cellEdits formula shifts and row mutations never shift formula rows (`web/js/csv-slice-parser.js, web/js/worker-task.js, web/js/lazy-store.js`)**
    - *Root cause & trigger:* insertColumn pushed physical formula ops without rewriting _cellEdits formulas, and insertRow and deleteRows never shifted row indices in either edited or physical CSV formulas.
    - *Fix:* Exported shiftFormulaColumnsOnInsert, shiftFormulaRowsOnDelete, shiftFormulaRowsOnInsert, translateFormulaReferences, and extractFormulaRowSpans from csv-slice-parser.js, wired all four ops into _physFormulaColOps and worker-task.js, and tracked formulaRewrites plus physFormulaOp(s) for undo/redo.

41. **[Medium] Formula insert regex over-matches identifiers (=TEMP1 to =TEMQ1 and =A01 to =B01) (`web/js/csv-slice-parser.js, web/js/worker-task.js, web/js/lazy-store.js`)**
    - *Root cause & trigger:* Duplicate local FORMULA_REF_RE definitions in lazy-store.js and worker-task.js lacked {1,3} column-letter, 0..16383 index, and [1-9][0-9]* row bounds, corrupting identifiers like TEMP1 and leading-zero tokens like A01.
    - *Fix:* Removed the duplicate regexes and tightened shared parseFormulaRefParts to /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]*)$/ with 0 <= col < 16384 validation.

42. **[Low] shiftFormulaColumnsOnInsert clamped XFD column overflow instead of emitting #REF! (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Inserting columns before a reference at column XFD (16383) clamped the shifted column index with Math.min(16383, ref.col + insCount), diverging from Excel semantics and translateFormulaReferences.
    - *Fix:* Updated shiftFormulaColumnsOnInsert to emit #REF! whenever a standalone reference or either endpoint of a range overflows past column 16383.

43. **[High] Standalone cell references in aggregate arguments coerced blanks to 0 and errored on text (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* collectValues bypassed parseExpr only for ranges, so standalone cell references inside functions like COUNTA(A1,B1) or COUNT(A1,B1) went through parsePrimary, turning empty cells into 0 and throwing #VALUE! on text.
    - *Fix:* Updated collectValues to resolve standalone cell-reference IDENT tokens followed by ',' or ')' directly via parseCellRef and resolveCell, matching range semantics.

44. **[Medium] Unary minus on >15-digit cell values with leading '+' emitted malformed '-+...' strings (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseUnary stripped a leading '-' from inner.exactStr but did not strip a leading '+', causing =-A4 on '+9007199254740993' to evaluate to '-+9007199254740993'.
    - *Fix:* Stripped a leading '+' before prepending '-' in parseUnary.

45. **[Low] Unknown formula functions evaluated arguments before returning #NAME? (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* evaluateFormula ran collectValues before verifying the function name, so expressions like '=FOO(1/0)' or '=IF(1, 42, 1/0)' returned #DIV/0! instead of #NAME?.
    - *Fix:* Added an AGGREGATE_FUNCTIONS membership check before collectValues so unknown functions fail fast with #NAME?.

46. **[Low] Implemented CEILING formula alias was missing from FORMULA_FUNCTIONS autocomplete (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* evaluateFormula accepted CEILING as an alias of CEIL, yet FORMULA_FUNCTIONS omitted CEILING, breaking autocomplete parity.
    - *Fix:* Added the CEILING entry with signature and description metadata to FORMULA_FUNCTIONS.

47. **[Low] Exponentiation operator '^' and POW lost >15-digit BigInt precision (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parsePower unwrapped exact BigInt operands to IEEE-754 floats before applying '**', causing '=9007199254740993^1' to round to '9007199254740992'.
    - *Fix:* Added bounded exact BigInt exponentiation helper evalExactOrFloatPower and wired it into both parsePower and POW.

48. **[Low] tokenizeFormula rejected inline error literals other than #REF! (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* The formula lexer checked only for '#REF!', causing expressions such as '=1+#DIV/0!' and '=SUM(1, #VALUE!)' to fail with '#ERROR!' instead of propagating the error literal.
    - *Fix:* Added FORMULA_ERROR_LITERALS and matchFormulaErrorPrefix covering all 9 spreadsheet error literals in tokenizeFormula.

49. **[Low] Non-formula cells containing literal error strings did not propagate in formulas (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* resolveCell propagated '#' error strings only from evaluated '=' formulas, so referencing a literal '#DIV/0!' cell inside '=A1+1' returned '#VALUE!'.
    - *Fix:* Added normalizeFormulaErrorCell in resolveCell to throw and propagate literal spreadsheet error cells.

50. **[Low] Formula cell references rejected comma-grouped and currency >15-digit strings (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseNumericValue rejected thousands commas, so resolveCell never reached exact scaled parsing for values like '1,000,000,000,000,000,001' or '$1,234.50', returning '#VALUE!' in '=A1+1'.
    - *Fix:* Added optional '$' and strict 3-digit comma handling to tryParseExactScaled and canonical fallback resolution inside resolveCell without loosening parseNumericValue.

51. **[Medium] Small-base BigInt exponentiation precision loss in ^ and POW() (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* evalExactOrFloatPower gated its exact BigInt path on typeof base === 'object', so integer bases with <=15 digits (such as =2^60, =POW(2, 60), and =3^40) fell back to IEEE-754 ** and silently rounded trailing digits.
    - *Fix:* Removed the typeof base === 'object' gate so any base accepted by operandToExactScaled uses exact BigInt exponentiation, and added a finiteness check for the exp === 0 branch.

52. **[Medium] Overflowing <=15-digit +, -, and * fell back to IEEE-754 float64 (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* addOrSubExact and mulOrDivExact only entered exact BigInt arithmetic when an operand was already a wrapped >15-digit object, losing precision on expressions like =9999999999*9999999999 and =9007199254740991+9007199254740991.
    - *Fix:* Promoted addOrSubExact and mulOrDivExact to exact BigInt arithmetic whenever finite operand magnitudes exceed Number.MAX_SAFE_INTEGER.

53. **[Medium] AVERAGE()/AVG() rounded >15-digit inputs via float64 division (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* AVG and AVERAGE computed IEEE-754 sum / count even when inputs contained >15-digit exact integers, causing =AVERAGE(1000000000000000000, 1000000000000000002) to return 1000000000000000000 instead of 1000000000000000001.
    - *Fix:* Accumulated exact scaled BigInt sums when hasLong && allExactScaled holds and divided by numericCount using mulOrDivExact.

54. **[Medium] SUM() and AVERAGE() lost precision when <=15-digit operands cumulatively overflowed (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* SUM and AVG/AVERAGE only entered BigInt accumulation when an individual cell had >15 digits, causing sums and averages of <=15-digit operands (such as 11 cells of 999999999999999 or 999999999999.999) to round in float64.
    - *Fix:* Tagged non-integer computed float sub-expressions via fromFloatExpr and enabled exact scaled BigInt accumulation for hasLong || absSum > Number.MAX_SAFE_INTEGER || hasDecimal, preserving exact terminating quotients in AVERAGE.

55. **[Medium] MEDIAN() lost precision on >15-digit numbers by sorting IEEE-754 float64 values (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* MEDIAN() collected and sorted float64 vals[i].num instead of exact decimal strings, returning 9007199254740992 instead of 9007199254740993 for =MEDIAN(9007199254740992, 9007199254740993, 9007199254740999).
    - *Fix:* Sorted MEDIAN items with compareExactDecimalStrings and computed exact BigInt scaled midpoints when hasLong is true.

56. **[Medium] toPrecision(12) truncated integer digits on >=1e12 results and sums in [1e15, MAX_SAFE_INTEGER] (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* formatFormulaResult called parseFloat(val.toPrecision(12)) on non-integer JS numbers, zeroing trailing integer digits (e.g., =100000000000000/3 -> 33333333333300), while exact promotion only triggered above Number.MAX_SAFE_INTEGER rather than >= 1e15.
    - *Fix:* Updated formatFormulaResult to preserve integer digits when Math.abs(val) >= 1e14 (using toPrecision(15) below) and lowered exact promotion thresholds in addOrSubExact, mulOrDivExact, SUM, and AVERAGE to >= 1e15.

57. **[Medium] Mixed >15-digit operands with float sub-expressions or scientific literals dropped BigInt precision (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Combining a >15-digit value with 1/2 (fromFloatExpr = true) or 1e-7 (unsupported by tryParseExactScaled) forced SUM, AVERAGE, and MEDIAN back to IEEE-754 float64, turning =SUM(12345678901234567890, 1/2) into 12345678901234567000.
    - *Fix:* Added scientific-notation parsing to tryParseExactScaled, decoupled allParseableScaled from anyFromFloatExpr when hasLong || absSum >= 1e15, and allowed exact parsing on fromFloatExpr entries inside exact MEDIAN().

58. **[Low] evalExactOrFloatPower capped exact BigInt exponentiation at exp <= 64 (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Integer exponents above 64 (such as =2^65 and =POW(2, 65)) exited the BigInt path and fell back to float64, returning 36893488147419103000 instead of 36893488147419103232.
    - *Fix:* Added fast paths for bases 0, 1, and -1 and lifted the exact exponent cap to exp <= 1024 bounded by bitLen * exp <= 1024 and sc.scale * exp <= 36.

59. **[Medium] VAR(), STDEV(), and STD() cancelled to 0 on >15-digit inputs (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* VAR, STDEV, and STD ran float64 Welford directly on vals[i].num, suffering catastrophic cancellation on inputs like =VAR(12345678901234567890, 12345678901234567892) which returned 0 instead of 2.
    - *Fix:* Implemented anchor-shifted exact BigInt sample variance (n * sumD2 - sumD^2) divided by exact BigInt n * (n - 1) whenever all inputs parse with maxScale <= 18.

60. **[Medium] transformFormulaRefs failed to recognize whitespace around ':' in range references (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Unlike tokenizeFormula, transformFormulaRefs required ':' immediately adjacent to both cell tokens, shifting =SUM(C1 : E5) as two standalone refs and corrupting partial-delete ranges into =SUM(#REF! : D5).
    - *Fix:* Scanned optional horizontal spaces/tabs around ':' in transformFormulaRefs and passed sep to all five shift/translate onRange callbacks to preserve spacing while collapsing invalidated ranges to #REF!.

61. **[Medium] extractFormulaRowSpans skipped lazy preloading for spaced range references (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* extractFormulaRowSpans did not allow horizontal whitespace around ':', causing cold dependency preloading to miss pages referenced by formulas such as =SUM(A1 : A100).
    - *Fix:* Updated extractFormulaRowSpans to accept optional spaces and tabs before and after ':' matching transformFormulaRefs and tokenizeFormula.

62. **[High] permuteFormulaColumns corrupts multi-column and enclosing ranges on column move (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* onRange mapped start and end columns independently through mapCol, so moving or swapping a column inside an enclosing range (such as moving A past C with =SUM(A1:C1)) dropped columns or inverted ranges (yielding =SUM(B1:C1) or =SUM(D1:B1)).
    - *Fix:* Applied permuteFormulaRows's contiguous-interval and enclosing-range affMin/affMax logic to permuteFormulaColumns so disjoint, straddling, and enclosing ranges stay intact while wholly contained blocks shift by delta.

63. **[Medium] parseCellRef accepts out-of-bounds columns beyond XFD and leading-zero rows (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* parseCellRef accepted columns >= MAX_CSV_COLUMNS (such as XFE1) and leading-zero rows (such as A01), desynchronizing evaluateFormula from parseFormulaRefParts, extractFormulaRowSpans, and formula row/column shifters.
    - *Fix:* Tightened parseCellRef to /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)$/ with col < MAX_CSV_COLUMNS && Number.isSafeInteger(row).

64. **[High] mulOrDivExact fixed targetScale underflows small decimal divisions and VAR/STDEV to zero (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* mulOrDivExact hardcoded fixed-point targetScale = 18 instead of keeping 18 significant digits, rounding quotients smaller than 0.5e-18 (including VAR and STDEV on values below 1e-9) down to 0n.
    - *Fix:* Computed targetScale = Math.min(400, 18 + Math.max(0, absDen.toString().length - absNum.toString().length)) dynamically whenever absNum > 0n.

65. **[Medium] evaluateFormula emits uncanonicalized ExactVal/-0, wrong large-negative ROUND, and overflowing scientific literals (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* tokenizeFormula accepted overflowing >15-digit scientific literals (such as 1.000000000000001e999) as Infinity, ExactVal paths preserved -0, leading +, and leading zeros, and ROUND returned x unchanged when digits < -308 overflowed the scale factor.
    - *Fix:* Restricted the non-finite literal exemption to PURE_SCALED_DEC_RE, canonicalized ExactVal outputs with zero normalized to '0', and returned digits >= 0 ? x : 0 when ROUND's factor overflows.

66. **[High] `evaluateFormula` (`resolveCell`) exponential `O(2^d)` diamond-DAG blowup (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `visited.delete(currentKey)` cleared on unwind without memoization, so non-cyclic diamond dependency graphs (`A1=B1+B1`, `B1=C1+C1`, ...) below `MAX_FORMULA_DEPTH = 64` hung exponentially (depth 20 triggered 524,288 evaluations).
    - *Fix:* Added per-evaluation post-unwind memoization caching resolved cell values while excluding `#CYCLE!` and `'⋯'`.

67. **[Low] `parseCellRef` aliased `A9007199254740993` (`2^53 + 1`) to `Number.MAX_SAFE_INTEGER` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `parseInt('9007199254740993', 10) - 1` rounded `2^53 + 1` down to `2^53` before subtracting `1`, passing `Number.isSafeInteger(row)` as `9007199254740991`.
    - *Fix:* Validated `>=16`-digit row strings via `BigInt(m[2]) - 1n <= 9007199254740991n`.

68. **[Medium] `evaluateFormula` (`parsePrimary`) scientific-notation literals lost precision (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Exact literal preservation checked `PURE_SCALED_DEC_RE`, which rejected `e`/`E` even though `tryParseExactScaled` handled scientific notation. `>15`-digit scientific literals (`=1.0000000000000001e20`, `=1.0000000000000001e-5 + 1`) fell through `parseFloat` and disagreed with cell references.
    - *Fix:* Admitted `PURE_SCALED_OR_SCI_DEC_RE` literals into `canonicalizeExactOrNum`.

69. **[Medium] `evaluateFormula` (`ROUND`) unscaled `Number.EPSILON` overflow (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* The float rounding branch computed `(sgn * Math.round((ax + Number.EPSILON) * factor)) / factor`. For `digits >= 16`, multiplying unscaled `Number.EPSILON` by `10 ** digits` exploded (`=ROUND(0, 16)` -> `'2e-16'`, `=ROUND(0.00001, 16)` -> `'0.0000100000000002'`).
    - *Fix:* Routed decimal rounding through exact scaled BigInt half-away-from-zero logic without unscaled `Number.EPSILON`.

70. **[Medium] `evaluateFormula` (`MOD`) float64 fallback on exact decimal multiples (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* The exact BigInt scaled path only triggered when an operand was already an exact wrapper object; plain decimal operands fell through `an - bn * Math.floor(an / bn)`, yielding full divisors (`=MOD(0.3, 0.1)` -> `'0.1'`, `=MOD(0.7, 0.1)` -> `'0.0999999999999999'`).
    - *Fix:* Parsed plain decimal operands via `tryParseExactScaled` before evaluating `MOD`.

71. **[Medium] 310-digit cells broke `MIN` / `MAX` / `ROUND` / `SUM` and scientific zeros printed verbatim (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `compareExactDecimalStrings` returned `NaN` above `1.797e308` (breaking `MIN`/`MAX`), `ROUND` fell back to float64 for `|digits| > 300`, `SUM` returned `#NUM!` when pairing `10^309` with `1e-101`, and `formatFormulaResult` did not normalize scientific zeros (`0.0000000000000000e-1000`).
    - *Fix:* Supported `>1e308` pure decimals in exact comparisons, extended BigInt `ROUND` past `|digits| > 300`, accumulated non-overlapping tiny float residuals in `SUM`, and normalized `EXACT_ZERO_STR_RE` to `'0'`.

72. **[High] `SUM` dropped finite `residualFloat` when `bigSum !== 0n` and `AVERAGE` lacked `hasNonFiniteExact` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Mixing `10^309` with `1e101` or `1e308` accumulated the finite term into `residualFloat`, which `SUM` discarded whenever `bigSum !== 0n`; `AVERAGE` fell through to float64 `Infinity / 2` -> `#NUM!`.
    - *Fix:* Lifted positive-exponent exact integer cap in `tryParseExactScaled` to 320 digits (while rejecting non-finite `>=1e309`) and added `hasNonFiniteExact` + `residualFloat` support to `AVERAGE`.

73. **[Low] `parseCellValue` rejected `$`-prefixed and comma-grouped 310-digit cells (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* Non-finite exact acceptance tested `PURE_SCALED_DEC_RE` against raw unstripped cell text instead of the canonical output of `tryParseExactScaled`.
    - *Fix:* Tested `PURE_SCALED_DEC_RE` against `canonical`.

74. **[Low] `STDEV` / `STD` overflowed exact BigInt variance to `#NUM!` for finite standard deviations (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `unwrapFormulaNum(exactVar)` overflowed float64 above `~1e154` operands (`['1e155', '-1e155']`, `['1e160', '0']`, `['1e309', '1e308']`) even though the standard deviation itself fits in float64 / exact scientific output.
    - *Fix:* Scaled `(vNum, vDen, curScale)` by even powers of 10 before taking the mantissa square root, returning `#NUM!` only if `sExp > 400`.

75. **[Low] `STDEV` emitted unnormalized `'10e+308'` / `'10e+309'` (`web/js/csv-slice-parser.js`)**
    - *Root cause & trigger:* `parseFloat(sMant.toPrecision(15))` ran after normalization, rounding values just below `10` up to `10`.
    - *Fix:* Re-normalized `mantCleaned >= 10` (`mantCleaned /= 10; sExp++;`) before checking `sExp <= 400`.

### 3.2 Lazy Paged Store, Worker Parity, History Diff & Undo (`web/js/lazy-store.js`, `web/js/worker-task.js` — Bugs 76-212, 382)

#### Two-Tier 20 MB LRU Page Cache, Virtual Tail & Sparse Bitmap Overlays

76. **[High] Sorted-view prefetch thrashing evicts requested pages before row promotion (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* prefetchViewport unconditionally applied an overscan of 32 rows even when _viewMap was active, mapping visible plus overscan rows across ~99 scattered physical pages that exceeded the 64-page cache cap. _putPage evicted earlier requested pages before getCell could promote them into _parsedRowLRU, leaving sorted rows permanently stuck unloaded.
    - *Fix:* Reduced post-sort overscan to 6 rows and tracked requested row IDs in _pendingPageRows and _inFlightPageRows so _flushPrefetch promotes them into _parsedRowLRU immediately after each _putPage call.

77. **[High] Stale vizStats min/max cache across filters returning the same row count (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* _buildVizStatsKey encoded only the filtered _viewMap length and active filter count without distinguishing which filter predicates were active. Switching from one filter to another with the same matched row count produced the same cache key and returned stale [min, max] bounds.
    - *Fix:* Added a monotonic _viewVersion counter incremented on every filter, search, sort, edit, structural, type, header, and undo/redo mutation and included it in _buildVizStatsKey.

78. **[Low] Stale inPageCache flags on truncated page overwrite and cross-generation prefetch cleanup race (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* Overwriting a cached page with fewer rows left truncated rows in _parsedRowLRU marked inPageCache: true (undercounting extra bytes after eviction), out-of-bounds fallback rows received a real pageIdx, and _flushPrefetch's finally block deleted _inFlightPages keys even after dataset reset replaced the maps.
    - *Fix:* Cleared inPageCache and charged _parsedRowLRUExtraBytes for truncated rows in _putPage, passed pageIdx = -1 for fallback rows, and guarded _flushPrefetch finally cleanup with gen === this._generation.

79. **[High] Deleted virtual tail rows resurrect on clear filter and filtered undo/redo drifts (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows cleared edits and removed virtual tail row IDs from _viewMap without pruning them from _unfilteredViewMap, resurrecting empty zombie rows when clearing filters, and insertRow/deleteRows undo/redo failed to update _unfilteredViewMap.
    - *Fix:* Pruned all deleted row IDs (including virtual tail rows) from _unfilteredViewMap in deleteRows and redo, and stored/restored anchorRowId, unfilteredInsAt, and unfilteredIdx for filtered undo and redo.

80. **[High] clearColumnsInRange hits 1M-cell hard cap and allocates ~300 B/cell in heap (`web/js/lazy-store.js, web/js/worker-task.js`)**
    - *Root cause & trigger:* clearColumnsInRange threw above 1,000,000 cells and allocated one JS object plus one per-row Map per cleared cell (risking multi-GB OOM at 5M rows), and per-row clearing at 5M rows took ~400 ms.
    - *Fix:* Added sparse O(rows/8) _clearedColBitmaps (clearColBitmap undo entries above 50K cells) supported across all engine and worker operations via clearedColBitmaps, plus a POPCOUNT8 whole-byte fast path finishing 5M-row clears in ~28 ms.

81. **[High] Uncached _getTailUsedBounds() rescans _cellEdits per frame and retains orphaned colIds (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* _getTailUsedBounds allocated a Map and scanned every entry in _cellEdits on every viz lookup and twice per status-bar update (exceeding 10 ms/call at 100K edits), while evicted deleteColumn entries left orphaned colId keys in _cellEdits.
    - *Fix:* Cached _getTailUsedBounds by version key, hoisted getDataRowCount in getColumnVizStatsList, and pruned unreferenced colIds from _cellEdits and _clearedColBitmaps on _pushUndo eviction.

82. **[High] Infinite ~0.7s refresh jitter loop when selecting whole column in stats fallback mode (`web/js/lazy-store.js, web/js/app.js`)**
    - *Root cause & trigger:* computeSelectionStats fallback called _flushPrefetch() for missing pages, evicting viewport pages from the 64-page cache and firing _onInvalidate(); handleStoreInvalidation then unconditionally re-scheduled scheduleSelectionStats(), causing endless redraws and flashing wrong counts like 16,288.
    - *Fix:* Tagged prefetch and viz-stats invalidations with reason strings, skipped scheduleSelectionStats on those reasons or unchanged selection keys, and updated computeSelectionStats fallback to read via non-evicting batched _loadTempPagesMap(..., false).

83. **[Medium] Unsorted filtered view and exportCsv jump inserted rows ahead of physical/tail rows (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* applyFilters, applySort([]), and exportCsv({ filteredOnly: true }) emitted _insertedMatchingIds ahead of physical and virtual tail rows regardless of spliced positions, and blank-sheet fallback export branches reversed inserted-row and tail ordering.
    - *Fix:* Added _buildFilteredViewMapPreservingOrder to filter _unfilteredViewMap in order and unified blank-sheet fallback row ordering in exportCsv.

84. **[Medium] _scheduleExactVizScan caches empty exact stats when worker computeSelectionStats aborts (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* When the worker stats call returned null or { stale: true }, _scheduleExactVizScan left counts at 0 and wrote { hasData: false, exact: true } into curDef.vizStats, hiding heatmaps and bars until _viewVersion changed.
    - *Fix:* Tracked a validMask skipping null or stale worker stats results before updating vizStats and included _colMutationEpoch and _cellEditsVersion in _buildVizStatsKey.

85. **[Medium] Mid-indexing clearColBitmap truncates past _totalPhysicalRows and loses cleared edits (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* clearColumnsInRange sized bitmaps strictly from _totalPhysicalRows instead of _estimatedTotalRows, truncating fast-path clears and deleting _cellEdits overrides without setting bitmap bits when byteIdx >= bm.length; Phase-0 overestimates also left phantom bits past EOF, and _collectOverlayForRange assumed sorted subset bounds.
    - *Fix:* Sized bitmaps using Math.max(_totalPhysicalRows, _estimatedTotalRows) while indexing, grew bitmaps dynamically via ensureBitCapacity, masked phantom bits on index completion, and computed true minPhys/maxPhys+1 across rowIdsSubset.

86. **[High] Widening base columns after deleting all data columns placed discovered CSV columns behind trailing runway (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* In _widenBaseColCount, when _baseColCount was 0 and _deletedOrigCols was non-empty, preserveFallbackCols forced trailingIdx to -1 and appended newly discovered CSV columns after all empty trailing runway columns. Because _getTailUsedBounds treats every non-trailing column as used, getDataColCount and exportCsv expanded to include every preceding empty column (25 columns instead of 2 on a ragged 5-column CSV).
    - *Fix:* Removed the preserveFallbackCols skip in _widenBaseColCount so newly discovered columns always reclaim or splice into the frontmost trailing slot at _baseColCount, keeping data columns contiguous.

87. **[Medium] getDataRowCount double-counted virtual tail rows already merged into _viewMap (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* getDataRowCount added maxEditedTailOffset + 1 to the base view row count without subtracting _tailOffsetBase. After a sort or row insertion merged early virtual tail rows into _viewMap and raised _tailOffsetBase above 0, those rows were counted twice.
    - *Fix:* Updated getDataRowCount to add maxEditedTailOffset - _tailOffsetBase + 1 only when maxEditedTailOffset >= _tailOffsetBase.

88. **[Medium] _filteredRowIds retained deleted row IDs after deleteRows (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows (and its undo/redo handlers) spliced deleted row IDs out of _viewMap and _unfilteredViewMap and added them to _deletedPhysicalRows, but never pruned _filteredRowIds. Subsequent applySort calls sized GPU thresholds and worker transfers using dead row IDs.
    - *Fix:* Filtered deleted row IDs out of _filteredRowIds in deleteRows and redo, and merged restored physical row IDs back in sorted order during undo.

89. **[High] deleteRows failed to shift virtual tail edits above a deleted tail range (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows cleared edits within the deleted virtual tail range but never shifted sparse _cellEdits keys at higher tail offsets upward, and skipped pushing undo entries or formula shifts when only virtual tail rows were deleted. Deleting rows across or inside the virtual tail left later tail rows at stale positions.
    - *Fix:* Added ascending/descending virtual tail key shifting recorded as tailShift on deleteRows undo entries, mirrored across undo and redo, and pushed undo and formula-shift records for tail-only deletions.

90. **[High] Quadratic O(N*M) freeze in sorted+filtered deleteRows and undo (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows called _unfilteredViewMap.indexOf(rowId) inside the per-row deletion loop and undo called _unfilteredViewMap.includes(e.rowId) inside entries.filter, causing 10,000-row deletions on a 100K sorted+filtered sheet to stall for over 1.4 seconds.
    - *Fix:* Built deletedIdsSet and collected unfilteredIdxMap while constructing the filtered Uint32Array in a single O(N) pass in deleteRows, and replaced includes() with a single Set lookup in undo.

91. **[Low] _putParsedRow marked out-of-bounds partial-page reads as inPageCache without byte accounting (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* _putParsedRow checked only _pageCache.has(pageIdx) without verifying localIdx < cachedPage.rows.length, storing empty fallback rows for out-of-bounds reads of partial pages with inPageCache=true and 0 extra bytes, which stayed stale after page eviction.
    - *Fix:* Bounded the inPage check in _putParsedRow to require cachedPage && localIdx >= 0 && localIdx < cachedPage.rows.length.

92. **[High] No-op applyFilters clear and applySort([]) destroyed _viewMap order and teleported inserted rows (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* When no filter was active (so _unfilteredViewMap was null), applyFilters(new Map(), '') and applySort([]) discarded the live _viewMap, reset _tailOffsetBase to 0, and rebuilt _viewMap by prepending all _insertedRows ahead of physical row 0.
    - *Fix:* Preserved prevViewMap and _tailOffsetBase on no-op filter clears and no-op applySort([]), and tracked _unsortedViewMap and _unsortedTailOffsetBase across active sorts.

93. **[Medium] Blank-sheet virtual tail promotion during insertRow was not reverted on undo (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* Calling insertRow on a blank sheet with virtual tail edits permanently materialized those tail rows into _viewMap and raised _tailOffsetBase. Undoing insertRow and the earlier edit left phantom empty rows counted by getDataRowCount.
    - *Fix:* Recorded prevViewMapWasNull, prevTailOffsetBase, and promotedTailBase on insertRow undo entries to restore _viewMap = null and _tailOffsetBase on undo and re-materialize on redo.

94. **[High] deleteRows followed by undo corrupted _unsortedViewMap order in sorted views (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows spliced deleted row IDs out of _unsortedViewMap without recording their original indices, and undo appended restored row IDs to the end of _unsortedViewMap instead of their saved positions, corrupting row order upon clearing sort.
    - *Fix:* Saved unsortedIdx on baseEntries in deleteRows and spliced restored row IDs back at their original unsortedIdx positions during undo.

95. **[Low] _page0Partial teardown skipped _parsedRowLRU purge if page 0 was already evicted (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* Indexing completion purged partial page-0 rows from _parsedRowLRU only when page 0 was still present in _pageCache, stranding stale partial rows in Tier-1 LRU if page 0 had already been evicted.
    - *Fix:* Unconditionally purged rows 0..Math.max(p0Entry?.rows.length || 0, this._pageSize) from _parsedRowLRU and decremented _parsedRowLRUExtraBytes during _page0Partial teardown.

96. **[Medium] Sorting dropped intermediate blank virtual tail rows and desynced _tailOffsetBase (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* On CSV-backed sheets with edits beyond the tail leaving intermediate blank rows, _executeSort only iterated _getEditedVirtualTailRowIds() and advanced _tailOffsetBase even during filtered sorts, causing getRowCount() and blanksCount to diverge.
    - *Fix:* Unified 0..upperTailOff virtual tail scanning across _executeSort, applyFilters, and getColumnFacets, and restricted _tailOffsetBase advancement in commitSortedView to unfiltered sorts (!useSubset).

97. **[Low] Initial row-count estimate caused transient +26 row bounds during column selection (`web/js/lazy-store.js, web/js/app.js`)**
    - *Root cause & trigger:* generateSyntheticDataset(count) did not pass an exact row-count hint during initial background indexing, so _initFromSample estimated ~100,026 rows and whole-column drags retained A1:C100026 even after indexing finalized 100,000 rows.
    - *Fix:* Added exactRowCountHint support to openFile, _initFromSample, and generateSyntheticDataset, and tagged whole-column selections with wholeCol: true so clampActiveAndSelection resyncs r2 to getColSelectEndRow().

98. **[High] Deleted physical rows resurrected when deleteRows ran mid-flight during filter or sort (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* Row structural mutations (insertRow, deleteRows, and their undo/redo paths) did not bump _colMutationEpoch, allowing in-flight applyFilters and _executeSort calls to pass staleness checks and commit deleted physical rows into _viewMap and _filteredRowIds.
    - *Fix:* Incremented this._colMutationEpoch in insertRow, deleteRows, and their undo/redo cases so concurrent async scans abort with { stale: true }.

99. **[High] Deleting virtual tail rows while filtered resurrected them as blank rows on sort (`web/js/lazy-store.js`)**
    - *Root cause & trigger:* deleteRows removed deleted virtual tail rowIds from _tailMatchingIds without recording them as deleted, so _executeSort re-emitted those offsets as blank rows whenever an active filter included blanks.
    - *Fix:* Added _deletedTailRows tracking across deleteRows (with tail promotion up to promoteEnd), _applyCellChange, undo/redo, getViewStateAtHistoryIndex, and all virtual-tail filter, sort, and export scans.

100. **[High] insertRow clamps past _viewMap.length and shifts virtual tail rows above insertion point (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When inserting at a virtual tail row past _viewMap.length, insertRow clamped idx down to _viewMap.length without promoting intervening virtual tail rows into _viewMap, inserting the row too early and shifting untouched virtual tail rows strictly above atViewRow down by one.
     - *Fix:* Promoted intervening virtual tail rows onto _viewMap and incremented _tailOffsetBase before splicing in insertRow, and trimmed promoted tail IDs / restored prevTailOffsetBase in undo() and re-promoted to promotedTailBase in redo().

101. **[Medium] sortedOnly moveRows into virtual tail leaks _tailOffsetBase on undo and fails redo bounds (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Undoing a sortedOnly moveRows that promoted virtual tail rows left _tailOffsetBase and _viewMap expanded, and redo() failed its bounds check without re-promoting up to promotedTailBase.
     - *Fix:* Trimmed promoted tail IDs and restored prevTailOffsetBase on undo(), and re-promoted promotedTailBase before rotating on redo().

#### Multi-Worker Sort, K-Way Merge, Facets, Deduplication & Split Scans

102. **[High] Precision loss on >15-digit integers and decimals in selection stats and Welford variance (`web/js/lazy-store.js, web/js/worker-task.js, web/js/app.js`)**
     - *Root cause & trigger:* computeSelectionStats and worker handleComputeStats accumulated sum, min, max, mean, and m2 using IEEE-754 Number, rounding values beyond 53 bits and corrupting variance and stdDev on sequences such as 9007199254740993..9007199254740995.
     - *Fix:* Added exact scaled-BigInt accumulation (minExact, maxExact, sumExact) with shifted-data Welford deltas across chunk merges and formatted exact strings in #status-agg-stats via formatExactDecimalStat.

103. **[High] computeStats overflows shifted Welford scale > 308 to NaN and counts whitespace as non-empty (`web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* Computing 10 ** exactScale overflowed to Infinity for scales above 308, poisoning sMean and sM2 with NaN, and raw/override nonEmptyCount checks skipped trimming so whitespace-only cells inflated nonEmptyCount.
     - *Fix:* Added scaledBigIntToFloat using decimal-string shifting for large scales and trimmed whitespace on edited, quoted, and raw byte spans before incrementing nonEmptyCount.

104. **[High] computeSelectionStats clamps end-row bound before awaiting background indexing (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* computeSelectionStats read getRowCount() and clamped the selection end row synchronously at entry before awaiting _indexingPromise on the large-selection path, truncating stats computed mid-indexing.
     - *Fix:* Awaited this._indexingPromise at the very start of computeSelectionStats before reading getRowCount().

105. **[High] Global search results remain stale after column delete, undo, or redo (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Re-filtering ran only when a column filter or sort spec existed on the deleted or restored column, leaving stale rows visible (or matching rows hidden) when only globalQuery matched that column.
     - *Fix:* Triggered _reconcileViewAfterRemovedFilter or applyFilters across deleteColumns, insertColumn, undo, and redo whenever _globalQuery is non-empty.

106. **[Critical] Async filter, sort, facet, stats, and sortRange races corrupt state on column delete (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Fire-and-forget applyFilters and _executeSort runs lacked sequence/epoch checks and overwrote _viewMap and _filteredRowIds after synchronous deleteColumn/undo/redo; jumpToHistoryIndex launched competing runs per step; and getColumnFacets, computeSelectionStats, and sortRange indexed shifted or undefined columns after awaits.
     - *Fix:* Added _filterOpSeq, _sortOpSeq, and _colMutationEpoch guards after every await, pinned colDef references in getColumnFacets, deferred intermediate reconciles in jumpToHistoryIndex, and returned stale flags without mutating shifted columns.

107. **[Medium] applyFilters and getColumnFacets omitted intermediate empty virtual tail rows on opened CSVs (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When _isBlankSheet was false, applyFilters and getColumnFacets iterated only _getEditedVirtualTailRowIds(), which skips empty virtual tail rows between base rows and the last edited tail row. Editing row 10 on a 5-row CSV set getDataRowCount to 11, yet (Blanks) filters and facets reported 1 blank instead of 6.
     - *Fix:* Updated non-blank branches of applyFilters and getColumnFacets to scan merged edited tail rows below _tailOffsetBase plus every virtual tail offset from _tailOffsetBase through maxEditedTailOffset (skipping deleted IDs).

108. **[Medium] sortRange sorted cold formulas as literal formula text (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* sortRange extracted sort keys from the key column without preloading uncached formula dependency pages outside the selected row range, so evaluateFormula returned the loading sentinel and sortRange fell back to sorting raw formula strings like '=B301'.
     - *Fix:* Collected key-column formula strings across the target row range and awaited _loadFormulaDepPages (with epoch and generation guards) before extracting sort keys.

109. **[Medium] Worker numeric sort and GPU key extraction classified currency/comma numbers as text (`web/js/worker-task.js`)**
     - *Root cause & trigger:* parseNumericBytes and parseNumericValue return NaN for values like '$1,234.50', so handleSortChunk and handleExtractSortKeys assigned tag=1 (text) to currency and grouped numbers, diverging from compareSortValues and handleScanFilter.
     - *Fix:* Added parseSortNumericStr and parseSortNumericBytes fallbacks in handleSortChunk and handleExtractSortKeys (both byte-slice and cellOverrides paths).

110. **[Medium] Worker sort and k-way merge dropped natural tie-breaking on equal-rank booleans (`web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* compareSortValues broke ties among equal boolean ranks (such as 'false', 'f', 'no', '陰性') with compareNaturalCI, whereas worker handleSortChunk and _kWayMergeRuns ordered equal ranks purely by ascending rowId.
     - *Fix:* Tracked boolStrs in handleSortChunk and added compareNaturalCI equal-rank tie-breaking in both handleSortChunk and _kWayMergeRuns.

111. **[High] Multi-worker sort omitted textFallbacks from colKeys and _kWayMergeRuns (`web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* handleSortChunk sorted tag=1 text fallbacks locally using sb.textFallbacks but never serialized them into colKeys, and _kWayMergeRuns lacked a ta === 1 comparison branch, falling back to rowId across worker chunks.
     - *Fix:* Packed sorted textEntries into colKeys in handleSortChunk, materialized textMap per run in _kWayMergeRuns, and added a ta === 1 compareNaturalCI branch in compareHeads.

112. **[Medium] Multi-worker sort omitted boolStrs from handleSortChunk colKeys (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleSortChunk tracked sb.boolStrs for local boolean tie-breaking but omitted boolStrs from the returned colKeys object, leaving ka.boolStrs undefined in _kWayMergeRuns and reverting cross-chunk ties to rowId order.
     - *Fix:* Packed permuted sortedBoolStrs into colKeys in handleSortChunk.

113. **[High] applyFilters captured _colMutationEpoch after awaiting _indexingPromise (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* applyFilters read _colMutationEpoch only after await _indexingPromise returned, so concurrent insertColumn or deleteColumns mutations during indexing went undetected and applyFilters scanned against a mutated schema and overwrote _viewMap.
     - *Fix:* Captured startColEpoch before await _indexingPromise and included startColEpoch !== this._colMutationEpoch in the post-await staleness guard.

114. **[High] applyFilters leaked _filterMap and _globalQuery when aborted stale (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* applyFilters mutated this._filterMap and this._globalQuery before awaiting _indexingPromise and worker filter scans, leaving isFilterActive() true with _filteredRowIds null if a concurrent column mutation aborted the call.
     - *Fix:* Staged nextFilterMap and nextGlobalQuery locally until commit after indexing and scans pass staleness guards.

115. **[High] applySort leaked mutated _sortSpecs and _unsortedViewMap when aborted mid-sort (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* applySort wrote _unsortedViewMap, _unsortedTailOffsetBase, and _sortSpecs before awaiting _executeSort, so a concurrent insertColumn or deleteColumns returned stale while leaving shifted _sortSpecs active on an unsorted _viewMap.
     - *Fix:* Extended _executeSort to accept stagedState with eff* local inputs and committed _sortSpecs, _unsortedViewMap, _unsortedTailOffsetBase, and _viewMap atomically via commitSortedView() only after isStale() passes.

116. **[High] applyFilters wiped or corrupted filter state when aborted mid-_executeSort (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When sorted, applyFilters cleared or replaced _filterMap, _globalQuery, _unfilteredViewMap, _filteredRowIds, _insertedMatchingIds, and _tailMatchingIds before awaiting _executeSort and skipped rollback when _colMutationEpoch changed, permanently wiping active filters on concurrent column mutations.
     - *Fix:* Staged filter, query, and matching row-ID updates in stagedState.commitOnSuccess passed to _executeSort so live filter fields remain untouched unless the sort commits cleanly.

117. **[Medium] Worker and GPU sort omitted non-zero IEEE-754 subnormals from exact-decimal comparison (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleSortChunk and handleExtractSortKeys only saved >15-char strings to bigStrs/longNumPairs, so short subnormal strings (3e-324..7e-324) collapsed to 5e-324 in float64 and fell back to rowId order instead of matching main-thread exact decimal order.
     - *Fix:* Added isNonZeroSubnormal(n) (0 < Math.abs(n) < 2.2250738585072014e-308) and routed non-zero subnormals into bigStrs and longNumPairs in both handlers.

118. **[Medium] Worker filter numeric fast path miscompared non-zero IEEE-754 subnormal thresholds (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleScanFilter's num_${op} fast path guarded against >15 digits and >= 9e15 but not non-zero subnormals, causing eq, neq, lt, gt, and between queries on 3e-324..7e-324 to diverge from matchFilterSpec.
     - *Fix:* Guarded the num_${op} fast path with !isNonZeroSubnormal(...) on filter thresholds so subnormal comparisons fall back to exact decimal matching.

119. **[Low] handleScanFilter read raw f.colType without falling back to colTypes[f.col] (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleScanFilter checked f.colType directly instead of resolving colTypes[f.col] when a filter entry omitted colType, risking type mismatch against column metadata.
     - *Fix:* Resolved resolvedColType = f.colType || (colTypes && colTypes[f.col]) || 'string' and used it throughout handleScanFilter.

120. **[Medium] Worker and GPU sort trimmed C0 control characters instead of ASCII whitespace (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleSortChunk and handleExtractSortKeys trimmed bytes <= 32, misclassifying '\x01123' as numeric 123 and '\x01' as blank instead of text, diverging from main-thread .trim() and handleScanFilter.
     - *Fix:* Added isAsciiWhitespace(b) (b === 32 || (b >= 9 && b <= 13)) and replaced all <= 32 trimming loops in handleSortChunk and handleExtractSortKeys.

121. **[High] Unedited CSV-backed formula cells treated as raw strings in worker sort, filter, facets, and stats (`web/js/lazy-store.js, web/js/worker-task.js`)**
     - *Root cause & trigger:* Worker scanning handlers and main-thread fallback paths only evaluated formulas stored in _cellEdits, passing physical CSV formulas as raw strings so sort, filter, facets, and stats operated on formula text; blank-sheet applyFilters also skipped formula evaluation and getColumnFacets omitted _deletedTailRows.
     - *Fix:* Added two-pass allowRawFormulas/physFormulas discovery in all five worker handlers and canonical batch pre-evaluation (with fresh subset slices, auto-promotion via maybePromoteFormulaSortColTypes, fallback evaluation, blank-sheet fixes, and full _getCanonicalUnfilteredMapper coverage) in lazy-store.js.

122. **[High] Formula-enabled concatSpec columns skip formula evaluation across workers and fallbacks (`web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* All seven worker task handlers guarded tryRecordPhysFormula with !concatSpec and main-thread fallbacks skipped concatSpec formula pre-evaluation, so formulas produced by splitColumn or concatColumns in formula-enabled columns were sorted, filtered, searched, faceted, summed, and deduplicated as literal text.
     - *Fix:* Added tryRecordConcatFormula across handleScanFilter, handleSortChunk, handleComputeFacets, handleComputeStats, handleExtractSortKeys, handleScanColumnSplitParts, and handleHashRowsForDedupe, and mirrored formula-enabled concatSpec pre-evaluation in lazy-store.js fallbacks.

123. **[High] handleScanFilter num_neq fast-path ignores includeBlanks: false and keeps empty cells (`web/js/worker-task.js`)**
     - *Root cause & trigger:* The num_neq fast-path unconditionally accepted missing or empty fields without checking cf.includeBlanks !== false, returning blank rows that main-thread matchFilterSpec excluded.
     - *Fix:* Guarded the empty-field num_neq continuation with cf.includeBlanks !== false and routed non-ASCII, C0, and DEL spans through the slow path.

124. **[Medium] Non-ASCII Unicode whitespace and C0-stripped numbers break worker blank and stats parity (`web/js/worker-task.js`)**
     - *Root cause & trigger:* handleSortChunk, handleExtractSortKeys, and handleComputeStats trimmed only ASCII whitespace, classifying unquoted U+00A0/U+3000-only cells as non-numeric text (reversing under descending sort) and inflating nonEmptyCount while failing to parse C0-stripped numbers.
     - *Fix:* Decoded and trimmed spans with leading/trailing non-ASCII or flatten/clamp bytes when parseSortNumericBytes returned NaN or in handleComputeStats, classifying whitespace-only cells as blank and recovering C0-stripped numbers via parseSortNumericStr.

125. **[Medium] scanColumnSplitParts double-counts edited physical rows in worker mode (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On the worker-pool branch, scanColumnSplitParts pre-counted all _cellEdits including physical rows and also passed those physical edits to handleScanColumnSplitParts via cellOverrides, double-counting edited physical rows and over-counting filtered-out rows.
     - *Fix:* Restricted main-thread pre-counting on the worker branch to non-physical rows (isInsertedRowId || isVirtualTailRowId) so workers remain authoritative for physical row overrides.

126. **[Low] handleExtractSortKeys lacks boolean literal tie-breaking and backward rowId re-seek (`web/js/worker-task.js`)**
     - *Root cause & trigger:* The boolean branch of handleExtractSortKeys encoded only 0/1 rank without secondary literal/case tie-breaking, and forEachSelectedRowId did not reset cursorRow/cursorPos if a duplicate or backward rowId appeared.
     - *Fix:* Added encodeBooleanSortKeyU64 for boolean literal and case tie-breaking parity and added a rowId < cursorRow page re-seek guard in forEachSelectedRowId.

127. **[High] _executeSort drops insertRow rows on blank sheets when both filter and sort are active (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In _executeSort's blank-sheet branch with useSubset true, only effFilteredRowIds (virtual tail rows) were collected, silently dropping all matching rows from effInsertedMatchingIds.
     - *Fix:* Appended non-deleted matching rows from effInsertedMatchingIds into the sort ID list before sorting.

128. **[Critical] Whole-column transformTextCase crashes calling nonexistent applySortSpecs on sorted column (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* After transforming text case on a currently sorted column, transformTextCase called nonexistent this.applySortSpecs() and threw a TypeError.
     - *Fix:* Replaced this.applySortSpecs() with this._executeSort().

129. **[High] _reconcileViewAfterRemovedFilter drops pre-sort moveRows order and leaks _unsortedViewMap (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Deleting or overwriting the only sorted column cleared _sortSpecs without restoring _unsortedViewMap or resetting _unsortedTailOffsetBase when no filter remained active, losing prior moveRows ordering and leaking view-map state.
     - *Fix:* Restored _rebuildUnsortedViewMap(_unsortedViewMap, _unsortedTailOffsetBase) and reset _unsortedViewMap and _unsortedTailOffsetBase when !_isFilterActive() && _sortSpecs.length === 0.

130. **[Medium] Multi-level sort on same column only removes and restores first sort spec on structural ops (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* deleteColumn, deleteColumns, copyColumnsTo, concatColumns, and splitColumn used findIndex to remove only the first sort spec for an affected column, leaving secondary levels on deleted/overwritten columns and failing to restore all levels on undo.
     - *Fix:* Collected and removed all matching sort specs as indexed removedSorts arrays and restored every removed level in index order during undo().

131. **[Medium] scanColumnSplitParts wholeCol mode scans only filtered rows and fallback skips physical formulas (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a filter was active, scanColumnSplitParts({ wholeCol: true }) sent only _filteredRowIds to workers (truncating split-part counts from hidden rows in whole-column lazy ASTs), and the main-thread fallback omitted evaluating physical formulas.
     - *Fix:* Set useSubset = false when wholeCol is true and added physical formula pre-evaluation in the main-thread fallback scan.

132. **[Medium] scanDuplicateRows fallback hashes raw physical formula strings instead of evaluated values (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On >4,096-row datasets running the main-thread fallback scan, physical =... cells were hashed verbatim rather than evaluated, failing to detect duplicates like '15' vs '=10+5'.
     - *Fix:* Batched and evaluated uncached physical and concatSpec formulas per page via _evaluateCanonicalFormulaBatch inside the fallback dedupe scan.

133. **[Medium] scanColumnSplitParts and scanDuplicateRows lack try/catch fallback on worker failures (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Unlike filter, sort, facets, and stats, _pool.runBatch calls in scanColumnSplitParts and scanDuplicateRows were not wrapped in try/catch, rejecting the operation instead of falling back to the main-thread scan on worker NotReadableError.
     - *Fix:* Wrapped _pool.runBatch in try/catch with main-thread fallback execution in both scanColumnSplitParts and scanDuplicateRows.

134. **[High] Unique Rows with Count column at 16,384 columns (XFD) silently drops counts and shows false toast (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* At the MAX_CSV_COLUMNS (16,384 / XFD) boundary, removeDuplicateRows deleted duplicate rows before insertColumn failed to create the occurrence count column, and with zero duplicates applyDedupeModal displayed 'No duplicate rows found.' instead of a column-limit warning.
     - *Fix:* Pre-checked _canInsertColumnAt before deleting rows in removeDuplicateRows (returning { removedCount: 0, countCol: -1, colLimitReached: true } with a max-columns warning) and displayed an XFD 16,384-column limit error toast in applyDedupeModal.

#### Physical & Virtual (concatSpec) Formula Lineage & Cold-Page Dependencies

135. **[Medium] Missing currentKey in overlay, inserted-row, and sort-merge formula evaluations (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _collectOverlayForRange, _getInsertedRowCellValue, and readPhysCellForMerge called evaluateFormula without currentKey, weakening direct self-reference cycle detection when _viewMap was active.
     - *Fix:* Passed a valid currentKey into evaluateFormula across all three call sites.

136. **[Medium] Physical formula column rewrites skipped in filter, facets, sort, workers, and no-op edit check (`web/js/lazy-store.js, web/js/worker-task.js`)**
     - *Root cause & trigger:* After deleting a column, filter scans, facets, and sort fallbacks still saw un-rewritten CSV formula text (e.g., =B1+C1 instead of =A1+B1), and setCellsBatch compared edits against un-rewritten raw formulas so writing '=B1+C1' was treated as a no-op.
     - *Fix:* Applied _rewritePhysFormulaString across fallback filter, sort, facets, and setCellsBatch checks, and passed physFormulaColOps into worker scanFilter, sortChunk, extractSortKeys, and computeFacets while bypassing raw-byte fast paths on '=' fields.

137. **[Critical] Infinite 64-page LRU thrashing on large-range formulas and cold-dep coercion to zero (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Formulas such as =SUM(F1:F50000) spanned 196 pages (>64-page _pageCache), causing getCell to evict page 1 before finishing in an endless '⋯' loop; readRangeCells and fallback computeSelectionStats coerced uncached out-of-range deps to '' (0); and worker stats skipped edited formulas.
     - *Fix:* Added _formulaEvalCache with non-evicting _loadFormulaDepPages async resolution in getCell and readRangeCells, added formula dep preloading in fallback stats, and pre-evaluated edited formulas for worker stats.

138. **[High] deleteRows and insertRow while sorted shifted formulas by sorted view indices (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When _sortSpecs was non-empty, deleteRows and insertRow recorded _physFormulaColOps and rewrote _cellEdits using temporary sorted viewRow indices instead of canonical unsorted row order. Clearing the sort left formulas referencing wrong rows (for example =A5+B5 corrupted to =A3+B3).
     - *Fix:* Added _getCanonicalUnsortedIndexMap to compute pre-mutation canonical unsorted row indices whenever _sortSpecs is active and grouped deleted indices into descending contiguous runs for formula shifting.

139. **[High] Filtered deleteRows shifted formula references using filtered viewRow indices (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a filter was active with _unfilteredViewMap === null, deleteRows recorded unfilteredIdx = -1 and fell back to filtered viewRow (e.g., 0 and 1), rewriting both _cellEdits and cold physical CSV formulas as if the wrong rows were deleted.
     - *Fix:* Materialized _unfilteredViewMap before computing unfilteredIdxMap inside deleteRows so deleted physical and promoted rows retain exact canonical unfilteredIdx values.

140. **[High] sortRange moved formulas without translating relative row references (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* sortRange copied formula strings verbatim to destination rows without shifting relative row references, and filtered ranges required canonical row deltas across hidden intermediate rows rather than view-row offsets.
     - *Fix:* Translated moved formula cells via translateFormulaReferences(nextVal, deltaRow, 0), using _getCanonicalRowForViewRow deltas when filterActive is true.

141. **[Medium] _getCanonicalUnsortedIndexMap ignored _unsortedViewMap and misranked inserted rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _getCanonicalUnsortedIndexMap assumed all _insertedRows sat after _totalPhysicalRows even when _unsortedViewMap existed, producing incorrect canonical indices during formula shifting on sorted sheets with inserted rows.
     - *Fix:* Iterated this._unsortedViewMap when non-null (skipping deleted/dead rows and appending remaining live _insertedRows) and skipped _deletedTailRows when null.

142. **[High] Sorted views and exports displayed, stored, and exported stale unsorted formula coordinates (`web/js/csv-slice-parser.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a whole-sheet sort was active, stored formulas remained in canonical unsorted row coordinates while rows moved to sorted view coordinates, causing displayed, edited, and exported formulas to reference the wrong rows.
     - *Fix:* Exported remapFormulaRowReferences and added lazy cached _getSortFormulaMapper with _toViewFormulaIfSorted/_toCanonicalFormulaIfSorted across getRawCell, _getRawCellWithTempPages, _peekRawCellForFormula, setCellsBatch, and exportCsv (including exportRowRemapper for sorted-then-filtered full exports).

143. **[High] Filtered formula evaluation resolved against filtered rows and raised false #CYCLE! errors (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Under active filters (including sort-then-filter when _unsortedViewMap === null), formula evaluation resolved coordinates in the filtered _viewMap and keyed cycle detection by viewRow, reading wrong cells and raising false #CYCLE! errors.
     - *Fix:* Added _getCanonicalUnfilteredMapper (covering all _sortSpecs.length > 0 cases), _getRowIdForCanonicalUnfilteredRow, and _peekCanonicalRawCellForFormula, keying cycle checks by canonical uRow when filtered.

144. **[High] insertRow corrupts formula row references while view sort is active (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When inserting a row while sorted, sortedShiftRow disagreed with where the row landed in canonical order: when _unsortedViewMap was null it shifted formulas by the anchor row's canonical index even though _rebuildUnsortedViewMap appended inserted rows at the end, and when inserting at an already-inserted row the !isInsertedRowId guard skipped formula shifting despite splicing into _unsortedViewMap.
     - *Fix:* Materialized _unsortedViewMap and promoted virtual tail rows up to the anchor before splicing once at insAt, computed sortedShiftRow by counting live rows before insAt without gating on !isInsertedRowId, and mirrored promotion/rollback in undo() and redo().

145. **[High] insertRow while filtered leaves _unfilteredViewMap null and shifts formulas by view index (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a filter was active (unsorted) and _unfilteredViewMap was null, insertRow did not materialize _unfilteredViewMap, leaving unfilteredInsAt at -1 so formulas shifted by the filtered view row instead of the canonical row index and clearing the filter misplaced the inserted row; _reconcileViewAfterRemovedFilter also omitted skipping _deletedTailRows.
     - *Fix:* Materialized _unfilteredViewMap (promoting virtual tail rows up to anchorRowId) to compute canonical unfilteredInsAt in insertRow, skipped _deletedTailRows in _reconcileViewAfterRemovedFilter, guarded _viewMap tail promotion on !this._isFilterActive(), and synced undo() and redo().

146. **[High] applySort evaluates non-contiguous range formulas against wrong sorted-view rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When sorting scattered a formula range so its rows were no longer contiguous in view order, remapFormulaRowReferences returned the un-remapped canonical range, yet getCell and related loaders evaluated it in sorted-view coordinates whenever no filter was active.
     - *Fix:* Added _getCanonicalRawFormulaForViewRow and switched formula evaluation and dependency loading to canonical formulas and coordinates whenever _isFilterActive() || _sortSpecs.length > 0 across getCell, _loadFormulaDepPages, _flushAsyncFormulaResolves, overlays, readRangeCells, sortRange, and computeSelectionStats.

147. **[High] sortRange and compactRange double-remap scattered canonical range formulas in sorted views (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _toViewFormulaIfSorted left non-contiguous ranges in canonical coordinates, translateFormulaReferences shifted them by view delta, and setCellsBatch/pasteMatrix then ran _toCanonicalFormulaIfSorted treating canonical row numbers as sorted-view rows.
     - *Fix:* Added _translateCanonicalFormulaForViewMove and canonicalFormulas: true handling on setCellsBatch and pasteMatrix for sortRange and removeDuplicateRows compactRange to avoid double-remapping.

148. **[Medium] Scoped splitColumn with replaceSource overwrites unsplit formula cells with evaluated text (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In scoped splitColumn(..., { replaceSource: true, wholeCol: false }), unchanged detection compared only the evaluated value against part0, replacing formulas that lacked the separator with static evaluated strings.
     - *Fix:* Checked whether either evaluated value or prior raw value matched part0 so unsplit formula cells retain their original formula.

149. **[Medium] copyColumnsTo fails to translate physical CSV formulas by deltaCol (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* copyColumnsTo translated only formulas stored in _cellEdits by deltaCol, leaving unedited physical CSV formula cells pointing at the source column's original relative references.
     - *Fix:* Applied deltaCol formula translation to physical formula cells when copying a formula-enabled column with deltaCol !== 0.

150. **[High] `copyColumnsTo` timeless `physFormulaDelta` missing from workers and mis-ordered (`web/js/lazy-store.js, web/js/worker-task.js`)**
     - *Root cause & trigger:* `copyColumnsTo` stored a timeless `colDef.physFormulaDelta` that was never transmitted to `worker-task.js` and was applied out of chronological order relative to later `_physFormulaColOps` (`insertColumn`, `deleteColumns`, `moveColumns`), causing cached rows, uncached pages, worker filters, and exports to diverge.
     - *Fix:* Replaced `physFormulaDelta` with chronological `translateCol` operations keyed by `formulaLineageIds`, serialized via `_getWorkerPhysFormulaColOps()`.

151. **[Medium] Unedited formula-enabled `concatSpec` columns ignored subsequent column ops (`web/js/lazy-store.js, web/js/worker-task.js`)**
     - *Root cause & trigger:* Promoting a split/concatenated column to a formula-enabled type never recorded when promotion happened, so unedited cells skipped `_physFormulaColOps` recorded after promotion on both the main thread and workers.
     - *Fix:* Tracked `concatFormulaBaseOpId` on promotion and threaded `colConcatFormulaBaseOpIds` across worker dispatch sites so only ops `> baseOpId` replay.

152. **[High] `handleScanColumnSplitParts` double-applied `applyPhysFormulaOps` (`web/js/worker-task.js`)**
     - *Root cause & trigger:* `getLogicalFieldValue` already applied `applyPhysFormulaOps` on a `concatSpec` formula column, then `tryRecordConcatFormula` applied it a second time (`=A1*3` -> `=B1*3` -> `=C1*3`), diverging worker split scans from the main thread.
     - *Fix:* Passed the already-rewritten string directly to `tryRecordConcatFormula` without re-applying column ops.

153. **[Medium] `setColumnType` overwrote `concatFormulaBaseOpId` on repeated toggles (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Toggling a `concatSpec` column `string -> number` unconditionally reassigned `def.concatFormulaBaseOpId = this._physFormulaOpSeq`, erasing shifts recorded after its original promotion.
     - *Fix:* Stamped `def.concatFormulaBaseOpId` only when `def.concatFormulaBaseOpId === undefined`.

154. **[Medium] Hardcoded `maxDepth = 4` in `_loadFormulaDepPages` callers truncated 6-hop cold-page formulas (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `scanDuplicateRows`, `readRangeCells`, and both call sites in `computeSelectionStats` hardcoded `maxDepth = 4` instead of `_loadFormulaDepPages`'s default `6`, leaving root pages unloaded on 5- to 6-hop cold-page chains and silently evaluating unloaded roots as `0` (e.g., `25` instead of `65`).
     - *Fix:* Aligned all four call sites to `maxDepth = 6`.

#### Formula-Aware Column Type Inference & Header-Row Toggling

155. **[Low] setColumnType leaves numeric visualization active when switching column away from number (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Manually changing a column with an active heatmap or bar visualization to string (or another non-numeric type) left def.viz enabled instead of suspending it.
     - *Fix:* Saved def._savedViz and reset def.viz.mode to 'none' in setColumnType whenever a column's effective type changes away from 'number'.

156. **[High] _widenBaseColCount corrupts origCol mapping during concurrent indexing column edits (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _widenBaseColCount assumed array index c still matched physical CSV column origCol after insertColumn or deleteColumn ran during background indexing and never cleared isTrailing, duplicating or skipping CSV columns.
     - *Fix:* Tracked _discoveredCsvCols, skipped already-present origCol indices, promoted available isTrailing slots while clearing isTrailing = false, and preserved async column shifts.

157. **[Medium] Widened and inserted columns miss type metadata, _viewVersion bump, and inference (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Columns created by _widenBaseColCount and insertColumn omitted autoType, autoBinaryBool, and typeManual fields, _widenBaseColCount did not bump _viewVersion or skip deleted origCols, and newly discovered CSV columns stayed hardcoded as string.
     - *Fix:* Tracked _deletedOrigCols, initialized all type metadata fields, bumped _columnsVersion and _viewVersion in _widenBaseColCount, preserved fallback columns when all base columns were deleted, and ran _inferSingleColAutoType post-indexing.

158. **[Medium] inferColumnTypes and detectHasHeader fail to recognize CSV-backed formula cells (`web/js/csv-slice-parser.js`)**
     - *Root cause & trigger:* inferColumnTypes inspected raw =... strings instead of evaluated values (misclassifying numeric formula columns as string), and detectHasHeader did not treat formula-like first-row values such as =A1+B1 as data, misclassifying headerless CSVs with formulas in row 1 as having headers.
     - *Fix:* Evaluated in-sample formula cells before numeric/date inference in inferColumnTypes (skipping unresolved out-of-sample rows) and added FORMULA_LIKE_CELL_RE detection to detectHasHeader.

159. **[Medium] FORMULA_LIKE_CELL_RE rejects valid unary-signed and leading-dot formulas (`web/js/csv-slice-parser.js`)**
     - *Root cause & trigger:* FORMULA_LIKE_CELL_RE allowed an optional sign only immediately before digits, rejecting valid formulas like =-A1, =+A1, =-$A$1, =-SUM(A1:A5), =-(1+2), =.5+1, and =-.5*2 and causing inferColumnTypes to classify them as plain-text columns.
     - *Fix:* Extended FORMULA_LIKE_CELL_RE to /^=\s*[+-]*\s*(?:\d|\.\d|\$?[A-Za-z]{1,3}\$?\d+\b|[A-Za-z_][A-Za-z0-9_]*\s*\(|\()/.

160. **[Low] inferColumnTypes counts whitespace-only cells as non-empty strings (`web/js/csv-slice-parser.js`)**
     - *Root cause & trigger:* inferColumnTypes incremented nonEmpty for whitespace-only cells, diluting numeric ratios below the 0.85 inference threshold and diverging from inferBinaryBoolCols, compareSortValues, and empty filters.
     - *Fix:* Skipped strings with v.trim().length === 0 before incrementing nonEmpty.

161. **[Critical] setHasHeader(true) crashes calling nonexistent ensureRangeLoaded when view row 0 is uncached (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Promoting row 0 to header on a multi-page headerless CSV whose sorted viewRow 0 resided on an uncached page called this.ensureRangeLoaded(), which did not exist on LazyCsvStore and threw a TypeError.
     - *Fix:* Implemented async ensureRangeLoaded(r1, r2) to hydrate uncached physical pages into _pageCache and _parsedRowLRU.

162. **[Critical] setHasHeader reloads _originalBlob and wipes saved mutations on >250,000-row datasets (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On datasets exceeding 250,000 rows after markSaved() (or undo back to rev 0), setHasHeader triggered the raw _originalBlob reload fast-path and destroyed saved edits, inserted columns, and redo history.
     - *Fix:* Gated raw-blob reload strictly on isPristineDataset (zero rev, empty undo/redo stacks, and no edits, structural ops, bitmaps, or manual types), using the undoable headerRowMode path otherwise.

163. **[High] setHasHeader(false) while sorted or filtered inserts demoted header row at wrong canonical position (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Demoting the header row while sorted or filtered routed through normal view-index insertRow(0), placing the header row in the middle of canonical order (or at the end when 0 filtered rows matched) instead of canonical row 0.
     - *Fix:* Added canonicalTop: true insertion support in insertRow, redo(), and getViewStateAtHistoryIndex so demoted headers always land at canonical index 0.

164. **[High] setHasHeader(true) wipes unloaded formula headers via synchronous getCell(0, c) (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* setHasHeader(true) read row 0 via synchronous getCell(0, c), so formulas with uncached dependency pages returned the loading sentinel and were promoted as empty header strings.
     - *Fix:* Read row 0 via await readRangeCells(0, 0, 0, colCount - 1, { raw: true }) to preserve literal cell text symmetrically with setHasHeader(false).

165. **[Medium] `_inferSingleColAutoType` passed 1-column rows to `inferColumnTypes` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Passing `[val]` dropped all sibling columns, turning `=A1*2` into `#CYCLE!` (`'string'`) and `=B1` on text column `B` into out-of-bounds empty (`'number'`), corrupting `setColumnType(col, 'auto')` and `setHasHeader(true)`.
     - *Fix:* Built full `colCount`-wide loaded raw rows whenever formula-like cells are present.

166. **[Medium] `_inferSingleColAutoType` read unshifted raw formulas while `type === 'string'` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `getRawCell` skipped `_rewritePhysFormulaString` while `!_isFormulaEnabledCol(colDef)`, passing stale unshifted formulas after `insertColumn` / `moveColumns` when toggling `string -> auto`.
     - *Fix:* Rewrote unedited target-column physical and `concatSpec` formulas (when `concatFormulaBaseOpId !== undefined`) via `_rewritePhysFormulaString` during inference without rewriting plain-text `=` literals in other columns.

167. **[Medium] `_inferSingleColAutoType` sampled filtered view rows instead of canonical unfiltered rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Sampling `0..getRowCount()-1` under an active filter caused canonical row references (`=B30..=B40`) to fall out of sample, wrongly promoting plain-text formula columns to `'number'`.
     - *Fix:* Sampled canonical unfiltered rows using `_getCanonicalUnfilteredRowCount()` and `_peekCanonicalRawCellForFormula`.

#### Compound Undo Atomicity & Myers / Mode-A / Mode-B History Diff Engine

168. **[High] deleteColumn leaves stale filtered view active and fails to restore filter/sort on undo (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _shiftColIndicesInState dropped the deleted column's filter entry without clearing _filteredRowIds or rebuilding _viewMap and without saving the dropped filter or sort spec on the undo entry, leaving rows trapped under a zero-filter state.
     - *Fix:* Snapshotted removedFilter and removedSort on the deleteColumn undo entry, reconciled or recomputed filtered state on delete and redo, and restored both specs on undo.

169. **[Low] History structural notice mixes pre- and post-delete column letters without separators (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* createHistoryDiffSession emitted column letters from mixed snapshot indices across interleaved insert, rename, and delete column operations, and #hm-structural-notice rendered adjacent chip elements with no text delimiter.
     - *Fix:* Reconstructed beforeColIds and afterColIds so deleted columns use before-snapshot letters and added or renamed columns use after-snapshot letters, and separated notice chips with ' · ' delimiters.

170. **[Medium] Unbounded undo stack cell-change retention allows excessive heap growth (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _pushUndo capped _undoStack only by step count (500) without bounding total cell-change objects, enabling large batch edits, pastes, or sortRange operations to retain hundreds of MB or more in RAM.
     - *Fix:* Added MAX_UNDO_CHANGES = 200_000 and _estimateUndoEntryChanges in _pushUndo to evict oldest entries past the change budget while always retaining at least the newest entry.

171. **[High] Deleting sorted or final filtered column leaves stale order or misplaced inserted rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _reconcileViewAfterRemovedFilter dumped inserted rows at index 0, leaked _unfilteredViewMap, and reset _tailOffsetBase = 0, while deleteColumn and redo skipped reconciliation when only removedSort lived on the deleted column.
     - *Fix:* Rebuilt _reconcileViewAfterRemovedFilter to preserve savedUnfiltered, blank-sheet, and inserted-row ordering, and invoked it whenever removedFilter !== null or removedSort !== null.

172. **[High] Undo eviction mislabels earliest retained state as Original and undercounts deleteRows (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* After _undoStack.shift() evicted older history, getHistoryTimeline exposed no truncation metadata so the UI falsely labeled the oldest retained state 'Original', and _estimateUndoEntryChanges ignored entries and tailCleared so multi-row deleteRows counted as 1 change.
     - *Fix:* Tracked _evictedUndoCount and _evictedBaseTime in _pushUndo, returned truncated, evictedCount, and baseTimestamp from getHistoryTimeline, counted entries plus tailCleared for deleteRows, and labeled truncated base states 'Earliest Retained' in the UI.

173. **[Medium] Cell Diff displays stale edit-time column letters after column insert or delete (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* createHistoryDiffSession cell mode formatted cell targets using item.col captured when each edit ran rather than resolving colId at toIndex, producing colliding target addresses on column C row 2 after shifting columns.
     - *Fix:* Hoisted getColIdsAtHistoryIndex above Mode A and resolved ch.colId and rec.colId against target/source column snapshots in both Mode A and Mode B cell diff paths.

174. **[High] Uncached blank CSV clears show false-positive empty diff rows and inflated totals (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* clearColumnsInRange assumed uncached physical CSV cells were non-empty; after ensureHistoryDiffRowsLoaded hydrated blank backing rows, Cell Diff and Entry Diff still displayed empty-to-empty rows and #hm-diff-meta counted them in totals.
     - *Fix:* Marked hydrated equal cell rows and zero-change entry rows noOp = true, skipped them in appendNextHistoryDiffPage, and subtracted state.history.prunedCount inside updateHistoryDiffMeta.

175. **[Critical] Non-lazy clearColBitmap diff expansion freezes and spikes +223 MB RAM on 1M rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* createHistoryDiffSession walked every set bit of ce.deltaBits into cellChanges and foldedItems in both Mode A and Mode B, consuming 223 MB and 3.3s on a 1M-row clear and risking >1.1 GB OOM at 5M rows.
     - *Fix:* Implemented buildBitmapPopIndex and selectKthSetBit virtualized Mode-A segments and Mode-B netBitmapOps layers for cell and entry diffs (forward and reverse), cutting 5M-row (10M-cell) diff sessions to ~0.4 MB heap delta.

176. **[High] Diff context and initial-value resolution ignore clearColBitmap and bail past 8,000 ops (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* setCellsBatch recorded hadPrev: false on bitmap-cleared cells so diffs displayed pre-clear CSV values (or hid restores), _resolveEntryDiffFields skipped clearColBitmap rollbacks/rollforwards, ignored formula ops, and bailed above 8,000 ops leaking future edits, and _peekDeletedRowPreview showed cleared CSV values.
     - *Fix:* Recorded prevClearedByBitmap: true, added _isCellClearedByBitmapAtHistoryIndex and _rewritePhysFormulaAtHistoryIndex, handled clearColBitmap in both directions with lazy O(1) _byRowId maps (removing the 8,000-op bailout), and checked bitmap clears in _peekDeletedRowPreview.

177. **[Medium] Canceled insert-rename-delete column emits ghost rename diff and misaligned viewRow (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Mode B canceled insertColumn plus deleteColumn in colOps without pruning renameChanges or cellChanges for canceled column or row IDs, and reverse iteration left existing.viewRow set to the wrong endpoint.
     - *Fix:* Tracked canceledColIds and canceledRowIds in Mode B to skip orphaned renames, cells, and bitmaps, and resolved viewRow consistently on the toIndex side.

178. **[High] Mode B emits 60,000 orphaned bitmap diffs for structurally deleted columns (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* finalizeFolded removed canceledColIds from netBitmapOps but never deleted colOps.keys(), so clearing a column and then deleting it emitted 60,001 cell/entry diffs instead of 1 deleteColumn item.
     - *Fix:* Deleted all colOps.keys() from netBitmapOps and skipped colOps.has(rec.colId) entries in cellChanges pruning for both Entry Diff and Cell Diff.

179. **[High] Mode B reverse diff overwrites prevEdits custom value with raw CSV value on bitmap overlap (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Because clearColumnsInRange also sets deltaBits for rows recorded in prevEdits, the subsequent expSet overwrite loop replaced the prior custom edit ('CustomA') with the backing CSV value ('Europe') during reverse diffing.
     - *Fix:* Collected prevEditRowIds per colEntry in Mode B clearColBitmap folding and skipped expSet overwrites for any row ID present in prevEditRowIds.

180. **[Medium] Uncached net-zero restored cells remain unpruned and >100K diff search fails silently (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* Comparing BACKING_VALUE_REF to a restored original string evaluated false in finalizeFolded, leaving spurious diffs until hydrated, and prepareForSearch silently skipped backing hydration above 100,000 items with no UI notice.
     - *Fix:* Marked hydrated net-zero cell and entry rows noOp = true, skipped them in filterChunk, exposed session.unhydratedSearchSkipped, and appended '(address search only on >100K diff)' in updateHistoryDiffMeta.

181. **[High] createHistoryDiffSession ignored entry.formulaRewrites on structural row and column edits (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Mode B, Mode A, and _resolveEntryDiffFields skipped entry.formulaRewrites attached to insertRow, deleteRows, insertColumn, deleteColumn, and deleteColumns, so History Diff displayed stale pre-shift formulas instead of shifted or #REF! results.
     - *Fix:* Replayed entry.formulaRewrites in Mode B and _resolveEntryDiffFields, and routed single-step Mode A structural operations carrying formulaRewrites or tail shifts through Mode B.

182. **[High] Deleted physical row previews rewrote formulas at live state instead of pre-delete baseline (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _peekDeletedRowPreview and _resolveEntryDiffFields called live _rewritePhysFormulaString when rendering deleteRow entries, turning a deleted row's '=B1+C1' into '=#REF!+#REF!' after subsequent deletions.
     - *Fix:* Threaded the baseline history index and step list into _peekDeletedRowPreview, _resolveDiffRow, ensureHistoryDiffRowsLoaded, and _resolveEntryDiffFields so physical formulas and bitmaps resolve at the pre-delete state.

183. **[High] Mode B recordCellChange resolved initial physical formulas at stepIdx instead of comparison baseline (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a physical cell had no prior edit record in Mode B, recordCellChange resolved its initial value at stepIdx rather than the start of the compared range, leaking intermediate structural formula shifts into the baseline side.
     - *Fix:* Resolved the first observation of unmodified physical formulas at baselineIdx (reverse ? to : from) in recordCellChange.

184. **[Medium] Mode B cell diff emitted duplicate cell rows and stale edited previews for deleted rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In cell granularity, finalizeFolded did not skip cellChanges belonging to rows also in rowOps, and _peekDeletedRowPreview read live _cellEdits. Editing a row and then deleting it emitted both the deleteRow item with the edited value and a redundant cell diff row.
     - *Fix:* Skipped rowOps.has(rec.rowId) in the cell-granularity branch of finalizeFolded and resolved cell edits inside _peekDeletedRowPreview at the baseline history index.

185. **[Critical] createHistoryDiffSession ignored entry.tailShift on deleteRows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* undo and redo shifted virtual tail _cellEdits keys according to entry.tailShift, but the History Diff engine never processed tailShift, dropping moved tail values and emitting incorrect row numbers across blank sheets and CSVs.
     - *Fix:* Snapshotted virtual tail edits in deleteRows to record net tailCellDeltas and baseRowDelta, routed Mode A deleteRows with tailCellDeltas or formulaRewrites through Mode B, and replayed tailCellDeltas in Mode B and _resolveEntryDiffFields.

186. **[High] resolveViewRowForRowId mapped virtual tail rows to row 0 (A1) (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Because VIRTUAL_TAIL_ROW_BASE (0xC0000000) is greater than INSERTED_ROW_BASE, isInsertedRowId returned true for virtual tail rows, causing resolveViewRowForRowId to fall back to viewRow 0 whenever _viewMap was null or omitted the tail row.
     - *Fix:* Checked isVirtualTailRowId(rowId) before isInsertedRowId(rowId) in resolveViewRowForRowId and computed fallback offsets from baseCount and tailBase.

187. **[High] Reverse History Diff dropped intra-batch duplicate-cell edits (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When reverse was true in Mode B, createHistoryDiffSession iterated entry.changes (and related arrays) in forward index order instead of reverse order, folding repeated edits to the same (rowId, colId) inside one batch down to identical left/right values and dropping them.
     - *Fix:* Reversed iteration order when reverse is true in Mode B for cells, clearColBitmap prevEdits, deleteRows tailList, and formulaRewrites, and routed Mode A batches with duplicate (rowId, colId) keys through Mode B.

188. **[High] Reverse diffs shifted virtual tail viewRow indices across base+tail spanning deleteRows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* createHistoryDiffSession evaluated getBaseAndTailAtHistoryIndex(to) instead of Math.max(from, to) and let reverse iterations overwrite existing viewRow/col metadata, breaking forward/reverse symmetry and mapping deleted or post-delete virtual tail edits to wrong row numbers.
     - *Fix:* Computed target view base and tail offsets at Math.max(from, to) and guarded existing.viewRow and existing.col overwrites with !reverse.

189. **[High] Virtual-tail diff viewRows collapsed to 0 when viewing history before insertRow (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* resolveViewRowForRowId read live store._viewMap and _tailOffsetBase from curHistIdx rather than Math.max(from, to), so negative offsets (baseCount - tBase) clamped to 0 and caused distinct virtual tail rows to collide at A1 / Row 1.
     - *Fix:* Replaced getBaseAndTailAtHistoryIndex with getViewStateAtHistoryIndex(Math.max(from, to)) returning an O(1) indexMap and resolved viewRow against that state in resolveViewRowForRowId and finalizeFolded.

190. **[High] Forward and reverse History Diff reported asymmetric column coordinates after deleteColumns (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Mode A and Mode B looked up colId in afterColIds before beforeColIds, which depended on comparison direction and assigned different column indices and cell addresses to forward versus reverse diffs across column deletions.
     - *Fix:* Computed laterColIds and earlierColIds from Math.max(from, to) and Math.min(from, to) and applied a shared resolveDiffCol helper across Mode A and Mode B.

191. **[High] Reverse deleteRows folding processed tailCellDeltas before formulaRewrites (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In Mode B reverse traversal, deleteRows folded tailCellDeltas before formulaRewrites instead of LIFO reverse order, cancelling overlapping cell creation and formula rewrite edits and dropping the cell from reverse diffs.
     - *Fix:* Split Mode B deleteRows into 3 sub-phases so reverse traversal folds formulaRewrites in reverse order before tailList, while forward traversal folds tailList and baseList before forward formulaRewrites.

192. **[High] Mutable colDef aliasing and cursor-dependent colsSnapshot violated History Diff cursor invariance (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* renameColumn mutated colDef objects shared between _columns and undo entries, and createHistoryDiffSession read live _columns, _baseColCount, and tail bounds from curHistIdx, leaking later column deletes or renames into earlier diffs.
     - *Fix:* Cloned colDef and fallbackCols on structural undo/redo entries, reconstructed column snapshots at Math.max(from, to) and Math.min(from, to) via getColsStateAtHistoryIndex, attached previewCols to deleteRow items, and added baseColCountOverride to _buildEntryDiffColumns.

193. **[Medium] insertRow and deleteRow previews were asymmetric in Cell Diff mode (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In Cell Diff mode, insertRow hardcoded 'New blank row' while deleteRow peeked cell contents or returned 'Row data', causing forward/reverse diffs of the same row operation to disagree.
     - *Fix:* Standardized the empty-row fallback to 'Blank row', attached symmetric baselineHistIdx and previewCols in finalizeFolded, and resolved insertRow previews via _peekDeletedRowPreview and ensureHistoryDiffRowsLoaded.

194. **[High] ensureHistoryDiffRowsLoaded returned without awaiting in-flight page fetches (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* ensureHistoryDiffRowsLoaded called _flushPrefetch(), which skipped pages already inside _inFlightPages without awaiting their completion, leaving cold diff rows unhydrated with needsBacking=true and '⋯' placeholders.
     - *Fix:* Tracked per-group promises in _inFlightPagePromises, awaited them inside ensureHistoryDiffRowsLoaded, and added a _loadTempPagesMap fallback for pages evicted from cache.

195. **[High] Concurrent ensureHistoryDiffRowsLoaded calls overwrote hydrated previews with live state (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* After awaiting cold page loads, the hydration loop did not re-check row.needsBacking; a second overlapping call processed a row already hydrated and cleared (backingAllSteps = null) by the first call, leaking live _cellEdits and _columns into historical previews.
     - *Fix:* Added if (!row.needsBacking) continue; at the top of the post-await hydration loop in ensureHistoryDiffRowsLoaded.

196. **[High] Deleted-column tailCellDeltas and dead-row rewrites created ghost diffs on Column A (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* deleteRows emitted tailCellDeltas for stale deleted colIds with col fallback 0, and finalizeFolded() did not exclude colIds/rowIds absent from both endpoints, causing resolveDiffCol(colId, 0) to render ghost diffs on Column A.
     - *Fix:* Skipped colIdx < 0 in deleteRows tailCellDeltas and filtered renameChanges, netBitmapOps, and cellChanges in finalizeFolded() against endpointColIdSet and isRowLiveAtEitherEndpoint.

197. **[Low] _peekDeletedRowPreview capped column scan at 24 and hid edits in wider columns (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _peekDeletedRowPreview limited preview scanning to Math.min(colsSnapshot.length, 24), causing deleted rows whose edits were only at column index >= 24 to display 'Blank row'.
     - *Fix:* Changed maxCols to colsSnapshot.length while keeping the existing 6-field summary cap.

198. **[Medium] Entry diff evaluated BACKING_VALUE_REF physical formulas at toIndex instead of fromIndex (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _resolveEntryDiffFields always passed compareEndIdx (toIndex) to _rewritePhysFormulaAtHistoryIndex, so forward multi-step Entry Diffs showed the shifted toIndex formula on the fromIndex side and broke swap symmetry.
     - *Fix:* Threaded compareStartIdx into _resolveEntryDiffFields, _resolveDiffRow, ensureHistoryDiffRowsLoaded, and all 12 createHistoryDiffSession call sites while tracking ctxIsPhys so left-side physical formulas evaluate at leftHistIdx.

199. **[Medium] Entry diff leaked edits from newly inserted columns onto both sides on forward diffs (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _resolveEntryDiffFields built context only at toIndex and did not mask by column existence at each endpoint, causing edits in an inserted column (origCol === -1) to appear on both sides in forward diffs and vanish on both sides in reverse diffs.
     - *Fix:* Factored buildRowCtxAt(targetHistIdx) to evaluate leftCtxMap and rightCtxMap symmetrically, threaded fromColIdSet/toColIdSet through _resolveDiffRow and ensureHistoryDiffRowsLoaded, and masked each side by endpoint column existence.

200. **[Medium] Entry diff deleteRow used right-side context and dropped inserted-column edits (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In kind === 'deleteRow', _resolveEntryDiffFields read baseValRight/rightCtxVal (zeroed when the column did not exist at toIndex), dropping edits made in inserted columns and breaking swap symmetry with insertRow.
     - *Fix:* Switched deleteRow to baseValLeft/leftCtxVal and included used columns from earlierColsState absent from laterColIds in finalizeFolded() extraColIds.

201. **[High] getViewStateAtHistoryIndex broke cursor invariance under active filters and promoted tail rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Forward replay gated promoted tail pushes on isBlank (skipping CSV-backed sheets), advanced tailBase without appending promoted rowIds to vm, and started from live filtered _viewMap, shifting historical diff coordinates with _undoStack.length.
     - *Fix:* Rewrote getViewStateAtHistoryIndex to replay deterministically forward from unfiltered state 0 (with canonical base fallback after 500 evicted steps) and routed Mode A/B viewRow resolution through resolveRefViewRow.

202. **[High] Pre-indexing setCell on estimated out-of-bounds rows stayed permanently pending in diffs (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Editing a row >= finalTotalPhysicalRows before background indexing finished stored a physical rowId beyond _indexedPageCount * pageSize, causing ensureHistoryDiffRowsLoaded to skip non-existent pages forever and leave diff rows stuck with needsBacking: true.
     - *Fix:* Remapped out-of-bounds physical rowIds in _cellEdits, views, and undo/redo stacks to virtual tail IDs upon indexing completion and guarded _peekBackingCellValue, _peekDeletedRowPreview, _resolveEntryDiffFields, and resolveInitialValueAtStep against out-of-bounds ids.

203. **[Medium] Spurious renameColumn emitted alongside insertColumn or deleteColumn in history diff (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In createHistoryDiffSession finalizeFolded(), the renameChanges loop omitted checking colOps.has(rec.colId) while inserted and deleted columns still satisfied endpointColIdSet.has(rec.colId), emitting both the structural column op (with an intermediate name) and a spurious renameColumn entry.
     - *Fix:* Moved endpoint column snapshots above the colOps loop to emit each column's actual endpoint name and added colOps.has(rec.colId) to the renameChanges skip guard.

204. **[Medium] Cold-page Entry Diff emits phantom row for reverted edits alongside column deletion (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On evicted pages, finalizeFolded() could not fold A->B->A reverts because resolveInitialValueAtStep returned a backing reference; during hydration _resolveEntryDiffFields() counted deleted columns in changedCount so unchanged surviving rows stayed noOp: false, and Mode A filterChunk did not skip noOp rows.
     - *Fix:* Tracked survivingChangedCount and isNoOpEntry in _resolveEntryDiffFields(), propagated noOp in _resolveDiffRow() and ensureHistoryDiffRowsLoaded(), and skipped noOp rows across all three Mode A filterChunk paths.

205. **[Medium] setCellsBatch and pasteMatrix auto-promote column type to number without reverting on undo (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Formula auto-promotion mutated colDef.type from 'string' to 'number' without recording the prior type metadata on 'cells' or 'pasteBlock' undo entries, so undo left the column promoted.
     - *Fix:* Recorded autoPromotedCols (colId, prevType, prevAutoType) on 'cells' and 'pasteBlock' undo entries and restored/re-applied them in undo() and redo().

206. **[High] Undo/redo and jumpToHistoryIndex lose post-creation column type metadata on structural columns (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Columns created via insertColumn, copyColumns, concatColumns, splitColumn, or caseTransformCols stored stale creation-time type/format metadata on their undo entries, so undoing and redoing past a later setColumnType or formula promotion reverted them to 'string' and broke formula evaluation.
     - *Fix:* Synced live post-creation colDef type, format, and viz metadata back onto structural column undo entries during undo() so redo() and jumpToHistoryIndex restore current column metadata without extra undo steps.

207. **[High] compound and headerRowMode undo entries ignored across history-diff reconstruction helpers (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _buildColLookupMap, getColsStateAtHistoryIndex, getViewStateAtHistoryIndex, getRowLivenessAtHistoryIndex, buildRowCtxAt, _peekDeletedRowPreview, _isCellClearedByBitmapAtHistoryIndex, and _rewritePhysFormulaAtHistoryIndex did not recurse into compound subEntries or headerRowMode colRenames/subEntries, dropping Count columns, header renames, and row offsets.
     - *Fix:* Added _forEachHistorySubStep and applied recursive compound and headerRowMode handling across all eight history reconstruction helpers.

208. **[Medium] createHistoryDiffSession returns zero changes for sortedOnly moveRows entries (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Diff session generation omitted sortedOnly moveRows steps, showing totalChanges: 0 even though the timeline badge displayed the moved row.
     - *Fix:* Emitted moveRow diff items for sortedOnly row moves in createHistoryDiffSession.

209. **[Medium] _describeHistoryEntry reports 0 rows when deleting empty virtual-tail rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Deleting empty virtual-tail or blank-sheet rows above edited data recorded shifts in entry.tailShift without counting them in deleteRows summary changeCount.
     - *Fix:* Included entry.tailShift.count when computing the deleteRows summary count in _describeHistoryEntry.

210. **[Medium] Entry Diff omits affected data rows for scoped concatColumns and splitColumn (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When concatColumns or splitColumn operated on a scoped row range with replaceSource: false, createHistoryDiffSession in 'entry' granularity omitted the row edits recorded in newColEdits/newEdits.
     - *Fix:* Included scoped newColEdits and newEdits row edits (and explicit cell edits on newly inserted columns) in entry-granularity history diffs.

211. **[High] Stale `undoBaseLen` in `setHasHeader` and `removeDuplicateRows({ outputCountCol: true })` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Saving `undoBaseLen = this._undoStack.length` before sub-operations ran broke when `MAX_UNDO_STACK` (500) or `MAX_UNDO_CHANGES` (200,000) shifted entries off the front of `_undoStack`, losing Row 1 or leaving orphaned sub-entries on `undo()`.
     - *Fix:* Replaced index slicing with monotonic `undoBaseRev = this._nextRev` and `_spliceUndoSince()`.

212. **[High] `removeDuplicateRows({ outputCountCol: true })` evicted its own `deleteViewRows` undo entry on `>200k` rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On 205,000 rows with 204,000 duplicates, pushing the subsequent `insertColumn` entry triggered `MAX_UNDO_CHANGES` (200,000) eviction of the preceding `deleteViewRows` entry before compound assembly ran, permanently losing 204,000 rows on single `undo()`.
     - *Fix:* Added `_compoundUndoGuardRev` exempting in-progress compound sub-entries (`id >= _compoundUndoGuardRev`) from stack/change eviction until compound finalization.

382. **[Medium] Whole-column `splitColumn` and `concatColumns` bypassed formula evaluation on unedited physical formula cells (`web/js/lazy-store.js`, `web/js/worker-task.js`)**
     - *Root cause & trigger:* In whole-column mode on formula-enabled columns (`number`, `date`, `boolean`), `sparseRowIds` collected only `_cellEdits`, `_insertedRows`, and blank-sheet tail rows, leaving unedited physical `=formula` rows to fall through to `evalLazyConcatSpec` on raw unevaluated/unshifted CSV text instead of the evaluated value displayed in the grid.
     - *Fix:* Passed `preEvalFormulas` from `scanColumnSplitParts` (`includePreEval: true`) into whole-column `splitColumn`, added `handleScanPhysFormulas` / `_scanPhysicalFormulasInCols` for whole-column `concatColumns` (merging loaded `tempPages`), tightened whitespace-only `=` guards, and preserved raw input splitting/concatenation for plain-text (`[T]`, `type === 'string'`) columns.

### 3.3 File IO, Format Round-Trips, Encoding, Rollback & Blob Pinning (`web/js/lazy-store.js`, `web/js/app.js` — Bugs 213-260)

#### CSV, TSV & Markdown Table Import, Streaming Export & Escaping

213. **[Medium] serializeMarkdownTable calls nonexistent store.getHasHeader() (`web/js/app.js`)**
     - *Root cause & trigger:* serializeMarkdownTable checked store.getHasHeader instead of store.hasHeader, which always evaluated undefined and fell back to true when copying headerless tables as Markdown.
     - *Fix:* Changed store.getHasHeader to store.hasHeader in serializeMarkdownTable.

214. **[High] Full-sheet export while filtered discards sort/insert order and blank insertRow drops row 0 (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* exportCsv({ filteredOnly: false }) bypassed _viewMap whenever a filter was active (emitting inserted rows at row 0 and reverting to physical order), blank-sheet _materializeViewMapIfNeeded omitted edited virtual tail rows so insertRow(1) overwrote row 0, and clearing filters reset _tailOffsetBase to 0.
     - *Fix:* Tracked _unfilteredViewMap across insertRow, applyFilters, and _executeSort for full-sheet exports and filter clears, and materialized edited virtual tail rows inside _materializeViewMapIfNeeded for blank sheets.

215. **[High] Ragged CSV rows wider than Page 0 silently lose extra columns on save (`web/js/lazy-store.js, web/js/csv-slice-parser.js, web/js/worker-task.js`)**
     - *Root cause & trigger:* _baseColCount was determined only from header plus Page 0 (256 rows) and never widened during background indexing, so wider rows at row 256 or beyond had extra columns truncated during export.
     - *Fix:* Extended scanChunkTransducer and TransducerStitcher to track maxCols from delimByte across all chunks and called _widenBaseColCount to append columns and bind trailing runway origCol slots.

216. **[Medium] exportMarkdown() defaults to filteredOnly: true and truncates hidden rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* exportMarkdown delegated to exportCsv without overriding filteredOnly, inheriting true so direct callers silently omitted rows excluded by active filters.
     - *Fix:* Changed exportMarkdown to default filteredOnly to false before spreading caller options.

217. **[Medium] All-columns-deleted export emits blank lines or broken Markdown and ignores deleted tail rows (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When exportColCount was 0, non-blank exportCsv and exportMarkdown emitted empty lines or '| |\n' without headers or separators, and the sourceViewMap === null virtual tail loop omitted the _deletedPhysicalRows check.
     - *Fix:* Added an empty-export short-circuit returning 0 bytes and rowsExported: 0 when no columns or tail data remain, and skipped _deletedPhysicalRows in the fallback tail loop.

218. **[Medium] Literal <br> tags mutated on Markdown round-trip and HTML table <br> flattened to space (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* escapeMdCell and escapeMarkdownTableCell failed to escape literal <br> before converting newlines to <br>, cleanMarkdownCellText converted <br> to ' ' instead of '\n', and extractHtmlTableOrPlainText immediately replaced '\n' with ' '.
     - *Fix:* Escaped literal /<br(?=\s|\/|>)/gi to &lt;br before newline conversion (unescaping after <br> decoding on load/paste) and preserved newlines from <br> in Markdown and HTML table paste.

219. **[High] Markdown file importer split pipes inside inline backtick code spans (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* _splitMarkdownFileRow only checked for escaping backslashes before '|' and ignored inline backtick code spans, splitting cells like '`a|b`' into multiple corrupted columns on file load.
     - *Fix:* Updated _splitMarkdownFileRow to track balanced unescaped backtick runs and ignore '|' delimiters inside inline code spans.

220. **[Medium] Saving a headerless file silently dropped user-renamed column headers (`web/js/app.js`)**
     - *Root cause & trigger:* saveCsvFile explicitly passed includeHeader: store.hasHeader() (false for non-blank headerless files), overriding exportCsv's tailBounds.hasNamedHeaders check and discarding renamed column headers on save.
     - *Fix:* Omitted includeHeader from exportOpts in saveCsvFile so exportCsv and exportMarkdown preserve renamed headers automatically.

221. **[Low] File-open toast included 60 trailing virtual runway rows in the reported row count (`web/js/app.js`)**
     - *Root cause & trigger:* The 'Opened ...' toast formatted getTotalRows() instead of store.getDataRowCount(), displaying '62 rows' when opening a 2-row TSV or Markdown file.
     - *Fix:* Updated the file-open toast to report store.getDataRowCount().

222. **[High] Single-column Copy CSV corrupted cells with embedded tabs on paste round-trip (`web/js/csv-slice-parser.js, web/js/app.js`)**
     - *Root cause & trigger:* escapeCsvField did not RFC-4180 quote fields containing '\t', and parseClipboardMatrix tested '\t' before structured CSV while looksLikeStructuredCsv rejected 1-column CSV, causing embedded tabs in 1-column Copy CSV output to split as TSV and drop data.
     - *Fix:* Added '\t' to the quoting check in escapeCsvField and added quoted-tab CSV detection in parseClipboardMatrix for single- and multi-column uniform CSV payloads.

223. **[Medium] Markdown table escaping lossily decoded literal '&lt;br>' into '<br>' (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* escapeMdCell and escapeMarkdownTableCell replaced '<br' with '&lt;br' without escaping pre-existing '&lt;br', while _unescapeMarkdownFileCell and cleanMarkdownCellText decoded all '&lt;br' back to '<br>', corrupting literal '&lt;br>' on round-trips.
     - *Fix:* Added bijective amp;-layer escaping before '<br' encoding and matching one-layer unwrapping on decode in both lazy-store.js and app.js (also trimming only horizontal whitespace in cleanMarkdownCellText).

224. **[Low] Blank sheets defaulted export and capture filenames to untitled.* instead of TurnixVeloxField defaults (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* createBlank() and createNewBlankCsv() set this._fileName to 'untitled.csv', making the turnixveloxfield-export.* export fallback unreachable and producing untitled_* selection capture filenames.
     - *Fix:* Changed createBlank and createNewBlankCsv to pass an empty fileName and added empty/untitled.* fallback checks yielding turnixveloxfield-export.* on export and turnixveloxfield_* on capture.

225. **[Low] Pure Markdown round-trip stripped leading/trailing ASCII and Unicode whitespace (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* escapeMdCell emitted raw outer spaces/tabs and _unescapeMarkdownFileCell called .trim(), silently dropping leading/trailing ASCII spaces, tabs, and Unicode spaces (such as U+00A0 and U+3000) on .md export and reload.
     - *Fix:* Encoded outer ASCII spaces/tabs as &#32;/&#9; with &amp; cascading in escapeMdCell and updated _unescapeMarkdownFileCell to trim only outer ASCII [ \t]+ while decoding those entities.

226. **[Medium] serializeRfc4180Csv drops trailing empty single-column row on round-trip (`web/js/csv-slice-parser.js`)**
     - *Root cause & trigger:* When colCount === 1 and neither trailingLf nor trailingCrlf was set, a trailing empty row serialized as an empty string indistinguishable from the previous row's line terminator at EOF, turning [['']] into [] and [['a'], ['']] into [['a']].
     - *Fix:* Serialized the trailing empty line as "" when colCount === 1 && !(trailingLf || trailingCrlf) && lines[lines.length - 1] === '', preserving strict LF-only output.

227. **[Medium] Copy Markdown and Copy HTML promote Data Row 1 as header on unnamed manual columns (`web/js/app.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* When store.hasHeader() was true for the sheet but the selected columns all had empty names, sliceHeaders.some(h => h.length > 0) returned false and promoted selected Data Row 1 into the table header instead of using fallback column letters.
     - *Fix:* Changed header-row detection in serializeMarkdownTable, serializeHtmlTable, and serializeRangeText to Boolean(hasHeader) so fallback column letters head the table and data rows stay in the body.

228. **[High] openFile on 0-byte empty file leaves dead 0x0 grid and ignores .tsv delimiter (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Opening a 0-byte CSV or TSV file returned early before appending initial virtual runway rows/columns and did not inspect the filename extension for tab delimiter hints, leaving a 0x0 comma-delimited grid.
     - *Fix:* Inferred tab delimiter for .tsv/.tab filenames and called _appendInitialVirtualRunway() on empty files.

229. **[Medium] exportCsv({ filteredOnly: false }) and exportMarkdown depend on filter-vs-sort ordering (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When both filter and sort were active, _unfilteredViewMap could be null (filter-then-sort) or hold a stale prior sort order (sort-desc, filter, sort-asc), producing inconsistent exported row order and formula remapping.
     - *Fix:* Stored canonical unsorted order in _unfilteredViewMap during applyFilters and used canonical unfiltered order in exportCsv when filterActive && !filteredOnly.

230. **[High] Markdown Save -> Load backticks swallowed ` | ` column delimiters (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `escapeMdCell()` in `exportCsv()` did not escape `` ` ``, so backticks across adjacent cells formed inline code spans in `_splitMarkdownFileRow()`, merging columns and shifting remaining values left.
     - *Fix:* Escaped `` ` `` as `` \` `` on Markdown export and unescaped `` \` `` on load.

231. **[Medium] Markdown copy / `serializeRangeText` missed backtick escaping (`web/js/app.js`, `web/js/lazy-store.js`)**
     - *Root cause & trigger:* `escapeMarkdownTableCell` (`app.js`) and `serializeRangeText`'s `escapeMdCell` (`lazy-store.js`) lacked the `.replace(/`/g, '\\`')` present in `exportCsv()`, so unmatched backticks in copied Markdown swallowed ` | ` delimiters and merged/shifted columns on paste-back.
     - *Fix:* Added `.replace(/`/g, '\\`')` to both helpers for byte-for-byte parity with `exportCsv()`.

232. **[Medium] CR-only (`\r`) Markdown files mis-detected as `|`-delimited CSV (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `_detectPureMarkdownSample()` and `_transcodeMarkdownSourceToCsvBlob()` split input lines on `/\r?\n/` instead of `/\r\n|\n|\r/`.
     - *Fix:* Switched Markdown input line splitting to `/\r\n|\n|\r/` (keeping `\n`-only output).

233. **[Low] External headerless Markdown with literal `| --- | --- |` first row dropped row 1 (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `_detectPureMarkdownSample()` checked `parsed[1]` as separator before `parsed[0]`, and `_transcodeMarkdownSourceToCsvBlob()` skipped all separator-shaped rows with `idx <= 1`.
     - *Fix:* Checked `parsed[0]` before `parsed[1]` and skipped only `idx === mdInfo.sepIndex`.

#### Character Encoding Auto-Detection, Multi-Byte Chunk Straddles & Re-Decode

234. **[Medium] Unsaved modal Save & Re-decode leaves #encoding-select desynced on save failure (`web/js/app.js`)**
     - *Root cause & trigger:* The #um-btn-save handler called closeUnsavedModal(false) before awaiting saveCsvFile(), clearing state.unsavedCancelRollback so a failed save left user edits intact while failing to restore #encoding-select to the active encoding.
     - *Fix:* Captured state.unsavedCancelRollback before closing the modal and invoked it whenever saveCsvFile() returns false.

235. **[Medium] normalizeEncoding('iso-8859-1') silently falls back to UTF-8 (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* The 'iso-8859-1' label and its variants were absent from SUPPORTED_ENCODINGS and normalizeEncoding aliases, causing Latin-1 files like 'José,São' to decode with corrupted characters as UTF-8.
     - *Fix:* Mapped iso-8859-1, iso8859-1, iso_8859-1, and latin-1 aliases to 'windows-1252' inside normalizeEncoding().

236. **[Low] Encoding re-decode toast inflated displayed row count by +60 virtual tail rows (`web/js/app.js`)**
     - *Root cause & trigger:* The #encoding-select change handler (and saveCsvFile fallback) formatted getTotalRows(), which includes the 60 virtual tail runway rows (reporting 63 rows for a 3-row CSV).
     - *Fix:* Used store.getDataRowCount() (with getTotalRows() fallback) for both the re-decode toast and saveCsvFile rowsLabel fallback.

237. **[Medium] detectDelimiter fails to skip UTF-8 BOM at offset 0 (`web/js/csv-slice-parser.js`)**
     - *Root cause & trigger:* Leading UTF-8 BOM bytes (EF BB BF) moved the delimiter scanner into IN_UNQUOTED state, so a quoted header immediately following the BOM (such as "a;b;c",d) was scanned unquoted and misdetected the delimiter.
     - *Fix:* Started scanning at effStart = startOffset === 0 ? stripBomOffset(bytes) : startOffset.

238. **[Medium] `detectEncodingFromSample` ignored 7-bit ISO-2022-JP under `encoding: 'auto'` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `openFile()` permitted `0x1B` escapes through the binary guard for `encoding: 'auto'`, but `detectEncodingFromSample` only checked BOMs and UTF-8 validity. Valid 7-bit ASCII ISO-2022-JP bytes returned `{ encoding: 'utf-8', invalidUtf8: false }` and stripped ESC sequences into corrupted text with no warning.
     - *Fix:* Added auto-detection for 7-bit ISO-2022-JP shift sequences (`ESC $ B`, `ESC $ @`, `ESC $ ( D`).

239. **[Low] `detectEncodingFromSample` stopped ISO-2022-JP scan at 64 KB (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Although `openFile()` reads up to 256 KB (`PHASE0_SAMPLE_BYTES`), `detectEncodingFromSample` capped scanning at 65,536 bytes, missing `ESC $ B` sequences straddling byte 65535/65536 or occurring between 64 KB and 256 KB.
     - *Fix:* Scanned the full `sampleBytes.length`.

240. **[Low] `detectEncodingFromSample` omitted ISO-2022-JP `ESC ( I` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Half-width katakana-only 7-bit ISO-2022-JP files using `ESC ( I` (`0x1B 0x28 0x49`) without kanji shifts passed UTF-8 checks with `invalidUtf8: false` and corrupted output.
     - *Fix:* Added `ESC ( I` shift-sequence matching to `detectEncodingFromSample`.

241. **[Low] Superseded `setEncoding()` returned `reloaded: true` and triggered stale UI reset (`web/js/lazy-store.js`, `web/js/app.js`)**
     - *Root cause & trigger:* `setEncoding()` ignored the return value of `await this.openFile(...)`, reporting the newer dataset's encoding and row count with `reloaded: true` and firing `resetViewAfterDatasetLoad()` plus `"Re-decoded with ..."`.
     - *Fix:* Returned `{ encoding: this._encoding, reloaded: false, superseded: true }` from `setEncoding()` and bailed early in the `encodingSelect` handler.

#### Binary/Malicious File Guards, Late-Rejected Session Rollback & Concurrent Open Races

242. **[Critical] Stale activeFileHandle after binary-halt or decode error overwrites prior file on Save (`web/js/app.js`)**
     - *Root cause & trigger:* When a file passed the 64 KB sample but aborted in Phase-1 indexing (NUL byte or >32 MB record) or threw on UTF-16LE/legacy binary halt in openFile/setEncoding, store reset to a blank sheet while state.activeFileHandle remained bound to the previous file, allowing Save to overwrite it with 0 bytes.
     - *Fix:* Synced state.activeFileHandle = store._fileHandle || null in showProgress (phase === 'error'), openLocalFile catch, and setEncoding catch, and blocked in-place writes in saveCsvFile when store.isBlankSheet() && !store._fileHandle.

243. **[High] Late-rejected files wiped the active open session, handle, edits, and undo stack (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* `openFile()` called `_resetState(true)` after checking only the initial 256 KB sample. Post-transcode binary files, mid-file NUL bytes past 256 KB, and `>32 MB` zero-newline files later called `_resetState(false)` into a blank sheet.
     - *Fix:* Added `_captureSessionSnapshot()` / `_restoreSessionSnapshot()` rollback and `index-error-restored` notification handling.

244. **[High] `openFile()` wiped active session on Markdown transcode or sample-read error (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `openFile()` called `_resetState(true)` before `await _transcodeMarkdownSourceToCsvBlob()` and post-transcode `readRange()` with no `try/catch` restoring `prevSession`.
     - *Fix:* Moved Markdown transcoding and sample reading before `_resetState(true)` and wrapped post-reset initialization in `try/catch` calling `_restoreSessionSnapshot(prevSession)`.

245. **[Medium] `_runBackgroundIndexing()` `catch` did not restore `_prevSessionSnapshot` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Unlike mid-file NUL and `>32 MB` zero-newline rejections, a `catch (err)` I/O exception past 4 MB left the half-indexed failed file active with a stale `_prevSessionSnapshot`.
     - *Fix:* Restored and cleared `_prevSessionSnapshot` in `catch` and emitted `index-error-restored`.

246. **[Medium] `_restoreSessionSnapshot()` froze previously half-indexed sessions (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* If session A was still indexing when rejected session B opened, restoring A forced `_isIndexing = false`, freezing A at an approximate `_estimatedTotalRows` and partial `_indexedPageCount`.
     - *Fix:* Advanced `_generation` monotonically in `_restoreSessionSnapshot()` and resumed `_runBackgroundIndexing()` when the snapshot had `_isIndexing === true`.

247. **[Medium] `onInvalidate('index-error-restored')` desynced search/filter UI from restored store (`web/js/app.js`)**
     - *Root cause & trigger:* Calling `resetViewAfterDatasetLoad()` on rollback cleared `state.searchQuery`, `globalSearchInput`, clear button visibility, active cell, scroll, and modals while `_restoreSessionSnapshot()` kept the store filtered, and `openLocalFile` still emitted a stale `"Opened ..."` toast.
     - *Fix:* Snapshotted UI view state before opening, skipped reset on `info.restored`, restored UI view state on `index-error-restored`, and suppressed the stale success toast.

248. **[Medium] Chained late-rejected opens (`A -> B -> C`) dropped `A` and wiped session (`web/js/lazy-store.js`, `web/js/app.js`)**
     - *Root cause & trigger:* Opening `C` while `B` was still indexing overwrote `_prevSessionSnapshot` (and single-slot UI rollback state) with `B`, leaving `B` with no fallback to `A` when both `C` and `B` failed mid-file NUL validation.
     - *Fix:* Preserved parent `_prevSessionSnapshot` inside `_captureSessionSnapshot()` while indexing, maintained a chained `_pendingRollbackUi` stack committed on `'file-opened'`, and added `{ preserveRollbackUi }` to `resetViewAfterDatasetLoad()`.

249. **[Medium] Superseded concurrent `openLocalFile()` clobbered newer file handle and view (`web/js/lazy-store.js`, `web/js/app.js`)**
     - *Root cause & trigger:* When `openLocalFile(fastC)` superseded an in-flight `openLocalFile(slowB)` during pre-reset awaits, `store.openFile()` returned runtime stats without `{ superseded: true }`, and `openLocalFile(slowB)` overwrote `state.activeFileHandle`, reset view state, and toasted `"Opened slowB.csv ..."`.
     - *Fix:* Returned `{ ...this.getRuntimeStats(), superseded: true }` on superseded pre-reset exits and guarded `openLocalFile()` completion and `catch` by `openAttemptId === state._openUiAttemptId`.

250. **[High] `openFile()` captured `openSeq` after initial `readRange` and `<=64 MB` snapshot awaits (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* `openSeq = ++this._openAttemptSeq` ran after `rawSource.readRange()` and `backingBlob.arrayBuffer()` / `fileHandle.getFile()`, and `createBlank()` did not increment `_openAttemptSeq`, letting a slower superseded open overwrite a newer dataset or blank sheet.
     - *Fix:* Incremented `_openAttemptSeq` in `createBlank()`, captured `openSeq` before the first `await` in `openFile()`, and guarded every pre-reset `await` and `catch` to return `{ superseded: true }`.

#### Live OS File Pinning, Byte-Range Staleness & Save Dirty-State

251. **[Low] Export Blob URL kept alive 10s and leaked if anchor click throws (`web/js/app.js`)**
     - *Root cause & trigger:* saveCsvFile delayed URL.revokeObjectURL by 10 seconds and did not wrap anchor click/removal in try/finally, leaking both the DOM anchor and the exported Blob URL if click() threw.
     - *Fix:* Wrapped anchor dispatch in try/finally with immediate removal and revocation on error and shortened the normal revocation delay to 2500 ms.

252. **[Medium] exportCsv lacks _generation guard across awaits, risking mixed exports and false markSaved (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* Replacing the active dataset while exportCsv awaited _indexingPromise or streaming readRange calls mutated _source, _pageOffsets, and _columns underneath the export and allowed saveCsvFile to mark the new dataset saved.
     - *Fix:* Captured this._generation at exportCsv entry (throwing 'Dataset changed during export' on mismatch after awaits) and verified state.datasetVersion before downloading or calling markSaved() in saveCsvFile.

253. **[High] Cross-format side-copy export clears unsaved dirty flag on active file (`web/js/app.js`)**
     - *Root cause & trigger:* Exporting a side-copy via Save Markdown or Save TSV while a modified CSV remained open left the CSV unsaved on disk yet unconditionally called store.markSaved(), disabling unsaved-change warnings and risking data loss.
     - *Fix:* Called store.markSaved() only when sameAsCurrentFormat is true or the saved handle was bound to the active session.

254. **[Medium] saveCsvFile captures datasetVersion too late and ignores rejected >8 MB editor commits (`web/js/app.js`)**
     - *Root cause & trigger:* saveCsvFile read state.datasetVersion only after async permission, picker, and pinning awaits, and proceeded even when commitActiveEditorsIfNeeded() failed an 8 MB field-size check and left an active editor open.
     - *Fix:* Captured startDatasetVersion before all awaits (re-checking after each await) and returned false from commitActiveEditorsIfNeeded() to abort save when an editor commit is rejected.

255. **[Medium] openFile fails to refresh stale <=64 MB live File handles on NotReadableError (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* In openFile's <=64 MB arrayBuffer() path, a NotReadableError from a stale OS File reference threw directly without attempting to refresh via fileHandle.getFile().
     - *Fix:* Caught isStaleFileReferenceError on arrayBuffer() in openFile and refreshed the backing blob via fileHandle.getFile().

256. **[High] `>64 MB` non-UTF-8 and Markdown files left `_originalBlob` unpinned (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* Files above `DETACH_LOCAL_FILE_MAX_BYTES` (64 MB) skipped open-time snapshots, and transcoding replaced `_source.blob` while leaving `_originalBlob` as the live OS `File`. After disk overwrites, `setEncoding()` read the overwritten file.
     - *Fix:* Added `_isLiveOsFileBlob()` and `_pinBlobChunked()` to pin `_originalBlob` independently.

257. **[Medium] `pinLiveSourceBlobIfNeeded()` spliced two disk file versions on mid-loop `NotReadableError` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* When `slice().arrayBuffer()` threw `NotReadableError` past 8 MB, the loop re-fetched `fileHandle.getFile()` and appended bytes from the new version onto chunks from the old version.
     - *Fix:* Aborted and threw `NotReadableError` cleanly on mid-pin version mismatch.

258. **[Medium] `ByteRangeSource.readRange()` served misaligned bytes after stale-file fallback (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* On `NotReadableError`, `readRange()` silently swapped `this.blob` to the modified file while `store._pageOffsets` still referenced pre-overwrite byte offsets.
     - *Fix:* Removed the silent swap so `NotReadableError` propagates cleanly.

259. **[Medium] Stale `_originalBlob` blocked Save / Save-As in `pinLiveSourceBlobIfNeeded()` (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* An uncaught `NotReadableError` from `_pinBlobChunked(origBlob)` aborted saving even when `_source.blob` was already a valid in-memory transcoded `Blob`.
     - *Fix:* Wrapped independent `_originalBlob` pinning in `try/catch` matching `_runBackgroundIndexing()`.

260. **[Medium] Cross-format Save cleared `dirty` when `state.activeFileHandle` was `null` (`web/js/app.js`)**
     - *Root cause & trigger:* `savedPrimarySession` included `|| !state.activeFileHandle`, marking drag-and-drop CSVs or named TSV blank sheets as clean after exporting to another format (e.g., Markdown or CSV).
     - *Fix:* Restricted `savedPrimarySession` to `sameAsCurrentFormat || isFreshUnnamedBlank`.

### 3.4 Application UI State, Smart Clipboard, Interactive Tools & Modals (`web/js/app.js`, `web/css/styles.css`, `web/index.html` — Bugs 261-351)

#### Dataset Lifecycle, Inline/Header/Formula-Bar Editors, IME & Popover State

261. **[Medium] History modal, AutoFilter, and Custom Sort retain DOM nodes and stay open on reload (`web/js/app.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* closeHistoryModal left _diffSessionCache and timeline/diff/entry tbody DOM nodes with event closures populated, granularity switches left the hidden tbody populated, resetViewAfterDatasetLoad left #history-modal open with a running tickTimer, and AutoFilter/Custom Sort retained hidden list DOM on close.
     - *Fix:* Added store.clearDiffSessionCache(), cleared all modal, popover, and inactive-tbody DOM contents on close or switch, and closed #history-modal at the top of resetViewAfterDatasetLoad.

262. **[Low] state.colWidthById leaks entries across column insert/delete cycles (`web/js/app.js`)**
     - *Root cause & trigger:* The delete-col handler never removed the deleted column's ID from state.colWidthById, causing the Map to grow monotonically until a full dataset reload.
     - *Fix:* Captured deletedColId before store.deleteColumn(col) and deleted it from state.colWidthById afterward.

263. **[High] toggle-header-row context-menu action passes wrong signature to confirmUnsavedAction (`web/js/app.js`)**
     - *Root cause & trigger:* case 'toggle-header-row' invoked confirmUnsavedAction(fn, { actionVerb }) instead of passing an options object { actionLabel, description, onProceed }, leaving onProceed undefined so clean and dirty toggles silently did nothing.
     - *Fix:* Updated the toggle-header-row call to pass { actionLabel: 'Switch Mode', description, onProceed }.

264. **[Medium] Save and Viz dropdown menus float above modals and remain open on modal launch (`web/css/styles.css, web/js/app.js`)**
     - *Root cause & trigger:* .save-format-menu (z-index 950) and .viz-format-menu (z-index 955) exceeded .modal-backdrop (z-index 200), and opening Custom Sort, History, or Unsaved modals did not dismiss them.
     - *Fix:* Lowered .save-format-menu and .viz-format-menu z-index values to 160 and 165 and closed them when opening modals, AutoFilter, or context menus.

265. **[Low] positionHeaderEditor overshoots left-clipped columns into the neighboring column (`web/js/app.js`)**
     - *Root cause & trigger:* positionHeaderEditor used a hardcoded 72px width minimum without clipping left under rowHeaderWidth, and a subsequent Math.max(48, rightEdge - clampedLeft) floor still caused a 10px overshoot when only 38px of a column was visible.
     - *Fix:* Updated positionHeaderEditor to use MIN_COL_WIDTH, clamp left to rowHeaderWidth and rightEdge to viewportWidth, and lower the visibleW floor from 48 to 0.

266. **[Medium] contextmenu skips closing active editors, lacks colId pinning, and races debounced search (`web/js/app.js`)**
     - *Root cause & trigger:* Right-clicking the canvas left inline cell and header editors open, editors stored numeric column indices (committing to shifted columns after deletion), and async applyGlobalSearchNow could resume after dismissal or a newer right-click.
     - *Fix:* Pinned colId with live lookup on editor commit, synchronously committed/closed active editors in contextmenu (cancelling in delete-col), and guarded async search awaits with state.contextMenuReqSeq.

267. **[Low] Primary Save tooltip mislabels Markdown files as CSV and omits explicit includeHeader (`web/js/app.js`)**
     - *Root cause & trigger:* updateToolbarButtons checked only TSV vs CSV so .md files displayed 'Save CSV file...', and saveCsvFile omitted explicit includeHeader: store.hasHeader(), allowing blank header rows on hasHeader: true files to be dropped.
     - *Fix:* Derived fmtLabel from store.getFileFormat() ('Markdown'/'TSV'/'CSV') and passed includeHeader explicitly to store.exportCsv().

268. **[Low] reconcileAfterUndoRedo leaves #number-format-select stale and AutoFilter open (`web/js/app.js`)**
     - *Root cause & trigger:* Deleting a formatted column or running undo/redo called updateToolbarButtons without syncing #number-format-select to the newly active column or closing an open AutoFilter popover.
     - *Fix:* Closed an open AutoFilter popover and called syncNumberFormatSelect() inside reconcileAfterUndoRedo().

269. **[Low] #status-row-count remains stuck at Phase-0 row estimate after fast background indexing (`web/js/app.js`)**
     - *Root cause & trigger:* When background indexing finished within the 220 ms STATUS_UPDATE_INTERVAL_MS window without a trailing timer, updateStatusBar dropped the final update and left the estimated count displayed.
     - *Fix:* Scheduled a trailing statusTrailingTimer in renderFrameCallback and called updateStatusBar immediately inside handleStoreInvalidation when rowCount or colCount changes.

270. **[Medium] Pending search timer, Custom Sort modal, and active editors survive dataset reload (`web/js/app.js`)**
     - *Root cause & trigger:* resetViewAfterDatasetLoad cleared state.searchQuery without cancelling state.searchTimer (applying old searches to the newly loaded dataset) and left state.cs.open and inline/header/formula editing states active.
     - *Fix:* Cleared state.searchTimer, closed Custom Sort modal if open, and cancelled/hid inline cell, header, and formula editors at the top of resetViewAfterDatasetLoad.

271. **[Medium] Select All included trailing empty columns and virtual runway rows (`web/js/app.js`)**
     - *Root cause & trigger:* Corner clicks and Ctrl+A / Cmd+A selected 0..totalRows-1 by 0..colCount-1, pulling 60 trailing virtual runway rows and empty spare columns into selections and copies. Downstream helpers formatSelectionDimensions, getDeleteColumnPlan (which also checked only 'col-header' instead of isColHeaderTargetZone), and getPartialSortSelection assumed totalRows-1.
     - *Fix:* Added selectAllData() bounded to getDataRowCount() and getDataColCount(), wired it into corner click and Ctrl+A/Cmd+A, and updated formatSelectionDimensions, getDeleteColumnPlan (using isColHeaderTargetZone), and getPartialSortSelection to recognize data-domain bounds.

272. **[Low] Context menu Delete row label stayed static regardless of selection span (`web/js/app.js`)**
     - *Root cause & trigger:* openContextMenu updated the Delete column label dynamically from the active selection but never updated the '[data-action="delete-rows"] span' label, leaving a hardcoded 'Delete row(s)' string.
     - *Fix:* Updated openContextMenu to format the delete-rows menu label dynamically as 'Delete row N' or 'Delete rows A–B (K rows)'.

273. **[Medium] Selection statistics flashed 'Calculating…' twice during background indexing (`web/js/app.js`)**
     - *Root cause & trigger:* Selecting a column while indexing ran computeSelectionStats immediately and then re-triggered it when index-complete clamped row counts, flashing 'Calculating…' for 3–30 ms twice with a 450 ms wait threshold.
     - *Fix:* Deferred stats computation while store.isIndexing() is true, included indexing state in computeSelectionStatsCacheKey(), and raised waitTimer from 450 ms to 700 ms.

274. **[Medium] Whole-column and whole-row header selections included trailing blank runway cells (`web/js/app.js`)**
     - *Root cause & trigger:* Column-header and row-header selection handlers used totalRows - 1 and colCount - 1 rather than data bounds, causing 100K whole-column selection to display '1 col (100,060 cells)' instead of '1 col (100,000 cells)'.
     - *Fix:* Added getColSelectEndRow() and getRowSelectEndCol() (falling back to runway bounds only on empty sheets) and wired them into formatSelectionDimensions, stepAutoScroll, pointerdown, pointermove, and contextmenu.

275. **[Medium] Name Box stayed stale during column-header and row-header drag selection (`web/js/app.js`)**
     - *Root cause & trigger:* stepAutoScroll and pointermove updated state.selection and status-bar stats for row-select and col-select drags without calling syncFormulaBarFromActiveCell(), leaving #name-box-input frozen at the initial anchor column or row.
     - *Fix:* Called syncFormulaBarFromActiveCell() after state.selection updates in both row-select and col-select branches of stepAutoScroll and pointermove.

276. **[High] Dormant inlineCellEditor retains focus behind Custom Sort and AutoFilter overlays (`web/js/app.js`)**
     - *Root cause & trigger:* Opening #custom-sort-modal or #autofilter-popover left focus on the dormant #inline-cell-editor, allowing keystrokes or Backspace to promote edit mode and mutate underlying cells behind the open overlay.
     - *Fix:* Blocked dormant editor promotion whenever isModalOrPopoverOpen() is true and moved initial focus into openCustomSortModal and openAutoFilter.

277. **[Medium] 400ms drag-reorder timers and fill commits leak on Escape, blur, pointercancel, contextmenu, and dblclick (`web/js/app.js`)**
     - *Root cause & trigger:* Escape during the first 400ms failed to cancel pending colReorderTimer/rowReorderTimer, contextmenu/dblclick/resetViewAfterDatasetLoad omitted cancelling rowReorderTimer or active drags, and finishPointerDrag committed fill previews even on blur or pointercancel.
     - *Fix:* Cancelled pending reorder timers and active drags on Escape, contextmenu, dblclick, and resetViewAfterDatasetLoad, and guarded fill-preview commits in finishPointerDrag against cancelled events.

278. **[Medium] Tensor Builder custom separator lacks IME/newline guards and omits 256 MB RAM guard (`web/js/app.js`)**
     - *Root cause & trigger:* dom.tbSepCustom lacked attachImeCompositionTracker, isImeKeydownEvent, and flattenCellLineBreaks handling, and applyTensorModal enforced MAX_TENSOR_PRODUCT_CELLS without checking estRamBytes against MAX_TENSOR_EST_RAM_BYTES.
     - *Fix:* Wired IME composition tracking and newline flattening on dom.tbSepCustom and added the 256 MB estimated RAM ceiling check in applyTensorModal.

279. **[Low] Scoped whole-row Unique Rows drops wholeRow selection flag (`web/js/app.js`)**
     - *Root cause & trigger:* applyDedupeModal called setSelectionAndActive(..., { wholeRow: true }) which ignored the wholeRow option, leaving state.selection without wholeRow: true after scoped whole-row deduplication.
     - *Fix:* Switched to selectWholeRowRange(scopeR1, endR) so wholeRow selection state is preserved.

280. **[High] `resetViewAfterDatasetLoad` leaked clipboard formula and stretch-paste state (`web/js/app.js`)**
     - *Root cause & trigger:* Creating a new sheet or opening another file cleared `state.columnClipboard` but left `state.internalClipboardFormula` and `state.pendingStretchPaste` active, pasting raw formulas or unintended stretched layouts across sheets.
     - *Fix:* Cleared `state.internalClipboardFormula` and `state.pendingStretchPaste` in `resetViewAfterDatasetLoad()`.

281. **[Low] `resetViewAfterDatasetLoad()` left `#formula-suggest-popover` open across dataset switches (`web/js/app.js`)**
     - *Root cause & trigger:* Loading a new file, creating a blank sheet, or generating synthetic data closed modals, AutoFilter, context, save, and viz menus, but never called `closeFormulaSuggest()`.
     - *Fix:* Called `closeFormulaSuggest()` inside `resetViewAfterDatasetLoad()`.

282. **[High] `gridCanvas` `pointerdown` (`sort-btn`) sorted before committing dirty `formulaBarInput` (`web/js/app.js`)**
     - *Root cause & trigger:* Calling `ev.preventDefault()` on `sort-btn` reordered rows without committing a dirty formula bar edit; the later blur wrote the old cell's text to the new row at `state.activeCell`.
     - *Fix:* Committed active editors via `commitActiveEditorsIfNeeded()` before running `cycleColumnSort` / `openCustomSortModal`.

283. **[High] Post-sort typing in still-focused `formulaBarInput` silently discarded (`web/js/app.js`)**
     - *Root cause & trigger:* `commitActiveEditorsIfNeeded()` cleared `state.formulaEditing = false` without blurring `dom.formulaBarInput`. After `sort-btn` synced the new row's value into the focused input, subsequent typing was ignored on blur.
     - *Fix:* Re-armed `state.formulaEditing = true` on `formulaBarInput` input and IME events and cleared both flags cleanly on commit.

#### Smart Clipboard Paste, High-Precision HTML Reconciliation & Markdown Cell Cleaning

284. **[High] parsePdfMultiSpaceAlignedTable merges single-character cells into the next column (`web/js/app.js`)**
     - *Root cause & trigger:* The greedy (?:.*?\S)? group in /\S(?:.*?\S)?(?= {2,}|$)/g jumped across column spacing gaps on single-character tokens, turning 'Widget A 2 $1,240.00' into ['Widget A', '', '2 $1,240.00'].
     - *Fix:* Replaced the regex with /\S(?:(?! {2,}).)*(?= {2,}|$)/g and trimmed matched cell spans cleanly.

285. **[High] Nested HTML tables leak inner rows, tfoot renders before tbody, and template is not stripped (`web/js/app.js`)**
     - *Root cause & trigger:* table.querySelectorAll('tr') extracted nested table rows as outer rows in raw DOM order (placing tfoot before tbody), <template>/<title>/<head> were missing from junk stripping, and HTML-only nested <p>/<div> blocks triggered PDF single-space splitting.
     - *Fix:* Added template, title, and head to junk removal, gathered direct rows (tr.closest('table') === table) in thead -> tbody -> tfoot order, flattened nested cell tables, and disabled PDF heuristics when HTML had no <table>.

286. **[High] Excel HTML markup digits and single-cell gate break >15-digit paste precision (`web/js/app.js`)**
     - *Root cause & trigger:* hasMoreThan15Digits(html) counted digits across CSS styles and attributes instead of parsed cell values, and a (plain.includes('\t') || plain.includes('|')) gate skipped the plain-text fallback on 1x1 and Nx1 copies, pasting rounded '1.23457E+19'.
     - *Fix:* Compared >15-digit plain tokens directly against parsedHtml.matrix cell values and removed the tab/pipe gate so single-cell and single-column HTML pastes preserve full precision.

287. **[High] Multi-space PDF heuristic shreds double-space CSV and leading space breaks quoted CSV (`web/js/app.js`)**
     - *Root cause & trigger:* Multi-space PDF detection executed before structured CSV parsing (splitting valid CSV cells containing double spaces), and parseDelimitedText required field.length === 0 before quotes (rejecting human-spaced '1, "Hello, World", ok' payloads).
     - *Fix:* Moved structured CSV detection ahead of multi-space PDF splitting, allowed leading spaces before quotes in comma-delimited fields, and tracked sawSpaceBeforeQuote to trim unquoted fields when human-spaced quotes are present while keeping unquoted double-space CSV intact.

288. **[Medium] Smart paste misparses quoted prose, StartFragment comments, filtered overflow, and input tabs (`web/js/app.js`)**
     - *Root cause & trigger:* The prose double-space guard required ^[A-Z], raw HTML table detection missed leading <!--StartFragment--> comments, pasting past filtered row bounds silently dropped rows while widening columns, and single-line <input> paste left '\t' characters unstripped.
     - *Fix:* Broadened the prose guard regex, allowed leading HTML comments and doctype before <table>, added a filtered-paste truncation toast limiting column expansion to pasted rows, and normalized tabs alongside newlines on single-line <input> paste.

289. **[High] Clipboard Markdown table parser split pipes inside inline backtick code spans (`web/js/app.js`)**
     - *Root cause & trigger:* splitMarkdownTableRow checked only trailing backslashes before '|' without tracking inline backtick runs, splitting pasted GFM Markdown cells containing '`a|b`' across extra columns.
     - *Fix:* Tracked unescaped matching backtick runs in splitMarkdownTableRow so pipes inside code spans remain intact.

290. **[High] External HTML paste was hijacked by stale internalClipboardFormula (`web/js/app.js`)**
     - *Root cause & trigger:* The window paste listener compared normalized text/plain against internalClipboardFormula.plainText without checking for text/html, even though internal plain copy never writes text/html. Pasting literal '30' from another app after copying a formula displaying '30' pasted a shifted formula instead of '30'.
     - *Fix:* Checked ev.clipboardData.getData('text/html') on paste and cleared state.internalClipboardFormula whenever non-empty HTML is present.

291. **[Medium] looksLikeStructuredCsv rejected single-row quoted CSV fields containing escaped quotes (`web/js/app.js`)**
     - *Root cause & trigger:* The quoted-field regex used "[^"]*", which stopped at RFC-4180 escaped "" quotes and caused single-row inputs like 'a, "he said ""hi""", ok' to fail CSV detection and collapse into one cell.
     - *Fix:* Updated the regex in looksLikeStructuredCsv to "(?:[^"]|"")*".

292. **[Low] parseDelimitedText retained trailing horizontal whitespace after closing quotes (`web/js/app.js`)**
     - *Root cause & trigger:* After closing a quoted CSV field, spaces before the next comma (such as 'a, "b" , c') were appended to the field, yet quotedFlags bypassed trimming and left '"b "'.
     - *Fix:* Tracked afterClosingQuote in parseDelimitedText and ignored horizontal whitespace between a closing quote and the following comma delimiter.

293. **[Medium] parseClipboardMatrix misparsed valid CSV containing embedded tabs as TSV (`web/js/app.js`)**
     - *Root cause & trigger:* parseClipboardMatrix dispatched unconditionally to parseDelimitedText(cleaned, '\t') whenever the clipboard text contained a tab, shredding Copy CSV output and RFC-4180 quoted CSV fields containing embedded tabs.
     - *Fix:* Compared TSV parsing against comma-delimited CSV parsing when both delimiters appear, returning uniform CSV rows whenever TSV is ragged, single-column, or breaks quoted fields.

294. **[High] Copy Markdown shredded pasted tables containing embedded tabs as TSV (`web/js/app.js`)**
     - *Root cause & trigger:* parseClipboardMatrix executed the unconditional '\t' TSV branch before parseMarkdownTable, splitting GFM Markdown tables containing an embedded tab into corrupted 2-column TSV rows.
     - *Fix:* Moved GFM Markdown table detection ahead of the '\t' TSV branch in parseClipboardMatrix.

295. **[High] Single-column RFC-4180 quoted clipboard text lost newlines and escaped quotes on paste (`web/js/app.js`)**
     - *Root cause & trigger:* Copying a single cell or 1-column range containing '\n', '"', or ',' without '\t' produced RFC-4180 quoted output that bypassed parseDelimitedText and fell through to split('\n'), splitting multiline cells into multiple rows and leaving '""' unescaped.
     - *Fix:* Added strict isValidSingleColQuotedPayload validation in parseClipboardMatrix before PDF heuristics while rejecting non-RFC-4180 prose quotes.

296. **[Medium] Smart paste discarded valid HTML tables when space-separated plain text held >15-digit numbers (`web/js/app.js`)**
     - *Root cause & trigger:* extractSmartClipboardMatrix split plain text only on /[\t\r\n|,]+/ without spaces, so 'ID 12345678901234567890' failed lookup against htmlCellSet ('ID', '12345678901234567890') and fell back to plain text, dropping columns and rows.
     - *Fix:* Split both plain-text and HTML cell sub-tokens on /[\s|,;]+/ with surrounding quote stripping before checking long-token membership.

297. **[Medium] Single-row rounded HTML table paste collapsed columns with space-separated plain text (`web/js/app.js`)**
     - *Root cause & trigger:* When a multi-column HTML table held rounded scientific numbers paired with single-row single-space unrounded text/plain (e.g., '12345678901234567890 OK'), falling back directly to parseClipboardMatrix(plain) collapsed the row into a single column.
     - *Fix:* Cloned parsedHtml.matrix when plainMaxCols <= 1 < htmlMaxCols, replacing lines whose whitespace-split token count matches the HTML row and reconciling remaining rounded cells against unused longPlainTokens (relative error <= 1e-4).

298. **[Medium] Smart paste shredded multi-row multi-word HTML tables via PDF heuristics during >15-digit fallback (`web/js/app.js`)**
     - *Root cause & trigger:* When a rounded >15-digit HTML table was paired with space-separated multi-word plain text ('All Good' / 'Not Bad'), parseClipboardMatrix(plain) applied PDF heuristics that split the text into extra columns (plainMaxCols > htmlMaxCols) and returned the shredded matrix.
     - *Fix:* Passed { allowPdfHeuristics: false } to parseClipboardMatrix and restricted direct return to htmlMaxCols <= 1 || sameShape so mismatched shapes reconcile into the HTML table.

299. **[Low] Markdown copy and smart paste dropped &#32; and &#9; whitespace entities (`web/js/app.js`)**
     - *Root cause & trigger:* escapeMarkdownTableCell did not encode outer ASCII spaces/tabs or amp-cascade literal &#32;/&#9;, and cleanMarkdownCellText never decoded them (leaving literal '&#32;padded&#9;' on paste).
     - *Fix:* Updated escapeMarkdownTableCell to match escapeMdCell entity escaping and updated cleanMarkdownCellText to decode &#32;/&#9; and amp-cascaded entities after trimming unescaped padding.

300. **[Medium] Nested HTML table flattening skipped due to isConnected check on detached cell clone (`web/js/app.js`)**
     - *Root cause & trigger:* extractHtmlTableOrPlainText cloned each cell into a detached DOM node and checked innerTable.isConnected before flattening nested tables, which is always false for detached nodes and caused nested cell text to concatenate with no separator.
     - *Fix:* Replaced the innerTable.isConnected guard with !cellEl.contains(innerTable).

301. **[Low] Nested HTML table flattening reads textContent before converting br tags to newlines (`web/js/app.js`)**
     - *Root cause & trigger:* In extractHtmlTableOrPlainText, nested table flattening read el.textContent before cellEl.querySelectorAll('br') replaced br tags with newlines and iterated tables top-down, dropping inner line breaks and merging adjacent lines.
     - *Fix:* Moved br-to-newline replacement above the nested table loop, iterated nested tables in reverse (innermost-first) order, and filtered inner rows with tr.closest('table') === innerTable.

302. **[Low] Nested HTML table flattening collapses converted br newlines into spaces (`web/js/app.js`)**
     - *Root cause & trigger:* After replacing br tags inside nested table cells with newlines, extractHtmlTableOrPlainText normalized inner cell text using .replace(/\s+/g, ' ').trim(), which matched newline characters and flattened multi-line nested cells onto one line.
     - *Fix:* Replaced \s+ collapsing with horizontal-only .replace(/[ \t]+/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').trim().

303. **[Medium] `extractSmartClipboardMatrix` shattered comma-grouped `>15`-digit numbers (`web/js/app.js`)**
     - *Root cause & trigger:* Splitting plain clipboard text on `/[\s|,;]+/` broke `9,007,199,254,740,993` into short chunks, letting rounded HTML table values (`9.0072E+15`) win precision checks.
     - *Fix:* Added `tokenizeForPrecisionCheck` to keep comma-grouped numbers intact.

304. **[Medium] `tokenizeForPrecisionCheck` missed non-USD currency prefixes and `$-` (`web/js/app.js`)**
     - *Root cause & trigger:* The regex only matched ASCII `$` after `[+-]?`, shattering comma-grouped `>15`-digit values prefixed with `EUR`/`€`, `HK$`, `¥`, `£`, or `$-` so rounded HTML values won.
     - *Fix:* Extended currency prefix matching to `\p{Sc}`, 1-3 letter currency codes, and sign before or after the currency symbol.

305. **[Medium] `extractSmartClipboardMatrix` accounting-paren numbers and mismatched-shape currency (`web/js/app.js`)**
     - *Root cause & trigger:* `tokenizeForPrecisionCheck` did not exclude `(` / `)` from its generic fallback (shattering `(9,007,199,254,740,993)`), and mismatched-shape reconciliation stripped only `[$,\s]` (yielding `NaN` for `€9007199254740990` and `(9007199254740990)`).
     - *Fix:* Supported optional surrounding accounting parens in `tokenizeForPrecisionCheck` and added `parseReconcileNum` stripping Unicode `\p{Sc}`, currency codes, and negative parens.

306. **[Low] Mismatched-shape HTML reconciliation trailing currency codes, spaced symbols, and `-($...)` (`web/js/app.js`)**
     - *Root cause & trigger:* `parseReconcileNum` only stripped leading ISO currency codes (missing `9,007,199,254,740,993 USD`), `reconciled[r][c] = tok` dropped trailing spaced symbols (`9,007,199,254,740,993 €`), and `s.startsWith('(')` missed `-($9,007,199,254,740,993)`.
     - *Fix:* Stripped trailing 1-3 letter ISO codes, recognized outer signs before `(`, and preserved leading/trailing spaced currency affixes during reconciliation.

307. **[Low] `parseReconcileNum` flipped `+(...)` sign negative (`web/js/app.js`)**
     - *Root cause & trigger:* `(s.startsWith('-(') || s.startsWith('+(')) && s.endsWith(')')` unconditionally set `neg = true`, inverting `+($9,007,199,254,740,993)`.
     - *Fix:* Changed `neg = true` to `neg = s.startsWith('-(')`.

308. **[Medium] `cleanMarkdownCellText` corrupted inline code spans and backslash escapes (`web/js/app.js`)**
     - *Root cause & trigger:* HTML `<br>`, links, and emphasis markers were stripped inside code spans before protection, only single-backtick spans were handled, and closing delimiters used single-backslash `(?<!\\)` instead of odd-backslash parity.
     - *Fix:* Extracted arbitrary-length backtick code spans first and checked odd-backslash counts for escapes.

#### Copy/Cut Formula Relocation, Stretch/Transpose Paste, Autofill & Tensor Builder

309. **[Medium] Fill-handle predictSeriesValue strips leading zeros and corrupts >15-digit decimals (`web/js/app.js`)**
     - *Root cause & trigger:* The exact BigInt progression branch only matched pure integers with more than 15 digits, sending short zero-padded IDs like ['001', '002'] and >15-digit decimals like ['9007199254740993.1', '9007199254740993.2'] through IEEE-754 OLS regression.
     - *Fix:* Generalized the scaled-BigInt arithmetic progression branch to cover plain integers and decimals whenever any element has >15 digits or leading zeros, preserving fractional digits and pad width.

310. **[Medium] predictSeriesValue emits invalid calendar dates and drops descending or negative zero-padding (`web/js/app.js`)**
     - *Root cause & trigger:* ISO dates fell through to the trailing-digit pattern producing values like 2026-01-32, padWidth inspected only the first element (dropping zeros on ['10', '09'] and ['Item 10', 'Item 09']), and !isNeg dropped zeros on negative series like ['-01', '-02'].
     - *Fix:* Added leap-year-aware ISO date progression ahead of the BigInt branch, computed padWidth across all source elements, and preserved zero-padding for negative leading-zero series.

311. **[Low] copySelection cut skips formulas evaluating empty and writes stale shifted columns (`web/js/app.js`)**
     - *Root cause & trigger:* Cut mode filtered clearEdits using evaluated rowVals[dc] !== '' (skipping formulas returning empty string) and cleared cells at pre-await column indices after readRangeCells resolved.
     - *Fix:* Checked store.getRawCell for emptiness when building cut clears and verified _colMutationEpoch and column count before calling store.setCellsBatch.

312. **[Critical] Formula Copy/Cut/Paste drops formulas, Autofill mangles refs, and Cut skips '⋯' (`web/js/app.js`)**
     - *Root cause & trigger:* copySelection and handleStrictPlainCopyOrCut stored only evaluated display values (losing formulas and source rects), commitFillHandle ran formulas through predictSeriesValue (turning =A1+B1 and =A2+B2 into =A1+B3), and Ctrl+X skipped clearing uncached formulas showing '⋯'.
     - *Fix:* Stored raw formula metadata in state.internalClipboardFormula (keeping external clipboard strict plain text), applied translateFormulaReferences with Excel tiling on Copy and unshifted move on Cut, checked store.getRawCell on Cut, and translated formulas inside commitFillHandle.

313. **[Medium] handleStrictPlainCopyOrCut cleared cut cells synchronously before async raw reads completed (`web/js/app.js`)**
     - *Root cause & trigger:* When a row passed isRowLoaded yet getRawCell or getCell returned the loading sentinel '⋯', handleStrictPlainCopyOrCut started an async readRangeCells call while still clearing _cellEdits synchronously for cuts, permanently destroying the cut formula and omitting internalClipboardFormula.
     - *Fix:* Treated any raw or display '⋯' cell as allLoaded = false so handleStrictPlainCopyOrCut delegates to copySelection, which awaits readRangeCells before clearing cells.

314. **[High] Regular paste skips formula translation into empty columns and dumps raw formulas into [T] columns (`web/js/app.js`)**
     - *Root cause & trigger:* pasteClipboardAtActive checked store.isColumnFormulaEnabled before pasteMatrix auto-promoted empty columns to number, leaving copied formulas untranslated in empty columns while writing raw =... strings into manually locked [T] plain-text columns.
     - *Fix:* Added willDstColEvaluateFormulas matching transpose-paste promotion logic so formulas translate for auto-promotable columns and emit evaluated display strings into locked [T] columns.

315. **[High] Stretch Paste drops formulas and pastes static evaluated values while leaving isCut sticky (`web/js/app.js`)**
     - *Root cause & trigger:* applyStretchPasteFromMatrix ignored state.internalClipboardFormula entirely, emitting only evaluated display strings, and neither Stretch Paste nor Transpose Paste cleared meta.isCut after cut-paste.
     - *Fix:* Wired allowInternalFormula and displayMatrix into applyStretchPasteFromMatrix and cleared meta.isCut and state.internalClipboardFormula after cut-paste in both Stretch Paste and Transpose Paste.

316. **[High] 1D Stretch Paste corrupts non-linear copied formulas and widens non-contiguous cut sub-ranges (`web/js/app.js`)**
     - *Root cause & trigger:* applyStretchPasteFromMatrix applied rigid 2D deltas on Copy+Stretch (producing wrong references or #REF! across row-to-col or N-order reshaping) and mapped non-contiguous stretched intra-cut sub-ranges to bounding rectangles that falsely included interleaved cells.
     - *Fix:* Built a unified destBySrcKey map in rewriteStretchFormulaReferences for both Copy+Stretch and Cut+Stretch, preserving $ pins and quoted literals while emitting comma-separated cell references for non-contiguous sub-ranges and trimming empty M === 0 arguments.

317. **[High] 2D Cut and Paste fails to relocate intra-block formula references (`web/js/app.js`)**
     - *Root cause & trigger:* On Ctrl+X followed by Ctrl+V, pasteClipboardAtActive left intra-block formula references pointing at the wiped source rectangle instead of shifting them to the destination rectangle.
     - *Fix:* Added relocateCutFormulaReferences to shift references wholly inside the cut source rectangle by (startR - srcR1, startC - srcC1) while keeping external references fixed.

318. **[High] Cut and Paste Transpose leaves intra-cut formulas referencing wiped source cells (`web/js/app.js`)**
     - *Root cause & trigger:* applyTransposePasteFromMatrix failed to transpose references pointing inside the cut source rectangle to (startR + (refCol - srcC1), startC + (refRow - srcR1)), evaluating them to 0 against wiped source cells.
     - *Fix:* Relocated intra-cut references through the transposed destination mapping while leaving external references fixed and clearing cut state.

319. **[Medium] Reverse-dragged selection anchors formula paste at different corner than plain/transpose/stretch paste (`web/js/app.js`)**
     - *Root cause & trigger:* When activeCell differed from (sel.r1, sel.c1), formula paste anchored at top-left (sel.r1, sel.c1) whereas plain value, transpose, and stretch paste anchored at (activeCell.r, activeCell.c).
     - *Fix:* Standardized startR = sel.r1 and startC = sel.c1 across pasteClipboardAtActive, applyTransposePasteFromMatrix, and applyStretchPasteFromMatrix.

320. **[High] Ctrl+A wholeCol/wholeRow flags hijack Ctrl+X as column move and hide context menu actions (`web/js/app.js`)**
     - *Root cause & trigger:* selectAllData() set both wholeCol and wholeRow to true, causing Ctrl+X to trigger whole-column move instead of cell cut and hiding Build tensor and Concat columns from the context menu.
     - *Fix:* Restricted state.columnClipboard whole-column move/copy strictly to header-band wholeCol && !wholeRow selections so Ctrl+A cuts cells while keeping Build tensor, Concat columns, and Unique rows available.

321. **[High] commitFillHandle mutates literal =... strings in [T] columns and reads unloaded rows as empty (`web/js/app.js`)**
     - *Root cause & trigger:* commitFillHandle called translateFormulaReferences without checking store.isColumnFormulaEnabled (altering plain-text =... strings in [T] columns) and called synchronous store.getRawCell on unloaded rows, turning pending sentinel cells into empty strings.
     - *Fix:* Made commitFillHandle async to hydrate unloaded baseNorm source rows via store.readRangeCells and gated formula translation on store.isColumnFormulaEnabled for both source and destination columns.

322. **[Medium] `rewriteStretchFormulaReferences` (`M === 0`) stripped non-standalone ranges and commas (`web/js/app.js`)**
     - *Root cause & trigger:* When `skipBlanks: true` skipped every cell in a range inside a function call, the rewriter removed the range and trailing comma even inside expressions (`=SUM(A1:B1+10)` -> `=SUM(+10)`, `=SUM(10, A1:B1*2)` -> `=SUM(10*2)`).
     - *Fix:* Restricted blank-range omission to standalone arguments and emitted `#REF!` inside expressions.

323. **[Medium] `rewriteStretchFormulaReferences` omitted blank range args in positional functions (`web/js/app.js`)**
     - *Root cause & trigger:* `isStandaloneArg` allowed removing an all-blank (`M === 0`, `skipBlanks: true`) range inside any function call (`=INDEX(A1:B1, 1)` -> `=INDEX(1)`, `=IF(A1:B1, 1, 2)` -> `=IF(1, 2)`, `=ROUND(A1:B1, 2)` -> `=ROUND(2)`).
     - *Fix:* Tracked enclosing function names via `fnParenStack`, restricted blank-arg omission to `VARIADIC_AGG_FNS`, and emitted `#REF!` for positional functions.

324. **[Medium] `rewriteStretchFormulaReferences` shifted mixed `$`-locked range endpoints (`web/js/app.js`)**
     - *Root cause & trigger:* `lockColOnCopy` / `lockRowOnCopy` required both range endpoints to carry `$`, shifting the locked endpoint while retaining `$` on `=SUM(A$1:A2)` and `=SUM($A1:B1)`.
     - *Fix:* Evaluated `$` row and column locks independently per range endpoint.

325. **[Medium] `computeSingleTensorProduct` rounded `>15`-digit BigInt operands (`web/js/app.js`)**
     - *Root cause & trigger:* Tensor Builder `add` and `mul` converted operands through float64 `Number()` and `toPrecision(15)`, rounding `9007199254740993 + 1` and `9007199254740993 * 2`.
     - *Fix:* Implemented exact scaled BigInt addition and multiplication for Tensor Builder arithmetic.

#### AutoFilter Popover, Global Search, Custom Sort, Selection Capture & History Diff UI

326. **[High] AutoFilter checklist silently drops distinct values past index 200 on partial uncheck (`web/js/app.js, web/js/csv-slice-parser.js, web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* When a column had more than 200 distinct values (af.hasMore === true), unchecking one item from (Select All) initialized allowedValues from only the fetched top 200 facets, silently filtering out all remaining distinct values.
     - *Fix:* Added FilterSpec.excludedValues support across matchFilterSpec, worker-task.js, and lazy-store.js and tracked state.af.excludedSet in app.js so unchecking items excludes only those values.

327. **[Medium] Entry Diff duplicates deleted column letters and misaligns date column styling (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* _buildEntryDiffColumns appended deleted columns reusing their bare pre-delete letters (e.g., B, D), and populateEntryExcelRowPair indexed the live grid's colTypes[c] instead of each Entry Diff column's own type.
     - *Fix:* Appended ' (del)' to deleted column letters, attached colType onto each entryCols descriptor, and read entryCols[c].colType in populateEntryExcelRowPair.

328. **[Low] Right-clicking row header in 1-row filtered view offers whole-sheet column delete (`web/js/app.js`)**
     - *Root cause & trigger:* getDeleteColumnPlan treated a selection spanning rows 0 through totalRows - 1 as whole-column selection whenever target.zone !== 'cell', misclassifying row-header clicks when a filter matched exactly one row.
     - *Fix:* Excluded target?.zone === 'row-header' from isWholeColumnSelected and gated the filtered-view delete label on isWholeColumnSelected.

329. **[Critical] Diff search matches unhydrated '⋯' sentinel and misses real uncached CSV values (`web/js/lazy-store.js, web/js/app.js`)**
     - *Root cause & trigger:* filterChunk searched unhydrated LOADING_SENTINEL ('⋯') strings and empty fields arrays, falsely matching 240 uncached rows on '⋯' while returning zero matches for real backing values such as UNIQUE_BACKING_2500.
     - *Fix:* Excluded LOADING_SENTINEL inside _matchDiffRowQuery and added async session.prepareForSearch() using non-evicting session-local searchTempPages before filterChunk runs.

330. **[High] Scroll-pagination race injects 40 stale unfiltered rows during async diff filtering (`web/js/app.js`)**
     - *Root cause & trigger:* resetDiffContainersForRender cleared tbody and reset scrollTop to 0, triggering scroll handlers while stepFilter was still running so appendNextHistoryDiffPage inserted 40 unfiltered rows that were never cleared on completion.
     - *Fix:* Guarded appendNextHistoryDiffPage and scroll listeners with state.history.isStepping (and entryScrollSyncing) and reset diff containers immediately before rendering completed filter results.

331. **[Medium] Entry Diff meta counts structural chips as rows and insert-col names columns from padded 26 (`web/js/app.js`)**
     - *Root cause & trigger:* updateHistoryDiffMeta included non-asEntry structural notice items in the Entry Diff row count (e.g., 'Showing 4 of 4' for 2 rows plus 2 chips), and insert-col defaulted new names using padded getColCount() + 1 ('Column 27' on a 6-column CSV).
     - *Fix:* Tracked state.history.structuralCount separately for #hm-diff-meta and derived default inserted column names from store.getDataColCount() + 1.

332. **[High] Myers inline diff cloned full trace arrays and ran twice per row (`web/js/app.js`)**
     - *Root cause & trigger:* computeMyersDiffOps pushed full Int32Array(2*max+1) clones at every edit-distance step and Cell Diff called buildInlineDiffFragment separately for left and right sides, taking 48–195 ms to render 80 diff rows on heavy or long inputs.
     - *Fix:* Switched to parity-packed active-window Int32Array traces with token ID interning, disjoint and >512-char ASCII prefix/suffix fast paths, and single-pass buildInlineDiffPair reused across initial render and hydration.

333. **[Medium] Myers inline diff split ZWJ emoji, skin-tone, and combining-mark grapheme clusters (`web/js/app.js`)**
     - *Root cause & trigger:* Regex code-point tokenization in tokenizeForInlineDiff split multi-code-point grapheme clusters across span boundaries, breaking ligature rendering for ZWJ families, skin-tone modifiers, and NFD accented characters.
     - *Fix:* Integrated Intl.Segmenter grapheme segmentation (with /u fallback) into tokenizeForInlineDiff and kept 1-to-1 pair refinement grapheme-safe.

334. **[Low] Async Cell Diff hydration omitted the monospace is-date-cell class (`web/js/app.js`)**
     - *Root cause & trigger:* Initial Cell Diff rendering applied is-date-cell via ISO_DATE_TEXT_RE, but the ensureHistoryDiffRowsLoaded callback rebuilt tdLeft and tdRight without re-applying the class.
     - *Fix:* Re-evaluated ISO_DATE_TEXT_RE on hydrated left and right values inside the hydration callback.

335. **[High] Background prefetch invalidations wiped History Diff pagination and reset scrollTop (`web/js/app.js`)**
     - *Root cause & trigger:* updateToolbarButtons unconditionally called renderHistoryModal whenever the History modal was open, so prefetch, viz-stats, and formula-eval invalidations wiped scrolled rows back to page 1, reset scrollTop to 0, and aborted in-flight search jobs.
     - *Fix:* Tracked state.history.lastTimelineSyncKey via computeHistoryTimelineSyncKey(tl) and skipped renderHistoryModal inside updateToolbarButtons unless the timeline actually changed.

336. **[Low] History Diff timeline resizer allowed dragging below CSS min-width (`web/js/app.js`)**
     - *Root cause & trigger:* The pointermove drag clamp used a minimum width of 148 px while initialization and CSS min-width enforced 152 px, briefly desynchronizing state.history.timelineWidth from the rendered panel width.
     - *Fix:* Aligned the drag clamp lower bound from 148 to 152 px.

337. **[Medium] Clipboard image capture fallback falsely reported success when execCommand returned false (`web/js/app.js`)**
     - *Root cause & trigger:* Both fallback call sites ignored the boolean return value of copyBlobViaContentEditableImg(blob), showing a success toast and returning ok: true even when document.execCommand('copy') returned false.
     - *Fix:* Checked the boolean return at both call sites and threw an error when falsy so captureSelectionAsImage reports ok: false with reason 'clipboard-failed'.

338. **[Low] Non-consuming clipboard.write bypassed post-encode 20 MB image capture refusal (`web/js/app.js`)**
     - *Root cause & trigger:* When navigator.clipboard.write resolved without awaiting the ClipboardItem blobPromise, captureSelectionAsImage('clipboard') returned ok: true with 0 bytes, emitted a false '0.0 MB' toast, and leaked an unhandled rejection for oversized >20 MB blobs.
     - *Fix:* Attached blobPromise.catch(() => {}) and awaited blobPromise after navigator.clipboard.write to compute finalBytes and finalMime and surface oversize rejections.

339. **[Medium] scheduleSelectionStats ignored res.stale and flashed Count: 0 on active selections (`web/js/app.js`)**
     - *Root cause & trigger:* When computeSelectionStats returned { count: 0, ..., stale: true } during concurrent indexing or structural edits, scheduleSelectionStats did not check res.stale and overwrote #status-agg-stats with Count: 0.
     - *Fix:* Added an if (res.stale) guard that clears _lastScheduledStatsKey and reschedules scheduleSelectionStats().

340. **[Medium] fetchAutoFilterFacets dropped stale responses instead of retrying (`web/js/app.js`)**
     - *Root cause & trigger:* fetchAutoFilterFacets did not check res?.stale, leaving the AutoFilter popover unpopulated or out of date when a facet scan raced against background indexing or structural mutations.
     - *Fix:* Added an if (res?.stale) guard that retries fetchAutoFilterFacets after 120 ms while indexing or immediately otherwise.

341. **[Medium] Clipboard image capture skipped resolved-Blob ClipboardItem retry on Promise rejection (`web/js/app.js`)**
     - *Root cause & trigger:* When new ClipboardItem({ 'image/png': blobPromise }) threw in environments rejecting Promise-valued ClipboardItem entries, captureSelectionAsImage jumped directly to the legacy contentEditable execCommand fallback without trying a resolved Blob.
     - *Fix:* Retried navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]) with the resolved Blob before falling back to copyBlobViaContentEditableImg.

342. **[Medium] Selection image capture and export did not commit active inline or formula-bar editors (`web/js/app.js`)**
     - *Root cause & trigger:* captureSelectionAsImage and saveCsvFile read store values without committing an open inline cell editor, header editor, or dirty formula-bar input, capturing stale pre-edit values when invoked without a prior blur event.
     - *Fix:* Added commitActiveEditorsIfNeeded() and called it at the start of both captureSelectionAsImage and saveCsvFile.

343. **[Low] Selection image capture omitted '0'/'1' boolean semantic color parity (`web/js/app.js`)**
     - *Root cause & trigger:* CAPTURE_BOOL_GOOD and CAPTURE_BOOL_BAD omitted '1' and '0', so captured images lost the green/red semantic coloring shown in the live GPU grid for boolean and auto-binary columns.
     - *Fix:* Read colBinaryFlags and colManualTypes in captureSelectionAsImage and applied allowZeroOne semantic coloring parity for '0' and '1'.

344. **[Medium] captureSelectionAsImage formats non-numeric columns as numbers and calls nonexistent getter (`web/js/app.js`)**
     - *Root cause & trigger:* captureSelectionAsImage invoked nonexistent store.getColumnManualTypes() (always returning null) and called captureFormatNumeric unconditionally without guarding against boolean, date, or manually overridden non-number columns, rendering raw '1'/'0' values in currency-formatted boolean columns as '$1.00'/'$0.00'.
     - *Fix:* Switched to store.getColumnManualFlags() and aligned hasExplicitDec, isManualType, rawIsErr, isExplicitNumFmt, isNumCell, displayVal, isDateCell, canColorSemantic, and allowZeroOne guards with gpu-renderer.js.

345. **[Medium] Ribbon filter toggle button re-opens AutoFilter popover immediately instead of closing it (`web/js/app.js`)**
     - *Root cause & trigger:* The global pointerdown outside-click handler closed #autofilter-popover without excluding #btn-toggle-filter (and used strict inequality rather than contains() for #btn-export-menu and #btn-capture-menu), so clicking the open filter button closed the popover on pointerdown and immediately re-opened it on click.
     - *Fix:* Excluded dom.btnToggleFilter.contains(ev.target) from the AutoFilter outside-click guard and switched the export and capture menu button checks to contains(ev.target).

346. **[Medium] AutoFilter facet search mismatch and un-flushed 160 ms debounce on Apply (`web/js/app.js`)**
     - *Root cause & trigger:* `renderAutoFilterFacets` checked `'(blanks)'` without `.trim()` while `applyAutoFilterFromPopover` trimmed it, and clicking Apply before the 160 ms debounce fired ignored the typed `afValueSearch` value.
     - *Fix:* Trimmed `af.searchText` in both functions and flushed pending debounce on Apply.

347. **[Medium] AutoFilter Apply raced with in-flight facet fetch and `{ stale: true }` (`web/js/app.js`)**
     - *Root cause & trigger:* If the 160 ms debounce had already started (`af.loading === true`, `af.searchTimer === null`), or if `getColumnFacets` returned `{ stale: true }`, Apply returned before facets arrived and skipped the search filter.
     - *Fix:* Tracked `af._fetchPromise`, retried `{ stale: true }` inside `fetchAutoFilterFacets()`, and awaited `af._fetchPromise` on Apply.

348. **[High] AutoFilter facet error or exhausted stale retries silently hid all rows (`web/js/app.js`)**
     - *Root cause & trigger:* A transient `getColumnFacets` throw cleared `af.facets = []` and set `af.loading = false`, causing Apply to submit `allowedValues = Set([])` (`rows: 0`); exhausting the 24-attempt `{ stale: true }` loop applied stale unfiltered facets.
     - *Fix:* Tracked `af.fetchFailed` in `fetchAutoFilterFacets()` and aborted `applyAutoFilterFromPopover()` with a toast without mutating rows or filters.

349. **[Medium] AutoFilter `af.fetchFailed` dead-ends on retry and pure condition filters (`web/js/app.js`)**
     - *Root cause & trigger:* Clicking Apply again after a transient facet error without editing the search text never retried, and `af.fetchFailed` blocked applying pure condition filters with empty search text.
     - *Fix:* Added `hasLiveSearch = liveSearch.trim().length > 0`, retried when `af.fetchFailed && hasLiveSearch`, and allowed pure condition filters to proceed when search text is empty.

350. **[High] Cancelled global search debounce ghost-applied after `Escape` or Clear Filters (`web/js/app.js`)**
     - *Root cause & trigger:* Neither `clearAllFiltersAndSearch()` nor `globalSearchInput`'s `Escape` handler cancelled pending `state.searchTimer`, so the timer later re-applied the cleared filter while the input stayed empty.
     - *Fix:* Cleared `state.searchTimer` and hid `btnClearSearch` in both handlers.

351. **[Low] History modal `Ctrl+Z` / `Ctrl+Y` left custom compare mode stale (`web/js/app.js`)**
     - *Root cause & trigger:* Window keyboard shortcuts stepped `state.history.selectedIndex` without resetting `state.history.mode = 'step'`, leaving the diff pane frozen on a previous custom compare pair.
     - *Fix:* Reset `state.history.mode = 'step'` on keyboard undo/redo inside the History modal.

### 3.5 WebGPU Compute Sort, GPU Renderer, Glyph Atlas, Standalone Build & Air-Gap Security (`web/js/gpu-compute.js`, `web/js/gpu-renderer.js`, `web/js/glyph-atlas.js`, `scripts/build-standalone.mjs`, `web/js/app.js` — Bugs 352-381)

#### WebGPU Bitonic Sort Shaders, Pipeline Validation & Key Extraction

352. **[Medium] Worker sort and GPU bitonic sort failed to order invalid text entries in typed columns (`web/js/worker-task.js, web/js/gpu-compute.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* handleSortChunk and the WGSL bitonic shaders in gpu-compute.js left flags/tag === 1 (non-numeric text inside number, date, or boolean columns) in original rowId order instead of natural case-insensitive order.
     - *Fix:* Added textFallbacks natural sorting in handleSortChunk, emitted 8-byte ASCII case-folded prefix keys and textPairs in handleExtractSortKeys, updated both WGSL bitonic shaders to compare keys when a.flags == 0u || a.flags == 1u, and refined contiguous text runs with compareNaturalCI in _executeSort.

353. **[Medium] GPU longNumPairs refinement split equal-f64 buckets around short scientific strings (`web/js/worker-task.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* handleExtractSortKeys emitted longNumPairs only for >15-character strings, so '1e16' was missing from longMap and broke the equal-f64 refinement bucket separating '10000000000000001' and '9999999999999999'.
     - *Fix:* Emitted rows with Math.abs(num) >= 1e15 into longNumPairs in handleExtractSortKeys and completed tied (keyHi, keyLo) buckets from packed keys in _executeSort.

354. **[Low] Delayed device.lost callback can clear replacement device and dispatch uses signed shift (`web/js/gpu-compute.js`)**
     - *Root cause & trigger:* GpuComputeEngine's device.lost.then handler cleared this._device without checking identity against the lost device after destroy(), and bitonic workgroup dispatch used signed 32-bit pow2 >> 1.
     - *Fix:* Guarded device.lost cleanup with if (this._device === device) and replaced (pow2 >> 1) with (pow2 / 2) / LOCAL_WG_SIZE.

355. **[Critical] `web/js/gpu-compute.js` WGSL compilation failure and silent all-zero `rowIds`**
     - *Root cause & trigger:* `WGSL_LOCAL_BITONIC` used reserved WGSL keyword `shared`, and four `select(...)` calls in `WGSL_LOCAL_BITONIC` / `WGSL_GLOBAL_STEP` passed unparenthesized `<`/`>` comparisons (parsed as template lists in Chrome/Dawn). Missing `getCompilationInfo()` and validation error scopes let `_ensureInit()` and `sortKeyValuePairs()` succeed silently, returning untouched all-zero `rowIds` instead of `null` CPU fallback on WebGPU browsers.
     - *Fix:* Renamed `shared` to `sdata`, parenthesized all four `select` comparisons, verified shader `getCompilationInfo()` messages, and wrapped pipeline creation and dispatch in `pushErrorScope('validation')` / `popErrorScope()` to fail closed to `null`.

#### WebGL2 / WebGPU / Canvas2D Grid Renderer, High-DPI Viewport & Data Visualization

356. **[Medium] Canvas2D fallback heatmap text contrast diverges from GPU path on selection and search (`web/js/gpu-renderer.js`)**
     - *Root cause & trigger:* _renderCanvas2D chose white vs dark text luminance solely from the raw heatmap cell color, ignoring both searchMatchBg (which clears heatmapActive in _emitAllGlyphs) and blended selectionFill.
     - *Fix:* Updated _renderCanvas2D to blend heatmap, searchMatchBg, and selectionFill in the same order as _emitAllGlyphs and compute luminance from the final blended cellBg.

357. **[Medium] Canvas backing buffer stays at 1x resolution when DPR changes without CSS resize (`web/js/app.js`)**
     - *Root cause & trigger:* Changing devicePixelRatio while keeping identical CSS dimensions does not trigger ResizeObserver, and renderFrameCallback only checked DPR when state.dirty was already true, leaving a blurry 1x framebuffer.
     - *Fix:* Added devicePixelRatio checks in renderNow and getState, and called both updateViewportSize and renderNow inside the watchDprChanges change handler.

358. **[Medium] Missing public destroy(), retained GPU handles, and dead webglcontextlost fallback (`web/js/gpu-renderer.js, web/js/gpu-compute.js`)**
     - *Root cause & trigger:* GpuGridRenderer exposed no public destroy() method, _destroyWebGL2 left program/VAO/VBO/texture/location fields non-null, webglcontextlost did not call _fallbackAfterLoss(), and GpuComputeEngine kept _bindGroupLayout referenced after device loss or destroy().
     - *Fix:* Added public GpuGridRenderer.destroy(), invoked _fallbackAfterLoss() inside webglcontextlost, nulled all WebGL2 handles and capacities in _destroyWebGL2(), and nulled _bindGroupLayout on GpuComputeEngine teardown.

359. **[Critical] ReferenceError for removed filterMode crashes GpuGridRenderer._buildScene every frame (`web/js/gpu-renderer.js`)**
     - *Root cause & trigger:* After removing filterMode gating from the static column header controls, _buildScene still passed filterMode into _emitAllGlyphs and _emitAllGlyphs still destructured it without hoverTypeCol, hoverSortCol, hoverFilterCol, hoverVizCol, or snap, throwing on every render and leaving the WebGL2 canvas blank.
     - *Fix:* Removed leftover filterMode references, forwarded all four header-button hover column indices to _emitAllGlyphs, and defined dpr and snap inside _emitAllGlyphs.

360. **[High] _fallbackAfterLoss() leaves blank canvas because getContext('2d') fails on WebGL2 canvas (`web/js/gpu-renderer.js`)**
     - *Root cause & trigger:* Per the HTML Canvas specification, calling getContext('2d') on a canvas already bound to webgl2 or webgpu always returns null, so _fallbackAfterLoss() silently produced a dead blank canvas.
     - *Fix:* Created and sized a sibling overlay _fallbackCanvas2d element inside _initCanvas2D() when the primary canvas cannot yield a 2D context, and removed it on destroy().

361. **[Medium] parseVizCellNumber() rejects leading-sign currency strings like -$123.45 (`web/js/gpu-renderer.js`)**
     - *Root cause & trigger:* The currency-prefix regex did not allow an optional leading '-' or '+' before currency symbols, returning NaN and omitting inline bars and heatmaps for strings such as '-$123.45' and '-HK$100'.
     - *Fix:* Updated parseVizCellNumber() to parse optional leading signs before and after currency prefixes as well as parenthesized negative notation.

362. **[High] Normal-flow progress strip wipes framebuffer, micro-drags churn renders, and fallback stalls (`web/css/styles.css, web/js/app.js, web/js/lazy-store.js`)**
     - *Root cause & trigger:* Toggling #progress-strip in flex flow shifted #grid-viewport by 24px (resizing and wiping the GPU buffer twice via ResizeObserver), pointermove and stepAutoScroll re-rendered on 1px jitter inside the same column/row, #status-agg-stats flashed 'Calculating…' for 5-15ms, and fallback stats stalled up to 198ms.
     - *Fix:* Converted .progress-strip to a fixed overlay (removing updateViewportSize calls), added selection and fill-preview equality guards, guarded status/formula DOM writes and raised the 'Calculating…' delay to 450ms, and yielded every 50K rows and batch in fallback stats.

363. **[Medium] Unconditional markDirty on background indexing progress ticks caused redundant redraws (`web/js/app.js`)**
     - *Root cause & trigger:* onProgress called markDirty() on every indexing progress tick even when viewport scroll position and selection were unchanged, triggering extra full WebGL2 frames during 1M-row indexing.
     - *Fix:* Removed markDirty() from onProgress so rendering occurs only on actual data or index completion invalidations.

364. **[Medium] Stale canvas backing resolution after live idle deviceScaleFactor changes (`web/js/app.js`)**
     - *Root cause & trigger:* watchDprChanges held only an unretained local MediaQueryList for an exact dppx value, and neither matchMedia nor ResizeObserver reliably fired during consecutive live deviceScaleFactor changes at a fixed CSS viewport while the event-driven render loop was idle, leaving #grid-canvas blurry or mis-sized.
     - *Fix:* Retained the listener with a range media query, wired visualViewport resize, and added a zero-allocation 250 ms syncDprIfChanged scalar check that updates viewport size and re-renders only when devicePixelRatio actually changes.

365. **[Medium] Toolbar ribbon overflowed horizontally and clipped controls across 1361px-1711px (`web/css/styles.css`)**
     - *Root cause & trigger:* The responsive @media thresholds (1680px, 1440px, 1360px) deactivated before .ribbon contents fit inside the viewport, clipping #btn-toggle-viz, #btn-viz-menu, #btn-theme-toggle, and format controls past the right edge (including at 1440x900).
     - *Fix:* Raised the three .ribbon responsive @media max-width thresholds from 1680px/1440px/1360px to 1840px/1730px/1470px.

366. **[Low] Narrow date cells clipped instead of compressing glyph width horizontally (`web/js/gpu-renderer.js, web/js/app.js`)**
     - *Root cause & trigger:* Neither _emitTextRun in the WebGPU/WebGL2 renderer nor Canvas2D fillText applied horizontal scaling when a date column was narrower than its monospace date string, clipping date text at the cell border.
     - *Fix:* Added drawW/maxFitWidth horizontal glyph scaling (scaleX >= 0.5) for date cells in _pushGlyphQuad/_emitTextRun and passed maxWidth to Canvas2D ctx.fillText in _renderCanvas2D and captureSelectionAsImage.

367. **[Medium] Multi-mode Custom Sort overwrites primary header badge and permits duplicate (col, mode) levels (`web/js/gpu-renderer.js, web/js/app.js`)**
     - *Root cause & trigger:* GpuGridRenderer overwrote _sortMap entries when the same column appeared with different modes (losing priority 1 and computing _hasMultiSort from _sortMap.size > 1), while Custom Sort Apply did not deduplicate identical (col, mode) pairs.
     - *Fix:* Retained the first highest-priority sort spec per column in _sortMap with _hasMultiSort derived from total valid spec count, and deduplicated identical (col, mode) levels in app.js while keeping distinct modes.

368. **[High] Unclamped or non-finite DPR causes glyph scale mismatch, 0x0 canvas, or oversized framebuffer (`web/js/gpu-renderer.js, web/js/app.js`)**
     - *Root cause & trigger:* GpuGridRenderer.resize lacked Number.isFinite validation and the upper clamp of 4 enforced by GlyphAtlas._clampScale, causing glyph advance desync at dpr > 4, 0x0/NaN dimensions on Infinity, and missing maxTextureDimension2D/0x0 render guards.
     - *Fix:* Clamped dpr to finite [0.5, 4] across GpuGridRenderer and app.js, capped framebuffer dimensions to GPU maxTextureDimension2D/MAX_VIEWPORT_DIMS, guarded render() on < 1px canvases, and scaled watermark dimensions proportionally at high DPR.

369. **[Medium] Out-of-bounds frameState.selection draws phantom highlight over empty or filtered rows (`web/js/gpu-renderer.js`)**
     - *Root cause & trigger:* _buildScene and getColSpanX rendered selection and fill-preview rectangles without checking totalRows > 0 && colCount > 0 or clamping indices to active grid bounds.
     - *Fix:* Guarded selection and fill-preview passes on non-empty grid dimensions and clamped coordinates to [0, totalRows - 1] x [0, colCount - 1].

370. **[Medium] `web/js/gpu-renderer.js` (`computeHeatmapFillColor`, inline bar chart) `±1e308` overflow**
     - *Root cause & trigger:* Finite float64 extremes accepted by the store overflowed `max - min` and `(min + max) * 0.5` to `Infinity`, yielding `NaN` heatmap RGBA colors (and `rgb(NaN,NaN,NaN)` in Canvas2D) and collapsing inline bar `zeroX` to the left edge.
     - *Fix:* Computed half-scaled spans (`max * 0.5 - min * 0.5`), avoided `(min + max) * 0.5` overflow, and clamped non-finite ratios.

#### Glyph Atlas Grapheme Segmentation, CJK/Unicode Rasterization & Shelf Eviction

371. **[High] GlyphAtlas.getCssFont() returns invalid '...px undefined' font strings (`web/js/glyph-atlas.js`)**
     - *Root cause & trigger:* STYLE_SPECS entries lacked a family property, causing getCssFont() to emit strings like '400 12.5px undefined' across _renderCanvas2D calls and breaking monospace date enforcement and CJK font priority.
     - *Fix:* Initialized and populated this._cssFonts during _initFonts using buildCjkFontFamily and returned the cached string (with fallback computation) from getCssFont().

372. **[Medium] forEachGrapheme splits SE-Asian, Tibetan, Hangul Ext-A, ZWJ emoji, and Regional Indicator clusters (`web/js/glyph-atlas.js`)**
     - *Root cause & trigger:* isCombiningOrClusterCodeUnit omitted several BMP combining/Indic/SE-Asian/Hangul Jamo Ext-A ranges so Lao and Khmer bypassed Intl.Segmenter, and the pure-JS fallback broke after U+200D ZWJ and split Regional Indicator pairs and Emoji Tag sequences.
     - *Fix:* Expanded isCombiningOrClusterCodeUnit to cover \p{M} and Hangul Jamo Ext-A blocks and updated the fallback loop to join ZWJ, Regional Indicator pairs, and Emoji Tag sequences.

373. **[Low] `web/js/glyph-atlas.js` (`forEachGrapheme` pure-JS fallback)**
     - *Root cause & trigger:* When `Intl.Segmenter` is absent, consecutive Hangul Jamo code points (`U+1100..U+11FF`) merged across syllable boundaries (`L+V+L+V` -> single cluster), and astral `\p{M}` combining marks (e.g., `U+1D165`) split from their base character.
     - *Fix:* Added Hangul L/V/T syllable-transition rules and Unicode `\p{M}` combining-mark continuation to the fallback segmenter.

#### Standalone Bundler Escaping, Strict CSP, Runtime Network Lockdown & XSS/Prototype-Pollution Guards

374. **[High] Missing air-gap CSP, referrer policy, and runtime network lockdown in standalone bundle (`web/index.html, web/js/app.js, web/js/worker-task.js, web/js/lazy-store.js, scripts/build-standalone.mjs`)**
     - *Root cause & trigger:* Neither web/index.html nor TurnixVeloxField.html defined Content-Security-Policy or referrer meta tags, HTTP fetch/range-loading code and sample server endpoints remained compiled into the bundle, and window/worker network APIs remained callable at runtime.
     - *Fix:* Added strict connect-src 'none' CSP and no-referrer meta tags, removed HTTP range and sample-server code, locked network globals in both main thread and worker with non-configurable throwing properties, and enforced a build-time Air-Gap Gate in build-standalone.mjs.

375. **[High] Unescaped AutoFilter error in innerHTML and incomplete HTML paste tag stripping (`web/js/app.js`)**
     - *Root cause & trigger:* fetchAutoFilterFacets interpolated raw err.message directly into dom.afFacetsList.innerHTML creating a DOM XSS sink, filter join selects used innerHTML markup, and extractHtmlTableOrPlainText did not strip img, iframe, object, embed, base, form, or svg elements.
     - *Fix:* Replaced the innerHTML error sink with document.createElement, textContent, and replaceChildren, built join select options with new Option, and expanded the HTML paste tag-stripping selector.

376. **[Low] Retained inline worker source global and unrevoked worker Blob URL (`web/js/lazy-store.js`)**
     - *Root cause & trigger:* WorkerPool._ensureInit left the full inline worker source string attached to globalThis.__VELOX_WORKER_SOURCE after spawning workers and never revoked the worker script Blob URL during normal sessions.
     - *Fix:* Deleted globalThis.__VELOX_WORKER_SOURCE immediately after reading it into a local variable and scheduled _revokeBlobUrl() via setTimeout after constructing the workers.

377. **[Low] GPU adapter info and WebGL unmasked renderer fingerprinting exposure (`web/js/gpu-renderer.js, web/js/gpu-compute.js`)**
     - *Root cause & trigger:* WebGPU initialization in gpu-renderer.js and gpu-compute.js read adapter.info fields, and _initWebGL2 queried WEBGL_debug_renderer_info, UNMASKED_RENDERER_WEBGL, and gl.RENDERER, exposing hardware identity.
     - *Fix:* Removed all adapter.info, WEBGL_debug_renderer_info, UNMASKED_RENDERER_WEBGL, and gl.RENDERER queries and reported generic 'WebGPU' or 'WebGL2' labels.

378. **[Medium] Browser permission prompts and persistent localStorage traces from clipboard, save, and prefs (`web/js/app.js`)**
     - *Root cause & trigger:* Context-menu copy/paste invoked permission-gated navigator.clipboard APIs, Save called window.showSaveFilePicker, and theme and monospace toggles wrote persistent keys to window.localStorage.
     - *Fix:* Replaced navigator.clipboard calls with an in-memory internalClipboardText buffer plus synchronous textarea execCommand('copy'), switched Save to Blob anchor downloads, and kept theme and monospace preferences purely in memory.

379. **[Low] Unblocked WebTransport, Navigator.prototype.sendBeacon, and Air-Gap Gate regex blind spots (`web/js/app.js, web/js/worker-task.js, scripts/build-standalone.mjs`)**
     - *Root cause & trigger:* Runtime network lockdown omitted WebTransport on window and worker and locked sendBeacon only as an own property on navigator (leaving Navigator.prototype.sendBeacon callable), while build-standalone.mjs missed ws/wss/ftp URLs, adapter.info, permissions/cookies/caches, WebRTC/WebTransport, importScripts, and HTML preconnect/ping.
     - *Fix:* Locked WebTransport in both app.js and worker-task.js plus Navigator.prototype.sendBeacon, and added 7 defense-in-depth patterns to FORBIDDEN_PATTERNS in scripts/build-standalone.mjs.

380. **[Critical] Standalone bundler omits translateFormulaReferences binding, crashing paste and autofill (`scripts/build-standalone.mjs`)**
     - *Root cause & trigger:* build-standalone.mjs hardcoded the destructured import list for __mod_csv and omitted translateFormulaReferences, throwing ReferenceError inside pasteClipboardAtActive and commitFillHandle in standalone TurnixVeloxField.html.
     - *Fix:* Added extractImportBindings(src, moduleVarMap) to automatically generate exact destructuring statements from app.js import declarations (including multi-line imports and aliases).

381. **[Low] `scripts/build-standalone.mjs` Air-Gap external URL regex boundary**
     - *Root cause & trigger:* `/https?:\/\/(?!www\.w3\.org\/2000\/svg)/i` lacked a trailing boundary after `svg`, allowing spoofed URLs prefixed with `www.w3.org/2000/svg` (e.g., `.example`, `/exfil`, `?data=`, `@evil`) to bypass the Air-Gap Gate.
     - *Fix:* Required a delimiter/end boundary immediately after `www.w3.org/2000/svg`.

## 4. Regression & Verification Suite

Targeted edge-case regression checks and Safe Always-Save-As behavior are encoded in the zero-dependency portable test script `scripts/verify-regressions.mjs` (39 test groups; no external npm packages, no hardcoded local paths):

```sh
node scripts/verify-regressions.mjs --unit-only   # 24 unit/store/IO/renderer/atlas/build groups (no Chrome)
node scripts/verify-e2e.mjs                       # 17 E2E/benchmark steps + chains all 39 regression groups
node scripts/verify-e2e.mjs --e2e-only            # 17 E2E/benchmark steps only (or SKIP_REGRESSIONS=1)
```

Optional overrides: `--bundle <path>` (for `verify-regressions.mjs`), `VELOX_URL`, `CHROME_BIN`, and `CDP_PORT`.

### Additional Domain Fuzzing & Verification Coverage

- **CSV Parser & Exact Math:** 170,368 comparator transitivity/antisymmetry triples (0 failures), 3,000 multi-delimiter chunked transducer and RFC 4180 round-trips, 2,000 randomized formula shift/invertibility/filter-sort grids, 2,000 NFC/NFD/Deseret/CJK case transform checks, and calendar/leap-year/boundary checks.
- **Store & Workers:** 6-hop cold-page formula chains across sorted/filtered/22k-row worker paths, 80-seed cross-feature multi-worker cold-page mutation/undo/redo parity fuzzing across `,`, `\t`, `;`, and `|` with CJK headers/values, and exact column viz / `clearColumnsInRange` / `setCellsBatch` / `deleteViewRows` checks.
- **App UI & IO:** Byte-for-byte parity and 3-cycle copy/paste round-trips across Markdown backticks/pipes/backslashes, plus chained end-to-end headless Chrome CDP workflows (formula bar sort commit, AutoFilter/search debounce cancel, Markdown clipboard, BigInt Tensor Builder, dedupe/split/concat, History diff `Ctrl+Z`, Safe Always-Save-As dirty tracking, and autocomplete cleanup on reload).

### Verified Suite Baseline

- `node scripts/verify-regressions.mjs --unit-only` — **24 passed, 0 failed**
- `node scripts/verify-e2e.mjs` — **17/17 E2E PASS** (`exceptions=0`, `consoleErrors=0`, `logErrors=0`, `externalRequests=0`, `warnings=0`) + chained `scripts/verify-regressions.mjs` — **39 passed, 0 failed**
- `TurnixVeloxField.html` and `docs/app.html` — `2,281,695` bytes each, byte-identical, `Syntax check: OK`, `Air-Gap Gate: PASS`
