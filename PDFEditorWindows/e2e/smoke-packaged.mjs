// 打包後的實際執行檔健檢：驗證安裝後／免安裝版的 exe 真的能啟動、開啟 PDF、匯出 Excel。
// 目的是抓出「開發環境能跑，但打包後缺套件（例如 exceljs 放在 devDependencies）導致一啟動就當掉」這類問題，
// 不能只靠 `npm run build` 或開發模式的 e2e 測試，因為那些都還是在完整的 node_modules 底下執行。
// 用法：node e2e/smoke-packaged.mjs <exe路徑1> [<exe路徑2> ...]
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mupdf from "mupdf";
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

async function smokeTestOne(exePath) {
  console.log(`▸ 健檢：${exePath}`);
  if (!existsSync(exePath)) throw new Error(`找不到執行檔：${exePath}`);

  const work = mkdtempSync(join(tmpdir(), "pdfeditor-smoke-"));
  const samplePdf = join(work, "smoke.pdf");
  makeSamplePdf(samplePdf);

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
    const xlsxPath = join(work, "smoke.xlsx");
    const rows = [
      [{ kind: "text", text: "姓名" }, { kind: "text", text: "金額" }],
      [{ kind: "text", text: "測試" }, { kind: "number", value: 100, format: "plain" }],
    ];
    const written = await page.evaluate(
      async ({ folder, name, rows }) => window.api.writeTableXlsx(folder, name, rows),
      { folder: work, name: "smoke.xlsx", rows },
    );
    assert.ok(existsSync(written), `應成功寫出 xlsx：${written}`);
    assert.ok(existsSync(xlsxPath) || existsSync(written), "xlsx 檔案應存在");
    console.log("  ✓ 已成功匯出 Excel（確認 exceljs 在打包後的主程序中可用）");

    const relevantErrors = errors.filter((e) => !/Autofill|DevTools|Electron Security Warning/.test(e));
    assert.deepEqual(relevantErrors, [], `畫面不應有錯誤：\n${relevantErrors.join("\n")}`);
  } finally {
    await app.close().catch(() => {});
  }
}

try {
  for (const exePath of exePaths) await smokeTestOne(exePath);
  console.log("✓ 打包後執行檔健檢全部通過");
} catch (error) {
  console.error("✗ 打包後執行檔健檢失敗：", error);
  process.exitCode = 1;
}
