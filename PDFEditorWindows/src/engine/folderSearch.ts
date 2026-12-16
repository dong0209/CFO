/**
 * 資料夾全文搜尋的純邏輯（不依賴 mupdf／Electron，方便單元測試）。
 * 索引內容本身（每個檔案每一頁的文字）由呼叫端（使用 PDF 引擎）準備好後傳入；
 * 這裡只負責：判斷檔案是否需要重新索引、移除已不存在的檔案、以及關鍵字搜尋與摘要。
 */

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

/** 檔案是新的、被修改過，還是已經索引過不需要重新處理。 */
export function needsReindex(existing: IndexedFile | undefined, stat: FileStat): boolean {
  if (!existing) return true;
  return existing.mtimeMs !== stat.mtimeMs || existing.size !== stat.size;
}

/** 把已經不存在（被刪除或搬移）的檔案從索引中移除。 */
export function pruneRemovedFiles(index: FolderIndex, currentPaths: Iterable<string>): FolderIndex {
  const keep = new Set(currentPaths);
  const files: Record<string, IndexedFile> = {};
  for (const [path, file] of Object.entries(index.files)) {
    if (keep.has(path)) files[path] = file;
  }
  return { ...index, files };
}

export function createEmptyIndex(root: string): FolderIndex {
  return { root, updatedAt: Date.now(), files: {} };
}

export interface FolderSearchHit {
  path: string;
  page: number;
  /** 命中處的前後文（已去除多餘空白） */
  context: string;
}

/** 多關鍵字（以空白分隔）需同時出現在同一頁才算命中，比對時不分大小寫。 */
function parseKeywords(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function buildContext(text: string, keyword: string, radius = 24): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(keyword);
  if (idx < 0) return text.slice(0, radius * 2).replace(/\s+/g, " ").trim();
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + keyword.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/** 在整個資料夾索引中搜尋：多個關鍵字必須同時出現在同一頁才算命中。結果依檔名、頁碼排序。 */
export function searchFolderIndex(index: FolderIndex, query: string): FolderSearchHit[] {
  const keywords = parseKeywords(query);
  if (!keywords.length) return [];
  const hits: FolderSearchHit[] = [];
  for (const [path, file] of Object.entries(index.files)) {
    for (const p of file.pages) {
      const lower = p.text.toLowerCase();
      if (!keywords.every((k) => lower.includes(k))) continue;
      hits.push({ path, page: p.page, context: buildContext(p.text, keywords[0]) });
    }
  }
  return hits.sort((a, b) => a.path.localeCompare(b.path, "zh-Hant") || a.page - b.page);
}
