/** 依規則尋找要塗黑的文字：內建樣式（身分證字號、統一編號、銀行帳號、電話、Email、金額）、關鍵字與自訂正規表達式。 */

export type RedactionPresetId = "idNumber" | "businessId" | "bankAccount" | "phone" | "email" | "amount";

export const REDACTION_PRESETS: Array<{ id: RedactionPresetId; label: string; hint: string }> = [
  { id: "idNumber", label: "身分證字號", hint: "含檢查碼驗證，例如 A123456789" },
  { id: "businessId", label: "統一編號", hint: "含檢查碼驗證，8 碼數字" },
  { id: "bankAccount", label: "銀行帳號", hint: "6～16 位數字，可含空格或連字號" },
  { id: "phone", label: "電話", hint: "市話或手機號碼" },
  { id: "email", label: "Email", hint: "電子郵件地址" },
  { id: "amount", label: "金額", hint: "千分位數字，可有貨幣符號或「元」" },
];

export type RedactionRuleKind = "preset" | "keyword" | "regex";

export interface RedactionRuleDef {
  id: string;
  kind: RedactionRuleKind;
  label: string;
  presetId?: RedactionPresetId;
  keyword?: string;
  /** 僅 kind === "regex" 使用；使用者輸入的正規表達式原始字串 */
  pattern?: string;
}

/** 文字中的一筆命中（字元索引對應正規化後文字，與原文字長度相同、逐字元對應）。 */
export interface TextMatch {
  ruleId: string;
  ruleLabel: string;
  /** 命中的原始文字（未正規化） */
  text: string;
  start: number;
  end: number;
}

/** 全形數字與全形連字號轉半形，長度與原字串相同（逐字元對應，不影響位置換算）。 */
export function normalizeDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/[－–—]/g, "-")
    .replace(/[　]/g, " ");
}

/** 台灣身分證字號檢查碼。經典國民身分證格式（1 字母＋1 碼性別＋8 碼數字）。 */
export function isValidTwPersonalId(id: string): boolean {
  if (!/^[A-Z][12]\d{8}$/.test(id)) return false;
  const table: Record<string, number> = {
    A: 10, B: 11, C: 12, D: 13, E: 14, F: 15, G: 16, H: 17, I: 34, J: 18,
    K: 19, L: 20, M: 21, N: 22, O: 35, P: 23, Q: 24, R: 25, S: 26, T: 27,
    U: 28, V: 29, W: 32, X: 30, Y: 31, Z: 33,
  };
  const n = table[id[0]];
  const digits = [Math.floor(n / 10), n % 10, ...id.slice(1).split("").map(Number)];
  const weights = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  const sum = digits.reduce((s, d, i) => s + d * weights[i], 0);
  return sum % 10 === 0;
}

/** 台灣統一編號檢查碼。 */
export function isValidTwBusinessId(id: string): boolean {
  if (!/^\d{8}$/.test(id)) return false;
  const weights = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const product = Number(id[i]) * weights[i];
    sum += Math.floor(product / 10) + (product % 10);
  }
  if (sum % 10 === 0) return true;
  // 第 7 碼為 7 時的歷史特例
  return id[6] === "7" && (sum + 1) % 10 === 0;
}

function pushMatches(
  out: TextMatch[],
  rawText: string,
  normalized: string,
  ruleId: string,
  ruleLabel: string,
  re: RegExp,
  validate?: (raw: string) => boolean,
) {
  for (const m of normalized.matchAll(re)) {
    if (m.index === undefined || m[0].length === 0) continue;
    const matched = m[0];
    if (validate) {
      const compact = matched.replace(/[\s-]/g, "");
      if (!validate(compact)) continue;
    }
    out.push({ ruleId, ruleLabel, text: rawText.slice(m.index, m.index + matched.length), start: m.index, end: m.index + matched.length });
  }
}

function scanPreset(rawText: string, normalized: string, rule: RedactionRuleDef): TextMatch[] {
  const out: TextMatch[] = [];
  const ruleId = rule.id;
  const label = rule.label;
  switch (rule.presetId) {
    case "idNumber":
      pushMatches(out, rawText, normalized, ruleId, label, /(?<![A-Za-z0-9])[A-Z][12]\d{8}(?![0-9])/g, isValidTwPersonalId);
      break;
    case "businessId":
      pushMatches(out, rawText, normalized, ruleId, label, /(?<!\d)\d{8}(?!\d)/g, isValidTwBusinessId);
      break;
    case "bankAccount":
      pushMatches(out, rawText, normalized, ruleId, label, /(?<![\d-])\d[\d\s-]{4,18}\d(?![\d-])/g, (digits) => digits.length >= 6 && digits.length <= 16);
      break;
    case "phone":
      pushMatches(
        out,
        rawText,
        normalized,
        ruleId,
        label,
        /(?<!\d)(?:09\d{2}[-\s]?\d{3}[-\s]?\d{3}|\(0\d{1,2}\)\s?\d{3,4}[-\s]?\d{4}|0\d{1,2}[-\s]?\d{3,4}[-\s]?\d{4})(?!\d)/g,
      );
      break;
    case "email":
      pushMatches(out, rawText, normalized, ruleId, label, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g);
      break;
    case "amount":
      pushMatches(
        out,
        rawText,
        normalized,
        ruleId,
        label,
        /(?:NT\$|US\$|\$|NTD)?\s?\(?-?\d{1,3}(?:,\d{3})+(?:\.\d+)?\)?\s?(?:元|美元)?/g,
      );
      break;
  }
  return out;
}

/**
 * 在一段文字中依規則找出所有命中範圍。字元索引對應正規化後的文字，
 * 長度與原文字相同（全形轉半形不改變字元數），可直接用來對應原始字元的位置（例如逐字元的 quad）。
 */
export function scanText(rawText: string, rules: RedactionRuleDef[]): TextMatch[] {
  if (!rawText) return [];
  const normalized = normalizeDigits(rawText);
  const matches: TextMatch[] = [];
  for (const rule of rules) {
    if (rule.kind === "preset" && rule.presetId) {
      matches.push(...scanPreset(rawText, normalized, rule));
    } else if (rule.kind === "keyword" && rule.keyword) {
      const needle = normalizeDigits(rule.keyword);
      if (!needle) continue;
      let from = 0;
      for (;;) {
        const idx = normalized.indexOf(needle, from);
        if (idx < 0) break;
        matches.push({ ruleId: rule.id, ruleLabel: rule.label, text: rawText.slice(idx, idx + needle.length), start: idx, end: idx + needle.length });
        from = idx + needle.length;
      }
    } else if (rule.kind === "regex" && rule.pattern) {
      try {
        const re = new RegExp(rule.pattern, "g");
        pushMatches(matches, rawText, normalized, rule.id, rule.label, re);
      } catch {
        // 無效的正規表達式略過（UI 應先行提示錯誤）
      }
    }
  }
  return matches.sort((a, b) => a.start - b.start || a.end - b.end);
}
