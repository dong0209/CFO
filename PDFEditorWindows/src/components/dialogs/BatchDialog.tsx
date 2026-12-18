import { useEffect, useState } from "react";
import { REDACTION_PRESETS, type RedactionPresetId } from "../../engine/redaction";
import type { CompressLevel, ImageFormat, RedactionRuleDef } from "../../engine/types";
import { api } from "../../lib/api";
import type { OcrLanguage } from "../../lib/ocr";
import { OCR_LANGUAGES, lastOcrLanguage } from "../../lib/ocr";
import { type BatchOp, baseName, runBatch } from "../../state/actions";
import { runBatchRedact } from "./BatchRedactionReviewDialog";
import { hexToRgb } from "../../state/store";
import { Dialog } from "../Modal";

type Done = (value: void) => void;

type OpKind = BatchOp["kind"];

const OPS: Array<{ id: OpKind; label: string; hint: string }> = [
  { id: "remove-security", label: "移除密碼與限制", hint: "輸出沒有密碼、沒有權限限制的版本（受密碼保護而打不開的檔案會略過）" },
  { id: "compress", label: "壓縮檔案大小", hint: "把較大的影像降低解析度並重新壓縮" },
  { id: "watermark", label: "加入浮水印", hint: "在每一頁加上文字浮水印" },
  { id: "page-numbers", label: "加入頁碼", hint: "在每一頁下方加上頁碼" },
  { id: "images", label: "轉為圖片", hint: "每一頁輸出成一張 PNG 或 JPEG" },
  { id: "ocr", label: "文字辨識（OCR）", hint: "讓掃描檔可以搜尋、選取文字" },
  { id: "split-bookmark", label: "依書籤分割", hint: "依每份文件最上層的書籤切成多個檔案" },
  { id: "stamp", label: "批次蓋章", hint: "把印章庫中選定的印章蓋到每個檔案所有頁面的右下角" },
  { id: "redact", label: "依規則批次塗黑", hint: "掃描所有檔案、確認命中數量後，永久移除符合規則的內容" },
  { id: "table-extract", label: "表格擷取成 Excel", hint: "每個檔案輸出對應的 .xlsx 與 .csv" },
  { id: "merge-files", label: "合併成一份", hint: "把所有檔案依資料夾列出的順序合併成單一 PDF" },
  { id: "merge-book-files", label: "合併成冊", hint: "合併並加上封面、分隔頁、目錄與連續頁碼" },
];

const COMPRESS_LABELS: Array<[CompressLevel, string]> = [
  ["low", "低（畫質優先）"],
  ["medium", "中（平衡）"],
  ["high", "高（檔案最小）"],
];

/** 批次處理：對整個資料夾的 PDF 執行同一項操作。 */
export function BatchDialog({ done }: { done: Done }) {
  const [sourceFolder, setSourceFolder] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const [outputRoot, setOutputRoot] = useState<string | null>(null);
  const [op, setOp] = useState<OpKind>("remove-security");
  // 子選項
  const [level, setLevel] = useState<CompressLevel>("medium");
  const [watermarkText, setWatermarkText] = useState("機密");
  const [template, setTemplate] = useState("{n} / {total}");
  const [startAt, setStartAt] = useState(1);
  const [continuous, setContinuous] = useState(false);
  const [format, setFormat] = useState<ImageFormat>("png");
  const [dpi, setDpi] = useState(150);
  const [language, setLanguage] = useState<OcrLanguage>(lastOcrLanguage());
  const [stamps, setStamps] = useState<Array<{ id: string; data: Uint8Array; url: string }>>([]);
  const [stampId, setStampId] = useState<string | null>(null);
  const [stampOpacity, setStampOpacity] = useState(90);
  const [stampAngle, setStampAngle] = useState(0);
  const [presets, setPresets] = useState<Set<RedactionPresetId>>(new Set());
  const [keywords, setKeywords] = useState("");
  const [customPattern, setCustomPattern] = useState("");
  const [checkImages, setCheckImages] = useState(false);
  const [mergeName, setMergeName] = useState("合併文件");
  const [bookCover, setBookCover] = useState(false);
  const [bookDividers, setBookDividers] = useState(true);
  const [bookToc, setBookToc] = useState(true);
  const [bookPageNumbers, setBookPageNumbers] = useState(true);

  useEffect(() => {
    if (op !== "stamp") return;
    api().stamps.list().then((list) => {
      setStamps(list.map((s) => ({ id: s.id, data: s.data, url: URL.createObjectURL(new Blob([s.data as BlobPart], { type: "image/png" })) })));
    });
  }, [op]);

  const pickSource = async () => {
    const folder = await api().chooseFolder("選擇要批次處理的資料夾");
    if (!folder) return;
    const found = await api().listPdfs(folder).catch(() => []);
    setSourceFolder(folder);
    setFiles(found);
    if (!outputRoot) setOutputRoot(folder);
  };

  const pickOutput = async () => {
    const folder = await api().chooseFolder("選擇輸出資料夾");
    if (folder) setOutputRoot(folder);
  };

  const redactionRules = (): RedactionRuleDef[] => {
    const rules: RedactionRuleDef[] = [];
    for (const p of REDACTION_PRESETS) if (presets.has(p.id)) rules.push({ id: `preset-${p.id}`, kind: "preset", presetId: p.id, label: p.label });
    keywords.split(/[,\n，、]/).map((k) => k.trim()).filter(Boolean).forEach((k, i) => rules.push({ id: `kw-${i}`, kind: "keyword", keyword: k, label: `關鍵字「${k}」` }));
    if (customPattern.trim()) rules.push({ id: "custom", kind: "regex", pattern: customPattern.trim(), label: "自訂規則" });
    return rules;
  };

  const build = (): BatchOp => {
    switch (op) {
      case "compress":
        return { kind: "compress", level };
      case "watermark":
        return { kind: "watermark", options: { text: watermarkText || "機密", fontSize: 48, color: hexToRgb("#e03131"), opacity: 0.25, angle: 45 } };
      case "page-numbers":
        return { kind: "page-numbers", options: { template: template || "{n}", startAt, position: "bottomCenter", fontSize: 10, color: hexToRgb("#000000"), margin: 28 }, continuous };
      case "images":
        return { kind: "images", format, dpi };
      case "ocr":
        return { kind: "ocr", language };
      case "split-bookmark":
        return { kind: "split-bookmark" };
      case "stamp": {
        const stamp = stamps.find((s) => s.id === stampId);
        return { kind: "stamp", data: stamp?.data ?? new Uint8Array(), opacity: stampOpacity / 100, angle: stampAngle };
      }
      case "redact":
        return { kind: "redact", rules: redactionRules() };
      case "table-extract":
        return { kind: "table-extract" };
      case "merge-files":
        return { kind: "merge-files", outputName: mergeName };
      case "merge-book-files":
        return { kind: "merge-book-files", outputName: mergeName, options: { cover: bookCover, coverTitle: mergeName, dividers: bookDividers, toc: bookToc, pageNumbers: bookPageNumbers } };
      default:
        return { kind: "remove-security" };
    }
  };

  const ready =
    files.length > 0 &&
    !!outputRoot &&
    (op !== "watermark" || watermarkText.trim().length > 0) &&
    (op !== "stamp" || !!stampId) &&
    (op !== "redact" || redactionRules().length > 0) &&
    ((op !== "merge-files" && op !== "merge-book-files") || mergeName.trim().length > 0);

  return (
    <Dialog
      title="批次處理"
      onCancel={() => done()}
      confirmText="開始處理"
      confirmDisabled={!ready}
      onConfirm={() => {
        done();
        const built = build();
        if (built.kind === "redact") runBatchRedact(files, outputRoot!, built.rules, checkImages);
        else runBatch(files, outputRoot!, built);
      }}
      width={560}
    >
      <div className="field">
        <span>來源資料夾</span>
        <button onClick={pickSource}>{sourceFolder ? baseName(sourceFolder) : "選擇資料夾…"}</button>
      </div>
      {sourceFolder && <p className="hint">找到 {files.length} 個 PDF 檔案{files.length === 0 ? "（此資料夾沒有 PDF）" : ""}</p>}

      <div className="field">
        <span>操作</span>
      </div>
      {OPS.map((o) => (
        <label key={o.id} className="radio">
          <input type="radio" name="batch-op" checked={op === o.id} onChange={() => setOp(o.id)} />
          <span>
            <strong>{o.label}</strong>
            <br />
            <span className="muted small">{o.hint}</span>
          </span>
        </label>
      ))}

      {op === "compress" && (
        <label className="field">
          <span>壓縮強度</span>
          <select value={level} onChange={(e) => setLevel(e.target.value as CompressLevel)}>
            {COMPRESS_LABELS.map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        </label>
      )}
      {op === "watermark" && (
        <label className="field">
          <span>浮水印文字</span>
          <input value={watermarkText} onChange={(e) => setWatermarkText(e.target.value)} />
        </label>
      )}
      {op === "page-numbers" && (
        <>
          <label className="field">
            <span>頁碼樣板</span>
            <input value={template} onChange={(e) => setTemplate(e.target.value)} placeholder="{n} / {total}" />
          </label>
          <p className="hint">
            {"{n}"}（{"{n:4}"} 可補零）、{"{total}"}、{"{date}"}、{"{filename}"} 皆可使用；其餘文字為前綴／後綴。
          </p>
          <label className="field">
            <span>起始頁碼</span>
            <input type="number" min={0} value={startAt} onChange={(e) => setStartAt(Number(e.target.value) || 0)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={continuous} onChange={(e) => setContinuous(e.target.checked)} />
            跨檔案連續編號（依下方列出的檔案順序接續頁碼，而不是每個檔案都從起始頁碼重新算起）
          </label>
        </>
      )}
      {op === "images" && (
        <>
          <label className="field">
            <span>格式</span>
            <select value={format} onChange={(e) => setFormat(e.target.value as ImageFormat)}>
              <option value="png">PNG</option>
              <option value="jpeg">JPEG</option>
            </select>
          </label>
          <label className="field">
            <span>解析度（dpi）</span>
            <input type="number" min={72} max={600} value={dpi} onChange={(e) => setDpi(Math.min(600, Math.max(72, Number(e.target.value) || 150)))} />
          </label>
        </>
      )}
      {op === "ocr" && (
        <label className="field">
          <span>語言</span>
          <select value={language} onChange={(e) => setLanguage(e.target.value as OcrLanguage)}>
            {OCR_LANGUAGES.map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        </label>
      )}
      {op === "split-bookmark" && <p className="hint">每個檔案依最上層書籤的頁面切成多個檔案；沒有書籤的檔案會整份輸出成一個檔案。</p>}
      {op === "stamp" && (
        <>
          {stamps.length === 0 ? (
            <p className="hint">印章庫是空的，請先用「工具 ▸ 印章與戳記庫」建立常用印章。</p>
          ) : (
            <div className="signature-list">
              {stamps.map((s) => (
                <button key={s.id} className={`signature-item ${stampId === s.id ? "active" : ""}`} onClick={() => setStampId(s.id)}>
                  <img src={s.url} alt="印章" />
                </button>
              ))}
            </div>
          )}
          <label className="field">
            <span>透明度</span>
            <input type="range" min={10} max={100} value={stampOpacity} onChange={(e) => setStampOpacity(Number(e.target.value))} />
            <output>{stampOpacity}%</output>
          </label>
          <label className="field">
            <span>角度</span>
            <input type="range" min={-45} max={45} value={stampAngle} onChange={(e) => setStampAngle(Number(e.target.value))} />
            <output>{stampAngle}°</output>
          </label>
          <p className="hint">蓋在每一頁的右下角，大小依頁面寬度自動調整。</p>
        </>
      )}
      {op === "redact" && (
        <>
          {REDACTION_PRESETS.map((p) => (
            <label key={p.id} className="check">
              <input
                type="checkbox"
                checked={presets.has(p.id)}
                onChange={(e) =>
                  setPresets((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(p.id);
                    else next.delete(p.id);
                    return next;
                  })
                }
              />
              <span><strong>{p.label}</strong> <span className="muted small">{p.hint}</span></span>
            </label>
          ))}
          <label className="field">
            <span>關鍵字</span>
            <textarea rows={2} value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="以逗號或換行分隔多個關鍵字" />
          </label>
          <label className="field">
            <span>自訂正規表達式</span>
            <input value={customPattern} onChange={(e) => setCustomPattern(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={checkImages} onChange={(e) => setCheckImages(e.target.checked)} />
            <span>也用文字辨識（OCR）檢查掃描頁（整頁是圖片、沒有文字層）與頁面上的圖片內文字（不論圖片大小）；比較花時間，辨識中可按取消，取消後不會顯示不完整的結果</span>
          </label>
          <p className="hint">套用前會先掃描所有檔案，列出每一筆命中的檔名、頁碼與前後文供你逐筆勾選取消；沒有文字層的頁面（掃描檔）會列為尚未檢查並提示先做 OCR，頁面上若還有圖片也會列出提示。確認後才會永久移除，套用後會對輸出檔重新搜尋一次並回報是否仍有殘留。</p>
        </>
      )}
      {op === "table-extract" && <p className="hint">每個檔案會輸出整份文件的表格內容，合併多頁時自動移除重複出現的標題列；沒有文字層的頁面（掃描檔）內容會是空的，建議先用「文字辨識（OCR）」批次處理過一次。</p>}
      {(op === "merge-files" || op === "merge-book-files") && (
        <>
          <label className="field">
            <span>輸出檔名</span>
            <input value={mergeName} onChange={(e) => setMergeName(e.target.value)} />
          </label>
          <p className="hint">依資料夾列出的檔案順序合併；受密碼保護的檔案會略過。</p>
        </>
      )}
      {op === "merge-book-files" && (
        <>
          <label className="check">
            <input type="checkbox" checked={bookCover} onChange={(e) => setBookCover(e.target.checked)} />
            加入封面
          </label>
          <label className="check">
            <input type="checkbox" checked={bookDividers} onChange={(e) => setBookDividers(e.target.checked)} />
            每份文件前加入分隔頁
          </label>
          <label className="check">
            <input type="checkbox" checked={bookToc} onChange={(e) => setBookToc(e.target.checked)} />
            自動產生目錄頁
          </label>
          <label className="check">
            <input type="checkbox" checked={bookPageNumbers} onChange={(e) => setBookPageNumbers(e.target.checked)} />
            加入連續頁碼
          </label>
        </>
      )}

      <div className="field">
        <span>輸出到</span>
        <button onClick={pickOutput}>{outputRoot ? baseName(outputRoot) : "選擇資料夾…"}</button>
      </div>
      <p className="hint">結果會存到輸出資料夾下新建的子資料夾，不會覆蓋原始檔案。</p>
    </Dialog>
  );
}
