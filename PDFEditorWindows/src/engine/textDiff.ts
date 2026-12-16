import type { DiffSpan } from "./types";

/**
 * 兩版文件差異比對的純邏輯（不依賴 mupdf，方便單元測試）。
 * 比對以「字元」為單位，逐一略過空白字元（含換行、全形空白），所以排版重排、
 * 換行位置不同、前後多出的空白不會被當成差異；全形數字／英文字母會先轉成半形再比對，
 * 所以單純的全半形差異也不會被當成差異。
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

function filterSignificant(chars: string[]): Filtered {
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

type EditOp = { type: "equal" | "delete" | "insert"; a: number; b: number };

/**
 * Myers 最短編輯距離演算法，回傳以「保留（equal）／刪除（delete）／插入（insert）」
 * 表示的編輯序列（索引皆為過濾後陣列的索引）。
 */
function myersDiff(a: string[], b: string[]): EditOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }

  // 回溯重建編輯序列
  const ops: EditOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const prevV = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: "equal", a: x - 1, b: y - 1 });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ type: "insert", a: x, b: y - 1 });
      else ops.push({ type: "delete", a: x - 1, b: y });
      x = prevX;
      y = prevY;
    }
  }
  ops.reverse();
  return ops;
}

/** 把逐字元的編輯序列（equal/delete/insert）合併成連續區段，並把相鄰的 delete+insert 視為同一筆「變更」。 */
function groupOps(ops: EditOp[]): Array<{ kind: "equal" | "delete" | "insert" | "replace"; aStart: number; aEnd: number; bStart: number; bEnd: number }> {
  type Run = { kind: "equal" | "delete" | "insert"; aStart: number; aEnd: number; bStart: number; bEnd: number };
  const runs: Run[] = [];
  for (const op of ops) {
    const last = runs[runs.length - 1];
    if (op.type === "equal") {
      if (last && last.kind === "equal" && last.aEnd === op.a && last.bEnd === op.b) {
        last.aEnd = op.a + 1;
        last.bEnd = op.b + 1;
      } else {
        runs.push({ kind: "equal", aStart: op.a, aEnd: op.a + 1, bStart: op.b, bEnd: op.b + 1 });
      }
    } else if (op.type === "delete") {
      if (last && last.kind === "delete" && last.aEnd === op.a) {
        last.aEnd = op.a + 1;
      } else {
        runs.push({ kind: "delete", aStart: op.a, aEnd: op.a + 1, bStart: op.b, bEnd: op.b });
      }
    } else {
      if (last && last.kind === "insert" && last.bEnd === op.b) {
        last.bEnd = op.b + 1;
      } else {
        runs.push({ kind: "insert", aStart: op.a, aEnd: op.a, bStart: op.b, bEnd: op.b + 1 });
      }
    }
  }
  // 相鄰的 delete 接 insert（或 insert 接 delete）視為一筆「變更」（黃色），而不是分開的刪除＋新增
  const merged: Array<{ kind: "equal" | "delete" | "insert" | "replace"; aStart: number; aEnd: number; bStart: number; bEnd: number }> = [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const next = runs[i + 1];
    if (next && ((r.kind === "delete" && next.kind === "insert") || (r.kind === "insert" && next.kind === "delete"))) {
      merged.push({ kind: "replace", aStart: Math.min(r.aStart, next.aStart), aEnd: Math.max(r.aEnd, next.aEnd), bStart: Math.min(r.bStart, next.bStart), bEnd: Math.max(r.bEnd, next.bEnd) });
      i++;
    } else {
      merged.push(r);
    }
  }
  return merged;
}

/**
 * 比對兩份文件已攤平（跨頁串接）的字元陣列，回傳差異區段列表（已依原始索引，含空白字元）。
 * `leftChars`／`rightChars` 應包含完整文字（含空白、換行），比對時會自動忽略空白差異。
 */
export function diffDocumentChars(leftChars: string[], rightChars: string[]): DiffSpan[] {
  const left = filterSignificant(leftChars);
  const right = filterSignificant(rightChars);
  const ops = myersDiff(left.chars, right.chars);
  const groups = groupOps(ops);

  const toOriginal = (map: number[], filteredIndex: number, isEnd: boolean): number => {
    if (map.length === 0) return 0;
    if (filteredIndex >= map.length) return map[map.length - 1] + 1;
    return isEnd ? map[filteredIndex - 1] + 1 : map[filteredIndex];
  };

  return groups.map((g) => ({
    kind: g.kind,
    leftStart: g.aStart === g.aEnd ? toOriginal(left.map, g.aStart, false) : toOriginal(left.map, g.aStart, false),
    leftEnd: g.aStart === g.aEnd ? toOriginal(left.map, g.aStart, false) : toOriginal(left.map, g.aEnd, true),
    rightStart: g.bStart === g.bEnd ? toOriginal(right.map, g.bStart, false) : toOriginal(right.map, g.bStart, false),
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
