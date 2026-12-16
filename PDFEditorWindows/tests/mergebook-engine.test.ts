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

/** 建立一份只有一頁、內容為 `label` 的最小 PDF（不含書籤），用來測試大量檔案時的目錄分頁。 */
function tinyDoc(label: string): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 24 Tf 72 700 Td (${label}) Tj ET`));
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

    // 目錄頁上寫的頁碼必須與該頁頁底實際印出的頁碼一致（曾經目錄多印了 1，這裡鎖住正確行為）
    expect(engine.pageText(id, 1)).toMatch(/文件 A\s*2/);
    expect(engine.pageText(id, 2)).toMatch(/2\s*\/\s*6/); // 文件 A 的分隔頁（目錄標的頁）
    expect(engine.pageText(id, 1)).toMatch(/文件 B\s*5/);
    expect(engine.pageText(id, 5)).toMatch(/5\s*\/\s*6/); // 文件 B 的分隔頁（目錄標的頁）

    // 目錄頁上有可點擊的連結，指向各檔案的分隔頁
    const page = mupdf.Document.openDocument(engine.save(id), "application/pdf").loadPage(1) as mupdf.PDFPage;
    const uris = page.getLinks().map((l) => l.getURI());
    expect(uris).toHaveLength(2);
  });

  it("目錄放不下一頁時自動增加頁數，頁碼與連結一併重算，點選仍會跳到正確頁面", () => {
    const items = Array.from({ length: 32 }, (_, i) => ({ data: tinyDoc(`內容${i + 1}`), password: null, title: `文件${i + 1}` }));
    const options: MergeBookOptions = { cover: false, coverTitle: "", dividers: false, toc: true, pageNumbers: true };
    const id = engine.mergeIntoBook(items, options);
    const info = engine.info(id);

    // 目錄應自動分成多頁：找出目錄頁數（第一個出現「文件1」內容而非目錄的頁之前）
    let tocPageCount = 0;
    while (engine.pageText(id, tocPageCount).includes("目錄")) tocPageCount++;
    expect(tocPageCount).toBeGreaterThan(1);
    expect(info.pageCount).toBe(tocPageCount + 32);

    // 目錄項目依序分配到各目錄頁，不會重複也不會漏掉；每個項目印出的頁碼與該檔案內容頁的頁底頁碼一致
    for (let i = 0; i < 32; i++) {
      const contentPage = tocPageCount + i;
      const expectedNumber = contentPage + 1; // 沒有封面，頁碼從 1 開始
      const tocText = Array.from({ length: tocPageCount }, (_, p) => engine.pageText(id, p)).join("\n");
      expect(tocText).toMatch(new RegExp(`文件${i + 1}\\s*${expectedNumber}(?!\\d)`));
      expect(engine.pageText(id, contentPage)).toMatch(new RegExp(`${expectedNumber}\\s*/\\s*${tocPageCount + 32}`));
    }

    // 第一個目錄頁沒有超出容量的項目、最後一個目錄頁才看得到最後一個檔案
    expect(engine.pageText(id, 0)).not.toContain("文件32");
    expect(engine.pageText(id, tocPageCount - 1)).toContain("文件32");

    // 所有目錄頁的連結總數等於檔案數，且點進去仍是各自正確的內容頁（未被改壞）
    const saved = mupdf.Document.openDocument(engine.save(id), "application/pdf");
    let totalLinks = 0;
    for (let p = 0; p < tocPageCount; p++) totalLinks += (saved.loadPage(p) as mupdf.PDFPage).getLinks().length;
    expect(totalLinks).toBe(32);
    const firstLink = (saved.loadPage(0) as mupdf.PDFPage).getLinks()[0];
    expect(saved.resolveLink(firstLink.getURI())).toBe(tocPageCount); // 第一個項目「文件1」指向第一個內容頁
  });
});
