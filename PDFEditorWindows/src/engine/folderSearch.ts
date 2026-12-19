/**
 * 資料夾全文搜尋的純邏輯（不依賴 mupdf／Electron，方便單元測試）。
 * 索引內容本身（每個檔案每一頁的文字）由呼叫端（使用 PDF 引擎）準備好後傳入；
 * 這裡只負責：判斷檔案是否需要（全部或部分）重新索引、移除已不存在的檔案、
 * 以及關鍵字搜尋與摘要。
 */
import { normalizeDiffChar } from "./textDiff";

export interface IndexedPage {
  page: number;
  text: string;
  /** 這一頁的文字是哪裡來的：原本就有文字層，或是索引時額外跑過 OCR */
  source: "text" | "ocr";
}

export interface IndexedFile {
  mtimeMs: number;
  size: number;
  pages: IndexedPage[];
  /** 沒有文字層、尚未納入索引的頁碼（掃描檔；勾選「先做 OCR」且之後重新索引時，只會針對這些頁面補做 OCR） */
  scannedPages: number[];
}

export interface FolderIndex {
  root: string;
  updatedAt: number;
  files: Record<string, IndexedFile>;
}

export interface FileStat {
  path: string;
  mtimeMs: number;
  size: number;
}

export function createEmptyIndex(root: string): FolderIndex {
  return { root, updatedAt: Date.now(), files: {} };
}

export interface ReindexPlan {
  /** 檔案是新的或內容（大小／修改時間）已改變，整份重新索引 */
  full: boolean;
  /** 不需要重新讀取整份檔案，但要針對這些頁碼補做 OCR 並納入索引（檔案本身沒變、只是這次有勾選 OCR） */
  ocrPages: number[];
}

/** 判斷一個檔案要整份重新索引、只需要補某幾頁的 OCR，還是完全不用處理。 */
export function planReindex(existing: IndexedFile | undefined, stat: FileStat, useOcr: boolean): ReindexPlan {
  if (!existing || existing.mtimeMs !== stat.mtimeMs || existing.size !== stat.size) {
    return { full: true, ocrPages: [] };
  }
  if (useOcr && existing.scannedPages.length > 0) {
    return { full: false, ocrPages: [...existing.scannedPages] };
  }
  return { full: false, ocrPages: [] };
}

/**
 * 把已經不存在（被刪除或搬移）的檔案從索引中移除；但讀取失敗的子資料夾（例如已中斷連線的
 * 網路磁碟機）底下的舊索引內容會保留，不會因為這次掃描不到就被誤刪。
 */
export function pruneRemovedFiles(index: FolderIndex, currentPaths: Iterable<string>, unreadableDirs: Iterable<string> = []): FolderIndex {
  const keep = new Set(currentPaths);
  const unreadable = [...unreadableDirs];
  const underUnreadableDir = (path: string) =>
    unreadable.some((dir) => path === dir || path.startsWith(`${dir}/`) || path.startsWith(`${dir}\\`));
  const files: Record<string, IndexedFile> = {};
  for (const [path, file] of Object.entries(index.files)) {
    if (keep.has(path) || underUnreadableDir(path)) files[path] = file;
  }
  return { ...index, files };
}

export interface ScannedSummary {
  fileCount: number;
  pageCount: number;
  files: string[];
}

/** 統計索引中還有哪些檔案、幾頁是掃描檔（沒有文字層、尚未納入索引），供畫面上的提示使用。 */
export function summarizeScannedPages(index: FolderIndex): ScannedSummary {
  const entries = Object.entries(index.files).filter(([, f]) => f.scannedPages.length > 0);
  return {
    fileCount: entries.length,
    pageCount: entries.reduce((sum, [, f]) => sum + f.scannedPages.length, 0),
    files: entries.map(([path]) => path),
  };
}

export interface FolderSearchHit {
  path: string;
  page: number;
  /** 命中處的前後文（已去除多餘空白） */
  context: string;
}

/** 多關鍵字（以空白分隔）需同時出現在同一頁才算命中，比對時不分大小寫，並忽略全形／半形差異。 */
function parseKeywords(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((k) => [...k].map(normalizeDiffChar).join("").toLowerCase());
}

/**
 * 把文字轉成「去除所有空白（含中文字之間換行造成的斷行）、全形轉半形、小寫」的版本，
 * 同時保留每個字元對應回原始文字的索引，搜尋到之後才能從原始文字取出正確的前後文。
 */
function flattenForSearch(text: string): { flat: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  [...text].forEach((ch, i) => {
    const n = normalizeDiffChar(ch);
    if (/\s/.test(n)) return;
    chars.push(n.toLowerCase());
    map.push(i);
  });
  return { flat: chars.join(""), map };
}

function buildContext(text: string, flat: string, map: number[], keyword: string, radius = 24): string {
  const idx = flat.indexOf(keyword);
  if (idx < 0) return text.replace(/\s+/g, " ").trim().slice(0, radius * 2);
  const startOriginal = map[idx];
  const endOriginal = map[idx + keyword.length - 1] + 1;
  const start = Math.max(0, startOriginal - radius);
  const end = Math.min(text.length, endOriginal + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/**
 * 在整個資料夾索引中搜尋：多個關鍵字必須同時出現在同一頁才算命中（忽略中文字之間換行造成
 * 的斷行、空白，以及全形／半形數字英文字母的差異）。結果依檔名、頁碼排序。
 */
export function searchFolderIndex(index: FolderIndex, query: string): FolderSearchHit[] {
  const keywords = parseKeywords(query);
  if (!keywords.length) return [];
  const hits: FolderSearchHit[] = [];
  for (const [path, file] of Object.entries(index.files)) {
    for (const p of file.pages) {
      const { flat, map } = flattenForSearch(p.text);
      if (!keywords.every((k) => flat.includes(k))) continue;
      hits.push({ path, page: p.page, context: buildContext(p.text, flat, map, keywords[0]) });
    }
  }
  return hits.sort((a, b) => a.path.localeCompare(b.path, "zh-Hant") || a.page - b.page);
}
