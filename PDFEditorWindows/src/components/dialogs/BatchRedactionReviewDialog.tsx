import { useState } from "react";
import type { RedactionMatch, RedactionRuleDef } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import {
  type BatchRedactionFileScan, baseName, guard, isBatchCancelRequested, resetBatchCancel, scanBatchRedactionFiles, scanImageTextForRedaction,
  scanWholePagesForRedaction, uncheckedImagePages, uncheckedScannedPages,
} from "../../state/actions";
import { setState } from "../../state/store";
import { alertDialog, Dialog, showModal } from "../Modal";

const SOURCE_LABELS: Record<RedactionMatch["source"], string> = {
  text: "頁面文字",
  annotation: "註解",
  widget: "表單欄位",
  bookmark: "書籤",
  metadata: "文件內容",
  image: "圖片（OCR 辨識）",
  xmp: "文件 XMP 中繼資料",
};

const pageList = (pages: number[]) => pages.map((p) => p + 1).join("、");

/** 描述一個檔案裡還沒檢查的掃描頁；用實際頁數分清是「全部」還是「部分」頁面。 */
function scannedPagesLine(f: BatchRedactionFileScan): string {
  const pages = uncheckedScannedPages(f);
  const allScanned = f.pageCount > 0 && pages.length === f.pageCount;
  if (allScanned) return `${f.name}：全部 ${f.pageCount} 頁是掃描檔`;
  return `${f.name}：第 ${pageList(pages)} 頁是掃描檔（共 ${f.pageCount} 頁）`;
}

function imagePagesLine(f: BatchRedactionFileScan, pages = f.imagePages): string {
  return `${f.name}：第 ${pageList(pages)} 頁`;
}

/** 勾選 OCR 後真正辨識完成的頁面（掃描頁＋有圖片的頁）。 */
function ocrCheckedLine(f: BatchRedactionFileScan): string {
  const done = new Set(f.ocrDonePages ?? []);
  const pages = [...new Set([...f.scannedPages, ...f.imagePages])].filter((p) => done.has(p)).sort((a, b) => a - b);
  return `${f.name}：第 ${pageList(pages)} 頁`;
}

/** 依 checkImages 選項，用 OCR 補查：掃描頁（整頁是圖片）做整頁辨識，有文字層但含圖片的頁面做圖片內文字辨識；命中併入清單。 */
async function augmentWithImageMatches(
  scan: BatchRedactionFileScan[],
  rules: RedactionRuleDef[],
  onProgress?: (done: number, total: number, current: string) => void,
): Promise<void> {
  const targets = scan.filter((f) => !f.error && (f.imagePages.length > 0 || f.scannedPages.length > 0));
  for (const [index, f] of targets.entries()) {
    if (isBatchCancelRequested()) break;
    onProgress?.(index, targets.length, f.name);
    let engineId: number | null = null;
    const failures: string[] = [];
    try {
      const file = await api().readFile(f.path);
      const opened = await engine.open(file.data);
      engineId = opened.id;
      const done = new Set(f.ocrDonePages ?? []);
      if (f.imagePages.length > 0) {
        try {
          const imageMatches = await scanImageTextForRedaction(engineId, f.imagePages, rules);
          f.matches = [...f.matches, ...imageMatches];
          // 被取消時結果可能不完整，不算已檢查
          if (!isBatchCancelRequested()) f.imagePages.forEach((p) => done.add(p));
        } catch (error) {
          failures.push(`圖片內文字 OCR 失敗：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (f.scannedPages.length > 0 && !isBatchCancelRequested()) {
        const whole = await scanWholePagesForRedaction(engineId, f.scannedPages, rules, (page, i, total) =>
          onProgress?.(index, targets.length, `${f.name} 第 ${page + 1} 頁（掃描頁 ${i + 1}/${total}）`),
        );
        f.matches = [...f.matches, ...whole.matches];
        whole.donePages.forEach((p) => done.add(p));
        if (whole.failedPages.length > 0) {
          failures.push(`第 ${pageList(whole.failedPages.map((x) => x.page))} 頁 OCR 失敗：${whole.failedPages[0].reason}`);
        }
      }
      f.ocrDonePages = [...done].sort((a, b) => a - b);
    } catch (error) {
      failures.push(`OCR 無法進行：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (engineId !== null) await engine.close(engineId).catch(() => {});
    }
    f.ocrError = failures.length > 0 ? failures.join("；") : null;
  }
  onProgress?.(targets.length, targets.length, "");
}

const CANCELLED_MESSAGE =
  "已取消：掃描或文字辨識（OCR）沒有完成，所以不顯示不完整的檢查結果，也沒有對任何檔案做變更。需要的話請重新執行一次。";

/**
 * 批次「依規則批次塗黑」：先掃描所有檔案列出命中清單（可逐筆取消勾選）與尚未檢查（沒有文字層）的
 * 頁面，確認後才正式套用；套用後對每個輸出檔重新搜尋一次，回報是否仍有殘留。
 * checkImages 為真時，掃描階段會額外用 OCR 辨識頁面上圖片裡的文字並一併納入命中清單。
 */
export async function runBatchRedact(
  files: string[],
  outputRoot: string,
  rules: RedactionRuleDef[],
  checkImages = false,
): Promise<void> {
  if (!files.length) return;

  resetBatchCancel();
  setState({ progress: { title: "掃描中…", done: 0, total: files.length } });
  const scan = await guard("掃描失敗", () =>
    scanBatchRedactionFiles(files, rules, (done, total, current) =>
      setState({ progress: { title: current ? `掃描中：${current}（${done + 1}/${total}）` : "掃描中…", done, total } }),
    ),
  );
  setState({ progress: null });
  if (!scan) return;
  if (isBatchCancelRequested()) {
    await alertDialog("依規則批次塗黑", CANCELLED_MESSAGE);
    return;
  }

  if (checkImages) {
    const withOcrWork = scan.filter((f) => !f.error && (f.imagePages.length > 0 || f.scannedPages.length > 0));
    if (withOcrWork.length > 0) {
      setState({ progress: { title: "OCR 辨識中…", done: 0, total: withOcrWork.length } });
      await guard("文字辨識（OCR）失敗", () =>
        augmentWithImageMatches(scan, rules, (done, total, current) =>
          setState({ progress: { title: current ? `OCR 辨識中：${current}（${done + 1}/${total}）` : "OCR 辨識中…", done, total } }),
        ),
      );
      setState({ progress: null });
      if (isBatchCancelRequested()) {
        await alertDialog("依規則批次塗黑", CANCELLED_MESSAGE);
        return;
      }
    }
  }

  const openable = scan.filter((f) => !f.error);
  const errored = scan.filter((f) => f.error);
  const scannedOnly = openable.filter((f) => uncheckedScannedPages(f).length > 0);
  const withImagePages = openable.filter((f) => uncheckedImagePages(f).length > 0);
  const ocrChecked = openable.filter((f) => (f.ocrDonePages?.length ?? 0) > 0);
  const ocrFailed = openable.filter((f) => f.ocrError);
  const totalMatches = scan.reduce((n, f) => n + f.matches.length, 0);

  if (totalMatches === 0) {
    const allScannedUnchecked =
      scannedOnly.length > 0 && openable.every((f) => f.pageCount > 0 && uncheckedScannedPages(f).length === f.pageCount);
    const lines: string[] = [];
    if (allScannedUnchecked) {
      lines.push(
        checkImages
          ? "所有檔案的所有頁面都是掃描檔，而且文字辨識（OCR）沒有完成，尚未檢查內容是否有符合規則的資料——不是「沒有找到」："
          : "所有檔案的所有頁面都是掃描檔，尚未檢查內容是否有符合規則的資料——不是「沒有找到」，請勾選「也用文字辨識（OCR）檢查」再重新掃描：",
        "",
        ...scannedOnly.map(scannedPagesLine),
      );
    } else {
      lines.push("掃描所有可開啟的檔案後沒有找到符合規則的內容，不會做任何變更。");
      if (scannedOnly.length > 0) {
        lines.push(
          "",
          checkImages
            ? "以下檔案有掃描頁沒有辨識完成，尚未檢查（不是「沒有找到」）："
            : "以下檔案有頁面是掃描檔、尚未檢查，請勾選「也用文字辨識（OCR）檢查」再重新掃描一次：",
          ...scannedOnly.map(scannedPagesLine),
        );
      }
    }
    if (checkImages && ocrChecked.length > 0) {
      lines.push("", "以下頁面已用 OCR 辨識並檢查過，沒有找到符合規則的內容（辨識結果可能有誤差，請人工覆核）：", ...ocrChecked.map(ocrCheckedLine));
    }
    if (withImagePages.length > 0) {
      lines.push(
        "",
        checkImages
          ? "以下檔案頁面上的圖片，圖片內文字 OCR 沒有完成，尚未檢查："
          : "以下檔案的頁面上還有圖片，圖片內文字尚未檢查（可勾選「也用文字辨識檢查圖片內文字」再重新掃描）：",
        ...withImagePages.map((f) => imagePagesLine(f, uncheckedImagePages(f))),
      );
    }
    if (ocrFailed.length > 0) lines.push("", "OCR 發生問題：", ...ocrFailed.map((f) => `${f.name}：${f.ocrError}`));
    if (errored.length > 0) lines.push("", "以下檔案需要密碼或無法開啟，已略過：", ...errored.map((f) => `${f.name}：${f.error}`));
    await alertDialog("依規則批次塗黑", lines.join("\n"));
    return;
  }

  const selection = await showModal<Map<string, RedactionMatch[]> | null>((done) => (
    <BatchRedactionReviewDialog scan={scan} checkImages={checkImages} done={done} />
  ));
  if (!selection) return;

  resetBatchCancel();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "").replace(/(\d{8})(\d{4})/, "$1-$2");
  const outDir = await guard("無法建立輸出資料夾", () => api().ensureFolder(outputRoot, `依規則批次塗黑 ${stamp}`));
  if (!outDir) return;

  const targets = scan.filter((f) => !f.error && (selection.get(f.path)?.length ?? 0) > 0);
  let ok = 0;
  let cancelled = 0;
  const problems: string[] = [];
  const residual: string[] = [];
  let anyImageMatchApplied = false;
  setState({ progress: { title: "批次塗黑中…", done: 0, total: targets.length } });
  try {
    for (const [index, f] of targets.entries()) {
      if (isBatchCancelRequested()) {
        cancelled = targets.length - index;
        problems.push(`已取消，剩餘 ${cancelled} 個檔案未處理`);
        break;
      }
      setState({ progress: { title: `處理中：${f.name}（${index + 1}/${targets.length}）`, done: index, total: targets.length } });
      const chosen = selection.get(f.path) ?? [];
      if (chosen.some((m) => m.source === "image")) anyImageMatchApplied = true;
      let engineId: number | null = null;
      try {
        const file = await api().readFile(f.path);
        const opened = await engine.open(file.data);
        engineId = opened.id;
        await engine.applyRedactionMatches(engineId, chosen);
        const data = await engine.save(engineId, {});
        await api().writeFiles(outDir, [{ name: `${f.name.replace(/\.pdf$/i, "")}.pdf`, data }]);
        const verify = await engine.open(data);
        const after = await engine.findRedactionMatches(verify.id, rules);
        const stillThere = after.matches.filter((m) => chosen.some((c) => c.source === m.source && c.page === m.page && c.ruleId === m.ruleId && c.text === m.text));
        if (stillThere.length) residual.push(`${f.name}：重新搜尋後仍有 ${stillThere.length} 筆相符內容`);
        await engine.close(verify.id).catch(() => {});
        ok++;
      } catch (error) {
        problems.push(`${f.name}：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (engineId !== null) await engine.close(engineId).catch(() => {});
      }
    }
  } finally {
    setState({ progress: null });
  }

  for (const f of scan) {
    if (f.error) continue;
    if (targets.includes(f)) continue;
    if (f.matches.length === 0) {
      problems.push(uncheckedScannedPages(f).length > 0 ? `${f.name}：掃描檔，尚未檢查，已略過` : `${f.name}：沒有找到相符內容，已略過`);
    } else {
      problems.push(`${f.name}：已取消全部命中，已略過`);
    }
  }
  if (errored.length > 0) problems.push(...errored.map((f) => `${f.name}：${f.error}`));

  const lines = [`完成 ${ok} 個檔案，已存到「${baseName(outDir)}」資料夾。`];
  if (cancelled) lines.push(`已取消，${cancelled} 個檔案未處理`);
  if (anyImageMatchApplied) {
    lines.push(
      "",
      "⚠ 部分塗黑範圍來自圖片內文字的 OCR 辨識，辨識結果可能有誤差而認錯字（例如把「機密專案」認成「機密專對」導致漏塗），輸出後請人工覆核。",
    );
  }
  if (scannedOnly.length) {
    lines.push(
      "",
      checkImages
        ? "以下檔案有掃描頁沒有辨識完成，尚未檢查，這些頁面沒有被塗黑，請人工處理或重新執行："
        : "以下檔案有頁面是掃描檔、尚未檢查，請勾選「也用文字辨識（OCR）檢查」後重新執行一次：",
      ...scannedOnly.map(scannedPagesLine),
    );
  }
  if (withImagePages.length) {
    lines.push("", "以下檔案的頁面上還有圖片，圖片內文字尚未檢查：", ...withImagePages.map((f) => imagePagesLine(f, uncheckedImagePages(f))));
  }
  if (ocrFailed.length > 0) lines.push("", "OCR 發生問題：", ...ocrFailed.map((f) => `${f.name}：${f.ocrError}`));
  if (residual.length) lines.push("", "⚠ 套用後重新搜尋仍有殘留，請人工確認：", ...residual);
  if (problems.length) lines.push("", ...problems.slice(0, 12));
  if (problems.length > 12) lines.push(`…等共 ${problems.length} 項`);
  await alertDialog("批次處理結果", lines.join("\n"));
}

function BatchRedactionReviewDialog({
  scan,
  checkImages,
  done,
}: {
  scan: BatchRedactionFileScan[];
  checkImages: boolean;
  done: (value: Map<string, RedactionMatch[]> | null) => void;
}) {
  const [checked, setChecked] = useState<Set<string>>(() => {
    const all = new Set<string>();
    for (const f of scan) f.matches.forEach((_, i) => all.add(`${f.path}::${i}`));
    return all;
  });

  const scannedOnly = scan.filter((f) => !f.error && uncheckedScannedPages(f).length > 0);
  const withImagePages = scan.filter((f) => !f.error && uncheckedImagePages(f).length > 0);
  const ocrChecked = scan.filter((f) => !f.error && (f.ocrDonePages?.length ?? 0) > 0);
  const ocrFailed = scan.filter((f) => !f.error && f.ocrError);
  const totalChecked = checked.size;

  const toggle = (key: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const confirm = () => {
    const selection = new Map<string, RedactionMatch[]>();
    for (const f of scan) {
      const chosen = f.matches.filter((_, i) => checked.has(`${f.path}::${i}`));
      if (chosen.length) selection.set(f.path, chosen);
    }
    done(selection);
  };

  return (
    <Dialog
      title={`依規則批次塗黑 — 共找到 ${scan.reduce((n, f) => n + f.matches.length, 0)} 筆`}
      onCancel={() => done(null)}
      confirmText={`套用選取的 ${totalChecked} 筆`}
      confirmDisabled={totalChecked === 0}
      onConfirm={confirm}
      width={760}
    >
      {scannedOnly.length > 0 && (
        <p className="warning">
          以下檔案有頁面沒有文字層，是掃描檔，尚未檢查（這些頁面不會被塗黑）：{scannedOnly.map(scannedPagesLine).join("； ")}。
          {checkImages ? "文字辨識（OCR）沒有完成，可重新執行一次。" : "請勾選「也用文字辨識（OCR）檢查」再重新掃描一次。"}
        </p>
      )}
      {withImagePages.length > 0 && (
        <p className="warning">
          以下檔案的頁面上還有圖片，圖片內文字尚未檢查：{withImagePages.map((f) => imagePagesLine(f, uncheckedImagePages(f))).join("； ")}
        </p>
      )}
      {ocrChecked.length > 0 && (
        <p className="hint">
          已用 OCR 辨識並檢查：{ocrChecked.map(ocrCheckedLine).join("； ")}（辨識結果可能有誤差，請人工覆核）
        </p>
      )}
      {ocrFailed.length > 0 && (
        <p className="warning">OCR 發生問題：{ocrFailed.map((f) => `${f.name}：${f.ocrError}`).join("； ")}</p>
      )}
      <div className="redaction-list" style={{ maxHeight: 420 }}>
        {scan.map((f) =>
          f.matches.map((m, i) => {
            const key = `${f.path}::${i}`;
            return (
              <div key={key} className="redaction-row" onClick={() => toggle(key)}>
                <input type="checkbox" checked={checked.has(key)} onChange={() => toggle(key)} onClick={(e) => e.stopPropagation()} />
                <span className="redaction-row-body">
                  <strong>{m.text}</strong>
                  <span className="muted small">
                    {f.name} · {SOURCE_LABELS[m.source]}
                    {m.page !== null ? ` · 第 ${m.page + 1} 頁` : ""} · {m.ruleLabel}
                  </span>
                  {m.context && <span className="muted small redaction-context">{m.context}</span>}
                </span>
              </div>
            );
          }),
        )}
        {scan.filter((f) => f.error).map((f) => (
          <div key={f.path} className="redaction-row">
            <span className="redaction-row-body">
              <strong>{f.name}</strong>
              <span className="muted small">{f.error}，套用時會略過</span>
            </span>
          </div>
        ))}
      </div>
      <p className="hint">套用後會從每個檔案永久移除勾選的內容，無法復原；套用後會對輸出檔重新搜尋一次確認是否仍有殘留。</p>
    </Dialog>
  );
}
