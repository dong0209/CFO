// 端對端測試：實際啟動 Electron App，操作介面並驗證存出的 PDF。
// 用法：npm run build && xvfb-run -a node e2e/app.e2e.mjs（Windows / macOS 可直接執行）
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as mupdf from "mupdf";
import { _electron as electron } from "playwright-core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shots = join(root, "e2e", "screenshots");
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "pdfeditor-e2e-"));
const electronPath = (await import("electron")).default;

// MARK: - 測試檔案

function makeSample(path) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  for (let i = 1; i <= 3; i++) {
    const text = [
      `BT /F1 28 Tf 72 740 Td (Page ${i}) Tj ET`,
      `BT /F1 14 Tf 72 700 Td (The quick brown fox jumps over the lazy dog.) Tj ET`,
      `BT /F1 14 Tf 72 680 Td (Confidential account number 1234-5678.) Tj ET`,
      i === 1 ? "BT /F1 12 Tf 72 604 Td (Name:) Tj ET" : "",
    ].join("\n");
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, text));
  }
  // 第一頁加入文字表單欄位
  const page = doc.loadPage(0).getObject();
  const field = doc.addObject({
    Type: doc.newName("Annot"),
    Subtype: doc.newName("Widget"),
    FT: doc.newName("Tx"),
    T: doc.newString("name"),
    Rect: [120, 596, 400, 620],
    F: 4,
    DA: doc.newString("/Helv 12 Tf 0 g"),
    P: page,
  });
  page.put("Annots", [field]);
  const fontDict = doc.addObject({ Type: doc.newName("Font"), Subtype: doc.newName("Type1"), BaseFont: doc.newName("Helvetica") });
  doc.getTrailer().get("Root").put("AcroForm", { Fields: [field], DA: doc.newString("/Helv 12 Tf 0 g"), DR: { Font: { Helv: fontDict } } });
  writeFileSync(path, doc.saveToBuffer("").asUint8Array());
}

/** 只有圖片、沒有文字層的「掃描」頁 */
function makeScanned(path) {
  const source = new mupdf.PDFDocument();
  const font = source.addSimpleFont(new mupdf.Font("Helvetica"));
  source.insertPage(0, source.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 36 Tf 72 700 Td (Scanned Invoice 2026) Tj ET"));
  const pixmap = source.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
  const doc = new mupdf.PDFDocument();
  const image = doc.addImage(new mupdf.Image(pixmap));
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { XObject: { Im0: image } }, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
  writeFileSync(path, doc.saveToBuffer("").asUint8Array());
}

/** 使用未內嵌的 Roboto 字型（電腦上通常沒有，會觸發自動下載） */
function makeRobotoSample(path) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  font.resolve().put("BaseFont", doc.newName("Roboto-Bold"));
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 28 Tf 72 740 Td (Quarterly Report) Tj ET"));
  writeFileSync(path, doc.saveToBuffer("").asUint8Array());
}

const sample = join(work, "範例文件.pdf");
const robotoSample = join(work, "Roboto 文件.pdf");
makeRobotoSample(robotoSample);
const scanned = join(work, "掃描檔.pdf");
makeSample(sample);
makeScanned(scanned);

function openPdf(path, password) {
  const doc = mupdf.Document.openDocument(readFileSync(path), "application/pdf").asPDF();
  if (password) assert.ok(doc.authenticatePassword(password), "密碼應可解鎖");
  return doc;
}

// MARK: - 啟動

const app = await electron.launch({
  executablePath: electronPath,
  args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), root, sample],
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", PDFEDITOR_USER_DATA: join(work, "userdata") },
});
const page = await app.firstWindow();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.setViewportSize({ width: 1360, height: 900 }).catch(() => {});

const menu = (command) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send("menu", c), command);
const mockSave = (path) => app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, path);
const mockMessage = (response) => app.evaluate(({ dialog }, r) => { dialog.showMessageBox = async () => ({ response: r, checkboxChecked: false }); }, response);
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
const step = (name) => console.log(`▸ ${name}`);

/** 回傳第 n 頁在畫面上的位置與縮放（頁面座標→螢幕座標） */
async function pageBox(n = 0) {
  const overlay = page.locator(".page-slot").nth(n).locator(".page-overlay");
  const box = await overlay.boundingBox();
  assert.ok(box, `第 ${n + 1} 頁應可見`);
  return { ...box, scale: box.width / 595, at: (x, y) => [box.x + x * (box.width / 595), box.y + y * (box.width / 595)] };
}

async function drag(from, to) {
  await page.mouse.move(...from);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from[0] + ((to[0] - from[0]) * i) / 8, from[1] + ((to[1] - from[1]) * i) / 8);
  await page.mouse.up();
}

const annotationCount = async () => {
  await page.locator(".sidebar-tabs button", { hasText: "註解" }).click();
  await page.waitForTimeout(300);
  return page.locator(".annot-row").count();
};

try {
  step("開啟檔案並渲染");
  await page.waitForSelector(".page-canvas", { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll(".page-loading").length === 0, null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".thumb-canvas")?.width > 0, null, { timeout: 20000 });
  assert.equal(await page.locator(".tab-name").first().textContent(), "範例文件.pdf");
  assert.match(await page.locator(".statusbar").textContent(), /共 3 頁/);
  await shot("01-開啟文件");

  step("螢光筆");
  await page.keyboard.press("y");
  let box = await pageBox(0);
  // 頁面座標（y 向下）：第二行文字約在 y≈142
  await drag(box.at(70, 142), box.at(420, 142));
  await page.waitForTimeout(500);
  assert.equal(await annotationCount(), 1, "應新增一個螢光筆註解");

  step("矩形與手繪");
  await page.keyboard.press("r");
  await drag(box.at(300, 250), box.at(500, 330));
  await page.keyboard.press("p");
  await drag(box.at(80, 300), box.at(250, 380));
  await page.waitForTimeout(400);
  assert.equal(await annotationCount(), 3);

  step("中文文字方塊");
  await page.keyboard.press("b");
  await page.mouse.click(...box.at(80, 420));
  await page.locator(".dialog textarea").waitFor();
  assert.ok((await page.locator(".dialog .font-family option").count()) > 10, "文字方塊應有字型選單");
  await page.locator(".dialog .font-toggle").first().click();
  await page.locator(".dialog textarea").fill("這是中文文字方塊");
  await page.locator(".dialog textarea").press("Control+Enter");
  await page.waitForFunction(() => !document.querySelector(".dialog"), null, { timeout: 90000 });
  await page.waitForTimeout(500);
  assert.equal(await annotationCount(), 4);

  step("直接編輯原有文字");
  await page.keyboard.press("t");
  box = await pageBox(0);
  // 標題「Page 1」基線約在 y≈102
  await page.mouse.click(...box.at(110, 94));
  const inline = page.locator(".inline-text-editor");
  await inline.waitFor();
  assert.equal(await inline.inputValue(), "Page 1");
  await page.waitForFunction(() => !document.querySelector(".inline-text-status")?.textContent?.includes("正在尋找"), null, { timeout: 60000 });
  assert.ok(await page.locator(".inline-text-toolbar .font-family").isVisible(), "編輯文字應有字型選單");
  assert.match(await page.locator(".inline-text-toolbar .font-family option").first().textContent(), /自動：Helvetica/);
  await page.locator(".inline-text-toolbar .font-size").fill("30");
  await shot("02a-直接編輯文字");
  await inline.fill("第一章 Chapter 1");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".inline-text-editor", { state: "detached", timeout: 5000 });
  await page.waitForSelector('.toast:has-text("已修改文字")', { timeout: 60000 });

  step("填寫表單欄位");
  await page.keyboard.press("v");
  const widget = page.locator(".widget-text").first();
  await widget.click();
  await widget.fill("王小明");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);

  step("浮水印與頁碼");
  await menu("watermark");
  await page.locator(".dialog input").first().fill("機密文件");
  await page.locator(".dialog button.primary").click();
  await page.waitForTimeout(600);
  await menu("page-numbers");
  await page.locator(".dialog input").first().fill("{filename}-{n:3}／共 {total} 頁");
  await page.locator(".dialog button.primary").click();
  await page.waitForTimeout(800);
  await shot("02-註解浮水印頁碼");
  await page.locator(".viewer").evaluate((el) => (el.scrollTop += 700));
  await page.waitForTimeout(500);
  await shot("02b-頁尾頁碼");
  await menu("first-page");
  await page.waitForTimeout(300);

  step("簽名");
  await menu("signatures");
  const pad = await page.locator(".signature-pad").boundingBox();
  await drag([pad.x + 60, pad.y + 140], [pad.x + 200, pad.y + 60]);
  await drag([pad.x + 200, pad.y + 60], [pad.x + 330, pad.y + 150]);
  await shot("03-簽名板");
  await page.locator(".dialog button.primary").click();
  await page.waitForTimeout(300);
  box = await pageBox(0);
  await page.mouse.click(...box.at(450, 380));
  await page.waitForTimeout(600);
  assert.equal(await annotationCount(), 5, "應新增簽名");

  step("搜尋");
  await menu("find");
  await page.locator(".search-box input").fill("lazy dog");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".search-result");
  assert.equal(await page.locator(".search-result").count(), 3);
  await shot("04-搜尋");

  step("頁面：旋轉、刪除、復原");
  await page.locator(".sidebar-tabs button", { hasText: "縮圖" }).click();
  await page.locator(".thumb").nth(2).click();
  await menu("rotate-right");
  await page.waitForTimeout(400);
  await menu("delete-pages");
  await page.waitForTimeout(400);
  assert.match(await page.locator(".statusbar").textContent(), /共 2 頁/);
  await menu("undo");
  await page.waitForTimeout(400);
  assert.match(await page.locator(".statusbar").textContent(), /共 3 頁/);
  await shot("05-縮圖與旋轉");

  step("儲存並驗證內容");
  const saved = join(work, "已編輯.pdf");
  await mockSave(saved);
  await menu("save-as");
  await page.waitForFunction(() => [...document.querySelectorAll(".tab.active .tab-name")].some((t) => t.textContent === "已編輯.pdf"), null, { timeout: 10000 });
  {
    const doc = openPdf(saved);
    assert.equal(doc.countPages(), 3);
    const p1 = doc.loadPage(0);
    const types = p1.getAnnotations().map((a) => a.getType()).sort();
    assert.deepEqual(types, ["FreeText", "Highlight", "Ink", "Square", "Stamp"]);
    assert.equal(p1.getWidgets()[0].getValue(), "王小明");
    const text = p1.toStructuredText("").asText();
    assert.ok(text.includes("機密文件"), "浮水印文字應存在");
    assert.ok(text.includes("第一章 Chapter 1"), "標題應已直接改寫");
    assert.ok(!text.includes("Page 1"), "原標題文字應被移除");
    assert.ok(text.includes("範例文件-001／共 3 頁"), "頁碼樣板（檔名、補零頁碼、總頁數）應正確套用");
    assert.equal(doc.loadPage(2).getObject().get("Rotate").asNumber(), 90, "第三頁應已旋轉");
  }

  step("塗黑遮蓋並套用");
  await menu("first-page");
  await page.waitForTimeout(400);
  box = await pageBox(0);
  await page.keyboard.press("x");
  await drag(box.at(66, 154), box.at(360, 170));
  await mockMessage(0);
  await menu("apply-redactions");
  await page.locator(".dialog button.primary").click();
  await page.waitForTimeout(800);
  await shot("06-套用遮蓋");

  step("密碼保護");
  await menu("password");
  const inputs = page.locator(".dialog input[type=password]");
  await inputs.nth(0).fill("secret");
  await inputs.nth(1).fill("secret");
  await page.locator(".dialog button.primary").click();
  const encrypted = join(work, "加密.pdf");
  await mockSave(encrypted);
  await menu("save-as");
  await page.waitForFunction(() => [...document.querySelectorAll(".tab.active .tab-name")].some((t) => t.textContent === "加密.pdf"), null, { timeout: 10000 });
  {
    const doc = mupdf.Document.openDocument(readFileSync(encrypted), "application/pdf");
    assert.ok(doc.needsPassword(), "應需要密碼");
    assert.ok(doc.authenticatePassword("secret"));
    const text = doc.loadPage(0).toStructuredText("").asText();
    assert.ok(!text.includes("1234-5678"), "遮蓋區域的文字應被移除");
    assert.ok(text.includes("lazy dog"), "其他文字應保留");
  }

  step("OCR 掃描檔");
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send("open-files", [p]), scanned);
  await page.waitForFunction(() => [...document.querySelectorAll(".tab-name")].some((t) => t.textContent === "掃描檔.pdf"));
  await page.waitForTimeout(800);
  await menu("ocr");
  await page.locator(".dialog select").first().selectOption("eng");
  await page.locator(".dialog button.primary").click();
  await page.waitForSelector('.toast:has-text("文字辨識完成")', { timeout: 180000 });
  await menu("find");
  await page.locator(".search-box input").fill("invoice");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".search-result", { timeout: 10000 });
  await shot("07-OCR搜尋");

  step("框選範圍重新辨識 OCR 文字");
  await menu("tool:edittext");
  box = await pageBox(0);
  await drag(box.at(60, 100), box.at(300, 160));
  await page.locator(".inline-text-editor").waitFor({ timeout: 120000 });
  const regionText = await page.locator(".inline-text-editor").inputValue();
  console.log("   框選範圍辨識：", regionText);
  assert.match(regionText, /Scanned|Invoice/i);
  await shot("07b-框選範圍重新辨識");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".inline-text-editor", { state: "detached" });
  await page.waitForTimeout(800);

  step("編輯 OCR 辨識出的文字");
  await page.mouse.click(...box.at(150, 128));
  await page.locator(".inline-text-editor").waitFor();
  assert.match(await page.locator(".inline-text-status").textContent(), /OCR/);
  await page.waitForFunction(() => !document.querySelector(".inline-text-status")?.textContent?.includes("正在尋找"), null, { timeout: 90000 });
  await page.locator(".inline-text-editor").fill("Paid Invoice 2026");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.toast:has-text("已修改文字")', { timeout: 10000 });
  await page.waitForTimeout(500);
  await shot("07a-編輯OCR文字");
  await page.keyboard.press("Escape");

  step("深色模式截圖");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await shot("08-深色模式");
  await page.emulateMedia({ colorScheme: "light" });

  step("關閉未儲存的分頁（選擇不儲存）");
  await mockMessage(1);
  await menu("close-tab");
  await page.waitForTimeout(400);
  assert.equal(await page.locator(".tab").count(), 1);

  step("編輯文字：自動下載原字型（Roboto）並嵌入");
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send("open-files", [p]), robotoSample);
  await page.waitForFunction(() => [...document.querySelectorAll(".tab.active .tab-name")].some((t) => t.textContent === "Roboto 文件.pdf"));
  await page.waitForTimeout(800);
  await menu("tool:edittext");
  box = await pageBox(0);
  await page.mouse.click(...box.at(120, 94));
  await page.locator(".inline-text-editor").waitFor();
  await page.waitForFunction(() => !document.querySelector(".inline-text-status")?.textContent?.includes("正在尋找"), null, { timeout: 90000 });
  const fontStatus = await page.locator(".inline-text-status").textContent();
  console.log("   字型狀態：", fontStatus);
  // 無法連網的環境（E2E_NO_FONT_DOWNLOAD=1）改驗證「找不到字型時改用標準字型」
  const offline = process.env.E2E_NO_FONT_DOWNLOAD === "1";
  if (offline) assert.match(fontStatus, /找不到/);
  else assert.match(fontStatus, /Roboto.*已下載/, "應自動下載 Roboto");
  await shot("10-自動下載字型");
  await page.locator(".inline-text-editor").fill("Annual Report 年度報告");
  await page.keyboard.press("Enter");
  // 前一個步驟的提示可能還在畫面上，因此等待這次修改的提示
  await page.waitForSelector(offline ? '.toast:has-text("已修改文字")' : '.toast:has-text("Roboto")', { timeout: 10000 });
  const robotoSaved = join(work, "Roboto 已編輯.pdf");
  await mockSave(robotoSaved);
  await menu("save-as");
  await page.waitForFunction(() => [...document.querySelectorAll(".tab.active .tab-name")].some((t) => t.textContent === "Roboto 已編輯.pdf"), null, { timeout: 10000 });
  {
    const doc = openPdf(robotoSaved);
    const pdfPage = doc.loadPage(0);
    const robotoText = pdfPage.toStructuredText("").asText();
    // 文字抽取有時會在英數與中文之間插入特殊空白，比對時先把空白正規化
    assert.ok(robotoText.includes("Annual Report 年度報告"), `存檔內容：${JSON.stringify(robotoText)}`);
    const fontsDict = pdfPage.getObject().getInheritable("Resources").resolve().get("Font");
    const embedded = [];
    fontsDict.forEach((value, key) => {
      if (!String(key).startsWith("PEE")) return;
      const dict = value.resolve();
      const descriptor = dict.get("DescendantFonts").get(0).resolve().get("FontDescriptor");
      if (["FontFile2", "FontFile3"].some((k) => descriptor.get(k).isStream())) embedded.push(dict.get("BaseFont").asName());
    });
    console.log("   內嵌字型：", embedded.join(", "));
    assert.ok(embedded.length > 0, "寫入的文字必須內嵌字型");
    if (!offline) assert.ok(embedded.some((name) => /Roboto/i.test(name)), "Roboto 應內嵌在存出的 PDF 中");
  }

  step("影像編輯模式：框選刪除、加入文字與圖形");
  await menu("image-edit");
  await page.locator(".ie-root").waitFor();
  await page.waitForSelector(".ie-loading", { state: "detached", timeout: 30000 });
  await page.waitForTimeout(300);
  const editorBox = await page.locator(".ie-overlay").boundingBox();
  const ie = (x, y) => [editorBox.x + (x * editorBox.width) / 595, editorBox.y + (y * editorBox.width) / 595];
  // 框選標題後按 Delete（填背景色）
  await page.keyboard.press("m");
  await drag(ie(60, 70), ie(470, 118));
  await page.keyboard.press("Delete");
  // 畫矩形
  await page.keyboard.press("r");
  await drag(ie(100, 300), ie(250, 380));
  // 加入文字
  await page.keyboard.press("t");
  await page.mouse.click(...ie(100, 200));
  const textarea = page.locator(".ie-textarea");
  await textarea.waitFor();
  await textarea.fill("影像編輯測試 Image Edit");
  await textarea.evaluate((el) => el.blur());
  assert.ok((await page.locator(".ie-panel select option").count()) > 10, "文字應有字型選單");
  await page.waitForTimeout(300);
  await shot("11-影像編輯");
  // 復原與重做
  await page.locator(".ie-top button", { hasText: "復原" }).click();
  await page.locator(".ie-top button", { hasText: "重做" }).click();
  await page.locator(".ie-top .ie-primary").click();
  await page.waitForSelector(".ie-root", { state: "detached", timeout: 90000 });
  await page.waitForSelector('.toast:has-text("已套用影像編輯")', { timeout: 30000 });
  const imageEdited = join(work, "影像編輯.pdf");
  await mockSave(imageEdited);
  await menu("save-as");
  await page.waitForFunction(() => [...document.querySelectorAll(".tab.active .tab-name")].some((t) => t.textContent === "影像編輯.pdf"), null, { timeout: 10000 });
  {
    const doc = openPdf(imageEdited);
    const pdfPage = doc.loadPage(0);
    const text = pdfPage.toStructuredText("").asText();
    assert.ok(text.includes("影像編輯測試 Image Edit"), `影像編輯加入的文字應可搜尋：${JSON.stringify(text)}`);
    assert.ok(!text.includes("Annual Report"), "像素修改後整頁換成影像，原本的文字層不應殘留");
    const xobjects = pdfPage.getObject().getInheritable("Resources").resolve().get("XObject");
    assert.ok(xobjects.get("PEBG").isStream(), "整頁應換成編輯後的影像");
    // 原本標題的位置已被抹掉（白色）
    const pixmap = pdfPage.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, false);
    const pixels = pixmap.getPixels();
    let dark = 0;
    for (let y = 80; y < 110; y++) for (let x = 72; x < 400; x++) if (pixels[(y * pixmap.getWidth() + x) * 3] < 128) dark++;
    assert.ok(dark < 20, `框選刪除的區域應為空白（深色像素 ${dark}）`);
  }
  // 存檔完成後再關閉分頁
  await page.waitForTimeout(800);
  await menu("close-tab");
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 1, null, { timeout: 10000 });

  step("關閉全部分頁後回到歡迎畫面");
  await menu("close-tab");
  await page.waitForSelector(".welcome", { timeout: 5000 });
  assert.ok((await page.locator(".recent-item").count()) >= 2, "最近開啟應列出檔案");
  await shot("09-歡迎畫面");

  // Tesseract 的 LSTM-only 模式會對沒用到的傳統 OCR 引擎參數印出無害的 "Parameter not found" 警告，與辨識結果無關。
  const relevantErrors = errors.filter((e) => !/Autofill|DevTools|Electron Security Warning|Parameter not found/.test(e));
  assert.deepEqual(relevantErrors, [], `畫面不應有錯誤：\n${relevantErrors.join("\n")}`);
  console.log("✓ 端對端測試全部通過");
} catch (error) {
  await shot("99-失敗").catch(() => {});
  console.error("✗ 失敗：", error);
  console.error("畫面錯誤：", errors);
  process.exitCode = 1;
} finally {
  await mockMessage(1).catch(() => {});
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
}
