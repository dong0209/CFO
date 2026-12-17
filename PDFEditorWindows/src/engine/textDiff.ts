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
  /** 在每一輪遞迴／每一步 d 呼叫：節流地把控制權交還事件迴圈，並檢查是否已取消。 */
  tick(): Promise<void>;
}

function createYielder(isCancelled?: () => boolean): DiffYielder {
  let lastYield = Date.now();
  let calls = 0;
  return {
    async tick() {
      calls++;
      if (isCancelled?.()) throw new DiffCancelledError();
      if (calls % 16 === 0 || Date.now() - lastYield > 20) {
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
    await yielder.tick();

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
  await yielder.tick();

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
  const yielder = createYielder(options.isCancelled);
  const runs = left.chars.length === 0 && right.chars.length === 0 ? [] : await diffBox(left.chars, 0, left.chars.length, right.chars, 0, right.chars.length, yielder);
  const groups = mergeRuns(runs);

  const toOriginal = (map: number[], filteredIndex: number, isEnd: boolean): number => {
    if (map.length === 0) return 0;
    if (filteredIndex >= map.length) return map[map.length - 1] + 1;
    return isEnd ? map[filteredIndex - 1] + 1 : map[filteredIndex];
  };

  return groups.map((g) => ({
    kind: g.kind,
    leftStart: toOriginal(left.map, g.aStart, false),
    leftEnd: g.aStart === g.aEnd ? toOriginal(left.map, g.aStart, false) : toOriginal(left.map, g.aEnd, true),
    rightStart: toOriginal(right.map, g.bStart, false),
    rightEnd: g.bStart === g.bEnd ? toOriginal(right.map, g.bStart, false) : toOriginal(right.map, g.bEnd, true),
  }));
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
