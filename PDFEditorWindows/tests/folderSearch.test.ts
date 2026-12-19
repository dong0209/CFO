import { describe, expect, it } from "vitest";
import { createEmptyIndex, type FolderIndex, planReindex, pruneRemovedFiles, searchFolderIndex, summarizeScannedPages } from "../src/engine/folderSearch";

function sampleIndex(): FolderIndex {
  return {
    root: "/docs",
    updatedAt: 0,
    files: {
      "/docs/a.pdf": {
        mtimeMs: 1000,
        size: 10,
        pages: [
          { page: 0, text: "第一季營收報告，總金額為 12300 元整。", source: "text" },
          { page: 1, text: "備註：本頁無關鍵內容。", source: "text" },
        ],
        scannedPages: [],
      },
      "/docs/sub/b.pdf": {
        mtimeMs: 2000,
        size: 20,
        pages: [{ page: 0, text: "合約編號 A-100，營收分配如下。", source: "ocr" }],
        scannedPages: [],
      },
    },
  };
}

describe("planReindex", () => {
  it("索引中沒有這個檔案時整份重新索引", () => {
    expect(planReindex(undefined, { path: "x", mtimeMs: 1, size: 1 }, false)).toEqual({ full: true, ocrPages: [] });
  });

  it("檔案大小或修改時間改變時整份重新索引", () => {
    const existing = { mtimeMs: 1000, size: 10, pages: [], scannedPages: [] };
    expect(planReindex(existing, { path: "x", mtimeMs: 1000, size: 10 }, false)).toEqual({ full: false, ocrPages: [] });
    expect(planReindex(existing, { path: "x", mtimeMs: 2000, size: 10 }, false).full).toBe(true);
    expect(planReindex(existing, { path: "x", mtimeMs: 1000, size: 99 }, false).full).toBe(true);
  });

  it("檔案沒變、但這次才勾選 OCR 時，只補做還沒處理過的掃描頁，不整份重新索引（第 1 點）", () => {
    // 這是讀程式碼發現的問題：舊的 needsReindex 只看檔案大小／修改時間，第一次沒勾 OCR 建立索引後，
    // 之後勾選 OCR 再按「更新索引」，因為檔案本身沒變，掃描頁會被永遠跳過、永遠不會被索引到。
    const existing = { mtimeMs: 1000, size: 10, pages: [{ page: 0, text: "正常頁", source: "text" as const }], scannedPages: [1, 2] };
    const plan = planReindex(existing, { path: "x", mtimeMs: 1000, size: 10 }, true);
    expect(plan.full).toBe(false);
    expect(plan.ocrPages).toEqual([1, 2]);
  });

  it("檔案沒變、也沒有剩餘掃描頁時（或沒勾 OCR）不需要做任何事", () => {
    const existing = { mtimeMs: 1000, size: 10, pages: [], scannedPages: [1] };
    expect(planReindex(existing, { path: "x", mtimeMs: 1000, size: 10 }, false)).toEqual({ full: false, ocrPages: [] });
    const noScanned = { mtimeMs: 1000, size: 10, pages: [], scannedPages: [] };
    expect(planReindex(noScanned, { path: "x", mtimeMs: 1000, size: 10 }, true)).toEqual({ full: false, ocrPages: [] });
  });
});

describe("pruneRemovedFiles", () => {
  it("移除已經不存在（被刪除或搬移）的檔案，保留仍存在的", () => {
    const index = sampleIndex();
    const pruned = pruneRemovedFiles(index, ["/docs/a.pdf"]);
    expect(Object.keys(pruned.files)).toEqual(["/docs/a.pdf"]);
  });

  it("讀取失敗的子資料夾（例如中斷連線的網路磁碟機）底下的舊索引要保留，不能被當成「已刪除」清掉（第 3 點）", () => {
    // 這是讀程式碼發現的問題：舊版只要這次掃描不到就視為已刪除，網路磁碟機斷線時會把那個資料夾
    // 底下所有檔案的索引內容整個刪掉，下次連回來還要整個重建。
    const index = sampleIndex();
    const pruned = pruneRemovedFiles(index, ["/docs/a.pdf"], ["/docs/sub"]);
    expect(Object.keys(pruned.files).sort()).toEqual(["/docs/a.pdf", "/docs/sub/b.pdf"]);
  });
});

describe("summarizeScannedPages（第 2 點）", () => {
  it("統計還有哪些檔案、幾頁是掃描檔尚未納入索引", () => {
    const index = sampleIndex();
    index.files["/docs/a.pdf"].scannedPages = [2, 3];
    index.files["/docs/sub/b.pdf"].scannedPages = [1];
    const summary = summarizeScannedPages(index);
    expect(summary.fileCount).toBe(2);
    expect(summary.pageCount).toBe(3);
    expect(summary.files.sort()).toEqual(["/docs/a.pdf", "/docs/sub/b.pdf"]);
  });

  it("沒有掃描頁時回報 0", () => {
    expect(summarizeScannedPages(sampleIndex())).toEqual({ fileCount: 0, pageCount: 0, files: [] });
  });
});

describe("searchFolderIndex", () => {
  it("找到包含關鍵字的頁面，附上檔名、頁碼與前後文", () => {
    const hits = searchFolderIndex(sampleIndex(), "營收");
    expect(hits.length).toBe(2);
    expect(hits.some((h) => h.path === "/docs/a.pdf" && h.page === 0)).toBe(true);
    expect(hits.some((h) => h.path === "/docs/sub/b.pdf" && h.page === 0)).toBe(true);
    expect(hits.every((h) => h.context.includes("營收"))).toBe(true);
  });

  it("多個關鍵字（以空白分隔）須同時出現在同一頁才算命中", () => {
    const hits = searchFolderIndex(sampleIndex(), "營收 12300");
    expect(hits).toHaveLength(1);
    expect(hits[0].path).toBe("/docs/a.pdf");
    expect(hits[0].page).toBe(0);
  });

  it("搜尋不分大小寫", () => {
    const index: FolderIndex = {
      root: "/docs",
      updatedAt: 0,
      files: { "/docs/c.pdf": { mtimeMs: 1, size: 1, pages: [{ page: 0, text: "Invoice Number ABC123", source: "text" }], scannedPages: [] } },
    };
    expect(searchFolderIndex(index, "invoice")).toHaveLength(1);
    expect(searchFolderIndex(index, "ABC123")).toHaveLength(1);
  });

  it("沒有關鍵字（空字串）回傳空陣列", () => {
    expect(searchFolderIndex(sampleIndex(), "   ")).toEqual([]);
  });

  it("找不到任何命中時回傳空陣列", () => {
    expect(searchFolderIndex(sampleIndex(), "不存在的關鍵字xyz")).toEqual([]);
  });

  it("中文字詞中間被換行拆開時仍要找得到（第 5 點）", () => {
    // 這是讀程式碼發現的問題：舊版只用 includes 比對原始文字，PDF 斷行常常切在詞中間，
    // 導致「營收報告」被拆成「營收\n報告」就搜不到。
    const index: FolderIndex = {
      root: "/docs",
      updatedAt: 0,
      files: { "/docs/d.pdf": { mtimeMs: 1, size: 1, pages: [{ page: 0, text: "本季營收\n報告已完成", source: "text" }], scannedPages: [] } },
    };
    expect(searchFolderIndex(index, "營收報告")).toHaveLength(1);
  });

  it("全形數字／英文字母要視為與半形相同（第 5 點）", () => {
    const index: FolderIndex = {
      root: "/docs",
      updatedAt: 0,
      files: { "/docs/e.pdf": { mtimeMs: 1, size: 1, pages: [{ page: 0, text: "金額 １２３００ 元 ＡＢＣ 公司", source: "text" }], scannedPages: [] } },
    };
    expect(searchFolderIndex(index, "12300")).toHaveLength(1);
    expect(searchFolderIndex(index, "ABC")).toHaveLength(1);
  });
});

describe("createEmptyIndex", () => {
  it("建立空索引，root 正確、檔案清單為空", () => {
    const index = createEmptyIndex("/docs");
    expect(index.root).toBe("/docs");
    expect(index.files).toEqual({});
  });
});
