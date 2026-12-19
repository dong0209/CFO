import { describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf, makeScannedPdf } from "./helpers";

describe("PdfEngine.pageRect（掃描頁整頁 OCR 的範圍）", () => {
  it("回傳整頁的邊界，頁面大小與文件一致", () => {
    const engine = new PdfEngine();
    const { id } = engine.open(makePdf(2, [300, 400]));
    const rect = engine.pageRect(id, 1);
    expect(rect[2] - rect[0]).toBeCloseTo(300, 0);
    expect(rect[3] - rect[1]).toBeCloseTo(400, 0);
  });

  it("掃描頁也能取得整頁範圍", () => {
    const engine = new PdfEngine();
    const { id } = engine.open(makeScannedPdf());
    const rect = engine.pageRect(id, 0);
    expect(rect[2]).toBeGreaterThan(rect[0]);
    expect(rect[3]).toBeGreaterThan(rect[1]);
  });
});
