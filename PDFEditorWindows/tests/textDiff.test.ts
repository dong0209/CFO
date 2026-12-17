import { describe, expect, it } from "vitest";
import { DiffCancelledError, diffDocumentChars, type DiffCharPage, normalizeDiffChar, summarizeDiffSpans } from "../src/engine/textDiff";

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
  it("完全相同的文字只會有一筆 equal，沒有任何差異", async () => {
    const result = await spans("第一段文字內容", "第一段文字內容");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("偵測新增的字（insert，綠色）", async () => {
    const result = await spans("ABC", "ABXC");
    const inserts = result.filter((s) => s.kind === "insert");
    expect(inserts).toHaveLength(1);
    expect(inserts[0].rightStart).toBe(2);
    expect(inserts[0].rightEnd).toBe(3);
  });

  it("偵測刪除的字（delete，紅色）", async () => {
    const result = await spans("ABXC", "ABC");
    const deletes = result.filter((s) => s.kind === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].leftStart).toBe(2);
    expect(deletes[0].leftEnd).toBe(3);
  });

  it("相鄰的刪除＋新增視為一筆「變更」（replace，黃色），而不是分開的刪除與新增", async () => {
    const result = await spans("中文大開發公司", "中文大關發公司");
    const replaces = result.filter((s) => s.kind === "replace");
    const deletes = result.filter((s) => s.kind === "delete");
    const inserts = result.filter((s) => s.kind === "insert");
    expect(replaces).toHaveLength(1);
    expect(deletes).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it("忽略段落重排造成的空白／換行差異，不當作差異", async () => {
    const result = await spans("第一段 第二段 第三段", "第一段\n第二段\n第三段");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("忽略全形／半形數字與英文字母的差異", async () => {
    const result = await spans("總金額 12300 元 ABC", "總金額 １２３００ 元 ＡＢＣ");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("忽略開頭／結尾多出來的空白", async () => {
    const result = await spans("中文內容", "  中文內容  \n");
    expect(result.every((s) => s.kind === "equal")).toBe(true);
  });

  it("完全不同的兩段文字：一側全部刪除，另一側全部新增", async () => {
    const result = await spans("舊版內容ＡＢＣ", "全新改寫內容ＸＹＺ完全不同");
    expect(result.some((s) => s.kind === "replace" || s.kind === "delete" || s.kind === "insert")).toBe(true);
    // 兩側字元都要被涵蓋到（leftEnd 達到舊文字長度、rightEnd 達到新文字長度）
    const leftCovered = Math.max(...result.map((s) => s.leftEnd));
    const rightCovered = Math.max(...result.map((s) => s.rightEnd));
    expect(leftCovered).toBe([..."舊版內容ＡＢＣ"].length);
    expect(rightCovered).toBe([..."全新改寫內容ＸＹＺ完全不同"].length);
  });

  it("空白文件對空白文件不會出錯", async () => {
    await expect(spans("", "")).resolves.not.toThrow();
    expect(await spans("", "")).toEqual([]);
  });

  it("一側是空字串時，另一側全部視為新增／刪除", async () => {
    const inserted = await spans("", "全新內容");
    expect(inserted.some((s) => s.kind === "insert")).toBe(true);
    const deleted = await spans("全部刪除", "");
    expect(deleted.some((s) => s.kind === "delete")).toBe(true);
  });

  it("可用 isCancelled 中途取消，丟出 DiffCancelledError（第 6 點）", async () => {
    const big = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(33 + (i % 90)));
    const bigChanged = [...big];
    for (let i = 0; i < bigChanged.length; i += 7) bigChanged[i] = "#";
    await expect(diffDocumentChars(big, bigChanged, { isCancelled: () => true })).rejects.toBeInstanceOf(DiffCancelledError);
  });

  it("長文件（約 200 頁、每頁 800 字、3% 差異）仍能在合理時間內完成，不會因為記憶體用量隨差異量平方成長而卡死（第 6 點）", async () => {
    // 這是讀程式碼發現並實測確認的問題：舊版 O(ND) 演算法的回溯需要保留「每一步都存一份完整陣列」，
    // 記憶體隨編輯距離平方成長；改成線性空間（divide and conquer／middle snake）版本後，
    // 同樣規模的輸入應該能順利算完，不需要異常大量的記憶體或時間。
    const pageSize = 800;
    const pages = 200;
    function makePage(seed: number): string {
      const chars: string[] = [];
      for (let i = 0; i < pageSize; i++) chars.push(String.fromCharCode(33 + ((seed + i * 7) % 90)));
      return chars.join("");
    }
    const leftPages: string[] = [];
    const rightPages: string[] = [];
    for (let p = 0; p < pages; p++) {
      const page = makePage(p);
      leftPages.push(page);
      const chars = [...page];
      // 均勻地改掉大約 3% 的字元，模擬使用者實測回報的情境
      for (let i = 0; i < chars.length; i += 33) chars[i] = chars[i] === "@" ? "!" : "@";
      rightPages.push(chars.join(""));
    }
    const left = [...leftPages.join("")];
    const right = [...rightPages.join("")];
    const start = Date.now();
    const result = await diffDocumentChars(left, right);
    const elapsed = Date.now() - start;
    // 重點是不會因為記憶體用量隨差異量平方成長而卡死／當掉，不是追求絕對速度；
    // CI 機器效能可能比本機慢上好幾倍，這裡給足夠寬鬆的時間上限，避免單純因為跑得比較慢就誤判失敗。
    expect(elapsed).toBeLessThan(90000);
    expect(result.some((s) => s.kind !== "equal")).toBe(true);
    const leftCovered = Math.max(...result.map((s) => s.leftEnd));
    const rightCovered = Math.max(...result.map((s) => s.rightEnd));
    expect(leftCovered).toBe(left.length);
    expect(rightCovered).toBe(right.length);
  }, 120000);
});

describe("summarizeDiffSpans", () => {
  it("略過 equal 區段，只列出有差異的項目，並標出正確的頁碼與摘要文字", async () => {
    const leftPages = ["第一頁內容相同", "第二頁舊的敘述文字"];
    const rightPages = ["第一頁內容相同", "第二頁新的敘述文字"];
    const leftFlat = flatten(leftPages);
    const rightFlat = flatten(rightPages);
    const result = await diffDocumentChars(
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

  it("純新增（insert）的項目沒有左側頁碼內容，但仍能給出鄰近頁碼供跳頁", async () => {
    const leftFlat = flatten(["AB"]);
    const rightFlat = flatten(["AXB"]);
    const result = await diffDocumentChars(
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

/** 用簡單的 O(n×m) 動態規劃算出最長共同子序列長度，作為對照用的正確答案（brute force，與線性空間演算法完全獨立實作）。 */
function bruteForceLcsLength(a: string[], b: string[]): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function randomString(rng: () => number, length: number, alphabet: string): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("diffDocumentChars 正確性模糊測試（與獨立實作的 brute force LCS 對照）", () => {
  it("隨機字串：總共保留（equal）的字元數要等於最長共同子序列長度，不多也不少", async () => {
    const rng = mulberry32(20261217);
    for (let trial = 0; trial < 60; trial++) {
      const alphabet = "ABCD";
      const a = randomString(rng, 1 + Math.floor(rng() * 12), alphabet);
      const b = randomString(rng, 1 + Math.floor(rng() * 12), alphabet);
      const result = await diffDocumentChars([...a], [...b]);
      const equalChars = result.filter((s) => s.kind === "equal").reduce((sum, s) => sum + (s.leftEnd - s.leftStart), 0);
      const expectedLcs = bruteForceLcsLength([...a], [...b]);
      expect(equalChars, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`).toBe(expectedLcs);
      // 兩側字元都要被完整涵蓋到（沒有遺漏或重疊）
      const leftCovered = result.reduce((sum, s) => sum + (s.leftEnd - s.leftStart), 0);
      const rightCovered = result.reduce((sum, s) => sum + (s.rightEnd - s.rightStart), 0);
      expect(leftCovered).toBe(a.length);
      expect(rightCovered).toBe(b.length);
    }
  });
});
