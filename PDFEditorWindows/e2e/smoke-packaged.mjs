// 打包後的實際執行檔健檢：驗證安裝後／免安裝版的 exe 真的能啟動、開啟 PDF、匯出 Excel。
// 目的是抓出「開發環境能跑，但打包後缺套件（例如 exceljs 放在 devDependencies）導致一啟動就當掉」這類問題，
// 不能只靠 `npm run build` 或開發模式的 e2e 測試，因為那些都還是在完整的 node_modules 底下執行。
//
// win-unpacked 的 PDFEditor.exe 就是真正的 Electron 執行檔，可以用 playwright-core 的
// _electron.launch 直接連上去做完整的畫面自動化（開啟 PDF、呼叫匯出 Excel 的 IPC）。
// 免安裝版（portable）是 NSIS 自解壓縮的包裝外殼：執行時會先解壓縮到暫存資料夾、
// 再另外啟動裡面真正的 Electron 執行檔；Playwright 的除錯連線協定是設計給「直接啟動的
// Electron 程序」，接到這種外殼程序上連不上（會卡到逾時），而且實際解壓縮到哪個資料夾
// 也不保證固定，所以改用：(1) 實際執行這個 exe，確認過程中沒有當掉或噴出
// 「Cannot find module」這類錯誤，(2) 用 7-Zip 直接讀取這個 exe 本身的封裝內容（不需要
// 真的解壓縮執行），找出裡面的 app.asar，確認 node_modules/exceljs 真的有打包進去——
// 這就是本次要修的 bug 的根本原因，直接檢查封裝內容比硬要用畫面自動化更可靠。
//
// 用法：node e2e/smoke-packaged.mjs <exe路徑1> [<exe路徑2> ...]
import { listPackage } from "@electron/asar";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as mupdf from "mupdf";
import forge from "node-forge";
import { _electron as electron } from "playwright-core";

const exePaths = process.argv.slice(2);
if (!exePaths.length) {
  console.error("用法：node e2e/smoke-packaged.mjs <exe路徑1> [<exe路徑2> ...]");
  process.exit(1);
}

function makeSamplePdf(path) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  doc.insertPage(0, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: font } }, "BT /F1 24 Tf 72 740 Td (Smoke Test) Tj ET"));
  writeFileSync(path, doc.saveToBuffer("").asUint8Array());
}

/** 檢查一個 app.asar 封裝內確實包含 node_modules/exceljs，直接針對這次修正的根本原因做靜態驗證。 */
function assertExceljsPackaged(asarPath) {
  const files = listPackage(asarPath);
  assert.ok(
    files.some((f) => f.replace(/\\/g, "/").includes("node_modules/exceljs/package.json")),
    `app.asar（${asarPath}）應包含 node_modules/exceljs，否則打包後主程序會因 require("exceljs") 失敗而當掉`,
  );
}

/** 在指定的根目錄底下遞迴找出第一個 app.asar。 */
function findAsar(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name === "app.asar") return full;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return null;
}

/** 在指定的根目錄底下遞迴找出第一個符合副檔名的檔案。 */
function findByExtension(root, ext) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) return full;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return null;
}

/** 找得到就回傳可用的 7-Zip 執行檔路徑；GitHub 的 windows-latest 映像已預先安裝好。 */
function findSevenZip() {
  const candidates = ["7z", "C:\\Program Files\\7-Zip\\7z.exe", "C:\\Program Files (x86)\\7-Zip\\7z.exe"];
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["i"], { stdio: "ignore", shell: true });
    if (!result.error && result.status !== null) return candidate;
  }
  return null;
}

/** 用 7-Zip 讀取一個檔案（NSIS 自解壓縮 exe、zip 等 7-Zip 看得懂的格式）內部的檔案清單，不需要真的執行它。 */
function listArchive(sevenZip, archivePath) {
  const result = spawnSync(sevenZip, ["l", "-slt", archivePath], { encoding: "utf8", maxBuffer: 1024 * 1024 * 64, shell: true });
  if (result.status !== 0) throw new Error(`7-Zip 列出封裝內容失敗（${archivePath}）：${result.stderr || result.stdout}`);
  const paths = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = line.match(/^Path = (.+)$/);
    if (m) paths.push(m[1]);
  }
  return paths;
}

/** 用 7-Zip 從封裝內容中解出單一檔案到指定資料夾。 */
function extractOne(sevenZip, archivePath, innerPath, outDir) {
  const result = spawnSync(sevenZip, ["e", archivePath, `-o${outDir}`, innerPath, "-r", "-y"], { encoding: "utf8", shell: true });
  if (result.status !== 0) throw new Error(`7-Zip 解壓縮失敗（${archivePath} ▸ ${innerPath}）：${result.stderr || result.stdout}`);
}

/** win-unpacked 的 PDFEditor.exe：用 playwright-core 直接連上去做完整的畫面自動化。 */
async function smokeTestDirectExe(exePath, samplePdf, work) {
  const app = await electron.launch({
    executablePath: exePath,
    args: [samplePdf],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", PDFEDITOR_USER_DATA: join(work, "userdata") },
    timeout: 60000,
  });
  const errors = [];
  try {
    const page = await app.firstWindow({ timeout: 30000 });
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

    // 1. 主視窗要真的出現，且已經載入畫面（不是白屏／當掉）
    await page.waitForSelector(".page-canvas, .welcome", { timeout: 30000 });

    // 2. 能開啟 PDF：啟動參數帶的 smoke.pdf 應該已經渲染出頁面
    await page.waitForSelector(".page-canvas", { timeout: 30000 });
    console.log("  ✓ 主視窗出現，PDF 已開啟並渲染");

    // 3. 能匯出 Excel：直接呼叫打包後主程序的 IPC（table:write-xlsx），
    //    這一步會真正載入 exceljs——如果套件沒有被打包進去，這裡會丟出 "Cannot find module 'exceljs'"。
    const rows = [
      [{ kind: "text", text: "姓名" }, { kind: "text", text: "金額" }],
      [{ kind: "text", text: "測試" }, { kind: "number", value: 100, format: "plain" }],
    ];
    const written = await page.evaluate(
      async ({ folder, name, rows }) => window.api.writeTableXlsx(folder, name, rows),
      { folder: work, name: "smoke.xlsx", rows },
    );
    assert.ok(existsSync(written), `應成功寫出 xlsx：${written}`);
    console.log("  ✓ 已成功匯出 Excel（確認 exceljs 在打包後的主程序中可用）");

    // 3b. 能做數位簽章：實際跑過「新增簽章」整個畫面流程，確認 node-forge 在打包、壓縮過的
    //     正式建置中也能正確運作（第 9 項新增的加密套件同樣要通過這個健檢）。
    const pfxPath = join(work, "smoke-cert.pfx");
    {
      const keys = forge.pki.rsa.generateKeyPair(2048);
      const cert = forge.pki.createCertificate();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = "01";
      cert.validity.notBefore = new Date(Date.now() - 86400000);
      cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
      const attrs = [{ name: "commonName", value: "Smoke Test Signer" }];
      cert.setSubject(attrs);
      cert.setIssuer(attrs);
      cert.sign(keys.privateKey, forge.md.sha256.create());
      const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "smoke-pass", { algorithm: "3des" });
      writeFileSync(pfxPath, Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary"));
    }
    await app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send("menu", c), "digital-signature");
    await page.locator(".dialog").waitFor({ timeout: 10000 });
    {
      const box = await page.locator(".dialog").locator("div[style*='cursor: crosshair']").boundingBox();
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 150, box.y + 60);
      await page.mouse.up();
    }
    await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, pfxPath);
    await page.locator(".dialog button", { hasText: "選擇憑證檔" }).click();
    await page.waitForFunction(() => document.querySelector(".dialog")?.textContent?.includes("smoke-cert.pfx"), null, { timeout: 5000 });
    await page.locator(".dialog .field", { hasText: "憑證密碼" }).locator("input").fill("smoke-pass");
    const signedOut = join(work, "smoke-signed.pdf");
    await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, signedOut);
    await page.locator(".dialog .primary", { hasText: "簽署並另存新檔" }).click();
    await page.locator('.dialog:has-text("已完成數位簽章")').waitFor({ timeout: 15000 });
    await page.locator('.dialog:has-text("已完成數位簽章") .primary').click();
    await page.waitForTimeout(300);
    assert.ok(existsSync(signedOut), "應成功另存已簽署的檔案（確認 node-forge 在打包後的正式建置中可用）");
    {
      const doc = mupdf.Document.openDocument(readFileSync(signedOut), "application/pdf").asPDF();
      const sig = doc.getTrailer().get("Root").get("AcroForm").get("Fields").get(0).get("V");
      assert.equal(sig.get("SubFilter").asName(), "adbe.pkcs7.detached", "應產生真正的 PKCS#7 簽章");
    }
    console.log("  ✓ 已成功完成數位簽章（確認 node-forge 在打包後的正式建置中可用）");
    await page.locator(".dialog button", { hasText: /^取消$/ }).click();
    await page.waitForSelector(".dialog", { state: "detached", timeout: 5000 });

    // 3c. 能匯出 Word：直接呼叫打包後主程序的 IPC（doc:write-docx），確認 docx 套件（第 10 項
    //     新增的依賴）在打包、壓縮過的正式建置中也能正確運作，而不是只在開發環境可用。
    const docxOut = join(work, "smoke.docx");
    await page.evaluate(
      async ({ path, pages }) => window.api.writeDocx(path, pages),
      { path: docxOut, pages: [{ hasText: true, lines: [{ text: "Smoke Word Export", bold: true, italic: false }] }] },
    );
    assert.ok(existsSync(docxOut), "應成功寫出 docx");
    console.log("  ✓ 已成功匯出 Word（確認 docx 在打包後的主程序中可用）");

    const relevantErrors = errors.filter((e) => !/Autofill|DevTools|Electron Security Warning|Parameter not found/.test(e));
    assert.deepEqual(relevantErrors, [], `畫面不應有錯誤：\n${relevantErrors.join("\n")}`);

    // 4. 額外靜態驗證：win-unpacked 旁邊的 resources/app.asar 也直接檢查一次封裝內容。
    const asarPath = findAsar(dirname(exePath));
    if (asarPath) {
      assertExceljsPackaged(asarPath);
      console.log(`  ✓ app.asar（${asarPath}）內確認有 node_modules/exceljs`);
    }
  } finally {
    await app.close().catch(() => {});
  }
}

/** 免安裝版（portable）：實際執行這個 exe（確認沒有當掉／噴錯），再靜態檢查解壓縮出來的 app.asar。 */
async function smokeTestPortableExe(exePath, samplePdf, work) {
  const extractDir = join(work, "extracted");
  const child = spawn(exePath, [samplePdf], {
    env: { ...process.env, PORTABLE_EXECUTABLE_DIR: extractDir, PDFEDITOR_USER_DATA: join(work, "userdata") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (d) => (output += d.toString()));
  child.stderr?.on("data", (d) => (output += d.toString()));
  let exited = false;
  let exitInfo = null;
  child.on("exit", (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
  });

  // 給解壓縮＋啟動足夠的時間；這段期間若程序提早當掉會被下面的檢查抓到。
  const waitMs = 25000;
  const start = Date.now();
  while (Date.now() - start < waitMs && !exited) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  try {
    if (exited) {
      throw new Error(`執行檔在啟動階段就結束了（exit code ${exitInfo.code}，signal ${exitInfo.signal}）：\n${output}`);
    }
    assert.ok(!/Cannot find module/i.test(output), `輸出中出現缺少模組的錯誤：\n${output}`);
    console.log("  ✓ 免安裝版啟動後持續執行中，沒有當掉或缺模組的錯誤");

    // 免安裝版實際解壓縮到哪個資料夾並不固定（PORTABLE_EXECUTABLE_DIR 不保證生效），
    // 改用 7-Zip 直接讀取這個 NSIS 自解壓縮 exe 本身的封裝內容（不需要真的執行、也不受
    // 執行階段解壓縮位置影響）。NSIS 外殼本身只放了安裝器邏輯，真正的 App 內容是打包成
    // 另一個巢狀的 .7z（例如 $PLUGINSDIR\app-64.7z），要先把這個巢狀檔案解出來，
    // 再從裡面找出 app.asar 做同樣的靜態檢查。
    const sevenZip = findSevenZip();
    if (!sevenZip) {
      console.warn("  ! 找不到 7-Zip，略過免安裝版封裝內容的靜態檢查（啟動存活檢查已通過）");
    } else {
      const outerEntries = listArchive(sevenZip, exePath);
      let asarEntry = outerEntries.find((p) => /(^|[/\\])app\.asar$/.test(p));
      let searchDir = work;
      let archiveForAsar = exePath;

      if (!asarEntry) {
        const nestedEntry = outerEntries.find((p) => /\.7z$/i.test(p));
        assert.ok(nestedEntry, `在免安裝版封裝內容中找不到 app.asar，也找不到巢狀的 .7z：\n${outerEntries.join("\n")}`);
        const nestedOutDir = join(work, "nested");
        extractOne(sevenZip, exePath, nestedEntry, nestedOutDir);
        const nestedArchive = findByExtension(nestedOutDir, ".7z");
        assert.ok(nestedArchive, `應能從封裝內容解出巢狀的 .7z（${nestedEntry}）`);
        const innerEntries = listArchive(sevenZip, nestedArchive);
        asarEntry = innerEntries.find((p) => /(^|[/\\])app\.asar$/.test(p));
        assert.ok(asarEntry, `巢狀封裝（${nestedArchive}）內也找不到 app.asar：\n${innerEntries.join("\n")}`);
        archiveForAsar = nestedArchive;
        searchDir = join(work, "nested-extracted");
      } else {
        searchDir = join(work, "extracted-static");
      }

      extractOne(sevenZip, archiveForAsar, asarEntry, searchDir);
      const extractedAsar = findAsar(searchDir);
      assert.ok(extractedAsar, `應能從封裝內容解出 app.asar（${asarEntry}）`);
      assertExceljsPackaged(extractedAsar);
      console.log(`  ✓ 免安裝版封裝內容（${asarEntry}）內確認有 node_modules/exceljs`);
    }
  } finally {
    if (!exited) {
      // Windows 下 portable 外殼會再啟動一個子程序，直接殺掉外殼程序本身不夠，需要連同整個程序樹一起結束。
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
      } else {
        child.kill();
      }
    }
  }
}

async function smokeTestOne(exePath) {
  console.log(`▸ 健檢：${exePath}`);
  if (!existsSync(exePath)) throw new Error(`找不到執行檔：${exePath}`);
  if (statSync(exePath).size === 0) throw new Error(`執行檔大小為 0：${exePath}`);

  const work = mkdtempSync(join(tmpdir(), "pdfeditor-smoke-"));
  const samplePdf = join(work, "smoke.pdf");
  makeSamplePdf(samplePdf);

  const isPortable = /portable/i.test(exePath);
  if (isPortable) await smokeTestPortableExe(exePath, samplePdf, work);
  else await smokeTestDirectExe(exePath, samplePdf, work);
}

try {
  for (const exePath of exePaths) await smokeTestOne(exePath);
  console.log("✓ 打包後執行檔健檢全部通過");
} catch (error) {
  console.error("✗ 打包後執行檔健檢失敗：", error);
  process.exitCode = 1;
}
