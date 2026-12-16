import { useEffect, useRef, useState } from "react";
import { indicesFromRanges, parsePageRanges } from "../../engine/pageRanges";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import { mutate, selectTool } from "../../state/actions";
import { type DocTab, setState, useStore } from "../../state/store";
import { Dialog } from "../Modal";
import { usePageScope } from "./DocumentDialogs";

type Done = (value: void) => void;

interface Saved {
  id: string;
  data: Uint8Array;
  url: string;
}

const BUILTIN_LABELS = ["核准", "已審核", "機密", "草稿", "收文", "作廢", "影本與正本相符"];
const STAMP_SIZE = { width: 360, height: 140 };

function today(era: "ce" | "roc"): string {
  const d = new Date();
  const y = era === "roc" ? d.getFullYear() - 1911 : d.getFullYear();
  return `${y}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
}

/** 把內建樣式繪製成印章圖片（紅色方框、標籤、日期、簽核人），回傳 PNG 位元組。 */
async function renderBuiltinStamp(label: string, approver: string, era: "ce" | "roc", color: string): Promise<Uint8Array> {
  const scale = 3;
  const canvas = document.createElement("canvas");
  canvas.width = STAMP_SIZE.width * scale;
  canvas.height = STAMP_SIZE.height * scale;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(scale, scale);
  const { width: w, height: h } = STAMP_SIZE;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.strokeRect(4, 4, w - 8, h - 8);
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.font = "bold 48px 'Microsoft JhengHei', 'PingFang TC', sans-serif";
  ctx.fillText(label, w / 2, 70);
  ctx.font = "20px 'Microsoft JhengHei', 'PingFang TC', sans-serif";
  ctx.fillText(today(era), w / 2, 102);
  if (approver.trim()) ctx.fillText(approver.trim(), w / 2, 128);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array();
}

function loadImageElement(data: Uint8Array): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(new Blob([data as BlobPart], { type: "image/png" }));
  });
}

/** 將接近白色的像素變透明，用於去背景；閾值固定但足以處理一般掃描或截圖的白底印章。 */
async function removeWhiteBackground(data: Uint8Array): Promise<Uint8Array> {
  const img = await loadImageElement(data);
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = imageData.data;
  const threshold = 245;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i] >= threshold && px[i + 1] >= threshold && px[i + 2] >= threshold) px[i + 3] = 0;
  }
  ctx.putImageData(imageData, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : data;
}

export function StampDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const [mode, setMode] = useState<"builtin" | "saved" | "import">("builtin");
  const [label, setLabel] = useState(BUILTIN_LABELS[0]);
  const [approver, setApprover] = useState("");
  const [era, setEra] = useState<"ce" | "roc">("ce");
  const [color, setColor] = useState("#c42b1c");
  const [removeWhite, setRemoveWhite] = useState(true);
  const [active, setActive] = useState<{ data: Uint8Array; url: string } | null>(null);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [opacity, setOpacity] = useState(90);
  const [angle, setAngle] = useState(0);
  const lastStampRect = useStore((s) => s.lastStampRect);
  const { pages, element: pageScopeField } = usePageScope(tab);
  const [bridgeRange, setBridgeRange] = useState("");
  const [bridgeEdge, setBridgeEdge] = useState<"left" | "right">("right");
  const [bridgeApplying, setBridgeApplying] = useState(false);
  const previewRef = useRef<HTMLImageElement>(null);

  const reload = async () => {
    const list = await api().stamps.list();
    setSaved((old) => {
      old.forEach((s) => URL.revokeObjectURL(s.url));
      return list.map((s) => ({ ...s, url: URL.createObjectURL(new Blob([s.data as BlobPart], { type: "image/png" })) }));
    });
  };
  useEffect(() => {
    reload();
  }, []);

  useEffect(() => {
    if (mode !== "builtin") return;
    let cancelled = false;
    renderBuiltinStamp(label, approver, era, color).then((data) => {
      if (cancelled) return;
      setActive((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { data, url: URL.createObjectURL(new Blob([data as BlobPart], { type: "image/png" })) };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [mode, label, approver, era, color]);

  const pickSaved = (s: Saved) => {
    setMode("saved");
    setActive((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return { data: s.data, url: s.url };
    });
  };

  const importImage = async () => {
    const [file] = await api().openFiles("images", false, "選擇印章圖片");
    if (!file) return;
    setMode("import");
    const data = removeWhite ? await removeWhiteBackground(file.data) : file.data;
    setActive((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return { data, url: URL.createObjectURL(new Blob([data as BlobPart], { type: "image/png" })) };
    });
  };

  const saveToLibrary = async () => {
    if (!active) return;
    await api().stamps.add(active.data);
    await reload();
  };

  const armStamp = async () => {
    if (!active) return;
    const [w, h] = await engine.imageSize(active.data);
    done();
    selectTool("stamp");
    setState({
      pendingStamp: {
        data: active.data,
        width: w,
        height: h,
        opacity: opacity / 100,
        angle,
        pageIndices: pages.length > 1 ? pages : null,
        url: active.url,
      },
    });
  };

  const applyAtLastPosition = async () => {
    if (!active || !lastStampRect) return;
    done();
    await mutate("無法蓋章", (t) => engine.addStamp(t.engineId, pages.length ? pages : [t.currentPage], lastStampRect, active.data, opacity / 100, angle));
  };

  const applyBridge = async () => {
    if (!active) return;
    const text = bridgeRange.trim();
    const ranges = text ? parsePageRanges(text, tab.info.pageCount) : [[0, tab.info.pageCount - 1] as [number, number]];
    if (!ranges) return;
    const bridgePages = indicesFromRanges(ranges);
    if (bridgePages.length < 2) return;
    setBridgeApplying(true);
    try {
      const bandHeight = 120;
      const bandCenterY = (tab.info.pages[bridgePages[0]]?.height ?? 842) / 2;
      await mutate("無法套用騎縫章", (t) => engine.addBridgeStamp(t.engineId, bridgePages, active.data, bridgeEdge, bandCenterY, bandHeight, 36));
      done();
    } finally {
      setBridgeApplying(false);
    }
  };

  return (
    <Dialog title="印章與戳記庫" onCancel={() => done()} confirmText="在頁面上點一下蓋章" confirmDisabled={!active} onConfirm={armStamp} width={640}>
      <div className="row">
        <button className={mode === "builtin" ? "primary" : ""} onClick={() => setMode("builtin")}>內建樣式</button>
        <button className={mode === "saved" ? "primary" : ""} onClick={() => setMode("saved")}>印章庫</button>
        <button onClick={importImage}>匯入圖片…</button>
      </div>

      {mode === "builtin" && (
        <>
          <label className="field">
            <span>樣式</span>
            <select value={label} onChange={(e) => setLabel(e.target.value)}>
              {BUILTIN_LABELS.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>日期格式</span>
            <select value={era} onChange={(e) => setEra(e.target.value as "ce" | "roc")}>
              <option value="ce">西元（{today("ce")}）</option>
              <option value="roc">民國（{today("roc")}）</option>
            </select>
          </label>
          <label className="field">
            <span>簽核人</span>
            <input value={approver} onChange={(e) => setApprover(e.target.value)} placeholder="選填" />
          </label>
          <label className="field">
            <span>顏色</span>
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
          </label>
          <button onClick={saveToLibrary}>另存到印章庫…</button>
        </>
      )}

      {mode === "saved" && (
        <>
          {saved.length === 0 ? (
            <p className="hint">印章庫目前是空的，可以用內建樣式或匯入圖片建立。</p>
          ) : (
            <div className="signature-list">
              {saved.map((s) => (
                <button
                  key={s.id}
                  className={`signature-item ${active?.url === s.url ? "active" : ""}`}
                  onClick={() => pickSaved(s)}
                  onContextMenu={async (e) => {
                    e.preventDefault();
                    await api().stamps.remove(s.id);
                    await reload();
                  }}
                  title="點選使用，右鍵刪除"
                >
                  <img src={s.url} alt="已儲存的印章" />
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {mode === "import" && (
        <>
          <label className="check">
            <input
              type="checkbox"
              checked={removeWhite}
              onChange={async (e) => {
                setRemoveWhite(e.target.checked);
              }}
            />
            匯入時移除白色背景
          </label>
          <button onClick={saveToLibrary} disabled={!active}>另存到印章庫…</button>
        </>
      )}

      {active && (
        <div className="row">
          <img ref={previewRef} src={active.url} alt="印章預覽" style={{ maxHeight: 70, transform: `rotate(${angle}deg)`, opacity: opacity / 100 }} />
        </div>
      )}

      <hr />
      <label className="field">
        <span>透明度</span>
        <input type="range" min={10} max={100} value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} />
        <output>{opacity}%</output>
      </label>
      <label className="field">
        <span>角度</span>
        <input type="range" min={-45} max={45} value={angle} onChange={(e) => setAngle(Number(e.target.value))} />
        <output>{angle}°</output>
      </label>
      {pageScopeField}
      {lastStampRect && (
        <button onClick={applyAtLastPosition} disabled={!active}>
          套用到上次蓋章的位置（不用再點一下）
        </button>
      )}

      <hr />
      <p className="hint">騎縫章：把印章圖片依頁數切成等寬直條，分別蓋在每一頁的同一邊緣；套用後直接完成，不需要在頁面上點選。</p>
      <label className="field">
        <span>頁碼範圍</span>
        <input value={bridgeRange} onChange={(e) => setBridgeRange(e.target.value)} placeholder={`例如 1-${tab.info.pageCount}，留空代表全部頁面`} />
      </label>
      <label className="field">
        <span>蓋在邊緣</span>
        <select value={bridgeEdge} onChange={(e) => setBridgeEdge(e.target.value as "left" | "right")}>
          <option value="right">右側（直式裝訂常用）</option>
          <option value="left">左側</option>
        </select>
      </label>
      <button onClick={applyBridge} disabled={!active || bridgeApplying}>
        {bridgeApplying ? "套用中…" : "套用騎縫章"}
      </button>
    </Dialog>
  );
}
