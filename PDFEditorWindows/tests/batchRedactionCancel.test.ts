import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/engine", () => ({
  engine: {
    imageRectsOnPage: vi.fn(async (_id: number, _page: number) => [
      [0, 0, 10, 10],
      [20, 20, 30, 30],
    ].map((r) => r)),
  },
}));

vi.mock("../src/lib/ocr", () => ({
  recognizeRegion: vi.fn(async () => [{ text: "機密資料", bbox: [0, 0, 10, 10] }]),
}));

vi.mock("../src/components/Modal", () => ({
  alertDialog: vi.fn(),
  confirmDialog: vi.fn(),
  hasOpenModal: vi.fn(() => false),
  prompt: vi.fn(),
}));

vi.mock("../src/lib/api", () => ({ api: vi.fn() }));

describe("批次塗黑「也用 OCR 檢查圖片內文字」中途取消要立即停止（第 (c) 點）", () => {
  it("取消後不會再對後續的圖片範圍做 OCR", async () => {
    const { cancelBatch, resetBatchCancel, scanImageTextForRedaction } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    resetBatchCancel();
    (recognizeRegion as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      cancelBatch(); // 模擬使用者在第一個圖片範圍 OCR 完成的當下按下取消
      return [{ text: "機密資料", bbox: [0, 0, 10, 10] }];
    });
    const rule = { id: "kw", kind: "keyword" as const, keyword: "機密", label: "機密" };
    await scanImageTextForRedaction(1, [0, 1, 2], [rule]);
    // 兩頁各有 2 個圖片範圍：取消後應該只處理完第一個範圍就停止，不會跑完所有頁面與範圍
    expect(recognizeRegion).toHaveBeenCalledTimes(1);
  });

  it("沒有取消時會正常處理完所有頁面與圖片範圍", async () => {
    const { resetBatchCancel, scanImageTextForRedaction } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    resetBatchCancel();
    (recognizeRegion as ReturnType<typeof vi.fn>).mockClear();
    const rule = { id: "kw", kind: "keyword" as const, keyword: "機密", label: "機密" };
    const matches = await scanImageTextForRedaction(1, [0, 1], [rule]);
    expect(recognizeRegion).toHaveBeenCalledTimes(4); // 2 頁 × 2 個圖片範圍
    expect(matches.length).toBeGreaterThan(0);
  });
});
