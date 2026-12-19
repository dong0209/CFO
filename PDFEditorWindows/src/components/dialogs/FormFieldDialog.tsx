import { useEffect, useRef, useState } from "react";
import type { FormFieldKind, Rect, WidgetInfo } from "../../engine/types";
import { engine } from "../../lib/engine";
import { mutate } from "../../state/actions";
import { type DocTab } from "../../state/store";
import { confirmDialog, Dialog } from "../Modal";

type Done = (value: void) => void;

const KIND_LABELS: Array<[FormFieldKind, string]> = [
  ["text", "文字欄位"],
  ["checkbox", "核取方塊"],
  ["radio", "選項按鈕（單選群組）"],
  ["dropdown", "下拉選單"],
  ["date", "日期（文字欄位）"],
];

const KIND_COLORS: Record<string, string> = {
  text: "#0f6cbd",
  checkbox: "#157f3c",
  radio: "#b45309",
  combobox: "#7c3aed",
  date: "#0f6cbd",
  unknown: "#888",
  listbox: "#7c3aed",
  button: "#888",
  signature: "#888",
};

/** 建立表單欄位：在頁面上拖曳放置文字／核取方塊／選項按鈕／下拉選單／日期欄位，可搬移、縮放、刪除。 */
export function FormFieldDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const [page, setPage] = useState(tab.currentPage);
  const [fields, setFields] = useState<WidgetInfo[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [pendingRect, setPendingRect] = useState<Rect | null>(null);
  const [kind, setKind] = useState<FormFieldKind>("text");
  const [name, setName] = useState("欄位 1");
  const [required, setRequired] = useState(false);
  const [defaultValue, setDefaultValue] = useState("");
  const [fontSize, setFontSize] = useState(12);
  const [tabOrder, setTabOrder] = useState<string>("");
  const [optionsText, setOptionsText] = useState("選項 1\n選項 2");
  const [multiline, setMultiline] = useState(false);
  const [radioValue, setRadioValue] = useState("Yes");
  const [busy, setBusy] = useState(false);

  const reloadFields = async () => {
    setFields(await engine.widgets(tab.engineId, page));
  };

  useEffect(() => {
    setSelectedId(null);
    setPendingRect(null);
    reloadFields();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, tab.engineId]);

  const selected = fields.find((f) => f.id === selectedId) ?? null;

  const addField = async () => {
    if (!pendingRect || !name.trim()) return;
    setBusy(true);
    const tabOrderNum = tabOrder.trim() ? Number(tabOrder) : undefined;
    await mutate("新增表單欄位失敗", async () => {
      await engine.addFormField(tab.engineId, page, {
        kind,
        name: name.trim(),
        rect: pendingRect,
        required,
        fontSize,
        defaultValue: defaultValue.trim() || undefined,
        multiline: kind === "text" ? multiline : undefined,
        options: kind === "dropdown" ? optionsText.split("\n").map((o) => o.trim()).filter(Boolean) : undefined,
        radioValue: kind === "radio" ? radioValue.trim() || "Yes" : undefined,
        tabOrder: tabOrderNum,
      });
    });
    setPendingRect(null);
    await reloadFields();
    setBusy(false);
  };

  const applyMove = async (rect: Rect) => {
    if (selectedId === null) return;
    setBusy(true);
    await mutate("搬移表單欄位失敗", async () => {
      await engine.moveFormField(tab.engineId, page, selectedId, rect);
    });
    await reloadFields();
    setBusy(false);
  };

  const removeSelected = async () => {
    if (selectedId === null) return;
    if (!(await confirmDialog("刪除表單欄位", `確定要刪除欄位「${selected?.name}」嗎？`))) return;
    setBusy(true);
    await mutate("刪除表單欄位失敗", async () => {
      await engine.deleteFormField(tab.engineId, page, selectedId);
    });
    setSelectedId(null);
    await reloadFields();
    setBusy(false);
  };

  return (
    <Dialog title="建立表單欄位" onCancel={() => done()} width={720}>
      <div className="form-field-layout">
        <FieldCanvas
          tab={tab}
          page={page}
          onPageChange={setPage}
          fields={fields}
          selectedId={selectedId}
          onSelect={(id) => {
            setSelectedId(id);
            setPendingRect(null);
          }}
          pendingRect={selectedId === null ? pendingRect : null}
          onDragRect={(rect) => {
            if (selectedId !== null) applyMove(rect);
            else setPendingRect(rect);
          }}
        />
        <div className="form-field-panel">
          {selectedId === null ? (
            <>
              <p className="hint">在頁面上拖曳一個範圍，設定好欄位內容後按「新增欄位」。</p>
              <div className="field">
                <span>類型</span>
                <select value={kind} onChange={(e) => setKind(e.target.value as FormFieldKind)}>
                  {KIND_LABELS.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span>{kind === "radio" ? "群組名稱" : "欄位名稱"}</span>
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              {kind === "radio" && (
                <div className="field">
                  <span>這個按鈕的值</span>
                  <input value={radioValue} onChange={(e) => setRadioValue(e.target.value)} placeholder="例如：男、選項1" />
                </div>
              )}
              {kind !== "checkbox" && (
                <div className="field">
                  <span>{kind === "radio" ? "群組預設選取值" : "預設值"}</span>
                  <input value={defaultValue} onChange={(e) => setDefaultValue(e.target.value)} placeholder={kind === "date" ? "例如：2026/01/01" : ""} />
                </div>
              )}
              {kind === "checkbox" && (
                <label className="check">
                  <input type="checkbox" checked={defaultValue === "Yes"} onChange={(e) => setDefaultValue(e.target.checked ? "Yes" : "")} /> 預設勾選
                </label>
              )}
              {kind === "text" && (
                <label className="check">
                  <input type="checkbox" checked={multiline} onChange={(e) => setMultiline(e.target.checked)} /> 允許輸入多行文字
                </label>
              )}
              {kind === "dropdown" && (
                <div className="field">
                  <span>選項（每行一個）</span>
                  <textarea value={optionsText} onChange={(e) => setOptionsText(e.target.value)} rows={3} />
                </div>
              )}
              <label className="check">
                <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /> 必填
              </label>
              <div className="field">
                <span>字級</span>
                <input type="number" min={6} max={48} value={fontSize} onChange={(e) => setFontSize(Number(e.target.value) || 12)} />
              </div>
              <div className="field">
                <span>Tab 順序</span>
                <input type="number" value={tabOrder} onChange={(e) => setTabOrder(e.target.value)} placeholder="（選填，數字越小越先）" />
              </div>
              <button className="primary" onClick={addField} disabled={!pendingRect || !name.trim() || busy}>新增欄位</button>
            </>
          ) : (
            <>
              <p className="hint">已選取「{selected?.name}」（{KIND_LABELS.find(([k]) => k === selected?.kind)?.[1] ?? selected?.kind}）。在頁面上重新拖曳可搬移／縮放這個欄位。</p>
              <div className="row">
                <button onClick={() => setSelectedId(null)}>取消選取</button>
                <button onClick={removeSelected} disabled={busy}>刪除這個欄位</button>
              </div>
            </>
          )}
          <hr />
          <div className="muted small">這一頁已有 {fields.length} 個欄位</div>
          <ul className="form-field-list">
            {fields.map((f) => (
              <li key={f.id} className={f.id === selectedId ? "active" : ""}>
                <button onClick={() => { setSelectedId(f.id); setPendingRect(null); }}>
                  <span className="form-field-dot" style={{ background: KIND_COLORS[f.kind] ?? "#888" }} />
                  {f.name || "（未命名）"}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Dialog>
  );
}

function FieldCanvas({
  tab,
  page,
  onPageChange,
  fields,
  selectedId,
  onSelect,
  pendingRect,
  onDragRect,
}: {
  tab: DocTab;
  page: number;
  onPageChange: (p: number) => void;
  fields: WidgetInfo[];
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  pendingRect: Rect | null;
  onDragRect: (rect: Rect) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drag, setDrag] = useState<{ start: [number, number]; current: [number, number] } | null>(null);
  const previewWidth = 420;
  const pageInfo = tab.info.pages[page];
  const scale = pageInfo ? previewWidth / pageInfo.width : 1;
  const previewHeight = pageInfo ? pageInfo.height * scale : 0;

  useEffect(() => {
    if (!pageInfo) return;
    let cancelled = false;
    engine.render(tab.engineId, page, scale * (window.devicePixelRatio || 1)).then((result) => {
      const canvas = canvasRef.current;
      if (cancelled || !canvas) return;
      canvas.width = result.width;
      canvas.height = result.height;
      canvas.getContext("2d")?.putImageData(new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height), 0, 0);
    });
    return () => {
      cancelled = true;
    };
  }, [tab.engineId, tab.revision, page, scale, pageInfo]);

  const toPagePoint = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const box = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - box.left) / scale, (e.clientY - box.top) / scale];
  };

  return (
    <div className="form-field-canvas-wrap">
      {tab.info.pageCount > 1 && (
        <label className="field">
          <span>頁面</span>
          <input type="number" min={1} max={tab.info.pageCount} value={page + 1} onChange={(e) => onPageChange(Math.min(tab.info.pageCount, Math.max(1, Number(e.target.value) || 1)) - 1)} />
        </label>
      )}
      <div
        className="form-field-canvas"
        style={{ width: previewWidth, height: previewHeight }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const p = toPagePoint(e);
          setDrag({ start: p, current: p });
        }}
        onPointerMove={(e) => {
          if (!drag) return;
          setDrag({ ...drag, current: toPagePoint(e) });
        }}
        onPointerUp={() => {
          if (drag) {
            const [x0, y0] = drag.start;
            const [x1, y1] = drag.current;
            if (Math.abs(x1 - x0) > 3 && Math.abs(y1 - y0) > 3) {
              onDragRect([Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]);
            }
          }
          setDrag(null);
        }}
      >
        <canvas ref={canvasRef} style={{ width: previewWidth, height: previewHeight, display: "block" }} />
        <svg width={previewWidth} height={previewHeight} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          {fields.map((f) => (
            <rect
              key={f.id}
              data-field-id={f.id}
              data-field-name={f.name}
              x={f.rect[0] * scale}
              y={f.rect[1] * scale}
              width={(f.rect[2] - f.rect[0]) * scale}
              height={(f.rect[3] - f.rect[1]) * scale}
              fill={f.id === selectedId ? "rgba(15,108,189,0.25)" : "rgba(120,120,120,0.12)"}
              stroke={KIND_COLORS[f.kind] ?? "#888"}
              strokeWidth={f.id === selectedId ? 2 : 1}
              style={{ pointerEvents: "auto", cursor: "pointer" }}
              onClick={() => onSelect(f.id === selectedId ? null : f.id)}
            />
          ))}
          {(drag || pendingRect) && (
            (() => {
              const r = drag
                ? ([Math.min(drag.start[0], drag.current[0]), Math.min(drag.start[1], drag.current[1]), Math.max(drag.start[0], drag.current[0]), Math.max(drag.start[1], drag.current[1])] as Rect)
                : pendingRect!;
              return <rect x={r[0] * scale} y={r[1] * scale} width={(r[2] - r[0]) * scale} height={(r[3] - r[1]) * scale} fill="rgba(15,108,189,0.2)" stroke="var(--accent)" />;
            })()
          )}
        </svg>
      </div>
      <p className="hint">{selectedId !== null ? "拖曳可重新設定選取欄位的範圍（搬移／縮放）。" : "拖曳空白處新增欄位；點選既有的欄位框可選取、搬移或刪除。"}</p>
    </div>
  );
}
