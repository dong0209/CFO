import type { Rect, TableCellFormat, TableCellValue, TableLine } from "./types";

/**
 * 判讀一個儲存格文字的型別與數值：
 * - 帳號、統編等含前導零或以空格／連字號分隔的號碼，一律維持文字。
 * - 日期維持原始文字（不轉換成西元或民國年）。
 * - 其餘文字嘗試解析成數字：千分位逗號、括號代表負數、百分比、貨幣符號（$、NT$、US$、¥、£、€、元）。
 * - 看起來像數字但無法明確判讀時（例如混有辨識錯誤的字元），維持文字並標記為低信心，絕不自動猜測。
 */
export function classifyCellText(raw: string): TableCellValue {
  const text = raw.trim();
  const asText = (confidence: "high" | "low" = "high"): TableCellValue => ({ text, kind: "text", value: null, format: "plain", confidence });
  if (!text) return asText();

  // 日期：含常見日期分隔符號或中文年月日
  if (/[/年月日]/.test(text) && /\d/.test(text)) return asText();

  // 帳號、統編等：去除空格與連字號後整串是數字，且有前導零或長度夠長（視為帳號／證號，不是金額）
  const compact = text.replace(/[\s-]/g, "");
  const hasInternalSeparator = /\d[\s-]\d/.test(text); // 連字號／空格在數字中間才算分隔符號，開頭的「-」是負號
  if (/^\d+$/.test(compact) && hasInternalSeparator) return asText(); // 含空格或連字號分隔的號碼（電話、帳號）
  if (/^\d+$/.test(compact) && (compact[0] === "0" || compact.length >= 8)) return asText();

  let rest = text;
  let negative = false;
  if (/^\(.*\)$/.test(rest)) {
    negative = true;
    rest = rest.slice(1, -1).trim();
  } else if (rest.startsWith("-")) {
    negative = true;
    rest = rest.slice(1).trim();
  }

  let format: TableCellFormat = "plain";
  const currencyPrefix = /^(NT\$|US\$|\$|¥|£|€)/.exec(rest);
  if (currencyPrefix) {
    format = "currency";
    rest = rest.slice(currencyPrefix[0].length).trim();
  } else if (rest.endsWith("元")) {
    format = "currency";
    rest = rest.slice(0, -1).trim();
  }
  if (rest.endsWith("%")) {
    format = format === "currency" ? format : "percent";
    rest = rest.slice(0, -1).trim();
  }

  const hadDigit = /\d/.test(rest);
  const core = rest.replace(/,/g, "");
  if (hadDigit && /^\d+(\.\d+)?$/.test(core)) {
    let value = Number(core);
    if (negative) value = -value;
    if (format === "percent") value /= 100;
    return { text, kind: "number", value, format, confidence: "high" };
  }

  // 像數字（含數字）卻無法乾淨解析（例如混有無法辨識的字元）：維持文字，標記低信心供人工確認，絕不自動猜測
  if (hadDigit) return asText("low");
  return asText();
}

/** 依 x 座標群聚文字的「起點」成欄；回傳欄分隔線（n+1 個值，含左右兩端）。 */
export function detectColumnBoundaries(lines: TableLine[], regionRect: Rect | null): number[] {
  const words = lines.flatMap((l) => l.words);
  if (!words.length) return regionRect ? [regionRect[0], regionRect[2]] : [0, 0];
  const left = regionRect ? regionRect[0] : Math.min(...words.map((w) => w.rect[0]));
  const right = regionRect ? regionRect[2] : Math.max(...words.map((w) => w.rect[2]));
  const starts = [...words.map((w) => w.rect[0])].sort((a, b) => a - b);
  const avgCharWidth = words.reduce((sum, w) => sum + (w.rect[2] - w.rect[0]) / Math.max(1, w.text.length), 0) / words.length;
  const gap = Math.max(8, avgCharWidth * 2);
  const clusters: number[] = [];
  let clusterStart = starts[0];
  let prev = starts[0];
  for (let i = 1; i <= starts.length; i++) {
    const x = starts[i];
    if (x === undefined || x - prev > gap) {
      clusters.push(clusterStart);
      if (x === undefined) break;
      clusterStart = x;
    }
    prev = x;
  }
  const boundaries = [left];
  for (let i = 1; i < clusters.length; i++) boundaries.push((clusters[i - 1] + clusters[i]) / 2);
  boundaries.push(right + 1);
  return boundaries;
}

/** 依欄分隔線把每一行的文字分配到各欄，回傳文字格線（一列一個字串陣列）。 */
function columnOf(word: { rect: Rect }, columnBoundaries: number[], columnCount: number): number {
  const center = (word.rect[0] + word.rect[2]) / 2;
  for (let i = 0; i < columnCount; i++) {
    if (center >= columnBoundaries[i] && center < columnBoundaries[i + 1]) return i;
  }
  return columnCount - 1;
}

export function buildGrid(lines: TableLine[], columnBoundaries: number[]): string[][] {
  const columnCount = Math.max(1, columnBoundaries.length - 1);
  return lines.map((line) => {
    const cells: string[][] = Array.from({ length: columnCount }, () => []);
    for (const word of [...line.words].sort((a, b) => a.rect[0] - b.rect[0])) {
      cells[columnOf(word, columnBoundaries, columnCount)].push(word.text);
    }
    return cells.map((parts) => parts.join(" ").trim());
  });
}

/**
 * 依同一套欄分隔線，標出哪些儲存格落在低信心 OCR 範圍內（只要有一個字低信心，整格就算低信心）。
 * 必須與 buildGrid 使用同一份 `lines`／`columnBoundaries`，兩者的列、欄索引才會一一對應。
 */
export function buildConfidenceGrid(lines: TableLine[], columnBoundaries: number[]): boolean[][] {
  const columnCount = Math.max(1, columnBoundaries.length - 1);
  return lines.map((line) => {
    const low = Array.from({ length: columnCount }, () => false);
    for (const word of line.words) {
      if (word.lowConfidence) low[columnOf(word, columnBoundaries, columnCount)] = true;
    }
    return low;
  });
}

/** 合併兩個相鄰欄（移除 `index` 右邊那條分隔線）。 */
export function mergeColumns(columnBoundaries: number[], index: number): number[] {
  if (index < 0 || index + 2 >= columnBoundaries.length) return columnBoundaries;
  return columnBoundaries.filter((_, i) => i !== index + 1);
}

/** 在第 `index` 欄的中點插入一條新的分隔線，把該欄一分為二。 */
export function splitColumn(columnBoundaries: number[], index: number): number[] {
  if (index < 0 || index + 1 >= columnBoundaries.length) return columnBoundaries;
  const mid = (columnBoundaries[index] + columnBoundaries[index + 1]) / 2;
  const next = [...columnBoundaries];
  next.splice(index + 1, 0, mid);
  return next;
}

/** 儲存格手動修改記錄：key 為 `${列}:${欄}`，value 為使用者輸入的文字。 */
export type EditedCells = Map<string, string>;

/**
 * 合併欄位（第 17 點）：合併或分割欄位會依新的分隔線從原始文字重新判讀整個表格，若不特別處理，
 * 使用者先前手動修改過的儲存格內容會被蓋掉、回復成重新判讀的結果。這裡把修改記錄依合併規則換算成
 * 合併後的欄位索引，套用時再蓋回重新判讀出的格子，使用者的修改才不會遺失。
 * 合併 index 與 index+1 兩欄：兩邊都改過時依序接起來（與 mergeRows 合併儲存格文字的方式一致）。
 */
export function remapEditsForMergeColumns(edits: EditedCells, index: number): EditedCells {
  const next: EditedCells = new Map();
  const merging = new Map<number, [string | undefined, string | undefined]>();
  for (const [key, value] of edits) {
    const [r, c] = key.split(":").map(Number);
    if (c === index || c === index + 1) {
      const pair = merging.get(r) ?? [undefined, undefined];
      pair[c === index ? 0 : 1] = value;
      merging.set(r, pair);
    } else {
      next.set(c > index + 1 ? `${r}:${c - 1}` : key, value);
    }
  }
  for (const [r, [left, right]] of merging) {
    const joined = [left, right].filter((v) => v !== undefined && v !== "").join(" ");
    if (joined) next.set(`${r}:${index}`, joined);
  }
  return next;
}

/**
 * 分割欄位（第 17 點）：被分割的那一欄本身，修改過的文字無法判斷該歸到分割後的哪一半，不帶過去
 * （分割後那兩欄會是重新判讀的結果，使用者可以再手動調整）；其餘欄位的修改記錄保留，欄位索引依
 * 新插入的分隔線往後移一位。
 */
export function remapEditsForSplitColumn(edits: EditedCells, index: number): EditedCells {
  const next: EditedCells = new Map();
  for (const [key, value] of edits) {
    const [r, c] = key.split(":").map(Number);
    if (c === index) continue;
    next.set(c > index ? `${r}:${c + 1}` : key, value);
  }
  return next;
}

/** 合併兩個相鄰列（把下一列的每欄文字接到這一列後面）。 */
export function mergeRows(grid: string[][], index: number): string[][] {
  if (index < 0 || index + 1 >= grid.length) return grid;
  const merged = grid[index].map((cell, i) => [cell, grid[index + 1][i]].filter(Boolean).join(" "));
  return [...grid.slice(0, index), merged, ...grid.slice(index + 2)];
}

/** 把多頁的表格格線（文字）接起來；`removeRepeatedHeader` 時，第二頁（含）之後若第一列與第一頁第一列完全相同就略過。 */
export function concatGrids(pages: string[][][], removeRepeatedHeader: boolean): string[][] {
  return concatParallel(pages, pages, removeRepeatedHeader);
}

/**
 * 依文字格線（`textPages`）判斷哪些列是重複的標題列而要略過，把同樣位置對應的另一組格線
 * （例如 buildConfidenceGrid 產生的低信心標記）接起來；`pages` 與 `textPages` 的列、欄
 * 必須一一對應（同一份 `lines`／`columnBoundaries` 算出來的）。
 */
export function concatParallel<T>(pages: T[][][], textPages: string[][][], removeRepeatedHeader: boolean): T[][] {
  if (!pages.length) return [];
  const header = textPages[0]?.[0];
  const result: T[][] = [];
  pages.forEach((grid, pageIndex) => {
    grid.forEach((row, rowIndex) => {
      const textRow = textPages[pageIndex]?.[rowIndex];
      if (pageIndex > 0 && rowIndex === 0 && removeRepeatedHeader && header && textRow && textRow.join("\u0001") === header.join("\u0001")) return;
      result.push(row);
    });
  });
  return result;
}

/**
 * 判讀整份格線的每個儲存格；`confidenceGrid`（來自 buildConfidenceGrid／concatParallel）有標記的
 * 儲存格一律強制視為低信心，即使文字本身看起來能乾淨解析成數字，也不會自動當作數字使用。
 */
export function classifyGrid(textGrid: string[][], confidenceGrid?: boolean[][]): TableCellValue[][] {
  return textGrid.map((row, r) =>
    row.map((text, c) => {
      const value = classifyCellText(text);
      if (confidenceGrid?.[r]?.[c]) return { ...value, kind: "text", value: null, confidence: "low" };
      return value;
    }),
  );
}

function csvField(text: string): string {
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 匯出成 CSV（UTF-8 BOM，Excel 開啟時中文不會變亂碼）；一律用原始顯示文字，不用換算後的數值。 */
export function buildCsv(rows: TableCellValue[][]): Uint8Array {
  const text = rows.map((row) => row.map((cell) => csvField(cell.text)).join(",")).join("\r\n");
  return new TextEncoder().encode(`\uFEFF${text}`);
}
