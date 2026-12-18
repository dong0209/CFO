import { describe, expect, it } from "vitest";
import { checkForUpdate, compareSemver } from "../electron/update.cjs";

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
});
