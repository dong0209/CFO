import {
  createEmptyIndex, type FolderIndex, type FolderSearchHit, type IndexedPage, planReindex, pruneRemovedFiles, type ScannedSummary,
  searchFolderIndex, summarizeScannedPages,
} from "../engine/folderSearch";
import { api } from "../lib/api";
import { engine } from "../lib/engine";
import { type OcrLanguage, ocrPages } from "../lib/ocr";

export interface IndexBuildResult {
  index: FolderIndex;
  /** 無法讀取的子資料夾（例如已中斷連線的網路磁碟機） */
  scanErrors: string[];
  /** 受密碼保護或無法開啟而略過的檔案 */
  skippedPasswordFiles: string[];
  /** 新索引或重新索引的檔案數 */
  updatedCount: number;
  /** 使用者在建立索引過程中按下取消；已完成的部分仍會保留並寫入索引 */
  cancelled: boolean;
  scanned: ScannedSummary;
}

let cancelRequested = false;

/** 要求取消目前正在進行的建立索引；已處理完的檔案仍會保留。 */
export function cancelFolderIndexBuild() {
  cancelRequested = true;
}

function resetCancel() {
  cancelRequested = false;
}

/**
 * 為資料夾（含子資料夾）建立或更新全文搜尋索引：只重新處理新增或修改過的檔案，其餘沿用
 * 既有索引內容；索引存放於使用者資料夾，不會修改來源 PDF（唯讀）。useOcr 為 true 時，沒有
 * 文字層的頁面（掃描檔）會先跑過 OCR 再納入索引——若檔案本身沒變、只是這次才勾選 OCR，
 * 只會針對還沒處理過的掃描頁補做 OCR，不會整份檔案重新讀取。
 * 可呼叫 cancelFolderIndexBuild() 中止；中止時已完成的部分仍會保留並寫入索引。
 * 整個根資料夾本身讀取失敗時（例如網路磁碟機已中斷連線），不會覆寫既有索引，直接回傳錯誤。
 */
export async function buildFolderIndex(
  root: string,
  useOcr: boolean,
  ocrLanguage: OcrLanguage,
  onProgress?: (done: number, total: number, current: string) => void,
): Promise<IndexBuildResult> {
  resetCancel();
  const { files: stats, errors: scanErrors, errorDirs } = await api().listPdfsRecursive(root);
  if (errorDirs.some((dir) => dir === root)) {
    throw new Error(`無法讀取資料夾「${root}」，可能是網路磁碟機已中斷連線或沒有權限，索引未異動。`);
  }

  const previous = (await api().searchIndex.get(root)) ?? createEmptyIndex(root);
  const index = pruneRemovedFiles(previous, stats.map((s) => s.path), errorDirs);
  const skippedPasswordFiles: string[] = [];
  let updatedCount = 0;
  let cancelled = false;
  const total = stats.length;

  for (const [i, stat] of stats.entries()) {
    if (cancelRequested) {
      cancelled = true;
      break;
    }
    onProgress?.(i, total, stat.path);
    const plan = planReindex(index.files[stat.path], stat, useOcr);
    if (!plan.full && !plan.ocrPages.length) continue;
    updatedCount++;
    let id: number | null = null;
    try {
      const loaded = await api().readFile(stat.path);
      const opened = await engine.open(loaded.data);
      if (opened.needsPassword) {
        skippedPasswordFiles.push(stat.path);
        await engine.close(opened.id);
        delete index.files[stat.path];
        continue;
      }
      id = opened.id;
      const info = await engine.info(id);

      let midFileCancelled = false;
      if (plan.full) {
        const pages: IndexedPage[] = [];
        const scannedPages: number[] = [];
        for (let page = 0; page < info.pageCount; page++) {
          // 單一檔案可能有很多頁需要 OCR，逐頁檢查取消旗標，不等整個檔案跑完才停止。
          if (cancelRequested) {
            midFileCancelled = true;
            break;
          }
          const hasText = await engine.hasText(id, page);
          if (hasText) {
            pages.push({ page, text: await engine.pageText(id, page), source: "text" });
          } else if (useOcr) {
            const { targets } = await ocrPages(id, [page], ocrLanguage, true);
            if (targets.length) pages.push({ page, text: await engine.pageText(id, page), source: "ocr" });
            else scannedPages.push(page);
          } else {
            scannedPages.push(page);
          }
        }
        if (!midFileCancelled) index.files[stat.path] = { mtimeMs: stat.mtimeMs, size: stat.size, pages, scannedPages };
      } else {
        // 檔案本身沒變，只是這次才勾選 OCR：只補做還沒處理過的掃描頁。
        const existing = index.files[stat.path];
        const donePages: IndexedPage[] = [];
        const remainingScanned: number[] = [];
        for (const page of plan.ocrPages) {
          if (cancelRequested) {
            midFileCancelled = true;
            remainingScanned.push(page);
            continue;
          }
          const { targets } = await ocrPages(id, [page], ocrLanguage, true);
          if (targets.length) donePages.push({ page, text: await engine.pageText(id, page), source: "ocr" });
          else remainingScanned.push(page);
        }
        existing.pages = [...existing.pages, ...donePages].sort((a, b) => a.page - b.page);
        existing.scannedPages = remainingScanned;
      }
      if (midFileCancelled) {
        cancelled = true;
        break;
      }
    } catch {
      // 無法開啟的檔案（例如改成有密碼、或檔案毀損）略過，並清掉舊的索引內容，避免搜到過期文字。
      skippedPasswordFiles.push(stat.path);
      delete index.files[stat.path];
    } finally {
      if (id !== null) await engine.close(id);
    }
  }
  onProgress?.(total, total, "");

  const updated: FolderIndex = { ...index, updatedAt: Date.now() };
  await api().searchIndex.put(root, updated);
  return { index: updated, scanErrors, skippedPasswordFiles, updatedCount, cancelled, scanned: summarizeScannedPages(updated) };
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
