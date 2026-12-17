import { describe, expect, it } from "vitest";
import {
  buildCsv, buildGrid, classifyCellText, concatGrids, detectColumnBoundaries, type EditedCells, mergeColumns, mergeRows, remapEditsForMergeColumns,
  remapEditsForSplitColumn, splitColumn,
} from "../src/engine/tableExtract";
import type { TableLine } from "../src/engine/types";

describe("儲存格判讀", () => {
  it("一般數字：千分位、負數括號、百分比、貨幣符號", () => {
    expect(classifyCellText("1,234")).toMatchObject({ kind: "number", value: 1234, format: "plain" });
    expect(classifyCellText("(1,234)")).toMatchObject({ kind: "number", value: -1234, format: "plain" });
    expect(classifyCellText("-500")).toMatchObject({ kind: "number", value: -500 });
    expect(classifyCellText("12.5%")).toMatchObject({ kind: "number", value: 0.125, format: "percent" });
    expect(classifyCellText("$1,000")).toMatchObject({ kind: "number", value: 1000, format: "currency" });
    expect(classifyCellText("NT$2,500")).toMatchObject({ kind: "number", value: 2500, format: "currency" });
    expect(classifyCellText("300元")).toMatchObject({ kind: "number", value: 300, format: "currency" });
  });

  it("帳號、統編等含前導零或分隔符號的號碼維持文字", () => {
    expect(classifyCellText("0912345678")).toMatchObject({ kind: "text", text: "0912345678" });
    expect(classifyCellText("04595257")).toMatchObject({ kind: "text" }); // 8 碼統編
    expect(classifyCellText("0912-345-678")).toMatchObject({ kind: "text" });
    expect(classifyCellText("123 456 789")).toMatchObject({ kind: "text" });
  });

  it("日期維持原始文字，不轉換", () => {
    expect(classifyCellText("2025/01/09")).toMatchObject({ kind: "text", text: "2025/01/09" });
    expect(classifyCellText("114年1月9日")).toMatchObject({ kind: "text" });
  });

  it("空白視為空文字，純文字維持高信心", () => {
    expect(classifyCellText("")).toMatchObject({ kind: "text", text: "", confidence: "high" });
    expect(classifyCellText("  ")).toMatchObject({ kind: "text", text: "" });
    expect(classifyCellText("備註欄")).toMatchObject({ kind: "text", confidence: "high" });
  });

  it("像數字卻無法明確判讀時維持文字並標記低信心，不自動猜測", () => {
    expect(classifyCellText("1,2OO")).toMatchObject({ kind: "text", confidence: "low" });
    expect(classifyCellText("12..5")).toMatchObject({ kind: "text", confidence: "low" });
  });
});

function line(y: number, words: Array<[string, number, number]>): TableLine {
  return { rect: [0, y, 400, y + 14], words: words.map(([text, x0, x1]) => ({ text, rect: [x0, y, x1, y + 14] })) };
}

describe("表格欄位偵測與格線組裝", () => {
  it("依文字起點群聚成欄，並把每一行的文字分配到正確的欄", () => {
    const lines: TableLine[] = [
      line(0, [["姓名", 10, 40], ["金額", 150, 180], ["日期", 280, 310]]),
      line(20, [["王小明", 10, 55], ["1,000", 150, 190], ["2025/01/01", 280, 340]]),
      line(40, [["李小華", 10, 55], ["2,000", 150, 190], ["2025/01/02", 280, 340]]),
    ];
    const boundaries = detectColumnBoundaries(lines, null);
    const grid = buildGrid(lines, boundaries);
    expect(grid).toEqual([
      ["姓名", "金額", "日期"],
      ["王小明", "1,000", "2025/01/01"],
      ["李小華", "2,000", "2025/01/02"],
    ]);
  });

  it("合併與分割欄：合併後再分割應還原（分割點取中點，與原邊界不一定完全相同，但欄數一致）", () => {
    const boundaries = [0, 50, 100, 150, 200];
    const merged = mergeColumns(boundaries, 1); // 合併第 2、3 欄
    expect(merged).toEqual([0, 50, 150, 200]);
    const split = splitColumn(merged, 1);
    expect(split).toHaveLength(boundaries.length);
  });

  it("合併欄位：手動修改過的儲存格要換算到合併後的欄位索引保留下來，不會被重新判讀蓋掉（第 17 點）", () => {
    const edits: EditedCells = new Map([
      ["0:0", "未受影響的欄"],
      ["0:1", "手動改過-左"],
      ["0:2", "手動改過-右"],
      ["0:3", "原本在右邊的欄"],
    ]);
    const remapped = remapEditsForMergeColumns(edits, 1); // 合併第 2、3 欄（index 1、2）
    expect(remapped.get("0:0")).toBe("未受影響的欄");
    expect(remapped.get("0:1")).toBe("手動改過-左 手動改過-右"); // 兩邊都改過時依序接起來
    expect(remapped.get("0:2")).toBe("原本在右邊的欄"); // 欄位索引往前移一位
    expect(remapped.size).toBe(3);
  });

  it("合併欄位：只有一邊改過時，直接保留那一邊的修改內容", () => {
    const edits: EditedCells = new Map([["2:1", "只改了左欄"]]);
    const remapped = remapEditsForMergeColumns(edits, 1);
    expect(remapped.get("2:1")).toBe("只改了左欄");
  });

  it("分割欄位：被分割的那一欄的修改內容無法判斷歸屬，不帶過去；其餘欄位的修改記錄保留並往後移一位（第 17 點）", () => {
    const edits: EditedCells = new Map([
      ["0:0", "不受影響"],
      ["0:1", "被分割的這欄原本的修改"],
      ["0:2", "原本在右邊的欄"],
    ]);
    const remapped = remapEditsForSplitColumn(edits, 1);
    expect(remapped.get("0:0")).toBe("不受影響");
    expect(remapped.has("0:1")).toBe(false); // 分割點本身的舊修改不帶過去
    expect(remapped.get("0:3")).toBe("原本在右邊的欄"); // 欄位索引往後移一位
    expect(remapped.size).toBe(2);
  });

  it("合併兩列：文字接在一起", () => {
    const grid = [["A", "1"], ["B", "2"], ["C", "3"]];
    expect(mergeRows(grid, 0)).toEqual([["A B", "1 2"], ["C", "3"]]);
  });

  it("多頁串接：可選擇移除重複的標題列", () => {
    const page1 = [["姓名", "金額"], ["王小明", "1,000"]];
    const page2 = [["姓名", "金額"], ["李小華", "2,000"]];
    expect(concatGrids([page1, page2], true)).toEqual([["姓名", "金額"], ["王小明", "1,000"], ["李小華", "2,000"]]);
    expect(concatGrids([page1, page2], false)).toEqual([["姓名", "金額"], ["王小明", "1,000"], ["姓名", "金額"], ["李小華", "2,000"]]);
  });
});

describe("匯出 CSV", () => {
  it("UTF-8 BOM 開頭，逗號、換行與引號需要時才加上雙引號", () => {
    const rows = [classifyCellText("姓名"), classifyCellText("備註, 含逗號"), classifyCellText('含"引號"')].map((c) => [c]);
    const csv = buildCsv(rows);
    expect([...csv.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM 的原始位元組
    const text = new TextDecoder().decode(csv); // TextDecoder 預設會依標準把 BOM 從解碼結果中拿掉
    const lines = text.split("\r\n");
    expect(lines[0]).toBe("姓名");
    expect(lines[1]).toBe('"備註, 含逗號"');
    expect(lines[2]).toBe('"含""引號"""');
  });
});
