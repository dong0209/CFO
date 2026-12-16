import * as mupdf from "mupdf";
import { beforeEach, describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import type { RedactionRuleDef } from "../src/engine/types";
import { formPdf, makePdf, makeScannedPdf } from "./helpers";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

const idRule: RedactionRuleDef = { id: "id", kind: "preset", presetId: "idNumber", label: "身分證字號" };
const bizRule: RedactionRuleDef = { id: "biz", kind: "preset", presetId: "businessId", label: "統一編號" };
const kwRule: RedactionRuleDef = { id: "kw", kind: "keyword", keyword: "機密", label: "機密" };

/** 一頁內文直接寫入頁面內容（與 makePdf 相同作法），用來測試「頁面文字」來源的命中。 */
function bodyTextPdf(lines: string[]): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  const ops = lines.map((line, i) => `BT /F1 14 Tf 72 ${700 - i * 20} Td (${line}) Tj ET`).join("\n");
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, ops));
  return doc.saveToBuffer("").asUint8Array().slice();
}

/** 同一文字區塊內、換行後直接相連的身分證字號：第一行結尾與第二行開頭合起來才是完整號碼。 */
function crossLinePdf(): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  const content = ["BT /F1 14 Tf", "72 700 Td (身分證字號：A12345) Tj", "0 -18 Td (6789 請核對) Tj", "ET"].join("\n");
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, content));
  return doc.saveToBuffer("").asUint8Array().slice();
}

describe("依規則批次塗黑：尋找命中", () => {
  it("在頁面文字中找到命中，並給出可用於預覽的外框", () => {
    const { id } = engine.open(bodyTextPdf(["統編 04595257 請確認"]));
    const { matches, scannedPages } = engine.findRedactionMatches(id, [bizRule]);
    expect(scannedPages).toEqual([]);
    const textMatches = matches.filter((m) => m.source === "text");
    expect(textMatches).toHaveLength(1);
    expect(textMatches[0].text).toBe("04595257");
    expect(textMatches[0].rect).not.toBeNull();
    expect(textMatches[0].page).toBe(0);
  });

  it("跨行相連的字串也能比對到（同一文字區塊內換行直接相連）", () => {
    const { id } = engine.open(crossLinePdf());
    const { matches } = engine.findRedactionMatches(id, [idRule]);
    const textMatches = matches.filter((m) => m.source === "text");
    expect(textMatches).toHaveLength(1);
    expect(textMatches[0].text).toBe("A123456789");
  });

  it("沒有文字層的頁面會列在 scannedPages 並警告，不會當成找不到命中", () => {
    const { id } = engine.open(makeScannedPdf());
    const { matches, scannedPages } = engine.findRedactionMatches(id, [idRule]);
    expect(scannedPages).toEqual([0]);
    expect(matches.filter((m) => m.source === "text" && m.page === 0)).toHaveLength(0);
  });

  it("找到表單欄位值中的命中", () => {
    const { id } = engine.open(formPdf());
    const widget = engine.widgets(id, 0)[0];
    engine.setWidgetValue(id, 0, widget.id, "統編04595257在此");
    const { matches } = engine.findRedactionMatches(id, [bizRule]);
    const widgetMatches = matches.filter((m) => m.source === "widget");
    expect(widgetMatches).toHaveLength(1);
    expect(widgetMatches[0].refId).toBe(widget.id);
  });

  it("找到註解內容中的命中", () => {
    const { id } = engine.open(makePdf(1));
    engine.addNote(id, 0, [100, 100], "機密備註", [1, 1, 0]);
    const { matches } = engine.findRedactionMatches(id, [kwRule]);
    expect(matches.filter((m) => m.source === "annotation")).toHaveLength(1);
  });

  it("找到書籤標題中的命中", () => {
    const { id } = engine.open(makePdf(1));
    engine.addBookmark(id, "機密章節", 0);
    const { matches } = engine.findRedactionMatches(id, [kwRule]);
    const bookmarkMatches = matches.filter((m) => m.source === "bookmark");
    expect(bookmarkMatches).toHaveLength(1);
    expect(bookmarkMatches[0].bookmarkPath).toEqual([0]);
  });

  it("找到文件內容（中繼資料）中的命中", () => {
    const { id } = engine.open(makePdf(1));
    engine.setMetadata(id, { subject: "機密專案" });
    const { matches } = engine.findRedactionMatches(id, [kwRule]);
    const metaMatches = matches.filter((m) => m.source === "metadata");
    expect(metaMatches).toHaveLength(1);
    expect(metaMatches[0].metadataField).toBe("subject");
  });
});

describe("依規則批次塗黑：套用", () => {
  it("套用後文字真的被移除，重新搜尋找不到相同命中（永久塗黑）", () => {
    const { id } = engine.open(bodyTextPdf(["統編 04595257 請確認"]));
    const before = engine.findRedactionMatches(id, [bizRule]);
    expect(before.matches.filter((m) => m.source === "text")).toHaveLength(1);
    const applied = engine.applyRedactionMatches(id, before.matches);
    expect(applied).toBe(1);
    const after = engine.findRedactionMatches(id, [bizRule]);
    expect(after.matches.filter((m) => m.source === "text")).toHaveLength(0);
    // 底層文字也真的被移除，不是只有畫面蓋黑
    expect(engine.pageText(id, 0)).not.toContain("04595257");
    const saved = engine.open(engine.save(id)).id;
    expect(engine.pageText(saved, 0)).not.toContain("04595257");
  });

  it("可以只套用使用者勾選的部分命中（逐筆可取消）", () => {
    const { id } = engine.open(bodyTextPdf(["A：04595257　B：12345675"]));
    const { matches } = engine.findRedactionMatches(id, [bizRule]);
    const textMatches = matches.filter((m) => m.source === "text");
    expect(textMatches).toHaveLength(2);
    // 只套用第一筆
    engine.applyRedactionMatches(id, [textMatches[0]]);
    const after = engine.findRedactionMatches(id, [bizRule]);
    const remaining = after.matches.filter((m) => m.source === "text");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].text).toBe("12345675");
  });

  it("套用後清除表單欄位值、整個移除命中的註解、改掉書籤標題與清空文件內容", () => {
    const { id } = engine.open(formPdf());
    const widget = engine.widgets(id, 0)[0];
    engine.setWidgetValue(id, 0, widget.id, "機密欄位");
    engine.addNote(id, 0, [100, 100], "機密備註", [1, 1, 0]);
    engine.addBookmark(id, "機密章節", 0);
    engine.setMetadata(id, { subject: "機密專案" });

    const annotCountBefore = engine.allAnnotations(id).length;
    const before = engine.findRedactionMatches(id, [kwRule]);
    expect(before.matches.length).toBeGreaterThanOrEqual(4);
    engine.applyRedactionMatches(id, before.matches);

    const after = engine.findRedactionMatches(id, [kwRule]);
    expect(after.matches).toHaveLength(0);
    expect(engine.widgets(id, 0).find((w) => w.id === widget.id)?.value).toBe("");
    expect(engine.allAnnotations(id)).toHaveLength(annotCountBefore - 1); // 便利貼整個被移除
    expect(engine.info(id).outline[0].title).toBe("［已移除］");
    expect(engine.metadata(id).subject).toBe("");
  });

  it("可以復原（journal undo）", () => {
    const { id } = engine.open(bodyTextPdf(["統編 04595257"]));
    const { matches } = engine.findRedactionMatches(id, [bizRule]);
    engine.applyRedactionMatches(id, matches);
    expect(engine.pageText(id, 0)).not.toContain("04595257");
    engine.undo(id);
    expect(engine.pageText(id, 0)).toContain("04595257");
  });
});
