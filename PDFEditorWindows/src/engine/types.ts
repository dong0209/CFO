/** MuPDF 頁面座標：原點在左上角、y 向下，單位為點（1/72 英吋），已套用頁面旋轉。 */
export type Point = [number, number];
export type Rect = [number, number, number, number];
export type Quad = [number, number, number, number, number, number, number, number];
export type RGB = [number, number, number];
export type Matrix = [number, number, number, number, number, number];

export interface PageInfo {
  width: number;
  height: number;
  rotation: number;
}

export interface OutlineNode {
  title: string;
  page: number | null;
  uri: string | null;
  children: OutlineNode[];
}

export interface DocInfo {
  pageCount: number;
  pages: PageInfo[];
  outline: OutlineNode[];
  canUndo: boolean;
  canRedo: boolean;
  isEncrypted: boolean;
  title: string;
}

export interface OpenResult {
  id: number;
  needsPassword: boolean;
}

export interface RenderResult {
  width: number;
  height: number;
  /** RGBA 像素 */
  pixels: Uint8ClampedArray;
}

export type AnnotKind =
  | "Text" | "FreeText" | "Highlight" | "Underline" | "StrikeOut" | "Squiggly"
  | "Ink" | "Square" | "Circle" | "Line" | "Polygon" | "PolyLine"
  | "Stamp" | "Redact" | "Caret" | "FileAttachment" | "Sound" | "Popup" | string;

export interface AnnotInfo {
  id: number;
  page: number;
  type: AnnotKind;
  rect: Rect;
  contents: string;
  color: number[];
  /** 本程式建立的註解子類別（白底遮蓋、簽名、圖片） */
  role: string;
  lineEnd?: string;
  /** 文字方塊的字型設定 */
  textStyle?: TextBoxStyle;
}

export interface TextBoxStyle {
  fontSize: number;
  color: RGB;
  /** 使用者選的字族（顯示用；字型檔另外提供） */
  family?: string;
  bold: boolean;
  italic: boolean;
}

export type WidgetKind = "text" | "checkbox" | "radio" | "combobox" | "listbox" | "button" | "signature" | "unknown";

export interface WidgetInfo {
  id: number;
  page: number;
  kind: WidgetKind;
  name: string;
  rect: Rect;
  value: string;
  options: string[];
  multiline: boolean;
  readOnly: boolean;
  checked: boolean;
}

export interface LinkInfo {
  rect: Rect;
  uri: string;
  page: number | null;
}

export interface SearchHit {
  page: number;
  quads: Quad[];
  context: string;
}

export interface TextSelection {
  quads: Quad[];
  text: string;
}

export type ShapeKind = "square" | "circle" | "line" | "arrow" | "whiteout" | "redact";
export type MarkupKind = "Highlight" | "Underline" | "StrikeOut";

export type StampPosition = "topLeft" | "topCenter" | "topRight" | "bottomLeft" | "bottomCenter" | "bottomRight";

export interface WatermarkOptions {
  text: string;
  fontSize: number;
  color: RGB;
  opacity: number;
  angle: number;
}

export interface PageNumberOptions {
  template: string;
  startAt: number;
  position: StampPosition;
  fontSize: number;
  color: RGB;
  margin: number;
  /** 供樣板中的 `{filename}` 使用；留空則該符號替換為空字串。 */
  filename?: string;
  /** 供樣板中的 `{total}` 使用；留空則以「這份文件的頁數＋起始頁碼-1」計算。用於跨檔案連續編號時填入所有檔案的總頁數。 */
  totalOverride?: number;
}

export interface MergeBookItem {
  data: Uint8Array;
  /** 已驗證過的開啟密碼；不需要密碼則為 null。 */
  password: string | null;
  /** 這份文件在合併後的書籤標題，預設取自檔名，可重新命名。 */
  title: string;
}

export interface MergeBookOptions {
  /** 加入一頁封面（置中顯示標題文字）。 */
  cover: boolean;
  coverTitle: string;
  /** 在每個檔案的內容前加入一頁分隔頁（顯示該檔案的標題）。 */
  dividers: boolean;
  /** 自動產生目錄頁（檔名＋頁碼，可點擊跳轉）；頁碼與頁底頁碼一致，項目過多、一頁放不下時會自動增加目錄頁數。 */
  toc: boolean;
  /** 為除封面以外的所有頁面加上連續頁碼（置中於頁面下方）。 */
  pageNumbers: boolean;
}

export interface TableWord {
  text: string;
  rect: Rect;
  /** 落在低信心 OCR 範圍內；表格擷取時這個字所在的儲存格一律標記低信心，不自動猜測內容。 */
  lowConfidence?: boolean;
}

/** 頁面上的一「行」文字（以 MuPDF 自己偵測的文字行為準），表格擷取時當作表格的一列。 */
export interface TableLine {
  rect: Rect;
  words: TableWord[];
}

export type TableCellFormat = "plain" | "percent" | "currency";

export interface TableCellValue {
  /** 顯示與編輯用的原始文字；匯出時一律以這個文字為準（數值儲存格另外附上換算後的 value）。 */
  text: string;
  kind: "text" | "number";
  value: number | null;
  format: TableCellFormat;
  /** low：像數字但無法明確判讀（例如混有無法辨識的字元），維持為文字並提醒使用者確認，絕不自動猜測。 */
  confidence: "high" | "low";
}

export interface OcrLine {
  text: string;
  /** 頁面座標 */
  bbox: Rect;
  /** Tesseract 辨識信心值（0–100）；留空視為高信心。供表格擷取等後續功能判斷是否該提醒人工確認。 */
  confidence?: number;
}

export interface SaveOptions {
  /** 開啟密碼；空字串或未設定代表不加密 */
  userPassword?: string;
  ownerPassword?: string;
  /** 額外壓縮（清理未使用物件、壓縮串流、字型、圖片） */
  compress?: boolean;
}

/** 壓縮強度：低（畫質優先）、中（平衡）、高（檔案最小） */
export type CompressLevel = "low" | "medium" | "high";

/** 文件中繼資料 */
export interface DocMetadata {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  creator: string;
  producer: string;
}

// MARK: - 依規則批次塗黑

export type RedactionPresetId = "idNumber" | "businessId" | "bankAccount" | "phone" | "email" | "amount";
export type RedactionRuleKind = "preset" | "keyword" | "regex";

export interface RedactionRuleDef {
  id: string;
  kind: RedactionRuleKind;
  label: string;
  presetId?: RedactionPresetId;
  keyword?: string;
  pattern?: string;
}

export type RedactionMatchSource = "text" | "annotation" | "widget" | "bookmark" | "metadata" | "image" | "xmp";

export interface RedactionMatch {
  id: string;
  ruleId: string;
  ruleLabel: string;
  source: RedactionMatchSource;
  /** 頁碼（0 起算）；書籤／中繼資料命中沒有對應頁面時為 null */
  page: number | null;
  /** 命中的原始文字 */
  text: string;
  /** 前後文或來源說明 */
  context: string;
  /** 頁面座標外框，供預覽；書籤／中繼資料命中沒有外框時為 null */
  rect: Rect | null;
  /** 註解或表單欄位的識別碼 */
  refId: number | null;
  /** 書籤在大綱中的路徑 */
  bookmarkPath: number[] | null;
  metadataField: keyof DocMetadata | null;
}

export interface RedactionScanResult {
  matches: RedactionMatch[];
  /** 沒有文字層（可能是掃描頁，尚未檢查）的頁面 */
  scannedPages: number[];
  /** 頁面文件總頁數，供畫面判斷「全部頁面都是掃描檔」或只是部分頁面 */
  pageCount: number;
  /** 有文字層、已掃描過，但頁面上還有圖片（圖片內的文字沒有被檢查）的頁面 */
  imagePages: number[];
}

/** 從頁面擷取出的圖片 */
export interface ExtractedImage {
  page: number;
  index: number;
  format: "png" | "jpeg";
  data: Uint8Array;
  width: number;
  height: number;
}

export type ImageFormat = "png" | "jpeg";

/** 可直接編輯的文字行 */
export interface TextLine {
  index: number;
  text: string;
  /** 頁面座標（y 向下） */
  bbox: Rect;
  /** 基線起點（頁面座標） */
  origin: Point;
  /** PDF 使用者座標（y 向上，未旋轉；與 macOS PDFKit 相同） */
  userBBox: Rect;
  userOrigin: Point;
  fontName: string;
  size: number;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
  color: RGB;
  /** 原字型是否內嵌在 PDF 中 */
  embeddedFont: boolean;
  /** 原文是否可正確辨識；false 時通常是 PDF 缺少字元對照表，應重新輸入整行 */
  textReliable: boolean;
  /** OCR 辨識出的隱形文字（看得見的字形在掃描影像中） */
  ocr: boolean;
  /** 文字方向（逆時針角度：0、90、180、270；旋轉過的頁面不是 0） */
  angle: number;
}

/** 匯出為 Word：單一頁面的文字行（供主程序用 docx 套件組成段落），每一行對應輸出檔中的一個段落 */
export interface DocxPageData {
  /** false 表示沒有文字層（掃描檔），lines 一律為空陣列，由呼叫端標示提醒文字 */
  hasText: boolean;
  lines: Array<{ text: string; bold: boolean; italic: boolean }>;
}

// MARK: - 影像編輯模式

export interface FontData {
  data: Uint8Array;
  /** 字型集合（.ttc）中的第幾個字型 */
  index?: number;
}

/** 影像編輯模式的物件（頁面座標，y 向下，原點在頁面左上角；rotation 為順時針角度，以外框中心旋轉）。 */
export interface ImageEditText {
  type: "text";
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  text: string;
  size: number;
  color: RGB;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
  opacity: number;
  /** 顯示用的字族名稱 */
  family?: string;
  /** 寫入時使用的字型檔（由主程式依字族找到後填入） */
  font?: FontData | null;
  fallbackFont?: FontData | null;
}

export interface ImageEditShape {
  type: "rect" | "ellipse";
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  stroke: RGB | null;
  fill: RGB | null;
  strokeWidth: number;
  opacity: number;
}

export interface ImageEditLine {
  type: "line" | "arrow";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: RGB;
  strokeWidth: number;
  opacity: number;
}

export interface ImageEditImage {
  type: "image";
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  /** PNG 或 JPEG */
  data: Uint8Array;
  opacity: number;
}

export type ImageEditObject = ImageEditText | ImageEditShape | ImageEditLine | ImageEditImage;

export interface ImageEditResult {
  /** 編輯後的頁面大小（點）；裁切或旋轉後會改變 */
  width: number;
  height: number;
  /** 修改過的整頁影像（PNG 或 JPEG）；沒有修改像素時為 null，保留原本的頁面內容 */
  background: Uint8Array | null;
  objects: ImageEditObject[];
}

export interface EditorPageImage {
  /** 整頁影像（PNG，不含註解） */
  png: Uint8Array;
  /** 頁面大小（點） */
  width: number;
  height: number;
  dpi: number;
}

/** 差異比對：單一字元在頁面上的位置（含空白字元，供比對時忽略換行重排用）。 */
export interface DiffChar {
  ch: string;
  rect: Rect;
  /** 這個字元在該頁的第幾行（0 起算），供辨認每頁重複出現的頁首／頁尾／頁碼用。 */
  line: number;
}

export type DiffSpanKind = "equal" | "insert" | "delete" | "replace";

/** 差異比對結果中的一段：insert／delete 只出現在其中一側，replace（變更）兩側都有內容。 */
export interface DiffSpan {
  kind: DiffSpanKind;
  /** 左側（舊版）字元索引範圍 [start, end)，不比對時為 [0, 0] */
  leftStart: number;
  leftEnd: number;
  /** 右側（新版）字元索引範圍 [start, end) */
  rightStart: number;
  rightEnd: number;
}

/** 建立表單欄位：text／date 都是純文字欄位（date 只是給使用者的標示，不做格式驗證）。 */
export type FormFieldKind = "text" | "checkbox" | "radio" | "dropdown" | "date";

export interface FormFieldSpec {
  kind: FormFieldKind;
  /** 欄位名稱；radio 為整組（選項按鈕群組）共用的名稱 */
  name: string;
  rect: Rect;
  required?: boolean;
  fontSize?: number;
  /** text／date 為初始文字；checkbox 為 "Yes" 表示預設勾選；dropdown 為預設選取的選項；radio 為這個群組目前要預選的值（需與某個按鈕的 radioValue 相同） */
  defaultValue?: string;
  /** dropdown 的選項清單 */
  options?: string[];
  /** text 專用：是否允許輸入多行文字（PDF 的 Multiline 旗標）；未指定視為單行 */
  multiline?: boolean;
  /** radio 專用：這一個按鈕自己的值（同一組內每個按鈕不同） */
  radioValue?: string;
  /** Tab 鍵移動焦點的順序，數字越小越先；未指定時依建立順序排在最後 */
  tabOrder?: number;
}

/**
 * 數位簽章驗證結果：簽署者、簽署時間、文件是否在簽署後被修改，分開顯示，不混在一起說成一句「通過」。
 * 憑證是否受信任、是否遭撤銷，本程式沒有內建信任清單或連線查詢撤銷清單的能力，一律回報 "unchecked"
 * （未檢查），不會假裝做過實際上沒做的檢查。
 */
export interface SignatureCheckResult {
  /** 這個簽章對應的表單欄位名稱 */
  fieldName: string;
  /** 簽章所在頁碼（0 起算）；找不到對應頁面時為 null */
  pageIndex: number | null;
  /** 簽署者（憑證的 commonName），解析失敗時為 null */
  signerCommonName: string | null;
  /** 憑證的簽發者（commonName），解析失敗時為 null */
  issuerCommonName: string | null;
  /** 簽署時間：來自簽章字典的 /M 欄位，由簽署當下的應用程式填入，未經密碼學驗證 */
  signingTime: Date | null;
  /** 憑證是否為自簽憑證 */
  selfSigned: boolean;
  certificateNotBefore: Date | null;
  certificateNotAfter: Date | null;
  /** 用目前文件位元組重新計算後，是否與簽章當時一致；false 代表文件在簽署後被修改過 */
  modifiedSinceSigning: boolean;
  trust: "unchecked";
  revocation: "unchecked";
  /** 簽章結構本身無法解析時的錯誤說明（例如檔案損壞）；null 代表結構正常 */
  error: string | null;
}
