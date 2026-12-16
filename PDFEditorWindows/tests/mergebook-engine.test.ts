import * as mupdf from "mupdf";
import { beforeEach, describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import type { MergeBookOptions } from "../src/engine/types";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

/** 建立一份含 `pages` 頁文字與一個指向最後一頁的書籤的 PDF。 */
function docWithBookmark(label: string, pages: number, bookmarkTitle: string): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  for (let i = 1; i <= pages; i++) {
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 24 Tf 72 700 Td (${label}${i}) Tj ET`));
  }
  const uri = doc.formatLinkURI({ type: "Fit", chapter: 0, page: pages - 1, x: 0, y: 0, width: 0, height: 0, zoom: 0 });
  doc.outlineIterator().insert({ title: bookmarkTitle, uri, open: true });
  return doc.saveToBuffer("").asUint8Array().slice();
}

function encryptedDoc(): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 24 Tf 72 700 Td (Secret) Tj ET"));
  return doc.saveToBuffer("encrypt=aes-256,user-password=secret,owner-password=secret").asUint8Array().slice();
}

const NONE: MergeBookOptions = { cover: false, coverTitle: "", dividers: false, toc: false, pageNumbers: false };

describe("合併成冊", () => {
  it("依序合併，書籤降一層保留在以檔名命名的項目底下", () => {
    const dataA = docWithBookmark("A", 2, "A 的章節");
    const dataB = docWithBookmark("B", 1, "B 的章節");
    const id = engine.mergeIntoBook(
      [{ data: dataA, password: null, title: "文件 A" }, { data: dataB, password: null, title: "文件 B" }],
      NONE,
    );
    const info = engine.info(id);
    expect(info.pageCount).toBe(3);
    expect(info.outline.map((o) => [o.title, o.page])).toEqual([["文件 A", 0], ["文件 B", 2]]);
    expect(info.outline[0].children.map((c) => [c.title, c.page])).toEqual([["A 的章節", 1]]);
    expect(info.outline[1].children.map((c) => [c.title, c.page])).toEqual([["B 的章節", 2]]);
    expect(engine.pageText(id, 0).trim()).toBe("A1");
    expect(engine.pageText(id, 2).trim()).toBe("B1");
  });

  it("加密的檔案需要密碼，密碼錯誤會丟出錯誤而不是悄悄略過", () => {
    const encrypted = encryptedDoc();
    expect(() => engine.mergeIntoBook([{ data: encrypted, password: "wrong", title: "機密" }], NONE)).toThrow();
    const id = engine.mergeIntoBook([{ data: encrypted, password: "secret", title: "機密" }], NONE);
    expect(engine.pageText(id, 0)).toContain("Secret");
  });

  it("封面、分隔頁、目錄與連續頁碼", () => {
    const dataA = docWithBookmark("A", 2, "A 的章節");
    const dataB = docWithBookmark("B", 1, "B 的章節");
    const options: MergeBookOptions = { cover: true, coverTitle: "年度報告", dividers: true, toc: true, pageNumbers: true };
    const id = engine.mergeIntoBook(
      [{ data: dataA, password: null, title: "文件 A" }, { data: dataB, password: null, title: "文件 B" }],
      options,
    );
    const info = engine.info(id);
    // 封面(1) + 目錄(1) + [分隔(1)+內容(2)] + [分隔(1)+內容(1)] = 7 頁
    expect(info.pageCount).toBe(7);
    expect(engine.pageText(id, 0)).toContain("年度報告");
    expect(engine.pageText(id, 1)).toContain("目錄");
    expect(engine.pageText(id, 1)).toContain("文件 A");
    expect(engine.pageText(id, 1)).toContain("文件 B");
    expect(engine.pageText(id, 2)).toContain("文件 A"); // 分隔頁
    expect(engine.pageText(id, 3)).toContain("A1");
    expect(engine.pageText(id, 4)).toContain("A2");
    expect(engine.pageText(id, 5)).toContain("文件 B"); // 分隔頁
    expect(engine.pageText(id, 6)).toContain("B1");

    // 書籤指向各自的分隔頁
    expect(info.outline.map((o) => [o.title, o.page])).toEqual([["文件 A", 2], ["文件 B", 5]]);

    // 頁碼：封面不編號，之後每頁連號；共 6 個編號頁（扣掉封面）
    expect(engine.pageText(id, 1)).toMatch(/1\s*\/\s*6/);
    expect(engine.pageText(id, 6)).toMatch(/6\s*\/\s*6/);

    // 目錄頁上有可點擊的連結，指向各檔案的分隔頁
    const page = mupdf.Document.openDocument(engine.save(id), "application/pdf").loadPage(1) as mupdf.PDFPage;
    const uris = page.getLinks().map((l) => l.getURI());
    expect(uris).toHaveLength(2);
  });
});
