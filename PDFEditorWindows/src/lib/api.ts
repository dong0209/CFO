import type { FontRequest } from "../engine/fonts";
import type { FolderIndex } from "../engine/folderSearch";
import type { DocxPageData, TableCellValue } from "../engine/types";

export interface LoadedFile {
  path: string;
  name: string;
  data: Uint8Array;
}

/** 檢查更新的結果：只比對版號，絕不自動下載或安裝，有新版時僅提供發行頁網址供使用者自行前往下載。 */
export interface UpdateCheckResult {
  hasUpdate: boolean;
  latestVersion: string | null;
  url: string | null;
  /** 設定時表示檢查失敗（例如沒有網路連線），不代表已確認是最新版本 */
  error: string | null;
  /** 失敗的類型：certificate＝憑證不被信任（例如公司防火牆攔截加密連線）、timeout＝逾時、network＝一般網路問題 */
  errorKind?: "certificate" | "timeout" | "network" | "server" | "parse";
  /** 檢查失敗時，請使用者自行用瀏覽器前往查看有沒有新版本的網址 */
  manualUrl?: string;
}

export interface ResolvedFont {
  data: Uint8Array;
  /** 字型集合（.ttc）中的第幾個字型 */
  index: number;
  name: string;
  source: "system" | "download";
  /** true：與原字型相同；false：相近的替代字型 */
  exact: boolean;
}

export interface MessageOptions {
  type?: "none" | "info" | "error" | "question" | "warning";
  message: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
}

export interface DesktopApi {
  openFiles(kind: "pdf" | "images" | "certificate", multiple: boolean, title?: string): Promise<LoadedFile[]>;
  readFile(path: string): Promise<LoadedFile>;
  saveDialog(title: string, defaultName: string, kind?: "pdf" | "text" | "docx"): Promise<string | null>;
  chooseFolder(title: string): Promise<string | null>;
  /** 列出資料夾中（僅該層）的 PDF 檔案完整路徑 */
  listPdfs(folder: string): Promise<string[]>;
  /** 遞迴列出資料夾（含子資料夾）中所有 PDF 及其修改時間／大小；某個子資料夾讀取失敗（例如網路磁碟機中斷）時會略過並列在 errors 中，不中斷整體掃描 */
  listPdfsRecursive(folder: string): Promise<{ files: Array<{ path: string; mtimeMs: number; size: number }>; errors: string[]; errorDirs: string[] }>;
  /** 資料夾全文搜尋索引：存放於使用者資料夾，不會修改來源 PDF */
  searchIndex: {
    get(root: string): Promise<FolderIndex | null>;
    put(root: string, index: FolderIndex): Promise<void>;
    /** root 為 null 時清除所有資料夾的索引 */
    clear(root: string | null): Promise<void>;
  };
  /** 在 parent 下建立子資料夾並回傳其路徑 */
  ensureFolder(parent: string, name: string): Promise<string>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  writeFiles(folder: string, files: Array<{ name: string; data: Uint8Array }>): Promise<string[]>;
  writeTableXlsx(folder: string, name: string, rows: TableCellValue[][]): Promise<string>;
  writeDocx(filePath: string, pages: DocxPageData[]): Promise<void>;
  checkForUpdate(): Promise<UpdateCheckResult>;
  /** 把畫面發生的錯誤寫進錯誤紀錄檔 */
  logError(kind: string, detail: string): Promise<void>;
  /** 開啟錯誤紀錄所在的資料夾 */
  openLogFolder(): Promise<void>;
  showInFolder(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  message(options: MessageOptions): Promise<number>;
  recent: { get(): Promise<string[]>; add(path: string): Promise<void>; clear(): Promise<void> };
  signatures: {
    list(): Promise<Array<{ id: string; data: Uint8Array }>>;
    add(data: Uint8Array): Promise<void>;
    remove(id: string): Promise<void>;
  };
  stamps: {
    list(): Promise<Array<{ id: string; data: Uint8Array }>>;
    add(data: Uint8Array): Promise<void>;
    remove(id: string): Promise<void>;
  };
  setTitle(title: string): Promise<void>;
  initialFiles(): Promise<string[]>;
  confirmClose(): Promise<void>;
  print(pages: Array<{ data: Uint8Array; width: number; height: number }>, title: string): Promise<void>;
  resolveFont(request: FontRequest): Promise<ResolvedFont | null>;
  /** 電腦上已安裝的字族 */
  listFonts(): Promise<Array<{ family: string; label: string }>>;
  pathForFile(file: File): string;
  onMenu(callback: (command: string) => void): () => void;
  onOpenFiles(callback: (paths: string[]) => void): () => void;
  onCloseRequest(callback: () => void): () => void;
}

declare global {
  interface Window {
    api: DesktopApi;
  }
}

export const api = (): DesktopApi => window.api;
