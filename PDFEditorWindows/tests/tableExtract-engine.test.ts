import { beforeEach, describe, expect, it } from "vitest";
import { buildGrid, detectColumnBoundaries } from "../src/engine/tableExtract";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf, makeScannedPdf } from "./helpers";
import * as mupdf from "mupdf";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

/** 三欄三列的簡易表格（純文字，無格線），欄位以固定 x 座標對齊；中文字需用內嵌的 CID 字型才能正確編碼。 */
function tablePdf(): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font("zh-Hant");
  const ref = doc.addFont(font);
  const hex = (text: string) => [...text].map((ch) => font.encodeCharacter(ch).toString(16).padStart(4, "0")).join("");
  const rows: Array<[string, string, string]> = [
    ["姓名", "金額", "日期"],
    ["王小明", "1,000", "2025/01/01"],
    ["李小華", "2,000", "2025/01/02"],
  ];
  const ops = rows
    .map((row, i) => {
      const y = 700 - i * 24;
      return `BT /F1 14 Tf 72 ${y} Td <${hex(row[0])}> Tj ET BT /F1 14 Tf 220 ${y} Td <${hex(row[1])}> Tj ET BT /F1 14 Tf 350 ${y} Td <${hex(row[2])}> Tj ET`;
    })
    .join("\n");
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: ref } }, ops));
  return doc.saveToBuffer("").asUint8Array().slice();
}

describe("表格擷取：引擎層取出文字行與座標", () => {
  it("把頁面文字依行與字分組，結合純函式可還原成正確的表格格線", () => {
    const { id } = engine.open(tablePdf());
    const { hasText, lines } = engine.extractTableLines(id, 0, null);
    expect(hasText).toBe(true);
    expect(lines).toHaveLength(3);
    const boundaries = detectColumnBoundaries(lines, null);
    const grid = buildGrid(lines, boundaries);
    expect(grid).toEqual([
      ["姓名", "金額", "日期"],
      ["王小明", "1,000", "2025/01/01"],
      ["李小華", "2,000", "2025/01/02"],
    ]);
  });

  it("可只取範圍內的文字（例如只框選前兩欄）", () => {
    const { id } = engine.open(tablePdf());
    const { lines } = engine.extractTableLines(id, 0, [0, 0, 300, 842]);
    const boundaries = detectColumnBoundaries(lines, [0, 0, 300, 842]);
    const grid = buildGrid(lines, boundaries);
    expect(grid.every((row) => row.every((cell) => !cell.includes("2025")))).toBe(true);
    expect(grid[0]).toEqual(["姓名", "金額"]);
  });

  it("沒有文字層的頁面（掃描檔）回報 hasText 為 false，不會誤判成空表格", () => {
    const { id } = engine.open(makeScannedPdf());
    const { hasText, lines } = engine.extractTableLines(id, 0, null);
    expect(hasText).toBe(false);
    expect(lines).toEqual([]);
  });

  it("一般文件沒有表格時仍能正常回傳每一行文字", () => {
    const { id } = engine.open(makePdf(1));
    const { hasText, lines } = engine.extractTableLines(id, 0, null);
    expect(hasText).toBe(true);
    expect(lines.length).toBeGreaterThan(0);
  });
});
