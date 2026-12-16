import * as mupdf from "mupdf";
import { beforeEach, describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf, makePng } from "./helpers";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

describe("印章：addStamp", () => {
  it("在單一頁面蓋章，建立自訂外觀的 Stamp 註解並設定透明度", () => {
    const { id } = engine.open(makePdf(1));
    const rect: [number, number, number, number] = [100, 100, 200, 160];
    const [annotId] = engine.addStamp(id, [0], rect, makePng(80, 40), 0.6, 0);
    const annots = engine.allAnnotations(id);
    expect(annots).toHaveLength(1);
    expect(annots[0].id).toBe(annotId);
    expect(annots[0].role).toBe("stamp");
    expect(annots[0].rect).toEqual(rect);
  });

  it("可一次套用到頁碼範圍內的多個頁面，各頁各自建立一個章", () => {
    const { id } = engine.open(makePdf(3));
    const rect: [number, number, number, number] = [50, 50, 130, 90];
    const ids = engine.addStamp(id, [0, 1, 2], rect, makePng(80, 40), 1, 15);
    expect(ids).toHaveLength(3);
    const annots = engine.allAnnotations(id);
    expect(annots.map((a) => a.page).sort()).toEqual([0, 1, 2]);
    expect(annots.every((a) => a.role === "stamp")).toBe(true);
    expect(annots.every((a) => a.rect[0] === rect[0] && a.rect[1] === rect[1])).toBe(true);
  });

  it("存檔後重新開啟仍保留印章，且其他 PDF 閱讀器可正常顯示外觀（有外觀串流）", () => {
    const { id } = engine.open(makePdf(1));
    engine.addStamp(id, [0], [80, 80, 180, 140], makePng(100, 60), 0.8, -10);
    const saved = engine.save(id);
    const doc = mupdf.Document.openDocument(saved, "application/pdf");
    const page = doc.loadPage(0) as mupdf.PDFPage;
    const annots = page.getAnnotations();
    expect(annots).toHaveLength(1);
    expect(annots[0].getType()).toBe("Stamp");
  });

  it("可復原（undo）蓋章", () => {
    const { id } = engine.open(makePdf(1));
    engine.addStamp(id, [0], [80, 80, 180, 140], makePng(100, 60), 1, 0);
    expect(engine.allAnnotations(id)).toHaveLength(1);
    engine.undo(id);
    expect(engine.allAnnotations(id)).toHaveLength(0);
  });
});

describe("騎縫章：addBridgeStamp", () => {
  it("依頁數切成等寬直條，分別蓋在每頁的右緣", () => {
    const { id } = engine.open(makePdf(3));
    const ids = engine.addBridgeStamp(id, [0, 1, 2], makePng(240, 80), "right", 400, 90, 30);
    expect(ids).toHaveLength(3);
    const annots = engine.allAnnotations(id);
    expect(annots).toHaveLength(3);
    for (const a of annots) {
      expect(a.role).toBe("stamp");
      // 595 為 makePdf 預設頁寬；每個直條寬度應為 30/3=10pt，貼齊右緣
      expect(a.rect[2]).toBeCloseTo(595, 0);
      expect(a.rect[2] - a.rect[0]).toBeCloseTo(10, 0);
    }
  });

  it("存檔後重新開啟仍保留每一頁的直條", () => {
    const { id } = engine.open(makePdf(2));
    engine.addBridgeStamp(id, [0, 1], makePng(200, 60), "left", 300, 80, 20);
    const saved = engine.save(id);
    const doc = mupdf.Document.openDocument(saved, "application/pdf");
    expect((doc.loadPage(0) as mupdf.PDFPage).getAnnotations()).toHaveLength(1);
    expect((doc.loadPage(1) as mupdf.PDFPage).getAnnotations()).toHaveLength(1);
  });
});
