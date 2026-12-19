import * as mupdf from "mupdf";
import { beforeEach, describe, expect, it } from "vitest";
import { latinFontFor, PdfEngine } from "../src/engine/pdfEngine";
import { formPdf, makePdf, makePng, makeStyledPdf, photoPdf } from "./helpers";

const texts = (engine: PdfEngine, id: number) =>
  Array.from({ length: engine.info(id).pageCount }, (_, i) => engine.pageText(id, i).trim());

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

describe("開啟與資訊", () => {
  it("讀取頁數、尺寸與文字", () => {
    const { id, needsPassword } = engine.open(makePdf(3, [612, 792]));
    expect(needsPassword).toBe(false);
    const info = engine.info(id);
    expect(info.pageCount).toBe(3);
    expect(info.pages[0]).toEqual({ width: 612, height: 792, rotation: 0 });
    expect(texts(engine, id)).toEqual(["Page 1", "Page 2", "Page 3"]);
  });

  it("開啟壞檔時丟出固定的中文訊息，不會讓 mupdf 的英文技術訊息（例如 no objects found）外洩（修正 (f) 點）", () => {
    const corrupt = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3, 4, 5]);
    expect(() => engine.open(corrupt)).toThrowError("檔案已損壞或不是有效的 PDF 檔案，無法開啟");
  });

  it("渲染頁面為 RGBA", () => {
    const { id } = engine.open(makePdf(1, [100, 200]));
    const result = engine.render(id, 0, 2);
    expect(result.width).toBe(200);
    expect(result.height).toBe(400);
    expect(result.pixels.length).toBe(200 * 400 * 4);
  });

  it("建立空白文件與從圖片建立", () => {
    const blank = engine.createBlank();
    expect(engine.info(blank).pageCount).toBe(1);
    const fromImages = engine.createFromImages([makePng(96, 48), makePng(10, 10)]);
    const info = engine.info(fromImages);
    expect(info.pageCount).toBe(2);
    expect(info.pages[0].width).toBeCloseTo(72);
    expect(info.pages[0].height).toBeCloseTo(36);
  });
});

describe("頁面操作", () => {
  it("旋轉、刪除、插入、搬移、複製並可復原", () => {
    const { id } = engine.open(makePdf(4));
    engine.rotatePages(id, [0], 90);
    expect(engine.info(id).pages[0].rotation).toBe(90);
    expect(engine.info(id).pages[0].width).toBe(842);

    engine.movePages(id, [0], 3);
    expect(texts(engine, id)).toEqual(["Page 2", "Page 3", "Page 1", "Page 4"]);

    engine.deletePages(id, [1]);
    expect(texts(engine, id)).toEqual(["Page 2", "Page 1", "Page 4"]);

    engine.duplicatePages(id, [0]);
    expect(texts(engine, id)).toEqual(["Page 2", "Page 2", "Page 1", "Page 4"]);

    engine.insertBlankPage(id, 1);
    expect(engine.info(id).pageCount).toBe(5);
    expect(texts(engine, id)[1]).toBe("");

    engine.undo(id);
    engine.undo(id);
    engine.undo(id);
    expect(texts(engine, id)).toEqual(["Page 2", "Page 3", "Page 1", "Page 4"]);
    engine.redo(id);
    expect(texts(engine, id)).toEqual(["Page 2", "Page 1", "Page 4"]);
  });

  it("不能刪除所有頁面", () => {
    const { id } = engine.open(makePdf(2));
    expect(() => engine.deletePages(id, [0, 1])).toThrow("至少");
  });

  it("插入其他文件、合併、擷取與分割", () => {
    const { id } = engine.open(makePdf(2));
    engine.insertDocument(id, 1, makePdf(3));
    expect(texts(engine, id)).toEqual(["Page 1", "Page 1", "Page 2", "Page 3", "Page 2"]);

    const merged = engine.merge([makePdf(1), makePdf(2)]);
    expect(texts(engine, merged)).toEqual(["Page 1", "Page 1", "Page 2"]);

    const extracted = engine.open(engine.extractPages(id, [2, 3])).id;
    expect(texts(engine, extracted)).toEqual(["Page 2", "Page 3"]);

    const parts = engine.splitEvery(id, 2).map((data) => engine.info(engine.open(data).id).pageCount);
    expect(parts).toEqual([2, 2, 1]);
  });
});

describe("註解", () => {
  it("新增、移動、編輯、刪除註解並可復原", () => {
    const { id } = engine.open(makePdf(1));
    const selection = engine.selectText(id, 0, [60, 80], [250, 105]);
    expect(selection.text.trim()).toBe("Page 1");
    engine.addMarkup(id, 0, "Highlight", selection.quads, [1, 1, 0], selection.text);
    const note = engine.addNote(id, 0, [300, 300], "備註內容", [1, 0.8, 0]);
    const text = engine.addFreeText(id, 0, [100, 400], "中文文字方塊", { fontSize: 14, color: [0, 0, 0], bold: false, italic: false });
    engine.addInk(id, 0, [[[10, 10], [50, 60], [90, 20]]], [1, 0, 0], 2);
    engine.addShape(id, 0, "arrow", [100, 100], [200, 150], [0, 0, 1], 2, false);
    engine.addShape(id, 0, "whiteout", [300, 500], [400, 540], [0, 0, 0], 1, false);
    engine.addImage(id, 0, [50, 600, 150, 650], makePng(40, 20), true);

    let annots = engine.annotations(id, 0);
    expect(annots.map((a) => a.type)).toEqual(["Highlight", "Text", "FreeText", "Ink", "Line", "Square", "Stamp"]);
    expect(annots.find((a) => a.type === "Square")?.role).toBe("whiteout");
    expect(annots.find((a) => a.type === "Stamp")?.role).toBe("signature");
    expect(annots.find((a) => a.type === "Line")?.lineEnd).toBe("OpenArrow");

    engine.setContents(id, 0, note, "新的備註");
    engine.moveAnnotation(id, 0, text, 20, 30);
    annots = engine.annotations(id, 0);
    expect(annots.find((a) => a.id === note)?.contents).toBe("新的備註");
    expect(annots.find((a) => a.id === text)?.rect[0]).toBeCloseTo(120, 0);

    engine.deleteAnnotation(id, 0, note);
    expect(engine.annotations(id, 0)).toHaveLength(6);
    engine.undo(id);
    expect(engine.annotations(id, 0)).toHaveLength(7);

    // 存檔後重新開啟，註解仍在
    const reopened = engine.open(engine.save(id)).id;
    expect(engine.annotations(reopened, 0)).toHaveLength(7);
  });

  it("套用遮蓋會移除底下的文字與重疊的註解", () => {
    const { id } = engine.open(makePdf(1));
    const selection = engine.selectText(id, 0, [60, 80], [250, 105]);
    engine.addMarkup(id, 0, "Highlight", selection.quads, [1, 1, 0]);
    engine.addNote(id, 0, [400, 400], "保留", [1, 1, 0]);
    engine.addShape(id, 0, "redact", [60, 70], [250, 110], [0, 0, 0], 1, false);
    expect(engine.redactionCount(id)).toBe(1);
    expect(engine.applyRedactions(id)).toBe(1);
    expect(engine.pageText(id, 0).trim()).toBe("");
    expect(engine.redactionCount(id)).toBe(0);
    expect(engine.annotations(id, 0).map((a) => a.type)).toEqual(["Text"]);
  });

  it("平面化後註解消失但外觀保留", () => {
    const { id } = engine.open(makePdf(1));
    engine.addShape(id, 0, "square", [10, 10], [100, 100], [1, 0, 0], 3, false);
    engine.flatten(id);
    expect(engine.annotations(id, 0)).toHaveLength(0);
    const { pixels, width } = engine.render(id, 0, 1);
    const offset = (50 * width + 10) * 4;
    expect(pixels[offset]).toBeGreaterThan(200);
    expect(pixels[offset + 1]).toBeLessThan(80);
  });
});

describe("浮水印、頁碼與 OCR 文字層", () => {
  it("加入可搜尋的中文浮水印與頁碼，並可移除", () => {
    const { id } = engine.open(makePdf(2));
    engine.addWatermark(id, [0, 1], { text: "機密文件", fontSize: 60, color: [1, 0, 0], opacity: 0.3, angle: 45 });
    engine.addPageNumbers(id, [0, 1], { template: "第 {n} 頁，共 {total} 頁", startAt: 1, position: "bottomCenter", fontSize: 10, color: [0, 0, 0], margin: 30 });
    expect(engine.pageText(id, 0)).toContain("機密文件");
    expect(engine.pageText(id, 1)).toContain("第 2 頁，共 2 頁");
    expect(engine.search(id, "機密").map((h) => h.page)).toEqual([0, 1]);

    // 頁碼位於頁面下方
    const hit = engine.search(id, "共 2 頁")[0];
    expect(hit.quads[0][1]).toBeGreaterThan(780);

    const reopened = engine.open(engine.save(id)).id;
    expect(engine.removeStamps(reopened)).toBe(4);
    expect(engine.pageText(reopened, 0).trim()).toBe("Page 1");
  });

  it("頁碼樣板支援補零、檔名與自訂總頁數（供跨檔案連續編號使用）", () => {
    const { id } = engine.open(makePdf(2));
    engine.addPageNumbers(id, [0, 1], {
      template: "{filename}-{n:4}／共 {total} 頁",
      startAt: 5,
      totalOverride: 20,
      filename: "報告",
      position: "bottomCenter",
      fontSize: 10,
      color: [0, 0, 0],
      margin: 30,
    });
    expect(engine.pageText(id, 0)).toContain("報告-0005／共 20 頁");
    expect(engine.pageText(id, 1)).toContain("報告-0006／共 20 頁");
  });

  it("旋轉頁面上的頁碼仍在畫面下方", () => {
    const { id } = engine.open(makePdf(1));
    engine.rotatePages(id, [0], 90);
    engine.addPageNumbers(id, [0], { template: "{n}", startAt: 1, position: "bottomRight", fontSize: 12, color: [0, 0, 0], margin: 20 });
    const [hit] = engine.search(id, "1").filter((h) => h.context.trim() === "1");
    expect(hit).toBeDefined();
    const info = engine.info(id).pages[0];
    expect(hit.quads[0][0]).toBeGreaterThan(info.width - 60);
    expect(hit.quads[0][1]).toBeGreaterThan(info.height - 60);
  });

  it("英數字與中文混排時，搜尋位置與辨識框一致", () => {
    const { id } = engine.open(makePdf(1));
    engine.applyOcr(id, 0, [{ text: "Hello World", bbox: [100, 300, 400, 330] }]);
    const [hit] = engine.search(id, "world");
    const expectedStart = 100 + (300 * engine.textWidth("Hello ")) / engine.textWidth("Hello World");
    expect(hit.quads[0][0]).toBeCloseTo(expectedStart, -1);
    expect(hit.quads[0][2]).toBeCloseTo(400, -1);

    engine.applyOcr(id, 0, [{ text: "發票 Invoice 2026", bbox: [100, 400, 500, 430] }]);
    const [mixed] = engine.search(id, "2026");
    expect(mixed.quads[0][2]).toBeCloseTo(500, -1);
  });

  it("OCR 隱形文字可搜尋", () => {
    const { id } = engine.open(makePdf(1));
    engine.applyOcr(id, 0, [{ text: "掃描文字 Scanned", bbox: [100, 300, 400, 330] }]);
    const [hit] = engine.search(id, "scanned");
    expect(hit.page).toBe(0);
    expect(hit.quads[0][0]).toBeGreaterThan(180);
    expect(engine.removeStamps(id)).toBe(0);
  });
});

describe("搜尋、書籤、表單與存檔", () => {
  it("不分大小寫搜尋並提供前後文", () => {
    const { id } = engine.open(makePdf(3));
    const hits = engine.search(id, "page 2");
    expect(hits).toHaveLength(1);
    expect(hits[0].page).toBe(1);
    expect(hits[0].context).toContain("Page 2");
  });

  it("新增、重新命名、刪除書籤", () => {
    const { id } = engine.open(makePdf(3));
    engine.addBookmark(id, "第一章", 0);
    engine.addBookmark(id, "第二章", 2);
    let outline = engine.info(id).outline;
    expect(outline.map((o) => [o.title, o.page])).toEqual([["第一章", 0], ["第二章", 2]]);
    engine.renameBookmark(id, [1], "附錄");
    engine.deleteBookmark(id, [0]);
    outline = engine.info(id).outline;
    expect(outline.map((o) => o.title)).toEqual(["附錄"]);
  });

  it("依最上層書籤分割：每個書籤到下一個書籤前一頁為一個檔案，沒涵蓋第 0 頁時自動補上", () => {
    const { id } = engine.open(makePdf(5));
    engine.addBookmark(id, "第二章", 1);
    engine.addBookmark(id, "第四章", 3);
    const parts = engine.splitByBookmarks(id);
    expect(parts).toHaveLength(3);
    expect(texts(engine, engine.open(parts[0]).id)).toEqual(["Page 1"]);
    expect(texts(engine, engine.open(parts[1]).id)).toEqual(["Page 2", "Page 3"]);
    expect(texts(engine, engine.open(parts[2]).id)).toEqual(["Page 4", "Page 5"]);
  });

  it("沒有書籤時，依最上層書籤分割會回傳整份文件作為單一檔案", () => {
    const { id } = engine.open(makePdf(2));
    const parts = engine.splitByBookmarks(id);
    expect(parts).toHaveLength(1);
    expect(texts(engine, engine.open(parts[0]).id)).toEqual(["Page 1", "Page 2"]);
  });

  it("填寫表單（文字、核取方塊、下拉選單），存檔後保留並可平面化", () => {
    const { id } = engine.open(formPdf());
    const [text, check, choice] = engine.widgets(id, 0);
    expect([text.kind, check.kind, choice.kind]).toEqual(["text", "checkbox", "combobox"]);
    expect(choice.options).toEqual(["Red", "Green", "Blue"]);
    engine.setWidgetValue(id, 0, text.id, "王小明 Wang");
    engine.setWidgetValue(id, 0, check.id, null);
    engine.setWidgetValue(id, 0, choice.id, "Green");
    const reopened = engine.open(engine.save(id)).id;
    const saved = engine.widgets(reopened, 0);
    expect(saved.map((w) => w.value)).toEqual(["王小明 Wang", "Yes", "Green"]);
    expect(saved[1].checked).toBe(true);
    engine.flatten(reopened);
    expect(engine.widgets(reopened, 0)).toHaveLength(0);
    expect(engine.pageText(reopened, 0)).toContain("王小明 Wang");
    engine.undo(id);
    engine.undo(id);
    engine.undo(id);
    expect(engine.widgets(id, 0).map((w) => w.value)).toEqual(["", "Off", ""]);
  });

  it("插入受密碼保護的 PDF：需要正確密碼", () => {
    const { id } = engine.open(makePdf(1));
    const locked = engine.save(engine.open(makePdf(2)).id, { userPassword: "pw" });
    expect(() => engine.insertDocument(id, 1, locked, null)).toThrow();
    expect(() => engine.insertDocument(id, 1, locked, "wrong")).toThrow();
    expect(engine.info(id).pageCount).toBe(1);
    expect(engine.insertDocument(id, 1, locked, "pw")).toBe(2);
    expect(texts(engine, engine.open(engine.save(id)).id)).toEqual(["Page 1", "Page 1", "Page 2"]);
  });

  it("加密、解鎖與移除密碼", () => {
    const { id } = engine.open(makePdf(2));
    const encrypted = engine.save(id, { userPassword: "1234" });
    const opened = engine.open(encrypted);
    expect(opened.needsPassword).toBe(true);
    expect(engine.unlock(opened.id, "wrong")).toBe(false);
    expect(engine.unlock(opened.id, "1234")).toBe(true);
    expect(engine.info(opened.id).isEncrypted).toBe(true);
    expect(texts(engine, opened.id)).toEqual(["Page 1", "Page 2"]);

    const plain = engine.open(engine.save(opened.id));
    expect(plain.needsPassword).toBe(false);
    expect(engine.info(plain.id).isEncrypted).toBe(false);
  });

  it("壓縮：影像降採樣、保留文字與方向、檔案可開啟", () => {
    const { id } = engine.open(photoPdf());
    const out = engine.compress(id, "high");
    const outDoc = mupdf.Document.openDocument(out, "application/pdf").asPDF()!;
    let maxW = 0;
    const page = outDoc.loadPage(0) as mupdf.PDFPage;
    page.getObject().getInheritable("Resources").get("XObject").forEach((v: mupdf.PDFObject) => {
      if (v.get("Subtype").asName() === "Image") maxW = Math.max(maxW, v.get("Width").asNumber());
    });
    expect(maxW, "影像應降採樣到約 100dpi（約 694px）").toBeGreaterThan(500);
    expect(maxW).toBeLessThan(1000);
    const re = engine.open(out).id;
    expect(engine.pageText(re, 0)).toContain("Compress Test");
    const { pixels, width } = engine.render(re, 0, 1);
    const at = (x: number, y: number) => Array.from(pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 3));
    expect(at(300, 160)[0]).toBeGreaterThan(at(300, 160)[2]); // 上部偏紅，方向未顛倒
    expect(at(300, 520)[2]).toBeGreaterThan(at(300, 520)[0]); // 下部偏藍
  });

  it("移除密碼與權限限制", () => {
    const { id } = engine.open(makePdf(1));
    const encrypted = engine.save(id, { userPassword: "pw", ownerPassword: "owner" });
    const opened = engine.open(encrypted);
    expect(opened.needsPassword).toBe(true);
    expect(engine.unlock(opened.id, "pw")).toBe(true);
    const plain = engine.open(engine.removeSecurity(opened.id));
    expect(plain.needsPassword).toBe(false);
    expect(engine.info(plain.id).isEncrypted).toBe(false);
    expect(texts(engine, plain.id)).toEqual(["Page 1"]);
  });

  it("匯出圖片與文字", () => {
    const { id } = engine.open(makePdf(2, [72, 72]));
    const png = engine.exportPageImage(id, 0, 144, "png");
    expect([...png.slice(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    const jpeg = engine.exportPageImage(id, 0, 72, "jpeg");
    expect(jpeg[0]).toBe(0xff);
    expect(engine.exportText(id)).toContain("--- 第 2 頁 ---");
  });

  it("壓縮存檔仍可開啟", () => {
    const { id } = engine.open(makePdf(3));
    const reopened = engine.open(engine.save(id, { compress: true })).id;
    expect(engine.info(reopened).pageCount).toBe(3);
  });
});

describe("中繼資料、擷取圖片、移除空白頁", () => {
  let engine: PdfEngine;
  beforeEach(() => { engine = new PdfEngine(); });

  it("讀取、設定中繼資料並可復原、存檔後保留", () => {
    const { id } = engine.open(makePdf(1));
    engine.setMetadata(id, { title: "報告 2026", author: "王小明", subject: "季度", keywords: "財務,PDF" });
    expect(engine.metadata(id).title).toBe("報告 2026");
    expect(engine.metadata(id).author).toBe("王小明");
    const reopened = engine.open(engine.save(id)).id;
    expect(engine.metadata(reopened).keywords).toBe("財務,PDF");
    engine.undo(id);
    expect(engine.metadata(id).title).toBe("");
  });

  it("擷取頁面中的圖片（PNG）", () => {
    const { id } = engine.open(photoPdf(300));
    const images = engine.extractImages(id);
    expect(images).toHaveLength(1);
    expect(images[0].width).toBe(300);
    expect(Array.from(images[0].data.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("移除空白頁（保留有內容或有註解的頁面），可復原", () => {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 20 Tf 72 700 Td (Keep) Tj ET"));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""));
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
    expect(engine.removeBlankPages(id)).toBe(2);
    expect(engine.info(id).pageCount).toBe(1);
    expect(engine.pageText(id, 0).trim()).toBe("Keep");
    engine.undo(id);
    expect(engine.info(id).pageCount).toBe(3);
  });

  it("只有註解的頁面不算空白，也不會移除唯一一頁", () => {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""));
    const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
    engine.addNote(id, 0, [100, 100], "重要", [1, 1, 0]);
    expect(engine.removeBlankPages(id)).toBe(0);
    expect(engine.info(id).pageCount).toBe(1);
  });
});

describe("直接編輯文字", () => {
  const pixel = (engine: PdfEngine, id: number, x: number, y: number) => {
    const { pixels, width } = engine.render(id, 0, 1);
    const o = (Math.round(y) * width + Math.round(x)) * 4;
    return [pixels[o], pixels[o + 1], pixels[o + 2]];
  };

  it("讀取文字行的字型、字級、顏色與位置", () => {
    const { id } = engine.open(makeStyledPdf());
    const lines = engine.textLines(id, 0);
    expect(lines.map((l) => l.text)).toEqual(["Old Title Here", "Second line stays"]);
    const [title] = lines;
    expect(title.fontName).toBe("Times-Bold");
    expect(title).toMatchObject({ size: 24, bold: true, serif: true, mono: false, italic: false });
    expect(title.color[2]).toBeCloseTo(0.6);
    expect(title.origin).toEqual([72, 112]);
    expect(title.userOrigin[1]).toBeCloseTo(730);
    expect(engine.textLineAtUserPoint(id, 0, [100, 735])?.index).toBe(0);
    expect(engine.textLineAt(id, 0, [100, 139])?.index).toBe(1);
    expect(engine.textLineAt(id, 0, [500, 500])).toBeNull();
  });

  it("替換文字：原字形真正移除，背景與其他行保留，可復原", () => {
    const { id } = engine.open(makeStyledPdf());
    const background = pixel(engine, id, 300, 842 - 735);
    engine.replaceTextLine(id, 0, 0, "New Heading");

    const text = engine.pageText(id, 0);
    expect(text).toContain("New Heading");
    expect(text).not.toContain("Old Title");
    expect(text).toContain("Second line stays");
    expect(pixel(engine, id, 300, 842 - 735)).toEqual(background);
    expect(engine.annotations(id, 0)).toHaveLength(0);

    const [edited] = engine.textLines(id, 0);
    expect(edited).toMatchObject({ text: "New Heading", size: 24, fontName: "Times-Bold" });
    expect(edited.origin[0]).toBeCloseTo(72);
    expect(edited.origin[1]).toBeCloseTo(112);
    expect(edited.color[2]).toBeCloseTo(0.6);

    engine.undo(id);
    expect(engine.pageText(id, 0)).toContain("Old Title Here");
  });

  it("可重複編輯同一行、改成中文、刪除整行，並在存檔後保留", () => {
    const { id } = engine.open(makeStyledPdf());
    engine.replaceTextLine(id, 0, 0, "First edit");
    engine.replaceTextLine(id, 0, 0, "第二次修改 Second");
    expect(engine.textLines(id, 0).map((l) => l.text)).toEqual(["第二次修改 Second", "Second line stays"]);

    engine.replaceTextLine(id, 0, 1, "");
    const reopened = engine.open(engine.save(id)).id;
    expect(engine.textLines(reopened, 0).map((l) => l.text)).toEqual(["第二次修改 Second"]);
    expect(engine.removeStamps(reopened)).toBe(0);
  });

  it("依原字型挑選相近的標準字型", () => {
    expect(latinFontFor({ bold: false, italic: false, serif: false, mono: false })).toBe("Helvetica");
    expect(latinFontFor({ bold: true, italic: true, serif: true, mono: false })).toBe("Times-BoldItalic");
    expect(latinFontFor({ bold: false, italic: true, serif: false, mono: true })).toBe("Courier-Oblique");
  });
});

describe("頁面與旋轉", () => {
  it("複製的頁面是獨立的頁面（修改其中一頁不影響複本）", () => {
    const engine = new PdfEngine();
    const { id } = engine.open(makePdf(2));
    engine.duplicatePages(id, [0, 1]);
    expect(engine.info(id).pageCount).toBe(4);
    expect(engine.pageText(id, 1)).toContain("Page 1");
    expect(engine.pageText(id, 3)).toContain("Page 2");
    engine.addNote(id, 0, [100, 100], "只在第一頁", [1, 1, 0]);
    expect(engine.annotations(id, 0)).toHaveLength(1);
    expect(engine.annotations(id, 1)).toHaveLength(0);
    const reopened = engine.open(engine.save(id)).id;
    expect(engine.annotations(reopened, 1)).toHaveLength(0);
    engine.undo(id);
    engine.undo(id);
    expect(engine.info(id).pageCount).toBe(2);
  });

  it("旋轉過的頁面（90°／180°／270°）也能直接修改文字", () => {
    for (const rotation of [90, 180, 270] as const) {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      doc.insertPage(0, doc.addPage([0, 0, 595, 842], rotation, { Font: { F1: font } }, "BT /F1 24 Tf 72 742 Td (Rotated Page) Tj ET BT /F1 12 Tf 72 700 Td (Second line) Tj ET"));
      const engine = new PdfEngine();
      const { id } = engine.open(doc.saveToBuffer("").asUint8Array().slice());
      const lines = engine.textLines(id, 0);
      const target = lines.find((l) => l.text === "Rotated Page")!;
      expect(target, `旋轉 ${rotation}°`).toBeTruthy();
      expect(target.angle).toBe((360 - rotation) % 360);
      engine.replaceTextLine(id, 0, target.index, "Changed 改過");
      const after = engine.textLines(id, 0);
      const changed = after.find((l) => l.text === "Changed 改過")!;
      expect(changed.angle).toBe(target.angle);
      // 寫在原本的位置
      expect(Math.abs(changed.origin[0] - target.origin[0]) + Math.abs(changed.origin[1] - target.origin[1])).toBeLessThan(2);
      expect(after.some((l) => l.text === "Second line")).toBe(true);
    }
  });

  it("旋轉過的頁面上，文字方塊與圖片在畫面上是正的", () => {
    // 左半紅、右半藍的圖片
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 80, 20], false);
    const px = pixmap.getPixels();
    for (let i = 0; i < 80 * 20; i++) px.set((i % 80) < 40 ? [255, 0, 0] : [0, 0, 255], i * 3);
    const png = pixmap.asPNG().slice();
    for (const rotation of [0, 90, 180, 270]) {
      const engine = new PdfEngine();
      const { id } = engine.open(makePdf(1));
      if (rotation) engine.rotatePages(id, [0], rotation);
      const box = engine.addFreeText(id, 0, [100, 150], "Upright Text", { fontSize: 20, color: [0, 0, 0], bold: false, italic: false });
      const image = engine.addImage(id, 0, [100, 350, 300, 400], png, true);
      engine.moveAnnotation(id, 0, image, 10, 10);
      engine.updateFreeText(id, 0, box, "Upright Again", { fontSize: 20, color: [0, 0, 0], bold: false, italic: false });
      const rect = engine.annotations(id, 0).find((a) => a.id === image)!.rect;
      expect(rect.map(Math.round), `旋轉 ${rotation}°`).toEqual([110, 360, 310, 410]);

      const { pixels, width } = engine.render(id, 0, 1);
      const at = (x: number, y: number) => Array.from(pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 3));
      expect(at(150, 385), `旋轉 ${rotation}°`).toEqual([255, 0, 0]);
      expect(at(270, 385), `旋轉 ${rotation}°`).toEqual([0, 0, 255]);

      // 平面化後文字方塊的文字是水平的
      engine.flatten(id);
      const lines = engine.textLines(id, 0);
      expect(lines.find((l) => l.text === "Upright Again")?.angle, `旋轉 ${rotation}°`).toBe(0);
    }
  });
});
