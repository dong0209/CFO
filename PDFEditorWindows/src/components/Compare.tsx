import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cancelDocumentDiff, computeDocumentDiff, type DocumentDiffResult, exportDiffReport, guard } from "../state/actions";
import { DiffCancelledError, type DiffEntry, summarizeDiffSpans } from "../engine/textDiff";
import type { DiffChar, DiffSpanKind, Rect } from "../engine/types";
import { engine } from "../lib/engine";
import { type DocTab, setState, useStore } from "../state/store";
import { Icon } from "./Icon";

interface Highlight {
  rect: Rect;
  kind: Exclude<DiffSpanKind, "equal">;
  entryIndex: number;
}

/** 並排比較兩份開啟中的文件（唯讀）。可選擇同步捲動，也可切換到「比對差異」模式。 */
export function Compare() {
  const tabs = useStore((s) => s.tabs);
  const activeKey = useStore((s) => s.activeKey);
  const [leftKey, setLeftKey] = useState<string>(() => activeKey ?? tabs[0]?.key ?? "");
  const [rightKey, setRightKey] = useState<string>(() => tabs.find((t) => t.key !== (activeKey ?? tabs[0]?.key))?.key ?? tabs[1]?.key ?? tabs[0]?.key ?? "");
  const [sync, setSync] = useState(false);
  const [diffMode, setDiffMode] = useState(false);
  const [ignoreHeaderFooter, setIgnoreHeaderFooter] = useState(true);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffProgress, setDiffProgress] = useState<{ page: number; pageCount: number } | null>(null);
  const [diffResult, setDiffResult] = useState<DocumentDiffResult | null>(null);
  const [activeEntry, setActiveEntry] = useState<number | null>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);

  const left = tabs.find((t) => t.key === leftKey) ?? null;
  const right = tabs.find((t) => t.key === rightKey) ?? null;

  const close = () => setState({ compare: false });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    setDiffResult(null);
    setActiveEntry(null);
  }, [leftKey, rightKey, diffMode]);

  const linkScroll = (from: HTMLDivElement | null, to: HTMLDivElement | null) => {
    if (!sync || !from || !to || syncing.current) return;
    syncing.current = true;
    const range = from.scrollHeight - from.clientHeight;
    const fraction = range > 0 ? from.scrollTop / range : 0;
    to.scrollTop = fraction * (to.scrollHeight - to.clientHeight);
    requestAnimationFrame(() => {
      syncing.current = false;
    });
  };

  const runDiff = async () => {
    if (!left || !right || left.key === right.key) return;
    setDiffLoading(true);
    setDiffProgress({ page: 0, pageCount: left.info.pageCount });
    try {
      const result = await computeDocumentDiff(left, right, ignoreHeaderFooter, (page, pageCount) => setDiffProgress({ page, pageCount }));
      setDiffResult(result);
    } catch (e) {
      if (!(e instanceof DiffCancelledError)) await guard("比對失敗", () => Promise.reject(e));
    } finally {
      setDiffLoading(false);
      setDiffProgress(null);
    }
  };

  const entries: DiffEntry[] = diffResult ? summarizeDiffSpans(diffResult.spans, diffResult.leftFlat, diffResult.rightFlat) : [];

  const leftHighlights = diffResult ? buildHighlights(diffResult.spans, diffResult.leftFlat, "left") : new Map<number, Highlight[]>();
  const rightHighlights = diffResult ? buildHighlights(diffResult.spans, diffResult.rightFlat, "right") : new Map<number, Highlight[]>();

  const jumpTo = (index: number) => {
    setActiveEntry(index);
    const entry = entries[index];
    if (!entry) return;
    scrollToPage(leftRef.current, entry.leftPage);
    scrollToPage(rightRef.current, entry.rightPage);
  };

  return (
    <div className="compare" role="dialog" aria-label="並排比較">
      <header className="compare-top">
        <strong>並排比較</strong>
        <select value={leftKey} onChange={(e) => setLeftKey(e.target.value)} aria-label="左側文件（舊版）">
          {tabs.map((t) => (
            <option key={t.key} value={t.key}>{t.name}</option>
          ))}
        </select>
        <span className="compare-vs">↔</span>
        <select value={rightKey} onChange={(e) => setRightKey(e.target.value)} aria-label="右側文件（新版）">
          {tabs.map((t) => (
            <option key={t.key} value={t.key}>{t.name}</option>
          ))}
        </select>
        <label className="check compare-sync">
          <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} /> 同步捲動
        </label>
        <label className="check compare-sync">
          <input type="checkbox" checked={diffMode} onChange={(e) => setDiffMode(e.target.checked)} /> 比對差異
        </label>
        {diffMode && (
          <label className="check compare-sync" title="忽略在多數頁面重複出現、只有數字不同的頁首、頁尾與頁碼（例如「採購合約 第 N 頁」），不當作差異">
            <input type="checkbox" checked={ignoreHeaderFooter} onChange={(e) => setIgnoreHeaderFooter(e.target.checked)} /> 忽略重複的頁首／頁尾／頁碼
          </label>
        )}
        {diffMode && (
          <button onClick={runDiff} disabled={diffLoading || !left || !right || left.key === right.key}>
            {diffLoading ? `比對中：第 ${Math.min(diffProgress?.page ?? 0, diffProgress?.pageCount ?? 0) + 1}/${diffProgress?.pageCount ?? 0} 頁` : "開始比對"}
          </button>
        )}
        {diffMode && diffLoading && <button onClick={cancelDocumentDiff}>取消</button>}
        {diffMode && diffResult && (
          <button onClick={() => left && right && diffResult && exportDiffReport(left, right, entries, { leftPages: diffResult.leftScannedPages, rightPages: diffResult.rightScannedPages })}>匯出報告</button>
        )}
        <span className="spacer" />
        <button className="icon-button" title="關閉 (Esc)" aria-label="關閉" onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      {diffMode && diffResult && (diffResult.leftScannedPages.length > 0 || diffResult.rightScannedPages.length > 0) && (
        <div className="compare-diff-warning">
          掃描頁（沒有文字層）不會納入比對，比對結果可能不完整：
          {diffResult.leftScannedPages.length > 0 && ` 舊版第 ${diffResult.leftScannedPages.map((p) => p + 1).join("、")} 頁`}
          {diffResult.rightScannedPages.length > 0 && ` 新版第 ${diffResult.rightScannedPages.map((p) => p + 1).join("、")} 頁`}
          ，建議先做文字辨識（OCR）再比對。
        </div>
      )}
      {diffMode && diffResult && (diffResult.leftIgnoredHeaderFooterLines > 0 || diffResult.rightIgnoredHeaderFooterLines > 0) && (
        <div className="compare-diff-warning muted">
          已忽略舊版 {diffResult.leftIgnoredHeaderFooterLines} 行、新版 {diffResult.rightIgnoredHeaderFooterLines} 行重複的頁首／頁尾／頁碼，不當作差異（可取消勾選「忽略重複的頁首／頁尾／頁碼」後重新比對）。
        </div>
      )}
      <div className="compare-body">
        {diffMode && diffResult && (
          <div className="compare-diff-list">
            <div className="compare-diff-summary">
              共 {entries.length} 筆差異
              <span className="compare-diff-legend">
                <span className="diff-swatch diff-insert" /> 新增　<span className="diff-swatch diff-delete" /> 刪除　<span className="diff-swatch diff-replace" /> 變更
              </span>
            </div>
            {entries.length === 0 && diffResult && (diffResult.leftScannedPages.length > 0 || diffResult.rightScannedPages.length > 0) && (
              <div className="compare-diff-empty muted">
                已比對的頁面沒有差異，另有舊版 {diffResult.leftScannedPages.length} 頁、新版 {diffResult.rightScannedPages.length} 頁是掃描檔未納入比對（已忽略排版重排與全半形差異）。
              </div>
            )}
            {entries.length === 0 && diffResult && diffResult.leftScannedPages.length === 0 && diffResult.rightScannedPages.length === 0 && (
              <div className="compare-diff-empty muted">兩份文件的文字內容完全相同（已忽略排版重排與全半形差異）。</div>
            )}
            <ul>
              {entries.map((entry, i) => (
                <li key={i} className={i === activeEntry ? "active" : ""}>
                  <button onClick={() => jumpTo(i)}>
                    <span className={`diff-tag diff-${entry.kind}`}>{entry.kind === "insert" ? "新增" : entry.kind === "delete" ? "刪除" : "變更"}</span>
                    <span className="compare-diff-pages muted small">
                      舊 {entry.leftPage !== null ? entry.leftPage + 1 : "—"} ／ 新 {entry.rightPage !== null ? entry.rightPage + 1 : "—"} 頁
                    </span>
                    <span className="compare-diff-text">
                      {entry.kind !== "insert" && <span className="diff-old">{entry.leftText || "（空白）"}</span>}
                      {entry.kind !== "delete" && <span className="diff-new">{entry.rightText || "（空白）"}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <ComparePane tab={left} scrollRef={leftRef} onScroll={() => linkScroll(leftRef.current, rightRef.current)} highlights={leftHighlights} />
        <div className="compare-divider" />
        <ComparePane tab={right} scrollRef={rightRef} onScroll={() => linkScroll(rightRef.current, leftRef.current)} highlights={rightHighlights} />
      </div>
    </div>
  );
}

function scrollToPage(container: HTMLDivElement | null, page: number | null) {
  if (!container || page === null) return;
  const target = container.querySelector(`[data-page="${page}"]`);
  target?.scrollIntoView({ block: "center", behavior: "smooth" });
}

/** 把差異區段攤成「每頁要畫哪些標色矩形」的對應表。 */
function buildHighlights(spans: DocumentDiffResult["spans"], flat: Array<DiffChar & { page: number }>, side: "left" | "right"): Map<number, Highlight[]> {
  const map = new Map<number, Highlight[]>();
  let entryIndex = -1;
  for (const span of spans) {
    if (span.kind === "equal") continue;
    entryIndex++;
    const start = side === "left" ? span.leftStart : span.rightStart;
    const end = side === "left" ? span.leftEnd : span.rightEnd;
    for (let i = start; i < end; i++) {
      const c = flat[i];
      if (!c || !c.ch.trim()) continue;
      const list = map.get(c.page) ?? [];
      list.push({ rect: c.rect, kind: span.kind, entryIndex });
      map.set(c.page, list);
    }
  }
  return map;
}

function ComparePane({
  tab,
  scrollRef,
  onScroll,
  highlights,
}: {
  tab: DocTab | null;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  highlights: Map<number, Highlight[]>;
}) {
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!tab) return <div className="compare-pane empty" ref={scrollRef} />;
  const pageWidth = Math.max(80, width - 48);
  return (
    <div className="compare-pane" ref={scrollRef} onScroll={onScroll}>
      {tab.info.pages.map((info, page) => (
        <ComparePage key={page} tab={tab} page={page} width={Math.min(pageWidth, info.width * 2)} ratio={info.height / info.width} highlights={highlights.get(page)} />
      ))}
    </div>
  );
}

function ComparePage({
  tab,
  page,
  width,
  ratio,
  highlights,
}: {
  tab: DocTab;
  page: number;
  width: number;
  ratio: number;
  highlights?: Highlight[];
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const info = tab.info.pages[page];
  const displayScale = width / info.width;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setVisible(true), { rootMargin: "600px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const scale = (width * (window.devicePixelRatio || 1)) / info.width;
    engine
      .render(tab.engineId, page, scale)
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tab.engineId, tab.revision, page, width, info]);

  return (
    <div className="compare-page" data-page={page}>
      <canvas ref={ref} style={{ width, height: width * ratio }} />
      <span className="compare-page-num muted small">{page + 1}</span>
      {highlights?.map((h, i) => (
        <div
          key={i}
          className={`compare-diff-highlight diff-${h.kind}`}
          style={{
            left: h.rect[0] * displayScale,
            top: h.rect[1] * displayScale,
            width: Math.max(2, (h.rect[2] - h.rect[0]) * displayScale),
            height: Math.max(2, (h.rect[3] - h.rect[1]) * displayScale),
          }}
        />
      ))}
    </div>
  );
}
