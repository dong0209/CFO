import { beforeEach, describe, expect, it, vi } from "vitest";

const { files, engineMock, modal } = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  engineMock: {
    open: vi.fn(async () => ({ id: 7, needsPassword: false })),
    close: vi.fn(async () => {}),
    imageRectsOnPage: vi.fn(async () => [[0, 0, 10, 10]]),
    pageRect: vi.fn(async () => [0, 0, 612, 792]),
    findRedactionMatches: vi.fn(),
  },
  modal: {
    alertDialog: vi.fn(async (..._args: unknown[]) => {}),
    showModal: vi.fn(async (..._args: unknown[]) => null),
    confirmDialog: vi.fn(),
    hasOpenModal: vi.fn(() => false),
    prompt: vi.fn(),
    Dialog: () => null,
  },
}));

vi.mock("../src/lib/engine", () => ({ engine: engineMock }));
vi.mock("../src/lib/ocr", () => ({
  recognizeRegion: vi.fn(async () => [{ text: "客戶機密資料", bbox: [10, 20, 90, 40] }]),
}));

vi.mock("../src/components/Modal", () => modal);
vi.mock("../src/lib/api", () => ({
  api: () => ({
    readFile: async (path: string) => ({ path, name: path, data: files.get(path) ?? new Uint8Array() }),
    ensureFolder: vi.fn(),
    writeFiles: vi.fn(),
  }),
}));

const rule = { id: "kw", kind: "keyword" as const, keyword: "機密", label: "機密" };

describe("批次塗黑：掃描頁（整頁圖片）的 OCR（問題 2）", () => {
  beforeEach(async () => {
    const { resetBatchCancel } = await import("../src/state/actions");
    resetBatchCancel();
    const { recognizeRegion } = await import("../src/lib/ocr");
    (recognizeRegion as ReturnType<typeof vi.fn>).mockClear();
    engineMock.pageRect.mockClear();
    modal.alertDialog.mockClear();
    modal.showModal.mockClear();
  });

  it("對整頁做 OCR，命中以辨識到的文字外框為範圍，並標示為已完成", async () => {
    const { scanWholePagesForRedaction } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    const result = await scanWholePagesForRedaction(7, [0, 2], [rule]);
    expect(engineMock.pageRect).toHaveBeenCalledTimes(2);
    expect(recognizeRegion).toHaveBeenCalledWith(7, 0, [0, 0, 612, 792]);
    expect(result.donePages).toEqual([0, 2]);
    expect(result.failedPages).toEqual([]);
    expect(result.matches).toHaveLength(2);
    expect(result.matches[0]).toMatchObject({ source: "image", page: 0, text: "機密", rect: [10, 20, 90, 40] });
    expect(result.matches[1].page).toBe(2);
  });

  it("單頁辨識失敗只記錄原因，其他頁繼續，失敗頁不算完成", async () => {
    const { scanWholePagesForRedaction } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    (recognizeRegion as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("辨識引擎載入失敗");
    });
    const result = await scanWholePagesForRedaction(7, [0, 1], [rule]);
    expect(result.failedPages).toEqual([{ page: 0, reason: "辨識引擎載入失敗" }]);
    expect(result.donePages).toEqual([1]);
    expect(result.matches).toHaveLength(1);
  });

  it("取消後立即停止，被取消的那一頁不算完成", async () => {
    const { scanWholePagesForRedaction, cancelBatch } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    (recognizeRegion as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      cancelBatch();
      return [{ text: "機密", bbox: [0, 0, 1, 1] }];
    });
    const result = await scanWholePagesForRedaction(7, [0, 1, 2], [rule]);
    expect(recognizeRegion).toHaveBeenCalledTimes(1);
    expect(result.donePages).toEqual([]);
  });

  it("uncheckedScannedPages / uncheckedImagePages 只列出沒有辨識完成的頁面", async () => {
    const { uncheckedScannedPages, uncheckedImagePages } = await import("../src/state/actions");
    expect(uncheckedScannedPages({ scannedPages: [0, 1, 2], ocrDonePages: [1] })).toEqual([0, 2]);
    expect(uncheckedScannedPages({ scannedPages: [0], ocrDonePages: undefined })).toEqual([0]);
    expect(uncheckedImagePages({ imagePages: [3, 4], ocrDonePages: [3, 4] })).toEqual([]);
  });
});

describe("批次塗黑：OCR 中途取消不顯示不完整的結果（問題 1）", () => {
  beforeEach(async () => {
    const { resetBatchCancel } = await import("../src/state/actions");
    resetBatchCancel();
    modal.alertDialog.mockClear();
    modal.showModal.mockClear();
    files.set("/a/圖文大檔_1.pdf", new Uint8Array([1]));
    engineMock.findRedactionMatches.mockReset();
    engineMock.findRedactionMatches.mockResolvedValue({
      matches: [], scannedPages: [0], pageCount: 1, imagePages: [],
    });
  });

  it("OCR 階段被取消：只顯示「已取消、未完成」，不開檢視清單，也不說「已用 OCR 辨識」", async () => {
    const { cancelBatch } = await import("../src/state/actions");
    const { recognizeRegion } = await import("../src/lib/ocr");
    (recognizeRegion as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      cancelBatch();
      return [{ text: "機密", bbox: [0, 0, 1, 1] }];
    });
    const { runBatchRedact } = await import("../src/components/dialogs/BatchRedactionReviewDialog");
    await runBatchRedact(["/a/圖文大檔_1.pdf"], "/out", [rule], true);
    expect(modal.showModal).not.toHaveBeenCalled();
    expect(modal.alertDialog).toHaveBeenCalledTimes(1);
    const text = String((modal.alertDialog.mock.calls[0] as unknown[])[1]);
    expect(text).toContain("已取消");
    expect(text).not.toContain("已用 OCR 辨識");
  });

  it("勾 OCR 的純掃描檔會被辨識並進入檢視清單", async () => {
    const { runBatchRedact } = await import("../src/components/dialogs/BatchRedactionReviewDialog");
    await runBatchRedact(["/a/圖文大檔_1.pdf"], "/out", [rule], true);
    expect(engineMock.pageRect).toHaveBeenCalled();
    expect(modal.showModal).toHaveBeenCalledTimes(1);
  });

  it("沒勾 OCR 時，掃描頁仍明確列為尚未檢查，不做 OCR", async () => {
    const { runBatchRedact } = await import("../src/components/dialogs/BatchRedactionReviewDialog");
    await runBatchRedact(["/a/圖文大檔_1.pdf"], "/out", [rule], false);
    expect(engineMock.pageRect).not.toHaveBeenCalled();
    const text = String((modal.alertDialog.mock.calls[0] as unknown[])[1]);
    expect(text).toContain("尚未檢查");
  });
});
