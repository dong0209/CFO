import { describe, expect, it } from "vitest";
import { createEmptyIndex, type FolderIndex, needsReindex, pruneRemovedFiles, searchFolderIndex } from "../src/engine/folderSearch";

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
      },
      "/docs/sub/b.pdf": {
        mtimeMs: 2000,
        size: 20,
        pages: [{ page: 0, text: "合約編號 A-100，營收分配如下。", source: "ocr" }],
      },
    },
  };
}

describe("needsReindex", () => {
  it("索引中沒有這個檔案時需要重新索引", () => {
    expect(needsReindex(undefined, { path: "x", mtimeMs: 1, size: 1 })).toBe(true);
  });
  it("檔案大小或修改時間改變時需要重新索引", () => {
    const existing = { mtimeMs: 1000, size: 10, pages: [] };
    expect(needsReindex(existing, { path: "x", mtimeMs: 1000, size: 10 })).toBe(false);
    expect(needsReindex(existing, { path: "x", mtimeMs: 2000, size: 10 })).toBe(true);
    expect(needsReindex(existing, { path: "x", mtimeMs: 1000, size: 99 })).toBe(true);
  });
});

describe("pruneRemovedFiles", () => {
  it("移除已經不存在（被刪除或搬移）的檔案，保留仍存在的", () => {
    const index = sampleIndex();
    const pruned = pruneRemovedFiles(index, ["/docs/a.pdf"]);
    expect(Object.keys(pruned.files)).toEqual(["/docs/a.pdf"]);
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
      files: { "/docs/c.pdf": { mtimeMs: 1, size: 1, pages: [{ page: 0, text: "Invoice Number ABC123", source: "text" }] } },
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
});

describe("createEmptyIndex", () => {
  it("建立空索引，root 正確、檔案清單為空", () => {
    const index = createEmptyIndex("/docs");
    expect(index.root).toBe("/docs");
    expect(index.files).toEqual({});
  });
});
