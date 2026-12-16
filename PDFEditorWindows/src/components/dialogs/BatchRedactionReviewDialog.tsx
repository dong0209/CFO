import { useState } from "react";
import type { RedactionMatch, RedactionRuleDef } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import {
  type BatchRedactionFileScan, baseName, guard, isBatchCancelRequested, resetBatchCancel, scanBatchRedactionFiles,
} from "../../state/actions";
import { setState } from "../../state/store";
import { alertDialog, Dialog, showModal } from "../Modal";

const SOURCE_LABELS: Record<RedactionMatch["source"], string> = {
  text: "頁面文字",
  annotation: "註解",
  widget: "表單欄位",
  bookmark: "書籤",
  metadata: "文件內容",
};

function scannedPagesLine(f: BatchRedactionFileScan): string {
  return `${f.name}：第 ${f.scannedPages.map((p) => p + 1).join("、")} 頁`;
}

/**
 * 批次「依規則批次塗黑」：先掃描所有檔案列出命中清單（可逐筆取消勾選）與尚未檢查（沒有文字層）的
 * 頁面，確認後才正式套用；套用後對每個輸出檔重新搜尋一次，回報是否仍有殘留。
 */
export async function runBatchRedact(files: string[], outputRoot: string, rules: RedactionRuleDef[]): Promise<void> {
  if (!files.length) return;
  const scan = await guard("掃描失敗", () => scanBatchRedactionFiles(files, rules));
  if (!scan) return;

  const openable = scan.filter((f) => !f.error);
  const scannedOnly = openable.filter((f) => f.scannedPages.length > 0);
  const totalMatches = scan.reduce((n, f) => n + f.matches.length, 0);

  if (totalMatches === 0) {
    const allScannedUnchecked = scannedOnly.length > 0 && openable.every((f) => f.matches.length === 0);
    const lines = allScannedUnchecked
      ? ["所有頁面都是掃描檔，尚未檢查內容是否有符合規則的資料——不是「沒有找到」，請先做文字辨識（OCR）再重新掃描：", "", ...scannedOnly.map(scannedPagesLine)]
      : scannedOnly.length > 0
        ? ["掃描所有檔案後沒有找到符合規則的內容，不會做任何變更。", "", "以下頁面是掃描檔、尚未檢查，建議先做文字辨識（OCR）再重新掃描：", ...scannedOnly.map(scannedPagesLine)]
        : ["掃描所有檔案後沒有找到符合規則的內容，不會做任何變更。"];
    await alertDialog("依規則批次塗黑", lines.join("\n"));
    return;
  }

  const selection = await showModal<Map<string, RedactionMatch[]> | null>((done) => <BatchRedactionReviewDialog scan={scan} done={done} />);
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
    if (f.error) problems.push(`${f.name}：${f.error}`);
    else if (!targets.includes(f)) problems.push(`${f.name}：沒有勾選要套用的命中，已略過`);
  }

  const lines = [`完成 ${ok} 個檔案，已存到「${baseName(outDir)}」資料夾。`];
  if (cancelled) lines.push(`已取消，${cancelled} 個檔案未處理`);
  if (scannedOnly.length) lines.push("", "以下頁面是掃描檔、尚未檢查，建議先做文字辨識（OCR）後重新執行一次：", ...scannedOnly.map(scannedPagesLine));
  if (residual.length) lines.push("", "⚠ 套用後重新搜尋仍有殘留，請人工確認：", ...residual);
  if (problems.length) lines.push("", ...problems.slice(0, 12));
  if (problems.length > 12) lines.push(`…等共 ${problems.length} 項`);
  await alertDialog("批次處理結果", lines.join("\n"));
}

function BatchRedactionReviewDialog({ scan, done }: { scan: BatchRedactionFileScan[]; done: (value: Map<string, RedactionMatch[]> | null) => void }) {
  const [checked, setChecked] = useState<Set<string>>(() => {
    const all = new Set<string>();
    for (const f of scan) f.matches.forEach((_, i) => all.add(`${f.path}::${i}`));
    return all;
  });

  const scannedOnly = scan.filter((f) => !f.error && f.scannedPages.length > 0);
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
          以下頁面沒有文字層，是掃描檔，尚未檢查：{scannedOnly.map(scannedPagesLine).join("； ")}。建議先做文字辨識（OCR）再重新掃描一次。
        </p>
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
