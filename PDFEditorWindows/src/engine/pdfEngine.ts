import * as mupdf from "mupdf";
import { centeredOrigin, concat, inflate, invert, normalizeRect, pointsBounds, quadBounds, rectContains, rectsIntersect, stampOrigin, textMatrix, transformPoint } from "./geometry";
import { cleanFontName, type FontRequest, fontRequestFor, isReliableText, ocrFontRequest } from "./fonts";
import { chunk, moveItems, renderPageNumber } from "./pageRanges";
import {
  bytesToBinaryString, bytesToHex, buildDetachedSignature, concatBytes, formatPdfDate, hexToBytes, parsePdfDate, parsePfx, verifyDetachedSignature, writeAsciiAt,
} from "./pdfSign";
import { scanText } from "./redaction";
import type {
  AnnotInfo, DocInfo, DocxPageData, ImageFormat, LinkInfo, MarkupKind, Matrix, MergeBookItem, MergeBookOptions, OcrLine, OpenResult, OutlineNode,
  CompressLevel, DiffChar, DiffSpanKind, DocMetadata, ExtractedImage, FormFieldSpec, PageInfo, PageNumberOptions, Point, Quad, Rect, RenderResult, RGB, SaveOptions, SearchHit, ShapeKind,
  EditorPageImage, FontData, ImageEditObject, ImageEditResult,
  RedactionMatch, RedactionRuleDef, RedactionScanResult, SignatureCheckResult,
  TableLine, TextBoxStyle, TextLine, TextSelection, WatermarkOptions, WidgetInfo, WidgetKind,
} from "./types";

type OutlineItems = NonNullable<ReturnType<mupdf.PDFDocument["loadOutline"]>>;

const ROLE_KEY = "PDFEditorRole";
const STAMP_KEY = "PDFEditorStamp";
const WRAP_KEY = "PDFEditorWrap";
/** 頁面上低信心 OCR 文字的外框（4 個數字一組攤平存放），供表格擷取等功能提醒人工確認，絕不自動猜測。 */
const OCR_LOW_CONFIDENCE_KEY = "PDFEditorOcrLow";
/** 信心值低於這個門檻的 OCR 文字行視為「不確定」，即使已高於 20（garbage 門檻）仍會標記起來。 */
const OCR_LOW_CONFIDENCE_THRESHOLD = 85;
const FONT_KEY = "PDFEditorFont";
const FONT_STYLE_KEY = "PDFEditorFontStyle";
/** 使用者在建立表單欄位時指定的 Tab 鍵移動順序，用來重新排列頁面 /Annots 中表單欄位的順序 */
const TAB_ORDER_KEY = "PDFEditorTabOrder";
/** 外觀由本程式以自選字型產生；移動時只平移外框，不可讓 MuPDF 重新產生外觀 */
const CUSTOM_AP_KEY = "PDFEditorCustomAP";

const METADATA_KEY_MAP: Record<keyof DocMetadata, string> = {
  title: "info:Title",
  author: "info:Author",
  subject: "info:Subject",
  keywords: "info:Keywords",
  creator: "info:Creator",
  producer: "info:Producer",
};
const METADATA_FIELD_LABELS: Record<keyof DocMetadata, string> = {
  title: "標題",
  author: "作者",
  subject: "主旨",
  keywords: "關鍵字",
  creator: "建立軟體",
  producer: "製作軟體",
};
const A4: [number, number] = [595.28, 841.89];

/** 數位簽章 /Contents 預留的十六進位字元數（8KB），足夠容納 RSA-4096 與多張憑證鏈的 CMS 簽章。 */
const SIG_CONTENTS_HEX_LEN = 16384;
/** 數位簽章 /ByteRange 每個數字預留的位數；9 位數可支援到約 9.5 億位元組（約 950MB）的檔案。 */
const SIG_BYTERANGE_DIGITS = 9;
/** 數位簽章 /ByteRange 的佔位數字；必須在 32 位元整數範圍內（mupdf 的 newInteger 以 32 位元儲存）。 */
const SIG_BYTERANGE_PLACEHOLDER = 999999999;

interface DocEntry {
  doc: mupdf.PDFDocument;
  /** 目前已驗證的開啟密碼 */
  password: string | null;
  /** 字型字典（物件編號）載入後在 MuPDF 中的名稱 */
  fontNames: Map<number, string | null>;
  /** 開啟時的原始位元組；驗證數位簽章需要對照簽署當時實際存在的檔案內容，不能用重新存檔後的版本。 */
  rawBytes: Uint8Array;
}

/**
 * PDF 引擎：以 MuPDF 處理所有讀寫。所有修改都包在 journal operation 中，因此可以復原／重做。
 * 在 Web Worker 中執行，也可在 Node 中直接測試。
 */
export class PdfEngine {
  private docs = new Map<number, DocEntry>();
  private nextId = 1;
  private cjkFont: mupdf.Font | null = null;
  private loadedPages: mupdf.PDFPage[] = [];
  private depth = 0;

  constructor() {
    // 每次呼叫結束時釋放期間載入的頁面。MuPDF 會快取已載入頁面的註解清單，
    // 若不釋放，平面化、復原等修改頁面字典的操作之後會讀到過時的註解。
    const self = this as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(PdfEngine.prototype)) {
      const method = self[name];
      if (["constructor", "load", "releasePages"].includes(name) || typeof method !== "function") continue;
      self[name] = (...args: unknown[]) => {
        this.depth++;
        try {
          return (method as (...a: unknown[]) => unknown).apply(this, args);
        } finally {
          if (--this.depth === 0) this.releasePages();
        }
      };
    }
  }

  private load(doc: mupdf.PDFDocument, index: number): mupdf.PDFPage {
    const page = doc.loadPage(index);
    this.loadedPages.push(page);
    return page;
  }

  private releasePages() {
    for (const page of this.loadedPages) {
      for (const annot of page._annots ?? []) annot.destroy();
      for (const widget of page._widgets ?? []) widget.destroy();
      page.destroy();
    }
    this.loadedPages = [];
  }

  // MARK: - 開啟與建立

  open(data: Uint8Array): OpenResult {
    // mupdf 剖析壞檔（例如缺頁表、xref 或 trailer 損毀）時會直接丟出英文技術訊息（例如
    // "no objects found"），不是看得懂的中文說明；這裡統一接住並換成固定的中文訊息，
    // 不嘗試依訊息內容猜測細節（原始錯誤種類很多，逐一比對文字並不可靠）。
    let doc: mupdf.PDFDocument | null;
    try {
      doc = mupdf.Document.openDocument(data, "application/pdf").asPDF();
    } catch {
      throw new Error("檔案已損壞或不是有效的 PDF 檔案，無法開啟");
    }
    if (!doc) throw new Error("檔案已損壞或不是有效的 PDF 檔案，無法開啟");
    const id = this.register(doc, data);
    return { id, needsPassword: doc.needsPassword() };
  }

  unlock(id: number, password: string): boolean {
    const entry = this.entry(id);
    const ok = entry.doc.authenticatePassword(password) !== 0;
    if (ok) {
      entry.password = password;
      this.ensureJournal(entry.doc);
    }
    return ok;
  }

  createBlank(size: [number, number] = A4): number {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(0, doc.addPage([0, 0, size[0], size[1]], 0, {}, ""));
    return this.register(doc);
  }

  /** 每張圖片一頁，頁面大小依圖片解析度（無解析度資訊時以 96 dpi 計算）。 */
  createFromImages(images: Uint8Array[]): number {
    const doc = new mupdf.PDFDocument();
    for (const data of images) {
      const image = new mupdf.Image(data);
      const xres = image.getXResolution() || 96;
      const yres = image.getYResolution() || 96;
      const width = (image.getWidth() * 72) / xres;
      const height = (image.getHeight() * 72) / yres;
      const ref = doc.addImage(image);
      const resources = { XObject: { Im0: ref } };
      const contents = `q ${fmt(width)} 0 0 ${fmt(height)} 0 0 cm /Im0 Do Q`;
      doc.insertPage(-1, doc.addPage([0, 0, width, height], 0, resources, contents));
    }
    if (doc.countPages() === 0) throw new Error("沒有可讀取的圖片");
    return this.register(doc);
  }

  merge(datas: Uint8Array[], passwords: Array<string | null> = []): number {
    const target = new mupdf.PDFDocument();
    datas.forEach((data, index) => {
      const source = mupdf.Document.openDocument(data, "application/pdf").asPDF();
      if (!source) throw new Error("不是有效的 PDF 檔案");
      if (source.needsPassword() && !source.authenticatePassword(passwords[index] ?? "")) throw new Error("需要密碼");
      graftAll(target, source, target.countPages());
    });
    return this.register(target);
  }

  /**
   * 合併成冊：依序合併多份 PDF，並可選擇加入封面、每份文件前的分隔頁、自動產生的目錄頁（可點擊跳轉）、
   * 連續頁碼；每份文件原有的書籤會完整保留、降一層放在以該文件標題命名的書籤底下。
   * 目錄頁碼與頁底頁碼一律採同一套算法（封面不計入），兩者永遠一致；目錄項目放不下時會自動增加目錄頁。
   */
  mergeIntoBook(items: MergeBookItem[], options: MergeBookOptions): number {
    const target = new mupdf.PDFDocument();
    const [pageW, pageH] = A4;

    const sources = items.map((item) => {
      const source = mupdf.Document.openDocument(item.data, "application/pdf").asPDF();
      if (!source) throw new Error("不是有效的 PDF 檔案");
      if (source.needsPassword() && !source.authenticatePassword(item.password ?? "")) throw new Error("需要密碼");
      return { source, title: item.title, pageCount: source.countPages(), outline: resolveOutlineTree(source) };
    });

    const addBlankPage = (): mupdf.PDFPage => {
      const page = target.addPage([0, 0, pageW, pageH], 0, {}, "");
      target.insertPage(target.countPages(), page);
      return this.load(target, target.countPages() - 1);
    };

    const centerText = (page: mupdf.PDFPage, text: string, y: number, size: number) => {
      const width = this.textWidth(text) * size;
      const origin = centeredOrigin([pageW / 2, y], width, size, 0);
      this.appendText(target, page, [{ text, matrix: textMatrix(origin, size) }], [0, 0, 0], 1, false, "mergebook");
    };

    // 頁碼（目錄與頁底共用）：封面不計入，第一個非封面頁一律顯示為「1」
    const startPage = options.cover ? 1 : 0;
    const numberOf = (absoluteIndex: number) => absoluteIndex - startPage + 1;

    if (options.cover) centerText(addBlankPage(), options.coverTitle || "合併文件", pageH / 2, 28);

    // 目錄版面：固定每頁的標題起始位置與行高，先算出需要幾頁，整批插入空白頁，
    // 之後再回填內容與連結——頁數必須在合併任何一份文件之前就決定，才不會讓後面的頁碼位移。
    const tocMargin = 56;
    const tocLineHeight = 22;
    const tocTextSize = 13;
    const tocStartY = 120;
    const tocLinesPerPage = Math.max(1, Math.floor((pageH - tocMargin - tocStartY) / tocLineHeight));
    const tocPageCount = options.toc ? Math.max(1, Math.ceil(sources.length / tocLinesPerPage)) : 0;
    const tocPages: mupdf.PDFPage[] = [];
    for (let i = 0; i < tocPageCount; i++) tocPages.push(addBlankPage());

    const tocLines: Array<{ title: string; page: number }> = [];
    const layout: Array<{ title: string; outline: OutlineNode[]; anchor: number; contentStart: number; pageCount: number }> = [];
    for (const s of sources) {
      const dividerPage = options.dividers ? addBlankPage() : null;
      if (dividerPage) centerText(dividerPage, s.title, pageH / 2, 22);
      const anchor = dividerPage ? target.countPages() - 1 : target.countPages();
      const contentStart = target.countPages();
      graftAll(target, s.source, contentStart);
      layout.push({ title: s.title, outline: s.outline, anchor, contentStart, pageCount: s.pageCount });
      tocLines.push({ title: s.title, page: anchor });
    }

    if (options.toc) {
      tocLines.forEach((line, i) => {
        const tocPage = tocPages[Math.floor(i / tocLinesPerPage)];
        const withinPage = i % tocLinesPerPage;
        if (withinPage === 0) centerText(tocPage, Math.floor(i / tocLinesPerPage) === 0 ? "目錄" : "目錄（續）", 80, 22);
        const y = tocStartY + withinPage * tocLineHeight;
        const pageLabel = String(numberOf(line.page));
        const labelWidth = this.textWidth(pageLabel) * tocTextSize;
        this.appendText(target, tocPage, [
          { text: line.title, matrix: textMatrix([tocMargin, y], tocTextSize) },
          { text: pageLabel, matrix: textMatrix([pageW - tocMargin - labelWidth, y], tocTextSize) },
        ], [0, 0, 0], 1, false, "mergebook-toc");
        tocPage.createLink([tocMargin, y - tocTextSize, pageW - tocMargin, y + tocTextSize * 0.3], pageUri(target, line.page));
      });
    }

    const outlineIterator = target.outlineIterator();
    for (const entry of layout) {
      appendOutlineSibling(outlineIterator, { title: entry.title, uri: pageUri(target, entry.anchor), open: true });
      if (entry.outline.length) {
        outlineIterator.prev();
        graftOutlineChildren(target, outlineIterator, entry.outline, entry.contentStart);
      }
    }

    const id = this.register(target);
    if (options.pageNumbers) {
      const pages = Array.from({ length: target.countPages() - startPage }, (_, i) => i + startPage);
      this.addPageNumbers(id, pages, {
        template: "{n} / {total}",
        startAt: 1 - startPage,
        position: "bottomCenter",
        fontSize: 10,
        color: [0, 0, 0],
        margin: 28,
      });
    }
    return id;
  }

  close(id: number): void {
    this.docs.get(id)?.doc.destroy();
    this.docs.delete(id);
  }

  private register(doc: mupdf.PDFDocument, rawBytes: Uint8Array = new Uint8Array()): number {
    const id = this.nextId++;
    this.docs.set(id, { doc, password: null, fontNames: new Map(), rawBytes });
    if (!doc.needsPassword()) this.ensureJournal(doc);
    return id;
  }

  private ensureJournal(doc: mupdf.PDFDocument) {
    try {
      doc.enableJournal();
    } catch {
      // 已啟用
    }
  }

  private entry(id: number): DocEntry {
    const entry = this.docs.get(id);
    if (!entry) throw new Error(`找不到文件 ${id}`);
    return entry;
  }

  private doc(id: number): mupdf.PDFDocument {
    return this.entry(id).doc;
  }

  private page(id: number, index: number): mupdf.PDFPage {
    const doc = this.doc(id);
    if (index < 0 || index >= doc.countPages()) throw new Error(`頁碼超出範圍：${index + 1}`);
    return this.load(doc, index);
  }

  /** 以可復原的 journal operation 執行修改。 */
  private op<T>(id: number, name: string, fn: (doc: mupdf.PDFDocument) => T): T {
    const doc = this.doc(id);
    doc.beginOperation(name);
    try {
      const result = fn(doc);
      doc.endOperation();
      return result;
    } catch (error) {
      doc.abandonOperation();
      throw error;
    }
  }

  // MARK: - 資訊

  info(id: number): DocInfo {
    const doc = this.doc(id);
    const pages: PageInfo[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = this.load(doc, i);
      const [x0, y0, x1, y1] = page.getBounds();
      const rotate = page.getObject().getInheritable("Rotate");
      pages.push({ width: x1 - x0, height: y1 - y0, rotation: rotate.isNumber() ? normalizeRotation(rotate.asNumber()) : 0 });
    }
    return {
      pageCount: pages.length,
      pages,
      outline: this.outline(id),
      canUndo: doc.canUndo(),
      canRedo: doc.canRedo(),
      isEncrypted: (doc.getMetaData("encryption") ?? "None") !== "None",
      title: doc.getMetaData("info:Title") ?? "",
    };
  }

  private outline(id: number): OutlineNode[] {
    return resolveOutlineTree(this.doc(id));
  }

  // MARK: - 渲染與文字

  render(id: number, pageIndex: number, scale: number, withAnnotations = true): RenderResult {
    const page = this.page(id, pageIndex);
    const matrix = mupdf.Matrix.scale(scale, scale);
    let pixmap: mupdf.Pixmap;
    if (withAnnotations) {
      pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
    } else {
      const bbox = mupdf.Rect.transform(page.getBounds(), matrix);
      pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false);
      pixmap.clear(255);
      const device = new mupdf.DrawDevice(matrix, pixmap);
      page.runPageContents(device, mupdf.Matrix.identity);
      device.close();
    }
    const result = { width: pixmap.getWidth(), height: pixmap.getHeight(), pixels: rgbToRgba(pixmap.getPixels(), pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride()) };
    pixmap.destroy();
    return result;
  }

  pageText(id: number, pageIndex: number): string {
    return this.page(id, pageIndex).toStructuredText("preserve-whitespace").asText();
  }

  /**
   * 表格擷取：取出頁面（或指定範圍）內每個字元的座標，依基線 y 座標自行分群成「列」
   * （不能直接沿用 MuPDF 的行／區塊分段——欄位間距較大的表格常被它拆成好幾個獨立區塊，
   * 同一列的文字反而不會分在一起），同一列內再依字元間距切成「字」。
   * 欄位偵測、儲存格合併／分割與數值判讀交由呼叫端（畫面）以純函式處理，這裡只負責取出文字與座標。
   * 沒有文字層（掃描檔）時 `hasText` 為 false，回傳空陣列。
   */
  extractTableLines(id: number, pageIndex: number, rect: Rect | null): { hasText: boolean; lines: TableLine[] } {
    if (!this.hasText(id, pageIndex)) return { hasText: false, lines: [] };
    const page = this.page(id, pageIndex);
    const lowConfidenceRects = this.ocrLowConfidenceRects(id, pageIndex);
    const chars: Array<{ c: string; bounds: Rect; size: number }> = [];
    page.toStructuredText("preserve-whitespace").walk({
      onChar(c, _origin, _font, size, quad) {
        if (!c.trim()) return;
        const bounds = quadBounds(quad as Quad);
        if (rect && !rectsIntersect(bounds, rect)) return;
        chars.push({ c, bounds, size });
      },
    });
    const unionRect = (items: Array<{ bounds: Rect }>): Rect => [
      Math.min(...items.map((i) => i.bounds[0])),
      Math.min(...items.map((i) => i.bounds[1])),
      Math.max(...items.map((i) => i.bounds[2])),
      Math.max(...items.map((i) => i.bounds[3])),
    ];
    const centerY = (b: Rect) => (b[1] + b[3]) / 2;
    const sorted = [...chars].sort((a, b) => centerY(a.bounds) - centerY(b.bounds) || a.bounds[0] - b.bounds[0]);
    const rowGroups: Array<typeof chars> = [];
    for (const ch of sorted) {
      const last = rowGroups[rowGroups.length - 1];
      if (last && Math.abs(centerY(last[0].bounds) - centerY(ch.bounds)) <= ch.size * 0.5) last.push(ch);
      else rowGroups.push([ch]);
    }
    const lines: TableLine[] = rowGroups.map((group) => {
      const byX = [...group].sort((a, b) => a.bounds[0] - b.bounds[0]);
      const words: TableLine["words"] = [];
      let current: typeof group = [];
      let lastRight: number | null = null;
      const flush = () => {
        if (current.length) {
          const wordRect = unionRect(current);
          const lowConfidence = lowConfidenceRects.some((r) => rectsIntersect(wordRect, r));
          words.push({ text: current.map((c) => c.c).join(""), rect: wordRect, ...(lowConfidence ? { lowConfidence: true } : {}) });
        }
        current = [];
      };
      for (const ch of byX) {
        if (lastRight !== null && ch.bounds[0] - lastRight > ch.size * 0.3) flush();
        current.push(ch);
        lastRight = ch.bounds[2];
      }
      flush();
      return { rect: unionRect(byX), words };
    });
    return { hasText: true, lines };
  }

  /**
   * 差異比對：依文件自身的閱讀順序取出頁面上每個字元（含空白、換行）與其所在矩形。
   * 沒有文字層（掃描檔）時回傳空陣列，呼叫端應提示先做 OCR。
   */
  extractDiffChars(id: number, pageIndex: number): DiffChar[] {
    if (!this.hasText(id, pageIndex)) return [];
    const page = this.page(id, pageIndex);
    const chars: DiffChar[] = [];
    let line = -1;
    page.toStructuredText("preserve-whitespace").walk({
      beginLine() {
        line++;
      },
      onChar(c, _origin, _font, _size, quad) {
        chars.push({ ch: c, rect: quadBounds(quad as Quad), line });
      },
    });
    return chars;
  }

  /** 把差異比對清單整理成一份可另存的 PDF 報告（每筆差異附上新舊頁碼與前後文摘要）。 */
  buildDiffReportPdf(
    leftName: string,
    rightName: string,
    entries: Array<{ kind: DiffSpanKind; leftPage: number | null; rightPage: number | null; leftText: string; rightText: string }>,
    unscanned: { leftPages: number[]; rightPages: number[] } = { leftPages: [], rightPages: [] },
  ): Uint8Array {
    const target = new mupdf.PDFDocument();
    const [pageW, pageH] = A4;
    const margin = 56;
    const maxWidth = pageW - margin * 2;
    const lineHeight = 17;
    const addBlankPage = (): mupdf.PDFPage => {
      const p = target.addPage([0, 0, pageW, pageH], 0, {}, "");
      target.insertPage(target.countPages(), p);
      return this.load(target, target.countPages() - 1);
    };
    let page = addBlankPage();
    let y = margin;
    const ensureSpace = (lines: number) => {
      if (y + lines * lineHeight > pageH - margin) {
        page = addBlankPage();
        y = margin;
      }
    };
    const write = (text: string, size: number, color: RGB = [0, 0, 0]) => {
      this.appendText(target, page, [{ text, matrix: textMatrix([margin, y], size) }], color, 1, false, "diffreport");
      y += lineHeight;
    };

    ensureSpace(4);
    write("差異比對報告", 18);
    y += 4;
    write(`舊版：${leftName}`, 11);
    write(`新版：${rightName}`, 11);
    write(`共 ${entries.length} 筆差異`, 11);
    if (unscanned.leftPages.length || unscanned.rightPages.length) {
      const note = `未比對的頁面（沒有文字層，掃描檔）：${unscanned.leftPages.length ? `舊版第 ${unscanned.leftPages.map((p) => p + 1).join("、")} 頁` : ""}${unscanned.leftPages.length && unscanned.rightPages.length ? "；" : ""}${unscanned.rightPages.length ? `新版第 ${unscanned.rightPages.map((p) => p + 1).join("、")} 頁` : ""}`;
      ensureSpace(this.wrapText(note, 10, maxWidth).length);
      this.wrapText(note, 10, maxWidth).forEach((line) => write(line, 10, [0.6, 0.45, 0]));
    }
    ensureSpace(2);
    this.wrapText("附註：圖片與印章等非文字內容不在比對範圍內；頁面文字如來自文字辨識（OCR），辨識結果可能有誤差，請人工覆核。", 10, maxWidth).forEach((line) => write(line, 10, [0.4, 0.4, 0.4]));
    y += 10;

    const kindLabel = (k: DiffSpanKind) => (k === "insert" ? "新增" : k === "delete" ? "刪除" : "變更");
    const kindColor = (k: DiffSpanKind): RGB => (k === "insert" ? [0, 0.5, 0] : k === "delete" ? [0.75, 0, 0] : [0.6, 0.45, 0]);

    entries.forEach((e, i) => {
      const header = `${i + 1}. [${kindLabel(e.kind)}] 舊版第 ${e.leftPage !== null ? e.leftPage + 1 : "—"} 頁 ／ 新版第 ${e.rightPage !== null ? e.rightPage + 1 : "—"} 頁`;
      const headerLines = this.wrapText(header, 11, maxWidth);
      const bodyLines: string[] = [];
      if (e.kind !== "insert" && e.leftText) bodyLines.push(...this.wrapText(`舊：${e.leftText}`, 10, maxWidth));
      if (e.kind !== "delete" && e.rightText) bodyLines.push(...this.wrapText(`新：${e.rightText}`, 10, maxWidth));
      ensureSpace(headerLines.length + bodyLines.length + 1);
      headerLines.forEach((line) => write(line, 11, kindColor(e.kind)));
      bodyLines.forEach((line) => write(line, 10));
      y += 6;
    });

    return target.saveToBuffer("garbage=compact,compress").asUint8Array().slice();
  }

  /** 依文字寬度把一行文字換行成多行，使每行不超過 maxWidth。 */
  private wrapText(text: string, size: number, maxWidth: number): string[] {
    const lines: string[] = [];
    let current = "";
    for (const ch of text) {
      const trial = current + ch;
      if (current && this.textWidth(trial) * size > maxWidth) {
        lines.push(current);
        current = ch;
      } else {
        current = trial;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [""];
  }

  selectText(id: number, pageIndex: number, from: Point, to: Point): TextSelection {
    const stext = this.page(id, pageIndex).toStructuredText("preserve-whitespace");
    return { quads: stext.highlight(from, to, 1000) as Quad[], text: stext.copy(from, to) };
  }

  search(id: number, query: string): SearchHit[] {
    const doc = this.doc(id);
    const needle = query.trim();
    if (!needle) return [];
    const hits: SearchHit[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = this.load(doc, i);
      const stext = page.toStructuredText("preserve-whitespace");
      for (const quads of stext.search(needle, "ignore-case")) {
        const [x0, y0, x1, y1] = quadBounds(quads[0] as Quad);
        const midY = (y0 + y1) / 2;
        const context = stext.copy([Math.max(0, x0 - 160), midY], [x1 + 200, midY]).replace(/\s+/g, " ").trim();
        hits.push({ page: i, quads: quads as Quad[], context: context || needle });
      }
      if (hits.length >= 2000) break;
    }
    return hits;
  }

  links(id: number, pageIndex: number): LinkInfo[] {
    const doc = this.doc(id);
    return this.page(id, pageIndex).getLinks().map((link) => {
      const uri = link.getURI();
      return { rect: link.getBounds() as Rect, uri, page: link.isExternal() ? null : safeResolve(doc, uri) };
    });
  }

  // MARK: - 註解

  annotations(id: number, pageIndex: number): AnnotInfo[] {
    return this.page(id, pageIndex).getAnnotations()
      .filter((a) => a.getType() !== "Popup")
      .map((a) => annotInfo(a, pageIndex));
  }

  allAnnotations(id: number): AnnotInfo[] {
    const doc = this.doc(id);
    const result: AnnotInfo[] = [];
    for (let i = 0; i < doc.countPages(); i++) result.push(...this.annotations(id, i));
    return result;
  }

  private findAnnot(page: mupdf.PDFPage, annotId: number): mupdf.PDFAnnotation {
    const annot = page.getAnnotations().find((a) => a.getObject().asIndirect() === annotId);
    if (!annot) throw new Error("找不到註解");
    return annot;
  }

  addMarkup(id: number, pageIndex: number, kind: MarkupKind, quads: Quad[], color: RGB, text = ""): number {
    if (quads.length === 0) throw new Error("沒有選取文字");
    return this.op(id, kind, () => {
      const annot = this.page(id, pageIndex).createAnnotation(kind);
      annot.setColor(color);
      annot.setQuadPoints(quads);
      if (kind === "Highlight") annot.setOpacity(0.5);
      if (text) annot.setContents(text);
      annot.update();
      return annot.getObject().asIndirect();
    });
  }

  addNote(id: number, pageIndex: number, at: Point, text: string, color: RGB): number {
    return this.op(id, "便利貼", () => {
      const annot = this.page(id, pageIndex).createAnnotation("Text");
      annot.setRect([at[0] - 10, at[1] - 10, at[0] + 10, at[1] + 10]);
      annot.setContents(text);
      annot.setColor(color);
      annot.setIcon("Note");
      annot.update();
      return annot.getObject().asIndirect();
    });
  }

  /**
   * 文字方塊：以使用者選的字型（`font`，缺字時用 `fallbackFont`）產生外觀並內嵌字型，
   * 在任何 PDF 閱讀器中看起來都一樣。沒有提供字型時使用標準字型。
   */
  addFreeText(id: number, pageIndex: number, at: Point, text: string, style: TextBoxStyle, font: FontData | null = null, fallbackFont: FontData | null = null): number {
    return this.op(id, "文字方塊", (doc) => {
      const page = this.page(id, pageIndex);
      const annot = page.createAnnotation("FreeText");
      this.writeFreeText(doc, annot, pageRotation(page), at, text, style, font, fallbackFont);
      return annot.getObject().asIndirect();
    });
  }

  /** 修改文字方塊的文字與字型（位置不變）。 */
  updateFreeText(id: number, pageIndex: number, annotId: number, text: string, style: TextBoxStyle, font: FontData | null = null, fallbackFont: FontData | null = null): void {
    this.op(id, "編輯文字", (doc) => {
      const page = this.page(id, pageIndex);
      const annot = this.findAnnot(page, annotId);
      const [x0, y0] = annot.getRect();
      this.writeFreeText(doc, annot, pageRotation(page), [x0, y0], text, style, font, fallbackFont);
    });
  }

  private writeFreeText(doc: mupdf.PDFDocument, annot: mupdf.PDFAnnotation, rotation: number, at: Point, text: string, style: TextBoxStyle, font: FontData | null, fallbackFont: FontData | null) {
    const primary = [font, fallbackFont].map((f, i) => (f ? loadFont(i === 0 ? "TextBox" : "Fallback", f.data, f.index ?? 0) : null)).filter((f): f is mupdf.Font => f !== null);
    const chain = this.fontChain({ bold: style.bold, italic: style.italic, serif: false, mono: false }, primary);
    const size = style.fontSize;
    const pad = 2;
    const lineHeight = size * 1.25;
    const lines = text.split("\n").map((line) => this.glyphRuns(line, chain));
    const width = Math.max(size, ...lines.map((runs) => runs.reduce((sum, run) => sum + run.width, 0) * size)) + pad * 2;
    const height = lines.length * lineHeight + pad * 2;

    annot.setRect([at[0], at[1], at[0] + width, at[1] + height]);
    annot.setDefaultAppearance("Helv", size, style.color);
    annot.setContents(text);
    annot.setBorderWidth(0);
    annot.update();

    const fonts = doc.newDictionary();
    const used = this.collectGlyphs(lines.flat());
    const names = new Map<mupdf.Font, string>();
    for (const [f, gidChars] of used) names.set(f, this.embedFont(doc, fonts, f, gidChars));
    const ops = [`${style.color.map(fmt).join(" ")} rg BT`];
    lines.forEach((runs, i) => {
      ops.push(`1 0 0 1 ${fmt(pad)} ${fmt(height - pad - size * 0.9 - i * lineHeight)} Tm`);
      for (const run of runs) ops.push(`/${names.get(run.font)} ${fmt(size)} Tf <${run.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`);
    });
    ops.push("ET");
    // 旋轉的頁面上，外觀串流要反向旋轉，文字在畫面上才會是正的
    annot.setAppearance(null, null, uprightMatrix(rotation, width, height), [0, 0, width, height], { Font: fonts }, ops.join("\n"));
    const obj = annot.getObject();
    obj.put(FONT_KEY, doc.newString(style.family ?? ""));
    obj.put(FONT_STYLE_KEY, doc.newString(`${style.bold ? "bold" : ""} ${style.italic ? "italic" : ""}`.trim()));
    obj.put(CUSTOM_AP_KEY, true);
  }

  addInk(id: number, pageIndex: number, strokes: Point[][], color: RGB, width: number): number {
    const valid = strokes.filter((s) => s.length > 0).map((s) => (s.length === 1 ? [s[0], [s[0][0] + 0.5, s[0][1] + 0.5] as Point] : s));
    if (valid.length === 0) throw new Error("沒有筆畫");
    return this.op(id, "手繪", () => {
      const annot = this.page(id, pageIndex).createAnnotation("Ink");
      annot.setInkList(valid);
      annot.setColor(color);
      annot.setBorderWidth(width);
      annot.update();
      return annot.getObject().asIndirect();
    });
  }

  addShape(id: number, pageIndex: number, kind: ShapeKind, from: Point, to: Point, color: RGB, width: number, fill: boolean): number {
    return this.op(id, "圖形", () => {
      const page = this.page(id, pageIndex);
      const rect = normalizeRect(from, to);
      let annot: mupdf.PDFAnnotation;
      switch (kind) {
        case "line":
        case "arrow":
          annot = page.createAnnotation("Line");
          annot.setLine(from, to);
          annot.setLineEndingStyles("None", kind === "arrow" ? "OpenArrow" : "None");
          annot.setColor(color);
          annot.setBorderWidth(width);
          break;
        case "whiteout":
          annot = page.createAnnotation("Square");
          annot.setRect(rect);
          annot.setColor([1, 1, 1]);
          annot.setInteriorColor([1, 1, 1]);
          annot.setBorderWidth(0);
          annot.setContents("白底遮蓋");
          annot.getObject().put(ROLE_KEY, "whiteout");
          break;
        case "redact":
          annot = page.createAnnotation("Redact");
          annot.setRect(rect);
          annot.setContents("待套用遮蓋");
          break;
        default:
          annot = page.createAnnotation(kind === "circle" ? "Circle" : "Square");
          annot.setRect(rect);
          annot.setColor(color);
          annot.setBorderWidth(width);
          if (fill) {
            annot.setInteriorColor(color);
            annot.setOpacity(0.35);
          }
      }
      annot.update();
      return annot.getObject().asIndirect();
    });
  }

  /** 圖片或簽名：以 Stamp 註解保存，可在其他 PDF 閱讀器中正常顯示。 */
  addImage(id: number, pageIndex: number, rect: Rect, image: Uint8Array, isSignature: boolean): number {
    return this.op(id, isSignature ? "簽名" : "插入圖片", (doc) => {
      const page = this.page(id, pageIndex);
      const annot = page.createAnnotation("Stamp");
      annot.setContents(isSignature ? "簽名" : "圖片");
      annot.update();
      // MuPDF 會依預設圖章調整外框比例，產生外觀前再設定一次
      annot.setRect(rect);
      // 自行產生外觀：旋轉的頁面上圖片也要是正的（MuPDF 內建的圖章外觀不會反向旋轉）
      const [x0, y0, x1, y1] = annot.getRect();
      const w = x1 - x0;
      const h = y1 - y0;
      const xobjects = doc.newDictionary();
      xobjects.put("Img", doc.addImage(new mupdf.Image(image)));
      annot.setAppearance(null, null, uprightMatrix(pageRotation(page), w, h), [0, 0, w, h], { XObject: xobjects }, `q ${fmt(w)} 0 0 ${fmt(h)} 0 0 cm /Img Do Q`);
      const obj = annot.getObject();
      obj.put(ROLE_KEY, isSignature ? "signature" : "image");
      obj.put(CUSTOM_AP_KEY, true);
      return obj.asIndirect();
    });
  }

  /**
   * 印章或戳記：與 {@link addImage} 相同的自訂外觀方式，但可設定透明度與旋轉角度，並一次套用到多個頁面
   * （同一個相對位置與大小）。旋轉完全在外觀內容串流中完成（以外觀框中心為軸心），外觀框本身維持
   * 1:1 對應頁面 Rect，避免 MuPDF 依外觀框自動縮放造成的變形；代價是旋轉角度較大時圖片四角可能被
   * 外觀框裁切，屬已知限制。
   */
  addStamp(id: number, pageIndices: number[], rect: Rect, image: Uint8Array, opacity: number, angle: number): number[] {
    return this.op(id, "蓋章", (doc) => {
      const imageRef = doc.addImage(new mupdf.Image(image));
      return pageIndices.map((pageIndex) => {
        const page = this.page(id, pageIndex);
        const annot = page.createAnnotation("Stamp");
        annot.setContents("印章");
        annot.update();
        annot.setRect(rect);
        const [x0, y0, x1, y1] = annot.getRect();
        const w = x1 - x0;
        const h = y1 - y0;
        const xobjects = doc.newDictionary();
        xobjects.put("Img", imageRef);
        annot.setAppearance(null, null, uprightMatrix(pageRotation(page), w, h), [0, 0, w, h], { XObject: xobjects }, `q ${stampMatrix(angle, w, h).map(fmt).join(" ")} cm /Img Do Q`);
        annot.setOpacity(Math.min(1, Math.max(0, opacity)));
        const obj = annot.getObject();
        obj.put(ROLE_KEY, "stamp");
        obj.put(CUSTOM_AP_KEY, true);
        return obj.asIndirect();
      });
    });
  }

  /**
   * 騎縫章：把印章圖片依頁數切成等寬直條，分別蓋在每一頁的同一邊緣；多頁疊齊裁切後可看出連續的圖案。
   * `edge` 決定蓋在頁面左緣或右緣，`bandCenterY`／`bandHeight` 決定蓋章的垂直位置與高度（頁面座標）。
   */
  addBridgeStamp(id: number, pageIndices: number[], image: Uint8Array, edge: "left" | "right", bandCenterY: number, bandHeight: number, totalWidth: number): number[] {
    return this.op(id, "騎縫章", (doc) => {
      const source = new mupdf.Image(image).toPixmap();
      const iw = source.getWidth();
      const ih = source.getHeight();
      const n = Math.max(1, pageIndices.length);
      const stripWidth = totalWidth / n;
      return pageIndices.map((pageIndex, i) => {
        const page = this.page(id, pageIndex);
        const [bx0, , bx1] = page.getBounds();
        const pw = bx1 - bx0;
        const sx0 = (i / n) * iw;
        const sx1 = ((i + 1) / n) * iw;
        const strip = source.warp([[sx0, 0], [sx1, 0], [sx1, ih], [sx0, ih]], Math.max(1, Math.round(stripWidth * 2)), Math.max(1, Math.round(bandHeight * 2)));
        const stripPng = strip.asPNG().slice();
        const x0 = edge === "right" ? pw - stripWidth : 0;
        const rect: Rect = [x0, bandCenterY - bandHeight / 2, x0 + stripWidth, bandCenterY + bandHeight / 2];
        const annot = page.createAnnotation("Stamp");
        annot.setContents("騎縫章");
        annot.update();
        annot.setRect(rect);
        const [rx0, ry0, rx1, ry1] = annot.getRect();
        const w = rx1 - rx0;
        const h = ry1 - ry0;
        const xobjects = doc.newDictionary();
        xobjects.put("Img", doc.addImage(new mupdf.Image(stripPng)));
        annot.setAppearance(null, null, uprightMatrix(pageRotation(page), w, h), [0, 0, w, h], { XObject: xobjects }, `q ${fmt(w)} 0 0 ${fmt(h)} 0 0 cm /Img Do Q`);
        const obj = annot.getObject();
        obj.put(ROLE_KEY, "stamp");
        obj.put(CUSTOM_AP_KEY, true);
        return obj.asIndirect();
      });
    });
  }

  imageSize(image: Uint8Array): [number, number] {
    const img = new mupdf.Image(image);
    return [img.getWidth(), img.getHeight()];
  }

  setContents(id: number, pageIndex: number, annotId: number, text: string): void {
    this.op(id, "編輯文字", () => {
      const annot = this.findAnnot(this.page(id, pageIndex), annotId);
      annot.setContents(text);
      if (annot.getType() === "FreeText") {
        const [x0, y0] = annot.getRect();
        annot.setRect(freeTextRect([x0, y0], text, annot.getDefaultAppearance().size || 12));
      }
      annot.update();
    });
  }

  moveAnnotation(id: number, pageIndex: number, annotId: number, dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    this.op(id, "移動註解", () => {
      const page = this.page(id, pageIndex);
      const annot = this.findAnnot(page, annotId);
      const shift = ([x, y]: Point): Point => [x + dx, y + dy];
      if (annot.hasInkList()) {
        annot.setInkList(annot.getInkList().map((stroke) => stroke.map(shift)));
      } else if (annot.hasLine()) {
        const [a, b] = annot.getLine();
        annot.setLine(shift(a), shift(b));
      } else if (annot.hasQuadPoints()) {
        annot.setQuadPoints(annot.getQuadPoints().map((q) => q.map((v, i) => v + (i % 2 === 0 ? dx : dy)) as Quad));
      } else if (annot.hasVertices()) {
        annot.setVertices(annot.getVertices().map(shift));
      } else if (annot.getObject().get(CUSTOM_AP_KEY).isBoolean() && annot.getObject().get(CUSTOM_AP_KEY).asBoolean()) {
        // 自訂外觀：直接平移 PDF 座標中的外框，保留原本的外觀串流
        const [a, b, c, d] = invert(page.getTransform() as Matrix);
        const ux = dx * a + dy * c;
        const uy = dx * b + dy * d;
        const rect = annot.getObject().get("Rect");
        const values = [0, 1, 2, 3].map((i) => rect.get(i).asNumber());
        annot.getObject().put("Rect", [values[0] + ux, values[1] + uy, values[2] + ux, values[3] + uy]);
        return;
      } else {
        const [x0, y0, x1, y1] = annot.getRect();
        annot.setRect([x0 + dx, y0 + dy, x1 + dx, y1 + dy]);
      }
      annot.update();
    });
  }

  deleteAnnotation(id: number, pageIndex: number, annotId: number): void {
    this.op(id, "刪除註解", () => {
      const page = this.page(id, pageIndex);
      page.deleteAnnotation(this.findAnnot(page, annotId));
    });
  }

  // MARK: - 表單

  widgets(id: number, pageIndex: number): WidgetInfo[] {
    return this.page(id, pageIndex).getWidgets().map((w) => {
      const kind = widgetKind(w);
      let options: string[] = [];
      if (kind === "combobox" || kind === "listbox") {
        try {
          options = w.getOptions();
        } catch {
          options = [];
        }
      }
      const value = safe(() => w.getValue(), "");
      return {
        id: w.getObject().asIndirect(),
        page: pageIndex,
        kind,
        name: safe(() => w.getName(), ""),
        rect: w.getRect() as Rect,
        value,
        options,
        multiline: kind === "text" && safe(() => w.isMultiline(), false),
        readOnly: safe(() => w.isReadOnly(), false),
        checked: (kind === "checkbox" || kind === "radio") && value !== "" && value !== "Off",
      };
    });
  }

  setWidgetValue(id: number, pageIndex: number, widgetId: number, value: string | null): void {
    this.op(id, "填寫表單", () => {
      const widget = this.page(id, pageIndex).getWidgets().find((w) => w.getObject().asIndirect() === widgetId);
      if (!widget) throw new Error("找不到表單欄位");
      if (value === null) widget.toggle();
      else if (widget.isChoice()) widget.setChoiceValue(value);
      else widget.setTextValue(value);
      widget.update();
    });
  }

  /**
   * 建立新的表單欄位（text／checkbox／radio／dropdown／date）。
   * radio 會把同名稱的按鈕歸成同一組：以 PDF 規格的 Parent／Kids 結構實作（而不是單純給相同名稱的獨立欄位），
   * 這樣其他閱讀器才能正確辨識、顯示並操作為同一組選項按鈕。
   * 會設定 AcroForm／NeedAppearances 並內嵌必要的字型，讓欄位在存檔後其他 PDF 閱讀器仍可開啟、顯示並填寫。
   * 回傳值可用於 moveFormField／deleteFormField 指定要操作哪一個欄位。
   */
  addFormField(id: number, pageIndex: number, field: FormFieldSpec): number {
    return this.op(id, "新增表單欄位", (doc) => {
      const page = this.page(id, pageIndex);
      const acro = this.ensureAcroForm(doc);
      const annot = page.createAnnotation("Widget");
      const obj = annot.getObject();
      annot.setRect(field.rect);
      obj.put("F", 4); // Print：平面化或在其他程式列印時仍會顯示
      obj.put("DA", doc.newString(`/${this.widgetFontName(doc, acro, field)} ${field.fontSize ?? 12} Tf 0 g`));
      if (field.tabOrder !== undefined) obj.put(TAB_ORDER_KEY, field.tabOrder);

      if (field.kind === "radio") {
        const parent = this.ensureRadioGroup(doc, acro, field.name, field.required ?? false);
        obj.put("Parent", parent);
        const on = field.radioValue?.trim() || "Yes";
        obj.put("AS", doc.newName(on));
        annot.update();
        if (field.defaultValue === on) parent.put("V", doc.newName(on));
        else obj.put("AS", doc.newName("Off"));
        parent.get("Kids").push(obj);
      } else {
        obj.put("T", doc.newString(field.name));
        let flags = field.required ? mupdf.PDFWidget.FIELD_IS_REQUIRED : 0;
        if (field.kind === "checkbox") {
          obj.put("FT", doc.newName("Btn"));
          const checked = field.defaultValue === "Yes";
          obj.put("AS", doc.newName(checked ? "Yes" : "Off"));
          obj.put("V", doc.newName(checked ? "Yes" : "Off"));
        } else if (field.kind === "dropdown") {
          obj.put("FT", doc.newName("Ch"));
          flags |= mupdf.PDFWidget.CH_FIELD_IS_COMBO;
          const opts = doc.newArray();
          for (const option of field.options ?? []) opts.push(doc.newString(option));
          obj.put("Opt", opts);
          if (field.defaultValue) obj.put("V", doc.newString(field.defaultValue));
        } else {
          obj.put("FT", doc.newName("Tx"));
          if (field.multiline) flags |= mupdf.PDFWidget.TX_FIELD_IS_MULTILINE;
          if (field.defaultValue) obj.put("V", doc.newString(field.defaultValue));
        }
        if (flags) obj.put("Ff", flags);
        annot.update();
        if (field.kind === "checkbox") replaceCheckboxAppearance(doc, obj, field.rect);
        acro.get("Fields").push(obj);
      }

      this.reorderFieldsByTabOrder(doc, page);
      return obj.asIndirect();
    });
  }

  /** 搬移或縮放既有的表單欄位。 */
  moveFormField(id: number, pageIndex: number, fieldId: number, rect: Rect): void {
    this.op(id, "搬移表單欄位", () => {
      const widget = this.page(id, pageIndex).getWidgets().find((w) => w.getObject().asIndirect() === fieldId);
      if (!widget) throw new Error("找不到表單欄位");
      widget.setRect(rect);
      widget.update();
    });
  }

  /** 刪除既有的表單欄位；radio 按鈕會一併從所屬群組的 Kids 中移除。 */
  deleteFormField(id: number, pageIndex: number, fieldId: number): void {
    this.op(id, "刪除表單欄位", (doc) => {
      const page = this.page(id, pageIndex);
      const widget = page.getWidgets().find((w) => w.getObject().asIndirect() === fieldId);
      if (!widget) throw new Error("找不到表單欄位");
      const obj = widget.getObject();
      const parent = obj.get("Parent");
      page.deleteAnnotation(widget);
      const siblings = parent.isNull() ? doc.getTrailer().get("Root").get("AcroForm").get("Fields") : parent.get("Kids");
      for (let i = 0; i < siblings.length; i++) {
        if (siblings.get(i).asIndirect() === fieldId) {
          siblings.delete(i);
          break;
        }
      }
    });
  }

  /** 確保文件有 AcroForm／Fields，並設定 NeedAppearances，讓有重新產生外觀能力的其他閱讀器也能正確顯示。 */
  private ensureAcroForm(doc: mupdf.PDFDocument): mupdf.PDFObject {
    const root = doc.getTrailer().get("Root");
    const acro = ensureDict(doc, root, "AcroForm");
    if (acro.get("Fields").isNull()) acro.put("Fields", doc.newArray());
    acro.put("NeedAppearances", true);
    return acro;
  }

  /** 依欄位預設文字／選項是否含中日韓字元，挑選（並視需要建立）AcroForm／DR 裡的字型資源名稱。 */
  private widgetFontName(doc: mupdf.PDFDocument, acro: mupdf.PDFObject, field: FormFieldSpec): string {
    const dr = ensureDict(doc, acro, "DR");
    const fonts = ensureDict(doc, dr, "Font");
    const sample = `${field.name}${field.defaultValue ?? ""}${(field.options ?? []).join("")}`;
    const needsCjk = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(sample);
    const name = needsCjk ? "PEFCJK" : "Helv";
    if (fonts.get(name).isNull()) {
      const font = needsCjk ? doc.addFont(new mupdf.Font("zh-Hant")) : doc.addSimpleFont(new mupdf.Font("Helvetica"));
      fonts.put(name, font);
    }
    return name;
  }

  /** 建立（或取得既有的）radio 按鈕群組的父欄位。 */
  private ensureRadioGroup(doc: mupdf.PDFDocument, acro: mupdf.PDFObject, name: string, required: boolean): mupdf.PDFObject {
    const fields = acro.get("Fields");
    for (let i = 0; i < fields.length; i++) {
      const f = fields.get(i).resolve();
      if (safe(() => f.get("T").asString(), "") === name && safe(() => f.get("FT").asName(), "") === "Btn") return f;
    }
    const parent = doc.addObject(doc.newDictionary());
    parent.put("FT", doc.newName("Btn"));
    parent.put("T", doc.newString(name));
    parent.put("Ff", mupdf.PDFWidget.BTN_FIELD_IS_RADIO | (required ? mupdf.PDFWidget.FIELD_IS_REQUIRED : 0));
    parent.put("Kids", doc.newArray());
    fields.push(parent);
    return parent;
  }

  /** 依使用者指定的 tab 順序重新排列頁面 /Annots 中的表單欄位（非表單欄位的註解相對順序不變），
   *  並把 /Tabs 設為 /A，明確告訴閱讀器依這個註解陣列順序移動 Tab 焦點。 */
  private reorderFieldsByTabOrder(doc: mupdf.PDFDocument, page: mupdf.PDFPage) {
    const pageObj = page.getObject();
    const annots = pageObj.get("Annots");
    if (annots.isNull()) return;
    const items: mupdf.PDFObject[] = [];
    for (let i = 0; i < annots.length; i++) items.push(annots.get(i));
    const isWidget = (o: mupdf.PDFObject) => safe(() => o.resolve().get("Subtype").asName(), "") === "Widget";
    const tabOrderOf = (o: mupdf.PDFObject): number => {
      const value = o.resolve().get(TAB_ORDER_KEY);
      return value.isNumber() ? value.asNumber() : Number.MAX_SAFE_INTEGER;
    };
    const widgetSlots = items.map((o, i) => (isWidget(o) ? i : -1)).filter((i) => i >= 0);
    const sortedWidgets = widgetSlots.map((i) => items[i]).sort((a, b) => tabOrderOf(a) - tabOrderOf(b));
    widgetSlots.forEach((slot, k) => {
      items[slot] = sortedWidgets[k];
    });
    const newAnnots = doc.newArray();
    for (const item of items) newAnnots.push(item);
    pageObj.put("Annots", newAnnots);
    pageObj.put("Tabs", doc.newName("A"));
  }

  // MARK: - 數位簽章

  /** 文件裡是否已經有至少一個數位簽章（不論是否仍然有效）；編輯已簽章文件前應該先警告使用者。 */
  hasSignatureFields(id: number): boolean {
    const doc = this.doc(id);
    const acro = doc.getTrailer().get("Root").get("AcroForm");
    if (acro.isNull()) return false;
    const fields = acro.get("Fields");
    if (fields.isNull()) return false;
    for (let i = 0; i < fields.length; i++) {
      try {
        const field = fields.get(i);
        if (field.get("FT").asName() === "Sig" && !field.get("V").isNull()) return true;
      } catch {
        // 欄位結構不標準（例如欄位型別不是名稱）時略過這一個欄位，不讓整個檢查失敗
      }
    }
    return false;
  }

  /**
   * 用使用者的 .pfx／.p12 憑證檔在指定頁面加上一個真正的 PKCS#7／CMS 數位簽章（不是純視覺標記）。
   * 密碼只在這次呼叫中使用，不會被記錄或儲存。用增量存檔（incremental update）附加簽章，不會
   * 改動檔案中既有的位元組，因此不會破壞文件裡原本就有的簽章；即使同一份文件被簽署多次，每一個
   * 簽章各自涵蓋「簽署當下存在的所有位元組」，彼此不會互相影響。
   * 回傳簽署後的完整檔案位元組，呼叫端自行存檔（與 save() 的用法一致，不會覆寫目前開啟中的分頁）。
   */
  signDocument(id: number, pageIndex: number, rect: Rect, pfxBytes: Uint8Array, password: string, signerLabel?: string): Uint8Array {
    const parsed = parsePfx(pfxBytes, password);
    const entry = this.entry(id);
    // 在目前文件狀態（含尚未存檔的編輯）的一份獨立副本上動手，不影響正在編輯中的分頁。
    // 一定要用增量存檔取得這份副本：文件裡如果已經有別的簽章，一般的存檔（垃圾回收、重新編號物件）
    // 會整個重寫檔案、改掉所有位元組位置，使既有簽章當初記錄的 ByteRange 全部對不上而失效；
    // 增量存檔只會在檔案尾端附加內容，不會動到既有簽章涵蓋的位元組。
    const baseBytes = (entry.doc.canBeSavedIncrementally() ? entry.doc.saveToBuffer("incremental") : entry.doc.saveToBuffer("")).asUint8Array().slice();
    const doc = mupdf.Document.openDocument(baseBytes, "application/pdf").asPDF();
    if (!doc) throw new Error("無法建立文件副本以進行簽署");
    if (doc.needsPassword() && !doc.authenticatePassword(entry.password ?? "")) throw new Error("無法簽署受密碼保護的文件");

    const root = doc.getTrailer().get("Root");
    let acro = root.get("AcroForm");
    if (acro.isNull()) {
      acro = doc.addObject(doc.newDictionary());
      root.put("AcroForm", acro);
      acro.put("Fields", doc.newArray());
    }
    acro.put("SigFlags", doc.newInteger(3)); // 文件中已有簽章，且只允許增量存檔

    const sigDict = doc.addObject(doc.newDictionary());
    sigDict.put("Type", doc.newName("Sig"));
    sigDict.put("Filter", doc.newName("Adobe.PPKLite"));
    sigDict.put("SubFilter", doc.newName("adbe.pkcs7.detached"));
    const byteRangePlaceholder = doc.newArray();
    for (let i = 0; i < 4; i++) byteRangePlaceholder.push(doc.newInteger(SIG_BYTERANGE_PLACEHOLDER));
    sigDict.put("ByteRange", byteRangePlaceholder);
    sigDict.put("Contents", doc.newString("0".repeat(SIG_CONTENTS_HEX_LEN)));
    sigDict.put("M", doc.newString(formatPdfDate(new Date())));
    sigDict.put("Name", doc.newString(signerLabel?.trim() || parsed.commonName || "簽署人"));

    const page = this.load(doc, pageIndex);
    const widget = page.createAnnotation("Widget");
    const widgetObj = widget.getObject();
    widget.setRect(rect);
    widgetObj.put("FT", doc.newName("Sig"));
    widgetObj.put("T", doc.newString(`簽章 ${Date.now()}`));
    widgetObj.put("V", sigDict);
    widgetObj.put("F", 4);
    widget.update();
    acro.get("Fields").push(widgetObj);

    if (!doc.canBeSavedIncrementally()) throw new Error("這份文件無法用增量存檔簽署，請先另存一份新檔後再試");
    const signedBuffer = doc.saveToBuffer("incremental").asUint8Array().slice();
    const text = bytesToBinaryString(signedBuffer);

    const contentsPlaceholder = "(" + "0".repeat(SIG_CONTENTS_HEX_LEN) + ")";
    const contentsStart = text.indexOf(contentsPlaceholder);
    const byteRangeNeedle = "ByteRange[" + Array(4).fill(SIG_BYTERANGE_PLACEHOLDER).join(" ") + "]";
    const byteRangeStart = text.indexOf(byteRangeNeedle);
    if (contentsStart < 0 || byteRangeStart < 0) throw new Error("建立簽章欄位失敗，找不到預留的簽章位置");
    const byteRangeIdx = byteRangeStart + "ByteRange".length;

    const contentsEnd = contentsStart + contentsPlaceholder.length;
    const range1: [number, number] = [0, contentsStart];
    const range2: [number, number] = [contentsEnd, signedBuffer.length - contentsEnd];
    const pad = (n: number) => String(n).padStart(SIG_BYTERANGE_DIGITS, "0");
    const byteRangeFinal = `[${pad(range1[0])} ${pad(range1[1])} ${pad(range2[0])} ${pad(range2[1])}]`;
    writeAsciiAt(signedBuffer, byteRangeFinal, byteRangeIdx);

    const digestInput = concatBytes(
      signedBuffer.subarray(range1[0], range1[0] + range1[1]),
      signedBuffer.subarray(range2[0], range2[0] + range2[1]),
    );
    const signatureDer = buildDetachedSignature(digestInput, parsed.privateKey, parsed.certificate);
    if (signatureDer.length * 2 > SIG_CONTENTS_HEX_LEN) throw new Error("簽章內容超過預留空間，請使用較小的憑證鏈或較短的金鑰");
    const hex = bytesToHex(signatureDer).padEnd(SIG_CONTENTS_HEX_LEN, "0");
    writeAsciiAt(signedBuffer, "<" + hex + ">", contentsStart);

    doc.destroy();
    return signedBuffer;
  }

  /**
   * 驗證文件裡的所有數位簽章：對每一個簽章欄位，用開啟當時的原始位元組重新計算雜湊並比對，
   * 回報簽署者、簽署時間，以及文件是否在簽署後被修改——分開顯示，不混在一句「通過」或「失敗」裡。
   * 憑證是否受信任、是否遭撤銷，本程式沒有能力檢查，一律回報「未檢查」。
   */
  verifySignatures(id: number): SignatureCheckResult[] {
    const entry = this.entry(id);
    const doc = entry.doc;
    const root = doc.getTrailer().get("Root");
    const acro = root.get("AcroForm");
    const results: SignatureCheckResult[] = [];
    if (acro.isNull()) return results;
    const fields = acro.get("Fields");
    if (fields.isNull()) return results;

    const pageOf = (target: mupdf.PDFObject): number | null => {
      const targetRef = target.isIndirect() ? target.asIndirect() : null;
      if (targetRef === null) return null;
      for (let i = 0; i < doc.countPages(); i++) {
        const page = this.load(doc, i);
        for (const widget of page.getWidgets()) {
          const obj = widget.getObject();
          if (obj.isIndirect() && obj.asIndirect() === targetRef) return i;
        }
      }
      return null;
    };

    for (let i = 0; i < fields.length; i++) {
      let field: mupdf.PDFObject;
      let sig: mupdf.PDFObject;
      let fieldName: string;
      let signingTime: Date | null;
      let pageIndex: number | null;
      try {
        field = fields.get(i);
        if (field.get("FT").asName() !== "Sig") continue;
        sig = field.get("V");
        if (sig.isNull()) continue;
        fieldName = field.get("T").isNull() ? `簽章 ${i + 1}` : field.get("T").asString();
        signingTime = parsePdfDate(sig.get("M").isNull() ? null : sig.get("M").asString());
        pageIndex = pageOf(field);
      } catch (error) {
        // 簽章欄位本身的結構不標準（例如欄位型別不是名稱）：列為「無法解析」，而不是讓整個驗證丟出錯誤、畫面卡住
        results.push({
          fieldName: `簽章 ${i + 1}`,
          pageIndex: null,
          signerCommonName: null,
          issuerCommonName: null,
          signingTime: null,
          selfSigned: false,
          certificateNotBefore: null,
          certificateNotAfter: null,
          modifiedSinceSigning: true,
          trust: "unchecked",
          revocation: "unchecked",
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      try {
        const byteRangeObj = sig.get("ByteRange");
        if (byteRangeObj.isNull() || byteRangeObj.length !== 4) throw new Error("簽章缺少 ByteRange，結構不正確");
        const br = [0, 1, 2, 3].map((k) => byteRangeObj.get(k).asNumber());
        const raw = entry.rawBytes;
        if (br[0] + br[1] > raw.length || br[2] + br[3] > raw.length) throw new Error("ByteRange 超出檔案範圍");
        const content = concatBytes(
          raw.subarray(br[0], br[0] + br[1]),
          raw.subarray(br[2], br[2] + br[3]),
        );
        // /Contents 剛好是 ByteRange 兩段中間跳過的那一段（PDF 簽章的標準寫法）；直接從檔案原始
        // 位元組取出十六進位字串解碼，不透過 mupdf 的物件模型讀取字串——它會在遇到 0x00 位元組
        // （DER 編碼的簽章內容幾乎一定會有）時把字串截斷，讀出來的內容會不完整（已實測確認）。
        const gap = bytesToBinaryString(raw.subarray(br[0] + br[1], br[2]));
        const hexMatch = /<([0-9a-fA-F\s]+)>/.exec(gap);
        if (!hexMatch) throw new Error("找不到 /Contents 的十六進位簽章內容");
        const contentsBytes = hexToBytes(hexMatch[1]);
        const signatureDer = trimToDerLength(contentsBytes);
        const verification = verifyDetachedSignature(signatureDer, content);
        results.push({
          fieldName,
          pageIndex,
          signerCommonName: verification.commonName,
          issuerCommonName: verification.issuerCommonName,
          signingTime,
          selfSigned: verification.selfSigned,
          certificateNotBefore: verification.error ? null : verification.notBefore,
          certificateNotAfter: verification.error ? null : verification.notAfter,
          modifiedSinceSigning: !verification.digestMatches,
          trust: "unchecked",
          revocation: "unchecked",
          error: verification.error,
        });
      } catch (error) {
        results.push({
          fieldName,
          pageIndex,
          signerCommonName: null,
          issuerCommonName: null,
          signingTime,
          selfSigned: false,
          certificateNotBefore: null,
          certificateNotAfter: null,
          modifiedSinceSigning: true,
          trust: "unchecked",
          revocation: "unchecked",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }

  // MARK: - 頁面

  rotatePages(id: number, indices: number[], degrees: number): void {
    this.op(id, "旋轉頁面", (doc) => {
      for (const index of indices) {
        const obj = this.load(doc, index).getObject();
        const current = obj.getInheritable("Rotate");
        obj.put("Rotate", normalizeRotation((current.isNumber() ? current.asNumber() : 0) + degrees));
      }
    });
  }

  deletePages(id: number, indices: number[]): void {
    const doc = this.doc(id);
    const remove = new Set(indices);
    if (remove.size >= doc.countPages()) throw new Error("文件至少需要保留一頁");
    this.op(id, "刪除頁面", () => {
      [...remove].sort((a, b) => b - a).forEach((i) => doc.deletePage(i));
    });
  }

  insertBlankPage(id: number, at: number, size?: [number, number]): void {
    this.op(id, "插入空白頁", (doc) => {
      const reference = doc.countPages() > 0 ? this.load(doc, Math.min(Math.max(at - 1, 0), doc.countPages() - 1)) : null;
      const [x0, y0, x1, y1] = reference ? reference.getBounds() : [0, 0, ...A4];
      const [w, h] = size ?? [x1 - x0, y1 - y0];
      doc.insertPage(at, doc.addPage([0, 0, w, h], 0, {}, ""));
    });
  }

  insertDocument(id: number, at: number, data: Uint8Array, password: string | null = null): number {
    const source = mupdf.Document.openDocument(data, "application/pdf").asPDF();
    if (!source) throw new Error("不是有效的 PDF 檔案");
    if (source.needsPassword() && !source.authenticatePassword(password ?? "")) throw new Error("需要密碼");
    const count = source.countPages();
    this.op(id, "插入頁面", (doc) => graftAll(doc, source, at));
    return count;
  }

  movePages(id: number, source: number[], destination: number): void {
    const doc = this.doc(id);
    const order = moveItems([...Array(doc.countPages()).keys()], source, destination);
    this.op(id, "搬移頁面", () => doc.rearrangePages(order));
  }

  /** 在每個選取頁面後方插入複本。 */
  duplicatePages(id: number, indices: number[]): void {
    const sorted = [...new Set(indices)].sort((a, b) => b - a);
    this.op(id, "複製頁面", (doc) => {
      // 經由暫存文件完整複製（含註解），複本與原頁是各自獨立的頁面物件
      for (const index of sorted) {
        const temp = new mupdf.PDFDocument();
        temp.newGraftMap().graftPage(0, doc, index);
        doc.newGraftMap().graftPage(index + 1, temp, 0);
        temp.destroy();
      }
    });
  }

  extractPages(id: number, indices: number[]): Uint8Array {
    const source = this.doc(id);
    const target = new mupdf.PDFDocument();
    const graft = target.newGraftMap();
    for (const index of indices) graft.graftPage(-1, source, index);
    return target.saveToBuffer("garbage=compact,compress").asUint8Array().slice();
  }

  split(id: number, ranges: Array<[number, number]>): Uint8Array[] {
    return ranges.map(([a, b]) => this.extractPages(id, Array.from({ length: b - a + 1 }, (_, i) => a + i)));
  }

  splitEvery(id: number, perFile: number): Uint8Array[] {
    return this.split(id, chunk(this.doc(id).countPages(), perFile));
  }

  /** 依最上層書籤（大綱）切割：每個頂層書籤的頁面到下一個頂層書籤前一頁為一個檔案。沒有書籤時整份文件算一個檔案。 */
  splitByBookmarks(id: number): Uint8Array[] {
    const total = this.doc(id).countPages();
    const starts = [...new Set(this.outline(id).map((n) => n.page).filter((p): p is number => p !== null && p >= 0 && p < total))].sort((a, b) => a - b);
    if (starts[0] !== 0) starts.unshift(0);
    const ranges: Array<[number, number]> = starts.map((start, i) => [start, i + 1 < starts.length ? starts[i + 1] - 1 : total - 1]);
    return this.split(id, ranges);
  }

  // MARK: - 浮水印、頁碼、OCR 文字層

  addWatermark(id: number, pages: number[], options: WatermarkOptions): void {
    this.op(id, "浮水印", (doc) => {
      for (const index of pages) {
        const page = this.load(doc, index);
        const [x0, y0, x1, y1] = page.getBounds();
        const width = this.textWidth(options.text) * options.fontSize;
        const origin = centeredOrigin([(x0 + x1) / 2, (y0 + y1) / 2], width, options.fontSize, options.angle);
        this.appendText(doc, page, [{ text: options.text, matrix: textMatrix(origin, options.fontSize, options.angle) }], options.color, options.opacity, false, "watermark");
      }
    });
  }

  addPageNumbers(id: number, pages: number[], options: PageNumberOptions): void {
    this.op(id, "頁碼", (doc) => {
      const total = options.totalOverride ?? doc.countPages() + options.startAt - 1;
      for (const index of pages) {
        const page = this.load(doc, index);
        const [x0, y0, x1, y1] = page.getBounds();
        const text = renderPageNumber(options.template, index + options.startAt, total, { filename: options.filename });
        const width = this.textWidth(text) * options.fontSize;
        const origin = stampOrigin(options.position, width, options.fontSize, { width: x1 - x0, height: y1 - y0 }, options.margin);
        this.appendText(doc, page, [{ text, matrix: textMatrix(origin, options.fontSize) }], options.color, 1, false, "pagenumber");
      }
    });
  }

  /** 移除本程式加入的浮水印與頁碼（存檔後重新開啟也能移除）。 */
  removeStamps(id: number): number {
    return this.op(id, "移除浮水印與頁碼", (doc) => {
      let removed = 0;
      for (let i = 0; i < doc.countPages(); i++) {
        const obj = this.load(doc, i).getObject();
        const contents = obj.get("Contents");
        if (!contents.isArray()) continue;
        for (let k = contents.length - 1; k >= 0; k--) {
          const role = contents.get(k).get(STAMP_KEY);
          if (role.isName() && ["watermark", "pagenumber"].includes(role.asName())) {
            contents.delete(k);
            removed++;
          }
        }
      }
      return removed;
    });
  }

  /** OCR：以隱形文字（render mode 3）加入辨識結果，頁面外觀不變但可搜尋、選取。 */
  applyOcr(id: number, pageIndex: number, lines: OcrLine[]): void {
    this.op(id, "文字辨識", (doc) => {
      const page = this.load(doc, pageIndex);
      const visible = lines.filter((line) => line.text.trim() !== "");
      const runs = visible.map((line) => this.ocrRun(line.text, line.bbox));
      if (runs.length) this.appendText(doc, page, runs, [0, 0, 0], 1, true, "ocr");
      const lowConfidence = visible.filter((line) => line.confidence !== undefined && line.confidence < OCR_LOW_CONFIDENCE_THRESHOLD).map((line) => line.bbox);
      if (lowConfidence.length) this.markOcrLowConfidence(page, lowConfidence);
    });
  }

  /** 記錄本頁哪些範圍是低信心的 OCR 文字（與既有紀錄合併），供表格擷取等功能查詢。 */
  private markOcrLowConfidence(page: mupdf.PDFPage, rects: Rect[]) {
    const obj = page.getObject();
    const existing = obj.get(OCR_LOW_CONFIDENCE_KEY);
    const previous: number[] = existing.isArray() ? Array.from({ length: existing.length }, (_, i) => existing.get(i).asNumber()) : [];
    obj.put(OCR_LOW_CONFIDENCE_KEY, [...previous, ...rects.flat()]);
  }

  /** 讀出本頁已記錄的低信心 OCR 文字外框（4 個數字一組）。 */
  private ocrLowConfidenceRects(id: number, pageIndex: number): Rect[] {
    const value = this.page(id, pageIndex).getObject().get(OCR_LOW_CONFIDENCE_KEY);
    if (!value.isArray()) return [];
    const flat = Array.from({ length: value.length }, (_, i) => value.get(i).asNumber());
    const rects: Rect[] = [];
    for (let i = 0; i + 3 < flat.length; i += 4) rects.push([flat[i], flat[i + 1], flat[i + 2], flat[i + 3]]);
    return rects;
  }

  private latinFonts = new Map<string, mupdf.Font>();

  /** MuPDF 內建的中文字型（Droid Sans Fallback），作為最後的備援。 */
  private font(): mupdf.Font {
    this.cjkFont ??= new mupdf.Font("zh-Hant");
    return this.cjkFont;
  }

  private latin(name: LatinFont): mupdf.Font {
    let font = this.latinFonts.get(name);
    if (!font) {
      font = new mupdf.Font(name);
      this.latinFonts.set(name, font);
    }
    return font;
  }

  /** 字型鏈：每個字元使用鏈中第一個具有該字形的字型；最後以標準英文字型與中文字型備援。 */
  private fontChain(style: StyleFlags = PLAIN_STYLE, primary: mupdf.Font[] = []): mupdf.Font[] {
    return [...primary, this.latin(latinFontFor(style)), this.font()];
  }

  private glyphRuns(text: string, chain: mupdf.Font[]): GlyphRun[] {
    const runs: GlyphRun[] = [];
    for (const ch of text) {
      let font: mupdf.Font | undefined;
      let gid = 0;
      for (const candidate of chain) {
        gid = candidate.encodeCharacter(ch.codePointAt(0) ?? 0);
        if (gid > 0) {
          font = candidate;
          break;
        }
      }
      if (!font) continue; // 所有字型都沒有的字元（例如部分表情符號）略過
      const width = font.advanceGlyph(gid);
      const last = runs[runs.length - 1];
      if (last && last.font === font) {
        last.gids.push(gid);
        last.text += ch;
        last.width += width;
      } else {
        runs.push({ font, gids: [gid], text: ch, width });
      }
    }
    return runs;
  }

  /** 以 em 為單位的文字寬度。 */
  textWidth(text: string): number {
    return this.glyphRuns(text, this.fontChain()).reduce((sum, run) => sum + run.width, 0);
  }

  /**
   * 將字型嵌入文件（只保留用到的字形），回傳資源名稱。
   * 嵌入真正的字型後，任何閱讀器都能正確顯示，不會因缺字型而出現亂碼。
   */
  /** 從字形執行結果收集每個字型用到的字形與其對應字元（供嵌入與 ToUnicode 使用）。 */
  private collectGlyphs(runs: GlyphRun[]): Map<mupdf.Font, Map<number, string>> {
    const used = new Map<mupdf.Font, Map<number, string>>();
    for (const run of runs) {
      const map = used.get(run.font) ?? new Map<number, string>();
      const chars = [...run.text];
      run.gids.forEach((gid, i) => {
        if (!map.has(gid)) map.set(gid, chars[i] ?? "");
      });
      used.set(run.font, map);
    }
    return used;
  }

  private embedFont(doc: mupdf.PDFDocument, fonts: mupdf.PDFObject, font: mupdf.Font, gidChars: Map<number, string>): string {
    const gids = [...gidChars.keys()];
    const temp = new mupdf.PDFDocument();
    const ref = temp.addFont(font);
    const hex = gids.map((g) => g.toString(16).padStart(4, "0")).join("");
    temp.insertPage(0, temp.addPage([0, 0, 100, 100], 0, { Font: { F: ref } }, `BT /F 1 Tf <${hex}> Tj ET`));
    try {
      temp.subsetFonts();
    } catch {
      // 無法子集化的字型直接完整嵌入
    }
    const grafted = doc.graftObject(ref);
    // 以實際輸入的字元覆寫 ToUnicode，避免 MuPDF 反查字型 cmap 時挑到相容表意字（例如 年 變成 U+F98E），導致搜尋不到
    const cmap = toUnicodeCMap(gidChars);
    if (cmap) grafted.put("ToUnicode", doc.addStream(cmap, {}));
    const name = `PEE${grafted.asIndirect()}`;
    fonts.put(name, grafted);
    return name;
  }

  /** 在頁面內容最上層加入文字（位置以頁面座標的文字矩陣表示），字型一律嵌入。 */
  private appendText(
    doc: mupdf.PDFDocument,
    page: mupdf.PDFPage,
    runs: Array<{ text: string; matrix: Matrix }>,
    color: RGB,
    opacity: number,
    invisible: boolean,
    role: string,
    chain: mupdf.Font[] = this.fontChain(),
  ) {
    const shaped = runs.map((run) => ({ matrix: run.matrix, glyphs: this.glyphRuns(run.text, chain) }));
    const used = this.collectGlyphs(shaped.flatMap((run) => run.glyphs));
    if (used.size === 0) return;

    const pageObj = page.getObject();
    const resources = ensureDict(doc, pageObj, "Resources", true);
    const fonts = ensureDict(doc, resources, "Font");
    const names = new Map<mupdf.Font, string>();
    for (const [font, gidChars] of used) names.set(font, this.embedFont(doc, fonts, font, gidChars));
    const states = ensureDict(doc, resources, "ExtGState");
    const gsName = `PEGS${Math.round(opacity * 100)}`;
    if (states.get(gsName).isNull()) states.put(gsName, { Type: doc.newName("ExtGState"), ca: opacity, CA: opacity });

    const toUser = invert(page.getTransform() as Matrix);
    const ops = [`q /${gsName} gs ${color.map(fmt).join(" ")} rg BT ${invisible ? 3 : 0} Tr`];
    for (const run of shaped) {
      if (!run.glyphs.length) continue;
      ops.push(`${concat(run.matrix, toUser).map(fmt).join(" ")} Tm`);
      for (const glyph of run.glyphs) {
        ops.push(`/${names.get(glyph.font)} 1 Tf <${glyph.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`);
      }
    }
    ops.push("ET Q");

    wrapContents(doc, pageObj);
    const stream = doc.addStream(ops.join("\n"), { [STAMP_KEY]: doc.newName(role) });
    const contents = pageObj.get("Contents");
    if (contents.isArray()) contents.push(stream);
    else pageObj.put("Contents", [contents, stream]);
  }

  /** 以原字型資源與原字碼寫入文字（沿用原文件的字型，不另外嵌入）。 */
  private appendEncodedText(doc: mupdf.PDFDocument, page: mupdf.PDFPage, matrix: Matrix, color: RGB, fontRef: mupdf.PDFObject, hex: string, role: string) {
    const pageObj = page.getObject();
    const resources = ensureDict(doc, pageObj, "Resources", true);
    const fonts = ensureDict(doc, resources, "Font");
    const name = `PEO${fontRef.isIndirect() ? fontRef.asIndirect() : Date.now()}`;
    if (fonts.get(name).isNull()) fonts.put(name, fontRef);
    const toUser = invert(page.getTransform() as Matrix);
    const ops = [
      `q ${color.map(fmt).join(" ")} rg BT 0 Tr`,
      `${concat(matrix, toUser).map(fmt).join(" ")} Tm`,
      `/${name} 1 Tf <${hex}> Tj`,
      "ET Q",
    ];
    wrapContents(doc, pageObj);
    const stream = doc.addStream(ops.join("\n"), { [STAMP_KEY]: doc.newName(role) });
    const contents = pageObj.get("Contents");
    if (contents.isArray()) contents.push(stream);
    else pageObj.put("Contents", [contents, stream]);
  }

  // MARK: - 直接編輯文字

  /** 頁面上的水平文字行，含字型、字級、顏色與基線位置。 */
  textLines(id: number, pageIndex: number): TextLine[] {
    return this.analyzeLines(id, pageIndex).map(({ dict: _dict, ...line }) => line);
  }

  /** 分析頁面文字行，並找出每一行使用的 PDF 字型字典。 */
  private analyzeLines(id: number, pageIndex: number): AnalyzedLine[] {
    const entry = this.entry(id);
    const page = this.page(id, pageIndex);
    const toUser = invert(page.getTransform() as Matrix);
    const raw: Array<{ bbox: Rect; angle: number | null; chars: Array<{ c: string; origin: Point; font: mupdf.Font; size: number; color: number[] }> }> = [];
    page.toStructuredText("preserve-whitespace").walk({
      beginLine(bbox, _wmode, direction) {
        // 只處理沿座標軸的文字行（旋轉 0°／90°／180°／270° 的頁面，例如掃描後轉向的頁面）
        const [dx, dy] = direction;
        const axis = Math.abs(dx) < 0.01 || Math.abs(dy) < 0.01;
        raw.push({ bbox: bbox as Rect, angle: axis ? (Math.round((Math.atan2(-dy, dx) * 180) / Math.PI / 90) * 90 + 360) % 360 : null, chars: [] });
      },
      onChar(c, origin, font, size, _quad, color) {
        raw[raw.length - 1]?.chars.push({ c, origin: origin as Point, font, size, color: color as number[] });
      },
    });
    const { invisible } = scanPage(page, false);
    const fonts = pageFonts(page);
    const fontCache = new Map<string, mupdf.PDFObject | null>();
    let rendered: mupdf.Pixmap | null = null;
    const lines: AnalyzedLine[] = [];
    for (const line of raw) {
      const text = line.chars.map((ch) => ch.c).join("");
      if (line.angle === null || !text.trim()) continue;
      const visibleChars = line.chars.filter((ch) => ch.c.trim());
      const first = visibleChars[0] ?? line.chars[0];
      const hidden = visibleChars.filter((ch) => invisible.has(pointKey(ch.origin))).length;
      const ocr = hidden > 0 && hidden >= visibleChars.length / 2;
      const internalName = first.font.getName();
      const cacheKey = `${internalName}\u0000${text}`;
      if (!fontCache.has(cacheKey)) fontCache.set(cacheKey, this.matchFontDict(entry, fonts, internalName, text));
      const dict = fontCache.get(cacheKey) ?? null;
      const base = dict?.resolve().get("BaseFont");
      const name = base?.isName() ? base.asName() : internalName;
      const bold = first.font.isBold() || /bold|black|heavy|semibold|demi|w[6-9]/i.test(name);
      const italic = first.font.isItalic() || /italic|oblique/i.test(name);
      // 未內嵌的字型在 MuPDF 中會以替代字型顯示，其襯線／等寬屬性不可靠，改看字型描述的旗標與名稱
      const flags = dict ? descriptorFlags(dict) : null;
      const embedded = dict !== null && fontFileOf(dict.resolve()) !== null;
      const nameMono = /courier|mono|consol/i.test(name);
      const nameSerif = /times|serif|roman|georgia|garamond|song|ming|明|宋|kai|楷|mincho/i.test(name) && !/sans/i.test(name);
      const mono = nameMono || (flags !== null ? (flags & 1) !== 0 : embedded && first.font.isMono());
      const serif = !mono && (nameSerif || (!/sans|gothic|hei|黑/i.test(name) && (flags !== null ? (flags & 2) !== 0 : embedded && first.font.isSerif())));
      const origin = line.chars[0].origin;
      let color = toRgb(first.color);
      if (ocr) {
        // 隱形文字沒有顏色：改從頁面畫面取樣掃描影像中的文字顏色
        rendered ??= page.toPixmap(mupdf.Matrix.scale(SAMPLE_SCALE, SAMPLE_SCALE), mupdf.ColorSpace.DeviceRGB, false, false);
        color = sampleColors(rendered, line.bbox, SAMPLE_SCALE).text;
      }
      lines.push({
        index: lines.length,
        text: text.replace(/\s+$/, ""),
        bbox: line.bbox,
        origin,
        userBBox: transformRect(line.bbox, toUser),
        userOrigin: transformPoint(origin, toUser),
        fontName: ocr ? "" : cleanFontName(name),
        size: Math.round(first.size * 100) / 100,
        bold: ocr ? false : bold,
        italic: ocr ? false : italic,
        serif: ocr ? false : serif,
        mono: ocr ? false : mono,
        color,
        embeddedFont: !ocr && embedded,
        textReliable: isReliableText(text),
        ocr,
        angle: line.angle ?? 0,
        dict: ocr ? null : dict,
      });
    }
    // 依版面位置排序（由上而下、由左而右），不受內容串流順序影響
    lines.sort((a, b) => (Math.abs(a.origin[1] - b.origin[1]) > 2 ? a.origin[1] - b.origin[1] : a.origin[0] - b.origin[0]));
    lines.forEach((line, i) => (line.index = i));
    rendered?.destroy();
    return lines;
  }

  /**
   * 找出文字使用的字型字典。未內嵌的字型以 BaseFont 比對；內嵌字型在 MuPDF 中會回報字型檔內部的名稱，
   * 因此改把每個字型字典單獨載入一次，比對載入後的名稱。同名時優先挑對照表涵蓋這行文字的字型。
   */
  private matchFontDict(entry: DocEntry, fonts: mupdf.PDFObject[], internalName: string, text: string): mupdf.PDFObject | null {
    const target = cleanFontName(internalName).toLowerCase();
    const matches = fonts.filter((ref) => {
      const base = ref.resolve().get("BaseFont");
      if (base.isName() && cleanFontName(base.asName()).toLowerCase() === target) return true;
      return this.loadedFontName(entry, ref) === internalName;
    });
    if (matches.length <= 1) return matches[0] ?? null;
    const chars = [...text].filter((c) => c.trim());
    return (
      matches.find((ref) => {
        const encoder = originalFontEncoder(ref.resolve());
        return encoder !== null && chars.every((c) => encoder.has(c));
      }) ?? matches[0]
    );
  }

  /** MuPDF 載入某個字型字典後回報的字型名稱（快取）。 */
  private loadedFontName(entry: DocEntry, ref: mupdf.PDFObject): string | null {
    const key = ref.isIndirect() ? ref.asIndirect() : -1;
    if (key > 0 && entry.fontNames.has(key)) return entry.fontNames.get(key) ?? null;
    let name: string | null = null;
    try {
      const dict = ref.resolve();
      const subtype = dict.get("Subtype").isName() ? dict.get("Subtype").asName() : "";
      if (subtype !== "Type3") {
        const temp = new mupdf.PDFDocument();
        const copy = temp.graftObject(ref);
        temp.insertPage(0, temp.addPage([0, 0, 100, 100], 0, { Font: { F: copy } }, `BT /F 12 Tf 10 10 Td <${subtype === "Type0" ? "0001" : "41"}> Tj ET`));
        const page = temp.loadPage(0);
        page.toStructuredText("").walk({
          onChar(_c, _o, font) {
            name ??= font.getName();
          },
        });
        page.destroy();
        temp.destroy();
      }
    } catch {
      name = null;
    }
    if (key > 0) entry.fontNames.set(key, name);
    return name;
  }

  /** 找出包含頁面座標（y 向下）某點的文字行。 */
  textLineAt(id: number, pageIndex: number, point: Point): TextLine | null {
    const lines = this.textLines(id, pageIndex);
    const hit = lines.find((l) => rectContains(inflate(l.bbox, 2), point));
    return hit ?? null;
  }

  /** 以 PDF 使用者座標（原點在左下，與 macOS PDFKit 相同）找出文字行。 */
  textLineAtUserPoint(id: number, pageIndex: number, point: Point): TextLine | null {
    const page = this.page(id, pageIndex);
    return this.textLineAt(id, pageIndex, transformPoint(point, page.getTransform() as Matrix));
  }

  /** 辨識某行文字的字型，回傳要在電腦上尋找或下載的候選字型。 */
  fontRequest(id: number, pageIndex: number, lineIndex: number): FontRequest {
    const line = this.textLines(id, pageIndex)[lineIndex];
    if (!line) throw new Error("找不到要編輯的文字行");
    if (line.ocr) return ocrFontRequest(line.text);
    return fontRequestFor(line.fontName, line.bold, line.italic, { serif: line.serif, mono: line.mono, text: line.text });
  }

  /**
   * 直接修改一行文字：真正移除原本的字形（背景、圖片與線條保留），再寫入新文字。
   * 字型優先順序：原檔內嵌字型（包含所有需要的字形時）→ `font`（電腦上的或下載的字型）→ `fallbackFont`（缺字時）→ 標準字型。
   * `forceFont` 為 true 時（使用者自選字型）不沿用原檔字型。
   * OCR 辨識出的文字：字形在掃描影像中，會把影像中那一行的像素改成周圍的背景色，再寫入看得見的新文字。
   * `newText` 為空字串時等於刪除這一行。
   */
  replaceTextLine(id: number, pageIndex: number, lineIndex: number, newText: string, options: ReplaceOptions = {}): ReplaceResult {
    const line = this.analyzeLines(id, pageIndex)[lineIndex];
    if (!line) throw new Error("找不到要編輯的文字行");
    const style = { ...line, ...options.override };
    const font = options.font ?? null;
    const text = newText.replace(/\s+$/, "");
    return this.op(id, "編輯文字", (doc) => {
      const page = this.load(doc, pageIndex);
      let fontUsed: ReplaceResult["font"] = "standard";
      const [x0, y0, x1, y1] = line.bbox;
      const originalDict = options.forceFont ? null : line.dict?.resolve() ?? null;
      // 1. 直接沿用原字型資源（字形、字寬與原文完全相同）
      const sameStyle = !options.override || ["bold", "italic", "serif", "mono"].every((k) => options.override?.[k as keyof StyleFlags] === undefined || options.override[k as keyof StyleFlags] === line[k as keyof StyleFlags]);
      const encoder = originalDict && sameStyle ? originalFontEncoder(originalDict) : null;
      const codes = encoder ? encodeWith(encoder, text) : null;
      // 2. 原字型檔（含字元對照）重新嵌入；3. 提供的字型；4. 標準字型
      const primary: mupdf.Font[] = [];
      if (!codes) {
        const embeddedData = originalDict && sameStyle ? fontFileOf(originalDict) : null;
        const embedded = embeddedData ? loadFont(line.fontName, embeddedData) : null;
        if (embedded && coversText(embedded, text)) {
          primary.push(embedded);
          fontUsed = "embedded";
        } else if (font) {
          const supplied = loadFont(line.fontName || "Font", font.data, font.index ?? 0);
          if (supplied) {
            primary.push(supplied);
            fontUsed = coversText(supplied, text) ? "supplied" : "mixed";
          }
        }
        if (fontUsed !== "embedded" && fontUsed !== "supplied" && options.fallbackFont) {
          const fallback = loadFont("Fallback", options.fallbackFont.data, options.fallbackFont.index ?? 0);
          if (fallback) {
            primary.push(fallback);
            if (fontUsed === "standard") fontUsed = "mixed";
          }
        }
      }

      if (line.ocr) {
        const pageBounds = page.getBounds();
        const pageArea = (pageBounds[2] - pageBounds[0]) * (pageBounds[3] - pageBounds[1]);
        if ((x1 - x0) * (y1 - y0) > pageArea * 0.15 || Math.min(x1 - x0, y1 - y0) > 120) {
          throw new Error("這一行的範圍太大（可能是 OCR 把一整塊辨識成一行）。請用拖曳框選範圍重新辨識，一次框選一行或一個區塊。");
        }
        // 隱形的 OCR 文字整行移除；看得見的字形在掃描影像中，改掉影像中那一行的像素
        const redact = page.createAnnotation("Redact");
        redact.setRect(inflate(line.bbox, 1));
        redact.update();
        redact.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
        const pad = (y1 - y0) * 0.12;
        const area: Rect = [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
        if (!this.eraseInImages(doc, page, area)) this.paintBackground(doc, page, area);
      } else {
        // 只移除這一行的字形：沿著與文字垂直的方向內縮，避免碰到上下相鄰的行
        const vertical = line.angle === 90 || line.angle === 270;
        const inset = (vertical ? x1 - x0 : y1 - y0) * 0.2;
        const redact = page.createAnnotation("Redact");
        redact.setRect(vertical ? [x0 + inset, y0, x1 - inset, y1] : [x0, y0 + inset, x1, y1 - inset]);
        redact.update();
        redact.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
      }
      if (text && codes && originalDict && line.dict) {
        this.appendEncodedText(doc, page, textMatrix(line.origin, style.size, line.angle), style.color, line.dict, codes, "edit");
        fontUsed = "embedded";
      } else if (text) {
        this.appendText(doc, page, [{ text, matrix: textMatrix(line.origin, style.size, line.angle) }], style.color, 1, false, "edit", this.fontChain(style, primary));
      }
      return { font: fontUsed };
    });
  }

  /**
   * 把頁面上掃描影像中某個區域（頁面座標）的像素改成周圍的背景色。
   * 會建立新的影像物件並只替換本頁的資源，其他共用同一張影像的頁面不受影響。
   */
  private eraseInImages(doc: mupdf.PDFDocument, page: mupdf.PDFPage, area: Rect): boolean {
    const { images } = scanPage(page, true);
    const pageObj = page.getObject();
    let changed = false;
    for (const placed of images) {
      const bounds = transformRect([0, 0, 1, 1], placed.ctm);
      if (!rectsIntersect(bounds, area)) continue;
      const w = placed.image.getWidth();
      const h = placed.image.getHeight();
      const pageResources = resolved(pageObj.getInheritable("Resources"));
      const found = findImageXObject(pageResources, w, h, 0);
      if (!found) continue;
      let pixmap = placed.image.toPixmap();
      const cs = pixmap.getColorSpace();
      if (!cs || !(cs.isRGB() || cs.isGray()) || pixmap.getAlpha()) {
        const converted = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
        pixmap.destroy();
        pixmap = converted;
      }
      // 頁面座標 → 影像像素（影像空間為單位正方形，像素第 0 列在上方）
      const inv = invert(placed.ctm);
      const [u0, v0, u1, v1] = transformRect(area, inv);
      const px = [Math.floor(Math.max(0, u0) * w), Math.floor(Math.max(0, v0) * h), Math.ceil(Math.min(1, u1) * w), Math.ceil(Math.min(1, v1) * h)] as Rect;
      if (px[2] <= px[0] || px[3] <= px[1]) {
        pixmap.destroy();
        continue;
      }
      fillWithBackground(pixmap, px);
      const ref = doc.addImage(new mupdf.Image(pixmap));
      pixmap.destroy();
      const oldImage = found.xobjects.get(found.name);
      for (const key of ["SMask", "Mask", "Interpolate"]) {
        const value = oldImage.get(key);
        if (!value.isNull()) ref.put(key, value);
      }
      if (found.depth === 0) {
        // 本頁使用自己的資源複本，其他共用同一張影像的頁面不受影響
        const ownResources = doc.addObject(cloneDict(doc, pageResources));
        const ownXObjects = cloneDict(doc, found.xobjects);
        ownXObjects.put(found.name, ref);
        ownResources.put("XObject", ownXObjects);
        pageObj.put("Resources", ownResources);
      } else {
        // 影像在表單 XObject 中（例如 macOS 版 OCR 產生的頁面），直接替換表單資源中的影像
        found.xobjects.put(found.name, ref);
      }
      changed = true;
    }
    return changed;
  }

  /** 找不到掃描影像時：以周圍的背景色蓋住該區域（例如 OCR 文字位於向量圖形上）。 */
  private paintBackground(doc: mupdf.PDFDocument, page: mupdf.PDFPage, area: Rect) {
    const rendered = page.toPixmap(mupdf.Matrix.scale(SAMPLE_SCALE, SAMPLE_SCALE), mupdf.ColorSpace.DeviceRGB, false, false);
    const { background } = sampleColors(rendered, area, SAMPLE_SCALE);
    // 保留區域中的格線：只蓋住格線之間的部分
    const px = [
      Math.max(0, Math.floor(area[0] * SAMPLE_SCALE)),
      Math.max(0, Math.floor(area[1] * SAMPLE_SCALE)),
      Math.min(rendered.getWidth(), Math.ceil(area[2] * SAMPLE_SCALE)),
      Math.min(rendered.getHeight(), Math.ceil(area[3] * SAMPLE_SCALE)),
    ] as Rect;
    const rules = ruleLines(rendered.getPixels(), rendered.getStride(), rendered.getNumberOfComponents(), px, background.map((v) => v * 255));
    rendered.destroy();
    const runs = (keep: boolean[], start: number): Array<[number, number]> => {
      const result: Array<[number, number]> = [];
      let from = -1;
      keep.forEach((k, i) => {
        if (!k && from < 0) from = i;
        if (k && from >= 0) {
          result.push([start + from, start + i]);
          from = -1;
        }
      });
      if (from >= 0) result.push([start + from, start + keep.length]);
      return result;
    };
    const toUser = invert(page.getTransform() as Matrix);
    const rects: string[] = [];
    for (const [cx0, cx1] of runs(rules.cols, px[0])) {
      for (const [ry0, ry1] of runs(rules.rows, px[1])) {
        const [ux0, uy0, ux1, uy1] = transformRect([cx0 / SAMPLE_SCALE, ry0 / SAMPLE_SCALE, cx1 / SAMPLE_SCALE, ry1 / SAMPLE_SCALE], toUser);
        rects.push(`${fmt(ux0)} ${fmt(uy0)} ${fmt(ux1 - ux0)} ${fmt(uy1 - uy0)} re`);
      }
    }
    if (!rects.length) return;
    const pageObj = page.getObject();
    wrapContents(doc, pageObj);
    const stream = doc.addStream(`q ${background.map(fmt).join(" ")} rg ${rects.join(" ")} f Q`, { [STAMP_KEY]: doc.newName("edit") });
    const contents = pageObj.get("Contents");
    if (contents.isArray()) contents.push(stream);
    else pageObj.put("Contents", [contents, stream]);
  }

  // MARK: - 影像編輯模式

  /** 影像編輯模式的整頁影像（不含註解）。座標原點在頁面左上角。 */
  editorImage(id: number, pageIndex: number, dpi = 200): EditorPageImage {
    const page = this.page(id, pageIndex);
    const [x0, y0, x1, y1] = page.getBounds() as Rect;
    // 影像最多約 1600 萬像素，避免超大頁面耗盡記憶體
    const maxScale = Math.sqrt(16_000_000 / Math.max(1, (x1 - x0) * (y1 - y0)));
    const scale = Math.min(dpi / 72, maxScale);
    return { png: this.regionImage(id, pageIndex, [x0, y0, x1, y1], scale * 72), width: x1 - x0, height: y1 - y0, dpi: scale * 72 };
  }

  /**
   * 套用影像編輯模式的結果：
   * - `background` 有值時，整頁換成這張影像（頁面大小改為 width × height、不旋轉）；裁切或旋轉造成頁面大小改變時移除本頁註解。
   * - 文字（內嵌字型，可搜尋）、圖形與圖片以向量方式寫在頁面最上層。
   */
  applyImageEdit(id: number, pageIndex: number, edit: ImageEditResult): void {
    this.op(id, "影像編輯", (doc) => {
      const page = this.load(doc, pageIndex);
      const pageObj = page.getObject();
      let [ox, oy, ox1, oy1] = page.getBounds() as Rect;
      if (edit.background) {
        const sameSize = Math.abs(ox1 - ox - edit.width) < 0.5 && Math.abs(oy1 - oy - edit.height) < 0.5 && normalizeRotation(page.getObject().getInheritable("Rotate").isNumber() ? page.getObject().getInheritable("Rotate").asNumber() : 0) === 0;
        if (!sameSize) {
          for (const annot of page.getAnnotations()) page.deleteAnnotation(annot);
        } else if (ox !== 0 || oy !== 0) {
          // 頁面原點不在 (0,0) 時，平移註解到新的頁面座標
          for (const annot of page.getAnnotations()) {
            const [a, b, c, d] = annot.getRect();
            annot.setRect([a - ox, b - oy, c - ox, d - oy]);
          }
        }
        const image = doc.addImage(new mupdf.Image(edit.background));
        for (const key of ["CropBox", "TrimBox", "BleedBox", "ArtBox", "Rotate", "Group"]) pageObj.delete(key);
        pageObj.put("MediaBox", [0, 0, edit.width, edit.height]);
        pageObj.put("Rotate", 0);
        pageObj.put("Resources", { XObject: { PEBG: image } });
        pageObj.put("Contents", doc.addStream(`q ${fmt(edit.width)} 0 0 ${fmt(edit.height)} 0 0 cm /PEBG Do Q`, {}));
        [ox, oy] = [0, 0];
      }
      this.writeEditObjects(doc, page, edit.objects, ox, oy);
    });
  }

  private writeEditObjects(doc: mupdf.PDFDocument, page: mupdf.PDFPage, objects: ImageEditObject[], ox: number, oy: number) {
    if (!objects.length) return;
    const pageObj = page.getObject();
    const resources = ensureDict(doc, pageObj, "Resources", true);
    const toUser = invert(page.getTransform() as Matrix);
    // 編輯器座標（頁面左上角為原點）→ 頁面座標
    const shift: Matrix = [1, 0, 0, 1, ox, oy];
    const vectorOps: string[] = [];
    const flush = () => {
      if (!vectorOps.length) return;
      wrapContents(doc, pageObj);
      const stream = doc.addStream(`q ${concat(shift, toUser).map(fmt).join(" ")} cm\n${vectorOps.join("\n")}\nQ`, { [STAMP_KEY]: doc.newName("imageedit") });
      const contents = pageObj.get("Contents");
      if (contents.isArray()) contents.push(stream);
      else pageObj.put("Contents", [contents, stream]);
      vectorOps.length = 0;
    };
    const gs = (opacity: number) => {
      const states = ensureDict(doc, resources, "ExtGState");
      const name = `PEGS${Math.round(Math.max(0, Math.min(1, opacity)) * 100)}`;
      if (states.get(name).isNull()) states.put(name, { Type: doc.newName("ExtGState"), ca: opacity, CA: opacity });
      return `/${name} gs`;
    };
    const color = (c: RGB) => c.map(fmt).join(" ");
    const rotationAbout = (x: number, y: number, w: number, h: number, degrees: number): string => {
      if (!degrees) return "";
      const r = (degrees * Math.PI) / 180;
      const cx = x + w / 2;
      const cy = y + h / 2;
      const m = concat(concat([1, 0, 0, 1, -cx, -cy], [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]), [1, 0, 0, 1, cx, cy]);
      return `${m.map(fmt).join(" ")} cm`;
    };

    for (const obj of objects) {
      switch (obj.type) {
        case "rect":
        case "ellipse": {
          if (!obj.stroke && !obj.fill) break;
          const path = obj.type === "rect" ? `${fmt(obj.x)} ${fmt(obj.y)} ${fmt(obj.w)} ${fmt(obj.h)} re` : ellipsePath(obj.x, obj.y, obj.w, obj.h);
          const paint = obj.fill && obj.stroke && obj.strokeWidth > 0 ? "B" : obj.fill ? "f" : "S";
          vectorOps.push(
            `q ${gs(obj.opacity)} ${rotationAbout(obj.x, obj.y, obj.w, obj.h, obj.rotation)} ${obj.stroke ? `${color(obj.stroke)} RG ${fmt(obj.strokeWidth)} w` : ""} ${obj.fill ? `${color(obj.fill)} rg` : ""} ${path} ${paint} Q`,
          );
          break;
        }
        case "line":
        case "arrow": {
          const ops = [`q ${gs(obj.opacity)} ${color(obj.stroke)} RG ${color(obj.stroke)} rg ${fmt(obj.strokeWidth)} w 1 J 1 j`];
          let [ex, ey] = [obj.x2, obj.y2];
          if (obj.type === "arrow") {
            const angle = Math.atan2(obj.y2 - obj.y1, obj.x2 - obj.x1);
            const head = Math.max(8, obj.strokeWidth * 4);
            const left: Point = [obj.x2 - head * Math.cos(angle - Math.PI / 7), obj.y2 - head * Math.sin(angle - Math.PI / 7)];
            const right: Point = [obj.x2 - head * Math.cos(angle + Math.PI / 7), obj.y2 - head * Math.sin(angle + Math.PI / 7)];
            // 線段停在箭頭底部，避免粗線凸出箭頭尖端
            ex = obj.x2 - head * 0.8 * Math.cos(angle);
            ey = obj.y2 - head * 0.8 * Math.sin(angle);
            ops.push(`${fmt(obj.x1)} ${fmt(obj.y1)} m ${fmt(ex)} ${fmt(ey)} l S`);
            ops.push(`${fmt(obj.x2)} ${fmt(obj.y2)} m ${fmt(left[0])} ${fmt(left[1])} l ${fmt(right[0])} ${fmt(right[1])} l h f`);
          } else {
            ops.push(`${fmt(obj.x1)} ${fmt(obj.y1)} m ${fmt(ex)} ${fmt(ey)} l S`);
          }
          ops.push("Q");
          vectorOps.push(ops.join(" "));
          break;
        }
        case "image": {
          const xobjects = ensureDict(doc, resources, "XObject");
          const ref = doc.addImage(new mupdf.Image(obj.data));
          const name = `PEI${ref.asIndirect()}`;
          xobjects.put(name, ref);
          vectorOps.push(
            `q ${gs(obj.opacity)} ${rotationAbout(obj.x, obj.y, obj.w, obj.h, obj.rotation)} ${fmt(obj.w)} 0 0 ${fmt(-obj.h)} ${fmt(obj.x)} ${fmt(obj.y + obj.h)} cm /${name} Do Q`,
          );
          break;
        }
        case "text": {
          // 文字寫入前先輸出之前累積的圖形，維持上下順序
          flush();
          this.writeEditText(doc, page, obj, ox, oy);
          break;
        }
      }
    }
    flush();
  }

  /** 影像編輯模式的文字：每一行依對齊方式放在外框內，以外框中心旋轉；字型一律內嵌。 */
  private writeEditText(doc: mupdf.PDFDocument, page: mupdf.PDFPage, obj: Extract<ImageEditObject, { type: "text" }>, ox: number, oy: number) {
    const primary = [obj.font, obj.fallbackFont].map((f, i) => (f ? loadFont(i === 0 ? "EditText" : "Fallback", f.data, f.index ?? 0) : null)).filter((f): f is mupdf.Font => f !== null);
    const chain = this.fontChain({ bold: obj.bold, italic: obj.italic, serif: false, mono: false }, primary);
    const r = (obj.rotation * Math.PI) / 180;
    const cx = obj.x + obj.w / 2;
    const cy = obj.y + obj.h / 2;
    const rotate = ([px, py]: Point): Point => [cx + (px - cx) * Math.cos(r) - (py - cy) * Math.sin(r), cy + (px - cx) * Math.sin(r) + (py - cy) * Math.cos(r)];
    const runs = obj.text.split("\n").flatMap((line, i) => {
      if (!line) return [];
      const width = this.glyphRuns(line, chain).reduce((sum, run) => sum + run.width, 0) * obj.size;
      const dx = obj.align === "center" ? (obj.w - width) / 2 : obj.align === "right" ? obj.w - width : 0;
      const origin = rotate([obj.x + dx, obj.y + obj.size * (EDIT_ASCENT + i * EDIT_LINE_HEIGHT)]);
      return [{ text: line, matrix: textMatrix([origin[0] + ox, origin[1] + oy], obj.size, -obj.rotation) }];
    });
    if (runs.length) this.appendText(doc, page, runs, obj.color, obj.opacity, false, "imageedit", chain);
  }

  /** 頁面某區域（頁面座標）的 PNG 影像（不含註解），用來重新辨識文字。 */
  regionImage(id: number, pageIndex: number, rect: Rect, dpi = 300): Uint8Array {
    const page = this.page(id, pageIndex);
    const scale = dpi / 72;
    const matrix = mupdf.Matrix.scale(scale, scale);
    const [x0, y0, x1, y1] = normalizeRect([rect[0], rect[1]], [rect[2], rect[3]]);
    const bbox: Rect = [Math.floor(x0 * scale), Math.floor(y0 * scale), Math.ceil(x1 * scale), Math.ceil(y1 * scale)];
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false);
    pixmap.clear(255);
    const device = new mupdf.DrawDevice(matrix, pixmap);
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
    const png = pixmap.asPNG().slice();
    pixmap.destroy();
    return png;
  }

  /**
   * 使用者框選範圍重新辨識：移除範圍內原本的 OCR 文字，改以 `lines`（每行的文字與外框）作為新的 OCR 文字，
   * 回傳最上面一行的索引，之後即可用 replaceTextLine 修改。沒有辨識出文字時建立一行「?」讓使用者輸入。
   * 範圍內有一般（非 OCR）文字時不處理。
   */
  setOcrRegion(id: number, pageIndex: number, rect: Rect, lines: OcrLine[]): number {
    const area = normalizeRect([rect[0], rect[1]], [rect[2], rect[3]]);
    if (this.textLines(id, pageIndex).some((l) => !l.ocr && rectsIntersect(inflate(area, -1), l.bbox))) {
      throw new Error("這個範圍內有一般文字（不是掃描影像中的字），請直接點選該行文字修改");
    }
    const valid = lines
      .map((line) => ({ text: line.text.replace(/\s+/g, " ").trim(), bbox: normalizeRect([line.bbox[0], line.bbox[1]], [line.bbox[2], line.bbox[3]]) }))
      .filter((line) => line.text && line.bbox[2] - line.bbox[0] > 1 && line.bbox[3] - line.bbox[1] > 1);
    if (!valid.length) {
      // 沒有辨識出文字：以範圍上方一行高度（最多 30pt）建立可輸入的一行
      valid.push({ text: "?", bbox: [area[0], area[1], area[2], Math.min(area[3], area[1] + 30)] });
    }
    valid.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
    this.op(id, "重新辨識範圍", (doc) => {
      const page = this.load(doc, pageIndex);
      const redact = page.createAnnotation("Redact");
      redact.setRect(area);
      redact.update();
      redact.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
      this.appendText(doc, page, valid.map((line) => this.ocrRun(line.text, line.bbox)), [0, 0, 0], 1, true, "ocr");
    });
    const first = valid[0].bbox;
    const center: Point = [(first[0] + first[2]) / 2, (first[1] + first[3]) / 2];
    const index = this.textLines(id, pageIndex).find((l) => l.ocr && rectContains(inflate(l.bbox, 1), center))?.index;
    if (index === undefined) throw new Error("無法建立可編輯的文字");
    return index;
  }

  /** 與 setOcrRegion 相同，但座標以 PDF 使用者座標（原點在左下，macOS PDFKit 使用）表示。 */
  setOcrRegionAtUserRect(id: number, pageIndex: number, rect: Rect, lines: OcrLine[]): number {
    const m = this.page(id, pageIndex).getTransform() as Matrix;
    return this.setOcrRegion(id, pageIndex, transformRect(rect, m), lines.map((line) => ({ text: line.text, bbox: transformRect(line.bbox, m) })));
  }

  /** OCR 文字：字級依外框高度，水平縮放讓寬度與外框相同。 */
  private ocrRun(text: string, [x0, y0, x1, y1]: Rect): { text: string; matrix: Matrix } {
    const height = Math.max(y1 - y0, 1);
    const size = height * 0.85;
    const natural = this.textWidth(text) * size;
    const scale = natural > 0 ? (x1 - x0) / natural : 1;
    return { text, matrix: textMatrix([x0, y1 - height * 0.15], size, 0, scale) };
  }

  // MARK: - 遮蓋、平面化

  redactionCount(id: number): number {
    const doc = this.doc(id);
    let count = 0;
    for (let i = 0; i < doc.countPages(); i++) count += this.load(doc, i).getAnnotations().filter((a) => a.getType() === "Redact").length;
    return count;
  }

  /** 套用所有遮蓋：永久移除底下的文字、圖片像素與線條，並以黑色方塊覆蓋。 */
  applyRedactions(id: number): number {
    return this.op(id, "套用遮蓋", (doc) => {
      let pages = 0;
      for (let i = 0; i < doc.countPages(); i++) {
        const page = this.load(doc, i);
        const rects = page.getAnnotations().filter((a) => a.getType() === "Redact").map((a) => a.getRect() as Rect);
        if (!rects.length) continue;
        // 與遮蓋區域重疊的其他註解一併刪除，避免洩漏內容。
        for (const annot of page.getAnnotations()) {
          if (annot.getType() !== "Redact" && rects.some((r) => rectsIntersect(r, annot.getBounds() as Rect))) page.deleteAnnotation(annot);
        }
        page.applyRedactions(true, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_REMOVE);
        pages++;
      }
      return pages;
    });
  }

  /** 將所有註解與表單欄位固定到頁面內容中。 */
  flatten(id: number): void {
    this.op(id, "平面化", (doc) => doc.bake(true, true));
  }

  // MARK: - 書籤

  addBookmark(id: number, title: string, pageIndex: number): void {
    this.op(id, "新增書籤", (doc) => {
      appendOutlineSibling(doc.outlineIterator(), { title, uri: pageUri(doc, pageIndex), open: true });
    });
  }

  renameBookmark(id: number, path: number[], title: string): void {
    this.op(id, "重新命名書籤", (doc) => {
      const iterator = seekOutline(doc, path);
      const item = iterator.item();
      if (!item) throw new Error("找不到書籤");
      iterator.update({ ...item, title });
    });
  }

  deleteBookmark(id: number, path: number[]): void {
    this.op(id, "刪除書籤", (doc) => {
      seekOutline(doc, path).delete();
    });
  }

  // MARK: - 復原

  undo(id: number): void {
    const doc = this.doc(id);
    if (doc.canUndo()) doc.undo();
  }

  redo(id: number): void {
    const doc = this.doc(id);
    if (doc.canRedo()) doc.redo();
  }

  // MARK: - 存檔與匯出

  save(id: number, options: SaveOptions = {}): Uint8Array {
    const doc = this.doc(id);
    const flags = options.compress
      ? ["garbage=deduplicate", "compress", "compress-images", "compress-fonts", "clean"]
      : ["garbage=compact", "compress"];
    if (options.userPassword || options.ownerPassword) {
      flags.push("encrypt=aes-256");
      if (options.userPassword) flags.push(`user-password=${escapeOption(options.userPassword)}`);
      flags.push(`owner-password=${escapeOption(options.ownerPassword || options.userPassword || "")}`);
    } else {
      flags.push("encrypt=none");
    }
    // 存檔時的垃圾回收（garbage）會在記憶體中重新編號物件，使復原紀錄失效。
    // 因此先輸出一份不做垃圾回收的副本，再對副本清理、壓縮與加密，正在編輯的文件保持不變。
    const entry = this.entry(id);
    const copy = mupdf.Document.openDocument(doc.saveToBuffer("").asUint8Array().slice(), "application/pdf").asPDF();
    if (!copy) throw new Error("無法儲存文件");
    if (copy.needsPassword() && !copy.authenticatePassword(entry.password ?? "")) throw new Error("無法儲存受密碼保護的文件");
    const output = copy.saveToBuffer(flags.join(",")).asUint8Array().slice();
    copy.destroy();
    return output;
  }

  /** 移除開啟密碼與擁有者權限限制，輸出沒有加密的版本（文件必須已能開啟）。 */
  removeSecurity(id: number): Uint8Array {
    return this.save(id, {});
  }

  /**
   * 壓縮檔案大小：把超過目標解析度的影像降採樣並重新以 JPEG 編碼，再清理與壓縮串流。
   * 在副本上進行，正在編輯的文件與其復原紀錄保持不變。`security` 省略時輸出不加密的版本。
   */
  compress(id: number, level: CompressLevel = "medium", security: SaveOptions = {}): Uint8Array {
    const doc = this.doc(id);
    const entry = this.entry(id);
    const copy = mupdf.Document.openDocument(doc.saveToBuffer("").asUint8Array().slice(), "application/pdf").asPDF();
    if (!copy) throw new Error("無法壓縮文件");
    if (copy.needsPassword() && !copy.authenticatePassword(entry.password ?? "")) throw new Error("無法壓縮受密碼保護的文件");
    try {
      const { dpi, quality } = COMPRESS_LEVELS[level];
      downsampleImages(copy, dpi, quality);
      const flags = ["garbage=deduplicate", "compress", "compress-images", "compress-fonts", "clean"];
      if (security.userPassword || security.ownerPassword) {
        flags.push("encrypt=aes-256");
        if (security.userPassword) flags.push(`user-password=${escapeOption(security.userPassword)}`);
        flags.push(`owner-password=${escapeOption(security.ownerPassword || security.userPassword || "")}`);
      } else {
        flags.push("encrypt=none");
      }
      return copy.saveToBuffer(flags.join(",")).asUint8Array().slice();
    } finally {
      copy.destroy();
    }
  }

  exportPageImage(id: number, pageIndex: number, dpi: number, format: ImageFormat, quality = 90): Uint8Array {
    const page = this.page(id, pageIndex);
    const scale = dpi / 72;
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const data = format === "png" ? pixmap.asPNG() : pixmap.asJPEG(quality);
    const copy = data.slice();
    pixmap.destroy();
    return copy;
  }

  // MARK: - 中繼資料、擷取圖片、移除空白頁

  /** 讀取文件的中繼資料（標題、作者、主旨、關鍵字、製作軟體）。 */
  metadata(id: number): DocMetadata {
    const doc = this.doc(id);
    const get = (key: string) => safe(() => doc.getMetaData(key) ?? "", "");
    return {
      title: get("info:Title"),
      author: get("info:Author"),
      subject: get("info:Subject"),
      keywords: get("info:Keywords"),
      creator: get("info:Creator"),
      producer: get("info:Producer"),
    };
  }

  /** 設定文件的中繼資料（只更新提供的欄位，可復原）。 */
  setMetadata(id: number, fields: Partial<DocMetadata>): void {
    this.op(id, "編輯中繼資料", (doc) => {
      for (const [field, value] of Object.entries(fields) as [keyof DocMetadata, string | undefined][]) {
        if (value === undefined) continue;
        doc.setMetaData(METADATA_KEY_MAP[field], value);
      }
    });
  }

  // MARK: - 依規則批次塗黑

  /**
   * 依規則找出文件中所有命中位置：頁面文字（含跨行拼接）、註解內容、表單欄位值、書籤標題、文件內容。
   * 沒有文字層的頁面（可能是尚未辨識的掃描頁）不會被文字掃描，會列在 `scannedPages` 中。
   */
  findRedactionMatches(id: number, rules: RedactionRuleDef[]): RedactionScanResult {
    const doc = this.doc(id);
    const pageCount = doc.countPages();
    const matches: RedactionMatch[] = [];
    const scannedPages: number[] = [];
    const imagePages: number[] = [];
    for (let i = 0; i < pageCount; i++) {
      // 表單欄位值不在頁面內容串流中，即使頁面本身沒有文字層（例如空白表單）也要照常檢查
      for (const w of this.widgets(id, i)) {
        for (const m of scanText(w.value, rules)) {
          matches.push({
            id: `w-${w.id}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "widget",
            page: i, text: m.text, context: `表單欄位「${w.name || w.kind}」`, rect: w.rect, refId: w.id, bookmarkPath: null, metadataField: null,
          });
        }
      }
      if (!this.hasText(id, i)) {
        scannedPages.push(i);
        continue;
      }
      matches.push(...this.scanPageForRedaction(id, i, rules));
      // 這一頁有文字層（已掃描過），但頁面上還有圖片：圖片裡的文字（不論圖片大小）完全沒有被檢查到，
      // 曾實測到同頁有文字層、另有一張含身分證字號的圖片，完全沒有警告、圖片原樣留在輸出檔的外洩風險。
      if (scanPage(this.load(doc, i), true).images.length > 0) imagePages.push(i);
    }
    for (const a of this.allAnnotations(id)) {
      for (const m of scanText(a.contents, rules)) {
        matches.push({
          id: `a-${a.id}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "annotation",
          page: a.page, text: m.text, context: `註解內容（${a.type}）`, rect: a.rect, refId: a.id, bookmarkPath: null, metadataField: null,
        });
      }
    }
    const walkOutline = (nodes: OutlineNode[], path: number[]) => {
      nodes.forEach((node, index) => {
        const nodePath = [...path, index];
        for (const m of scanText(node.title, rules)) {
          matches.push({
            id: `b-${nodePath.join("-")}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "bookmark",
            page: node.page, text: m.text, context: "書籤標題", rect: null, refId: null, bookmarkPath: nodePath, metadataField: null,
          });
        }
        walkOutline(node.children, nodePath);
      });
    };
    walkOutline(this.outline(id), []);
    const meta = this.metadata(id);
    for (const field of Object.keys(meta) as Array<keyof DocMetadata>) {
      for (const m of scanText(meta[field], rules)) {
        matches.push({
          id: `m-${field}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "metadata",
          page: null, text: m.text, context: `文件內容「${METADATA_FIELD_LABELS[field]}」`, rect: null, refId: null, bookmarkPath: null, metadataField: field,
        });
      }
    }
    // 文件內容（Info 字典）清空後，很多 PDF 產生器會另外內嵌一份 XMP 中繼資料封包（/Root/Metadata），
    // 常常重複同樣的標題／作者／關鍵字，甚至夾帶其他自訂欄位；只清 Info 欄位不會動到這裡，
    // 實測過套用後標題與統編字樣仍留在 XMP 封包原文中，因此另外掃描一次。
    const xmpText = this.xmpText(doc);
    if (xmpText) {
      for (const m of scanText(xmpText, rules)) {
        matches.push({
          id: `x-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "xmp",
          page: null, text: m.text, context: "文件 XMP 中繼資料", rect: null, refId: null, bookmarkPath: null, metadataField: null,
        });
      }
    }
    return { matches, scannedPages, pageCount, imagePages };
  }

  /** 文件的 XMP 中繼資料封包（/Root/Metadata）解碼成文字；沒有這個串流時回傳 null。 */
  private xmpText(doc: mupdf.PDFDocument): string | null {
    const meta = doc.getTrailer().get("Root").get("Metadata");
    if (!meta.isStream()) return null;
    try {
      return new TextDecoder("utf-8").decode(meta.readStream().asUint8Array());
    } catch {
      return null;
    }
  }

  /**
   * 計算頁面上每張圖片在頁面座標中的外框（不論圖片大小），供「先辨識圖片再比對」等功能使用。
   * `fillImage` 裝置回呼給的 ctm 已經是頁面座標（原點左上、y 向下），不需要再另外套用 page.getTransform()
   * （實測套用兩次等於沒套用，y 會跑回 PDF 原生座標）。
   */
  imageRectsOnPage(id: number, pageIndex: number): Rect[] {
    const page = this.page(id, pageIndex);
    const { images } = scanPage(page, true);
    return images.map(({ ctm }) => {
      const corners: Point[] = [[0, 0], [1, 0], [0, 1], [1, 1]].map((p) => transformPoint(p as Point, ctm));
      const xs = corners.map((p) => p[0]);
      const ys = corners.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as Rect;
    });
  }

  /** 頁面的完整範圍（頁面座標），供整頁掃描辨識（OCR）使用。 */
  pageRect(id: number, pageIndex: number): Rect {
    const [x0, y0, x1, y1] = this.page(id, pageIndex).getBounds();
    return [x0, y0, x1, y1];
  }

  /** 在一頁的文字層中依規則找出命中位置；以文字區塊為單位串接字元，讓換行後直接相連的字串也能比對到。 */
  private scanPageForRedaction(id: number, pageIndex: number, rules: RedactionRuleDef[]): RedactionMatch[] {
    const page = this.page(id, pageIndex);
    const blocks: Array<{ chars: string[]; quads: Quad[] }> = [];
    page.toStructuredText("preserve-whitespace").walk({
      beginTextBlock() {
        blocks.push({ chars: [], quads: [] });
      },
      onChar(c, _origin, _font, _size, quad) {
        const block = blocks[blocks.length - 1] ?? (blocks.push({ chars: [], quads: [] }), blocks[blocks.length - 1]);
        block.chars.push(c);
        block.quads.push(quad as Quad);
      },
    });
    const results: RedactionMatch[] = [];
    for (const block of blocks) {
      const text = block.chars.join("");
      if (!text.trim()) continue;
      for (const m of scanText(text, rules)) {
        const quads = block.quads.slice(m.start, m.end);
        if (!quads.length) continue;
        const bounds = quads.map(quadBounds);
        const rect: Rect = [
          Math.min(...bounds.map((r) => r[0])),
          Math.min(...bounds.map((r) => r[1])),
          Math.max(...bounds.map((r) => r[2])),
          Math.max(...bounds.map((r) => r[3])),
        ];
        const contextStart = Math.max(0, m.start - 15);
        const contextEnd = Math.min(text.length, m.end + 15);
        results.push({
          id: `t-${pageIndex}-${results.length}-${m.start}`, ruleId: m.ruleId, ruleLabel: m.ruleLabel, source: "text",
          page: pageIndex, text: m.text, context: text.slice(contextStart, contextEnd).trim(), rect, refId: null, bookmarkPath: null, metadataField: null,
        });
      }
    }
    return results;
  }

  /**
   * 套用使用者確認過的命中：頁面文字以永久塗黑移除（與 `applyRedactions` 相同的底層機制，
   * 同時移除重疊的其他註解），註解內容、表單欄位、書籤標題與文件內容則直接清除。
   * 回傳實際套用的筆數；呼叫端應以相同規則重新呼叫 `findRedactionMatches` 確認命中內容已清除。
   */
  applyRedactionMatches(id: number, matches: RedactionMatch[]): number {
    return this.op(id, "依規則塗黑", (doc) => {
      let applied = 0;
      const xmpTexts = new Set<string>();
      const textByPage = new Map<number, Rect[]>();
      for (const m of matches) {
        if ((m.source === "text" || m.source === "image") && m.page !== null && m.rect) {
          const list = textByPage.get(m.page) ?? [];
          list.push(m.rect);
          textByPage.set(m.page, list);
        }
      }
      for (const [pageIndex, rects] of textByPage) {
        const page = this.load(doc, pageIndex);
        for (const r of rects) {
          const redact = page.createAnnotation("Redact");
          redact.setRect(inflate(r, 1));
          redact.update();
        }
        for (const annot of page.getAnnotations()) {
          if (annot.getType() !== "Redact" && rects.some((r) => rectsIntersect(r, annot.getBounds() as Rect))) page.deleteAnnotation(annot);
        }
        page.applyRedactions(true, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_REMOVE);
        applied += rects.length;
      }
      for (const m of matches) {
        if (m.source === "annotation" && m.page !== null && m.refId !== null) {
          const page = this.load(doc, m.page);
          const annot = page.getAnnotations().find((a) => a.getObject().asIndirect() === m.refId);
          // 整個註解移除（而非只清空內容）：便利貼、文字方塊等自行繪製外觀，
          // 只清空 /Contents 不會動到外觀串流中已經畫出的字形，畫面上仍看得到。
          if (annot) {
            page.deleteAnnotation(annot);
            applied++;
          }
        } else if (m.source === "widget" && m.page !== null && m.refId !== null) {
          const page = this.load(doc, m.page);
          const widget = page.getWidgets().find((w) => w.getObject().asIndirect() === m.refId);
          if (widget) {
            if (widget.isChoice()) widget.setChoiceValue("");
            else widget.setTextValue("");
            widget.update();
            applied++;
          }
        } else if (m.source === "bookmark" && m.bookmarkPath) {
          try {
            const iterator = seekOutline(doc, m.bookmarkPath);
            const item = iterator.item();
            if (item) {
              iterator.update({ ...item, title: "［已移除］" });
              applied++;
            }
          } catch {
            // 書籤路徑可能因前面的操作而失效，略過
          }
        } else if (m.source === "metadata" && m.metadataField) {
          doc.setMetaData(METADATA_KEY_MAP[m.metadataField], "");
          applied++;
        } else if (m.source === "xmp") {
          xmpTexts.add(m.text);
          applied++;
        }
      }
      if (xmpTexts.size) this.stripXmpText(doc, xmpTexts);
      return applied;
    });
  }

  /** 從 XMP 中繼資料封包的原文中移除指定的命中字串（逐字串整段取代為空字串），並寫回串流。 */
  private stripXmpText(doc: mupdf.PDFDocument, texts: Set<string>): void {
    const meta = doc.getTrailer().get("Root").get("Metadata");
    if (!meta.isStream()) return;
    let text = new TextDecoder("utf-8").decode(meta.readStream().asUint8Array());
    for (const t of texts) text = text.split(t).join("");
    meta.writeStream(new TextEncoder().encode(text));
  }

  /** 擷取頁面中的圖片（解碼後以 PNG 或 JPEG 回傳）；相同的圖片只回傳一次。 */
  extractImages(id: number): ExtractedImage[] {
    const doc = this.doc(id);
    const results: ExtractedImage[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < doc.countPages(); page++) {
      const { images } = scanPage(this.load(doc, page), true);
      for (const { image } of images) {
        let pixmap: mupdf.Pixmap | null = null;
        try {
          pixmap = image.toPixmap();
          // 一律以 PNG（無損）輸出，含透明與 CMYK 都能正確保留
          const data = pixmap.asPNG().slice();
          const key = `${image.getWidth()}x${image.getHeight()}:${data.length}`;
          if (seen.has(key)) continue;
          seen.add(key);
          results.push({ page, index: results.length, format: "png", data, width: image.getWidth(), height: image.getHeight() });
        } catch {
          // 無法解碼的影像略過
        } finally {
          pixmap?.destroy();
        }
      }
    }
    return results;
  }

  /** 偵測並移除空白頁（看起來幾乎全白、且沒有註解或表單欄位）；回傳移除的頁數。可復原。 */
  removeBlankPages(id: number): number {
    const doc = this.doc(id);
    const blanks: number[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      if (this.isBlankPage(id, i)) blanks.push(i);
    }
    // 不能移除全部頁面
    if (blanks.length >= doc.countPages()) blanks.pop();
    if (!blanks.length) return 0;
    const remove = new Set(blanks);
    this.op(id, "移除空白頁", () => {
      [...remove].sort((a, b) => b - a).forEach((i) => doc.deletePage(i));
    });
    return blanks.length;
  }

  /** 頁面是否幾乎全白且沒有註解／表單欄位。 */
  private isBlankPage(id: number, pageIndex: number): boolean {
    const page = this.load(this.doc(id), pageIndex);
    if (page.getAnnotations().length > 0 || page.getWidgets().length > 0) return false;
    const pixmap = page.toPixmap(mupdf.Matrix.scale(0.25, 0.25), mupdf.ColorSpace.DeviceGray, false, true);
    try {
      const pixels = pixmap.getPixels();
      const stride = pixmap.getStride();
      const width = pixmap.getWidth();
      const height = pixmap.getHeight();
      let dark = 0;
      let total = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          total++;
          if (pixels[y * stride + x] < 240) dark++;
        }
      }
      return total === 0 || dark / total < 0.001;
    } finally {
      pixmap.destroy();
    }
  }

  exportText(id: number): string {
    const doc = this.doc(id);
    const parts: string[] = [];
    for (let i = 0; i < doc.countPages(); i++) parts.push(`--- 第 ${i + 1} 頁 ---\n${this.pageText(id, i).trim()}`);
    return parts.join("\n\n");
  }

  /**
   * 匯出為 Word：取出每頁的文字行（沿用與直接編輯文字相同的粗體／斜體判斷），交給主程序用
   * docx 套件組成段落。每個 PDF 文字行對應輸出檔中的一個段落，不會偵測並合併成自然換行的
   * 整段文字。沒有文字層的頁面（掃描檔）回傳 hasText: false，由呼叫端標示提醒文字。
   */
  exportDocxPages(id: number): DocxPageData[] {
    const doc = this.doc(id);
    const pages: DocxPageData[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      if (!this.hasText(id, i)) {
        pages.push({ hasText: false, lines: [] });
        continue;
      }
      const lines = this.textLines(id, i).filter((l) => l.text.trim().length > 0);
      pages.push({ hasText: true, lines: lines.map((l) => ({ text: l.text, bold: l.bold, italic: l.italic })) });
    }
    return pages;
  }

  hasText(id: number, pageIndex: number): boolean {
    return this.pageText(id, pageIndex).trim().length > 0;
  }
}

// MARK: - 輔助函式

/**
 * 簽章 /Contents 欄位解碼出來的位元組會補上尾端的 0x00 填充（預留空間用），真正的 CMS DER 結構
 * 比這個欄位短。ASN.1 DER 的最外層是一個 SEQUENCE，長度欄位本身就寫明了內容的實際長度，因此可以
 * 從結構本身算出真正的結尾，裁掉尾端填充，而不需要另外記錄長度（也是一般 PDF 簽章驗證工具的做法）。
 */
function trimToDerLength(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 2 || bytes[0] !== 0x30) throw new Error("簽章內容不是有效的 DER 結構");
  const lenByte = bytes[1];
  let headerLen: number;
  let contentLen: number;
  if (lenByte < 0x80) {
    headerLen = 2;
    contentLen = lenByte;
  } else {
    const numBytes = lenByte & 0x7f;
    if (numBytes === 0 || numBytes > 4) throw new Error("簽章內容的 DER 長度欄位無法解析");
    headerLen = 2 + numBytes;
    contentLen = 0;
    for (let i = 0; i < numBytes; i++) contentLen = (contentLen << 8) | bytes[2 + i];
  }
  const totalLen = headerLen + contentLen;
  if (totalLen > bytes.length) throw new Error("簽章內容長度與實際位元組不符");
  return new Uint8Array(bytes.subarray(0, totalLen));
}

interface StyleFlags {
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
}

const PLAIN_STYLE: StyleFlags = { bold: false, italic: false, serif: false, mono: false };

interface GlyphRun {
  font: mupdf.Font;
  gids: number[];
  text: string;
  width: number;
}

export interface ReplaceOptions {
  /** 改變字級、顏色或樣式 */
  override?: Partial<Pick<TextLine, "size" | "color" | "bold" | "italic" | "serif" | "mono">>;
  /** 電腦上的或下載的字型檔 */
  font?: FontData | null;
  /** 主要字型缺字時使用的字型（例如英文字型遇到中文） */
  fallbackFont?: FontData | null;
  /** 使用者自選字型：不沿用原檔字型 */
  forceFont?: boolean;
}

export type { FontData };

type AnalyzedLine = TextLine & { dict: mupdf.PDFObject | null };

/** 影像編輯模式文字的基線位置與行高（字級的倍數），與編輯器的預覽一致。 */
export const EDIT_ASCENT = 0.88;
export const EDIT_LINE_HEIGHT = 1.25;

/** 以四段貝茲曲線近似橢圓。 */
function ellipsePath(x: number, y: number, w: number, h: number): string {
  const k = 0.5522847498;
  const rx = w / 2;
  const ry = h / 2;
  const cx = x + rx;
  const cy = y + ry;
  const p = (a: number, b: number) => `${fmt(a)} ${fmt(b)}`;
  return [
    `${p(cx + rx, cy)} m`,
    `${p(cx + rx, cy + ry * k)} ${p(cx + rx * k, cy + ry)} ${p(cx, cy + ry)} c`,
    `${p(cx - rx * k, cy + ry)} ${p(cx - rx, cy + ry * k)} ${p(cx - rx, cy)} c`,
    `${p(cx - rx, cy - ry * k)} ${p(cx - rx * k, cy - ry)} ${p(cx, cy - ry)} c`,
    `${p(cx + rx * k, cy - ry)} ${p(cx + rx, cy - ry * k)} ${p(cx + rx, cy)} c h`,
  ].join(" ");
}

/** 取樣顏色時的渲染倍率。 */
const SAMPLE_SCALE = 2;

/** 壓縮強度對應的目標影像解析度（dpi）與 JPEG 品質。 */
const COMPRESS_LEVELS: Record<CompressLevel, { dpi: number; quality: number }> = {
  low: { dpi: 220, quality: 82 },
  medium: { dpi: 150, quality: 72 },
  high: { dpi: 100, quality: 60 },
};

/**
 * 把頁面上超過目標解析度的影像降採樣並重新以 JPEG 編碼（直接在傳入的文件上修改）。
 * 只處理一般的彩色／灰階影像；帶遮罩（透明度）或 CMYK 的影像為了安全跳過不動。
 */
function downsampleImages(doc: mupdf.PDFDocument, targetDpi: number, quality: number) {
  const count = doc.countPages();
  for (let i = 0; i < count; i++) {
    const page = doc.loadPage(i);
    const { images } = scanPage(page, true);
    // 以原始像素大小分組，取同尺寸影像在頁面上最大的擺放尺寸決定目標解析度
    const buckets = new Map<string, { image: mupdf.Image; w: number; h: number; longPts: number }>();
    for (const { image, ctm } of images) {
      const w = image.getWidth();
      const h = image.getHeight();
      const longPts = Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3]));
      const key = `${w}x${h}`;
      const existing = buckets.get(key);
      if (!existing || longPts > existing.longPts) buckets.set(key, { image, w, h, longPts });
    }
    const resources = resolved(page.getObject().getInheritable("Resources"));
    for (const { image, w, h, longPts } of buckets.values()) {
      if (longPts <= 0) continue;
      const targetLong = Math.round((longPts / 72) * targetDpi);
      const longPx = Math.max(w, h);
      // 只在能明顯縮小、且影像夠大時才處理（避免動到小圖示與已經夠小的影像）
      if (targetLong >= longPx * 0.85 || longPx < 400 || w * h < 160_000) continue;
      if (image.getImageMask()) continue;
      const found = findImageXObject(resources, w, h, 0);
      if (!found) continue;
      const obj = found.xobjects.get(found.name);
      if (!obj.get("SMask").isNull() || !obj.get("Mask").isNull()) continue;
      let pixmap: mupdf.Pixmap | null = null;
      let scaled: mupdf.Pixmap | null = null;
      try {
        pixmap = image.toPixmap();
        if (pixmap.getAlpha() || ![1, 3].includes(pixmap.getNumberOfComponents())) continue;
        const scale = targetLong / longPx;
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));
        // warp 以來源四角（左上、右上、右下、左下）重新取樣到 tw×th，保持原本的上下方向
        scaled = pixmap.warp([[0, 0], [w, 0], [w, h], [0, h]], tw, th);
        const jpeg = scaled.asJPEG(quality, false);
        found.xobjects.put(found.name, doc.addImage(new mupdf.Image(jpeg)));
      } catch {
        // 單張影像處理失敗時略過，不影響其他影像
      } finally {
        scaled?.destroy();
        pixmap?.destroy();
      }
    }
  }
}

/** 解析間接參照；null 物件直接回傳（MuPDF 的 null 物件無法 resolve）。 */
function resolved(obj: mupdf.PDFObject): mupdf.PDFObject {
  return obj.isNull() ? obj : obj.resolve();
}

function pointKey([x, y]: Point): string {
  return `${Math.round(x * 10)},${Math.round(y * 10)}`;
}

/** 掃描頁面內容：隱形文字（render mode 3，例如 OCR 文字層）的字形位置，以及頁面上的影像。 */
function scanPage(page: mupdf.PDFPage, wantImages: boolean): { invisible: Set<string>; images: Array<{ image: mupdf.Image; ctm: Matrix }> } {
  const invisible = new Set<string>();
  const images: Array<{ image: mupdf.Image; ctm: Matrix }> = [];
  const device = new mupdf.Device({
    ignoreText(text, ctm) {
      text.walk({
        showGlyph(_font, trm) {
          invisible.add(pointKey(transformPoint([trm[4], trm[5]], ctm as Matrix)));
        },
      });
    },
    fillImage(image, ctm) {
      if (wantImages) images.push({ image, ctm: ctm as Matrix });
    },
  });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
  } finally {
    device.close();
  }
  return { invisible, images };
}

/** 在資源（含巢狀表單 XObject）中找出指定像素大小的影像 XObject。 */
function findImageXObject(resources: mupdf.PDFObject, w: number, h: number, depth: number): { xobjects: mupdf.PDFObject; name: string; depth: number } | null {
  if (!resources.isDictionary()) return null;
  const xobjects = resolved(resources.get("XObject"));
  if (!xobjects.isDictionary()) return null;
  let found: { xobjects: mupdf.PDFObject; name: string; depth: number } | null = null;
  const forms: mupdf.PDFObject[] = [];
  // 注意：不可對串流物件呼叫 resolve()（MuPDF.js 會讓之後存檔的串流損壞）；get() 會自動解析間接參照
  xobjects.forEach((value, key) => {
    if (found) return;
    const subtype = value.get("Subtype");
    if (!subtype.isName()) return;
    if (subtype.asName() === "Image" && value.get("Width").asNumber() === w && value.get("Height").asNumber() === h) found = { xobjects, name: String(key), depth };
    else if (subtype.asName() === "Form") forms.push(value);
  });
  if (found || depth >= 3) return found;
  for (const form of forms) {
    const inner = form.get("Resources");
    const result = inner.isNull() ? null : findImageXObject(resolved(inner), w, h, depth + 1);
    if (result) return result;
  }
  return null;
}

/** 頁面（含表單 XObject）資源中的所有字型字典。 */
function pageFonts(page: mupdf.PDFPage): mupdf.PDFObject[] {
  const found: mupdf.PDFObject[] = [];
  const seen = new Set<number>();
  const visit = (resources: mupdf.PDFObject, depth: number) => {
    if (!resources.isDictionary()) return;
    const fonts = resolved(resources.get("Font"));
    if (fonts.isDictionary()) {
      fonts.forEach((value) => {
        const key = value.isIndirect() ? value.asIndirect() : -1;
        if (key > 0 && seen.has(key)) return;
        if (key > 0) seen.add(key);
        if (value.resolve().isDictionary()) found.push(value);
      });
    }
    const xobjects = resolved(resources.get("XObject"));
    if (depth < 3 && xobjects.isDictionary()) {
      // 注意：不可對串流物件呼叫 resolve()（MuPDF.js 會讓之後存檔的串流損壞）；get() 會自動解析間接參照
      xobjects.forEach((value) => {
        const subtype = value.get("Subtype");
        if (!subtype.isName() || subtype.asName() !== "Form") return;
        const inner = value.get("Resources");
        if (!inner.isNull()) visit(inner.resolve(), depth + 1);
      });
    }
  };
  const resources = page.getObject().getInheritable("Resources");
  if (!resources.isNull()) visit(resources.resolve(), 0);
  return found;
}

function channelMedian(values: number[]): number {
  if (!values.length) return 255;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** 取樣像素區域 `px` 外圍一圈的背景色（各色版的中位數）。 */
function ringColor(pixels: Uint8ClampedArray, width: number, height: number, stride: number, n: number, [x0, y0, x1, y1]: Rect, ring: number): number[] {
  const channels: number[][] = Array.from({ length: n }, () => []);
  const add = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = y * stride + x * n;
    for (let c = 0; c < n; c++) channels[c].push(pixels[i + c]);
  };
  const step = Math.max(1, Math.floor((x1 - x0 + y1 - y0) / 400));
  for (let r = 1; r <= ring; r++) {
    for (let x = x0 - r; x < x1 + r; x += step) {
      add(x, y0 - r);
      add(x, y1 - 1 + r);
    }
    for (let y = y0 - r; y < y1 + r; y += step) {
      add(x0 - r, y);
      add(x1 - 1 + r, y);
    }
  }
  return channels.map(channelMedian);
}

/** 由渲染後的頁面取樣某區域（頁面座標）的背景色與文字顏色（0–1 RGB）。 */
function sampleColors(pixmap: mupdf.Pixmap, area: Rect, scale: number): { background: RGB; text: RGB } {
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const stride = pixmap.getStride();
  const n = pixmap.getNumberOfComponents();
  const pixels = pixmap.getPixels();
  const px = area.map((v, i) => (i < 2 ? Math.floor(v * scale) : Math.ceil(v * scale))) as Rect;
  const x0 = Math.max(0, px[0]);
  const y0 = Math.max(0, px[1]);
  const x1 = Math.min(width, px[2]);
  const y1 = Math.min(height, px[3]);
  const bg = ringColor(pixels, width, height, stride, n, [x0, y0, x1, y1], 3).slice(0, 3);
  // 與背景差異最大的像素即為文字筆畫
  const ink: Array<[number, number, number, number]> = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * stride + x * n;
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      const d = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
      if (d > 90) ink.push([d, r, g, b]);
    }
  }
  const background = bg.map((v) => v / 255) as RGB;
  if (ink.length < 4) return { background, text: [0, 0, 0] };
  ink.sort((a, b) => b[0] - a[0]);
  const top = ink.slice(0, Math.max(4, Math.floor(ink.length * 0.3)));
  const text = [1, 2, 3].map((c) => top.reduce((sum, p) => sum + p[c], 0) / top.length / 255) as RGB;
  // 接近黑色的掃描文字直接當作黑色
  return { background, text: text.every((v) => v < 0.25) ? [0, 0, 0] : text.map((v) => Math.round(v * 100) / 100) as RGB };
}

/**
 * 抹掉像素區域中的文字筆畫：只把與背景色差異明顯的像素（含反鋸齒邊緣）換成同一列左右兩側的背景色，
 * 其他像素（底色、色塊、圖案）保持原樣；貫穿整個區域的直線（表格格線、底線）也會保留。
 */
function fillWithBackground(pixmap: mupdf.Pixmap, [x0, y0, x1, y1]: Rect) {
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const stride = pixmap.getStride();
  const n = pixmap.getNumberOfComponents();
  const pixels = pixmap.getPixels();
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const ring = Math.max(2, Math.round(h * 0.15));
  const whole = ringColor(pixels, width, height, stride, n, [x0, y0, x1, y1], ring);
  const rules = ruleLines(pixels, stride, n, [x0, y0, x1, y1], whole);
  const channels = Math.min(3, n);
  // 文字筆畫：與背景差異明顯的像素，再向外擴張幾個像素以涵蓋反鋸齒與壓縮雜訊
  const ink = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y + y0) * stride + (x + x0) * n;
      let d = 0;
      for (let c = 0; c < channels; c++) d += Math.abs(pixels[i + c] - whole[c]);
      if (d * (3 / channels) > 60) ink[y * w + x] = 1;
    }
  }
  const radius = Math.max(1, Math.round(h * 0.04));
  const grown = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!ink[y * w + x]) continue;
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w) grown[yy * w + xx] = 1;
        }
      }
    }
  }
  const color = (x: number, y: number): number[] => {
    const i = (y + y0) * stride + (x + x0) * n;
    return Array.from({ length: n }, (_, c) => pixels[i + c]);
  };
  const usable = (x: number, y: number) => x >= 0 && x < w && !grown[y * w + x] && !rules.cols[x];
  // 與背景差太多的取樣點（例如旁邊是圖案）改用整圈的中位數
  const near = (c: number[]) => (c.some((v, i) => Math.abs(v - whole[i]) > 40) ? whole : c);
  for (let y = 0; y < h; y++) {
    if (rules.rows[y]) continue;
    let x = 0;
    while (x < w) {
      if (!grown[y * w + x] || rules.cols[x]) {
        x++;
        continue;
      }
      let end = x;
      while (end < w && grown[y * w + end] && !rules.cols[end]) end++;
      const left = usable(x - 1, y) ? near(color(x - 1, y)) : whole;
      const right = usable(end, y) ? near(color(end, y)) : whole;
      for (let xx = x; xx < end; xx++) {
        const t = end - x > 1 ? (xx - x) / (end - x - 1) : 0;
        const i = (y + y0) * stride + (xx + x0) * n;
        for (let c = 0; c < n; c++) pixels[i + c] = Math.round(left[c] * (1 - t) + right[c] * t);
      }
      x = end;
    }
  }
}

/**
 * 找出區域中貫穿整個高度的直線（欄）與貫穿整個寬度的橫線（列），例如表格格線。
 * 掃描檔的線可能略微傾斜，因此直線以相鄰三欄合計判斷；結果會向外多保留 1 像素（反鋸齒邊緣）。
 */
export function ruleLines(pixels: Uint8ClampedArray, stride: number, n: number, [x0, y0, x1, y1]: Rect, background: number[]): { cols: boolean[]; rows: boolean[] } {
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const channels = Math.min(3, n);
  const ink = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y + y0) * stride + (x + x0) * n;
      let d = 0;
      for (let c = 0; c < channels; c++) d += Math.abs(pixels[i + c] - background[c]);
      if (d * (3 / channels) > 90) ink[y * w + x] = 1;
    }
  }
  const at = (x: number, y: number) => x >= 0 && x < w && y >= 0 && y < h && ink[y * w + x] === 1;
  // 某一欄：每一列在這一欄或左右相鄰欄有墨跡 → 幾乎每一列都有才算直線（容許輕微傾斜，但粗筆畫只覆蓋部分高度不會算）
  const cols = Array.from({ length: w }, (_, x) => {
    let covered = 0;
    for (let y = 0; y < h; y++) if (at(x - 1, y) || at(x, y) || at(x + 1, y)) covered++;
    return h >= 4 && covered >= h * 0.9 && Array.from({ length: h }, (_, y) => at(x, y)).filter(Boolean).length >= h * 0.3;
  });
  const rows = Array.from({ length: h }, (_, y) => {
    let covered = 0;
    for (let x = 0; x < w; x++) if (at(x, y - 1) || at(x, y) || at(x, y + 1)) covered++;
    let own = 0;
    for (let x = 0; x < w; x++) if (at(x, y)) own++;
    return w >= 4 && covered >= w * 0.9 && own >= w * 0.3;
  });
  const dilate = (list: boolean[]) => list.map((v, i) => v || list[i - 1] === true || list[i + 1] === true);
  return { cols: dilate(cols), rows: dilate(rows) };
}

export interface ReplaceResult {
  /** embedded：沿用原檔字型；supplied：使用提供的字型；mixed：提供的字型缺字，部分字元用標準字型；standard：標準字型 */
  font: "embedded" | "supplied" | "mixed" | "standard";
}

/** 載入字型檔；失敗時回傳 null。 */
function loadFont(name: string, data: Uint8Array, index = 0): mupdf.Font | null {
  try {
    return new mupdf.Font(name, data, index);
  } catch {
    return null;
  }
}

/** 字型描述（FontDescriptor）的 Flags：1 等寬、2 襯線；沒有時回傳 null。 */
function descriptorFlags(ref: mupdf.PDFObject): number | null {
  const dict = ref.resolve();
  let descriptor = dict.get("FontDescriptor");
  if (descriptor.isNull()) {
    const descendants = dict.get("DescendantFonts");
    if (descendants.isArray() && descendants.length > 0) descriptor = descendants.get(0).get("FontDescriptor");
  }
  const flags = descriptor.isDictionary() ? descriptor.get("Flags") : null;
  return flags?.isNumber() ? flags.asNumber() : null;
}

/** 字型字典的內嵌字型檔。 */
function fontFileOf(dict: mupdf.PDFObject): Uint8Array | null {
  let descriptor = dict.get("FontDescriptor");
  if (descriptor.isNull()) {
    const descendants = dict.get("DescendantFonts");
    if (!descendants.isArray() || descendants.length === 0) return null;
    descriptor = descendants.get(0).resolve().get("FontDescriptor");
  }
  if (!descriptor.isDictionary()) return null;
  for (const key of ["FontFile2", "FontFile3", "FontFile"]) {
    const file = descriptor.get(key);
    if (file.isStream()) {
      try {
        return file.readStream().asUint8Array().slice();
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 由字型的 ToUnicode 對照表反查「字元 → 字碼」，用來直接沿用原字型寫入新文字。
 * 只支援單位元組簡單字型與 Identity-H 的雙位元組 CID 字型；無法使用時回傳 null。
 */
export function originalFontEncoder(dict: mupdf.PDFObject): Map<string, string> | null {
  const subtype = dict.get("Subtype").isName() ? dict.get("Subtype").asName() : "";
  const encoding = dict.get("Encoding");
  let bytes: number;
  if (subtype === "Type0") {
    if (!encoding.isName() || encoding.asName() !== "Identity-H") return null;
    bytes = 2;
  } else if (["Type1", "TrueType", "MMType1"].includes(subtype)) {
    bytes = 1;
  } else {
    return null;
  }
  const toUnicode = dict.get("ToUnicode");
  if (!toUnicode.isStream()) return null;
  let cmap: string;
  try {
    cmap = new TextDecoder("latin1").decode(toUnicode.readStream().asUint8Array());
  } catch {
    return null;
  }
  // 確認字碼對應的字形確實存在（子集化後的字型可能只剩部分字形）
  let hasGlyph: (code: number) => boolean;
  if (bytes === 2) {
    const file = fontFileOf(dict);
    const descendant = dict.get("DescendantFonts").get(0).resolve();
    const identityMap = !descendant.get("CIDToGIDMap").isStream();
    const checker = file && identityMap ? trueTypeGlyphChecker(file) : null;
    if (!checker) return null;
    hasGlyph = checker;
  } else {
    const widths = dict.get("Widths");
    const first = dict.get("FirstChar").isNumber() ? dict.get("FirstChar").asNumber() : 0;
    hasGlyph = (code) => {
      if (!widths.isArray()) return true;
      const w = widths.get(code - first);
      return w.isNumber() && w.asNumber() > 0;
    };
  }
  const map = parseToUnicode(cmap);
  const result = new Map<string, string>();
  for (const [code, unicode] of map) {
    if (code.length !== bytes * 2 || [...unicode].length !== 1) continue;
    if (unicode.trim() && !hasGlyph(parseInt(code, 16))) continue;
    if (!result.has(unicode)) result.set(unicode, code);
  }
  return result.size ? result : null;
}

/** 讀取 TrueType 字型的 loca 表，判斷某個字形是否有輪廓資料。非 TrueType 時回傳 null。 */
export function trueTypeGlyphChecker(data: Uint8Array): ((gid: number) => boolean) | null {
  try {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const tag = view.getUint32(0);
    if (tag !== 0x00010000 && tag !== 0x74727565) return null; // 只處理 TrueType 輪廓
    const tables = new Map<string, number>();
    const count = view.getUint16(4);
    for (let i = 0; i < count; i++) {
      const record = 12 + i * 16;
      const name = String.fromCharCode(data[record], data[record + 1], data[record + 2], data[record + 3]);
      tables.set(name, view.getUint32(record + 8));
    }
    const head = tables.get("head");
    const loca = tables.get("loca");
    const maxp = tables.get("maxp");
    if (head === undefined || loca === undefined || maxp === undefined) return null;
    const longFormat = view.getInt16(head + 50) === 1;
    const numGlyphs = view.getUint16(maxp + 4);
    const offset = (gid: number) => (longFormat ? view.getUint32(loca + gid * 4) : view.getUint16(loca + gid * 2) * 2);
    return (gid) => gid > 0 && gid < numGlyphs && offset(gid + 1) > offset(gid);
  } catch {
    return null;
  }
}

function hexToString(hex: string): string {
  let text = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) text += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  if (hex.length === 2) text = String.fromCharCode(parseInt(hex, 16));
  return text;
}

/** 解析 ToUnicode CMap（bfchar／bfrange），回傳 字碼（十六進位，大寫）→ 字元。 */
/** 以字形碼（2 bytes）對應到實際字元，產生 ToUnicode CMap；沒有可對應的字元時回傳空字串。 */
function toUnicodeCMap(gidChars: Map<number, string>): string {
  const entries: string[] = [];
  for (const [gid, ch] of gidChars) {
    if (!ch) continue;
    const utf16 = [...ch].flatMap((c) => {
      const code = c.codePointAt(0) ?? 0;
      if (code > 0xffff) {
        const v = code - 0x10000;
        return [0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff)];
      }
      return [code];
    });
    entries.push(`<${gid.toString(16).padStart(4, "0")}> <${utf16.map((u) => u.toString(16).padStart(4, "0")).join("")}>`);
  }
  if (!entries.length) return "";
  // bfchar 區塊每段最多 100 筆
  const chunks: string[] = [];
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    chunks.push(`${part.length} beginbfchar\n${part.join("\n")}\nendbfchar`);
  }
  return [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange <0000> <FFFF> endcodespacerange",
    chunks.join("\n"),
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");
}

export function parseToUnicode(cmap: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, src, dst] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(src.toUpperCase(), hexToString(dst));
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, lo, hi, rest] of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F]+>)/g)) {
      const start = parseInt(lo, 16);
      const end = parseInt(hi, 16);
      if (end - start > 0xffff) continue;
      if (rest.startsWith("[")) {
        [...rest.matchAll(/<([0-9a-fA-F]+)>/g)].forEach(([, dst], i) => {
          if (start + i <= end) map.set((start + i).toString(16).toUpperCase().padStart(lo.length, "0"), hexToString(dst));
        });
      } else {
        const dstHex = rest.slice(1, -1);
        const base = parseInt(dstHex.slice(-4), 16);
        const prefix = hexToString(dstHex.slice(0, -4));
        for (let code = start; code <= end; code++) {
          map.set(code.toString(16).toUpperCase().padStart(lo.length, "0"), prefix + String.fromCharCode(base + code - start));
        }
      }
    }
  }
  return map;
}

/** 以原字型的字碼表編碼文字；有任何字元沒有對應字碼時回傳 null。 */
function encodeWith(encoder: Map<string, string>, text: string): string | null {
  let hex = "";
  for (const ch of text) {
    const code = encoder.get(ch);
    if (!code) return null;
    hex += code;
  }
  return hex || null;
}

function coversText(font: mupdf.Font, text: string): boolean {
  for (const ch of text) {
    if (ch.trim() && font.encodeCharacter(ch.codePointAt(0) ?? 0) <= 0) return false;
  }
  return true;
}

type LatinFont =
  | "Helvetica" | "Helvetica-Bold" | "Helvetica-Oblique" | "Helvetica-BoldOblique"
  | "Times-Roman" | "Times-Bold" | "Times-Italic" | "Times-BoldItalic"
  | "Courier" | "Courier-Bold" | "Courier-Oblique" | "Courier-BoldOblique";

/** 依原字型特徵挑選最接近的標準字型。 */
export function latinFontFor({ bold, italic, serif, mono }: { bold: boolean; italic: boolean; serif: boolean; mono: boolean }): LatinFont {
  if (mono) return bold ? (italic ? "Courier-BoldOblique" : "Courier-Bold") : italic ? "Courier-Oblique" : "Courier";
  if (serif) return bold ? (italic ? "Times-BoldItalic" : "Times-Bold") : italic ? "Times-Italic" : "Times-Roman";
  return bold ? (italic ? "Helvetica-BoldOblique" : "Helvetica-Bold") : italic ? "Helvetica-Oblique" : "Helvetica";
}

function toRgb(color: number[]): RGB {
  if (color.length >= 4) {
    const [c, m, y, k] = color;
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  }
  if (color.length === 3) return [color[0], color[1], color[2]];
  if (color.length === 1) return [color[0], color[0], color[0]];
  return [0, 0, 0];
}

function transformRect([x0, y0, x1, y1]: Rect, m: Matrix): Rect {
  const points = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map((p) => transformPoint(p as Point, m));
  return pointsBounds(points);
}

function fmt(n: number): string {
  // 防止 NaN／Infinity 寫進 PDF 內容造成無法開啟
  if (!Number.isFinite(n)) return "0";
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/** MuPDF RGB 像素（可能有列尾補齊）轉為 canvas 使用的 RGBA。 */
function rgbToRgba(rgb: Uint8ClampedArray, width: number, height: number, stride: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    let src = y * stride;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++) {
      out[dst] = rgb[src];
      out[dst + 1] = rgb[src + 1];
      out[dst + 2] = rgb[src + 2];
      out[dst + 3] = 255;
      src += 3;
      dst += 4;
    }
  }
  return out;
}

function normalizeRotation(degrees: number): number {
  return (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
}

function pageRotation(page: mupdf.PDFPage): number {
  const rotate = page.getObject().getInheritable("Rotate");
  return rotate.isNumber() ? normalizeRotation(rotate.asNumber()) : 0;
}

/** 外觀串流的矩陣：w×h 的外觀在旋轉的頁面上看起來是正的（反向旋轉後移回原點）。 */
function uprightMatrix(rotation: number, w: number, h: number): Matrix {
  switch (rotation) {
    case 90:
      return [0, 1, -1, 0, h, 0];
    case 180:
      return [-1, 0, 0, -1, w, h];
    case 270:
      return [0, -1, 1, 0, 0, w];
    default:
      return [1, 0, 0, 1, 0, 0];
  }
}

/** 印章外觀內容串流矩陣：以 w×h 外觀框的中心為軸心旋轉 `angle` 度（角度制），再貼滿整個外觀框。 */
function stampMatrix(angle: number, w: number, h: number): Matrix {
  const r = (angle * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const center: Matrix = [w, 0, 0, h, -w / 2, -h / 2];
  const rotate: Matrix = [cos, sin, -sin, cos, 0, 0];
  const recenter: Matrix = [1, 0, 0, 1, w / 2, h / 2];
  return concat(concat(center, rotate), recenter);
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function safeResolve(doc: mupdf.PDFDocument, uri: string): number | null {
  try {
    const page = doc.resolveLink(uri);
    return page >= 0 ? page : null;
  } catch {
    return null;
  }
}

/** 讀出書籤樹，頁碼一律解析成實際頁面索引（不保留原本的 PDF 物件參照），方便移植到另一份文件。 */
function resolveOutlineTree(doc: mupdf.PDFDocument): OutlineNode[] {
  const convert = (items: OutlineItems | undefined): OutlineNode[] =>
    (items ?? []).map((item) => ({
      title: item.title ?? "",
      page: typeof item.page === "number" && item.page >= 0 ? item.page : item.uri ? safeResolve(doc, item.uri) : null,
      uri: item.uri ?? null,
      children: convert(item.down),
    }));
  try {
    return convert(doc.loadOutline() ?? []);
  } catch {
    return [];
  }
}

/** 在書籤迭代器目前的層級最後面加入一個項目（若此層級還是空的就直接插入成為第一個）。 */
function appendOutlineSibling(iterator: mupdf.OutlineIterator, item: { title: string; uri: string; open: boolean }) {
  if (iterator.item() !== null) {
    while (iterator.next() === mupdf.OutlineIterator.ITERATOR_AT_ITEM) {
      // 移到這一層的最後面
    }
  }
  iterator.insert(item);
}

/**
 * 把書籤樹搬到 `target` 文件、目前游標所在項目的子層級之下，頁碼一律加上 `pageOffset`（降一層、保留原本結構）。
 * 呼叫前游標必須停在「父項目」本身（`insert` 之後要先呼叫一次 `prev()` 才會停在剛插入的項目上，
 * 因為 `insert` 完游標會停在插入點之後，而非新項目上，這是這個 API 的既有行為）。
 */
function graftOutlineChildren(target: mupdf.PDFDocument, iterator: mupdf.OutlineIterator, nodes: OutlineNode[], pageOffset: number) {
  if (!nodes.length) return;
  const status = iterator.down();
  if (status !== mupdf.OutlineIterator.ITERATOR_AT_ITEM && status !== mupdf.OutlineIterator.ITERATOR_AT_EMPTY) return;
  for (const node of nodes) {
    appendOutlineSibling(iterator, { title: node.title, uri: node.page !== null ? pageUri(target, pageOffset + node.page) : "", open: true });
    if (node.children.length) {
      iterator.prev();
      graftOutlineChildren(target, iterator, node.children, pageOffset);
    }
  }
  iterator.up();
}

function pageUri(doc: mupdf.PDFDocument, pageIndex: number): string {
  try {
    return doc.formatLinkURI({ type: "Fit", chapter: 0, page: pageIndex, x: 0, y: 0, width: 0, height: 0, zoom: 0 });
  } catch {
    return `#page=${pageIndex + 1}`;
  }
}

function seekOutline(doc: mupdf.PDFDocument, path: number[]): mupdf.OutlineIterator {
  const iterator = doc.outlineIterator();
  path.forEach((index, depth) => {
    if (depth > 0 && iterator.down() !== mupdf.OutlineIterator.ITERATOR_AT_ITEM) throw new Error("找不到書籤");
    for (let i = 0; i < index; i++) {
      if (iterator.next() !== mupdf.OutlineIterator.ITERATOR_AT_ITEM) throw new Error("找不到書籤");
    }
  });
  return iterator;
}

function graftAll(target: mupdf.PDFDocument, source: mupdf.PDFDocument, at: number) {
  const graft = target.newGraftMap();
  const count = source.countPages();
  for (let i = 0; i < count; i++) graft.graftPage(at + i, source, i);
}

function annotInfo(annot: mupdf.PDFAnnotation, page: number): AnnotInfo {
  const role = annot.getObject().get(ROLE_KEY);
  const type = annot.getType();
  let rect = annot.getBounds() as Rect;
  if (annot.hasInkList() || annot.hasLine()) rect = inflate(rect, 2);
  return {
    id: annot.getObject().asIndirect(),
    page,
    type,
    rect,
    contents: safe(() => annot.getContents(), ""),
    color: safe(() => annot.getColor() as number[], []),
    role: role.isName() ? role.asName() : role.isString() ? role.asString() : "",
    lineEnd: annot.hasLineEndingStyles() ? annot.getLineEndingStyles().end : undefined,
    textStyle: type === "FreeText" ? freeTextStyle(annot) : undefined,
  };
}

function freeTextStyle(annot: mupdf.PDFAnnotation): TextBoxStyle {
  const obj = annot.getObject();
  const da = safe(() => annot.getDefaultAppearance(), { font: "Helv", size: 12, color: [0, 0, 0] as number[] });
  const family = obj.get(FONT_KEY);
  const flags = obj.get(FONT_STYLE_KEY);
  const styleText = flags.isString() ? flags.asString() : "";
  const color = (da.color?.length === 3 ? da.color : da.color?.length === 1 ? [da.color[0], da.color[0], da.color[0]] : [0, 0, 0]) as RGB;
  return {
    fontSize: da.size || 12,
    color,
    family: family.isString() && family.asString() ? family.asString() : undefined,
    bold: /bold/.test(styleText),
    italic: /italic/.test(styleText),
  };
}

function widgetKind(widget: mupdf.PDFWidget): WidgetKind {
  const type = safe(() => widget.getFieldType(), "");
  switch (type) {
    case "text": return "text";
    case "checkbox": return "checkbox";
    case "radiobutton": return "radio";
    case "combobox": return "combobox";
    case "listbox": return "listbox";
    case "button": return "button";
    case "signature": return "signature";
    default: return "unknown";
  }
}

/** 依文字內容估算 FreeText 註解的外框。中日韓字元寬 1em，其他約 0.55em。 */
export function freeTextRect(at: Point, text: string, fontSize: number): Rect {
  const lines = text.split("\n");
  const widthEm = Math.max(1, ...lines.map((line) => [...line].reduce((sum, ch) => sum + (/[⺀-￯]/.test(ch) ? 1 : 0.58), 0)));
  const width = widthEm * fontSize + 10;
  const height = lines.length * fontSize * 1.3 + 8;
  return [at[0], at[1], at[0] + width, at[1] + height];
}

function escapeOption(value: string): string {
  if (/[,=]/.test(value)) throw new Error("密碼不可包含逗號或等號");
  return value;
}

/**
 * mupdf 的 annot.update() 預設會用標準字型 ZapfDingbats（代碼 "3"）畫核取方塊勾選後的外觀；
 * 這個字型未隨文件內嵌，Chrome 內建檢視器會自行代換正常顯示，但 Edge 的檢視器代換失敗時會顯示
 * 缺字方框（第 15 點實測）。改成只用向量線條（moveto／lineto／stroke）畫勾選符號，外觀完全不依賴
 * 任何字型，所有檢視器都會一致顯示。核取方塊未勾選（Off）狀態本來就沒有用到字型，不需要處理。
 */
function replaceCheckboxAppearance(doc: mupdf.PDFDocument, widgetObj: mupdf.PDFObject, rect: Rect): void {
  const ap = widgetObj.get("AP");
  if (ap.isNull()) return;
  const normal = ap.get("N");
  if (normal.isNull()) return;
  const w = Math.abs(rect[2] - rect[0]);
  const h = Math.abs(rect[3] - rect[1]);
  if (w <= 0 || h <= 0) return;
  const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();
  const lineWidth = Math.max(1, Math.min(w, h) * 0.14);
  const ops = [
    `${fmt(lineWidth)} w`,
    "0 g",
    "1 J",
    "1 j",
    `${fmt(w * 0.2)} ${fmt(h * 0.5)} m`,
    `${fmt(w * 0.42)} ${fmt(h * 0.26)} l`,
    `${fmt(w * 0.82)} ${fmt(h * 0.76)} l`,
    "S",
  ].join("\n");
  const checkmark = doc.addStream(ops, { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: [0, 0, w, h], Resources: {} });
  normal.put("Yes", checkmark);
}

function ensureDict(doc: mupdf.PDFDocument, parent: mupdf.PDFObject, key: string, inheritable = false): mupdf.PDFObject {
  let value = inheritable ? parent.getInheritable(key) : parent.get(key);
  if (value.isNull()) {
    value = doc.addObject(doc.newDictionary());
    parent.put(key, value);
  } else if (inheritable && parent.get(key).isNull()) {
    // 繼承自上層的資源：複製一份到本頁，避免影響其他頁面
    const copy = doc.addObject(cloneDict(doc, value.resolve()));
    parent.put(key, copy);
    value = copy;
  }
  return value;
}

function cloneDict(doc: mupdf.PDFDocument, source: mupdf.PDFObject): mupdf.PDFObject {
  const copy = doc.newDictionary();
  source.forEach((val, key) => {
    copy.put(key, val);
  });
  return copy;
}

/** 以 q/Q 包住原有內容，避免原本未恢復的繪圖狀態影響新加入的文字。只做一次。 */
function wrapContents(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject) {
  const contents = pageObj.get("Contents");
  if (contents.isArray() && contents.length > 0 && !contents.get(0).get(WRAP_KEY).isNull()) return;
  const open = doc.addStream("q", { [WRAP_KEY]: true });
  const close = doc.addStream("Q", { [WRAP_KEY]: true });
  const items: mupdf.PDFObject[] = [];
  if (contents.isArray()) contents.forEach((item) => items.push(item));
  else if (!contents.isNull()) items.push(contents);
  pageObj.put("Contents", [open, ...items, close]);
}

export { pointsBounds, quadBounds };
