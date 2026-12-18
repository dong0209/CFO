// 讓測試可以直接 import 主程序的 .cjs 模組（electron/*.cjs 本身沒有型別，只給測試使用）。
declare module "*.cjs" {
  export function compareSemver(a: string, b: string): number;
  export function checkForUpdate(
    currentVersion: string,
    fetchImpl?: typeof fetch,
  ): Promise<{ hasUpdate: boolean; latestVersion: string | null; url: string | null; error: string | null }>;
  export const UPDATE_CHECK_URL: string;
}
