import { useState } from "react";
import { buildCsv, buildGrid, classifyCellText, concatGrids, detectColumnBoundaries, mergeColumns, mergeRows, splitColumn } from "../../engine/tableExtract";
import type { Rect, TableCellValue, TableLine } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import { lastOcrLanguage, runOcr } from "../../lib/ocr";
import { stem } from "../../state/actions";
import { type DocTab, toast } from "../../state/store";
import { Dialog } from "../Modal";
import { usePageScope } from "./DocumentDialogs";

type Done = (value: void) => void;

export function TableExtractDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const { pages, element: pageScopeField } = usePageScope(tab);
  const [custom, setCustom] = useState(false);
  const [rect, setRect] = useState<Rect>([72, 72, tab.info.pages[0]?.width - 72 || 523, tab.info.pages[0]?.height - 72 || 770]);
  const [removeRepeatedHeader, setRemoveRepeatedHeader] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [perPage, setPerPage] = useState<{ pages: number[]; lines: TableLine[][]; scannedPages: number[] } | null>(null);
  const [columnBoundaries, setColumnBoundaries] = useState<number[]>([]);
  const [grid, setGrid] = useState<string[][] | null>(null);

  const scan = async () => {
    if (!pages.length) return;
    setScanning(true);
    try {
      const effectiveRect = custom ? rect : null;
      const scannedPages: number[] = [];
      const lines: TableLine[][] = [];
      for (const p of pages) {
        const result = await engine.extractTableLines(tab.engineId, p, effectiveRect);
        if (!result.hasText) scannedPages.push(p);
        lines.push(result.lines);
      }
      setPerPage({ pages, lines, scannedPages });
      const boundaries = detectColumnBoundaries(lines.flat(), effectiveRect);
      setColumnBoundaries(boundaries);
      const grids = lines.map((pageLines) => buildGrid(pageLines, boundaries));
      setGrid(concatGrids(grids, removeRepeatedHeader));
    } finally {
      setScanning(false);
    }
  };

  const ocrThenScan = async () => {
    if (!perPage) return;
    await runOcr(tab, perPage.scannedPages, lastOcrLanguage(), true);
    await scan();
  };

  const rebuildFromBoundaries = (boundaries: number[]) => {
    if (!perPage) return;
    setColumnBoundaries(boundaries);
    const grids = perPage.lines.map((pageLines) => buildGrid(pageLines, boundaries));
    setGrid(concatGrids(grids, removeRepeatedHeader));
  };

  const columnCount = Math.max(0, columnBoundaries.length - 1);
  const classified: TableCellValue[][] = (grid ?? []).map((row) => row.map(classifyCellText));

  const editCell = (r: number, c: number, text: string) => {
    if (!grid) return;
    const next = grid.map((row) => [...row]);
    next[r][c] = text;
    setGrid(next);
  };

  const exportTo = async (format: "xlsx" | "csv") => {
    if (!grid) return;
    const folder = await api().chooseFolder("選擇匯出位置");
    if (!folder) return;
    if (format === "csv") {
      const data = buildCsv(classified);
      await api().writeFiles(folder, [{ name: `${stem(tab)}.csv`, data }]);
    } else {
      await api().writeTableXlsx(folder, `${stem(tab)}.xlsx`, classified);
    }
    toast(`已匯出 ${format === "csv" ? "CSV" : "Excel"}`);
    await api().showInFolder(folder);
  };

  return (
    <Dialog title="表格擷取成 Excel" onCancel={() => done()} width={760}>
      {!grid && (
        <>
          {pageScopeField}
          <label className="check">
            <input type="checkbox" checked={custom} onChange={(e) => setCustom(e.target.checked)} />
            只取頁面上的指定範圍（頁面座標，單位為點）
          </label>
          {custom && (
            <div className="row">
              {(["x0", "y0", "x1", "y1"] as const).map((key, i) => (
                <label key={key} className="inline">
                  {key}
                  <input
                    type="number"
                    value={Math.round(rect[i])}
                    onChange={(e) => {
                      const next: Rect = [...rect];
                      next[i] = Number(e.target.value) || 0;
                      setRect(next);
                    }}
                  />
                </label>
              ))}
            </div>
          )}
          {pages.length > 1 && (
            <label className="check">
              <input type="checkbox" checked={removeRepeatedHeader} onChange={(e) => setRemoveRepeatedHeader(e.target.checked)} />
              多頁合併時，移除重複出現的標題列
            </label>
          )}
          <p className="hint">支援有格線或沒有格線的表格；掃描檔請先用「工具 ▸ 文字辨識」辨識過，或掃描後直接在這裡按「先辨識再掃描」。</p>
          <div className="dialog-buttons">
            <span className="spacer" />
            <button className="primary" onClick={scan} disabled={scanning || !pages.length}>
              {scanning ? "掃描中…" : "開始掃描"}
            </button>
          </div>
        </>
      )}

      {grid && perPage && (
        <>
          {perPage.scannedPages.length > 0 && (
            <p className="warning">
              第 {perPage.scannedPages.map((p) => p + 1).join("、")} 頁沒有文字層，這幾頁是掃描檔，表格內容可能是空的。
              <button onClick={ocrThenScan}>先辨識（OCR）再重新掃描</button>
            </p>
          )}
          <div className="row">
            <span className="muted small">共 {columnCount} 欄、{grid.length} 列；淡黃色儲存格為無法明確判讀的數字，已保留原文字，請人工確認。</span>
            <span className="spacer" />
            <button onClick={() => setGrid(null)}>重新設定範圍</button>
          </div>
          <div className="redaction-list" style={{ maxHeight: 360, overflow: "auto" }}>
            <table className="table-extract-grid">
              <thead>
                <tr>
                  <th />
                  {Array.from({ length: columnCount }, (_, c) => (
                    <th key={c}>
                      <div className="row">
                        <button title="與右欄合併" disabled={c >= columnCount - 1} onClick={() => rebuildFromBoundaries(mergeColumns(columnBoundaries, c))}>⇤⇥</button>
                        <button title="在此分割成兩欄" onClick={() => rebuildFromBoundaries(splitColumn(columnBoundaries, c))}>✂</button>
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {classified.map((row, r) => (
                  <tr key={r}>
                    <td>
                      <button title="與下一列合併" disabled={r >= classified.length - 1} onClick={() => setGrid(mergeRows(grid, r))}>⇅</button>
                    </td>
                    {row.map((cell, c) => (
                      <td key={c} className={cell.confidence === "low" ? "table-extract-low" : ""}>
                        <input value={grid[r][c]} onChange={(e) => editCell(r, c, e.target.value)} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="dialog-buttons">
            <span className="spacer" />
            <button onClick={() => exportTo("csv")}>匯出 CSV…</button>
            <button className="primary" onClick={() => exportTo("xlsx")}>匯出 Excel…</button>
          </div>
        </>
      )}
    </Dialog>
  );
}
