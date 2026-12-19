import { describe, expect, it } from "vitest";
import { isValidTwBusinessId, isValidTwPersonalId, normalizeDigits, scanText, type RedactionRuleDef } from "../src/engine/redaction";

describe("身分證字號檢查碼", () => {
  it("接受正確的身分證字號", () => {
    // 這些是依官方演算法算出、符合檢查碼的測試用號碼（非真實個資）
    expect(isValidTwPersonalId("A123456789")).toBe(true);
    expect(isValidTwPersonalId("B200000013")).toBe(true);
  });
  it("拒絕檢查碼錯誤或格式錯誤的字串", () => {
    expect(isValidTwPersonalId("A123456780")).toBe(false);
    expect(isValidTwPersonalId("A923456789")).toBe(false); // 性別碼不是 1/2
    expect(isValidTwPersonalId("12345678")).toBe(false);
  });
});

describe("統一編號檢查碼", () => {
  it("接受正確的統一編號", () => {
    expect(isValidTwBusinessId("04595257")).toBe(true);
    expect(isValidTwBusinessId("12345675")).toBe(true);
  });
  it("拒絕檢查碼錯誤的字串", () => {
    expect(isValidTwBusinessId("12345678")).toBe(false);
    expect(isValidTwBusinessId("1234567")).toBe(false);
  });
});

describe("全形半形正規化", () => {
  it("全形數字轉半形，且長度與原字串相同（不影響位置換算）", () => {
    const input = "Ａ１２３ －";
    expect(normalizeDigits(input).length).toBe(input.length);
    expect(normalizeDigits("０９１２３４５６７８")).toBe("0912345678");
  });
});

function rule(partial: Partial<RedactionRuleDef> & { id: string; kind: RedactionRuleDef["kind"] }): RedactionRuleDef {
  return { label: "", ...partial } as RedactionRuleDef;
}

describe("scanText 規則比對", () => {
  it("找出身分證字號並驗證檢查碼", () => {
    const matches = scanText("姓名：王小明 身分證：A123456789 地址略", [
      rule({ id: "id", kind: "preset", presetId: "idNumber", label: "身分證字號" }),
    ]);
    expect(matches).toHaveLength(1);
    expect(matches[0].text).toBe("A123456789");
  });

  it("不會把檢查碼錯誤的號碼當成命中", () => {
    const matches = scanText("A123456780 這組是錯的", [rule({ id: "id", kind: "preset", presetId: "idNumber", label: "" })]);
    expect(matches).toHaveLength(0);
  });

  it("統一編號：跨行拼接的字串仍可比對（文字層以整個區塊串接）", () => {
    // 模擬同一文字區塊內換行後直接相連（PDF 文字層換行通常沒有實際的分隔字元）
    const joined = "統一編號：0459" + "5257（已連續）";
    const matches = scanText(joined, [rule({ id: "biz", kind: "preset", presetId: "businessId", label: "" })]);
    expect(matches.map((m) => m.text)).toContain("04595257");
  });

  it("半形字母＋全形數字也找得到（只正規化數字，字母需為半形；顯示文字仍是原始全形）", () => {
    const mixed = scanText("Ａ１２３４５６７８９", [rule({ id: "id", kind: "preset", presetId: "idNumber", label: "" })]);
    expect(mixed).toHaveLength(0); // 全形字母 Ａ 不轉換，格式不符
    const halfLetter = scanText("A１２３４５６７８９", [rule({ id: "id", kind: "preset", presetId: "idNumber", label: "" })]);
    expect(halfLetter.map((m) => m.text)).toEqual(["A１２３４５６７８９"]);
  });

  it("銀行帳號：含空格或連字號的帳號", () => {
    const matches = scanText("帳號 1234-5678-9012 請匯款", [rule({ id: "bank", kind: "preset", presetId: "bankAccount", label: "" })]);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].text.replace(/[\s-]/g, "")).toBe("123456789012");
  });

  it("銀行帳號：太短或太長的數字不算帳號", () => {
    const short = scanText("編號 123 號", [rule({ id: "bank", kind: "preset", presetId: "bankAccount", label: "" })]);
    expect(short).toHaveLength(0);
  });

  it("電話號碼（市話與手機）", () => {
    const matches = scanText("聯絡電話 0912-345-678 或 (02)1234-5678", [rule({ id: "phone", kind: "preset", presetId: "phone", label: "" })]);
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches.some((m) => m.text.replace(/[\s-]/g, "") === "0912345678")).toBe(true);
  });

  it("Email", () => {
    const matches = scanText("聯絡信箱 test.user@example.com.tw 謝謝", [rule({ id: "email", kind: "preset", presetId: "email", label: "" })]);
    expect(matches.map((m) => m.text)).toEqual(["test.user@example.com.tw"]);
  });

  it("金額（千分位、貨幣符號、括號負數）", () => {
    const matches = scanText("總計 NT$1,234,567 元，退款 (2,000)", [rule({ id: "amount", kind: "preset", presetId: "amount", label: "" })]);
    expect(matches.length).toBeGreaterThanOrEqual(2);
  });

  it("關鍵字規則：完整比對字串", () => {
    const matches = scanText("機密文件 請勿外流 機密", [rule({ id: "kw", kind: "keyword", keyword: "機密", label: "機密" })]);
    expect(matches).toHaveLength(2);
  });

  it("自訂正規表達式", () => {
    const matches = scanText("案件編號 CASE-2026-001", [rule({ id: "re", kind: "regex", pattern: "CASE-\\d{4}-\\d{3}", label: "自訂" })]);
    expect(matches.map((m) => m.text)).toEqual(["CASE-2026-001"]);
  });

  it("無效的正規表達式不會丟例外，只是略過", () => {
    expect(() => scanText("文字", [rule({ id: "bad", kind: "regex", pattern: "(", label: "自訂" })])).not.toThrow();
  });
});
