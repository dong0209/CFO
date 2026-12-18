import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, unknown>();

vi.mock("../src/lib/api", () => ({
  api: () => ({
    listPdfsRecursive: async () => ({ files: [{ path: "/docs/多頁掃描檔.pdf", mtimeMs: 1, size: 100 }], errors: [], errorDirs: [] }),
    readFile: async (path: string) => ({ path, name: "多頁掃描檔.pdf", data: new Uint8Array() }),
    searchIndex: {
      get: async () => null,
      put: async (_root: string, index: unknown) => { files.set("saved", index); },
    },
  }),
}));

vi.mock("../src/lib/engine", () => ({
  engine: {
    open: async () => ({ id: 1, needsPassword: false }),
    info: async () => ({ pageCount: 3 }),
    hasText: async () => false, // 強制每一頁都要走 OCR 路徑
    pageText: async () => "辨識出的文字",
    close: async () => {},
  },
}));

vi.mock("../src/lib/ocr", () => ({
  ocrPages: vi.fn(async () => ({ targets: [0] })),
}));

describe("資料夾全文搜尋建立索引：單一檔案 OCR 中途取消要立即停止（第 (d) 點）", () => {
  beforeEach(() => {
    files.clear();
  });

  it("取消後不會再對這個檔案剩下的頁面做 OCR", async () => {
    const { buildFolderIndex, cancelFolderIndexBuild } = await import("../src/state/folderSearchActions");
    const { ocrPages } = await import("../src/lib/ocr");
    (ocrPages as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      cancelFolderIndexBuild(); // 模擬使用者在第一頁 OCR 完成的當下按下取消
      return { targets: [0] };
    });
    const result = await buildFolderIndex("/docs", true, "chi_tra");
    // 這份文件有 3 頁都要 OCR，取消後應該只做完第一頁就停止，不會跑完剩下 2 頁
    expect(ocrPages).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(true);
  });

  it("沒有取消時會正常處理完所有頁面", async () => {
    const { buildFolderIndex } = await import("../src/state/folderSearchActions");
    const { ocrPages } = await import("../src/lib/ocr");
    (ocrPages as ReturnType<typeof vi.fn>).mockClear();
    const result = await buildFolderIndex("/docs", true, "chi_tra");
    expect(ocrPages).toHaveBeenCalledTimes(3);
    expect(result.cancelled).toBe(false);
    expect(result.index.files["/docs/多頁掃描檔.pdf"]?.pages).toHaveLength(3);
  });
});
