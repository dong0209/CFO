import { createEmptyIndex, type FolderIndex, type FolderSearchHit, type IndexedPage, needsReindex, pruneRemovedFiles, searchFolderIndex } from "../engine/folderSearch";
import { api } from "../lib/api";
import { engine } from "../lib/engine";
import { type OcrLanguage, ocrPages } from "../lib/ocr";

export interface IndexBuildResult {
  index: FolderIndex;
  /** 無法讀取的子資料夾（例如已中斷連線的網路磁碟機） */
  scanErrors: string[];
  /** 受密碼保護而略過的檔案 */
  skippedPasswordFiles: string[];
  /** 新索引或重新索引的檔案數 */
  updatedCount: number;
}

/**
 * 為資料夾（含子資料夾）建立或更新全文搜尋索引：只重新處理新增或修改過的檔案，
 * 其餘沿用既有索引內容；索引存放於使用者資料夾，不會修改來源 PDF（唯讀）。
 * useOcr 為 true 時，沒有文字層的頁面（掃描檔）會先跑過 OCR 再納入索引。
 */
export async function buildFolderIndex(
  root: string,
  useOcr: boolean,
  ocrLanguage: OcrLanguage,
  onProgress?: (done: number, total: number, current: string) => void,
): Promise<IndexBuildResult> {
  const { files: stats, errors: scanErrors } = await api().listPdfsRecursive(root);
  const previous = (await api().searchIndex.get(root)) ?? createEmptyIndex(root);
  const index = pruneRemovedFiles(previous, stats.map((s) => s.path));
  const skippedPasswordFiles: string[] = [];
  let updatedCount = 0;
  const total = stats.length;

  for (const [i, stat] of stats.entries()) {
    onProgress?.(i, total, stat.path);
    if (!needsReindex(index.files[stat.path], stat)) continue;
    updatedCount++;
    let id: number | null = null;
    try {
      const loaded = await api().readFile(stat.path);
      const opened = await engine.open(loaded.data);
      if (opened.needsPassword) {
        skippedPasswordFiles.push(stat.path);
        await engine.close(opened.id);
        continue;
      }
      id = opened.id;
      const info = await engine.info(id);
      const pages: IndexedPage[] = [];
      for (let page = 0; page < info.pageCount; page++) {
        const hasText = await engine.hasText(id, page);
        if (hasText) {
          pages.push({ page, text: await engine.pageText(id, page), source: "text" });
        } else if (useOcr) {
          const { targets } = await ocrPages(id, [page], ocrLanguage, true);
          if (targets.length) pages.push({ page, text: await engine.pageText(id, page), source: "ocr" });
        }
      }
      index.files[stat.path] = { mtimeMs: stat.mtimeMs, size: stat.size, pages };
    } catch {
      // 無法開啟的檔案（毀損等）略過，不中斷整體索引
      skippedPasswordFiles.push(stat.path);
    } finally {
      if (id !== null) await engine.close(id);
    }
  }
  onProgress?.(total, total, "");

  const updated: FolderIndex = { ...index, updatedAt: Date.now() };
  await api().searchIndex.put(root, updated);
  return { index: updated, scanErrors, skippedPasswordFiles, updatedCount };
}

export async function loadFolderIndex(root: string): Promise<FolderIndex | null> {
  return api().searchIndex.get(root);
}

export function searchFolder(index: FolderIndex, query: string): FolderSearchHit[] {
  return searchFolderIndex(index, query);
}

export async function clearFolderIndex(root: string) {
  await api().searchIndex.clear(root);
}
