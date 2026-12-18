// 讓測試可以直接 import 主程序的 .cjs 模組（electron/*.cjs 本身沒有型別，只給測試使用）。
declare module "*.cjs" {
  export function compareSemver(a: string, b: string): number;
  export function classifyFetchError(error: unknown): "certificate" | "timeout" | "network";
  export function checkForUpdate(
    currentVersion: string,
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
  ): Promise<{
    hasUpdate: boolean;
    latestVersion: string | null;
    url: string | null;
    error: string | null;
    errorKind?: "certificate" | "timeout" | "network" | "server" | "parse";
    manualUrl?: string;
  }>;
  export const UPDATE_CHECK_URL: string;
  export const MANUAL_DOWNLOAD_URL: string;
}
