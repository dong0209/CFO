import { describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf, makeScannedPdf, makeStyledPdf } from "./helpers";

describe("exportDocxPages", () => {
  it("每頁回傳文字行，含粗體／斜體資訊", () => {
    const engine = new PdfEngine();
    const id = engine.open(makeStyledPdf()).id;
    const pages = engine.exportDocxPages(id);
    expect(pages).toHaveLength(1);
    expect(pages[0].hasText).toBe(true);
    const texts = pages[0].lines.map((l) => l.text);
    expect(texts.some((t) => t.includes("Old Title Here"))).toBe(true);
    expect(texts.some((t) => t.includes("Second") && t.includes("line stays"))).toBe(true);
    const title = pages[0].lines.find((l) => l.text.includes("Old Title Here"));
    expect(title?.bold).toBe(true);
    const body = pages[0].lines.find((l) => l.text.includes("Second"));
    expect(body?.bold).toBe(false);
  });

  it("多頁文件依序回傳每一頁", () => {
    const engine = new PdfEngine();
    const id = engine.open(makePdf(3)).id;
    const pages = engine.exportDocxPages(id);
    expect(pages).toHaveLength(3);
    pages.forEach((page, i) => {
      expect(page.hasText).toBe(true);
      expect(page.lines.map((l) => l.text).join(" ")).toContain(`Page ${i + 1}`);
    });
  });

  it("沒有文字層的頁面（掃描檔）回傳 hasText: false", () => {
    const engine = new PdfEngine();
    const id = engine.open(makeScannedPdf()).id;
    const pages = engine.exportDocxPages(id);
    expect(pages).toHaveLength(1);
    expect(pages[0].hasText).toBe(false);
    expect(pages[0].lines).toEqual([]);
  });
});
