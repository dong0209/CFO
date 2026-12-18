import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/engine", () => ({ engine: {} }));
vi.mock("../src/lib/api", () => ({ api: vi.fn() }));
vi.mock("../src/components/Modal", () => ({ alertDialog: vi.fn(), confirmDialog: vi.fn(), hasOpenModal: vi.fn(() => false), prompt: vi.fn() }));

const { friendlyOpenError } = await import("../src/state/actions");

describe("friendlyOpenError（修正 (f) 點：壞檔錯誤訊息不能帶原始英文技術訊息）", () => {
  it("mupdf 的英文技術訊息（例如 no objects found）一律換成固定的中文說明", () => {
    expect(friendlyOpenError(new Error("no objects found"))).toBe("檔案損壞或無法開啟，已略過");
    expect(friendlyOpenError(new Error("cannot find startxref"))).toBe("檔案損壞或無法開啟，已略過");
    expect(friendlyOpenError(new Error("ENOENT: no such file or directory"))).toBe("檔案損壞或無法開啟，已略過");
  });

  it("密碼相關的訊息（含已翻譯成中文的「需要密碼」）會顯示需要密碼", () => {
    expect(friendlyOpenError(new Error("password required"))).toBe("需要密碼，已略過");
    expect(friendlyOpenError(new Error("需要密碼"))).toBe("需要密碼，已略過");
  });

  it("已經是中文的訊息（例如 pdfEngine.open 已翻譯過的壞檔訊息）會直接沿用，不會重複包裝成通用訊息", () => {
    expect(friendlyOpenError(new Error("檔案已損壞或不是有效的 PDF 檔案，無法開啟"))).toBe("檔案已損壞或不是有效的 PDF 檔案，無法開啟，已略過");
  });
});
