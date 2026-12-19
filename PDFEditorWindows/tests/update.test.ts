import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkForUpdate, classifyFetchError, compareSemver, MANUAL_DOWNLOAD_URL } from "../electron/update.cjs";

describe("compareSemver", () => {
  it("比較主、次、修訂版號", () => {
    expect(compareSemver("1.4.0", "1.3.1")).toBeGreaterThan(0);
    expect(compareSemver("1.3.1", "1.4.0")).toBeLessThan(0);
    expect(compareSemver("1.3.1", "1.3.1")).toBe(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });

  it("缺少的版號位數視為 0", () => {
    expect(compareSemver("1.4", "1.4.0")).toBe(0);
    expect(compareSemver("1.4.1", "1.4")).toBeGreaterThan(0);
  });
});

function fakeFetch(status: number, body: unknown) {
  return async () => ({ status, ok: status >= 200 && status < 300, json: async () => body }) as Response;
}

describe("checkForUpdate", () => {
  it("有更新時回傳新版號與發行頁網址", async () => {
    const result = await checkForUpdate("1.3.1", fakeFetch(200, { tag_name: "v1.4.0", html_url: "https://example.invalid/releases/v1.4.0" }));
    expect(result).toEqual({ hasUpdate: true, latestVersion: "1.4.0", url: "https://example.invalid/releases/v1.4.0", error: null });
  });

  it("目前已是最新版本時 hasUpdate 為 false", async () => {
    const result = await checkForUpdate("1.4.0", fakeFetch(200, { tag_name: "v1.4.0", html_url: "https://example.invalid" }));
    expect(result.hasUpdate).toBe(false);
    expect(result.error).toBeNull();
  });

  it("版本比目前新的 tag 卻比目前舊時 hasUpdate 為 false", async () => {
    const result = await checkForUpdate("1.4.0", fakeFetch(200, { tag_name: "v1.3.1", html_url: "https://example.invalid" }));
    expect(result.hasUpdate).toBe(false);
  });

  it("沒有任何發行版本（404）視為已是最新，不當成錯誤", async () => {
    const result = await checkForUpdate("1.3.1", fakeFetch(404, {}));
    expect(result).toEqual({ hasUpdate: false, latestVersion: null, url: null, error: null });
  });

  it("伺服器回應其他錯誤時回傳錯誤訊息，不假裝已確認是最新版本", async () => {
    const result = await checkForUpdate("1.3.1", fakeFetch(500, {}));
    expect(result.hasUpdate).toBe(false);
    expect(result.error).toMatch(/500/);
  });

  it("連線失敗時回傳中文錯誤訊息", async () => {
    const result = await checkForUpdate("1.3.1", async () => {
      throw new Error("network down");
    });
    expect(result.hasUpdate).toBe(false);
    expect(result.error).toMatch(/網路/);
  });

  it("tag_name 無法解析成版號時回傳錯誤", async () => {
    const result = await checkForUpdate("1.3.1", fakeFetch(200, { tag_name: "not-a-version" }));
    expect(result.hasUpdate).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("連線時設有逾時，不會無限等下去", async () => {
    let signal: AbortSignal | null | undefined;
    await checkForUpdate("1.3.1", async (_url, init) => {
      signal = init?.signal;
      return { status: 404, ok: false, json: async () => ({}) } as Response;
    });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("檢查更新遇到憑證問題（公司網路攔截 HTTPS）", () => {
  it("Node 的 UNABLE_TO_GET_ISSUER_CERT_LOCALLY 歸為憑證問題，並給白話說明與手動查看網址", async () => {
    const result = await checkForUpdate("1.4.0", async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("unable to get local issuer certificate"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }) });
    });
    expect(result.hasUpdate).toBe(false);
    expect(result.errorKind).toBe("certificate");
    expect(result.error).toMatch(/憑證/);
    expect(result.error).toMatch(/不會.*關閉憑證檢查/);
    expect(result.manualUrl).toBe(MANUAL_DOWNLOAD_URL);
  });

  it("Chromium 的 net::ERR_CERT_AUTHORITY_INVALID 也歸為憑證問題", async () => {
    const result = await checkForUpdate("1.4.0", async () => {
      throw new Error("net::ERR_CERT_AUTHORITY_INVALID");
    });
    expect(result.errorKind).toBe("certificate");
  });

  it("自簽憑證、憑證鏈不完整等代碼都歸為憑證問題", () => {
    for (const code of ["SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED"]) {
      expect(classifyFetchError(Object.assign(new Error("x"), { code }))).toBe("certificate");
    }
  });

  it("逾時歸為逾時，其餘歸為一般網路問題，兩者都附上手動查看網址", async () => {
    const timeout = await checkForUpdate("1.4.0", async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    });
    expect(timeout.errorKind).toBe("timeout");
    expect(timeout.manualUrl).toBe(MANUAL_DOWNLOAD_URL);
    const offline = await checkForUpdate("1.4.0", async () => {
      throw new Error("net::ERR_INTERNET_DISCONNECTED");
    });
    expect(offline.errorKind).toBe("network");
    expect(offline.error).toMatch(/網路/);
  });

  it("成功查詢的結果不帶失敗類型", async () => {
    const result = await checkForUpdate("1.3.1", fakeFetch(200, { tag_name: "v1.4.0", html_url: "https://example.invalid" }));
    expect(result.errorKind).toBeUndefined();
    expect(result.manualUrl).toBeUndefined();
  });
});

describe("主程序的連線方式（原始碼檢查）", () => {
  const main = readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");

  it("檢查更新改用 Electron 的 net.fetch（使用 Windows 系統憑證庫與系統代理）", () => {
    expect(main).toMatch(/net\.fetch\(/);
    expect(main).toMatch(/checkForUpdate\(app\.getVersion\(\),/);
  });

  it("沒有任何關閉憑證檢查的設定", () => {
    expect(main).not.toMatch(/rejectUnauthorized/);
    expect(main).not.toMatch(/ignore-certificate-errors/);
    expect(main).not.toMatch(/setCertificateVerifyProc/);
    expect(main).not.toMatch(/NODE_TLS_REJECT_UNAUTHORIZED/);
    expect(main).not.toMatch(/certificate-error/);
  });
});
