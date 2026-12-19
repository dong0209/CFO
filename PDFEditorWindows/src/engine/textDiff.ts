import type { DiffSpan, DiffSpanKind } from "./types";

/**
 * 兩版文件差異比對的純邏輯（不依賴 mupdf，方便單元測試）。
 * 比對以「字元」為單位，逐一略過空白字元（含換行、全形空白），所以排版重排、
 * 換行位置不同、前後多出的空白不會被當成差異；全形數字／英文字母會先轉成半形再比對，
 * 所以單純的全半形差異也不會被當成差異。
 *
 * 差異演算法：Myers 的線性空間（divide and conquer／middle snake）版本，移植自
 * Google diff-match-patch 的 diff_bisect_／diff_bisectSplit_（Apache License 2.0，
 * Copyright 2018 The diff-match-patch Authors），改成操作已標準化、過濾過空白的字元陣列。
 * 原本逐一保存每一步 d 的完整陣列（O(編輯距離²) 記憶體），長文件差異大時會用掉非常多
 * 記憶體甚至讓程式當掉；線性空間版本只需要 O(文件長度) 記憶體。比對過程中會定期把控制權
 *交還給事件迴圈（不會整段鎖住畫面）並檢查是否已取消。
 */

/** 全形字元（U+FF01–FF5E）轉半形；全形空白（U+3000）轉半形空白。其餘字元不變。 */
export function normalizeDiffChar(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
  if (code === 0x3000) return " ";
  return ch;
}

function isIgnorable(ch: string): boolean {
  return /\s/.test(ch);
}

interface Filtered {
  /** 已標準化、已去除空白的字元序列 */
  chars: string[];
  /** 第 i 個保留字元對應回原始陣列的索引 */
  map: number[];
}

export function filterSignificant(chars: string[]): Filtered {
  const out: string[] = [];
  const map: number[] = [];
  chars.forEach((raw, i) => {
    const n = normalizeDiffChar(raw);
    if (isIgnorable(n)) return;
    out.push(n);
    map.push(i);
  });
  return { chars: out, map };
}

/** 使用者要求取消比對時丟出；呼叫端可用 instanceof 判斷。 */
export class DiffCancelledError extends Error {
  constructor() {
    super("比對已取消");
    this.name = "DiffCancelledError";
  }
}

type RunKind = "equal" | "delete" | "insert";
interface Run {
  kind: RunKind;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

interface DiffYielder {
  /**
   * 在每一輪遞迴／每一步 d 呼叫：節流地把控制權交還事件迴圈，並檢查是否已取消。
   * `position` 是目前處理到的左側字元位置，用來節流回報進度（不需要每次呼叫都真的回報）。
   */
  tick(position: number): Promise<void>;
}

function createYielder(isCancelled?: () => boolean, onProgress?: (done: number, total: number) => void, total = 0): DiffYielder {
  let lastYield = Date.now();
  let calls = 0;
  let lastReported = -1;
  return {
    async tick(position) {
      calls++;
      if (isCancelled?.()) throw new DiffCancelledError();
      if (calls % 16 === 0 || Date.now() - lastYield > 20) {
        if (onProgress && position !== lastReported) {
          onProgress(position, total);
          lastReported = position;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
        if (isCancelled?.()) throw new DiffCancelledError();
      }
    },
  };
}

/**
 * 在 [aLo,aHi) × [bLo,bHi) 範圍內找出 Myers 定義的「middle snake」交會點，
 * 只需要 O(區間長度) 的輔助空間（兩個長度為 2*maxD+2 的陣列），不會隨編輯距離平方成長。
 */
async function bisect(a: string[], aLo: number, aHi: number, b: string[], bLo: number, bHi: number, yielder: DiffYielder): Promise<{ x: number; y: number }> {
  const n = aHi - aLo;
  const m = bHi - bLo;
  // +1 是保險：理論上交會點會在 ceil((n+m)/2) 步內出現，但這個數字剛好等於上限時，
  // 單純 `d < maxD` 的迴圈會少跑最後一輪、找不到交會點，所以多留一輪緩衝。
  const maxD = Math.max(1, Math.ceil((n + m) / 2) + 1);
  const vOffset = maxD;
  const vSize = 2 * maxD + 2;
  const v1 = new Array<number>(vSize).fill(-1);
  const v2 = new Array<number>(vSize).fill(-1);
  v1[vOffset + 1] = 0;
  v2[vOffset + 1] = 0;
  const delta = n - m;
  const front = delta % 2 !== 0;
  let k1start = 0;
  let k1end = 0;
  let k2start = 0;
  let k2end = 0;

  for (let d = 0; d < maxD; d++) {
    await yielder.tick(aLo);

    for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
      const k1Offset = vOffset + k1;
      let x1: number;
      if (k1 === -d || (k1 !== d && v1[k1Offset - 1] < v1[k1Offset + 1])) {
        x1 = v1[k1Offset + 1];
      } else {
        x1 = v1[k1Offset - 1] + 1;
      }
      let y1 = x1 - k1;
      while (x1 < n && y1 < m && a[aLo + x1] === b[bLo + y1]) {
        x1++;
        y1++;
      }
      v1[k1Offset] = x1;
      if (x1 > n) {
        k1end += 2;
      } else if (y1 > m) {
        k1start += 2;
      } else if (front) {
        const k2Offset = vOffset + delta - k1;
        if (k2Offset >= 0 && k2Offset < vSize && v2[k2Offset] !== -1) {
          const mirroredX2 = n - v2[k2Offset];
          if (x1 >= mirroredX2) return { x: aLo + x1, y: bLo + y1 };
        }
      }
    }

    for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
      const k2Offset = vOffset + k2;
      let x2: number;
      if (k2 === -d || (k2 !== d && v2[k2Offset - 1] < v2[k2Offset + 1])) {
        x2 = v2[k2Offset + 1];
      } else {
        x2 = v2[k2Offset - 1] + 1;
      }
      let y2 = x2 - k2;
      while (x2 < n && y2 < m && a[aLo + n - x2 - 1] === b[bLo + m - y2 - 1]) {
        x2++;
        y2++;
      }
      v2[k2Offset] = x2;
      if (x2 > n) {
        k2end += 2;
      } else if (y2 > m) {
        k2start += 2;
      } else if (!front) {
        const k1Offset = vOffset + delta - k2;
        if (k1Offset >= 0 && k1Offset < vSize && v1[k1Offset] !== -1) {
          const x1 = v1[k1Offset];
          const y1 = vOffset + x1 - k1Offset;
          const mirroredX2 = n - x2;
          if (x1 >= mirroredX2) return { x: aLo + x1, y: bLo + y1 };
        }
      }
    }
  }
  // 依 Myers 的理論保證，交會點必定會在 maxD 步內找到；走到這裡代表實作有誤，而不是正常情況。
  throw new Error("diff bisect 內部錯誤：在理論保證的範圍內找不到交會點");
}

/** 計算 [aLo,aHi) × [bLo,bHi) 範圍內的差異，按順序回傳區段（已去除共同前後綴）。 */
async function diffBox(a: string[], aLo: number, aHi: number, b: string[], bLo: number, bHi: number, yielder: DiffYielder): Promise<Run[]> {
  await yielder.tick(aLo);

  let prefix = 0;
  const maxPrefix = Math.min(aHi - aLo, bHi - bLo);
  while (prefix < maxPrefix && a[aLo + prefix] === b[bLo + prefix]) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(aHi - aLo - prefix, bHi - bLo - prefix);
  while (suffix < maxSuffix && a[aHi - 1 - suffix] === b[bHi - 1 - suffix]) suffix++;

  const innerALo = aLo + prefix;
  const innerAHi = aHi - suffix;
  const innerBLo = bLo + prefix;
  const innerBHi = bHi - suffix;

  const runs: Run[] = [];
  if (prefix > 0) runs.push({ kind: "equal", aStart: aLo, aEnd: aLo + prefix, bStart: bLo, bEnd: bLo + prefix });

  const n = innerAHi - innerALo;
  const m = innerBHi - innerBLo;
  if (n > 0 || m > 0) {
    if (n === 0) {
      runs.push({ kind: "insert", aStart: innerALo, aEnd: innerALo, bStart: innerBLo, bEnd: innerBHi });
    } else if (m === 0) {
      runs.push({ kind: "delete", aStart: innerALo, aEnd: innerAHi, bStart: innerBLo, bEnd: innerBLo });
    } else {
      const { x, y } = await bisect(a, innerALo, innerAHi, b, innerBLo, innerBHi, yielder);
      const left = await diffBox(a, innerALo, x, b, innerBLo, y, yielder);
      const right = await diffBox(a, x, innerAHi, b, y, innerBHi, yielder);
      runs.push(...left, ...right);
    }
  }

  if (suffix > 0) runs.push({ kind: "equal", aStart: aHi - suffix, aEnd: aHi, bStart: bHi - suffix, bEnd: bHi });
  return runs;
}

/** 把相鄰同類型的區段合併，並把緊鄰的 delete+insert（或 insert+delete）視為同一筆「變更」。 */
function mergeRuns(runs: Run[]): Array<{ kind: DiffSpanKind; aStart: number; aEnd: number; bStart: number; bEnd: number }> {
  const coalesced: Run[] = [];
  for (const run of runs) {
    const last = coalesced[coalesced.length - 1];
    if (last && last.kind === run.kind && last.aEnd === run.aStart && last.bEnd === run.bStart) {
      last.aEnd = run.aEnd;
      last.bEnd = run.bEnd;
    } else {
      coalesced.push({ ...run });
    }
  }
  const merged: Array<{ kind: DiffSpanKind; aStart: number; aEnd: number; bStart: number; bEnd: number }> = [];
  for (let i = 0; i < coalesced.length; i++) {
    const r = coalesced[i];
    const next = coalesced[i + 1];
    if (next && ((r.kind === "delete" && next.kind === "insert") || (r.kind === "insert" && next.kind === "delete"))) {
      merged.push({ kind: "replace", aStart: Math.min(r.aStart, next.aStart), aEnd: Math.max(r.aEnd, next.aEnd), bStart: Math.min(r.bStart, next.bStart), bEnd: Math.max(r.bEnd, next.bEnd) });
      i++;
    } else {
      merged.push(r);
    }
  }
  return merged;
}

export interface DiffOptions {
  /** 回傳 true 時中止比對（丟出 DiffCancelledError）。 */
  isCancelled?: () => boolean;
  /**
   * 節流回報比對進度：done 是左側字元陣列目前處理到的位置（非精確累計，但在遞迴過程中單調不減，
   * 足以換算成「大約第幾頁」），total 是左側字元總數。差異演算法是逐字元的分治法（Myers），不是
   * 逐頁處理，所以沒有「第幾頁」這個概念本身，呼叫端可自行用字元位置對應回頁碼。
   */
  onProgress?: (done: number, total: number) => void;
}

/**
 * 在某個切點判斷「切在這裡自不自然」：切點前一個字元若是句尾／段落標點，表示在這裡切開最自然（例如
 * 整句整段被刪除／新增時，應該切在標點之後，而不是切在下一句的中間）；分數越高表示切在這裡越自然。
 */
function boundaryScore(before: string | undefined, after: string | undefined): number {
  if (before === undefined || after === undefined) return 6;
  if (before === "\n") return 5;
  if ("。！？.!?".includes(before)) return 4;
  if ("，、；：,;:".includes(before)) return 3;
  if (/\s/.test(before)) return 2;
  if (!/[0-9A-Za-z\u4e00-\u9fff]/.test(before)) return 1;
  return 0;
}

/** 搜尋邊界平移時最多往單一方向看幾個字元，避免在極長的重複字元區段上耗費過多時間。 */
const MAX_SLIDE = 500;

/**
 * 把一段長度固定的單側（只在其中一邊有內容）區間，在允許的範圍內整段平移到邊界分數最高的位置。
 * 平移合法的前提是平移後整份文字不變：往右移一格時，離開區間前緣的字元必須等於進入區間後緣的字元
 * （反之亦然）；這正是刪除／新增的內容恰好與緊鄰文字重複時（例如條文編號、重複的頁首字樣）會出現
 * 的情況，此時原始演算法選到的切點是任意的，不一定落在完整的詞語或段落邊界上。
 */
function slideWindow(chars: string[], start: number, length: number, minStart: number, maxStart: number): number {
  if (length === 0 || minStart >= maxStart) return start;
  let best = start;
  let bestScore = boundaryScore(chars[start - 1], chars[start]) + boundaryScore(chars[start + length - 1], chars[start + length]);
  let s = start;
  for (let step = 0; step < MAX_SLIDE && s < maxStart && chars[s] === chars[s + length]; step++) {
    s++;
    const score = boundaryScore(chars[s - 1], chars[s]) + boundaryScore(chars[s + length - 1], chars[s + length]);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  s = start;
  for (let step = 0; step < MAX_SLIDE && s > minStart && chars[s - 1] === chars[s + length - 1]; step++) {
    s--;
    const score = boundaryScore(chars[s - 1], chars[s]) + boundaryScore(chars[s + length - 1], chars[s + length]);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

/**
 * 把只出現在單側的差異（純刪除／純新增）平移到最自然的詞語或段落邊界；平移時相鄰的 equal 區段邊界
 * 也會跟著同步調整（兩種型態的平移量都是對稱的，equal 區段的左右長度不會因此失衡）。平移後若相鄰的
 * equal 區段因此縮成 0 長度，代表兩筆原本分開的差異其實緊鄰在一起，會合併成一筆（邊界對齊到完整的
 * 詞語或段落後，同一處差異就不會再被任意的切點拆成兩段）。「replace」（同時有刪除又有新增的變更）
 * 兩側無法同時滿足平移的合法性前提，維持原樣，不做平移。
 */
function slideAndMergeBoundaries(spans: DiffSpan[], leftChars: string[], rightChars: string[]): DiffSpan[] {
  const result = spans.map((s) => ({ ...s }));
  for (let i = 0; i < result.length; i++) {
    const span = result[i];
    const prev = result[i - 1];
    const next = result[i + 1];
    // 平移時，吃進來的那一側字元之所以能保證沒有遺失，是因為另一側 equal 區段本身「左右文字相同」
    // 的前提會自動把對應的字元釘住；只要前後其中一邊是文件開頭／結尾（沒有 equal 區段），這個保證就
    // 不成立，平移可能會把本來屬於 equal 的字元整個吃掉卻沒有任何區段接住它。因此只在前後都確實是
    // equal 區段時才平移，位於文件最前或最後一筆差異維持原樣。
    if (prev?.kind !== "equal" || next?.kind !== "equal") continue;
    if (span.kind === "delete") {
      const length = span.leftEnd - span.leftStart;
      const newStart = slideWindow(leftChars, span.leftStart, length, prev.leftStart, next.leftEnd - length);
      const delta = newStart - span.leftStart;
      if (delta !== 0) {
        span.leftStart += delta;
        span.leftEnd += delta;
        // delete 右側是寬度 0 的定位點（沒有新增內容），但位置仍須與平移後的邊界對齊，
        // 否則相鄰 equal 區段邊界各自平移後，點的位置會落在兩者之間形成缺口。
        span.rightStart += delta;
        span.rightEnd += delta;
        prev.leftEnd += delta;
        prev.rightEnd += delta;
        next.leftStart += delta;
        next.rightStart += delta;
      }
    } else if (span.kind === "insert") {
      const length = span.rightEnd - span.rightStart;
      const newStart = slideWindow(rightChars, span.rightStart, length, prev.rightStart, next.rightEnd - length);
      const delta = newStart - span.rightStart;
      if (delta !== 0) {
        span.rightStart += delta;
        span.rightEnd += delta;
        // insert 左側是寬度 0 的定位點（沒有刪除內容），理由同上，位置要跟著平移。
        span.leftStart += delta;
        span.leftEnd += delta;
        prev.leftEnd += delta;
        prev.rightEnd += delta;
        next.leftStart += delta;
        next.rightStart += delta;
      }
    }
  }

  const merged: DiffSpan[] = [];
  for (const span of result) {
    if (span.kind === "equal" && span.leftStart === span.leftEnd && span.rightStart === span.rightEnd) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind !== "equal" && span.kind !== "equal" && last.leftEnd === span.leftStart && last.rightEnd === span.rightStart) {
      last.kind = last.kind === span.kind ? last.kind : "replace";
      last.leftEnd = span.leftEnd;
      last.rightEnd = span.rightEnd;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/**
 * 比對兩份文件已攤平（跨頁串接）的字元陣列，回傳差異區段列表（已依原始索引，含空白字元）。
 * `leftChars`／`rightChars` 應包含完整文字（含空白、換行），比對時會自動忽略空白差異。
 * 比對過程中會定期讓出控制權給事件迴圈（長文件也不會整個鎖住畫面），並可透過
 * `options.isCancelled` 隨時取消（取消時丟出 DiffCancelledError）。
 */
export async function diffDocumentChars(leftChars: string[], rightChars: string[], options: DiffOptions = {}): Promise<DiffSpan[]> {
  const left = filterSignificant(leftChars);
  const right = filterSignificant(rightChars);
  // 回報進度的位置是過濾後陣列（忽略空白等不影響比對的字元）的索引，換算回原始陣列的索引，
  // 呼叫端才能正確對應回頁碼。
  const onProgress = options.onProgress
    ? (filteredPos: number, filteredTotal: number) => {
        const originalPos = filteredTotal > 0 ? (left.map[Math.min(filteredPos, left.map.length - 1)] ?? leftChars.length) : 0;
        options.onProgress!(originalPos, leftChars.length);
      }
    : undefined;
  const yielder = createYielder(options.isCancelled, onProgress, left.chars.length);
  const runs = left.chars.length === 0 && right.chars.length === 0 ? [] : await diffBox(left.chars, 0, left.chars.length, right.chars, 0, right.chars.length, yielder);
  const groups = mergeRuns(runs);

  const toOriginal = (map: number[], filteredIndex: number, isEnd: boolean): number => {
    if (map.length === 0) return 0;
    if (filteredIndex >= map.length) return map[map.length - 1] + 1;
    return isEnd ? map[filteredIndex - 1] + 1 : map[filteredIndex];
  };

  const spans = groups.map((g) => ({
    kind: g.kind,
    leftStart: toOriginal(left.map, g.aStart, false),
    leftEnd: g.aStart === g.aEnd ? toOriginal(left.map, g.aStart, false) : toOriginal(left.map, g.aEnd, true),
    rightStart: toOriginal(right.map, g.bStart, false),
    rightEnd: g.bStart === g.bEnd ? toOriginal(right.map, g.bStart, false) : toOriginal(right.map, g.bEnd, true),
  }));
  return slideAndMergeBoundaries(spans, leftChars, rightChars);
}

export interface DiffCharPage {
  ch: string;
  page: number;
}

export interface DiffEntry {
  kind: Exclude<DiffSpan["kind"], "equal">;
  leftPage: number | null;
  rightPage: number | null;
  leftText: string;
  rightText: string;
}

function pageAt(flat: DiffCharPage[], idx: number): number | null {
  if (!flat.length) return null;
  const clamped = Math.min(Math.max(idx, 0), flat.length - 1);
  return flat[clamped]?.page ?? null;
}

function snippet(flat: DiffCharPage[], start: number, end: number, max = 60): string {
  const text = flat
    .slice(start, end)
    .map((c) => c.ch)
    .join("");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 把差異區段整理成人看得懂的清單（略過 equal），供畫面上的差異列表與匯出報告使用。 */
export function summarizeDiffSpans(spans: DiffSpan[], leftFlat: DiffCharPage[], rightFlat: DiffCharPage[]): DiffEntry[] {
  return spans
    .filter((s): s is DiffSpan & { kind: Exclude<DiffSpan["kind"], "equal"> } => s.kind !== "equal")
    .map((s) => ({
      kind: s.kind,
      leftPage: pageAt(leftFlat, s.leftStart),
      rightPage: pageAt(rightFlat, s.rightStart),
      leftText: snippet(leftFlat, s.leftStart, s.leftEnd),
      rightText: snippet(rightFlat, s.rightStart, s.rightEnd),
    }));
}

interface LineChar {
  ch: string;
  page: number;
  line: number;
}

/**
 * 找出每一頁「第一行」與「最後一行」中，在多數頁面重複出現、只有數字不同的行（例如頁首的文件名稱、
 * 頁尾的頁碼「第 N 頁」），視為頁首／頁尾／頁碼，回傳這些行的 `頁碼:行號` 識別字串，供比對時排除。
 * 只檢查每頁的第一行與最後一行（頁首頁尾最常出現的位置），避免誤判內文中恰好重複的句子。
 */
export function detectHeaderFooterLines(flat: LineChar[]): Set<string> {
  const textByLine = new Map<string, string[]>();
  const linesByPage = new Map<number, number[]>();
  for (const c of flat) {
    const key = `${c.page}:${c.line}`;
    const arr = textByLine.get(key);
    if (arr) arr.push(c.ch);
    else textByLine.set(key, [c.ch]);
    const lines = linesByPage.get(c.page);
    if (lines) {
      if (lines[lines.length - 1] !== c.line) lines.push(c.line);
    } else {
      linesByPage.set(c.page, [c.line]);
    }
  }

  const normalize = (text: string): string =>
    [...text]
      .map(normalizeDiffChar)
      .join("")
      .trim()
      .replace(/\s+/g, " ")
      .replace(/\d+/g, "#");

  const pages = [...linesByPage.keys()];
  const excluded = new Set<string>();
  if (pages.length < 2) return excluded;
  const threshold = Math.max(2, Math.ceil(pages.length / 2));

  const scanPosition = (pick: (lines: number[]) => number | undefined) => {
    const groups = new Map<string, string[]>();
    for (const page of pages) {
      const line = pick(linesByPage.get(page) ?? []);
      if (line === undefined) continue;
      const text = normalize((textByLine.get(`${page}:${line}`) ?? []).join(""));
      if (!text) continue;
      const key = `${page}:${line}`;
      const list = groups.get(text);
      if (list) list.push(key);
      else groups.set(text, [key]);
    }
    for (const keys of groups.values()) {
      if (keys.length >= threshold) for (const key of keys) excluded.add(key);
    }
  };

  scanPosition((lines) => lines[0]);
  scanPosition((lines) => lines[lines.length - 1]);
  return excluded;
}

/** 排除 detectHeaderFooterLines 找出的頁首／頁尾／頁碼行，回傳過濾後的字元陣列（用於比對）。 */
export function filterHeaderFooterChars<T extends { page: number; line: number }>(flat: T[], excluded: Set<string>): T[] {
  if (excluded.size === 0) return flat;
  return flat.filter((c) => !excluded.has(`${c.page}:${c.line}`));
}
