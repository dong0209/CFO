import { useEffect, useRef, useState } from "react";
import {
  buildConfidenceGrid, buildCsv, buildGrid, classifyGrid, concatGrids, concatParallel, detectColumnBoundaries, type EditedCells, mergeColumns, mergeRows,
  remapEditsForMergeColumns, remapEditsForSplitColumn, splitColumn,
} from "../../engine/tableExtract";
import type { Rect, TableCellValue, TableLine } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import { lastOcrLanguage, runOcr } from "../../lib/ocr";
import { stem } from "../../state/actions";
import { type DocTab, toast } from "../../state/store";
import { Dialog } from "../Modal";
import { usePageScope } from "./DocumentDialogs";

type Done = (value: void) => void;
type Mode = "page" | "range" | "region";

export function TableExtractDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const { pages: rangePages, element: pageScopeField } = usePageScope(tab);
  const [mode, setMode] = useState<Mode>("page");
  const [regionPage, setRegionPage] = useState(tab.currentPage);
  const [rect, setRect] = useState<Rect | null>(null);
  const [removeRepeatedHeader, setRemoveRepeatedHeader] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [perPage, setPerPage] = useState<{ pages: number[]; lines: TableLine[][]; scannedPages: number[] } | null>(null);
  const [columnBoundaries, setColumnBoundaries] = useState<number[]>([]);
  const [grid, setGrid] = useState<string[][] | null>(null);
  const [confidenceGrid, setConfidenceGrid] = useState<boolean[][]>([]);
  // 使用者手動修改過的儲存格；合併／分割欄位時會依新的欄位結構換算位置重新蓋回去，避免被重新判讀的結果蓋掉（第 17 點）。
  const [editedCells, setEditedCells] = useState<EditedCells>(new Map());

  const pages = mode === "region" ? [regionPage] : mode === "range" ? rangePages : [tab.currentPage];
  const effectiveRect = mode === "region" ? rect : null;
  const ready = pages.length > 0 && (mode !== "region" || !!rect);

  const recompute = (lines: TableLine[][], boundaries: number[], edits: EditedCells = new Map()) => {
    const grids = lines.map((pageLines) => buildGrid(pageLines, boundaries));
    const confGrids = lines.map((pageLines) => buildConfidenceGrid(pageLines, boundaries));
    const nextGrid = concatGrids(grids, removeRepeatedHeader);
    for (const [key, value] of edits) {
      const [r, c] = key.split(":").map(Number);
      if (nextGrid[r] && c >= 0 && c < nextGrid[r].length) nextGrid[r][c] = value;
    }
    setGrid(nextGrid);
    setConfidenceGrid(concatParallel(confGrids, grids, removeRepeatedHeader));
  };

  const scan = async () => {
    if (!ready) return;
    setScanning(true);
    try {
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
      setEditedCells(new Map());
      recompute(lines, boundaries);
    } finally {
      setScanning(false);
    }
  };

  const ocrThenScan = async () => {
    if (!perPage) return;
    await runOcr(tab, perPage.scannedPages, lastOcrLanguage(), true);
    await scan();
  };

  const mergeColumnAt = (index: number) => {
    if (!perPage) return;
    const nextEdits = remapEditsForMergeColumns(editedCells, index);
    const boundaries = mergeColumns(columnBoundaries, index);
    setEditedCells(nextEdits);
    setColumnBoundaries(boundaries);
    recompute(perPage.lines, boundaries, nextEdits);
  };

  const splitColumnAt = (index: number) => {
    if (!perPage) return;
    const nextEdits = remapEditsForSplitColumn(editedCells, index);
    const boundaries = splitColumn(columnBoundaries, index);
    setEditedCells(nextEdits);
    setColumnBoundaries(boundaries);
    recompute(perPage.lines, boundaries, nextEdits);
  };

  const columnCount = Math.max(0, columnBoundaries.length - 1);
  const classified: TableCellValue[][] = grid ? classifyGrid(grid, confidenceGrid) : [];

  const editCell = (r: number, c: number, text: string) => {
    if (!grid) return;
    const next = grid.map((row) => [...row]);
    next[r][c] = text;
    setGrid(next);
    setEditedCells((prev) => new Map(prev).set(`${r}:${c}`, text));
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
          <div className="row">
            <label className="radio"><input type="radio" name="table-mode" checked={mode === "page"} onChange={() => setMode("page")} /><span>目前頁面（整頁）</span></label>
            <label className="radio"><input type="radio" name="table-mode" checked={mode === "range"} onChange={() => setMode("range")} /><span>頁碼範圍</span></label>
            <label className="radio"><input type="radio" name="table-mode" checked={mode === "region"} onChange={() => setMode("region")} /><span>在頁面上框選範圍</span></label>
          </div>
          {mode === "range" && pageScopeField}
          {mode === "range" && pages.length > 1 && (
            <label className="check">
              <input type="checkbox" checked={removeRepeatedHeader} onChange={(e) => setRemoveRepeatedHeader(e.target.checked)} />
              多頁合併時，移除重複出現的標題列
            </label>
          )}
          {mode === "region" && (
            <RegionPicker
              tab={tab}
              page={regionPage}
              onPageChange={setRegionPage}
              rect={rect}
              onRectChange={setRect}
            />
          )}
          <p className="hint">支援有格線或沒有格線的表格；掃描檔請先用「工具 ▸ 文字辨識」辨識過，或掃描後直接在這裡按「先辨識再掃描」。</p>
          <div className="dialog-buttons">
            <span className="spacer" />
            <button className="primary" onClick={scan} disabled={scanning || !ready}>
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
            <span className="muted small">共 {columnCount} 欄、{grid.length} 列；淡黃色儲存格為低信心（無法明確判讀的數字，或掃描辨識信心不足），已保留原文字，請人工確認。</span>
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
                        <button title="與右欄合併" disabled={c >= columnCount - 1} onClick={() => mergeColumnAt(c)}>⇤⇥</button>
                        <button title="在此分割成兩欄" onClick={() => splitColumnAt(c)}>✂</button>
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

/** 在頁面縮圖上用滑鼠拖曳框選範圍（頁面座標）。 */
export function RegionPicker({ tab, page, onPageChange, rect, onRectChange }: { tab: DocTab; page: number; onPageChange: (p: number) => void; rect: Rect | null; onRectChange: (r: Rect) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drag, setDrag] = useState<{ start: [number, number]; current: [number, number] } | null>(null);
  const previewWidth = 420;
  const pageInfo = tab.info.pages[page];
  const scale = pageInfo ? previewWidth / pageInfo.width : 1;
  const previewHeight = pageInfo ? pageInfo.height * scale : 0;

  useEffect(() => {
    if (!pageInfo) return;
    let cancelled = false;
    engine.render(tab.engineId, page, scale * (window.devicePixelRatio || 1)).then((result) => {
      const canvas = canvasRef.current;
      if (cancelled || !canvas) return;
      canvas.width = result.width;
      canvas.height = result.height;
      canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height), 0, 0);
    });
    return () => {
      cancelled = true;
    };
  }, [tab.engineId, page, scale, pageInfo]);

  const toPagePoint = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const box = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - box.left) / scale, (e.clientY - box.top) / scale];
  };

  return (
    <div>
      {tab.info.pageCount > 1 && (
        <label className="field">
          <span>頁面</span>
          <input type="number" min={1} max={tab.info.pageCount} value={page + 1} onChange={(e) => onPageChange(Math.min(tab.info.pageCount, Math.max(1, Number(e.target.value) || 1)) - 1)} />
        </label>
      )}
      <div
        style={{ position: "relative", width: previewWidth, height: previewHeight, cursor: "crosshair", border: "1px solid var(--border)" }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const p = toPagePoint(e);
          setDrag({ start: p, current: p });
        }}
        onPointerMove={(e) => {
          if (!drag) return;
          setDrag({ ...drag, current: toPagePoint(e) });
        }}
        onPointerUp={() => {
          if (drag) {
            const [x0, y0] = drag.start;
            const [x1, y1] = drag.current;
            if (Math.abs(x1 - x0) > 3 && Math.abs(y1 - y0) > 3) {
              onRectChange([Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]);
            }
          }
          setDrag(null);
        }}
      >
        <canvas ref={canvasRef} style={{ width: previewWidth, height: previewHeight, display: "block" }} />
        {(drag || rect) && (
          <svg width={previewWidth} height={previewHeight} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            {(() => {
              const r = drag ? [Math.min(drag.start[0], drag.current[0]), Math.min(drag.start[1], drag.current[1]), Math.max(drag.start[0], drag.current[0]), Math.max(drag.start[1], drag.current[1])] : rect!;
              return <rect x={r[0] * scale} y={r[1] * scale} width={(r[2] - r[0]) * scale} height={(r[3] - r[1]) * scale} fill="rgba(15,108,189,0.2)" stroke="var(--accent)" />;
            })()}
          </svg>
        )}
      </div>
      <p className="hint">在上方縮圖拖曳選取要擷取的範圍{rect ? "；已選取範圍" : "，尚未選取範圍"}。</p>
    </div>
  );
}
