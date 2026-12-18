import { useEffect, useState } from "react";
import type { Rect, SignatureCheckResult } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import { signDocumentAction } from "../../state/actions";
import { type DocTab } from "../../state/store";
import { reportError } from "../ErrorBoundary";
import { Dialog } from "../Modal";
import { RegionPicker } from "./TableExtractDialog";

type Done = (value: void) => void;

function formatDate(date: Date | null): string {
  if (!date) return "未知";
  return date.toLocaleString("zh-TW", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/**
 * 數位簽章：列出文件目前已有的簽章（簽署者、簽署時間、是否在簽署後被修改——分開顯示，信任與撤銷
 * 一律標示「未檢查」，不假裝驗證過實際上沒做的項目），並可用使用者自己的 .pfx／.p12 憑證加簽新的
 * 簽章。簽署完成後會另存新檔，不會覆蓋原檔或動到目前開啟中的分頁。
 */
export function DigitalSignatureDialog({ tab, done }: { tab: DocTab; done: Done }) {
  const [existing, setExisting] = useState<SignatureCheckResult[] | null>(null);
  const [page, setPage] = useState(tab.currentPage);
  const [rect, setRect] = useState<Rect | null>(null);
  const [certFile, setCertFile] = useState<{ name: string; data: Uint8Array } | null>(null);
  const [password, setPassword] = useState("");
  const [signerLabel, setSignerLabel] = useState("");
  const [signing, setSigning] = useState(false);
  /** 檢查文件既有簽章時發生的錯誤（仍可新增簽章，不讓整個對話框卡在「正在檢查」或消失） */
  const [existingError, setExistingError] = useState<string | null>(null);

  const reloadExisting = async () => {
    try {
      setExisting(await engine.verifySignatures(tab.engineId));
      setExistingError(null);
    } catch (error) {
      reportError("檢查既有數位簽章失敗", error);
      setExisting([]);
      setExistingError(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    reloadExisting();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.engineId]);

  const pickCertificate = async () => {
    try {
      const [file] = await api().openFiles("certificate", false, "選擇憑證檔（.pfx／.p12）");
      if (file) setCertFile({ name: file.name, data: file.data });
    } catch (error) {
      reportError("選擇憑證檔失敗", error);
      await api().message({ type: "error", message: "無法讀取憑證檔", detail: error instanceof Error ? error.message : String(error) });
    }
  };

  const sign = async () => {
    if (!certFile || !rect || signing) return;
    setSigning(true);
    try {
      const ok = await signDocumentAction(tab, page, rect, certFile.data, password, signerLabel.trim() || undefined);
      if (ok) {
        setPassword("");
        setCertFile(null);
        setRect(null);
      }
    } catch (error) {
      // 簽署流程中任何沒被內部處理到的錯誤：說明原因並留下紀錄，對話框保持開著，已填的資料不會消失
      reportError("數位簽章流程失敗", error);
      await api().message({ type: "error", message: "簽署失敗", detail: error instanceof Error ? error.message : String(error) });
    } finally {
      setSigning(false);
    }
  };

  return (
    <Dialog
      title="數位簽章"
      onCancel={() => done()}
      confirmText={signing ? "簽署中…" : "簽署並另存新檔"}
      confirmDisabled={!certFile || !password || !rect || signing}
      onConfirm={sign}
      width={620}
    >
      {existingError && (
        <p className="warning">無法檢查文件裡既有的數位簽章：{existingError}。仍可新增簽章，但請小心既有簽章可能因此失效。</p>
      )}
      {existing === null ? (
        <p className="hint">正在檢查文件裡既有的簽章…</p>
      ) : existing.length > 0 ? (
        <>
          <div className="field">
            <span>這份文件目前已有 {existing.length} 個數位簽章</span>
          </div>
          <ul className="signature-check-list">
            {existing.map((r, i) => (
              <li key={i} className="signature-check-item">
                <div className="row">
                  <strong>{r.fieldName}</strong>
                  {r.pageIndex !== null && <span className="muted small">第 {r.pageIndex + 1} 頁</span>}
                </div>
                {r.error ? (
                  <p className="warning">簽章結構無法解析：{r.error}</p>
                ) : (
                  <>
                    <p>簽署者：{r.signerCommonName ?? "（無法讀取）"}{r.selfSigned ? "（自簽憑證）" : ""}</p>
                    <p>簽署時間：{formatDate(r.signingTime)}（由簽署當下的應用程式填入，未經密碼學驗證）</p>
                    <p className={r.modifiedSinceSigning ? "warning" : ""}>
                      {r.modifiedSinceSigning ? "⚠ 文件內容在簽署後已被修改，這個簽章已經失效" : "✓ 文件內容自簽署後未被修改"}
                    </p>
                    <p className="muted small">
                      憑證是否受信任：未檢查（本程式沒有內建信任清單）；憑證是否遭撤銷：未檢查（本程式無法連線查詢）。
                      {r.certificateNotBefore && r.certificateNotAfter && ` 憑證有效期間：${formatDate(r.certificateNotBefore)} ～ ${formatDate(r.certificateNotAfter)}。`}
                    </p>
                  </>
                )}
              </li>
            ))}
          </ul>
          <hr />
        </>
      ) : existingError ? null : (
        <p className="hint">這份文件目前沒有數位簽章。</p>
      )}

      <div className="field">
        <span>新增數位簽章</span>
      </div>
      <RegionPicker tab={tab} page={page} onPageChange={setPage} rect={rect} onRectChange={setRect} />
      <p className="hint">在上方頁面縮圖拖曳選出簽章要顯示的範圍{rect ? "；已選取位置" : "，尚未選取位置"}。</p>
      <div className="field">
        <span>憑證檔（.pfx／.p12）</span>
        <button onClick={pickCertificate}>{certFile ? certFile.name : "選擇憑證檔…"}</button>
      </div>
      {certFile && (
        <>
          <label className="field">
            <span>憑證密碼</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="只在這次簽署使用，不會被儲存" />
          </label>
          <label className="field">
            <span>簽署人名稱（選填）</span>
            <input value={signerLabel} onChange={(e) => setSignerLabel(e.target.value)} placeholder="留空則使用憑證裡的名稱" />
          </label>
        </>
      )}
      <p className="hint">
        這是真正的 PKCS#7／CMS 數位簽章（不是純視覺標記），用增量存檔附加，不會破壞文件裡既有的簽章。簽署完成後會另存新檔，不會覆蓋原始檔案。
      </p>
    </Dialog>
  );
}
