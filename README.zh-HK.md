# TurnixVeloxField

[English](README.md) | [日本語](README.ja.md) | **繁體中文（香港）**

一款完全離線（air-gapped）、GPU 加速的單一檔案 CSV / TSV 編輯器（亦支援匯入 Markdown 表格；不支援 `.xlsx` 等二進制試算表檔案）。
只需一個 HTML 檔案，無需伺服器、無需安裝、不連接網絡、不收集任何遙測數據。

介紹網頁: https://cchikachika.github.io/TurnixVeloxField/
下載: https://github.com/cchikachika/TurnixVeloxField/releases/latest

> 大廠嗰件係垃圾，但免費嗰件libre乜鬼嘢就更加係究極垃圾，屌喇媽所以我自己整。（作者 cchikachika）

> [!WARNING]
> **本項目以「Vibe Coding」方式開發，不提供任何保證。**
>
> 本項目大部分程式碼由 AI 編程代理在人類指示下編寫。
> 雖設有自動化測試，但未經專業審查，亦未經人手逐行審閱程式碼。
> 本軟件按 **「現狀（AS IS）」** 提供，不附帶任何明示或暗示的保證，包括但不限於適銷性、
> 特定用途適用性及不侵權的保證。因使用本軟件而引致的任何資料遺失、損毀或其他損失，作者概不負責。
> **開啟任何檔案前，請務必先行備份。**

![主畫面](docs/assets/grid-light.png)

## 快速開始

1. 從 [Releases 頁面](https://github.com/cchikachika/TurnixVeloxField/releases/latest) 下載 `TurnixVeloxField.html`。
2. 雙擊檔案，瀏覽器即會以 `file://` 直接開啟。
3. 開啟 CSV / TSV / Markdown 檔案，或使用內置的 10 萬行示範數據試用。

建議使用基於 Chromium 的瀏覽器（如 Chrome、Edge）。支援 WebGPU 時會優先使用，否則自動改用 WebGL2。
儲存功能在支援時會使用 File System Access API（Chromium），否則自動改以下載檔案方式儲存。

## 賣點

### 無需伺服器，沒有 Docker 之類的麻煩
整個應用程式就是一個約 2.2 MB 的 HTML 檔案。無需架設伺服器、無需下載 Docker 映像、無需安裝執行環境，亦無需註冊帳戶。零 npm 依賴。

![空白工作表](docs/assets/blank.png)

### 延遲載入，沒有 1,048,576 行上限
檔案按需要分段讀取。於內置 5百萬行數據中直接跳至第 5,000,000 行，狀態列顯示 470 MB 之中只有 0.4 MB 存於記憶體。

> 注意：數據於記憶體中解壓後，所佔空間有時會大於原始檔案。

![第 5,000,000 行](docs/assets/row5m.png)

### GPU 排序
多層排序（包括按字串長度排序）以 WebGPU 雙調排序執行，並可改用 WebGL2。

![自訂排序](docs/assets/sort-modal.png)

### 張量生成器
選取首行及首欄均為標籤的範圍，即可以所有配對填滿表格（行 + 欄、欄 + 行、相加、相乘）。寫入前會先顯示大小及預計記憶體用量。

![張量生成器](docs/assets/tensor-builder.png)

### 非破壞性檢視
每個值均按儲存時的原樣顯示。開頭的零、尾隨的零及長編號，均不會被重新格式化、四捨五入或轉為科學記數法。

![原樣顯示的數值](docs/assets/raw-view.png)

### 支援 BigInt
超過 15 位的整數及小數以 BigInt 運算，總和保持精確。自動填充序列時，長編號亦不會遺失任何一位。

![BigInt 精確總和](docs/assets/bigint.png)

### 產生與湮滅算符小雞
名稱取自量子力學的階梯算符，小雞就坐在表格角落的梯子上。清除、剪下或移除重複行時，牠會以眼部激光湮滅即將刪除的儲存格。

![小雞眼部激光](docs/assets/chick-laser.png)

### Minkowski 場小雞
以狹義相對論的平直時空命名的「光錐短跑手」。捲動畫面時，牠會在捲軸滑塊上奔跑，停止捲動約 0.2 秒後便會休息。

![捲動小雞](docs/assets/scroll-chick.png)

### 浸泡於量子場的小雞
在空白表格右下角，一隻水印小雞在虛粒子迴圈之中浸泡於量子真空泡沫（`<0|a a†|0>`）。牠繪製於 GPU 最底層，當數據填至該處時，非空白儲存格便會自然將牠覆蓋。

<img src="docs/assets/quantum-chick.svg" alt="浸泡於量子場的小雞" width="96" height="96">

## 功能

**效能**
- 以 `Blob.slice` 延遲分頁讀取（20 MB 頁面快取），大型檔案無需全部載入記憶體。
- 以 4 個 Web Worker 建立索引，並使用 WebGPU 雙調排序（bitonic sort）。
- 以字形圖集（glyph atlas）進行 GPU 表格渲染（WebGPU / WebGL2）。
- 內置示範數據: 10 萬 / 1百萬 / 5百萬行。

**編輯**
- 公式引擎: `SUM`、`AVERAGE`、`MIN`、`MAX`、`COUNT`、`COUNTA`、`MEDIAN`、`VAR`、`STDEV`、`ROUND`，支援 15 位以上精確十進制運算。
- 純文字欄（`[T]`）不會將 `=` 視為公式計算。
- 復原 / 重做，以及附儲存格差異比較的歷史時間軸。
- 以拖曳方式重新排列行與欄（長按）。
- 標題列 / 數據列切換（無標題模式）。
- 輸入法: 日文、倉頡、速成。

**數據工具**
- 多層自訂排序，包括按字串長度（Unicode 字元數）排序。
- 自動篩選（附唯一值計數）及全域搜尋。
- 分拆欄位: 按分隔符、首 k 個字元 / 末 k 個字元、每 k 個字元（k 為負數時由末端起計）。
- 合併欄位；轉換大小寫（8 種模式）。
- 移除重複行（可選擇加入出現次數欄）。
- 張量生成器（笛卡兒積）。
- 選擇性貼上: 轉置，或按 Z / N 次序展開（可略過空白）。
- 以 CSV、TSV、Markdown 表格或 HTML 表格格式複製。

**檔案**
- 輸入: 純文字 RFC 4180 CSV、TSV 及 Markdown 表格（不支援 `.xlsx` 等二進制試算表格式）。
- 永久停用儲存格內換行: 匯入時，多行儲存格會自動轉為單行。
- 輸出: 換行只使用 `\n`。
- 儲存時一律開啟「另存新檔」並預設新的檔名（例如 `name_edited.csv`），不會靜默覆蓋你原本開啟的檔案。

**外觀**
- 手繪 SVG 圖示及小雞吉祥物。
- 深色模式（實驗性質，尚未測試）。

## 截圖

| | |
|---|---|
| ![自動篩選](docs/assets/autofilter.png) | ![主畫面](docs/assets/grid-light.png) |

所有截圖均以內置示範數據生成。

### 右鍵選單

| | |
|---|---|
| ![複製子選單](docs/assets/menu-copy.png) | ![貼上子選單](docs/assets/menu-paste.png) |
| 以 CSV / TSV / Markdown / HTML 複製、移除重複行、合併欄位、張量生成器 | 轉置貼上、略過空白、按 Z / N 次序貼上為行或欄、分拆欄位、大小寫轉換 |

## 安全與私隱

- 不使用任何網絡 API: `fetch`、`XMLHttpRequest`、`WebSocket` 均已鎖定。經驗證，對外請求數目為 0。
- 不使用 `localStorage`、`sessionStorage`、`IndexedDB`。
- 不使用剪貼簿讀取 API，亦不使用資料夾選擇器。
- 採用嚴格 CSP（不開放 `'unsafe-eval'` 與 `'wasm-unsafe-eval'`），並設定 `no-referrer`。
- 建置腳本內置 Air-Gap Gate，一旦偵測到網絡程式碼，建置即告失敗。

### 為何不支援 AVX 系列 SIMD 與 JIT

基於以下三項技術原因，TurnixVeloxField 不支援 AVX 系列處理器 SIMD（AVX / AVX2 / AVX-512）、WebAssembly 及執行時 JIT 程式碼生成：

1. **拒絕人類無法閱讀的位元組碼（bytecode）。** `TurnixVeloxField.html` 內的所有內容（HTML、CSS、JavaScript 及 GPU 著色器）均為純文字程式碼，可直接開啟原始碼審閱，絕不夾帶不透明的 WebAssembly 或二進制機械碼。
2. **禁止於執行時動態求值或編譯程式碼。** 內容安全政策（CSP）不開放 `'unsafe-eval'` 與 `'wasm-unsafe-eval'`，從根本封鎖 `eval()`、`new Function()` 及執行時位元組碼編譯；公式亦以固定的遞迴下降剖析器計算，不會在執行時動態生成程式碼。
3. **瀏覽器沙盒限制與跨處理器架構一致。** `file://` 瀏覽器分頁不開放直接呼叫 x86 AVX 指令集，亦因此令同一個 HTML 檔案可在 x86-64 與 ARM（包括 Apple Silicon）電腦，以至停用 JIT 的強化安全模式瀏覽器上完全一致地運行；平行運算則交由 WebGPU / WebGL2 著色器及 Web Worker 負責。

## 效能測試

以內置 1,000,000 行及 5,000,000 行數據計時，後者遠超主流桌面試算表 1,048,576 行的上限。

**測試環境**

- 作業系統：Windows 10
- 瀏覽器：Vivaldi（Chromium 152）
- 處理器：AMD Ryzen，16 線程
- 記憶體：32 GB
- 顯示卡：NVIDIA GeForce RTX 5080
- 運算後端：WebGPU，16 個 worker
- 數據集：內置生成器，10 欄
- 測試方法：5 次的中位數
- 網絡：對外請求 0 次

生成及索引時間為上限值。實際數字視乎硬件、瀏覽器及驅動程式而定。

| 操作 | 5百萬行 | 1百萬行 |
|---|---|---|
| 生成及索引（470 MB / 98 MB） | 1.5 秒以內 | 1.0 秒以內 |
| 排序（2 欄） | 2.64 秒 | 0.46 秒 |
| 排序（1 欄） | 0.90 秒 | 0.20 秒 |
| 搜尋 | 0.75 秒 | 0.19 秒 |
| 唯一值計數 | 0.73 秒 | 0.16 秒 |
| 篩選 | 0.75 秒 | 0.17 秒 |
| 完整匯出 CSV | 11.1 秒 | 2.3 秒 |

如要在自己的電腦上以硬件加速實測（需要 Python 3.8 或以上，只使用標準程式庫，並會使用已安裝的 Chrome / Edge）:

```sh
python3 scripts/benchmark.py            # 5百萬行，取 3 次的中位數
python3 scripts/benchmark.py --help     # --rows、--repeat、--export、--json、--browser
```

## 從原始碼建置

需要 Node.js 18 或以上版本，無任何 npm 依賴。

```sh
node scripts/build-standalone.mjs      # 輸出 TurnixVeloxField.html
node scripts/generate-sample.mjs       # 可選: 於 samples/ 生成示範 CSV
node scripts/verify-e2e.mjs            # 可選: 以無頭 Chrome 執行端對端測試及效能測試
```

`verify-e2e.mjs` 需要本機已安裝 Chrome（可透過 `CHROME_BIN` 指定路徑）。

## 字型

TurnixVeloxField 不會內附或下載任何字型檔案，只會以名稱向系統要求以下字型，並在已安裝時使用：Noto Sans CJK（HK / JP）、Inter 及 JetBrains Mono（全部採用 SIL Open Font License 1.1）。Noto 為 Google LLC 的商標。如未安裝，則會使用系統預設字型。
[SIL Open Font License 1.1](https://openfontlicense.org/)

## 免責聲明

本項目以 Vibe Coding 方式開發，不提供任何保證。使用風險自負，請務必備份。
