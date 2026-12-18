import { useEffect, useRef, useState } from "react";
import { REDACTION_PRESETS, type RedactionPresetId } from "../../engine/redaction";
import type { RedactionMatch, RedactionRuleDef, RedactionScanResult } from "../../engine/types";
import { engine } from "../../lib/engine";
import { alertDialog } from "../Modal";
import { mutate } from "../../state/actions";
import type { DocTab } from "../../state/store";
import { Dialog } from "../Modal";

type Done = (value: void) => void;

const SOURCE_LABELS: Record<RedactionMatch["source"], string> = {
  text: "頁面文字",
  annotation: "註解",
  widget: "表單欄位",
  bookmark: "書籤",
  metadata: "文件內容",
  image: "圖片（OCR 辨識）",
  xmp: "文件 XMP 中繼資料",
};

/** 依規則批次塗黑：先掃描出所有命中位置，逐筆確認後才套用（頁面文字為永久移除，其餘來源直接清除）。 */
export function RedactionDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const [presets, setPresets] = useState<Set<RedactionPresetId>>(new Set());
  const [keywords, setKeywords] = useState("");
  const [customPattern, setCustomPattern] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<RedactionScanResult | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const togglePreset = (id: RedactionPresetId) => {
    setPresets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const buildRules = (): RedactionRuleDef[] => {
    const rules: RedactionRuleDef[] = [];
    for (const p of REDACTION_PRESETS) if (presets.has(p.id)) rules.push({ id: `preset-${p.id}`, kind: "preset", presetId: p.id, label: p.label });
    keywords
      .split(/[,\n，、]/)
      .map((k) => k.trim())
      .filter(Boolean)
      .forEach((k, i) => rules.push({ id: `kw-${i}`, kind: "keyword", keyword: k, label: `關鍵字「${k}」` }));
    if (customPattern.trim()) rules.push({ id: "custom", kind: "regex", pattern: customPattern.trim(), label: "自訂規則" });
    return rules;
  };

  const hasRules = presets.size > 0 || keywords.trim().length > 0 || customPattern.trim().length > 0;

  const validateCustom = (pattern: string) => {
    if (!pattern.trim()) {
      setCustomError(null);
      return;
    }
    try {
      new RegExp(pattern);
      setCustomError(null);
    } catch (e) {
      setCustomError(e instanceof Error ? e.message : "正規表達式格式錯誤");
    }
  };

  const scan = async () => {
    const rules = buildRules();
    if (!rules.length || customError) return;
    setScanning(true);
    try {
      const res = await engine.findRedactionMatches(tab.engineId, rules);
      setResult(res);
      setChecked(new Set(res.matches.map((m) => m.id)));
      setSelectedId(res.matches[0]?.id ?? null);
    } finally {
      setScanning(false);
    }
  };

  const toggleChecked = (id: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const apply = async () => {
    if (!result) return;
    const toApply = result.matches.filter((m) => checked.has(m.id));
    if (!toApply.length) {
      done();
      return;
    }
    setApplying(true);
    try {
      await mutate("套用塗黑失敗", async (t) => {
        await engine.applyRedactionMatches(t.engineId, toApply);
      });
      const rules = buildRules();
      const after = await engine.findRedactionMatches(tab.engineId, rules);
      const stillThere = after.matches.filter((m) =>
        toApply.some((a) => a.source === m.source && a.page === m.page && a.ruleId === m.ruleId && a.text === m.text),
      );
      done();
      const lines = [`已套用 ${toApply.length} 筆。`];
      lines.push(stillThere.length === 0 ? "重新搜尋確認：已找不到相同的命中內容。" : `注意：重新搜尋後仍有 ${stillThere.length} 筆相符內容，請再次確認。`);
      await alertDialog("批次塗黑完成", lines.join("\n"));
    } finally {
      setApplying(false);
    }
  };

  const selected = result?.matches.find((m) => m.id === selectedId) ?? null;

  if (!result) {
    return (
      <Dialog title="依規則批次塗黑" onCancel={() => done()} confirmText={scanning ? "掃描中…" : "開始掃描"} confirmDisabled={!hasRules || !!customError || scanning} onConfirm={scan} width={560}>
        <p className="hint">選擇要尋找的內建樣式、輸入關鍵字或自訂正規表達式，掃描後會先列出所有命中位置，確認後才會套用。</p>
        <div className="field">
          <span>內建樣式</span>
        </div>
        {REDACTION_PRESETS.map((p) => (
          <label key={p.id} className="check">
            <input type="checkbox" checked={presets.has(p.id)} onChange={() => togglePreset(p.id)} />
            <span>
              <strong>{p.label}</strong> <span className="muted small">{p.hint}</span>
            </span>
          </label>
        ))}
        <label className="field">
          <span>關鍵字（可多個，以逗號或換行分隔）</span>
          <textarea rows={2} value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="例如：機密, 內部文件" />
        </label>
        <label className="field">
          <span>自訂正規表達式</span>
          <input value={customPattern} onChange={(e) => { setCustomPattern(e.target.value); validateCustom(e.target.value); }} placeholder="例如 CASE-\\d{4}-\\d{3}" />
        </label>
        {customError && <p className="error">正規表達式錯誤：{customError}</p>}
      </Dialog>
    );
  }

  return (
    <Dialog
      title={`依規則批次塗黑 — 找到 ${result.matches.length} 筆`}
      onCancel={() => done()}
      confirmText={applying ? "套用中…" : `套用選取的 ${checked.size} 筆`}
      confirmDisabled={applying || checked.size === 0}
      onConfirm={apply}
      width={720}
      extraButtons={<button onClick={() => setResult(null)}>重新設定規則</button>}
    >
      {result.scannedPages.length > 0 && (
        <p className="warning">
          第 {result.scannedPages.map((p) => p + 1).join("、")} 頁沒有文字層，這幾頁是掃描檔，尚未檢查。請先做文字辨識（OCR）後再掃描，才能找到這些頁面上的內容。
        </p>
      )}
      {result.matches.length === 0 ? (
        <p className="hint">沒有找到符合規則的內容。</p>
      ) : (
        <div className="redaction-layout">
          <div className="redaction-list">
            {result.matches.map((m) => (
              <div key={m.id} className={`redaction-row ${selectedId === m.id ? "active" : ""}`} onClick={() => setSelectedId(m.id)}>
                <input type="checkbox" checked={checked.has(m.id)} onChange={() => toggleChecked(m.id)} onClick={(e) => e.stopPropagation()} />
                <span className="redaction-row-body">
                  <strong>{m.text}</strong>
                  <span className="muted small">
                    {SOURCE_LABELS[m.source]}
                    {m.page !== null ? ` · 第 ${m.page + 1} 頁` : ""} · {m.ruleLabel}
                  </span>
                  {m.context && <span className="muted small redaction-context">{m.context}</span>}
                </span>
              </div>
            ))}
          </div>
          <div className="redaction-preview">
            {selected ? <RedactionPreview tab={tab} match={selected} /> : <p className="hint">點選左側項目以預覽</p>}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function RedactionPreview({ tab, match }: { tab: DocTab; match: RedactionMatch }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const previewWidth = 320;
  const pageInfo = match.page !== null ? tab.info.pages[match.page] : null;

  useEffect(() => {
    if (match.page === null || !pageInfo) return;
    let cancelled = false;
    const scale = (previewWidth * (window.devicePixelRatio || 1)) / pageInfo.width;
    engine
      .render(tab.engineId, match.page, scale)
      .then((result) => {
        const canvas = ref.current;
        if (cancelled || !canvas) return;
        canvas.width = result.width;
        canvas.height = result.height;
        canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height), 0, 0);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tab.engineId, tab.revision, match.page, pageInfo]);

  if (match.page === null || !pageInfo) {
    return <p className="hint">這筆命中不在頁面上（{SOURCE_LABELS[match.source]}），沒有頁面預覽。</p>;
  }
  const scale = previewWidth / pageInfo.width;
  const height = pageInfo.height * scale;
  return (
    <div className="redaction-preview-page" style={{ width: previewWidth, height }}>
      <canvas ref={ref} style={{ width: previewWidth, height }} />
      {match.rect && (
        <svg className="redaction-preview-overlay" width={previewWidth} height={height} viewBox={`0 0 ${previewWidth} ${height}`}>
          <rect
            x={match.rect[0] * scale - 2}
            y={match.rect[1] * scale - 2}
            width={(match.rect[2] - match.rect[0]) * scale + 4}
            height={(match.rect[3] - match.rect[1]) * scale + 4}
          />
        </svg>
      )}
    </div>
  );
}
