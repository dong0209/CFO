import { indicesFromRanges } from "../engine/pageRanges";
import { scanText } from "../engine/redaction";
import { buildConfidenceGrid, buildCsv, buildGrid, classifyGrid, concatGrids, concatParallel, detectColumnBoundaries } from "../engine/tableExtract";
import { detectHeaderFooterLines, diffDocumentChars, type DiffEntry, filterHeaderFooterChars } from "../engine/textDiff";
import type { CompressLevel, DiffChar, DiffSpan, ImageFormat, MergeBookItem, MergeBookOptions, PageNumberOptions, Rect, RedactionMatch, RedactionRuleDef, SaveOptions, WatermarkOptions } from "../engine/types";
import { alertDialog, confirmDialog, hasOpenModal, prompt } from "../components/Modal";
import { api, type LoadedFile } from "../lib/api";
import { engine } from "../lib/engine";
import { type OcrLanguage, ocrPages, recognizeRegion } from "../lib/ocr";
import {
  type DocTab, type FitMode, type Layout, type Tool, TOOL_DEFAULT_COLORS,
  activeTab, getState, getTab, setState, toast, updateTab,
} from "./store";

const IMAGE_RE = /\.(png|jpe?g|gif|bmp|tiff?|webp)$/i;
let tabCounter = 0;

export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

// MARK: - 錯誤處理

export async function guard<T>(title: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await api().message({ type: "error", message: title, detail: message });
    return undefined;
  }
}

async function withProgress<T>(title: string, total: number, fn: (step: (done: number) => void) => Promise<T>): Promise<T> {
  setState({ progress: { title, done: 0, total } });
  try {
    return await fn((done) => setState((s) => ({ progress: s.progress ? { ...s.progress, done } : null })));
  } finally {
    setState({ progress: null });
  }
}

// MARK: - 開啟與建立

export async function refreshRecent() {
  setState({ recent: await api().recent.get() });
}

export async function openDialog() {
  const files = await api().openFiles("pdf", true);
  for (const file of files) await openLoaded(file);
}

export async function openPaths(paths: string[]) {
  const images = paths.filter((p) => IMAGE_RE.test(p));
  for (const path of paths.filter((p) => !IMAGE_RE.test(p))) {
    const existing = getState().tabs.find((t) => t.path === path);
    if (existing) {
      setState({ activeKey: existing.key });
      continue;
    }
    const file = await guard("無法開啟檔案", () => api().readFile(path));
    if (file) await openLoaded(file);
  }
  if (images.length) {
    const files = await Promise.all(images.map((p) => api().readFile(p)));
    await createFromImageFiles(files);
  }
}

async function openLoaded(file: LoadedFile) {
  await guard(`無法開啟「${file.name}」`, async () => {
    const { id, needsPassword } = await engine.open(file.data);
    let security: SaveOptions | null = null;
    if (needsPassword) {
      const password = await unlockLoop(id, file.name);
      if (password === null) {
        await engine.close(id);
        return;
      }
      security = { userPassword: password };
    }
    await addTab(id, file.name, file.path, security);
    await api().recent.add(file.path);
    await refreshRecent();
    if (await engine.hasSignatureFields(id)) {
      await alertDialog("文件已有數位簽章", "這份文件已經有數位簽章。繼續編輯並儲存可能會讓既有簽章失效（除非另存新檔），請在確定需要修改時再繼續。");
    }
  });
}

export async function unlockLoop(id: number, name: string): Promise<string | null> {
  let message = `「${name}」受密碼保護，請輸入密碼：`;
  for (;;) {
    const password = await prompt({ title: "需要密碼", message, password: true, confirmText: "開啟" });
    if (password === null) return null;
    if (await engine.unlock(id, password)) return password;
    message = "密碼錯誤，請再試一次：";
  }
}

export async function addTab(engineId: number, name: string, path: string | null, security: SaveOptions | null, dirty = false) {
  const info = await engine.info(engineId);
  const tab: DocTab = {
    key: `tab-${++tabCounter}`,
    engineId,
    name,
    path,
    dirty,
    info,
    revision: 1,
    currentPage: 0,
    selectedPages: [],
    zoom: 1,
    fit: "width",
    layout: "continuous",
    security,
    searchQuery: "",
    searchHits: [],
    searchIndex: 0,
    selectedAnnot: null,
    textSelection: null,
    scrollRequest: null,
  };
  setState((s) => ({ tabs: [...s.tabs, tab], activeKey: tab.key }));
}

export async function newBlank() {
  const id = await engine.createBlank();
  await addTab(id, "未命名.pdf", null, null, true);
}

export async function fromImagesDialog() {
  const files = await api().openFiles("images", true, "選擇要轉成 PDF 的圖片");
  if (files.length) await createFromImageFiles(files);
}

async function createFromImageFiles(files: LoadedFile[]) {
  await guard("無法從圖片建立 PDF", async () => {
    const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, "zh-Hant", { numeric: true }));
    const id = await engine.createFromImages(sorted.map((f) => f.data));
    await addTab(id, "圖片轉 PDF.pdf", null, null, true);
  });
}

export async function mergeDialog() {
  const files = await api().openFiles("pdf", true, "選擇要合併的 PDF（依選擇順序合併）");
  if (!files.length) return;
  await guard("合併失敗", async () => {
    const passwords: Array<string | null> = [];
    for (const file of files) {
      const probe = await engine.open(file.data);
      let password: string | null = null;
      if (probe.needsPassword) {
        password = await unlockLoop(probe.id, file.name);
        if (password === null) {
          await engine.close(probe.id);
          return;
        }
      }
      await engine.close(probe.id);
      passwords.push(password);
    }
    const id = await engine.merge(files.map((f) => f.data), passwords);
    await addTab(id, "合併文件.pdf", null, null, true);
  });
}

/** 依對話框設定好的順序、標題與封面／分隔頁／目錄／頁碼選項，實際執行合併成冊並開啟結果。 */
export async function finishMergeBook(items: MergeBookItem[], options: MergeBookOptions): Promise<void> {
  await guard("合併成冊失敗", async () => {
    const id = await engine.mergeIntoBook(items, options);
    await addTab(id, "合併成冊.pdf", null, null, true);
  });
}

// MARK: - 分頁

export function activate(key: string) {
  setState({ activeKey: key });
}

export async function closeTab(key: string): Promise<boolean> {
  const tab = getTab(key);
  if (!tab) return true;
  if (tab.dirty) {
    setState({ activeKey: key });
    const choice = await api().message({
      type: "warning",
      message: `要儲存「${tab.name}」的變更嗎？`,
      detail: "如果不儲存，所做的變更將會遺失。",
      buttons: ["儲存", "不儲存", "取消"],
      defaultId: 0,
      cancelId: 2,
    });
    if (choice === 2) return false;
    if (choice === 0 && !(await save(key))) return false;
  }
  await engine.close(tab.engineId);
  setState((s) => {
    const index = s.tabs.findIndex((t) => t.key === key);
    const tabs = s.tabs.filter((t) => t.key !== key);
    const activeKey = s.activeKey === key ? (tabs[Math.min(index, tabs.length - 1)]?.key ?? null) : s.activeKey;
    return { tabs, activeKey };
  });
  return true;
}

export async function handleCloseRequest() {
  for (const tab of [...getState().tabs]) {
    if (!(await closeTab(tab.key))) return;
  }
  await api().confirmClose();
}

// MARK: - 內容變更

/** 在引擎修改文件後更新資訊並觸發重新渲染。 */
export async function refresh(key: string, { dirty = true }: { dirty?: boolean } = {}) {
  const tab = getTab(key);
  if (!tab) return;
  const info = await engine.info(tab.engineId);
  updateTab(key, (t) => ({
    info,
    revision: t.revision + 1,
    dirty: dirty ? true : t.dirty,
    currentPage: Math.min(t.currentPage, info.pageCount - 1),
    selectedPages: t.selectedPages.filter((p) => p < info.pageCount),
    searchHits: [],
    textSelection: null,
  }));
  // 內容改變後重新搜尋，搜尋結果才不會指向舊的位置或顯示「找不到」
  if (tab.searchQuery.trim()) {
    const hits = await engine.search(tab.engineId, tab.searchQuery).catch(() => []);
    updateTab(key, (t) => (t.searchQuery === tab.searchQuery ? { searchHits: hits, searchIndex: Math.min(t.searchIndex, Math.max(0, hits.length - 1)) } : {}));
  }
}

/** 對目前文件執行引擎操作，完成後重新整理。 */
export async function mutate(title: string, fn: (tab: DocTab) => Promise<unknown>) {
  const tab = activeTab();
  if (!tab) return;
  const ok = await guard(title, async () => {
    await fn(tab);
    return true;
  });
  if (ok) await refresh(tab.key);
}

export async function undo() {
  const tab = activeTab();
  if (!tab?.info.canUndo) return;
  await engine.undo(tab.engineId);
  updateTab(tab.key, { selectedAnnot: null });
  await refresh(tab.key);
}

export async function redo() {
  const tab = activeTab();
  if (!tab?.info.canRedo) return;
  await engine.redo(tab.engineId);
  await refresh(tab.key);
}

// MARK: - 存檔

export async function save(key = activeTab()?.key): Promise<boolean> {
  const tab = key ? getTab(key) : null;
  if (!tab) return false;
  if (!tab.path) return saveAs(key);
  return writeTo(tab, tab.path);
}

export async function saveAs(key = activeTab()?.key): Promise<boolean> {
  const tab = key ? getTab(key) : null;
  if (!tab) return false;
  const path = await api().saveDialog("另存新檔", tab.name.endsWith(".pdf") ? tab.name : `${tab.name}.pdf`);
  if (!path) return false;
  return writeTo(tab, path);
}

async function writeTo(tab: DocTab, path: string): Promise<boolean> {
  const ok = await guard("無法儲存", async () => {
    const data = await engine.save(tab.engineId, tab.security ?? {});
    await api().writeFile(path, data);
    return true;
  });
  if (!ok) return false;
  updateTab(tab.key, { path, name: baseName(path), dirty: false });
  await refreshRecent();
  toast(`已儲存「${baseName(path)}」`);
  return true;
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function stem(tab: DocTab): string {
  return tab.name.replace(/\.pdf$/i, "");
}

export async function exportText() {
  const tab = activeTab();
  if (!tab) return;
  const path = await api().saveDialog("匯出文字", `${stem(tab)}.txt`, "text");
  if (!path) return;
  await guard("匯出失敗", async () => {
    await api().writeFile(path, await engine.exportText(tab.engineId));
    toast("已匯出文字");
  });
}

export async function exportWord() {
  const tab = activeTab();
  if (!tab) return;
  const path = await api().saveDialog("匯出為 Word", `${stem(tab)}.docx`, "docx");
  if (!path) return;
  await guard("匯出失敗", async () => {
    await api().writeDocx(path, await engine.exportDocxPages(tab.engineId));
    toast("已匯出 Word 文件");
  });
}

export async function exportCompressed() {
  const tab = activeTab();
  if (!tab) return;
  const path = await api().saveDialog("匯出壓縮版本", `${stem(tab)}-壓縮.pdf`);
  if (!path) return;
  await guard("壓縮失敗", async () => {
    const data = await engine.save(tab.engineId, { ...(tab.security ?? {}), compress: true });
    await api().writeFile(path, data);
    await alertDialog("壓縮完成", `已儲存至「${baseName(path)}」\n檔案大小：${formatBytes(data.length)}`);
  });
}

export async function exportImages(pages: number[], format: ImageFormat, dpi: number) {
  const tab = activeTab();
  if (!tab || !pages.length) return;
  const folder = await api().chooseFolder("選擇圖片存放資料夾");
  if (!folder) return;
  await guard("匯出失敗", () =>
    withProgress("正在匯出圖片…", pages.length, async (step) => {
      const digits = String(tab.info.pageCount).length;
      const written: string[] = [];
      for (const [i, page] of pages.entries()) {
        const data = await engine.exportPageImage(tab.engineId, page, dpi, format);
        const name = `${stem(tab)}-${String(page + 1).padStart(digits, "0")}.${format === "png" ? "png" : "jpg"}`;
        written.push(...(await api().writeFiles(folder, [{ name, data }])));
        step(i + 1);
      }
      if (written[0]) await api().showInFolder(written[0]);
    }),
  );
}

export async function extractPages(pages: number[]) {
  const tab = activeTab();
  if (!tab || !pages.length) return;
  const path = await api().saveDialog("擷取頁面", `${stem(tab)}-擷取頁面.pdf`);
  if (!path) return;
  await guard("擷取失敗", async () => {
    await api().writeFile(path, await engine.extractPages(tab.engineId, [...pages].sort((a, b) => a - b)));
    toast(`已擷取 ${pages.length} 頁`);
  });
}

export async function splitDocument(ranges: Array<[number, number]> | null, perFile: number) {
  const tab = activeTab();
  if (!tab) return;
  const folder = await api().chooseFolder("選擇分割後檔案的存放資料夾");
  if (!folder) return;
  await guard("分割失敗", async () => {
    const parts = ranges ? await engine.split(tab.engineId, ranges) : await engine.splitEvery(tab.engineId, perFile);
    const written = await api().writeFiles(folder, parts.map((data, i) => ({ name: `${stem(tab)}-${i + 1}.pdf`, data })));
    toast(`已分割為 ${written.length} 個檔案`);
    if (written[0]) await api().showInFolder(written[0]);
  });
}

export async function printDocument() {
  const tab = activeTab();
  if (!tab) return;
  await guard("列印失敗", () =>
    withProgress("正在準備列印…", tab.info.pageCount, async (step) => {
      const pages = [];
      for (let i = 0; i < tab.info.pageCount; i++) {
        pages.push({ data: await engine.exportPageImage(tab.engineId, i, 200, "png"), ...tab.info.pages[i] });
        step(i + 1);
      }
      setState({ progress: null });
      await api().print(pages, stem(tab));
    }),
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 壓縮檔案大小並另存（可選擇是否保留原本的密碼）。 */
export async function compressDocument(key: string, level: CompressLevel, keepPassword: boolean) {
  const tab = getTab(key);
  if (!tab) return;
  const path = await api().saveDialog("壓縮檔案大小", `${stem(tab)}-壓縮.pdf`);
  if (!path) return;
  await guard("壓縮失敗", async () => {
    const security = keepPassword ? (tab.security ?? {}) : {};
    const before = (await engine.save(tab.engineId, tab.security ?? {})).length;
    const data = await engine.compress(tab.engineId, level, security);
    await api().writeFile(path, data);
    const saved = before > 0 ? Math.max(0, Math.round((1 - data.length / before) * 100)) : 0;
    await alertDialog("壓縮完成", `已儲存至「${baseName(path)}」\n壓縮前約 ${formatBytes(before)}，壓縮後 ${formatBytes(data.length)}（縮小約 ${saved}%）`);
  });
}

/** 切換並排比較檢視（需要至少兩份開啟中的文件）。 */
export function toggleCompare() {
  const s = getState();
  if (s.compare) {
    setState({ compare: false });
    return;
  }
  if (s.tabs.length < 2) {
    toast("請先開啟兩份以上的文件再比較");
    return;
  }
  setState({ compare: true });
}

// MARK: - 差異比對

export interface DocumentDiffResult {
  spans: DiffSpan[];
  leftFlat: Array<DiffChar & { page: number }>;
  rightFlat: Array<DiffChar & { page: number }>;
  leftScannedPages: number[];
  rightScannedPages: number[];
  /** 已排除（忽略）的頁首／頁尾／頁碼行數（各頁各算一行），依是否有排除可在畫面上提示。 */
  leftIgnoredHeaderFooterLines: number;
  rightIgnoredHeaderFooterLines: number;
}

let diffCancelRequested = false;

/** 要求取消目前正在進行的差異比對。 */
export function cancelDocumentDiff() {
  diffCancelRequested = true;
}

/**
 * 比對兩份開啟中的文件，回傳差異區段與字元位置（供並排比較畫面標色與跳頁）。沒有文字層的頁面（掃描檔）
 * 會列在 scannedPages 中，不納入比對。`ignoreHeaderFooter`（預設開啟）會在各自文件中找出在多數頁面
 * 重複出現、只有數字不同的頁首／頁尾／頁碼行並排除，不當作差異；關閉後會把這些行一併納入比對。
 * 可呼叫 cancelDocumentDiff() 中止。
 */
export async function computeDocumentDiff(
  leftTab: DocTab,
  rightTab: DocTab,
  ignoreHeaderFooter = true,
  onProgress?: (page: number, pageCount: number) => void,
): Promise<DocumentDiffResult> {
  diffCancelRequested = false;
  const extractSide = async (tab: DocTab): Promise<{ flat: Array<DiffChar & { page: number }>; scanned: number[] }> => {
    const flat: Array<DiffChar & { page: number }> = [];
    const scanned: number[] = [];
    for (let page = 0; page < tab.info.pageCount; page++) {
      const hasText = await engine.hasText(tab.engineId, page);
      if (!hasText) {
        scanned.push(page);
        continue;
      }
      const chars = (await engine.extractDiffChars(tab.engineId, page)) as DiffChar[];
      for (const c of chars) flat.push({ ...c, page });
    }
    return { flat, scanned };
  };
  const [left, right] = await Promise.all([extractSide(leftTab), extractSide(rightTab)]);

  let leftFlat = left.flat;
  let rightFlat = right.flat;
  let leftIgnoredHeaderFooterLines = 0;
  let rightIgnoredHeaderFooterLines = 0;
  if (ignoreHeaderFooter) {
    const leftExcluded = detectHeaderFooterLines(left.flat);
    const rightExcluded = detectHeaderFooterLines(right.flat);
    leftIgnoredHeaderFooterLines = leftExcluded.size;
    rightIgnoredHeaderFooterLines = rightExcluded.size;
    leftFlat = filterHeaderFooterChars(left.flat, leftExcluded);
    rightFlat = filterHeaderFooterChars(right.flat, rightExcluded);
  }

  const spans = await diffDocumentChars(leftFlat.map((c) => c.ch), rightFlat.map((c) => c.ch), {
    isCancelled: () => diffCancelRequested,
    onProgress: onProgress ? (done) => onProgress(leftFlat[Math.min(done, leftFlat.length - 1)]?.page ?? 0, leftTab.info.pageCount) : undefined,
  });
  return { spans, leftFlat, rightFlat, leftScannedPages: left.scanned, rightScannedPages: right.scanned, leftIgnoredHeaderFooterLines, rightIgnoredHeaderFooterLines };
}

/** 把差異清單匯出成 PDF 報告；未比對（掃描檔）的頁碼也會列在報告中。 */
export async function exportDiffReport(leftTab: DocTab, rightTab: DocTab, entries: DiffEntry[], unscanned: { leftPages: number[]; rightPages: number[] } = { leftPages: [], rightPages: [] }) {
  const path = await api().saveDialog("匯出差異比對報告", `差異比對-${stem(leftTab)}-vs-${stem(rightTab)}.pdf`);
  if (!path) return;
  await guard("匯出失敗", async () => {
    const data = await engine.buildDiffReportPdf(leftTab.name, rightTab.name, entries, unscanned);
    await api().writeFile(path, data);
    toast("已匯出差異比對報告");
  });
}

// MARK: - 批次處理

export type BatchOp =
  | { kind: "remove-security" }
  | { kind: "compress"; level: CompressLevel }
  | { kind: "watermark"; options: WatermarkOptions }
  | { kind: "page-numbers"; options: PageNumberOptions; continuous: boolean }
  | { kind: "images"; format: ImageFormat; dpi: number }
  | { kind: "ocr"; language: OcrLanguage }
  | { kind: "split-bookmark" }
  | { kind: "stamp"; data: Uint8Array; opacity: number; angle: number }
  | { kind: "redact"; rules: RedactionRuleDef[] }
  | { kind: "table-extract" }
  | { kind: "merge-files"; outputName: string }
  | { kind: "merge-book-files"; outputName: string; options: MergeBookOptions };

const BATCH_OP_TITLES: Record<BatchOp["kind"], string> = {
  "remove-security": "移除密碼與限制",
  compress: "壓縮檔案大小",
  watermark: "加入浮水印",
  "page-numbers": "加入頁碼",
  images: "轉為圖片",
  ocr: "文字辨識",
  "split-bookmark": "依書籤分割",
  stamp: "蓋章",
  redact: "依規則批次塗黑",
  "table-extract": "表格擷取成 Excel",
  "merge-files": "合併成一份",
  "merge-book-files": "合併成冊",
};

let batchCancelRequested = false;

/** 要求目前正在執行的批次處理在下一個檔案開始前停止；已處理完成的檔案不會回復。 */
export function cancelBatch() {
  batchCancelRequested = true;
}

/** 供批次塗黑等獨立流程（不經過 runBatch 的共用迴圈）查詢／重置同一個取消旗標。 */
export function isBatchCancelRequested(): boolean {
  return batchCancelRequested;
}

export function resetBatchCancel() {
  batchCancelRequested = false;
}

export interface BatchRedactionFileScan {
  path: string;
  name: string;
  matches: RedactionMatch[];
  /** 這個檔案裡沒有文字層、尚未檢查的頁面（掃描檔）。 */
  scannedPages: number[];
  /** 文件總頁數，供判斷是「全部頁面」還是「部分頁面」是掃描檔。 */
  pageCount: number;
  /** 有文字層、已掃描過，但頁面上還有圖片（圖片內文字沒有被檢查）的頁面。 */
  imagePages: number[];
  /** 需要密碼或無法開啟時，看得懂的中文錯誤訊息；null 代表成功掃描。 */
  error: string | null;
  /** 勾選 OCR 後，實際用 OCR 辨識完成的頁面（含掃描頁與有圖片的頁）；沒做 OCR 或沒辨識到的頁面不在其中。 */
  ocrDonePages?: number[];
  /** 勾選 OCR 後，辨識過程失敗的原因（例如辨識引擎載入失敗）；null 代表沒有失敗。 */
  ocrError?: string | null;
}

/** 掃描頁（沒有文字層）裡，還沒有被檢查過的頁面：沒勾 OCR、OCR 失敗或被取消的頁面都算在內。 */
export function uncheckedScannedPages(f: Pick<BatchRedactionFileScan, "scannedPages" | "ocrDonePages">): number[] {
  const done = new Set(f.ocrDonePages ?? []);
  return f.scannedPages.filter((p) => !done.has(p));
}

/** 有文字層、但頁面上還有圖片的頁面裡，圖片內文字還沒有被 OCR 檢查過的頁面。 */
export function uncheckedImagePages(f: Pick<BatchRedactionFileScan, "imagePages" | "ocrDonePages">): number[] {
  const done = new Set(f.ocrDonePages ?? []);
  return f.imagePages.filter((p) => !done.has(p));
}

/**
 * 看不懂的技術性錯誤（例如作業系統找不到檔案的英文訊息）轉成使用者看得懂的中文說明。
 * engine.open() 本身遇到壞檔（mupdf 剖析失敗，例如缺頁表、xref 損毀）時已經會丟出固定的
 * 中文訊息（見 pdfEngine.ts 的 open()），這裡直接沿用；只有不認得的訊息才用通用的中文說明
 * 包住，絕不會把英文技術訊息原樣顯示給使用者看。
 */
export function friendlyOpenError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/password|需要密碼/i.test(message)) return "需要密碼，已略過";
  if (/^[\x00-\x7f]*$/.test(message)) return "檔案損壞或無法開啟，已略過";
  return `${message}，已略過`;
}

/**
 * 批次塗黑的掃描階段：逐一開啟每個檔案，列出命中清單與尚未檢查（沒有文字層）的頁面，不做任何修改。
 * 可透過 onProgress 回報進度，並可呼叫 cancelBatch() 中止（已完成的部分仍會回傳）。
 */
export async function scanBatchRedactionFiles(
  files: string[],
  rules: RedactionRuleDef[],
  onProgress?: (done: number, total: number, current: string) => void,
): Promise<BatchRedactionFileScan[]> {
  const results: BatchRedactionFileScan[] = [];
  for (const [index, path] of files.entries()) {
    if (batchCancelRequested) break;
    const name = baseName(path);
    onProgress?.(index, files.length, name);
    try {
      const file = await api().readFile(path);
      const opened = await engine.open(file.data);
      if (opened.needsPassword) {
        results.push({ path, name, matches: [], scannedPages: [], pageCount: 0, imagePages: [], error: "需要密碼，已略過" });
        await engine.close(opened.id).catch(() => {});
        continue;
      }
      const { matches, scannedPages, pageCount, imagePages } = await engine.findRedactionMatches(opened.id, rules);
      results.push({ path, name, matches, scannedPages, pageCount, imagePages, error: null });
      await engine.close(opened.id).catch(() => {});
    } catch (error) {
      results.push({ path, name, matches: [], scannedPages: [], pageCount: 0, imagePages: [], error: friendlyOpenError(error) });
    }
  }
  onProgress?.(files.length, files.length, "");
  return results;
}

/**
 * 針對頁面上的圖片（不論大小）先用 OCR 辨識出文字，再依規則掃描；回傳的命中以圖片中該行文字的
 * 外框為範圍（比整張圖片的外框更精準），套用時可直接黑掉那一行文字所在的位置。
 */
export async function scanImageTextForRedaction(engineId: number, pages: number[], rules: RedactionRuleDef[]): Promise<RedactionMatch[]> {
  const matches: RedactionMatch[] = [];
  for (const page of pages) {
    if (batchCancelRequested) break;
    const rects = await engine.imageRectsOnPage(engineId, page);
    for (const rect of rects as Rect[]) {
      if (batchCancelRequested) break;
      const lines = await recognizeRegion(engineId, page, rect);
      for (const line of lines) {
        for (const m of scanText(line.text, rules)) {
          matches.push({
            id: `img-${page}-${rect.join(",")}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "image",
            page, text: m.text, context: `圖片 OCR 辨識：${line.text}`, rect: line.bbox, refId: null, bookmarkPath: null, metadataField: null,
          });
        }
      }
    }
  }
  return matches;
}

export interface WholePageScanResult {
  matches: RedactionMatch[];
  /** 整頁 OCR 完整辨識完成的頁面（索引從 0 開始） */
  donePages: number[];
  /** 辨識失敗的頁面與原因（沒有完成的頁面不會出現在 donePages） */
  failedPages: Array<{ page: number; reason: string }>;
}

/**
 * 掃描頁（整頁都是圖片、沒有文字層）：用 OCR 辨識整頁文字，再依規則比對。命中以辨識到的那一行文字的
 * 外框為範圍（和圖片 OCR 一樣是 source: "image"），套用時會把圖片上那一塊像素永久塗黑。
 * 單一頁面辨識失敗只記錄原因並繼續下一頁；使用者取消時立刻停止，已完成的頁面仍會回傳。
 */
export async function scanWholePagesForRedaction(
  engineId: number,
  pages: number[],
  rules: RedactionRuleDef[],
  onPage?: (page: number, index: number, total: number) => void,
): Promise<WholePageScanResult> {
  const matches: RedactionMatch[] = [];
  const donePages: number[] = [];
  const failedPages: Array<{ page: number; reason: string }> = [];
  for (const [index, page] of pages.entries()) {
    if (batchCancelRequested) break;
    onPage?.(page, index, pages.length);
    try {
      const rect = await engine.pageRect(engineId, page);
      const lines = await recognizeRegion(engineId, page, rect);
      // 辨識到一半被取消的頁面不算完成（結果可能不完整）
      if (batchCancelRequested) break;
      for (const line of lines) {
        for (const m of scanText(line.text, rules)) {
          matches.push({
            id: `scan-${page}-${line.bbox.join(",")}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "image",
            page, text: m.text, context: `掃描頁 OCR 辨識：${line.text}`, rect: line.bbox, refId: null, bookmarkPath: null, metadataField: null,
          });
        }
      }
      donePages.push(page);
    } catch (error) {
      failedPages.push({ page, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { matches, donePages, failedPages };
}

/**
 * 對多個檔案批次執行同一項操作，輸出到指定資料夾下的子資料夾（不覆蓋原始檔案）。
 * 受密碼保護而無法開啟的檔案會被略過並列在結果中。
 */
export async function runBatch(files: string[], outputRoot: string, op: BatchOp): Promise<void> {
  if (!files.length) return;
  batchCancelRequested = false;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "").replace(/(\d{8})(\d{4})/, "$1-$2");
  const outDir = await guard("無法建立輸出資料夾", () => api().ensureFolder(outputRoot, `${BATCH_OP_TITLES[op.kind]} ${stamp}`));
  if (!outDir) return;

  // 合併成一份／合併成冊：所有檔案併成單一輸出，與其餘「逐一處理、各自輸出」的批次操作結構不同，獨立處理。
  // 受密碼保護的檔案在批次情境下直接略過（與其餘批次操作一致），不像單一文件的合併對話框會互動式詢問密碼。
  if (op.kind === "merge-files" || op.kind === "merge-book-files") {
    const items: Array<{ data: Uint8Array; password: string | null; title: string }> = [];
    const problems: string[] = [];
    let cancelled = false;
    setState({ progress: { title: "正在讀取檔案…", done: 0, total: files.length } });
    try {
      for (const [index, path] of files.entries()) {
        if (batchCancelRequested) {
          cancelled = true;
          problems.push(`已取消，剩餘 ${files.length - index} 個檔案未讀取，不會輸出任何檔案`);
          break;
        }
        const name = baseName(path);
        setState({ progress: { title: `正在讀取：${name}（${index + 1}/${files.length}）`, done: index, total: files.length } });
        try {
          const file = await api().readFile(path);
          const probe = await engine.open(file.data);
          if (probe.needsPassword) {
            problems.push(`${name}：需要密碼，已略過`);
          } else {
            items.push({ data: file.data, password: null, title: name.replace(/\.pdf$/i, "") });
          }
          await engine.close(probe.id).catch(() => {});
        } catch (error) {
          problems.push(`${name}：${friendlyOpenError(error)}`);
        }
      }
    } finally {
      setState({ progress: null });
    }
    // 取消時絕不輸出不完整的檔案：取消後直接結束，不進行合併、不寫出任何東西
    if (cancelled) {
      await alertDialog("批次處理結果", ["已取消，沒有輸出任何檔案。", "", ...problems].join("\n"));
      return;
    }
    if (!items.length) {
      await alertDialog("批次處理結果", ["沒有可合併的檔案。", "", ...problems].join("\n"));
      return;
    }
    setState({ progress: { title: "正在合併…", done: items.length, total: items.length } });
    let resultMessage: string;
    try {
      const id = op.kind === "merge-files"
        ? await engine.merge(items.map((i) => i.data), items.map((i) => i.password))
        : await engine.mergeIntoBook(items, op.options);
      const data = await engine.save(id, {});
      await engine.close(id).catch(() => {});
      const name = op.outputName.trim().replace(/\.pdf$/i, "") || "合併文件";
      const written = await api().writeFiles(outDir, [{ name: `${name}.pdf`, data }]);
      const lines = [`已合併 ${items.length} 個檔案，存成「${baseName(written[0] ?? name)}」。`];
      if (problems.length) lines.push("", ...problems);
      resultMessage = lines.join("\n");
    } catch (error) {
      resultMessage = `合併失敗：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      setState({ progress: null });
    }
    await alertDialog("批次處理結果", resultMessage);
    return;
  }

  // 跨檔案連續編號：先開啟每個檔案一次取得頁數算出總頁數，再於正式處理時依序往後接續頁碼
  let runningStart = op.kind === "page-numbers" ? op.options.startAt : 0;
  let continuousTotal: number | undefined;
  if (op.kind === "page-numbers" && op.continuous) {
    let sum = 0;
    for (const path of files) {
      try {
        const file = await api().readFile(path);
        const opened = await engine.open(file.data);
        if (!opened.needsPassword) sum += (await engine.info(opened.id)).pageCount;
        await engine.close(opened.id).catch(() => {});
      } catch {
        // 無法開啟的檔案不計入總頁數；正式處理階段會再次嘗試並列入結果報告
      }
    }
    continuousTotal = sum + runningStart - 1;
  }

  let ok = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  const problems: string[] = [];
  setState({ progress: { title: "批次處理中…", done: 0, total: files.length } });
  try {
    for (const [index, path] of files.entries()) {
      if (batchCancelRequested) {
        cancelled = files.length - index;
        problems.push(`已取消，剩餘 ${cancelled} 個檔案未處理`);
        break;
      }
      const name = baseName(path);
      const fileStem = name.replace(/\.pdf$/i, "");
      setState({ progress: { title: `處理中：${name}（${index + 1}/${files.length}）`, done: index, total: files.length } });
      let engineId: number | null = null;
      try {
        const file = await api().readFile(path);
        const opened = await engine.open(file.data);
        engineId = opened.id;
        if (opened.needsPassword) {
          skipped++;
          problems.push(`${name}：需要密碼，已略過`);
          continue;
        }
        const pageCount = (await engine.info(engineId)).pageCount;
        const pages = Array.from({ length: pageCount }, (_, i) => i);
        if (op.kind === "images") {
          const digits = String(pageCount).length;
          const ext = op.format === "jpeg" ? "jpg" : "png";
          const images = [];
          for (const page of pages) {
            const data = await engine.exportPageImage(engineId, page, op.dpi, op.format, 90);
            images.push({ name: `${fileStem}-${String(page + 1).padStart(digits, "0")}.${ext}`, data });
          }
          await api().writeFiles(outDir, images);
        } else if (op.kind === "split-bookmark") {
          const parts = await engine.splitByBookmarks(engineId);
          const digits = String(parts.length).length;
          await api().writeFiles(outDir, parts.map((data, i) => ({ name: `${fileStem}-${String(i + 1).padStart(digits, "0")}.pdf`, data })));
        } else if (op.kind === "table-extract") {
          const perPageLines = [];
          for (const page of pages) perPageLines.push((await engine.extractTableLines(engineId, page, null)).lines);
          const boundaries = detectColumnBoundaries(perPageLines.flat(), null);
          const textGrids = perPageLines.map((lines) => buildGrid(lines, boundaries));
          const confidenceGrids = perPageLines.map((lines) => buildConfidenceGrid(lines, boundaries));
          const grid = concatGrids(textGrids, true);
          const confidence = concatParallel(confidenceGrids, textGrids, true);
          const classified = classifyGrid(grid, confidence);
          await api().writeFiles(outDir, [{ name: `${fileStem}.csv`, data: buildCsv(classified) }]);
          await api().writeTableXlsx(outDir, `${fileStem}.xlsx`, classified);
        } else {
          let data: Uint8Array;
          if (op.kind === "remove-security") {
            data = await engine.removeSecurity(engineId);
          } else if (op.kind === "compress") {
            data = await engine.compress(engineId, op.level, {});
          } else if (op.kind === "ocr") {
            await ocrPages(engineId, pages, op.language, true);
            data = await engine.save(engineId, {});
          } else if (op.kind === "redact") {
            // 依規則批次塗黑改由 runBatchRedact 處理（需要先讓使用者確認命中清單），不會走到這裡
            throw new Error("依規則批次塗黑請使用 runBatchRedact");
          } else if (op.kind === "stamp") {
            const [stampW, stampH] = await engine.imageSize(op.data);
            const margin = 36;
            for (const page of pages) {
              const pageInfo = (await engine.info(engineId)).pages[page];
              const width = Math.min(160, pageInfo.width * 0.3);
              const height = (width * stampH) / Math.max(1, stampW);
              const rect: Rect = [pageInfo.width - margin - width, pageInfo.height - margin - height, pageInfo.width - margin, pageInfo.height - margin];
              await engine.addStamp(engineId, [page], rect, op.data, op.opacity, op.angle);
            }
            data = await engine.save(engineId, {});
          } else {
            if (op.kind === "watermark") {
              await engine.addWatermark(engineId, pages, op.options);
            } else {
              const options = op.continuous
                ? { ...op.options, startAt: runningStart, totalOverride: continuousTotal, filename: fileStem }
                : { ...op.options, filename: fileStem };
              await engine.addPageNumbers(engineId, pages, options);
              if (op.continuous) runningStart += pageCount;
            }
            data = await engine.save(engineId, {});
          }
          await api().writeFiles(outDir, [{ name: `${fileStem}.pdf`, data }]);
        }
        ok++;
      } catch (error) {
        failed++;
        problems.push(`${name}：${friendlyOpenError(error)}`);
      } finally {
        if (engineId !== null) await engine.close(engineId).catch(() => {});
      }
    }
  } finally {
    setState({ progress: null });
  }

  const lines = [`完成 ${ok} 個檔案，已存到「${baseName(outDir)}」資料夾。`];
  if (skipped) lines.push(`略過 ${skipped} 個（需要密碼）`);
  if (failed) lines.push(`失敗 ${failed} 個`);
  if (cancelled) lines.push(`已取消，${cancelled} 個檔案未處理`);
  if (problems.length) lines.push("", ...problems.slice(0, 12));
  if (problems.length > 12) lines.push(`…等共 ${problems.length} 項`);
  await alertDialog("批次處理結果", lines.join("\n"));
}

/** 移除密碼與權限限制，另存沒有加密的版本（文件必須已能開啟）。 */
export async function removeSecurityDocument() {
  const tab = activeTab();
  if (!tab) return;
  const path = await api().saveDialog("移除密碼與限制", `${stem(tab)}-無密碼.pdf`);
  if (!path) return;
  await guard("無法移除密碼", async () => {
    const data = await engine.removeSecurity(tab.engineId);
    await api().writeFile(path, data);
    await alertDialog("已移除密碼與限制", `已另存沒有密碼、沒有權限限制的版本至「${baseName(path)}」。`);
  });
}

// MARK: - 數位簽章

/**
 * 用使用者的 .pfx／.p12 憑證在指定位置加上真正的 PKCS#7／CMS 數位簽章，另存成新檔（不覆蓋原檔，
 * 也不會動到目前開啟中分頁的內容）。密碼只在這次呼叫中使用，呼叫完成後不會被保留。
 */
export async function signDocumentAction(tab: DocTab, pageIndex: number, rect: Rect, pfxBytes: Uint8Array, password: string, signerLabel?: string): Promise<boolean> {
  // 選擇存檔位置也放進錯誤處理裡：任何一步出錯都會說明原因，而不是讓錯誤往外丟、對話框無聲消失。
  const ok = await guard("簽署失敗", async () => {
    const path = await api().saveDialog("數位簽章", `${stem(tab)}-已簽署.pdf`);
    if (!path) return false;
    const data = await engine.signDocument(tab.engineId, pageIndex, rect, pfxBytes, password, signerLabel);
    await api().writeFile(path, data);
    await alertDialog("已完成數位簽章", `已另存已簽署的版本至「${baseName(path)}」。`);
    return true;
  });
  return ok ?? false;
}

// MARK: - 頁面

/** 頁面操作的對象：縮圖列有選取就用選取的頁面，否則用目前頁面。 */
export function targetPages(tab: DocTab | null = activeTab()): number[] {
  if (!tab) return [];
  return tab.selectedPages.length ? [...tab.selectedPages].sort((a, b) => a - b) : [tab.currentPage];
}

export const rotatePages = (pages: number[], degrees: number) =>
  mutate("無法旋轉頁面", (tab) => engine.rotatePages(tab.engineId, pages, degrees));

export async function deletePages(pages: number[]) {
  const tab = activeTab();
  if (!tab) return;
  if (pages.length >= tab.info.pageCount) {
    await alertDialog("無法刪除", "文件至少需要保留一頁。");
    return;
  }
  await mutate("無法刪除頁面", (t) => engine.deletePages(t.engineId, pages));
  updateTab(tab.key, { selectedPages: [] });
}

export async function insertBlank(after: number) {
  await mutate("無法插入頁面", (tab) => engine.insertBlankPage(tab.engineId, after + 1));
  goToPage(after + 1);
}

export async function insertFromFile(after: number) {
  const files = await api().openFiles("pdf", true, "選擇要插入的 PDF");
  let at = after + 1;
  for (const file of files) {
    // 受密碼保護的檔案先要求輸入密碼；取消則略過該檔
    const probe = await guard(`無法開啟「${file.name}」`, () => engine.open(file.data));
    if (!probe) continue;
    let password: string | null = null;
    if (probe.needsPassword) password = await unlockLoop(probe.id, file.name);
    await engine.close(probe.id);
    if (probe.needsPassword && password === null) continue;
    await mutate(`無法插入「${file.name}」`, async (tab) => {
      at += await engine.insertDocument(tab.engineId, at, file.data, password);
    });
  }
}

export const duplicatePages = (pages: number[]) => mutate("無法複製頁面", (tab) => engine.duplicatePages(tab.engineId, pages));

export async function movePages(pages: number[], destination: number) {
  await mutate("無法搬移頁面", (tab) => engine.movePages(tab.engineId, pages, destination));
  const tab = activeTab();
  if (tab) updateTab(tab.key, { selectedPages: [] });
}

// MARK: - 導覽與檢視

export function goToPage(page: number, y?: number) {
  const tab = activeTab();
  if (!tab) return;
  const target = Math.max(0, Math.min(page, tab.info.pageCount - 1));
  updateTab(tab.key, { currentPage: target, scrollRequest: { page: target, y, nonce: Date.now() + Math.random() } });
}

export async function promptGoToPage() {
  const tab = activeTab();
  if (!tab) return;
  const text = await prompt({ title: "前往頁面", message: `輸入頁碼（1–${tab.info.pageCount}）：`, initial: String(tab.currentPage + 1) });
  const n = Number(text);
  if (text && Number.isInteger(n) && n >= 1 && n <= tab.info.pageCount) goToPage(n - 1);
}

export function setZoom(zoom: number, fit: FitMode = null) {
  const tab = activeTab();
  if (tab) updateTab(tab.key, { zoom: Math.max(0.1, Math.min(zoom, 8)), fit });
}

export function zoomStep(direction: 1 | -1) {
  const tab = activeTab();
  if (!tab) return;
  const next = direction > 0 ? ZOOM_STEPS.find((z) => z > tab.zoom + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < tab.zoom - 0.001);
  setZoom(next ?? tab.zoom);
}

export function setLayout(layout: Layout) {
  const tab = activeTab();
  if (tab) updateTab(tab.key, { layout });
}

export function selectTool(tool: Tool) {
  setState((s) => ({
    tool,
    color: TOOL_DEFAULT_COLORS[tool] ?? s.color,
    pendingImage: tool === s.tool ? s.pendingImage : null,
    pendingStamp: tool === s.tool ? s.pendingStamp : null,
  }));
  const tab = activeTab();
  if (tab) updateTab(tab.key, { textSelection: null });
}

// MARK: - 搜尋

export async function search(query: string) {
  const tab = activeTab();
  if (!tab) return;
  updateTab(tab.key, { searchQuery: query });
  const hits = query.trim() ? await engine.search(tab.engineId, query) : [];
  updateTab(tab.key, { searchHits: hits, searchIndex: 0 });
  if (hits[0]) goToPage(hits[0].page, hits[0].quads[0][1]);
  else if (query.trim()) toast("找不到符合的文字");
}

export function nextHit(step: 1 | -1) {
  const tab = activeTab();
  if (!tab?.searchHits.length) return;
  const index = (tab.searchIndex + step + tab.searchHits.length) % tab.searchHits.length;
  updateTab(tab.key, { searchIndex: index });
  const hit = tab.searchHits[index];
  goToPage(hit.page, hit.quads[0][1]);
}

// MARK: - 書籤、註解

export async function addBookmark() {
  const tab = activeTab();
  if (!tab) return;
  const title = await prompt({ title: "新增書籤", message: "書籤名稱：", initial: `第 ${tab.currentPage + 1} 頁` });
  if (title) await mutate("無法新增書籤", (t) => engine.addBookmark(t.engineId, title, t.currentPage));
}

export async function deleteSelectedAnnotation() {
  const tab = activeTab();
  if (!tab?.selectedAnnot) return;
  const { page, id } = tab.selectedAnnot;
  updateTab(tab.key, { selectedAnnot: null });
  await mutate("無法刪除註解", (t) => engine.deleteAnnotation(t.engineId, page, id));
}

export async function applyRedactions() {
  const tab = activeTab();
  if (!tab) return;
  const count = await engine.redactionCount(tab.engineId);
  if (!count) {
    await alertDialog("沒有待套用的遮蓋", "請先使用「塗黑遮蓋」工具框選要移除的區域。");
    return;
  }
  const ok = await confirmDialog(
    `套用 ${count} 個遮蓋？`,
    "遮蓋區域內的文字、圖片與線條會被永久移除並以黑色方塊取代，與遮蓋區域重疊的註解也會刪除。存檔後就無法再復原。",
    "套用遮蓋",
    true,
  );
  if (ok) await mutate("無法套用遮蓋", (t) => engine.applyRedactions(t.engineId));
}

export async function flatten() {
  const ok = await confirmDialog("平面化所有註解與表單？", "註解與表單欄位會固定到頁面內容中，之後無法再個別編輯（可用「復原」取消）。", "平面化");
  if (ok) await mutate("平面化失敗", (tab) => engine.flatten(tab.engineId));
}

export async function removeStamps() {
  const tab = activeTab();
  if (!tab) return;
  const count = await guard("移除失敗", () => engine.removeStamps(tab.engineId));
  if (count) {
    await refresh(tab.key);
    toast(`已移除 ${count} 個浮水印／頁碼`);
  } else if (count === 0) {
    await alertDialog("沒有可移除的項目", "只能移除以本程式加入的浮水印與頁碼。");
  }
}

/** 擷取頁面中的圖片並存到選擇的資料夾。 */
export async function extractEmbeddedImages() {
  const tab = activeTab();
  if (!tab) return;
  const images = await guard("擷取圖片失敗", () => engine.extractImages(tab.engineId));
  if (!images) return;
  if (!images.length) {
    await alertDialog("沒有可擷取的圖片", "這份文件的頁面中找不到內嵌圖片。");
    return;
  }
  const folder = await api().chooseFolder("選擇要存放圖片的資料夾");
  if (!folder) return;
  await guard("儲存圖片失敗", async () => {
    const digits = String(images.length).length;
    const files = images.map((img, i) => ({ name: `${stem(tab)}-圖片${String(i + 1).padStart(digits, "0")}.${img.format === "jpeg" ? "jpg" : "png"}`, data: img.data }));
    const written = await api().writeFiles(folder, files);
    toast(`已擷取 ${written.length} 張圖片`);
  });
}

/** 偵測並移除空白頁。 */
export async function removeBlankPages() {
  const tab = activeTab();
  if (!tab) return;
  const removed = await guard("移除空白頁失敗", () => engine.removeBlankPages(tab.engineId));
  if (removed === undefined) return;
  if (removed > 0) {
    await refresh(tab.key);
    toast(`已移除 ${removed} 個空白頁`);
  } else {
    await alertDialog("沒有空白頁", "找不到可移除的空白頁（含註解或表單欄位的頁面不算空白）。");
  }
}

// MARK: - 選單指令

type Handler = () => unknown;

export function registerCommands(extra: Record<string, Handler>) {
  Object.assign(commandHandlers, extra);
}

const needsDoc = (fn: (tab: DocTab) => unknown): Handler => () => {
  const tab = activeTab();
  if (tab) return fn(tab);
};

const commandHandlers: Record<string, Handler> = {
  new: newBlank,
  open: openDialog,
  "clear-recent": async () => {
    await api().recent.clear();
    await refreshRecent();
  },
  "from-images": fromImagesDialog,
  merge: mergeDialog,
  save: () => save(),
  "save-as": () => saveAs(),
  "export-text": exportText,
  "export-word": exportWord,
  "export-compressed": exportCompressed,
  print: printDocument,
  "close-tab": needsDoc((tab) => closeTab(tab.key)),
  undo,
  redo,
  "delete-annotation": deleteSelectedAnnotation,
  find: () => setState({ sidebar: true, sidebarTab: "search" }),
  "find-next": () => nextHit(1),
  "find-prev": () => nextHit(-1),
  "toggle-sidebar": () => setState((s) => ({ sidebar: !s.sidebar })),
  "zoom-in": () => zoomStep(1),
  "zoom-out": () => zoomStep(-1),
  "zoom-actual": () => setZoom(1),
  "fit-width": needsDoc((tab) => updateTab(tab.key, { fit: "width" })),
  "fit-page": needsDoc((tab) => updateTab(tab.key, { fit: "page" })),
  "layout-continuous": () => setLayout("continuous"),
  "layout-two": () => setLayout("twoUp"),
  "first-page": () => goToPage(0),
  "prev-page": needsDoc((tab) => goToPage(tab.currentPage - (tab.layout === "twoUp" ? 2 : 1))),
  "next-page": needsDoc((tab) => goToPage(tab.currentPage + (tab.layout === "twoUp" ? 2 : 1))),
  "last-page": needsDoc((tab) => goToPage(tab.info.pageCount - 1)),
  "goto-page": promptGoToPage,
  "rotate-right": needsDoc((tab) => rotatePages(targetPages(tab), 90)),
  "rotate-left": needsDoc((tab) => rotatePages(targetPages(tab), -90)),
  "insert-blank": needsDoc((tab) => insertBlank(Math.max(...targetPages(tab)))),
  "insert-file": needsDoc((tab) => insertFromFile(Math.max(...targetPages(tab)))),
  "duplicate-pages": needsDoc((tab) => duplicatePages(targetPages(tab))),
  "delete-pages": needsDoc((tab) => deletePages(targetPages(tab))),
  "extract-pages": needsDoc((tab) => extractPages(targetPages(tab))),
  "add-bookmark": addBookmark,
  "remove-stamps": removeStamps,
  "apply-redactions": applyRedactions,
  flatten: needsDoc(() => flatten()),
  "extract-images-embedded": needsDoc(() => extractEmbeddedImages()),
  "remove-blank-pages": needsDoc(() => removeBlankPages()),
};

export async function runCommand(command: string) {
  if (hasOpenModal()) {
    // 對話框（例如影像編輯）開啟時，把選單指令交給對話框處理
    window.dispatchEvent(new CustomEvent("app-command", { detail: command }));
    return;
  }
  if (command.startsWith("tool:")) {
    selectTool(command.slice(5) as Tool);
    return;
  }
  const handler = commandHandlers[command];
  if (handler) await handler();
}

export { indicesFromRanges };
