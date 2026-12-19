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

  it("回報文件總頁數，供畫面判斷是全部頁面還是只有部分頁面是掃描檔（第 10 點）", () => {
    const { id } = engine.open(bodyTextPdf(["一般文字頁"]));
    const { pageCount } = engine.findRedactionMatches(id, [bizRule]);
    expect(pageCount).toBe(1);
  });

  it("有文字層、已掃描過的頁面上如果還有圖片，要列在 imagePages 中（第 12 點：圖片內文字完全沒被檢查的外洩風險）", () => {
    // 實測情境：同一頁有文字層（含統編可被找到），另外還貼了一張圖片——圖片裡可能也藏著身分證字號等資料，
    // 但塗黑／搜尋／比對目前都只看文字層，圖片完全沒有被檢查，也沒有任何警告。
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 10, 10], false);
    pixmap.clear(128);
    const image = doc.addImage(new mupdf.Image(pixmap));
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font }, XObject: { Im0: image } }, "BT /F1 14 Tf 72 700 Td (統編 04595257 請確認) Tj ET q 80 0 0 40 72 500 cm /Im0 Do Q"));
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
    const { imagePages, scannedPages } = engine.findRedactionMatches(id, [bizRule]);
    expect(imagePages).toEqual([0]);
    expect(scannedPages).toEqual([]);
  });

  it("有文字層但沒有圖片的頁面不會被列進 imagePages", () => {
    const { id } = engine.open(bodyTextPdf(["一般文字頁，沒有圖片"]));
    const { imagePages } = engine.findRedactionMatches(id, [bizRule]);
    expect(imagePages).toEqual([]);
  });

  it("imageRectsOnPage 回傳的外框對應到圖片在頁面座標上實際的位置", () => {
    const doc = new mupdf.PDFDocument();
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 10, 10], false);
    pixmap.clear(128);
    const image = doc.addImage(new mupdf.Image(pixmap));
    // 內容座標 (50,200)-(150,250)（原點左下），頁高 842，換算成本程式的頁面座標（原點左上、y 向下）應為 (50,592)-(150,642)
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 100 0 0 50 50 200 cm /Im0 Do Q"));
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
    const rects = engine.imageRectsOnPage(id, 0);
    expect(rects).toHaveLength(1);
    const [x0, y0, x1, y1] = rects[0];
    expect(x0).toBeCloseTo(50, 0);
    expect(x1).toBeCloseTo(150, 0);
    expect(y0).toBeCloseTo(592, 0);
    expect(y1).toBeCloseTo(642, 0);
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

  it("「image」來源（圖片 OCR 辨識出的命中）套用後會把圖片對應位置也真的塗黑（第 12 點）", () => {
    const doc = new mupdf.PDFDocument();
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 10, 10], false);
    pixmap.clear(200); // 淺色底，塗黑後應變暗
    const image = doc.addImage(new mupdf.Image(pixmap));
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 100 0 0 50 72 700 cm /Im0 Do Q"));
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
    const rect = engine.imageRectsOnPage(id, 0)[0];
    engine.applyRedactionMatches(id, [
      { id: "img-1", ruleId: "id", ruleLabel: "身分證字號", source: "image", page: 0, text: "A123456789", context: "圖片 OCR", rect, refId: null, bookmarkPath: null, metadataField: null },
    ]);
    const saved = engine.save(id);
    const reopened = mupdf.Document.openDocument(saved, "application/pdf").asPDF()!;
    const resultPixmap = (reopened.loadPage(0) as mupdf.PDFPage).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true);
    try {
      const px = resultPixmap.getPixels();
      const stride = resultPixmap.getStride();
      const cx = Math.round((rect[0] + rect[2]) / 2);
      const cy = Math.round((rect[1] + rect[3]) / 2);
      expect(px[cy * stride + cx]).toBeLessThan(50);
    } finally {
      resultPixmap.destroy();
    }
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

  it("套用後 XMP 中繼資料封包裡殘留的命中字樣也會一併清掉（修正：只清 Info 欄位時 XMP 仍留著原文）", () => {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, {}, ""));
    const xmp = [
      '<?xpacket begin="" id="w"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description><dc:title>機密專案 A001</dc:title><dc:description>身分證字號 A123456789</dc:description></rdf:Description>',
      "</rdf:RDF></x:xmpmeta>",
      '<?xpacket end="w"?>',
    ].join("\n");
    const stream = doc.addStream(new TextEncoder().encode(xmp), { Type: doc.newName("Metadata"), Subtype: doc.newName("XML") });
    doc.getTrailer().get("Root").put("Metadata", stream);
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());

    const before = engine.findRedactionMatches(id, [kwRule, idRule]);
    const xmpMatchesBefore = before.matches.filter((m) => m.source === "xmp");
    expect(xmpMatchesBefore.map((m) => m.text).sort()).toEqual(["A123456789", "機密"]);

    engine.applyRedactionMatches(id, before.matches);

    const after = engine.findRedactionMatches(id, [kwRule, idRule]);
    expect(after.matches.filter((m) => m.source === "xmp")).toHaveLength(0);

    // 真的改到原始串流內容，而不是只在記憶體內的掃描結果裡消失
    const saved = engine.open(engine.save(id)).id;
    const resaved = engine.save(saved);
    const reopened = mupdf.Document.openDocument(resaved, "application/pdf").asPDF()!;
    const metaStream = reopened.getTrailer().get("Root").get("Metadata");
    const xmlAfter = new TextDecoder("utf-8").decode(metaStream.readStream().asUint8Array());
    expect(xmlAfter).not.toContain("機密");
    expect(xmlAfter).not.toContain("A123456789");
    // 其餘 XML 結構應維持完整，不是整段被清空
    expect(xmlAfter).toContain("<dc:title>");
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
