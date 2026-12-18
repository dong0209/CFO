// 檢查更新：只讀取 GitHub Releases API 比對版號，絕不自動下載或安裝——
// 有新版本時只回傳發行頁網址，由畫面提示使用者自行前往下載，瀏覽器開啟交由呼叫端處理。
//
// 連線一律交給呼叫端傳入的 fetch 實作：主程序傳入 Electron 的 net.fetch（Chromium 網路堆疊，
// 會使用 Windows 的系統憑證庫與系統代理伺服器設定，公司網路自行安裝的根憑證也認得），
// 而不是 Node 內建的 fetch（只認 Node 自帶的憑證清單，遇到公司防火牆重新簽發的憑證會失敗）。
// 全程不會關閉憑證檢查。
const UPDATE_CHECK_URL = "https://api.github.com/repos/dong0209/CFO/releases/latest";
/** 連不上時請使用者自行用瀏覽器前往查看的頁面。 */
const MANUAL_DOWNLOAD_URL = "https://github.com/dong0209/CFO";
const UPDATE_TIMEOUT_MS = 15000;

/** 比較兩個以點分隔的數字版號（例如 "1.4.0"）。回傳負數表示 a 較舊，正數表示 a 較新，0 表示相同。 */
function compareSemver(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 把連線失敗的原因分成「憑證不被信任」與「一般網路問題」兩類，好給使用者看得懂的說明。
 * 會沿著 error.cause 往下找（Node 的 fetch 把真正的原因包在 cause 裡），並同時比對錯誤代碼與訊息
 * （Node 例如 UNABLE_TO_GET_ISSUER_CERT_LOCALLY；Chromium 例如 net::ERR_CERT_AUTHORITY_INVALID）。
 */
function classifyFetchError(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current.code) parts.push(String(current.code));
    if (current.message) parts.push(String(current.message));
    if (current.name) parts.push(String(current.name));
    current = current.cause;
  }
  const text = parts.join(" ");
  if (/CERT|ISSUER|SELF[_-]SIGNED|UNABLE_TO_VERIFY|ERR_SSL|SSL_|certificate/i.test(text)) return "certificate";
  if (/Timeout|AbortError|aborted|ERR_TIMED_OUT/i.test(text)) return "timeout";
  return "network";
}

function failure(errorKind, error) {
  return { hasUpdate: false, latestVersion: null, url: null, error, errorKind, manualUrl: MANUAL_DOWNLOAD_URL };
}

const FAILURE_MESSAGES = {
  certificate:
    "無法安全連線到更新伺服器：這台電腦所在的網路可能有防火牆在檢查加密連線，而防火牆使用的憑證沒有安裝在 Windows 的「受信任的根憑證授權單位」裡。本程式不會為了連線而關閉憑證檢查。請洽公司資訊人員安裝公司的根憑證，或自行用瀏覽器前往下方網址查看有沒有新版本。",
  timeout: "連線逾時，沒有收到更新伺服器的回應。請確認網路連線（或公司代理伺服器設定）後再試一次，或自行用瀏覽器前往下方網址查看有沒有新版本。",
  network: "無法連線檢查更新，請確認網路連線後再試一次，或自行用瀏覽器前往下方網址查看有沒有新版本。",
};

/**
 * 查詢 GitHub 上最新的發行版本並與目前版本比較。`fetchImpl` 由呼叫端傳入（主程序傳 Electron 的 net.fetch，
 * 測試傳假的實作）。找不到任何發行版本（本專案目前刻意不建立 Release／標籤）視為「已是最新」，不當成錯誤。
 * 失敗時回傳白話說明、失敗類型（errorKind）與手動查看的網址（manualUrl）。
 */
async function checkForUpdate(currentVersion, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(UPDATE_CHECK_URL, {
      headers: { "User-Agent": "PDFEditorWindows", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
    });
    if (res.status === 404) return { hasUpdate: false, latestVersion: null, url: null, error: null };
    if (!res.ok) return failure("server", `無法檢查更新（伺服器回應 HTTP ${res.status}）。請稍後再試，或自行用瀏覽器前往下方網址查看有沒有新版本。`);
    const data = await res.json();
    const latest = String(data?.tag_name ?? "").replace(/^v/i, "");
    if (!/^\d+(\.\d+)*$/.test(latest)) return failure("parse", "無法解析發行版本號。請自行用瀏覽器前往下方網址查看有沒有新版本。");
    return { hasUpdate: compareSemver(latest, currentVersion) > 0, latestVersion: latest, url: typeof data?.html_url === "string" ? data.html_url : null, error: null };
  } catch (error) {
    const kind = classifyFetchError(error);
    return failure(kind, FAILURE_MESSAGES[kind]);
  }
}

module.exports = { compareSemver, checkForUpdate, classifyFetchError, UPDATE_CHECK_URL, MANUAL_DOWNLOAD_URL };
