// 檢查更新：只讀取 GitHub Releases API 比對版號，絕不自動下載或安裝——
// 有新版本時只回傳發行頁網址，由畫面提示使用者自行前往下載，瀏覽器開啟交由呼叫端處理。
const UPDATE_CHECK_URL = "https://api.github.com/repos/dong0209/CFO/releases/latest";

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
 * 查詢 GitHub 上最新的發行版本並與目前版本比較。`fetchImpl` 可在測試中替換成假的實作。
 * 找不到任何發行版本（本專案目前刻意不建立 Release／標籤）視為「已是最新」，不當成錯誤。
 */
async function checkForUpdate(currentVersion, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(UPDATE_CHECK_URL, { headers: { "User-Agent": "PDFEditorWindows", Accept: "application/vnd.github+json" } });
    if (res.status === 404) return { hasUpdate: false, latestVersion: null, url: null, error: null };
    if (!res.ok) return { hasUpdate: false, latestVersion: null, url: null, error: `無法檢查更新（伺服器回應 HTTP ${res.status}）` };
    const data = await res.json();
    const latest = String(data?.tag_name ?? "").replace(/^v/i, "");
    if (!/^\d+(\.\d+)*$/.test(latest)) return { hasUpdate: false, latestVersion: null, url: null, error: "無法解析發行版本號" };
    return { hasUpdate: compareSemver(latest, currentVersion) > 0, latestVersion: latest, url: typeof data?.html_url === "string" ? data.html_url : null, error: null };
  } catch {
    return { hasUpdate: false, latestVersion: null, url: null, error: "無法連線檢查更新，請確認網路連線後再試一次" };
  }
}

module.exports = { compareSemver, checkForUpdate, UPDATE_CHECK_URL };
