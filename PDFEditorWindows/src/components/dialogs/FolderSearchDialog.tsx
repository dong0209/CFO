import { useMemo, useState } from "react";
import type { FolderIndex, FolderSearchHit } from "../../engine/folderSearch";
import { summarizeScannedPages } from "../../engine/folderSearch";
import { api } from "../../lib/api";
import { OCR_LANGUAGES, type OcrLanguage, lastOcrLanguage } from "../../lib/ocr";
import { baseName, goToPage, openPaths } from "../../state/actions";
import { buildFolderIndex, cancelFolderIndexBuild, clearFolderIndex, loadFolderIndex, searchFolder } from "../../state/folderSearchActions";
import { confirmDialog, Dialog } from "../Modal";

type Done = (value: void) => void;

interface BuildProgress {
  done: number;
  total: number;
  current: string;
}

/** 資料夾全文搜尋：選擇資料夾（含子資料夾）建立本機索引後，可用多個關鍵字搜尋所有 PDF。 */
export function FolderSearchDialog({ done }: { done: Done }) {
  const [folder, setFolder] = useState<string | null>(null);
  const [index, setIndex] = useState<FolderIndex | null>(null);
  const [building, setBuilding] = useState(false);
  const [progress, setProgress] = useState<BuildProgress | null>(null);
  const [useOcr, setUseOcr] = useState(false);
  const [language, setLanguage] = useState<OcrLanguage>(lastOcrLanguage());
  const [query, setQuery] = useState("");
  const [scanErrors, setScanErrors] = useState<string[]>([]);
  const [skippedPasswordFiles, setSkippedPasswordFiles] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [cancelledNotice, setCancelledNotice] = useState(false);

  const pickFolder = async () => {
    const chosen = await api().chooseFolder("選擇要建立全文搜尋索引的資料夾（含子資料夾）");
    if (!chosen) return;
    setFolder(chosen);
    setScanErrors([]);
    setSkippedPasswordFiles([]);
    setError(null);
    setCancelledNotice(false);
    const existing = await loadFolderIndex(chosen).catch(() => null);
    setIndex(existing);
  };

  const build = async () => {
    if (!folder) return;
    setBuilding(true);
    setError(null);
    setCancelledNotice(false);
    try {
      const result = await buildFolderIndex(folder, useOcr, language, (doneCount, total, current) => setProgress({ done: doneCount, total, current }));
      setIndex(result.index);
      setScanErrors(result.scanErrors);
      setSkippedPasswordFiles(result.skippedPasswordFiles);
      setCancelledNotice(result.cancelled);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBuilding(false);
      setProgress(null);
    }
  };

  const clear = async () => {
    if (!folder) return;
    if (!(await confirmDialog("清除索引", `確定要清除「${baseName(folder)}」的全文搜尋索引嗎？不會影響原始 PDF 檔案，之後搜尋前需要重新建立索引。`))) return;
    await clearFolderIndex(folder);
    setIndex(null);
  };

  const results: FolderSearchHit[] = useMemo(() => (index ? searchFolder(index, query) : []), [index, query]);
  const scannedSummary = useMemo(() => (index ? summarizeScannedPages(index) : null), [index]);

  const openHit = async (hit: FolderSearchHit) => {
    done();
    await openPaths([hit.path]);
    goToPage(hit.page);
  };

  const fileCount = index ? Object.keys(index.files).length : 0;

  return (
    <Dialog title="資料夾全文搜尋" onCancel={() => done()} width={620}>
      <div className="field">
        <span>搜尋資料夾</span>
        <button onClick={pickFolder} disabled={building}>{folder ? baseName(folder) : "選擇資料夾…"}</button>
      </div>
      {folder && (
        <>
          <label className="check">
            <input type="checkbox" checked={useOcr} onChange={(e) => setUseOcr(e.target.checked)} disabled={building} /> 掃描檔（沒有文字層的頁面）先做文字辨識（OCR）再納入索引
          </label>
          {useOcr && (
            <div className="field">
              <span>OCR 語言</span>
              <select value={language} onChange={(e) => setLanguage(e.target.value as OcrLanguage)} disabled={building}>
                {OCR_LANGUAGES.map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
          )}
          <div className="row">
            <button onClick={build} disabled={building}>{building ? "正在建立索引…" : index ? "更新索引" : "建立索引"}</button>
            {building && <button onClick={cancelFolderIndexBuild}>取消</button>}
            {index && !building && <button onClick={clear}>清除索引</button>}
            {index && <span className="muted small">已索引 {fileCount} 個檔案{index.updatedAt ? `，最後更新：${new Date(index.updatedAt).toLocaleString()}` : ""}</span>}
          </div>
          {building && progress && (
            <div className="muted small">
              {progress.done} / {progress.total}　{progress.current ? baseName(progress.current) : ""}
            </div>
          )}
          {cancelledNotice && <div className="muted small">已取消：已處理完的部分仍保留在索引中，尚未處理的檔案下次建立索引時會繼續補上。</div>}
          {error && <p className="error">{error}</p>}
          {scanErrors.length > 0 && <div className="muted small">部分子資料夾無法讀取（可能是中斷連線的網路磁碟機），已略過（既有索引內容會保留）：{scanErrors.join("；")}</div>}
          {skippedPasswordFiles.length > 0 && <div className="muted small">受密碼保護或無法開啟而略過的檔案（已從索引中移除舊內容，避免搜到過期文字）：{skippedPasswordFiles.map((p) => baseName(p)).join("、")}</div>}
          {scannedSummary && scannedSummary.fileCount > 0 && (
            <div className="compare-diff-warning folder-search-scanned-warning">
              有 {scannedSummary.fileCount} 個檔案、共 {scannedSummary.pageCount} 頁是掃描檔，尚未納入搜尋：{scannedSummary.files.map((p) => baseName(p)).join("、")}。
              {!useOcr && "可勾選「先做文字辨識（OCR）」後重新建立索引納入。"}
            </div>
          )}

          {index && (
            <div className="field">
              <span>搜尋關鍵字</span>
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="輸入一個或多個關鍵字（以空白分隔，需同時出現在同一頁）" autoFocus />
            </div>
          )}
          {index && query.trim() && (
            <div className="folder-search-results">
              <div className="muted small">
                找到 {results.length} 筆符合「{query.trim()}」的結果
                {scannedSummary && scannedSummary.fileCount > 0 && `（另有 ${scannedSummary.fileCount} 個檔案、${scannedSummary.pageCount} 頁是掃描檔，尚未納入搜尋）`}
              </div>
              <ul>
                {results.map((hit, i) => (
                  <li key={i}>
                    <button onClick={() => openHit(hit)}>
                      <span className="folder-search-file">{baseName(hit.path)}</span>
                      <span className="muted small">第 {hit.page + 1} 頁</span>
                      <span className="folder-search-context">{hit.context}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
