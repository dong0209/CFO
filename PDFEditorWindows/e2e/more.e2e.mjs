// 端對端測試（第二部分）：頁面管理、合併／擷取、加密檔開啟、書籤、匯出、復原與影像編輯的裁切與旋轉。
// 用法：npm run build && xvfb-run -a node e2e/more.e2e.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as mupdf from "mupdf";
import forge from "node-forge";
import JSZip from "jszip";
import { _electron as electron } from "playwright-core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shots = join(root, "e2e", "screenshots");
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "pdfeditor-e2e2-"));
const electronPath = (await import("electron")).default;

function makeDoc(path, label, pages, options = "") {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  for (let i = 1; i <= pages; i++) {
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 28 Tf 72 740 Td (${label} ${i}) Tj ET BT /F1 14 Tf 72 700 Td (Body text for ${label} page ${i}.) Tj ET`));
  }
  writeFileSync(path, doc.saveToBuffer(options).asUint8Array());
}

function pdfTexts(path, password) {
  const doc = mupdf.Document.openDocument(readFileSync(path), "application/pdf");
  if (password) assert.ok(doc.authenticatePassword(password));
  return Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText("").asText().trim());
}

const alpha = join(work, "Alpha.pdf");
const beta = join(work, "Beta.pdf");
const locked = join(work, "Locked.pdf");
const picture = join(work, "picture.png");
makeDoc(alpha, "Alpha", 3);
makeDoc(beta, "Beta", 2);
makeDoc(locked, "Locked", 1, "encrypt=aes-256,user-password=secret,owner-password=secret");
{
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 120, 60], false);
  pixmap.clear(60);
  writeFileSync(picture, pixmap.asPNG());
}

const app = await electron.launch({
  executablePath: electronPath,
  args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), root, alpha],
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", PDFEDITOR_USER_DATA: join(work, "userdata") },
});
const page = await app.firstWindow();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.setViewportSize({ width: 1360, height: 900 }).catch(() => {});

const menu = (command) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send("menu", c), command);
const openFiles = (paths) => app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send("open-files", p), paths);
const mockSave = (path) => app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, path);
const mockOpen = (paths) => app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: p }); }, paths);
const mockMessage = (response) => app.evaluate(({ dialog }, r) => { dialog.showMessageBox = async () => ({ response: r, checkboxChecked: false }); }, response);
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
const step = (name) => console.log(`▸ ${name}`);
const activeName = () => page.locator(".tab.active .tab-name").textContent();
const waitTabName = (name) => page.waitForFunction((n) => document.querySelector(".tab.active .tab-name")?.textContent === n, name, { timeout: 15000 });
const pageCountText = () => page.locator(".statusbar, .status-bar").first().textContent();

async function drag(from, to, steps = 8) {
  await page.mouse.move(...from);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) await page.mouse.move(from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps);
  await page.mouse.up();
}

async function pageBox(n = 0) {
  const box = await page.locator(".page-slot").nth(n).locator(".page-overlay").boundingBox();
  assert.ok(box, `第 ${n + 1} 頁應可見`);
  return { at: (x, y) => [box.x + (x * box.width) / 595, box.y + (y * box.width) / 595] };
}

async function saveAs(path) {
  await mockSave(path);
  await menu("save-as");
  await waitTabName(path.split(/[\\/]/).pop());
  await page.waitForTimeout(300);
}

try {
  await waitTabName("Alpha.pdf");
  await page.waitForSelector(".page-canvas", { timeout: 30000 });

  step("縮圖右鍵選單：複製頁面");
  await page.locator(".thumb").nth(0).click({ button: "right" });
  await page.locator(".context-menu button", { hasText: "複製頁面" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".thumb").length === 4);

  step("縮圖拖曳排序：把第 3 頁（Alpha 2）拖到最前面");
  {
    await page.locator(".thumb").nth(0).scrollIntoViewIfNeeded();
    const first = await page.locator(".thumb").nth(0).boundingBox();
    await page.locator(".thumb").nth(2).dragTo(page.locator(".thumb").nth(0), { targetPosition: { x: first.width / 2, y: 5 } });
    await page.waitForTimeout(800);
  }
  const reordered = join(work, "Alpha 排序.pdf");
  await saveAs(reordered);
  {
    const texts = pdfTexts(reordered);
    assert.equal(texts.length, 4);
    assert.deepEqual(texts.map((t) => t.split("\n")[0]), ["Alpha 2", "Alpha 1", "Alpha 1", "Alpha 3"]);
  }

  step("存檔後仍可復原");
  await menu("undo");
  await page.waitForTimeout(500);
  await page.waitForFunction(() => document.querySelector(".tab.active")?.textContent?.includes("●"), null, { timeout: 5000 }).catch(() => {});
  const undone = join(work, "Alpha 復原.pdf");
  await saveAs(undone);
  {
    const texts = pdfTexts(undone);
    assert.equal(texts.length, 4, "復原排序後仍是 4 頁");
    assert.ok(texts[0].includes("Alpha 1"), `復原後第一頁應回到 Alpha 1：${texts[0].split("\n")[0]}`);
  }

  step("書籤：新增、重新命名、刪除");
  await page.locator(".sidebar-tabs button", { hasText: "書籤" }).click();
  await menu("add-bookmark");
  await page.locator(".dialog input").fill("第一章");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".outline-row", { timeout: 5000 });
  await page.locator(".outline-row").first().click({ button: "right" });
  await page.locator(".context-menu button", { hasText: "重新命名" }).click();
  await page.locator(".dialog input").fill("序章");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".outline-row")?.textContent?.includes("序章"));
  await page.locator(".outline-row").first().click({ button: "right" });
  await page.locator(".context-menu button", { hasText: "刪除" }).click();
  await page.waitForFunction(() => !document.querySelector(".outline-row"));

  step("匯出文字");
  const textOut = join(work, "Alpha.txt");
  await mockSave(textOut);
  await menu("export-text");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已匯出文字"), null, { timeout: 10000 });
  assert.ok(readFileSync(textOut, "utf8").includes("Body text for Alpha page 2"), "匯出的文字應包含內容");

  step("匯出為 Word（第 10 項）：產生真正的 .docx，內容與粗體標題皆正確");
  const docxOut = join(work, "Alpha.docx");
  await mockSave(docxOut);
  await menu("export-word");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已匯出 Word 文件"), null, { timeout: 10000 });
  assert.ok(existsSync(docxOut), "應產生 .docx 檔案");
  {
    const zip = await JSZip.loadAsync(readFileSync(docxOut));
    const xml = await zip.file("word/document.xml").async("string");
    assert.ok(xml.includes("Alpha 2"), "Word 內容應包含頁面標題文字");
    assert.ok(xml.includes("Body text for Alpha page 1"), "Word 內容應包含內文文字");
  }

  step("檢查更新（第 11 項）：只比對版號，不自動下載或安裝，有新版時提供發行頁網址");
  // 1.4.1 起主程序改用 Electron 的 net.fetch（Windows 系統憑證庫與系統代理）而不是 Node 內建的
  // fetch，所以要換掉 net.fetch 本身（與換掉 dialog.showSaveDialog 等既有作法一致），換掉
  // globalThis.fetch 不會生效、會真的連線出去。
  await app.evaluate(({ net, shell }) => {
    globalThis.__openedUrls = [];
    shell.openExternal = async (url) => { globalThis.__openedUrls.push(url); };
    net.fetch = async () => ({ status: 200, ok: true, json: async () => ({ tag_name: "v99.0.0", html_url: "https://example.invalid/releases/v99.0.0" }) });
  });
  await menu("about");
  await page.locator(".dialog", { hasText: "關於 PDF 編輯器" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: "檢查更新" }).click();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("有新版本 99.0.0 可用"), null, { timeout: 10000 });
  await page.locator(".dialog button", { hasText: "前往下載頁" }).click();
  const openedUrls = await app.evaluate(() => globalThis.__openedUrls);
  assert.deepEqual(openedUrls, ["https://example.invalid/releases/v99.0.0"], "應開啟瀏覽器前往發行頁，而不是自動下載或安裝");
  await page.locator(".dialog button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("檢查更新：沒有新版本時顯示已是最新版本，不會誤報有更新");
  await app.evaluate(({ net }) => {
    net.fetch = async () => ({ status: 404, ok: false, json: async () => ({}) });
  });
  await menu("about");
  await page.locator(".dialog", { hasText: "關於 PDF 編輯器" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: "檢查更新" }).click();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("目前已是最新版本"), null, { timeout: 10000 });
  await page.locator(".dialog button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("檢查更新：連不上時（例如憑證問題）顯示白話說明與手動查看網址，不假裝已確認是最新版本");
  await app.evaluate(({ net }) => {
    net.fetch = async () => {
      throw Object.assign(new Error("net::ERR_CERT_AUTHORITY_INVALID"), { code: "ERR_CERT_AUTHORITY_INVALID" });
    };
  });
  await menu("about");
  await page.locator(".dialog", { hasText: "關於 PDF 編輯器" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: "檢查更新" }).click();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("無法安全連線"), null, { timeout: 10000 });
  const certErrorText = await page.locator(".dialog").textContent();
  assert.ok(/不會.*關閉憑證檢查/.test(certErrorText), `應明確說明不會關閉憑證檢查：${certErrorText}`);
  assert.ok(certErrorText.includes("https://github.com/dong0209/CFO"), `應提供手動查看新版本的網址：${certErrorText}`);
  // 版面瑕疵回歸測試：這段說明文字曾經被包在 .field 的三欄格線裡，擠成一個字一行的窄欄。
  const errorBox = await page.locator(".update-check-result .warning").boundingBox();
  assert.ok(errorBox && errorBox.width > 200, `錯誤說明文字的寬度應該足夠正常換行，不應被擠成窄欄：${JSON.stringify(errorBox)}`);
  await page.locator(".dialog button", { hasText: "用瀏覽器開啟" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("擷取頁面");
  const extracted = join(work, "擷取.pdf");
  await mockSave(extracted);
  await page.locator(".sidebar-tabs button", { hasText: "縮圖" }).click();
  await page.locator(".thumb").nth(1).click();
  await page.locator(".thumb").nth(2).click({ modifiers: ["Shift"] });
  await menu("extract-pages");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已擷取 2 頁"), null, { timeout: 10000 });
  assert.equal(pdfTexts(extracted).length, 2);

  step("插入圖片註解並拖曳移動");
  await page.locator(".thumb").nth(0).click();
  await mockOpen([picture]);
  await page.keyboard.press("Escape");
  await page.locator('.toolbar button[title^="插入圖片"], .toolbar button[data-tool="image"]').first().click().catch(async () => {
    await menu("tool:image");
  });
  let box = await pageBox(0);
  await page.mouse.click(...box.at(300, 400));
  await page.waitForTimeout(800);
  await page.keyboard.press("v");
  box = await pageBox(0);
  await drag(box.at(300, 400), box.at(300, 500));
  await page.waitForTimeout(800);
  await page.locator(".sidebar-tabs button", { hasText: "註解" }).click();
  await page.waitForSelector(".annot-row", { timeout: 5000 });
  assert.equal(await page.locator(".annot-row").count(), 1);

  step("選取文字並複製");
  await page.keyboard.press("v");
  box = await pageBox(0);
  await drag(box.at(70, 130), box.at(330, 146));
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(300);
  const clip = await app.evaluate(({ clipboard }) => clipboard.readText());
  assert.ok(/Body text/.test(clip), `剪貼簿應有選取的文字：${JSON.stringify(clip)}`);

  step("開啟受密碼保護的檔案（先輸入錯誤密碼）");
  await openFiles([locked]);
  await page.locator(".dialog input[type=password]").waitFor({ timeout: 10000 });
  await page.locator(".dialog input[type=password]").fill("wrong");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("密碼錯誤"), null, { timeout: 5000 });
  await page.locator(".dialog input[type=password]").fill("secret");
  await page.keyboard.press("Enter");
  await waitTabName("Locked.pdf");
  await page.waitForSelector(".page-canvas", { timeout: 15000 });

  step("加密檔編輯後存檔仍需密碼");
  await menu("insert-blank");
  await page.waitForTimeout(500);
  const lockedOut = join(work, "Locked 編輯.pdf");
  await saveAs(lockedOut);
  {
    const doc = mupdf.Document.openDocument(readFileSync(lockedOut), "application/pdf");
    assert.ok(doc.needsPassword(), "仍需密碼");
    assert.ok(doc.authenticatePassword("secret"));
    assert.equal(doc.countPages(), 2);
  }

  step("移除密碼與限制：另存沒有密碼的版本");
  const unlocked = join(work, "Locked 無密碼.pdf");
  await mockSave(unlocked);
  await menu("remove-security");
  await page.locator(".dialog .primary", { hasText: "確定" }).click({ timeout: 10000 });
  await page.waitForTimeout(300);
  {
    const doc = mupdf.Document.openDocument(readFileSync(unlocked), "application/pdf");
    assert.ok(!doc.needsPassword(), "移除密碼後不應再需要密碼");
    assert.equal(doc.countPages(), 2);
  }

  step("壓縮檔案大小：另存且可開啟");
  const compressed = join(work, "壓縮輸出.pdf");
  await mockSave(compressed);
  await menu("compress");
  await page.locator(".dialog").waitFor();
  await page.locator('.dialog input[type=checkbox]').uncheck().catch(() => {});
  await page.locator('.dialog input[type=radio]').nth(2).check();
  await page.locator(".dialog .primary", { hasText: "壓縮並另存" }).click();
  await page.locator(".dialog .primary", { hasText: "確定" }).click({ timeout: 10000 });
  await page.waitForTimeout(300);
  {
    const doc = mupdf.Document.openDocument(readFileSync(compressed), "application/pdf");
    assert.ok(!doc.needsPassword(), "壓縮後（未保留密碼）不應需要密碼");
    assert.equal(doc.countPages(), 2);
  }

  step("批次處理：移除整個資料夾所有 PDF 的密碼與限制");
  // 讓資料夾挑選回傳 work（來源與輸出都用它）
  await app.evaluate(({ dialog }, w) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [w] }); }, work);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click(); // 來源資料夾
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click(); // 輸出資料夾
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 60000 });
  const batchResult = await page.locator(".dialog").textContent();
  assert.ok(/完成 \d+ 個檔案/.test(batchResult), `批次結果應回報完成數：${batchResult}`);
  assert.ok(/需要密碼/.test(batchResult), "受密碼保護的 Locked 編輯.pdf 應被略過");
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(work).map((n) => join(work, n)).find((p) => statSync(p).isDirectory() && p.includes("移除密碼與限制"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const outputs = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith(".pdf"));
    assert.ok(outputs.length >= 1, "批次輸出資料夾應有處理後的 PDF");
    const sample = mupdf.Document.openDocument(readFileSync(join(outDir, outputs[0])), "application/pdf");
    assert.ok(!sample.needsPassword(), "批次輸出的檔案不應需要密碼");
  }

  step("並排比較兩份文件");
  await openFiles([beta]);
  await waitTabName("Beta.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  assert.equal(await page.locator(".compare-pane").count(), 2, "應有左右兩個比較面板");
  await page.waitForFunction(() => document.querySelectorAll(".compare-page canvas").length > 0, null, { timeout: 10000 });
  await page.waitForTimeout(400);
  await shot("13-並排比較");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  step("文件內容（中繼資料）：設定標題、作者並存檔");
  await waitTabName("Beta.pdf");
  await menu("metadata");
  await page.locator(".dialog").waitFor();
  await page.waitForFunction(() => !document.querySelector(".dialog")?.textContent?.includes("讀取中"), null, { timeout: 5000 });
  await page.locator(".dialog .field input").nth(0).fill("測試標題 Meta");
  await page.locator(".dialog .field input").nth(1).fill("作者小明");
  await page.locator(".dialog .primary", { hasText: "套用" }).click();
  await page.waitForTimeout(200);
  const metaOut = join(work, "Beta 中繼資料.pdf");
  await saveAs(metaOut);
  {
    const doc = mupdf.Document.openDocument(readFileSync(metaOut), "application/pdf");
    assert.equal(doc.getMetaData("info:Title"), "測試標題 Meta", "標題應寫入");
    assert.equal(doc.getMetaData("info:Author"), "作者小明", "作者應寫入");
  }

  step("移除空白頁");
  await page.locator(".sidebar-tabs button", { hasText: "縮圖" }).click();
  await page.waitForTimeout(200);
  const beforePages = await page.locator(".thumb").count();
  await menu("insert-blank");
  await page.waitForFunction((n) => document.querySelectorAll(".thumb").length === n + 1, beforePages, { timeout: 5000 });
  await menu("remove-blank-pages");
  await page.waitForFunction((n) => document.querySelectorAll(".thumb").length === n, beforePages, { timeout: 5000 });

  step("合併多個 PDF");
  await mockOpen([alpha, beta]);
  await menu("merge");
  await waitTabName("合併文件.pdf");
  const merged = join(work, "合併.pdf");
  await saveAs(merged);
  {
    const texts = pdfTexts(merged);
    assert.equal(texts.length, 5);
    assert.ok(texts[3].includes("Beta 1"));
  }

  step("影像編輯：裁切、旋轉、筆刷與亮度");
  await menu("image-edit");
  await page.locator(".ie-root").waitFor();
  await page.waitForSelector(".ie-loading", { state: "detached", timeout: 30000 });
  await page.waitForTimeout(300);
  const ebox = await page.locator(".ie-overlay").boundingBox();
  const ie = (x, y) => [ebox.x + (x * ebox.width) / 595, ebox.y + (y * ebox.width) / 595];
  await page.keyboard.press("b");
  await drag(ie(100, 300), ie(400, 320));
  await page.keyboard.press("j");
  await drag(ie(72, 110), ie(200, 110));
  await page.keyboard.press("c");
  await drag(ie(50, 50), ie(545, 450));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await page.locator(".ie-panel button", { hasText: "↻ 90°" }).click();
  await page.locator('.ie-panel input[type=range]').nth(1).fill("130");
  await page.locator(".ie-panel button", { hasText: "套用調整" }).click();
  await shot("12-影像編輯裁切旋轉");
  await page.locator(".ie-top .ie-primary").click();
  await page.waitForSelector(".ie-root", { state: "detached", timeout: 60000 });
  const edited = join(work, "影像編輯2.pdf");
  await saveAs(edited);
  {
    const doc = mupdf.Document.openDocument(readFileSync(edited), "application/pdf");
    const [x0, y0, x1, y1] = doc.loadPage(0).getBounds();
    assert.ok(Math.abs(x1 - x0 - 400) < 3 && Math.abs(y1 - y0 - 495) < 3, `裁切後旋轉 90° 頁面應為 400×495：${x1 - x0}×${y1 - y0}`);
    assert.equal(doc.countPages(), 5);
  }

  step("影像編輯：未按「套用調整」的亮度也會套用；可貼上剪貼簿中的圖片");
  const luminance = (file) => {
    const doc = mupdf.Document.openDocument(readFileSync(file), "application/pdf");
    const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(0.25, 0.25), mupdf.ColorSpace.DeviceGray, false, true);
    const pixels = pixmap.getPixels();
    return pixels.reduce((sum, v) => sum + v, 0) / pixels.length;
  };
  await menu("image-edit");
  await page.locator(".ie-root").waitFor();
  await page.waitForSelector(".ie-loading", { state: "detached", timeout: 30000 });
  await page.waitForTimeout(300);
  await page.locator('.ie-panel input[type=range]').nth(1).fill("50");
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 40;
    canvas.height = 40;
    const c = canvas.getContext("2d");
    c.fillStyle = "#ff0000";
    c.fillRect(0, 0, 40, 40);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const data = new DataTransfer();
    data.items.add(new File([blob], "clip.png", { type: "image/png" }));
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  });
  await page.waitForSelector(".ie-overlay image", { timeout: 5000 });
  await page.locator(".ie-top .ie-primary").click();
  await page.waitForSelector(".ie-root", { state: "detached", timeout: 60000 });
  const darker = join(work, "影像編輯3.pdf");
  await saveAs(darker);
  {
    const before = luminance(edited);
    const after = luminance(darker);
    assert.ok(after < before * 0.75, `亮度調整應已套用：${before.toFixed(1)} → ${after.toFixed(1)}`);
  }

  step("關閉有未儲存變更的分頁：選擇取消");
  await menu("insert-blank");
  await page.waitForTimeout(300);
  await mockMessage(2);
  const tabsBefore = await page.locator(".tab").count();
  await menu("close-tab");
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".tab").count(), tabsBefore, "取消時分頁不應關閉");

  step("依規則批次塗黑：掃描、預覽、套用並確認已移除");
  const redactDoc = join(work, "機密.pdf");
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 14 Tf 72 740 Td (身分證字號 A123456789 請保密) Tj ET"));
    writeFileSync(redactDoc, doc.saveToBuffer("").asUint8Array());
  }
  await openFiles([redactDoc]);
  await waitTabName("機密.pdf");
  await page.waitForSelector(".page-canvas", { timeout: 15000 });
  await menu("redaction-rules");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .check", { hasText: "身分證字號" }).locator("input[type=checkbox]").check();
  await page.locator(".dialog .primary", { hasText: "開始掃描" }).click();
  await page.waitForSelector(".redaction-row", { timeout: 10000 });
  assert.equal(await page.locator(".redaction-row").count(), 1, "應找到 1 筆身分證字號命中");
  assert.ok((await page.locator(".redaction-row").textContent()).includes("A123456789"), "命中內容應顯示該身分證字號");
  await page.locator(".redaction-row").click();
  await page.waitForSelector(".redaction-preview-page canvas", { timeout: 10000 });
  await page.waitForSelector(".redaction-preview-overlay rect", { timeout: 5000 });
  await page.locator(".dialog .primary", { hasText: /套用選取的/ }).click();
  await page.locator('.dialog:has-text("批次塗黑完成")').waitFor({ timeout: 10000 });
  const applyResult = await page.locator(".dialog").textContent();
  assert.ok(applyResult.includes("已找不到相同的命中內容"), `套用後應重新搜尋確認已移除：${applyResult}`);
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  const redacted = join(work, "機密 已塗黑.pdf");
  await saveAs(redacted);
  {
    const texts = pdfTexts(redacted);
    assert.ok(!texts[0].includes("A123456789"), "存檔後身分證字號應已被永久移除");
  }

  step("印章：使用內建樣式蓋到全部頁面，再套用騎縫章");
  const stampTarget = join(work, "蓋章.pdf");
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    for (let i = 1; i <= 2; i++) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 14 Tf 72 740 Td (Stamp target ${i}) Tj ET`));
    writeFileSync(stampTarget, doc.saveToBuffer("").asUint8Array());
  }
  await openFiles([stampTarget]);
  await waitTabName("蓋章.pdf");
  await page.waitForSelector(".page-canvas", { timeout: 15000 });
  await menu("stamps");
  await page.locator(".dialog").waitFor();
  await page.waitForFunction(() => !document.querySelector('.dialog button.primary')?.disabled, null, { timeout: 5000 });
  await page.locator(".dialog .primary", { hasText: "在頁面上點一下蓋章" }).click();
  await page.waitForSelector(".pending-image", { timeout: 5000 });
  let stampBox = await pageBox(0);
  await page.mouse.click(...stampBox.at(300, 400));
  await page.waitForTimeout(500);
  const stamped = join(work, "蓋章 完成.pdf");
  await saveAs(stamped);
  {
    const doc = mupdf.Document.openDocument(readFileSync(stamped), "application/pdf");
    for (let i = 0; i < 2; i++) {
      const annots = doc.loadPage(i).getAnnotations();
      assert.equal(annots.length, 1, `第 ${i + 1} 頁應有 1 個印章`);
      assert.equal(annots[0].getType(), "Stamp");
    }
  }

  await menu("stamps");
  await page.locator(".dialog").waitFor();
  await page.waitForFunction(() => !document.querySelector('.dialog button.primary')?.disabled, null, { timeout: 5000 });
  await page.locator(".dialog button", { hasText: "套用騎縫章" }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 10000 });
  await page.waitForTimeout(300);
  const bridged = join(work, "騎縫章 完成.pdf");
  await saveAs(bridged);
  {
    const doc = mupdf.Document.openDocument(readFileSync(bridged), "application/pdf");
    for (let i = 0; i < 2; i++) {
      const annots = doc.loadPage(i).getAnnotations();
      assert.equal(annots.length, 2, `第 ${i + 1} 頁應有原本的印章與騎縫章共 2 個`);
    }
  }

  step("批次頁碼：跨檔案連續編號");
  const contDir = join(work, "連續編號");
  mkdirSync(contDir, { recursive: true });
  const contA = join(contDir, "文件A.pdf");
  const contB = join(contDir, "文件B.pdf");
  {
    const docA = new mupdf.PDFDocument();
    const fontA = docA.addSimpleFont(new mupdf.Font("Helvetica"));
    for (let i = 1; i <= 2; i++) docA.insertPage(-1, docA.addPage([0, 0, 595, 842], 0, { Font: { F1: fontA } }, `BT /F1 14 Tf 72 740 Td (A${i}) Tj ET`));
    writeFileSync(contA, docA.saveToBuffer("").asUint8Array());
    const docB = new mupdf.PDFDocument();
    const fontB = docB.addSimpleFont(new mupdf.Font("Helvetica"));
    for (let i = 1; i <= 3; i++) docB.insertPage(-1, docB.addPage([0, 0, 595, 842], 0, { Font: { F1: fontB } }, `BT /F1 14 Tf 72 740 Td (B${i}) Tj ET`));
    writeFileSync(contB, docB.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, contDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "加入頁碼" }).locator("input").check();
  await page.locator(".dialog .field", { hasText: "頁碼樣板" }).locator("input").fill("{filename} {n:2}/{total}");
  await page.locator(".dialog .check", { hasText: "跨檔案連續編號" }).locator("input").check();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(contDir).map((n) => join(contDir, n)).find((p) => statSync(p).isDirectory() && p.includes("加入頁碼"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const textOf = (file, pageIndex) => mupdf.Document.openDocument(readFileSync(join(outDir, file)), "application/pdf").loadPage(pageIndex).toStructuredText("").asText();
    assert.ok(textOf("文件A.pdf", 0).includes("文件A 01/5"), "檔案 A 第 1 頁應為 01/5");
    assert.ok(textOf("文件A.pdf", 1).includes("文件A 02/5"), "檔案 A 第 2 頁應為 02/5");
    assert.ok(textOf("文件B.pdf", 0).includes("文件B 03/5"), "檔案 B 應接續檔案 A 的頁碼，第 1 頁應為 03/5");
    assert.ok(textOf("文件B.pdf", 2).includes("文件B 05/5"), "檔案 B 最後一頁應為 05/5（總頁數為兩檔案相加）");
  }

  step("合併成冊：封面、分隔頁、目錄、連續頁碼，並保留各檔案書籤");
  const bookA = join(work, "成冊A.pdf");
  const bookB = join(work, "成冊B.pdf");
  {
    const docA = new mupdf.PDFDocument();
    const fontA = docA.addSimpleFont(new mupdf.Font("Helvetica"));
    docA.insertPage(-1, docA.addPage([0, 0, 595, 842], 0, { Font: { F1: fontA } }, "BT /F1 24 Tf 72 700 Td (BookA1) Tj ET"));
    docA.insertPage(-1, docA.addPage([0, 0, 595, 842], 0, { Font: { F1: fontA } }, "BT /F1 24 Tf 72 700 Td (BookA2) Tj ET"));
    docA.outlineIterator().insert({ title: "A 章節", uri: docA.formatLinkURI({ type: "Fit", chapter: 0, page: 1, x: 0, y: 0, width: 0, height: 0, zoom: 0 }), open: true });
    writeFileSync(bookA, docA.saveToBuffer("").asUint8Array());
    const docB = new mupdf.PDFDocument();
    const fontB = docB.addSimpleFont(new mupdf.Font("Helvetica"));
    docB.insertPage(-1, docB.addPage([0, 0, 595, 842], 0, { Font: { F1: fontB } }, "BT /F1 24 Tf 72 700 Td (BookB1) Tj ET"));
    writeFileSync(bookB, docB.saveToBuffer("").asUint8Array());
  }
  await mockOpen([bookA, bookB]);
  await menu("merge-book");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .check", { hasText: "加入封面" }).locator("input").check();
  await page.locator(".dialog .field", { hasText: "封面標題" }).locator("input").fill("端對端測試成冊");
  await page.locator(".dialog .primary", { hasText: "合併" }).click();
  await waitTabName("合併成冊.pdf");
  const book = join(work, "成冊.pdf");
  await saveAs(book);
  {
    const doc = mupdf.Document.openDocument(readFileSync(book), "application/pdf");
    // 封面(1) + 目錄(1) + [分隔(1)+內容(2)] + [分隔(1)+內容(1)] = 7 頁
    assert.equal(doc.countPages(), 7);
    const textOf = (i) => doc.loadPage(i).toStructuredText("").asText();
    assert.ok(textOf(0).includes("端對端測試成冊"), "封面應顯示標題");
    assert.ok(textOf(1).includes("目錄") && textOf(1).includes("成冊A") && textOf(1).includes("成冊B"), "目錄頁應列出兩個檔名");
    assert.ok(textOf(2).includes("成冊A"), "第一個檔案的分隔頁應顯示標題");
    assert.ok(textOf(3).includes("BookA1"));
    assert.ok(textOf(4).includes("BookA2"));
    assert.ok(textOf(5).includes("成冊B"), "第二個檔案的分隔頁應顯示標題");
    assert.ok(textOf(6).includes("BookB1"));
    assert.ok(/1\s*\/\s*6/.test(textOf(1)), "封面不編號，目錄頁應是第 1 頁（共 6 頁編號）");
    const outline = doc.loadOutline();
    assert.deepEqual(outline.map((o) => o.title), ["成冊A", "成冊B"]);
    assert.equal(outline[0].down?.[0]?.title, "A 章節", "原有書籤應降一層保留");
    const linkCount = doc.loadPage(1).getLinks().length;
    assert.equal(linkCount, 2, "目錄頁應有 2 個可點擊連結");
  }

  step("表格擷取成 Excel：掃描、辨識數值與低信心儲存格、匯出 CSV");
  const tableDoc = join(work, "表格.pdf");
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    const rows = [
      ["Name", "Amount", "Date"],
      ["Alice", "1,000", "2025/01/01"],
      ["Bob", "(500)", "2025/01/02"],
    ];
    const ops = rows
      .map((row, i) => {
        const y = 700 - i * 24;
        return `BT /F1 14 Tf 72 ${y} Td (${row[0]}) Tj ET BT /F1 14 Tf 220 ${y} Td (${row[1]}) Tj ET BT /F1 14 Tf 350 ${y} Td (${row[2]}) Tj ET`;
      })
      .join("\n");
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, ops));
    writeFileSync(tableDoc, doc.saveToBuffer("").asUint8Array());
  }
  await openFiles([tableDoc]);
  await waitTabName("表格.pdf");
  await page.waitForSelector(".page-canvas", { timeout: 15000 });
  await menu("table-extract");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .primary", { hasText: "開始掃描" }).click();
  await page.waitForSelector(".table-extract-grid", { timeout: 10000 });
  const cellTexts = await page.locator(".table-extract-grid input").evaluateAll((els) => els.map((el) => el.value));
  assert.deepEqual(cellTexts, ["Name", "Amount", "Date", "Alice", "1,000", "2025/01/01", "Bob", "(500)", "2025/01/02"]);
  // 1,000 與 (500) 應正確判讀成數字（非低信心），不會套用黃色提示樣式
  assert.equal(await page.locator(".table-extract-low").count(), 0, "金額欄位應能正確判讀成數字，不應標成低信心");

  const tableFolder = join(work, "表格匯出");
  mkdirSync(tableFolder, { recursive: true });
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, tableFolder);
  await page.locator(".dialog button", { hasText: "匯出 CSV" }).click();
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent?.includes("已匯出 CSV"), null, { timeout: 10000 });
  {
    const csvPath = join(tableFolder, "表格.csv");
    const bytes = readFileSync(csvPath);
    assert.equal(bytes[0], 0xef, "CSV 應以 UTF-8 BOM 開頭");
    const text = readFileSync(csvPath, "utf8");
    assert.ok(text.includes("Name,Amount,Date"), `CSV 內容應包含標題列：${text}`);
    assert.ok(text.includes("Alice,1,000,2025/01/01") || text.includes('Alice,"1,000",2025/01/01'), `CSV 內容應包含資料列：${text}`);
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("表格擷取成 Excel：手動改過的儲存格，合併或分割欄之後要保留使用者的修改（第 17 點）");
  await menu("table-extract");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .primary", { hasText: "開始掃描" }).click();
  await page.waitForSelector(".table-extract-grid", { timeout: 10000 });
  {
    // 欄位順序：Name(0) Amount(1) Date(2)；手動修正第 2 列（Alice）的姓名與金額兩個儲存格。
    const inputs = page.locator(".table-extract-grid tbody tr").nth(1).locator("input");
    await inputs.nth(0).fill("ALICE-已手動修正");
    await inputs.nth(1).fill("999-已手動修正");

    // 合併 Name／Amount 兩欄：兩邊都手動改過，合併後應該把兩個修改接在一起，不會被重新判讀的結果蓋掉。
    await page.locator(".table-extract-grid thead th").nth(1).locator("button", { hasText: "⇤⇥" }).click();
    await page.waitForTimeout(300);
    const mergedCell = await page.locator(".table-extract-grid tbody tr").nth(1).locator("input").nth(0).inputValue();
    assert.ok(mergedCell.includes("ALICE-已手動修正") && mergedCell.includes("999-已手動修正"), `合併欄位後應保留兩邊的手動修改：${mergedCell}`);
    // 沒有被手動改過的列（Bob）應該正常重新判讀、合併成一欄文字
    const otherRow = await page.locator(".table-extract-grid tbody tr").nth(2).locator("input").nth(0).inputValue();
    assert.ok(otherRow.includes("Bob") && otherRow.includes("(500)"), `未手動修改的列合併欄位後應正常顯示合併後的內容：${otherRow}`);

    // 分割剛剛合併出來的欄（會變回原本判讀的樣子，無法判斷怎麼分，可接受），但其餘欄位（Date）的既有修改仍要保留。
    const dateInputs = page.locator(".table-extract-grid tbody tr").nth(2).locator("input");
    await dateInputs.nth(1).fill("日期欄-已手動修正");
    await page.locator(".table-extract-grid thead th").nth(1).locator("button", { hasText: "✂" }).click();
    await page.waitForTimeout(300);
    const dateAfterSplit = await page.locator(".table-extract-grid tbody tr").nth(2).locator("input").nth(2).inputValue();
    assert.equal(dateAfterSplit, "日期欄-已手動修正", `分割其他欄位時，不相關欄位的手動修改應該保留：${dateAfterSplit}`);
  }
  await page.locator(".dialog .dialog-buttons button", { hasText: "取消" }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("表格擷取成 Excel：在頁面上用滑鼠框選範圍（只選 Name／Amount 兩欄，排除 Date 欄）");
  await menu("table-extract");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .radio", { hasText: "在頁面上框選範圍" }).locator("input").check();
  {
    const box = await page.locator(".dialog").locator("div[style*='cursor: crosshair']").boundingBox();
    assert.ok(box, "應顯示可框選的頁面縮圖");
    // 頁面寬 595pt、縮圖寬 420px，比例約 0.706；x 範圍 10~310pt 只涵蓋 Name／Amount 兩欄，y 涵蓋全頁高度避免猜列位置
    const scale = box.width / 595;
    await page.mouse.move(box.x + 10 * scale, box.y + 5 * scale);
    await page.mouse.down();
    await page.mouse.move(box.x + 310 * scale, box.y + box.height - 5);
    await page.mouse.up();
  }
  await page.locator(".dialog .primary", { hasText: "開始掃描" }).click();
  await page.waitForSelector(".table-extract-grid", { timeout: 10000 });
  const regionCellTexts = await page.locator(".table-extract-grid input").evaluateAll((els) => els.map((el) => el.value));
  assert.ok(!regionCellTexts.some((t) => /2025|Date/.test(t)), `框選範圍應排除 Date 欄：${JSON.stringify(regionCellTexts)}`);
  assert.ok(regionCellTexts.includes("Name") && regionCellTexts.includes("Amount"), `框選範圍應包含 Name／Amount 欄：${JSON.stringify(regionCellTexts)}`);
  await page.locator(".dialog button", { hasText: "取消" }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("批次處理：合併成一份");
  const mergeBatchDir = join(work, "批次合併");
  mkdirSync(mergeBatchDir, { recursive: true });
  {
    const docA = new mupdf.PDFDocument();
    const fontA = docA.addSimpleFont(new mupdf.Font("Helvetica"));
    docA.insertPage(-1, docA.addPage([0, 0, 595, 842], 0, { Font: { F1: fontA } }, "BT /F1 24 Tf 72 700 Td (BatchA) Tj ET"));
    writeFileSync(join(mergeBatchDir, "檔案A.pdf"), docA.saveToBuffer("").asUint8Array());
    const docB = new mupdf.PDFDocument();
    const fontB = docB.addSimpleFont(new mupdf.Font("Helvetica"));
    docB.insertPage(-1, docB.addPage([0, 0, 595, 842], 0, { Font: { F1: fontB } }, "BT /F1 24 Tf 72 700 Td (BatchB) Tj ET"));
    writeFileSync(join(mergeBatchDir, "檔案B.pdf"), docB.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, mergeBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "合併成一份" }).locator("input").check();
  await page.locator(".dialog .field", { hasText: "輸出檔名" }).locator("input").fill("批次合併結果");
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  const mergeBatchResult = await page.locator(".dialog").textContent();
  assert.ok(/已合併 2 個檔案/.test(mergeBatchResult), `批次合併應回報已合併 2 個檔案：${mergeBatchResult}`);
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(mergeBatchDir).map((n) => join(mergeBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("合併成一份"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const doc = mupdf.Document.openDocument(readFileSync(join(outDir, "批次合併結果.pdf")), "application/pdf");
    assert.equal(doc.countPages(), 2);
    assert.ok(doc.loadPage(0).toStructuredText("").asText().includes("BatchA"));
    assert.ok(doc.loadPage(1).toStructuredText("").asText().includes("BatchB"));
  }

  step("批次處理：依書籤分割");
  const splitBatchDir = join(work, "批次分割");
  mkdirSync(splitBatchDir, { recursive: true });
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    for (let i = 1; i <= 4; i++) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 24 Tf 72 700 Td (Sec${i}) Tj ET`));
    const outlineIt = doc.outlineIterator();
    outlineIt.insert({ title: "第一節", uri: doc.formatLinkURI({ type: "Fit", chapter: 0, page: 0, x: 0, y: 0, width: 0, height: 0, zoom: 0 }), open: true });
    outlineIt.insert({ title: "第二節", uri: doc.formatLinkURI({ type: "Fit", chapter: 0, page: 2, x: 0, y: 0, width: 0, height: 0, zoom: 0 }), open: true });
    writeFileSync(join(splitBatchDir, "待分割.pdf"), doc.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, splitBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "依書籤分割" }).locator("input").check();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  const splitBatchResult = await page.locator(".dialog").textContent();
  assert.ok(/完成 1 個檔案/.test(splitBatchResult), `批次分割應回報完成 1 個檔案：${splitBatchResult}`);
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(splitBatchDir).map((n) => join(splitBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("依書籤分割"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const outputs = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith(".pdf")).sort();
    assert.equal(outputs.length, 2, `依書籤分割應輸出 2 個檔案：${outputs.join(", ")}`);
    const first = mupdf.Document.openDocument(readFileSync(join(outDir, outputs[0])), "application/pdf");
    const second = mupdf.Document.openDocument(readFileSync(join(outDir, outputs[1])), "application/pdf");
    assert.equal(first.countPages(), 2, "第一節應為 2 頁");
    assert.equal(second.countPages(), 2, "第二節應為 2 頁");
    assert.ok(first.loadPage(0).toStructuredText("").asText().includes("Sec1"));
    assert.ok(second.loadPage(0).toStructuredText("").asText().includes("Sec3"));
  }

  step("批次處理：文字辨識（OCR）只辨識沒有文字的頁面，不會對已有文字的頁面重複疊加");
  const ocrBatchDir = join(work, "批次OCR");
  mkdirSync(ocrBatchDir, { recursive: true });
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 24 Tf 72 700 Td (Already Has Text) Tj ET"));
    const scanSource = new mupdf.PDFDocument();
    const scanFont = scanSource.addSimpleFont(new mupdf.Font("Helvetica"));
    scanSource.insertPage(0, scanSource.addPage([0, 0, 595, 842], 0, { Font: { F1: scanFont } }, "BT /F1 36 Tf 72 700 Td (Scanned Content Here) Tj ET"));
    const pixmap = scanSource.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const image = doc.addImage(new mupdf.Image(pixmap));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    writeFileSync(join(ocrBatchDir, "混合.pdf"), doc.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, ocrBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "文字辨識（OCR）" }).locator("input").check();
  await page.locator(".dialog .field", { hasText: "語言" }).locator("select").selectOption("eng");
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 180000 });
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(ocrBatchDir).map((n) => join(ocrBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("文字辨識"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const doc = mupdf.Document.openDocument(readFileSync(join(outDir, "混合.pdf")), "application/pdf");
    const page0Text = doc.loadPage(0).toStructuredText("").asText();
    const occurrences = (page0Text.match(/Already Has Text/g) || []).length;
    assert.equal(occurrences, 1, `已有文字的頁面不應被重複辨識疊加文字：出現 ${occurrences} 次，內容：${page0Text}`);
    const page1Text = doc.loadPage(1).toStructuredText("").asText();
    assert.match(page1Text, /Scanned|Content/i, `掃描頁應已被辨識出文字：${page1Text}`);
  }

  step("批次處理：批次蓋章");
  const stampBatchDir = join(work, "批次蓋章");
  mkdirSync(stampBatchDir, { recursive: true });
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 24 Tf 72 700 Td (Stamp Batch Target) Tj ET"));
    writeFileSync(join(stampBatchDir, "待蓋章.pdf"), doc.saveToBuffer("").asUint8Array());
  }
  // 先在印章庫建立一個常用印章，批次蓋章才有東西可選
  await menu("stamps");
  await page.locator(".dialog").waitFor();
  await page.waitForFunction(() => !document.querySelector('.dialog button.primary')?.disabled, null, { timeout: 5000 });
  await page.locator(".dialog button", { hasText: "另存到印章庫" }).click();
  await page.keyboard.press("Escape");
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, stampBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "批次蓋章" }).locator("input").check();
  await page.waitForSelector(".signature-list .signature-item", { timeout: 5000 });
  await page.locator(".signature-list .signature-item").first().click();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(stampBatchDir).map((n) => join(stampBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("蓋章"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const doc = mupdf.Document.openDocument(readFileSync(join(outDir, "待蓋章.pdf")), "application/pdf");
    const stampAnnots = doc.loadPage(0).getAnnotations().filter((a) => a.getType() === "Stamp");
    assert.equal(stampAnnots.length, 1, "批次蓋章後應有 1 個印章註解");
  }

  step("批次處理：依規則批次塗黑（有文字的檔＋純掃描檔混合）");
  const redactBatchDir = join(work, "批次塗黑");
  mkdirSync(redactBatchDir, { recursive: true });
  {
    const textDoc = new mupdf.PDFDocument();
    const font = textDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    textDoc.insertPage(-1, textDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 14 Tf 72 700 Td (\u7d71\u7de8 04595257 \u8acb\u78ba\u8a8d) Tj ET"));
    writeFileSync(join(redactBatchDir, "文字檔.pdf"), textDoc.saveToBuffer("").asUint8Array());

    const scanSource = new mupdf.PDFDocument();
    const scanFont = scanSource.addSimpleFont(new mupdf.Font("Helvetica"));
    scanSource.insertPage(0, scanSource.addPage([0, 0, 595, 842], 0, { Font: { F1: scanFont } }, "BT /F1 24 Tf 72 700 Td (Scanned Only Page) Tj ET"));
    const pixmap = scanSource.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const scanDoc = new mupdf.PDFDocument();
    const image = scanDoc.addImage(new mupdf.Image(pixmap));
    scanDoc.insertPage(0, scanDoc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    writeFileSync(join(redactBatchDir, "純掃描檔.pdf"), scanDoc.saveToBuffer("").asUint8Array());

    // 部分掃描檔：2 頁中只有 1 頁是掃描檔，用來驗證「第 N 頁是掃描檔」不會變成「第 N M 頁」（修正 (f) 點）
    const mixedDoc = new mupdf.PDFDocument();
    const mixedFont = mixedDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    mixedDoc.insertPage(-1, mixedDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: mixedFont } }, "BT /F1 14 Tf 72 700 Td (Normal text page, no match) Tj ET"));
    const mixedImage = mixedDoc.addImage(new mupdf.Image(pixmap));
    mixedDoc.insertPage(-1, mixedDoc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: mixedImage } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    writeFileSync(join(redactBatchDir, "部分掃描檔.pdf"), mixedDoc.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, redactBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "依規則批次塗黑" }).locator("input").check();
  await page.locator(".dialog .check", { hasText: "統一編號" }).locator("input").check();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  // 應先跳出命中清單確認畫面，列出掃描檔尚未檢查的警告
  await page.locator(".dialog").filter({ hasText: "依規則批次塗黑" }).waitFor({ timeout: 15000 });
  const reviewText = await page.locator(".dialog").textContent();
  assert.ok(/純掃描檔/.test(reviewText) && /第 1 頁/.test(reviewText), `確認畫面應列出純掃描檔尚未檢查的頁面：${reviewText}`);
  assert.ok(/04595257/.test(reviewText), `確認畫面應列出命中內容：${reviewText}`);
  // 修正 (f) 點：2 頁中只有第 2 頁是掃描檔時，應顯示「第 2 頁是掃描檔」，不會變成「第 2 1 頁」
  // （先前的程式碼在頁碼清單後面多接了一次頁數，部分掃描時會把頁碼與頁數黏在一起）
  assert.ok(/部分掃描檔[\s\S]*?第 2 頁是掃描檔/.test(reviewText), `應顯示「第 2 頁是掃描檔」，不應出現「第 2 1 頁」：${reviewText}`);
  assert.ok(!/第 2 1 頁/.test(reviewText), `不應出現「第 2 1 頁」這種把頁碼與頁數黏在一起的排版：${reviewText}`);
  await page.locator(".dialog .primary", { hasText: /套用選取的/ }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  const redactResultText = await page.locator(".dialog").textContent();
  assert.ok(/純掃描檔/.test(redactResultText), `最後結果也應列出純掃描檔尚未檢查：${redactResultText}`);
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(redactBatchDir).map((n) => join(redactBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("批次塗黑"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const outputs = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith(".pdf"));
    assert.equal(outputs.length, 1, `只有文字檔有命中，應只輸出 1 個檔案：${outputs.join(", ")}`);
    const doc = mupdf.Document.openDocument(readFileSync(join(outDir, "文字檔.pdf")), "application/pdf");
    const text = doc.loadPage(0).toStructuredText("").asText();
    assert.ok(!text.includes("04595257"), `統編應已永久移除：${text}`);
  }

  step("批次處理：依規則批次塗黑＋勾選「也用 OCR 檢查圖片內文字」，找出並塗黑圖片裡的文字（第 12 點）");
  const redactImageDir = join(work, "批次塗黑圖片");
  mkdirSync(redactImageDir, { recursive: true });
  {
    const imgTextDoc = new mupdf.PDFDocument();
    const imgFont = imgTextDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    imgTextDoc.insertPage(0, imgTextDoc.addPage([0, 0, 200, 100], 0, { Font: { F1: imgFont } }, "BT /F1 40 Tf 6 30 Td (99887766) Tj ET"));
    const imgPixmap = imgTextDoc.loadPage(0).toPixmap(mupdf.Matrix.scale(3, 3), mupdf.ColorSpace.DeviceRGB, false);

    const mixedDoc = new mupdf.PDFDocument();
    const mixedFont = mixedDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    const image = mixedDoc.addImage(new mupdf.Image(imgPixmap));
    mixedDoc.insertPage(
      0,
      mixedDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: mixedFont }, XObject: { Im0: image } }, "BT /F1 14 Tf 72 700 Td (Confidential Document) Tj ET q 200 0 0 100 50 500 cm /Im0 Do Q"),
    );
    writeFileSync(join(redactImageDir, "含圖片.pdf"), mixedDoc.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, redactImageDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "依規則批次塗黑" }).locator("input").check();
  await page.locator(".dialog .field", { hasText: "關鍵字" }).locator("textarea").fill("99887766");
  await page.locator(".dialog .check", { hasText: "也用文字辨識（OCR）檢查" }).locator("input").check();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  // 掃描階段會先跑文字掃描，再對有圖片的頁面做 OCR，兩段都用全域進度條顯示，給足時間等候辨識完成。
  await page.locator(".dialog").filter({ hasText: "依規則批次塗黑" }).waitFor({ timeout: 120000 });
  const imageReviewText = await page.locator(".dialog").textContent();
  assert.ok(/99887766/.test(imageReviewText), `確認畫面應列出圖片 OCR 辨識出的命中：${imageReviewText}`);
  assert.ok(/圖片（OCR 辨識）/.test(imageReviewText), `命中來源應標示為圖片 OCR 辨識：${imageReviewText}`);
  await page.locator(".dialog .primary", { hasText: /套用選取的/ }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  const imageResultText = await page.locator(".dialog").textContent();
  assert.ok(/OCR 辨識/.test(imageResultText) && /人工覆核/.test(imageResultText), `結果應提醒 OCR 辨識可能有誤差，需人工覆核：${imageResultText}`);
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(redactImageDir).map((n) => join(redactImageDir, n)).find((p) => statSync(p).isDirectory() && p.includes("批次塗黑"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const doc = mupdf.Document.openDocument(readFileSync(join(outDir, "含圖片.pdf")), "application/pdf");
    const outPage = doc.loadPage(0);
    const text = outPage.toStructuredText("").asText();
    assert.ok(text.includes("Confidential Document"), `圖片以外的文字應保留：${text}`);
    const outPixmap = outPage.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true);
    try {
      const px = outPixmap.getPixels();
      const stride = outPixmap.getStride();
      const gray = px[292 * stride + 150];
      assert.ok(gray < 50, `圖片裡命中的文字範圍應已被塗黑，實際灰階值：${gray}`);
    } finally {
      outPixmap.destroy();
    }
  }

  step("批次處理：表格擷取成 Excel");
  const tableBatchDir = join(work, "批次表格");
  mkdirSync(tableBatchDir, { recursive: true });
  {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    const rows = [["Name", "Amount"], ["Alice", "1,000"], ["Bob", "2,000"]];
    const ops = rows.map((row, i) => {
      const y = 700 - i * 24;
      return `BT /F1 14 Tf 72 ${y} Td (${row[0]}) Tj ET BT /F1 14 Tf 220 ${y} Td (${row[1]}) Tj ET`;
    }).join("\n");
    doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, ops));
    writeFileSync(join(tableBatchDir, "表格檔.pdf"), doc.saveToBuffer("").asUint8Array());
  }
  await app.evaluate(({ dialog }, d) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] }); }, tableBatchDir);
  await menu("batch");
  await page.locator(".dialog").waitFor();
  await page.locator(".dialog .field button").nth(0).click();
  await page.waitForFunction(() => /找到 \d+ 個/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog .field button").nth(1).click();
  await page.locator(".dialog .radio", { hasText: "表格擷取成 Excel" }).locator("input").check();
  await page.locator(".dialog .primary", { hasText: "開始處理" }).click();
  await page.locator('.dialog:has-text("批次處理結果")').waitFor({ timeout: 30000 });
  await page.locator(".dialog .primary", { hasText: "確定" }).click();
  await page.waitForTimeout(300);
  {
    const outDir = readdirSync(tableBatchDir).map((n) => join(tableBatchDir, n)).find((p) => statSync(p).isDirectory() && p.includes("表格擷取"));
    assert.ok(outDir, "應建立批次輸出子資料夾");
    const csv = readFileSync(join(outDir, "表格檔.csv"), "utf8");
    assert.ok(csv.includes("Name,Amount"), `CSV 應包含標題列：${csv}`);
    assert.ok(csv.includes("Alice,1,000") || csv.includes('Alice,"1,000"'), `CSV 應包含資料列：${csv}`);
    assert.ok(existsSync(join(outDir, "表格檔.xlsx")), "應輸出 xlsx 檔案");
  }

  step("兩版文件差異比對：標示新增／刪除／變更、跳頁並匯出報告");
  const diffOld = join(work, "舊版合約.pdf");
  const diffNew = join(work, "新版合約.pdf");
  {
    const oldDoc = new mupdf.PDFDocument();
    const oldFont = oldDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    oldDoc.insertPage(-1, oldDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: oldFont } }, "BT /F1 14 Tf 72 700 Td (Introduction text identical in both versions) Tj ET"));
    oldDoc.insertPage(-1, oldDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: oldFont } }, "BT /F1 14 Tf 72 700 Td (This paragraph has the old amount of 12300 dollars included here) Tj ET"));
    writeFileSync(diffOld, oldDoc.saveToBuffer("").asUint8Array());

    const newDoc = new mupdf.PDFDocument();
    const newFont = newDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    newDoc.insertPage(-1, newDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: newFont } }, "BT /F1 14 Tf 72 700 Td (Introduction text identical in both versions) Tj ET"));
    newDoc.insertPage(-1, newDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: newFont } }, "BT /F1 14 Tf 72 700 Td (This paragraph has the new amount of 99999 dollars included here) Tj ET"));
    writeFileSync(diffNew, newDoc.saveToBuffer("").asUint8Array());
  }
  await openFiles([diffOld, diffNew]);
  await waitTabName("新版合約.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  await page.locator(".compare-top select").nth(0).selectOption({ label: "舊版合約.pdf" });
  await page.locator(".compare-top select").nth(1).selectOption({ label: "新版合約.pdf" });
  await page.locator(".compare-top .compare-sync", { hasText: "比對差異" }).locator("input").check();
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.locator(".compare-diff-list li").first().waitFor({ timeout: 15000 });
  const diffEntryCount = await page.locator(".compare-diff-list li").count();
  assert.ok(diffEntryCount > 0, "應列出至少一筆差異");
  const diffListText = await page.locator(".compare-diff-list").textContent();
  assert.ok(/舊 2.*新 2|舊 2 ／ 新 2/.test(diffListText) || diffListText.includes("舊 2"), `差異應發生在第 2 頁：${diffListText}`);
  assert.ok(!diffListText.includes("舊 1 ／ 新 1"), `第 1 頁內容相同，不應列為差異：${diffListText}`);
  await page.waitForFunction(() => document.querySelectorAll('.compare-page[data-page="1"] .compare-diff-highlight').length > 0, null, { timeout: 10000 });
  await shot("14-差異比對");

  await page.locator(".compare-diff-list li").first().locator("button").click();
  await page.waitForTimeout(300);

  const diffReportOut = join(work, "差異報告.pdf");
  await mockSave(diffReportOut);
  await page.locator(".compare-top button", { hasText: "匯出報告" }).click();
  for (let i = 0; i < 20 && !existsSync(diffReportOut); i++) await page.waitForTimeout(250);
  assert.ok(existsSync(diffReportOut), "應匯出差異比對報告 PDF");
  {
    const reportDoc = mupdf.Document.openDocument(readFileSync(diffReportOut), "application/pdf");
    const reportText = reportDoc.loadPage(0).toStructuredText("").asText();
    assert.ok(reportText.includes("差異比對報告"), `報告應有標題：${reportText}`);
    assert.ok(reportText.includes("舊版合約.pdf") && reportText.includes("新版合約.pdf"), `報告應列出檔名：${reportText}`);
  }

  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  step("兩版文件差異比對：其中一版是掃描頁時提示尚未檢查、不納入比對");
  const diffScannedOld = join(work, "舊版掃描比對.pdf");
  const diffScannedNew = join(work, "新版掃描比對.pdf");
  {
    const oldDoc = new mupdf.PDFDocument();
    const oldFont = oldDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    oldDoc.insertPage(-1, oldDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: oldFont } }, "BT /F1 14 Tf 72 700 Td (Plain text page with real content) Tj ET"));
    writeFileSync(diffScannedOld, oldDoc.saveToBuffer("").asUint8Array());

    const scanSource = new mupdf.PDFDocument();
    const scanFont = scanSource.addSimpleFont(new mupdf.Font("Helvetica"));
    scanSource.insertPage(0, scanSource.addPage([0, 0, 595, 842], 0, { Font: { F1: scanFont } }, "BT /F1 24 Tf 72 700 Td (Scanned Page) Tj ET"));
    const pixmap = scanSource.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const scanDoc = new mupdf.PDFDocument();
    const image = scanDoc.addImage(new mupdf.Image(pixmap));
    scanDoc.insertPage(0, scanDoc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    writeFileSync(diffScannedNew, scanDoc.saveToBuffer("").asUint8Array());
  }
  await openFiles([diffScannedOld, diffScannedNew]);
  await waitTabName("新版掃描比對.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  await page.locator(".compare-top select").nth(0).selectOption({ label: "舊版掃描比對.pdf" });
  await page.locator(".compare-top select").nth(1).selectOption({ label: "新版掃描比對.pdf" });
  await page.locator(".compare-top .compare-sync", { hasText: "比對差異" }).locator("input").check();
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.locator(".compare-diff-warning").waitFor({ timeout: 15000 });
  const warningText = await page.locator(".compare-diff-warning").textContent();
  assert.ok(/新版第 1 頁/.test(warningText), `應提示掃描頁尚未檢查：${warningText}`);
  assert.ok(/OCR|文字辨識/.test(warningText), `應提示先做文字辨識：${warningText}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  step("兩版文件差異比對：已比對的頁面沒有差異時，不可直接說「完全相同」，要註明還有幾頁未比對（第 7 點）");
  const diffPartialOld = join(work, "舊版部分掃描.pdf");
  const diffPartialNew = join(work, "新版部分掃描.pdf");
  {
    const makeTwoPage = (path, withScannedSecondPage) => {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 14 Tf 72 700 Td (Identical content on both versions) Tj ET"));
      if (withScannedSecondPage) {
        const scanSource = new mupdf.PDFDocument();
        const scanFont = scanSource.addSimpleFont(new mupdf.Font("Helvetica"));
        scanSource.insertPage(0, scanSource.addPage([0, 0, 595, 842], 0, { Font: { F1: scanFont } }, "BT /F1 24 Tf 72 700 Td (Appendix Scan) Tj ET"));
        const pixmap = scanSource.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
        const image = doc.addImage(new mupdf.Image(pixmap));
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
      }
      writeFileSync(path, doc.saveToBuffer("").asUint8Array());
    };
    makeTwoPage(diffPartialOld, false);
    makeTwoPage(diffPartialNew, true);
  }
  await openFiles([diffPartialOld, diffPartialNew]);
  await waitTabName("新版部分掃描.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  await page.locator(".compare-top select").nth(0).selectOption({ label: "舊版部分掃描.pdf" });
  await page.locator(".compare-top select").nth(1).selectOption({ label: "新版部分掃描.pdf" });
  await page.locator(".compare-top .compare-sync", { hasText: "比對差異" }).locator("input").check();
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.locator(".compare-diff-empty").waitFor({ timeout: 15000 });
  const emptyText = await page.locator(".compare-diff-empty").textContent();
  assert.ok(/已比對的頁面沒有差異/.test(emptyText), `已比對頁面相同時不應只說「完全相同」：${emptyText}`);
  assert.ok(/新版 1 頁/.test(emptyText) || /新版\s*1\s*頁/.test(emptyText), `應註明還有幾頁是掃描檔未比對：${emptyText}`);
  assert.ok(!/^兩份文件的文字內容完全相同/.test(emptyText), `有未比對的頁面時不應說成完全相同：${emptyText}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  step("兩版文件差異比對：忽略每頁重複的頁首頁碼（第 13 點），並把整條刪除合併成一筆、邊界對齊到完整句子（第 14 點）");
  const diffHeaderOld = join(work, "舊版頁首合約.pdf");
  const diffHeaderNew = join(work, "新版頁首合約.pdf");
  {
    const makeDoc = (path, lines) => {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      lines.forEach((line, i) => {
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, `BT /F1 14 Tf 72 760 Td (Procurement Contract - Page ${i + 1}) Tj ET BT /F1 14 Tf 72 700 Td (${line}) Tj ET`));
      });
      writeFileSync(path, doc.saveToBuffer("").asUint8Array());
    };
    // 新版在最前面多一頁，造成後面每一頁的頁首頁碼都往後移一頁，但內文完全沒變、也沒有新增刪除。
    makeDoc(diffHeaderOld, [
      "Section one body text stays exactly the same across versions.",
      "Section two body text also stays exactly the same across versions.",
      "Section three body text remains unchanged between both versions.",
    ]);
    makeDoc(diffHeaderNew, [
      "Inserted cover note only present in the new version of this document.",
      "Section one body text stays exactly the same across versions.",
      "Section two body text also stays exactly the same across versions.",
      "Section three body text remains unchanged between both versions.",
    ]);
  }
  await openFiles([diffHeaderOld, diffHeaderNew]);
  await waitTabName("新版頁首合約.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  await page.locator(".compare-top select").nth(0).selectOption({ label: "舊版頁首合約.pdf" });
  await page.locator(".compare-top select").nth(1).selectOption({ label: "新版頁首合約.pdf" });
  await page.locator(".compare-top .compare-sync", { hasText: "比對差異" }).locator("input").check();
  await page.locator(".compare-top .compare-sync", { hasText: "忽略重複的頁首／頁尾／頁碼" }).locator("input").waitFor({ timeout: 5000 });
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.locator(".compare-diff-list li").first().waitFor({ timeout: 15000 });
  const headerDiffText = await page.locator(".compare-diff-list").textContent();
  assert.ok(!/Procurement Contract/.test(headerDiffText), `頁首頁碼本身不應列為差異：${headerDiffText}`);
  assert.ok(/Inserted cover note/.test(headerDiffText), `真正新增的那一頁內容仍應列為差異：${headerDiffText}`);
  await page.waitForFunction(() => /已忽略舊版 \d+ 行、新版 \d+ 行重複的頁首／頁尾／頁碼/.test(document.querySelector(".compare-diff-warning.muted")?.textContent || ""), null, { timeout: 5000 });

  // 取消勾選「忽略重複的頁首／頁尾／頁碼」後重新比對，頁碼不同就會被當成差異列出來；
  // 等候筆數變多（不是只等第一筆存在，否則可能讀到上一次比對、尚未更新的清單）才讀取內容。
  await page.locator(".compare-top .compare-sync", { hasText: "忽略重複的頁首／頁尾／頁碼" }).locator("input").uncheck();
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".compare-diff-list li").length >= 2, null, { timeout: 15000 });
  const rawHeaderDiffText = await page.locator(".compare-diff-list").textContent();
  assert.ok(/共 3 筆差異/.test(rawHeaderDiffText), `不忽略頁首頁碼時，頁碼數字不同應額外列為差異：${rawHeaderDiffText}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  const diffClauseOld = join(work, "舊版條文合約.pdf");
  const diffClauseNew = join(work, "新版條文合約.pdf");
  {
    // 一行文字太長會超出頁面寬度，結構化文字擷取不會取到跑出頁外的字元，所以要手動換行、
    // 每行控制在頁寬以內（否則測試本身就會因為版面問題失真，而不是真的在測差異比對）。
    const wrapWords = (text, maxLineLen = 60) => {
      const words = text.split(" ");
      const lines = [];
      let current = "";
      for (const word of words) {
        if (current && (current + " " + word).length > maxLineLen) {
          lines.push(current);
          current = word;
        } else {
          current = current ? `${current} ${word}` : word;
        }
      }
      if (current) lines.push(current);
      return lines;
    };
    const makeClauseDoc = (path, text) => {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      const lines = wrapWords(text);
      const ops = lines.map((line, i) => `BT /F1 12 Tf 72 ${700 - i * 18} Td (${line}) Tj ET`).join("\n");
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, ops));
      writeFileSync(path, doc.saveToBuffer("").asUint8Array());
    };
    // Clause 9（整條）在新版被整條刪除；Clause 8 與 Clause 10 的編號數字相同、緊鄰在刪除內容前後，
    // 容易讓演算法選到任意的切點，實測會多出或少掉邊界字元（例如把「Clause 9」的「9」切到另一段）。
    const clauseOld =
      "Clause 8: Both parties shall cooperate in good faith. Clause 9: The defaulting party shall pay liquidated damages equal to three times the monthly fee without any exception whatsoever. Clause 10: All remaining terms follow the attached schedule exactly as written.";
    const clauseNew = "Clause 8: Both parties shall cooperate in good faith. Clause 10: All remaining terms follow the attached schedule exactly as written.";
    makeClauseDoc(diffClauseOld, clauseOld);
    makeClauseDoc(diffClauseNew, clauseNew);
  }
  await openFiles([diffClauseOld, diffClauseNew]);
  await waitTabName("新版條文合約.pdf");
  await menu("compare");
  await page.locator(".compare").waitFor({ timeout: 10000 });
  await page.locator(".compare-top select").nth(0).selectOption({ label: "舊版條文合約.pdf" });
  await page.locator(".compare-top select").nth(1).selectOption({ label: "新版條文合約.pdf" });
  await page.locator(".compare-top .compare-sync", { hasText: "比對差異" }).locator("input").check();
  await page.locator(".compare-top button", { hasText: "開始比對" }).click();
  await page.locator(".compare-diff-list li").first().waitFor({ timeout: 15000 });
  const clauseEntryCount = await page.locator(".compare-diff-list li").count();
  assert.equal(clauseEntryCount, 1, `整條刪除應合併成一筆，不應拆成兩段：目前列出 ${clauseEntryCount} 筆`);
  const clauseDiffText = await page.locator(".compare-diff-list li").first().textContent();
  assert.ok(/Clause\s?9:/.test(clauseDiffText) && clauseDiffText.trim().startsWith("刪除"), `應完整刪除整條 Clause 9，邊界對齊到完整句子：${clauseDiffText}`);
  assert.ok(!/Clause\s?10/.test(clauseDiffText), `邊界不應多吃到下一條的內容：${clauseDiffText}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".compare", { state: "detached", timeout: 5000 });

  step("資料夾全文搜尋：建立索引（含子資料夾）、多關鍵字搜尋、跳頁並清除索引");
  const searchRoot = join(work, "全文搜尋");
  const searchSub = join(searchRoot, "子資料夾");
  mkdirSync(searchSub, { recursive: true });
  {
    const doc1 = new mupdf.PDFDocument();
    const font1 = doc1.addSimpleFont(new mupdf.Font("Helvetica"));
    doc1.insertPage(-1, doc1.addPage([0, 0, 595, 842], 0, { Font: { F1: font1 } }, "BT /F1 14 Tf 72 700 Td (Quarterly Revenue Report page one content) Tj ET"));
    writeFileSync(join(searchRoot, "doc1.pdf"), doc1.saveToBuffer("").asUint8Array());

    const doc2 = new mupdf.PDFDocument();
    const font2 = doc2.addSimpleFont(new mupdf.Font("Helvetica"));
    doc2.insertPage(-1, doc2.addPage([0, 0, 595, 842], 0, { Font: { F1: font2 } }, "BT /F1 14 Tf 72 700 Td (Annual Revenue Summary for stakeholders) Tj ET"));
    writeFileSync(join(searchSub, "doc2.pdf"), doc2.saveToBuffer("").asUint8Array());
  }
  await menu("folder-search");
  await page.locator(".dialog").waitFor();
  await mockOpen([searchRoot]);
  await page.locator(".dialog .field button", { hasText: "選擇資料夾…" }).click();
  await page.locator(".dialog button", { hasText: "建立索引" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: "建立索引" }).click();
  await page.waitForFunction(() => /已索引 2 個檔案/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 60000 });

  await page.locator(".dialog input[placeholder*='關鍵字']").fill("Revenue");
  await page.waitForFunction(() => /找到 2 筆/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });
  let resultsText = await page.locator(".folder-search-results").textContent();
  assert.ok(resultsText.includes("doc1.pdf") && resultsText.includes("doc2.pdf"), `兩個檔案都應命中：${resultsText}`);

  await page.locator(".dialog input[placeholder*='關鍵字']").fill("Quarterly");
  await page.waitForFunction(() => /找到 1 筆/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });
  resultsText = await page.locator(".folder-search-results").textContent();
  assert.ok(resultsText.includes("doc1.pdf") && !resultsText.includes("doc2.pdf"), `只有 doc1 應命中「Quarterly」：${resultsText}`);

  await page.locator(".folder-search-results li button").first().click();
  await waitTabName("doc1.pdf");

  step("資料夾全文搜尋：重新開啟對話框沿用既有索引，並可清除索引");
  await menu("folder-search");
  await page.locator(".dialog").waitFor();
  await mockOpen([searchRoot]);
  await page.locator(".dialog .field button", { hasText: "選擇資料夾…" }).click();
  await page.waitForFunction(() => /已索引 2 個檔案/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 10000 });
  await page.locator(".dialog button", { hasText: "清除索引" }).click();
  await page.locator(".dialog").last().waitFor();
  await page.locator(".dialog").last().locator(".primary", { hasText: "確定" }).click();
  await page.waitForFunction(() => !document.querySelector(".dialog")?.textContent?.includes("已索引"), null, { timeout: 5000 });
  assert.ok((await page.locator(".dialog button", { hasText: "建立索引" }).count()) === 1, "清除索引後按鈕應變回「建立索引」");
  await page.locator(".dialog button", { hasText: "取消" }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("資料夾全文搜尋：掃描頁提示、之後補勾 OCR 只重新處理掃描頁、檔案變成有密碼時清掉舊索引內容");
  const searchOcrRoot = join(work, "全文搜尋含掃描");
  mkdirSync(searchOcrRoot, { recursive: true });
  const ocrDocPath = join(searchOcrRoot, "含掃描頁.pdf");
  {
    const textDoc = new mupdf.PDFDocument();
    const font1 = textDoc.addSimpleFont(new mupdf.Font("Helvetica"));
    textDoc.insertPage(-1, textDoc.addPage([0, 0, 595, 842], 0, { Font: { F1: font1 } }, "BT /F1 14 Tf 72 700 Td (Normal text page) Tj ET"));
    const scanSource = new mupdf.PDFDocument();
    const scanFont = scanSource.addSimpleFont(new mupdf.Font("Helvetica"));
    scanSource.insertPage(0, scanSource.addPage([0, 0, 595, 842], 0, { Font: { F1: scanFont } }, "BT /F1 28 Tf 72 700 Td (Scanned Keyword) Tj ET"));
    const pixmap = scanSource.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const image = textDoc.addImage(new mupdf.Image(pixmap));
    textDoc.insertPage(-1, textDoc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    writeFileSync(ocrDocPath, textDoc.saveToBuffer("").asUint8Array());
  }
  await menu("folder-search");
  await page.locator(".dialog").waitFor();
  await mockOpen([searchOcrRoot]);
  await page.locator(".dialog .field button", { hasText: "選擇資料夾…" }).click();
  await page.locator(".dialog button", { hasText: "建立索引" }).waitFor({ timeout: 5000 });
  await page.locator(".dialog button", { hasText: "建立索引" }).click();
  await page.waitForFunction(() => /已索引 1 個檔案/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 30000 });
  await page.locator(".folder-search-scanned-warning").waitFor({ timeout: 5000 });
  let scannedWarningText = await page.locator(".folder-search-scanned-warning").textContent();
  assert.ok(/1 個檔案.*1 頁|1 頁.*1 個檔案/.test(scannedWarningText), `應提示有 1 個檔案 1 頁是掃描檔：${scannedWarningText}`);

  await page.locator(".dialog input[placeholder*='關鍵字']").fill("Scanned Keyword");
  await page.waitForFunction(() => /找到 0 筆/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 補勾 OCR 後按「更新索引」：檔案本身沒變，只應針對掃描頁補做 OCR，不整份重新讀取。
  await page.locator(".dialog label.check", { hasText: "先做文字辨識" }).locator("input").check();
  await page.locator(".dialog select").selectOption("eng");
  await page.locator(".dialog button", { hasText: "更新索引" }).click();
  await page.waitForFunction(() => /找到 1 筆/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 60000 });
  assert.equal(await page.locator(".folder-search-scanned-warning").count(), 0, "補做 OCR 後不應再提示有掃描頁尚未納入搜尋");

  // 檔案內容改成需要密碼：下次更新索引時應該把舊的（含 OCR 後文字的）索引內容清掉，不能搜到過期內容。
  {
    const locked = new mupdf.PDFDocument();
    const font2 = locked.addSimpleFont(new mupdf.Font("Helvetica"));
    locked.insertPage(-1, locked.addPage([0, 0, 595, 842], 0, { Font: { F1: font2 } }, "BT /F1 14 Tf 72 700 Td (Now locked) Tj ET"));
    writeFileSync(ocrDocPath, locked.saveToBuffer("encrypt=aes-256,user-password=secret,owner-password=secret").asUint8Array());
  }
  await page.locator(".dialog button", { hasText: "更新索引" }).click();
  await page.waitForFunction(() => /已索引 0 個檔案/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 30000 });
  const skippedText = await page.locator(".dialog").textContent();
  assert.ok(skippedText.includes("含掃描頁.pdf"), `應列出受密碼保護而略過的檔案：${skippedText}`);
  await page.waitForFunction(() => /找到 0 筆/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  await page.locator(".dialog .dialog-buttons button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  step("建立表單欄位：預設勾選的核取方塊外觀改用向量線條、不依賴字型（第 15 點）；對話框在視窗寬度 960 時版面不會被切掉（第 16 點）");
  const narrowFormBase = join(work, "表單底稿-窄視窗.pdf");
  {
    const blank = new mupdf.PDFDocument();
    blank.insertPage(0, blank.addPage([0, 0, 595, 842], 0, {}, ""));
    writeFileSync(narrowFormBase, blank.saveToBuffer("").asUint8Array());
  }
  await openFiles([narrowFormBase]);
  await waitTabName("表單底稿-窄視窗.pdf");
  await page.setViewportSize({ width: 960, height: 900 });
  await page.waitForTimeout(300);
  await menu("form-fields");
  await page.locator(".dialog").waitFor();
  {
    // 第 16 點：視窗只有 960 寬時，對話框右側（表單欄位設定）面板仍要完整在畫面內，不能被切掉。
    const panelBox = await page.locator(".form-field-panel").boundingBox();
    assert.ok(panelBox.x + panelBox.width <= 960 + 0.5, `視窗寬 960 時，右側面板不應超出視窗：${JSON.stringify(panelBox)}`);
    assert.ok(panelBox.width >= 200, `右側面板應有足夠寬度可操作，不應被壓縮到看不清楚：${JSON.stringify(panelBox)}`);
  }
  const narrowCanvasBox = await page.locator(".form-field-canvas").boundingBox();
  const narrowScale = narrowCanvasBox.width / 595;
  await drag([narrowCanvasBox.x + 72 * narrowScale, narrowCanvasBox.y + 700 * narrowScale], [narrowCanvasBox.x + 110 * narrowScale, narrowCanvasBox.y + 730 * narrowScale]);
  await page.locator(".dialog select").selectOption("checkbox");
  await page.locator(".dialog .field", { hasText: "欄位名稱" }).locator("input").fill("已勾選範例");
  await page.locator(".dialog label.check", { hasText: "預設勾選" }).locator("input").check();
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 1 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });
  await page.locator(".dialog .dialog-buttons button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });
  await page.setViewportSize({ width: 1360, height: 900 }).catch(() => {});

  const narrowFormOut = join(work, "表單底稿-窄視窗-已建立欄位.pdf");
  await saveAs(narrowFormOut);
  {
    const doc = mupdf.Document.openDocument(readFileSync(narrowFormOut), "application/pdf").asPDF();
    const fields = doc.getTrailer().get("Root").get("AcroForm").get("Fields");
    let yesStream = null;
    for (let i = 0; i < fields.length; i++) {
      const f = fields.get(i);
      if (f.get("T").asString() === "已勾選範例") yesStream = f.get("AP").get("N").get("Yes");
    }
    assert.ok(yesStream && !yesStream.isNull(), "應找到「已勾選範例」核取方塊勾選後的外觀流");
    const resources = yesStream.get("Resources");
    const usesFont = !resources.isNull() && !resources.get("Font").isNull();
    assert.ok(!usesFont, `勾選後的外觀不應依賴任何字型（例如未內嵌的 ZapfDingbats）：${resources.isNull() ? "null" : resources.toString()}`);
    const content = Buffer.from(yesStream.readStream().asUint8Array()).toString();
    assert.ok(/[ml]\s/.test(content) && !content.includes("Tf"), `外觀內容應只用向量線條（moveto／lineto）繪製，不應呼叫文字繪製運算子 Tf：${content}`);
  }

  step("建立表單欄位：新增文字／核取方塊／下拉選單／選項按鈕群組，搬移與刪除，存檔後其他 PDF 讀取器仍可辨識");
  const formBase = join(work, "表單底稿.pdf");
  {
    const blank = new mupdf.PDFDocument();
    blank.insertPage(0, blank.addPage([0, 0, 595, 842], 0, {}, ""));
    writeFileSync(formBase, blank.saveToBuffer("").asUint8Array());
  }
  await openFiles([formBase]);
  await waitTabName("表單底稿.pdf");
  await menu("form-fields");
  await page.locator(".dialog").waitFor();

  const canvasBox = await page.locator(".form-field-canvas").boundingBox();
  const fscale = canvasBox.width / 595;
  const toScreen = (x, y) => [canvasBox.x + x * fscale, canvasBox.y + y * fscale];

  // 文字欄位：必填、有預設值
  await drag(toScreen(72, 700), toScreen(300, 730));
  await page.locator(".dialog select").selectOption("text");
  await page.locator(".dialog .field", { hasText: "欄位名稱" }).locator("input").fill("姓名");
  await page.locator(".dialog .field", { hasText: "預設值" }).locator("input").fill("王小明");
  await page.locator(".dialog label.check", { hasText: "必填" }).locator("input").check();
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 1 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 核取方塊：預設勾選
  await drag(toScreen(72, 650), toScreen(90, 668));
  await page.locator(".dialog select").selectOption("checkbox");
  await page.locator(".dialog .field", { hasText: "欄位名稱" }).locator("input").fill("同意條款");
  await page.locator(".dialog label.check", { hasText: "預設勾選" }).locator("input").check();
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 2 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 下拉選單：含選項與預設選取值
  await drag(toScreen(72, 600), toScreen(220, 624));
  await page.locator(".dialog select").first().selectOption("dropdown");
  await page.locator(".dialog .field", { hasText: "欄位名稱" }).locator("input").fill("部門");
  await page.locator(".dialog textarea").fill("業務部\n財務部\n工程部");
  await page.locator(".dialog .field", { hasText: "預設值" }).locator("input").fill("財務部");
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 3 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 選項按鈕（radio）群組：兩個按鈕共用群組名稱「性別」，第二個為預選
  await drag(toScreen(72, 560), toScreen(90, 578));
  await page.locator(".dialog select").first().selectOption("radio");
  await page.locator(".dialog .field", { hasText: "群組名稱" }).locator("input").fill("性別");
  await page.locator(".dialog .field", { hasText: "這個按鈕的值" }).locator("input").fill("男");
  await page.locator(".dialog .field", { hasText: "群組預設選取值" }).locator("input").fill("女");
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 4 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  await drag(toScreen(110, 560), toScreen(128, 578));
  await page.locator(".dialog select").first().selectOption("radio");
  await page.locator(".dialog .field", { hasText: "群組名稱" }).locator("input").fill("性別");
  await page.locator(".dialog .field", { hasText: "這個按鈕的值" }).locator("input").fill("女");
  await page.locator(".dialog .field", { hasText: "群組預設選取值" }).locator("input").fill("女");
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 5 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 文字欄位可選多行（第 8 點）：勾選「允許輸入多行文字」
  await drag(toScreen(350, 500), toScreen(520, 540));
  await page.locator(".dialog select").first().selectOption("text");
  await page.locator(".dialog .field", { hasText: "欄位名稱" }).locator("input").fill("備註");
  await page.locator(".dialog label.check", { hasText: "允許輸入多行文字" }).locator("input").check();
  await page.locator(".dialog button.primary", { hasText: "新增欄位" }).click();
  await page.waitForFunction(() => /這一頁已有 6 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 選取「同意條款」核取方塊並刪除
  await page.locator(".form-field-list li button", { hasText: "同意條款" }).click();
  await page.locator(".dialog button", { hasText: "刪除這個欄位" }).click();
  await page.locator(".dialog").last().waitFor();
  await page.locator(".dialog").last().locator(".primary", { hasText: "確定" }).click();
  await page.waitForFunction(() => /這一頁已有 5 個欄位/.test(document.querySelector(".dialog")?.textContent || ""), null, { timeout: 5000 });

  // 選取「姓名」文字欄位並搬移／縮放
  await page.locator(".form-field-list li button", { hasText: "姓名" }).click();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("已選取「姓名」"), null, { timeout: 5000 });
  await drag(toScreen(100, 760), toScreen(350, 800));
  await page.waitForTimeout(300);

  await page.locator(".dialog .dialog-buttons button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  const formOut = join(work, "表單底稿-已建立欄位.pdf");
  await saveAs(formOut);
  {
    const doc = mupdf.Document.openDocument(readFileSync(formOut), "application/pdf");
    const page0 = doc.loadPage(0);
    const widgets = page0.getWidgets();
    assert.equal(widgets.length, 5, `應有 5 個表單欄位（文字、下拉選單、2 個選項按鈕、多行文字）：${widgets.map((w) => w.getName()).join(", ")}`);

    const nameField = widgets.find((w) => w.getName() === "姓名");
    assert.ok(nameField, "應有「姓名」文字欄位");
    assert.equal(nameField.getFieldType(), "text");
    assert.equal(nameField.getValue(), "王小明");
    assert.ok(nameField.getFieldFlags() & 2, "「姓名」欄位應為必填");
    assert.ok(!(nameField.getFieldFlags() & 0x1000), "「姓名」沒有勾選多行，不應設定 Multiline 旗標");
    const movedRect = nameField.getRect();
    assert.ok(movedRect[0] > 90 && movedRect[0] < 110, `搬移後矩形應更新：${movedRect}`);

    const noteField = widgets.find((w) => w.getName() === "備註");
    assert.ok(noteField, "應有「備註」多行文字欄位（第 8 點）");
    assert.equal(noteField.getFieldType(), "text");
    assert.ok(noteField.getFieldFlags() & 0x1000, "「備註」已勾選多行，應設定 PDF 的 Multiline 旗標");

    const deptField = widgets.find((w) => w.getName() === "部門");
    assert.ok(deptField, "應有「部門」下拉選單");
    assert.equal(deptField.getFieldType(), "combobox");
    assert.deepEqual(deptField.getOptions(), ["業務部", "財務部", "工程部"]);
    assert.equal(deptField.getValue(), "財務部");

    const genderWidgets = widgets.filter((w) => w.getName() === "性別");
    assert.equal(genderWidgets.length, 2, "「性別」應有 2 個選項按鈕組成一組");
    assert.ok(genderWidgets.every((w) => w.isRadioButton()), "「性別」的按鈕都應被辨識為選項按鈕");
    assert.ok(genderWidgets.every((w) => w.getValue() === "女"), "群組目前選取值應為「女」");
    const checkedCount = genderWidgets.filter((w) => w.getObject().get("AS").asName() !== "Off").length;
    assert.equal(checkedCount, 1, "同一組選項按鈕應只有一個被勾選");

    assert.ok(!widgets.some((w) => w.getName() === "同意條款"), "已刪除的「同意條款」核取方塊不應存在");

    const acroForm = doc.getTrailer().get("Root").get("AcroForm");
    assert.ok(!acroForm.isNull(), "應正確建立 AcroForm，其他 PDF 讀取器才能辨識這是表單欄位");
    assert.ok(acroForm.get("Fields").length > 0, "AcroForm/Fields 應包含已建立的欄位");
  }

  step("數位簽章：用 .pfx 憑證簽署、PKCS#7 結構正確；開啟已簽章文件會先警告；驗證畫面列出簽署者與是否被修改（第 9 點）");
  const signBase = join(work, "待簽署.pdf");
  {
    const doc = new mupdf.PDFDocument();
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, {}, ""));
    writeFileSync(signBase, doc.saveToBuffer("").asUint8Array());
  }
  const pfxPath = join(work, "測試憑證.pfx");
  {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = "01";
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
    const attrs = [{ name: "commonName", value: "E2E Test Signer" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "e2e-cert-pass", { algorithm: "3des" });
    writeFileSync(pfxPath, Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary"));
  }

  await openFiles([signBase]);
  await waitTabName("待簽署.pdf");
  await menu("digital-signature");
  await page.locator(".dialog").waitFor();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("這份文件目前沒有數位簽章"), null, { timeout: 5000 });

  {
    const box = await page.locator(".dialog").locator("div[style*='cursor: crosshair']").boundingBox();
    assert.ok(box, "應顯示可框選簽章位置的頁面縮圖");
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 150, box.y + 60);
    await page.mouse.up();
  }

  await mockOpen([pfxPath]);
  await page.locator(".dialog button", { hasText: "選擇憑證檔" }).click();
  await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("測試憑證.pfx"), null, { timeout: 5000 });
  await page.locator(".dialog .field", { hasText: "憑證密碼" }).locator("input").fill("e2e-cert-pass");

  const signedOut = join(work, "待簽署-已簽署.pdf");
  await mockSave(signedOut);
  await page.locator(".dialog .primary", { hasText: "簽署並另存新檔" }).click();
  await page.locator('.dialog:has-text("已完成數位簽章")').waitFor({ timeout: 15000 });
  await page.locator('.dialog:has-text("已完成數位簽章") .primary').click();
  await page.waitForTimeout(300);
  assert.ok(existsSync(signedOut), "應另存已簽署的檔案");
  {
    const doc = mupdf.Document.openDocument(readFileSync(signedOut), "application/pdf").asPDF();
    const acroForm = doc.getTrailer().get("Root").get("AcroForm");
    assert.ok(!acroForm.isNull(), "簽署後應有 AcroForm");
    const fields = acroForm.get("Fields");
    assert.equal(fields.length, 1, "應有 1 個簽章欄位");
    const sig = fields.get(0).get("V");
    assert.equal(sig.get("Type").asName(), "Sig");
    assert.equal(sig.get("SubFilter").asName(), "adbe.pkcs7.detached", "應為真正的 PKCS#7 簽章，不是純視覺標記");
    assert.ok(!sig.get("Contents").isNull(), "應有簽章內容");
  }
  await page.locator(".dialog button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  // 開啟已有簽章的文件前應該先警告，提醒繼續編輯可能讓簽章失效。
  await openFiles([signedOut]);
  await waitTabName("待簽署-已簽署.pdf");
  await page.locator('.dialog:has-text("文件已有數位簽章")').waitFor({ timeout: 10000 });
  const warnText = await page.locator('.dialog:has-text("文件已有數位簽章")').textContent();
  assert.ok(/可能會讓既有簽章失效/.test(warnText), `應提醒繼續編輯可能讓簽章失效：${warnText}`);
  await page.locator('.dialog:has-text("文件已有數位簽章") .primary').click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  // 驗證畫面：應列出剛剛簽的那個簽章，簽署者、簽署時間、沒有被竄改（分開顯示，不是只說「通過」）。
  await menu("digital-signature");
  await page.locator(".dialog").waitFor();
  await page.waitForSelector(".signature-check-item", { timeout: 5000 });
  const verifyText = await page.locator(".signature-check-item").first().textContent();
  assert.ok(verifyText.includes("E2E Test Signer"), `應顯示簽署者：${verifyText}`);
  assert.ok(verifyText.includes("自簽署後未被修改"), `文件沒有被竄改時不應顯示失效警告：${verifyText}`);
  assert.ok(verifyText.includes("未檢查"), `信任與撤銷應標示為「未檢查」，不假裝驗證過：${verifyText}`);
  assert.ok(!verifyText.includes("已經失效"), `沒有被竄改的簽章不應顯示失效：${verifyText}`);
  await page.locator(".dialog .dialog-buttons button", { hasText: /^取消$/ }).click();
  await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

  // Tesseract 的 LSTM-only 模式會對沒用到的傳統 OCR 引擎參數印出無害的 "Parameter not found" 警告，與辨識結果無關。
  const relevantErrors = errors.filter((e) => !/Autofill|DevTools|Electron Security Warning|Parameter not found/.test(e));
  assert.deepEqual(relevantErrors, [], `畫面不應有錯誤：\n${relevantErrors.join("\n")}`);
  console.log("✓ 第二部分端對端測試全部通過");
} catch (error) {
  await shot("99-失敗-2").catch(() => {});
  console.error("✗ 失敗：", error);
  console.error("畫面錯誤：", errors);
  process.exitCode = 1;
} finally {
  await mockMessage(1).catch(() => {});
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
}
void existsSync;
void pageCountText;
void activeName;
