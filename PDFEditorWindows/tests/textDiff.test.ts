import { describe, expect, it } from "vitest";
import { diffDocumentChars, type DiffCharPage, normalizeDiffChar, summarizeDiffSpans } from "../src/engine/textDiff";

function flatten(pagesText: string[]): DiffCharPage[] {
  return pagesText.flatMap((text, page) => [...text].map((ch) => ({ ch, page })));
}

function spans(left: string, right: string) {
  return diffDocumentChars([...left], [...right]);
}

describe("normalizeDiffChar", () => {
  it("把全形英數字轉成半形", () => {
    expect(normalizeDiffChar("Ａ")).toBe("A");
    expect(normalizeDiffChar("１")).toBe("1");
  });
  it("把全形空白轉成半形空白", () => {
    expect(normalizeDiffChar("\u3000")).toBe(" ");
  });
  it("其餘字元不變", () => {
    expect(normalizeDiffChar("中")).toBe("中");
  });
});

describe("diffDocumentChars", () => {
  it("完全相同的文字只會有一筆 equal，沒有任何差異", () => {
    const result = spans("第一段文字內容", "第一段文字內容");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("偵測新增的字（insert，綠色）", () => {
    const result = spans("ABC", "ABXC");
    const inserts = result.filter((s) => s.kind === "insert");
    expect(inserts).toHaveLength(1);
    expect(inserts[0].rightStart).toBe(2);
    expect(inserts[0].rightEnd).toBe(3);
  });

  it("偵測刪除的字（delete，紅色）", () => {
    const result = spans("ABXC", "ABC");
    const deletes = result.filter((s) => s.kind === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].leftStart).toBe(2);
    expect(deletes[0].leftEnd).toBe(3);
  });

  it("相鄰的刪除＋新增視為一筆「變更」（replace，黃色），而不是分開的刪除與新增", () => {
    const result = spans("中文大開發公司", "中文大關發公司");
    const replaces = result.filter((s) => s.kind === "replace");
    const deletes = result.filter((s) => s.kind === "delete");
    const inserts = result.filter((s) => s.kind === "insert");
    expect(replaces).toHaveLength(1);
    expect(deletes).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it("忽略段落重排造成的空白／換行差異，不當作差異", () => {
    const result = spans("第一段 第二段 第三段", "第一段\n第二段\n第三段");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("忽略全形／半形數字與英文字母的差異", () => {
    const result = spans("總金額 12300 元 ABC", "總金額 １２３００ 元 ＡＢＣ");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("忽略開頭／結尾多出來的空白", () => {
    const result = spans("中文內容", "  中文內容  \n");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("完全不同的兩段文字：一側全部刪除，另一側全部新增", () => {
    const result = spans("舊版內容ＡＢＣ", "全新改寫內容ＸＹＺ完全不同");
    expect(result.some((s) => s.kind === "replace" || s.kind === "delete" || s.kind === "insert")).toBe(true);
    // 兩側字元都要被涵蓋到（leftEnd 達到舊文字長度、rightEnd 達到新文字長度）
    const leftCovered = Math.max(...result.map((s) => s.leftEnd));
    const rightCovered = Math.max(...result.map((s) => s.rightEnd));
    expect(leftCovered).toBe([..."舊版內容ＡＢＣ"].length);
    expect(rightCovered).toBe([..."全新改寫內容ＸＹＺ完全不同"].length);
  });

  it("空白文件對空白文件不會出錯", () => {
    expect(() => spans("", "")).not.toThrow();
    expect(spans("", "")).toEqual([]);
  });

  it("一側是空字串時，另一側全部視為新增／刪除", () => {
    const inserted = spans("", "全新內容");
    expect(inserted.some((s) => s.kind === "insert")).toBe(true);
    const deleted = spans("全部刪除", "");
    expect(deleted.some((s) => s.kind === "delete")).toBe(true);
  });
});

describe("summarizeDiffSpans", () => {
  it("略過 equal 區段，只列出有差異的項目，並標出正確的頁碼與摘要文字", () => {
    const leftPages = ["第一頁內容相同", "第二頁舊的敘述文字"];
    const rightPages = ["第一頁內容相同", "第二頁新的敘述文字"];
    const leftFlat = flatten(leftPages);
    const rightFlat = flatten(rightPages);
    const result = diffDocumentChars(
      leftFlat.map((c) => c.ch),
      rightFlat.map((c) => c.ch),
    );
    const entries = summarizeDiffSpans(result, leftFlat, rightFlat);
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(e.kind).not.toBe("equal");
    // 差異都發生在第二頁（索引 1）
    expect(entries.every((e) => e.leftPage === 1 && e.rightPage === 1)).toBe(true);
    expect(entries.some((e) => e.rightText.includes("新"))).toBe(true);
  });

  it("純新增（insert）的項目沒有左側頁碼內容，但仍能給出鄰近頁碼供跳頁", () => {
    const leftFlat = flatten(["AB"]);
    const rightFlat = flatten(["AXB"]);
    const result = diffDocumentChars(
      leftFlat.map((c) => c.ch),
      rightFlat.map((c) => c.ch),
    );
    const entries = summarizeDiffSpans(result, leftFlat, rightFlat);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("insert");
    expect(entries[0].rightPage).toBe(0);
    expect(entries[0].leftPage).toBe(0);
    expect(entries[0].rightText).toBe("X");
  });
});
