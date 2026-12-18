// Electron 主程序：視窗、選單、檔案存取、列印、簽名與最近開啟檔案。
const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, shell, safeStorage } = require("electron");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { buildMenu } = require("./menu.cjs");
const fonts = require("./fonts.cjs");
const { checkForUpdate } = require("./update.cjs");
const ExcelJS = require("exceljs");
const { Document, Packer, Paragraph, TextRun } = require("docx");

const LOW_CONFIDENCE_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF59D" } };

/** 把表格擷取的格線資料寫成真正的 .xlsx：數字是真的數值（含千分位／百分比／貨幣格式），
 *  文字一律標成文字格式（避免 Excel 自動把帳號、統編等號碼轉成數值而遺失前導零），
 *  低信心的儲存格加上黃色底色提醒使用者確認。 */
async function writeTableXlsx(filePath, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("工作表1");
  for (const row of rows) {
    const excelRow = sheet.addRow(row.map((cell) => (cell.kind === "number" ? cell.value : cell.text)));
    row.forEach((cell, i) => {
      const excelCell = excelRow.getCell(i + 1);
      if (cell.kind === "number") {
        excelCell.numFmt = cell.format === "percent" ? "0.00%" : cell.format === "currency" ? "#,##0.00" : "#,##0.######";
      } else {
        excelCell.numFmt = "@";
      }
      if (cell.confidence === "low") excelCell.fill = LOW_CONFIDENCE_FILL;
    });
  }
  await workbook.xlsx.writeFile(filePath);
}

/** 把匯出文字行（含粗體／斜體）寫成真正的 .docx：每個 PDF 文字行對應一個段落，
 *  頁面之間插入分頁符；沒有文字層的頁面（掃描檔）寫入提醒文字，而不是略過不提示。 */
async function writeDocxExport(filePath, pages) {
  const children = [];
  pages.forEach((page, i) => {
    const pageBreakBefore = i > 0;
    if (!page.hasText) {
      children.push(new Paragraph({ pageBreakBefore, children: [new TextRun({ text: `（第 ${i + 1} 頁為掃描檔，沒有文字層，無法轉出文字，建議先做文字辨識（OCR）後再匯出）`, italics: true })] }));
      return;
    }
    if (page.lines.length === 0) {
      children.push(new Paragraph({ pageBreakBefore, children: [new TextRun({ text: `（第 ${i + 1} 頁沒有文字內容）`, italics: true })] }));
      return;
    }
    page.lines.forEach((line, j) => {
      children.push(new Paragraph({ pageBreakBefore: pageBreakBefore && j === 0, children: [new TextRun({ text: line.text, bold: line.bold, italics: line.italic })] }));
    });
  });
  const doc = new Document({ sections: [{ children }] });
  const buffer = await Packer.toBuffer(doc);
  await fsp.writeFile(filePath, buffer);
}

const APP_TITLE = "PDF 編輯器";
const DIST = path.join(__dirname, "..", "dist");
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".gz": "application/gzip",
  ".woff2": "font/woff2",
};

// 測試時可指定獨立的使用者資料夾
if (process.env.PDFEDITOR_USER_DATA) app.setPath("userData", process.env.PDFEDITOR_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

/** @type {BrowserWindow | null} */
let mainWindow = null;
let allowClose = false;
/** 程式啟動前（或視窗載入前）收到要開啟的檔案 */
let pendingFiles = pdfArgs(process.argv);

// 只允許一個執行個體；再次開啟檔案時交給現有視窗處理。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const files = pdfArgs(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (files.length) mainWindow.webContents.send("open-files", files);
    }
  });
}

function pdfArgs(argv) {
  return argv.slice(1).filter((arg) => !arg.startsWith("-") && /\.(pdf|png|jpe?g|gif|bmp|tiff?|webp)$/i.test(arg) && fs.existsSync(arg)).map((arg) => path.resolve(arg));
}

// MARK: - 錯誤紀錄（問題發生時留下線索，視窗異常結束時也能查原因）

const LOG_MAX_BYTES = 512 * 1024;
const logDir = () => path.join(app.getPath("userData"), "logs");

/** 把錯誤寫進使用者資料夾的 logs/error.log（超過 512 KB 就換成 error.log.old），寫入本身失敗時不再丟出新的錯誤。 */
function logError(kind, detail) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    const file = path.join(logDir(), "error.log");
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    } catch {
      // 檔案還不存在
    }
    const text = detail instanceof Error ? detail.stack || detail.message : typeof detail === "string" ? detail : JSON.stringify(detail);
    fs.appendFileSync(file, `[${new Date().toISOString()}] v${app.getVersion()} ${kind}: ${text}\n`);
  } catch {
    // 紀錄失敗不影響程式
  }
}

let lastProblemNotice = 0;
/** 主程序發生未預期的錯誤時，提醒使用者一次（10 秒內不重複），程式本身繼續執行。 */
function noticeProblem(detail) {
  const now = Date.now();
  if (now - lastProblemNotice < 10000 || !app.isReady()) return;
  lastProblemNotice = now;
  dialog
    .showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
      type: "error",
      noLink: true,
      title: APP_TITLE,
      message: "程式發生未預期的錯誤",
      detail: `${detail}\n\n程式會繼續執行；若有異常，請先儲存檔案後重新開啟。錯誤已記錄在：\n${path.join(logDir(), "error.log")}`,
      buttons: ["確定"],
    })
    .catch(() => {});
}

process.on("uncaughtException", (error) => {
  logError("主程序未捕捉的例外", error);
  noticeProblem(error?.message ?? String(error));
});
process.on("unhandledRejection", (reason) => {
  logError("主程序未處理的 Promise 錯誤", reason instanceof Error ? reason : String(reason));
});
app.on("child-process-gone", (_event, details) => logError("子程序結束", details));

/** 畫面（renderer）意外結束時：記錄原因，告知使用者並讓他選擇重新載入或結束，不會讓視窗無聲消失。 */
async function recoverFromRendererGone(details) {
  logError("畫面處理程序意外結束", details);
  if (details.reason === "clean-exit" || allowClose) return;
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const { response } = await dialog.showMessageBox(window, {
    type: "error",
    noLink: true,
    title: APP_TITLE,
    message: "畫面意外中止",
    detail: `PDF 編輯器的畫面意外中止（原因：${details.reason}），尚未儲存的修改可能無法保留。\n錯誤已記錄在：\n${path.join(logDir(), "error.log")}`,
    buttons: ["重新載入畫面", "結束程式"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0 && !window.isDestroyed()) {
    window.webContents.reload();
  } else {
    allowClose = true;
    app.quit();
  }
}

// MARK: - 設定檔（最近開啟、簽名）

const userDir = () => app.getPath("userData");
const recentFile = () => path.join(userDir(), "recent.json");
const signatureDir = () => path.join(userDir(), "signatures");
const stampDir = () => path.join(userDir(), "stamps");
const searchIndexDir = () => path.join(userDir(), "search-index");

// MARK: - 資料夾全文搜尋：遞迴列出 PDF、索引讀寫

const crypto = require("node:crypto");

/** 遞迴列出資料夾（含子資料夾）中所有 PDF 及其修改時間／大小，供索引判斷是否需要重新處理。
 *  某個子資料夾讀取失敗（例如已中斷連線的網路磁碟機）時略過該層並記錄下來，不會中斷整體掃描。 */
async function listPdfsRecursive(root) {
  const files = [];
  const errors = [];
  const errorDirs = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      errors.push(`${dir}：${error?.message ?? "無法讀取"}`);
      errorDirs.push(dir);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) {
        try {
          const stat = await fsp.stat(full);
          files.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch (error) {
          errors.push(`${full}：${error?.message ?? "無法讀取"}`);
        }
      }
    }
  }
  await walk(root);
  return { files, errors, errorDirs };
}

function indexFilePath(root) {
  const hash = crypto.createHash("sha1").update(root).digest("hex");
  return path.join(searchIndexDir(), `${hash}.json`);
}

async function readSearchIndex(root) {
  try {
    const stored = JSON.parse(await fsp.readFile(indexFilePath(root), "utf8"));
    return stored && stored.root === root ? stored : null;
  } catch {
    return null;
  }
}

async function writeSearchIndex(root, index) {
  await fsp.mkdir(searchIndexDir(), { recursive: true });
  const temp = `${indexFilePath(root)}.${process.pid}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(index));
  await fsp.rename(temp, indexFilePath(root));
}

async function clearSearchIndex(root) {
  if (root) {
    await fsp.rm(indexFilePath(root), { force: true });
    return;
  }
  await fsp.rm(searchIndexDir(), { recursive: true, force: true });
}

// 簽名與印章圖片的加密存放：若系統支援 safeStorage 就加密寫入 .enc，否則回退為明碼 .png（舊版資料一律相容讀取）。
async function listStoredImages(dir) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names.sort()) {
    const full = path.join(dir, name);
    if (name.endsWith(".png")) {
      items.push({ id: name, data: new Uint8Array(await fsp.readFile(full)) });
    } else if (name.endsWith(".enc") && safeStorage.isEncryptionAvailable()) {
      try {
        const base64 = safeStorage.decryptString(await fsp.readFile(full));
        items.push({ id: name, data: new Uint8Array(Buffer.from(base64, "base64")) });
      } catch {
        // 無法解密（例如換了使用者或電腦）就略過，不讓整個清單失敗
      }
    }
  }
  return items;
}

async function addStoredImage(dir, prefix, data) {
  await fsp.mkdir(dir, { recursive: true });
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(Buffer.from(data).toString("base64"));
    await fsp.writeFile(path.join(dir, `${prefix}-${Date.now()}.enc`), encrypted);
  } else {
    await fsp.writeFile(path.join(dir, `${prefix}-${Date.now()}.png`), Buffer.from(data));
  }
}

async function removeStoredImage(dir, id) {
  await fsp.rm(path.join(dir, path.basename(id)), { force: true });
}

function readRecent() {
  try {
    return JSON.parse(fs.readFileSync(recentFile(), "utf8")).filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

function writeRecent(list) {
  fs.mkdirSync(userDir(), { recursive: true });
  fs.writeFileSync(recentFile(), JSON.stringify(list.slice(0, 10)));
  refreshMenu();
}

function addRecent(filePath) {
  writeRecent([filePath, ...readRecent().filter((p) => p !== filePath)]);
  app.addRecentDocument(filePath);
}

function refreshMenu() {
  Menu.setApplicationMenu(buildMenu({ send: sendCommand, recent: readRecent(), openRecent: (p) => mainWindow?.webContents.send("open-files", [p]) }));
}

function sendCommand(command) {
  mainWindow?.webContents.send("menu", command);
}

// MARK: - 視窗

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    title: APP_TITLE,
    backgroundColor: "#f3f3f3",
    show: false,
    icon: path.join(__dirname, "..", "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("close", (event) => {
    if (allowClose) return;
    event.preventDefault();
    mainWindow?.webContents.send("close-request");
  });
  mainWindow.on("closed", () => {
    logError("視窗已關閉", allowClose ? "使用者確認關閉" : "非使用者確認的關閉（請留意前面的錯誤紀錄）");
    mainWindow = null;
  });
  // 畫面當掉、無回應或載入失敗時留下紀錄；畫面意外結束時讓使用者選擇重新載入，而不是讓視窗無聲消失。
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    recoverFromRendererGone(details).catch((error) => logError("處理畫面中止時發生錯誤", error));
  });
  mainWindow.on("unresponsive", () => logError("視窗沒有回應", "畫面程序超過數秒沒有回應"));
  mainWindow.on("responsive", () => logError("視窗恢復回應", ""));
  mainWindow.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) logError("畫面載入失敗", `${code} ${description} ${url}`);
  });

  // 外部連結以系統瀏覽器開啟，避免在 App 內導覽
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("app://") && !(DEV_URL && url.startsWith(DEV_URL))) {
      event.preventDefault();
      openExternalSafe(url);
    }
  });

  if (DEV_URL) mainWindow.loadURL(DEV_URL);
  else mainWindow.loadURL("app://bundle/index.html");
}

function openExternalSafe(url) {
  if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
}

async function serveApp(request) {
  const url = new URL(request.url);
  const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
  const file = path.normalize(path.join(DIST, relative));
  if (!file.startsWith(DIST)) return new Response("Forbidden", { status: 403 });
  try {
    const data = await fsp.readFile(file);
    return new Response(data, { headers: { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream" } });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}

// MARK: - IPC

async function readDocument(filePath) {
  const data = await fsp.readFile(filePath);
  return { path: filePath, name: path.basename(filePath), data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "bmp", "tif", "tiff", "webp"];

function registerIpc() {
  ipcMain.handle("dialog:open", async (_e, { kind, multiple, title }) => {
    const filters = kind === "images"
      ? [{ name: "圖片", extensions: IMAGE_EXTENSIONS }]
      : kind === "certificate"
        ? [{ name: "憑證檔", extensions: ["pfx", "p12"] }]
        : [{ name: "PDF 文件", extensions: ["pdf"] }];
    const result = await dialog.showOpenDialog(mainWindow, {
      title: title ?? (kind === "images" ? "選擇圖片" : kind === "certificate" ? "選擇憑證檔（.pfx／.p12）" : "開啟 PDF"),
      filters,
      properties: ["openFile", ...(multiple ? ["multiSelections"] : [])],
    });
    if (result.canceled) return [];
    return Promise.all(result.filePaths.map(readDocument));
  });

  ipcMain.handle("file:read", (_e, filePath) => readDocument(filePath));

  ipcMain.handle("dialog:save", async (_e, { title, defaultName, kind }) => {
    const filters = kind === "text"
      ? [{ name: "文字檔", extensions: ["txt"] }]
      : kind === "docx"
        ? [{ name: "Word 文件", extensions: ["docx"] }]
        : [{ name: "PDF 文件", extensions: ["pdf"] }];
    const result = await dialog.showSaveDialog(mainWindow, { title, defaultPath: defaultName, filters });
    return result.canceled ? null : result.filePath;
  });

  ipcMain.handle("dialog:folder", async (_e, title) => {
    const result = await dialog.showOpenDialog(mainWindow, { title, properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0];
  });

  // 批次處理：列出資料夾中的 PDF（僅該層），以及建立輸出用的子資料夾
  ipcMain.handle("folder:list-pdfs", async (_e, folder) => {
    const names = (await fsp.readdir(folder)).filter((n) => n.toLowerCase().endsWith(".pdf"));
    return names.sort((a, b) => a.localeCompare(b, "zh-Hant", { numeric: true })).map((n) => path.join(folder, n));
  });

  // 資料夾全文搜尋：遞迴列出 PDF、索引讀寫（唯讀原始檔案，索引存放於使用者資料夾）
  ipcMain.handle("folder:list-pdfs-recursive", (_e, folder) => listPdfsRecursive(folder));
  ipcMain.handle("search:index-get", (_e, root) => readSearchIndex(root));
  ipcMain.handle("search:index-put", (_e, root, index) => writeSearchIndex(root, index));
  ipcMain.handle("search:index-clear", (_e, root) => clearSearchIndex(root));

  ipcMain.handle("folder:ensure", async (_e, parent, name) => {
    const dir = path.join(parent, name);
    await fsp.mkdir(dir, { recursive: true });
    return dir;
  });

  // 先寫入暫存檔再取代，避免寫到一半失敗時損毀原檔
  ipcMain.handle("file:write", async (_e, filePath, data) => {
    const temp = `${filePath}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(temp, data);
      await fsp.rename(temp, filePath);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      if (error && (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES")) {
        throw new Error("無法寫入檔案：檔案可能正被其他程式開啟，或沒有寫入權限。請關閉其他程式或另存到其他位置。");
      }
      throw error;
    }
    if (filePath.toLowerCase().endsWith(".pdf")) addRecent(filePath);
  });

  ipcMain.handle("file:write-many", async (_e, folder, files) => {
    const written = [];
    for (const file of files) {
      const target = path.join(folder, path.basename(file.name));
      await fsp.writeFile(target, file.data);
      written.push(target);
    }
    return written;
  });

  ipcMain.handle("table:write-xlsx", async (_e, folder, name, rows) => {
    const target = path.join(folder, path.basename(name));
    await writeTableXlsx(target, rows);
    return target;
  });

  ipcMain.handle("doc:write-docx", async (_e, filePath, pages) => {
    await writeDocxExport(filePath, pages);
  });

  // 用 Electron 的 net.fetch（Chromium 網路堆疊）連線：會使用 Windows 系統憑證庫與系統代理設定，
  // 公司網路自行安裝的根憑證因此也認得；不使用 Node 內建的 fetch。
  ipcMain.handle("update:check", () => checkForUpdate(app.getVersion(), (url, init) => net.fetch(url, init)));

  // 畫面回報的錯誤（未處理的例外、畫面元件錯誤）寫進同一份錯誤紀錄；並可開啟紀錄資料夾。
  ipcMain.handle("log:error", (_e, kind, detail) => logError(`畫面：${String(kind).slice(0, 100)}`, String(detail).slice(0, 5000)));
  ipcMain.handle("log:open-folder", async () => {
    fs.mkdirSync(logDir(), { recursive: true });
    await shell.openPath(logDir());
  });

  ipcMain.handle("shell:show", (_e, filePath) => shell.showItemInFolder(filePath));
  ipcMain.handle("shell:open-external", (_e, url) => openExternalSafe(url));

  ipcMain.handle("message", async (_e, options) => {
    const result = await dialog.showMessageBox(mainWindow, { noLink: true, title: APP_TITLE, ...options });
    return result.response;
  });

  ipcMain.handle("recent:get", () => readRecent());
  ipcMain.handle("recent:add", (_e, filePath) => addRecent(filePath));
  ipcMain.handle("recent:clear", () => writeRecent([]));

  ipcMain.handle("signatures:list", () => listStoredImages(signatureDir()));
  ipcMain.handle("signatures:add", (_e, data) => addStoredImage(signatureDir(), "signature", data));
  ipcMain.handle("signatures:remove", (_e, id) => removeStoredImage(signatureDir(), id));

  ipcMain.handle("stamps:list", () => listStoredImages(stampDir()));
  ipcMain.handle("stamps:add", (_e, data) => addStoredImage(stampDir(), "stamp", data));
  ipcMain.handle("stamps:remove", (_e, id) => removeStoredImage(stampDir(), id));

  ipcMain.handle("window:set-title", (_e, title) => mainWindow?.setTitle(title ? `${title} - ${APP_TITLE}` : APP_TITLE));
  ipcMain.handle("window:initial-files", () => {
    const files = pendingFiles;
    pendingFiles = [];
    return files;
  });
  ipcMain.handle("window:confirm-close", () => {
    allowClose = true;
    mainWindow?.close();
  });

  ipcMain.handle("print", (_e, pages, title) => printPages(pages, title));
  ipcMain.handle("fonts:resolve", (_e, request) => fonts.resolveFont(request));
  ipcMain.handle("fonts:list", () => fonts.listFamilies());
}

/** 轉成安全的 HTML 文字內容（避免破壞標籤或被當成程式碼執行）。 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** 以隱藏視窗載入每頁的圖片後呼叫系統列印對話框。
 * 網頁標題設為文件名稱：系統的「另存為 PDF」會以標題當作建議檔名，
 * 沒有標題時會改用這個暫存檔案本身的檔名（pdfeditor-print-*.html），導致存出來的檔名很奇怪。 */
async function printPages(pages, title) {
  const docTitle = escapeHtml(title || "PDF 文件");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${docTitle}</title><style>
    @page { margin: 0; }
    html, body { margin: 0; padding: 0; }
    .page { page-break-after: always; break-after: page; width: 100%; height: 100vh; display: flex; align-items: center; justify-content: center; }
    .page:last-child { page-break-after: auto; break-after: auto; }
    img { max-width: 100%; max-height: 100vh; }
  </style></head><body>${pages
    .map((p) => `<div class="page"><img src="data:image/png;base64,${Buffer.from(p.data).toString("base64")}"></div>`)
    .join("")}</body></html>`;
  const file = path.join(app.getPath("temp"), `pdfeditor-print-${Date.now()}.html`);
  await fsp.writeFile(file, html);
  const printWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await printWindow.loadFile(file);
    const landscape = pages.length > 0 && pages[0].width > pages[0].height;
    await new Promise((resolve, reject) => {
      printWindow.webContents.print({ silent: false, printBackground: true, landscape }, (success, reason) => {
        if (success || reason === "cancelled") resolve();
        else reject(new Error(reason));
      });
    });
  } finally {
    printWindow.destroy();
    fsp.rm(file, { force: true }).catch(() => {});
  }
}

app.whenReady().then(() => {
  protocol.handle("app", serveApp);
  registerIpc();
  refreshMenu();
  createWindow();
  fonts.warmUp();
});

app.on("window-all-closed", () => app.quit());
